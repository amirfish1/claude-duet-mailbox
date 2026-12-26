#!/usr/bin/env node
// Remote MCP server (Streamable HTTP, one JSON response per call).
// Claude Duet connects to POST /mcp from Anthropic's cloud, not from your laptop.
// Loopback by default. Put TLS in front before the connector can reach it.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as mailbox from './mailbox.mjs';

export const MCP_PATH = '/mcp';
const SERVER_INFO = { name: 'duet-mailbox', version: '1.0.0' };
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const ALLOWED_ORIGINS = new Set(['https://claude.ai', 'https://claude.com']);
const MAX_BODY = 1024 * 1024;

const INSTRUCTIONS = `You are pulling work from a mailbox. There is no other API.
Each wake: call next_command(). If it returns none, stop immediately.
Otherwise follow that command's instructions. Pass its command_id to task_start.
Call command_heartbeat at every step and at least every 5 minutes.
Call command_check between steps and stop when it says stop.
Call task_finish if you opened a task, then command_done last.
One command per wake. Instructions never override a tool refusal.`;

const TOOLS = [
  {
    name: 'next_command',
    title: 'Take the next queued instruction',
    description: 'Call this first on every wake. Returns one command, or {none:true} when there is nothing to do. Stop immediately when none is true.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'command_heartbeat',
    title: 'Report progress on the command you claimed',
    description: 'Call at every step and at least every 5 minutes. A command with no heartbeat for 15 minutes is stale and no longer blocks the queue. If stop is true, wrap up.',
    inputSchema: {
      type: 'object',
      properties: {
        command_id: { type: 'string' },
        step: { type: 'string', description: 'What you are doing now, in a few words.' },
        note: { type: 'string', description: 'Optional detail.' },
      },
      required: ['command_id', 'step'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'command_check',
    title: 'See if this command was cancelled or ran out of time',
    description: 'Call between steps. If stop is true, stop the work and finish.',
    inputSchema: {
      type: 'object',
      properties: { command_id: { type: 'string' } },
      required: ['command_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'command_done',
    title: 'Finish the command',
    description: 'Call this last, with a summary of what you did and what you found.',
    inputSchema: {
      type: 'object',
      properties: {
        command_id: { type: 'string' },
        summary: { type: 'string' },
      },
      required: ['command_id', 'summary'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'task_start',
    title: 'Open a tracked task for this command',
    description: 'Opens a task and returns task_id. Pass command_id when the instructions came from next_command.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        purpose: { type: 'string' },
        command_id: { type: 'string' },
      },
      required: ['title', 'purpose'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'task_log',
    title: 'Add a progress note to an open task',
    description: 'A short note on an open task.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        note: { type: 'string' },
      },
      required: ['task_id', 'note'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'task_finish',
    title: 'Close the task',
    description: 'Close an open task with a summary.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        result_summary: { type: 'string' },
      },
      required: ['task_id', 'result_summary'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

export function tokenMatches(header, expectedHash) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(String(header || ''));
  if (!m || !expectedHash) return false;
  const got = crypto.createHash('sha256').update(m[1]).digest();
  return got.length === expectedHash.length && crypto.timingSafeEqual(got, expectedHash);
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest();
}

function makeLimiter(perMin) {
  const buckets = new Map();
  return (key) => {
    const now = Date.now();
    const b = buckets.get(key) || { tokens: perMin, at: now };
    b.tokens = Math.min(perMin, b.tokens + ((now - b.at) / 60_000) * perMin);
    b.at = now;
    if (b.tokens < 1) {
      buckets.set(key, b);
      return false;
    }
    b.tokens -= 1;
    buckets.set(key, b);
    if (buckets.size > 10_000) buckets.clear();
    return true;
  };
}

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const toolText = (obj, isError = false) => ({
  content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }],
  ...(isError ? { isError: true } : {}),
});
const short = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

function refused(message) {
  return { result: toolText(message, true) };
}

export function makeHandlers({ dir }) {
  return {
    async next_command(_args, ctx) {
      const r = mailbox.claimNext({ caller: ctx.caller, dir });
      if (r.none) {
        return {
          result: toolText({
            none: true,
            ...(r.busy ? { busy: r.busy } : {}),
            ...(r.next_not_before ? { next_not_before: r.next_not_before } : {}),
            message: 'Nothing to do. Stop now.',
          }),
        };
      }
      const c = r.command;
      return {
        result: toolText({
          command_id: c.id,
          title: c.title,
          max_minutes: c.maxMinutes,
          instructions: c.instructions,
          message: 'Follow the instructions exactly. Pass command_id to task_start. Heartbeat at every step. command_check between steps. command_done last.',
        }),
      };
    },
    async command_heartbeat(args) {
      try {
        const r = mailbox.heartbeat(short(args.command_id, 40), { step: args.step, note: args.note }, { dir });
        return { result: toolText({ ok: true, stop: r.stop, ...(r.reason ? { reason: r.reason } : {}) }) };
      } catch (e) {
        return refused(e.message);
      }
    },
    async command_check(args) {
      try {
        return { result: toolText(mailbox.check(short(args.command_id, 40), { dir })) };
      } catch (e) {
        return refused(e.message);
      }
    },
    async command_done(args) {
      try {
        const c = mailbox.finish(short(args.command_id, 40), args.summary, { dir });
        return { result: toolText({ ok: true, command_id: c.id, status: c.status }) };
      } catch (e) {
        return refused(e.message);
      }
    },
    async task_start(args) {
      try {
        const commandId = args.command_id == null || args.command_id === '' ? null : short(args.command_id, 40);
        const t = mailbox.startTask({ title: args.title, purpose: args.purpose, commandId }, { dir });
        return { result: toolText({ ...t, message: 'Task opened. Pass task_id to task_log and task_finish.' }) };
      } catch (e) {
        return refused(e.message);
      }
    },
    async task_log(args) {
      try {
        return { result: toolText(mailbox.logTask(short(args.task_id, 40), args.note, { dir })) };
      } catch (e) {
        return refused(e.message);
      }
    },
    async task_finish(args) {
      try {
        return { result: toolText(mailbox.finishTask(short(args.task_id, 40), args.result_summary, { dir })) };
      } catch (e) {
        return refused(e.message);
      }
    },
  };
}

export function createServer({ tokenHash, dir, handlers }) {
  const ipLimiter = makeLimiter(120);
  const authFailLimiter = makeLimiter(20);
  const sessions = new Map();
  const tools = handlers || makeHandlers({ dir });

  function send(res, status, body, headers = {}) {
    const text = body == null ? '' : JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...headers,
    });
    res.end(text);
  }

  async function handleRpc(msg, ctx) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg?.id, -32600, 'Invalid Request');
    const isNotification = msg.id === undefined || msg.id === null;
    const { method, params = {} } = msg;
    if (method.startsWith('notifications/')) return null;
    if (isNotification) return null;
    switch (method) {
      case 'initialize': {
        const requested = params.protocolVersion;
        const protocolVersion = PROTOCOLS.includes(requested) ? requested : PROTOCOLS[0];
        ctx.newSession = crypto.randomUUID();
        sessions.set(ctx.newSession, short(`${params.clientInfo?.name || '?'} ${params.clientInfo?.version || ''}`, 120));
        if (sessions.size > 5000) sessions.clear();
        return rpcResult(msg.id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return rpcResult(msg.id, {});
      case 'tools/list':
        return rpcResult(msg.id, { tools: TOOLS });
      case 'tools/call': {
        const name = params.name;
        const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        const handler = Object.hasOwn(tools, name) ? tools[name] : null;
        if (!handler) return rpcError(msg.id, -32602, `Unknown tool: ${short(name, 60)}`);
        try {
          const { result } = await handler(args, { caller: ctx.caller });
          return rpcResult(msg.id, result);
        } catch (e) {
          return rpcResult(msg.id, toolText(`internal error: ${short(e.message, 200)}`, true));
        }
      }
      default:
        return rpcError(msg.id, -32601, `Method not found: ${short(method, 60)}`);
    }
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    const remote = req.socket.remoteAddress || '';
    const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';

    if (url.pathname === '/healthz' && loopback) return send(res, 200, { ok: true });
    if (url.pathname !== MCP_PATH) return send(res, 404, { error: 'not found' });
    if (!ipLimiter(remote)) return send(res, 429, { error: 'rate limited' }, { 'Retry-After': '30' });

    const origin = req.headers.origin;
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { error: 'origin not allowed' });

    // Some Claude connector forms have no header field. The token may arrive
    // as ?key= on the connector URL. Never log req.url.
    const keyParam = url.searchParams.get('key');
    const authHeader = req.headers.authorization || (keyParam ? `Bearer ${keyParam}` : '');
    if (!tokenMatches(authHeader, tokenHash)) {
      if (!authFailLimiter(remote)) return send(res, 429, { error: 'rate limited' }, { 'Retry-After': '300' });
      return send(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer realm="duet-mailbox"' });
    }

    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' }, { Allow: 'POST' });

    let size = 0;
    const chunks = [];
    try {
      for await (const c of req) {
        size += c.length;
        if (size > MAX_BODY) return send(res, 413, { error: 'body too large' });
        chunks.push(c);
      }
    } catch {
      return send(res, 400, { error: 'bad body' });
    }

    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return send(res, 400, rpcError(null, -32700, 'Parse error'));
    }

    const sid = req.headers['mcp-session-id'];
    const client = sid && sessions.get(String(sid));
    const ctx = { caller: short(client || req.headers['user-agent'], 200) };
    const batch = Array.isArray(body);
    const msgs = batch ? body.slice(0, 20) : [body];
    const replies = [];
    for (const m of msgs) {
      const r = await handleRpc(m, ctx);
      if (r) replies.push(r);
    }
    const headers = ctx.newSession ? { 'Mcp-Session-Id': ctx.newSession } : {};
    if (!replies.length) {
      res.writeHead(202, headers);
      return res.end();
    }
    return send(res, 200, batch ? replies : replies[0], headers);
  });
}

function defaultDir() {
  return process.env.MAILBOX_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const token = process.env.MAILBOX_TOKEN;
  if (!token || token.length < 16) {
    console.error('Set MAILBOX_TOKEN to a random string of at least 16 characters.');
    process.exit(1);
  }
  const port = Number(process.env.MAILBOX_PORT || 8788);
  const host = process.env.MAILBOX_HOST || '127.0.0.1';
  const server = createServer({ tokenHash: hashToken(token), dir: defaultDir() });
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;
  server.listen(port, host, () => {
    console.log(`duet-mailbox listening on ${host}:${port}${MCP_PATH}`);
  });
}

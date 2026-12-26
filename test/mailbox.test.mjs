import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  addCommand, cancelCommand, check, claimNext, finish, getCommand, heartbeat, listCommands, requeueCommand, startTask,
} from '../src/mailbox.mjs';
import { createServer, hashToken, MCP_PATH } from '../src/server.mjs';

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-'));
}

const at = (iso) => Date.parse(iso);

test('claims the oldest due command and holds the queue until it finishes', () => {
  const d = dir();
  const t0 = at('2026-12-26T15:00:00Z');
  addCommand({ title: 'first', instructions: 'do the first thing' }, { dir: d, now: t0 });
  addCommand({ title: 'second', instructions: 'do the second thing', notBefore: '2026-12-26T18:00:00Z' }, { dir: d, now: t0 + 1 });
  addCommand({ title: 'third', instructions: 'do the third thing' }, { dir: d, now: t0 + 2 });

  const first = claimNext({ caller: 'duet', dir: d, now: t0 + 1000 });
  assert.equal(first.command.title, 'first');
  assert.equal(first.command.status, 'claimed');

  const busy = claimNext({ dir: d, now: t0 + 2000 });
  assert.equal(busy.none, true);
  assert.equal(busy.busy, 'C-1');

  heartbeat('C-1', { step: 'reading' }, { dir: d, now: t0 + 3000 });
  const mid = check('C-1', { dir: d, now: t0 + 3000 });
  assert.equal(mid.stop, false);
  assert.equal(mid.status, 'running');

  finish('C-1', 'first is done', { dir: d, now: t0 + 4000 });
  const next = claimNext({ dir: d, now: t0 + 5000 });
  assert.equal(next.command.id, 'C-3');
});

test('a future command stays queued, and a silent claim goes stale', () => {
  const d = dir();
  const t0 = at('2026-12-26T15:00:00Z');
  addCommand({ title: 'later', instructions: 'wait', notBefore: '2026-12-26T16:00:00Z' }, { dir: d, now: t0 });
  const early = claimNext({ dir: d, now: t0 + 1000 });
  assert.equal(early.none, true);
  assert.equal(Date.parse(early.next_not_before), at('2026-12-26T16:00:00Z'));

  addCommand({ title: 'now', instructions: 'go' }, { dir: d, now: t0 + 2000 });
  const claimed = claimNext({ dir: d, now: t0 + 3000 });
  assert.equal(claimed.command.id, 'C-2');

  const later = at('2026-12-26T16:00:01Z');
  const stuck = claimNext({ dir: d, now: later });
  assert.equal(stuck.command.title, 'later');
  assert.equal(getCommand('C-2', { dir: d, now: later }).shown, 'stale');
});

test('cancel and the time limit both tell the worker to stop', () => {
  const d = dir();
  const t0 = at('2026-12-26T15:00:00Z');
  addCommand({ title: 'short', instructions: 'be quick', maxMinutes: 10 }, { dir: d, now: t0 });
  claimNext({ dir: d, now: t0 });
  const late = heartbeat('C-1', { step: 'still going' }, { dir: d, now: t0 + 11 * 60_000 });
  assert.equal(late.stop, true);
  assert.match(late.reason, /10-minute/);

  addCommand({ title: 'stoppable', instructions: 'you may be cancelled' }, { dir: d, now: t0 });
  finish('C-1', 'wrapped up', { dir: d, now: t0 + 11 * 60_000 });
  claimNext({ dir: d, now: t0 + 12 * 60_000 });
  cancelCommand('C-2', 'changed my mind', { dir: d, now: t0 + 13 * 60_000 });
  const stopped = check('C-2', { dir: d, now: t0 + 13 * 60_000 });
  assert.equal(stopped.stop, true);
  assert.match(stopped.reason, /changed my mind/);

  requeueCommand('C-2', { dir: d, now: t0 + 14 * 60_000 });
  assert.equal(listCommands({ dir: d, now: t0 + 14 * 60_000 }).find((c) => c.id === 'C-2').status, 'queued');
});

test('a task can only start on a live claim', () => {
  const d = dir();
  const t0 = at('2026-12-26T15:00:00Z');
  addCommand({ title: 'work', instructions: 'open a task' }, { dir: d, now: t0 });
  assert.throws(() => startTask({ title: 't', purpose: 'p', commandId: 'C-1' }, { dir: d, now: t0 }), /queued/);
  claimNext({ dir: d, now: t0 });
  const task = startTask({ title: 't', purpose: 'why', commandId: 'C-1' }, { dir: d, now: t0 });
  assert.equal(task.task_id, 'T-1');
  assert.deepEqual(getCommand('C-1', { dir: d, now: t0 }).taskIds, ['T-1']);
});

test('the HTTP server refuses a missing token and hands Duet one command', async () => {
  const d = dir();
  const token = 'test-token-value-0123456789';
  addCommand({ title: 'hello', instructions: 'say hello' }, { dir: d });
  const server = createServer({ tokenHash: hashToken(token), dir: d });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}${MCP_PATH}`;
  try {
    const denied = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(denied.status, 401);

    const call = (method, params, id) => fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    }).then((r) => r.json());

    const init = await call('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'test', version: '0' } }, 1);
    assert.equal(init.result.serverInfo.name, 'duet-mailbox');
    assert.equal(init.result.protocolVersion, '2025-06-18');

    const tools = await call('tools/list', {}, 2);
    assert.ok(tools.result.tools.some((tool) => tool.name === 'next_command'));

    const job = await call('tools/call', { name: 'next_command', arguments: {} }, 3);
    const body = JSON.parse(job.result.content[0].text);
    assert.equal(body.command_id, 'C-1');
    assert.equal(body.title, 'hello');

    const again = await call('tools/call', { name: 'next_command', arguments: {} }, 4);
    assert.equal(JSON.parse(again.result.content[0].text).none, true);

    const wrongOrigin = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'https://example.com' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
    });
    assert.equal(wrongOrigin.status, 403);

    const viaKey = await fetch(`${url}?key=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' }),
    });
    assert.equal(viaKey.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

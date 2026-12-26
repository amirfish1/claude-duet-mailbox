// Command mailbox. Your side queues one instruction. Claude Duet claims it
// by calling next_command, heartbeats while it works, and calls command_done.
//
// Status: queued -> claimed (next_command) -> running (first heartbeat) -> done
//         cancelled is allowed any time before done.
// 'stale' is not stored. A claimed or running command with no heartbeat for
// STALE_MS is stale: it no longer blocks the queue, and it can be requeued.
import fs from 'node:fs';
import path from 'node:path';

export const STALE_MS = 15 * 60_000;
export const MAX_INSTRUCTIONS = 60_000;
const MAX_HEARTBEATS = 200;
const ACTIVE = ['claimed', 'running'];

const fileOf = (dir) => path.join(dir, 'state.json');

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withLock(dir, fn) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = `${fileOf(dir)}.lock`;
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx', 0o600));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch { /* the holder just released it */ }
      if (Date.now() > deadline) throw new Error('state.json is locked; try again');
      sleepMs(25);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

export function loadState(dir) {
  try {
    const db = JSON.parse(fs.readFileSync(fileOf(dir), 'utf8'));
    return {
      seq: db.seq || 0,
      taskSeq: db.taskSeq || 0,
      commands: db.commands || {},
      tasks: db.tasks || {},
    };
  } catch {
    return { seq: 0, taskSeq: 0, commands: {}, tasks: {} };
  }
}

function save(dir, db) {
  const f = fileOf(dir);
  const tmp = `${f}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(db, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, f);
}

function mutate(dir, fn) {
  return withLock(dir, () => {
    const db = loadState(dir);
    const out = fn(db);
    save(dir, db);
    return out;
  });
}

const short = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const lastBeat = (c) => Date.parse(c.lastHeartbeatAt || c.claimedAt || c.createdAt);

export const isStale = (c, now = Date.now()) => ACTIVE.includes(c.status) && now - lastBeat(c) > STALE_MS;
export const shownStatus = (c, now = Date.now()) => (isStale(c, now) ? 'stale' : c.status);
const overTime = (c, now) => ACTIVE.includes(c.status) && c.maxMinutes && now - Date.parse(c.claimedAt) > c.maxMinutes * 60_000;

export function addCommand({ title, instructions, notBefore, maxMinutes, createdBy = 'cli' }, { dir, now = Date.now() }) {
  const t = short(title, 200);
  if (!t) throw new Error('title is required');
  const text = String(instructions ?? '').trim();
  if (!text) throw new Error('instructions are required');
  if (text.length > MAX_INSTRUCTIONS) throw new Error(`instructions are longer than ${MAX_INSTRUCTIONS} characters`);
  let nb = null;
  if (notBefore) {
    const ms = Date.parse(notBefore);
    if (Number.isNaN(ms)) throw new Error('notBefore must be an ISO date/time');
    nb = new Date(ms).toISOString();
  }
  const mm = maxMinutes == null || maxMinutes === '' ? 60 : Number(maxMinutes);
  if (!Number.isInteger(mm) || mm < 1 || mm > 600) throw new Error('maxMinutes must be a whole number from 1 to 600');
  return mutate(dir, (db) => {
    db.seq += 1;
    const id = `C-${db.seq}`;
    db.commands[id] = {
      id,
      title: t,
      instructions: text,
      notBefore: nb,
      maxMinutes: mm,
      status: 'queued',
      createdAt: new Date(now).toISOString(),
      createdBy: short(createdBy, 80),
      heartbeats: [],
      taskIds: [],
      requeues: 0,
    };
    return publicCommand(db.commands[id], now);
  });
}

function publicCommand(c, now) {
  return {
    id: c.id,
    title: c.title,
    status: c.status,
    shown: shownStatus(c, now),
    maxMinutes: c.maxMinutes,
    notBefore: c.notBefore,
    createdAt: c.createdAt,
    claimedAt: c.claimedAt,
    finishedAt: c.finishedAt,
    summary: c.summary,
    cancelReason: c.cancelReason,
    taskIds: c.taskIds,
    requeues: c.requeues,
    heartbeats: c.heartbeats,
  };
}

export function listCommands({ dir, all = false, now = Date.now() } = {}) {
  const rows = Object.values(loadState(dir).commands)
    .sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)));
  return rows
    .map((c) => publicCommand(c, now))
    .filter((c) => all || !['done', 'cancelled'].includes(c.status) || now - Date.parse(c.finishedAt || c.createdAt) < 3 * 86400_000);
}

export function getCommand(id, { dir, now = Date.now() } = {}) {
  const c = loadState(dir).commands[String(id || '').trim()];
  if (!c) return null;
  return { ...publicCommand(c, now), instructions: c.instructions };
}

export function cancelCommand(id, reason = '', { dir, now = Date.now() }) {
  return mutate(dir, (db) => {
    const c = db.commands[id];
    if (!c) throw new Error(`no command ${id}`);
    if (c.status === 'done' || c.status === 'cancelled') throw new Error(`${id} is already ${c.status}`);
    c.status = 'cancelled';
    c.finishedAt = new Date(now).toISOString();
    c.cancelReason = short(reason, 300) || undefined;
    return publicCommand(c, now);
  });
}

export function requeueCommand(id, { dir, now = Date.now(), force = false }) {
  return mutate(dir, (db) => {
    const c = db.commands[id];
    if (!c) throw new Error(`no command ${id}`);
    if (!(isStale(c, now) || c.status === 'cancelled' || (force && ACTIVE.includes(c.status)))) {
      throw new Error(`${id} is ${shownStatus(c, now)}; only a stale or cancelled command can be requeued`);
    }
    c.status = 'queued';
    c.requeues = (c.requeues || 0) + 1;
    c.requeuedAt = new Date(now).toISOString();
    for (const k of ['claimedAt', 'claimedBy', 'lastHeartbeatAt', 'finishedAt', 'cancelReason', 'summary']) delete c[k];
    return publicCommand(c, now);
  });
}

/**
 * Oldest due queued command, marked claimed. While another command is
 * claimed or running and not stale, nothing else is handed out.
 */
export function claimNext({ caller = '', dir, now = Date.now() }) {
  return mutate(dir, (db) => {
    const all = Object.values(db.commands);
    const busy = all.find((c) => ACTIVE.includes(c.status) && !isStale(c, now));
    if (busy) return { none: true, busy: busy.id };
    const due = all
      .filter((c) => c.status === 'queued' && (!c.notBefore || Date.parse(c.notBefore) <= now))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || Number(a.id.slice(2)) - Number(b.id.slice(2)));
    const c = due[0];
    if (!c) {
      const later = all.filter((x) => x.status === 'queued').map((x) => x.notBefore).filter(Boolean).sort()[0];
      return { none: true, ...(later ? { next_not_before: later } : {}) };
    }
    c.status = 'claimed';
    c.claimedAt = new Date(now).toISOString();
    c.claimedBy = short(caller, 200);
    c.lastHeartbeatAt = c.claimedAt;
    return { command: c };
  });
}

export function heartbeat(id, { step, note }, { dir, now = Date.now() }) {
  return mutate(dir, (db) => {
    const c = db.commands[id];
    if (!c) throw new Error(`unknown command_id ${id}`);
    if (c.status === 'cancelled') return { stop: true, reason: 'cancelled' };
    if (c.status === 'done') return { stop: true, reason: 'already done' };
    if (c.status === 'queued') throw new Error(`${id} is not claimed; call next_command`);
    const at = new Date(now).toISOString();
    c.heartbeats.push({ at, step: short(step, 200), note: short(note, 1000) || undefined });
    if (c.heartbeats.length > MAX_HEARTBEATS) c.heartbeats.splice(0, c.heartbeats.length - MAX_HEARTBEATS);
    c.lastHeartbeatAt = at;
    c.status = 'running';
    const late = overTime(c, now);
    return {
      stop: Boolean(late),
      ...(late ? { reason: `over its ${c.maxMinutes}-minute limit: wrap up and call command_done` } : {}),
    };
  });
}

export function check(id, { dir, now = Date.now() }) {
  const c = loadState(dir).commands[id];
  if (!c) throw new Error(`unknown command_id ${id}`);
  const cancelled = c.status === 'cancelled';
  const late = overTime(c, now);
  return {
    command_id: id,
    status: shownStatus(c, now),
    stop: cancelled || c.status === 'done' || Boolean(late),
    ...(cancelled ? { reason: `cancelled${c.cancelReason ? `: ${c.cancelReason}` : ''}` } : {}),
    ...(!cancelled && c.status === 'done' ? { reason: 'already done' } : {}),
    ...(!cancelled && c.status !== 'done' && late ? { reason: `over its ${c.maxMinutes}-minute limit: wrap up and call command_done` } : {}),
    ...(ACTIVE.includes(c.status) ? { minutes_left: Math.max(0, Math.round(c.maxMinutes - (now - Date.parse(c.claimedAt)) / 60_000)) } : {}),
  };
}

export function finish(id, summary, { dir, now = Date.now() }) {
  return mutate(dir, (db) => {
    const c = db.commands[id];
    if (!c) throw new Error(`unknown command_id ${id}`);
    if (c.status === 'queued') throw new Error(`${id} was never claimed`);
    if (c.status === 'done') throw new Error(`${id} is already done`);
    const text = short(summary, 3000);
    if (!text) throw new Error('summary is required');
    c.summary = text;
    c.finishedAt = new Date(now).toISOString();
    if (c.status !== 'cancelled') c.status = 'done';
    return publicCommand(c, now);
  });
}

export function startTask({ title, purpose, commandId }, { dir, now = Date.now() }) {
  const t = short(title, 140);
  const p = short(purpose, 1500);
  if (!t || !p) throw new Error('title and purpose are both required');
  return mutate(dir, (db) => {
    if (commandId) {
      const c = db.commands[commandId];
      if (!c) throw new Error(`unknown command_id ${commandId}`);
      if (!ACTIVE.includes(c.status) || isStale(c, now)) {
        throw new Error(`command ${commandId} is ${shownStatus(c, now)}; only a live claimed command can start a task`);
      }
    }
    db.taskSeq += 1;
    const id = `T-${db.taskSeq}`;
    db.tasks[id] = {
      id,
      title: t,
      purpose: p,
      status: 'open',
      commandId: commandId || null,
      notes: [],
      createdAt: new Date(now).toISOString(),
    };
    if (commandId && !db.commands[commandId].taskIds.includes(id)) db.commands[commandId].taskIds.push(id);
    return { task_id: id, ...(commandId ? { command_id: commandId } : {}) };
  });
}

export function logTask(id, note, { dir, now = Date.now() }) {
  return mutate(dir, (db) => {
    const t = db.tasks[id];
    if (!t) throw new Error(`unknown task_id ${id}`);
    if (t.status !== 'open') throw new Error(`${id} is ${t.status}`);
    const text = short(note, 1500);
    if (!text) throw new Error('note is required');
    t.notes.push({ at: new Date(now).toISOString(), note: text });
    return { ok: true };
  });
}

export function finishTask(id, summary, { dir, now = Date.now() }) {
  return mutate(dir, (db) => {
    const t = db.tasks[id];
    if (!t) throw new Error(`unknown task_id ${id}`);
    if (t.status !== 'open') throw new Error(`${id} is already ${t.status}`);
    const text = short(summary, 1500);
    if (!text) throw new Error('result_summary is required');
    t.status = 'closed';
    t.summary = text;
    t.finishedAt = new Date(now).toISOString();
    return { ok: true, task_id: id, closed: true };
  });
}

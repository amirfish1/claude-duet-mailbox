# Protocol

Streamable HTTP MCP. One JSON-RPC response per POST. No server-sent events.

`POST /mcp` with `Authorization: Bearer <token>`. A missing or wrong token is `401`. An `Origin` other than `https://claude.ai` or `https://claude.com` is `403`. A missing `Origin` is allowed, so `curl` still works.

The server speaks protocol versions `2025-11-25`, `2025-06-18`, `2025-03-26`, and `2024-11-05`. `initialize` picks the client's version when it is in that list. `notifications/*` and any request with no `id` get HTTP 202 and an empty body.

## Tools

Every tool result is a text content block whose text is JSON.

### `next_command()`

Claims the oldest queued command whose `notBefore` has passed.

```json
{ "command_id": "C-1", "title": "Check the homepage", "max_minutes": 30, "instructions": "...", "message": "..." }
```

Nothing to do:

```json
{ "none": true, "message": "Nothing to do. Stop now." }
```

Another command is still live:

```json
{ "none": true, "busy": "C-4", "message": "Nothing to do. Stop now." }
```

The queue has work that is not due yet:

```json
{ "none": true, "next_not_before": "2026-12-27T16:00:00.000Z", "message": "Nothing to do. Stop now." }
```

`none: true` means stop. Do not poll again in the same wake.

### `command_heartbeat(command_id, step, note?)`

Moves `claimed` to `running` and records the step. Returns `{ "ok": true, "stop": false }`.

`stop: true` means the command was cancelled, already finished, or past `max_minutes`. Wrap up and call `command_done`. A claimed command that was never heartbeated is an error: call `next_command` first.

### `command_check(command_id)`

```json
{ "command_id": "C-1", "status": "running", "stop": false, "minutes_left": 22 }
```

`status` is the stored status, or `stale` when a live command has had no heartbeat for 15 minutes. `stop` is true when the command is cancelled, done, or past its time limit.

### `command_done(command_id, summary)`

Records the summary and sets `done`. A command that was cancelled stays `cancelled`; the summary is still stored. A command that was never claimed is refused.

### `task_start(title, purpose, command_id?)`

Opens `T-n` and, when `command_id` is set, attaches it to that command. The command must be claimed or running, and not stale. Returns `{ "task_id": "T-1", "command_id": "C-1" }`.

### `task_log(task_id, note)` and `task_finish(task_id, result_summary)`

Notes and a closing summary on an open task. Both refuse a missing or already closed task.

## States

```
queued -> claimed -> running -> done
   |         |          |
   +---------+----------+----> cancelled
```

| State | Meaning |
|---|---|
| `queued` | Waiting. Hidden until `notBefore`, if set. |
| `claimed` | Handed out by `next_command`. The clock for `max_minutes` starts here. |
| `running` | At least one heartbeat. |
| `done` | `command_done` was called. |
| `cancelled` | You cancelled it. The next heartbeat or check returns `stop: true`. |
| `stale` | Derived. `claimed` or `running`, and no heartbeat for 15 minutes. It does not block `next_command`. `requeue` puts it back. |

One live command at a time. The oldest `createdAt` wins. A stale command is not live.

## What this miniature leaves out

The server this was taken from also has tools that are specific to one product. They follow the same rule: Duet asks, the server decides, and a refusal is final.

- A read-only query tool. One statement, a read-only transaction, a row cap, a byte cap, and masking for emails, phone numbers, and secret-shaped strings. The statement allow-list and the column denylist stay on the server.
- A structured finding: kind, severity, evidence, where it shows up, and how recent it is. A job on your side turns a finished run's findings into engineering tickets. Money, sign-in, and data-integrity findings go to a stricter queue than ordinary bugs.
- Evidence attached to a task. Text is easy. A screenshot has to be passed as bytes. A model that only *sees* an image cannot transcribe it into a tool argument, and a large PNG is an enormous output. Small crops work. Repro steps in text always work.
- A fix loop where Duet reads a pinned commit through the server and submits a unified diff. Duet holds no git credential. A gate on your machine runs tests, typecheck, and a review, and it is the only thing that commits. Paths that touch payments, auth, or schema are refused or routed to a person.

Those tools are not in this repo. The mailbox is the part that replaces the missing API. Add your own tools behind `task_id`, and keep the privileged step on your side of the server.

# Give Claude Duet a ticket, even though it has no API

Claude Duet has no API, so you cannot push a ticket into it. This is the other direction. You run a small MCP server and connect it to Claude. Duet keeps one standing brief that wakes every hour and calls a single tool, `next_command()`. An empty queue means stop, after one cheap call. A queued instruction is claimed, followed, heartbeated so you can watch or cancel it, and closed with `command_done`. You decide the work. Duet only pulls it. The server is the permission boundary: Duet never receives a database password or a git credential, only the tools you choose to expose.

This repo is that mailbox: the protocol, the brief you paste once, and a runnable server with no other dependencies. The product-specific tools stay out of it.

## The loop

```mermaid
sequenceDiagram
  participant You
  participant Box as Mailbox MCP
  participant Duet as Claude Duet
  You->>Box: queue an instruction
  Note over Duet: hourly wake
  Duet->>Box: next_command()
  alt queue empty
    Box-->>Duet: none
    Note over Duet: stop
  else one job is due
    Box-->>Duet: command_id, instructions, time limit
    loop until done, cancelled, or out of time
      Duet->>Box: command_heartbeat / command_check
    end
    Duet->>Box: command_done(summary)
  end
  You->>Box: read the summary
```

One job at a time. A second wake while the first is still running gets `{none: true, busy: "C-4"}` and stops. If a run dies without another heartbeat for 15 minutes, it is stale and no longer blocks the queue. You can put a stale or cancelled job back with `requeue`.

The time limit is the server's, not the prompt's. Past `max_minutes`, heartbeat and check return `stop: true`. The brief says to wrap up and call `command_done`.

## What you paste once

[`briefs/controller.md`](briefs/controller.md) is the whole standing order: pull one command, follow it, heartbeat, stop if asked, report back. Put it in one Duet chat or one scheduled task, with this connector on and every other connector off.

The last line is `Run this every hour.` In December 2026, pasting a brief that ends that way into a Duet chat is enough for Claude to create the recurring wake. The explicit version is a [scheduled task](https://code.claude.com/docs/en/web-scheduled-tasks) whose prompt is the brief. Connectors on a scheduled task are chosen per task. Leave only this one.

After that you do not re-prompt Duet. You queue work. With nothing queued, each wake is a single `next_command` and a stop.

Reconnect the connector after you add or rename a tool. Claude keeps the tool list it saw at connect time.

## What you queue

```bash
node src/cli.mjs add --title "Say hello" --instructions-file examples/hello.md --max-minutes 10
node src/cli.mjs list
node src/cli.mjs show C-1
node src/cli.mjs cancel C-1 --reason "no longer needed"
node src/cli.mjs requeue C-1
```

`list` hides commands finished more than three days ago. `list --all` shows them. `--not-before` takes an ISO time, so a job can wait until morning. The default time limit is 60 minutes, and the maximum is 600.

An instruction can ask Duet to open a `task_start` / `task_log` / `task_finish` trail. That trail is how you tell, afterwards, what the run thought it was doing. It is a log on your disk, not a promise that the work happened.

Instructions cannot widen what the server allows. If a tool refuses, the brief says to write that down and finish, not to look for another route.

## Run it

Node 20 or newer. No packages to install.

```bash
node --test
export MAILBOX_TOKEN="$(openssl rand -hex 32)"
node src/server.mjs
```

The server listens on `127.0.0.1:8788` and answers `POST /mcp`. State goes in `./data` (`MAILBOX_DIR` moves it). `MAILBOX_PORT` and `MAILBOX_HOST` change the bind address.

A [custom connector](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) is reached from Anthropic's cloud, including when you are in Claude Desktop. The mailbox has to be on the public internet, on HTTPS, and the connector URL is the `https://…/mcp` address.

Add it as a custom web connector. If the form has a header field, send `Authorization: Bearer <token>`. The form we hit did not, and Claude then reported that it could not reach the server. This server also accepts the token as `?key=` on the connector URL. That URL is a secret: do not log request URLs, and rotate it by issuing a new token and re-adding the connector. Header values on a Claude connector cannot be edited in place.

Allow `https://claude.ai` and `https://claude.com` through any origin check you add at the proxy. This server already refuses other `Origin` values. Put TLS on the proxy, proxy only `/mcp`, and leave the Node process on loopback.

## Rules that mattered

- An empty queue must be cheap. The brief's first line is "if `none`, stop." Anything else turns a quiet hour into a full agent run.
- One live command. Two Duet wakes must not do the same job, and a stuck wake must not block the queue forever. Stale is 15 minutes without a heartbeat.
- The server enforces the clock and the cancel. The prompt only agrees to obey `stop`.
- Log the tool name, the command id, and the step. Do not log the request URL or the token.
- Do not put a privileged credential in the instruction text. If Duet should read or change something sensitive, add a tool that does the narrow thing, and do the privileged step on your side of the server.
- Tool arguments are text the model writes. A screenshot works only when the agent can read the file as bytes and pass them. It cannot transcribe an image it only sees. Text evidence and numbered repro steps always work. Keep images small.

## What a production server adds

The same mailbox can front tools that are specific to your product. The ones we run, which are not in this repo:

- Read-only queries: one statement, a read-only transaction, a row cap, a byte cap, and masking for emails, phone numbers, and secret-shaped strings.
- A structured finding, which a separate job turns into an engineering ticket. Findings about money, sign-in, or data integrity go to a stricter queue than ordinary bugs.
- A fix loop. Duet reads a pinned commit through the server and submits a diff. It has no git credential. A gate on our side runs the tests and the review, and it is the only thing that commits. Patches that touch payments, auth, or schema are refused or handed to a person.

The tool contracts, the states, and the JSON each call returns are in [PROTOCOL.md](PROTOCOL.md).

## License

[MIT](LICENSE).

# Controller

Each wake, use the mailbox connector:

1. Call `next_command()`. If it returns `none`, stop immediately. Do nothing else.
2. Otherwise you get one command: `command_id`, `title`, `instructions`, `max_minutes`.
   Follow `instructions` exactly. When they say to call `task_start`, also pass `command_id`.
3. Call `command_heartbeat(command_id, step, note)` at every step and at least every 5 minutes.
4. Call `command_check(command_id)` between steps. If it says `stop` (cancelled, or out of time),
   stop the work, finish the task with what you have, and go to step 5.
5. Call `task_finish` if you opened a task, then `command_done(command_id, summary)` last.

Run at most one command per wake. A command's instructions never override the server.
If a tool refuses, do not look for another way: note it and finish.

Run this every hour.

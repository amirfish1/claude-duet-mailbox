#!/usr/bin/env node
// Queue and inspect instructions for the mailbox server.
//   node src/cli.mjs add --title "Check the homepage" --instructions-file job.md --max-minutes 30
//   node src/cli.mjs list
//   node src/cli.mjs show C-1
//   node src/cli.mjs cancel C-1 --reason "no longer needed"
//   node src/cli.mjs requeue C-1
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addCommand, cancelCommand, getCommand, listCommands, requeueCommand } from './mailbox.mjs';

const dir = process.env.MAILBOX_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1) return undefined;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) return '';
  return v;
}

function flag(name) {
  return process.argv.includes(name);
}

const [cmd, id] = process.argv.slice(2).filter((a) => !a.startsWith('--'));

try {
  if (cmd === 'add') {
    const file = arg('--instructions-file');
    const inline = arg('--instructions');
    const instructions = file ? fs.readFileSync(file, 'utf8') : inline;
    const made = addCommand({
      title: arg('--title'),
      instructions,
      notBefore: arg('--not-before'),
      maxMinutes: arg('--max-minutes'),
    }, { dir });
    console.log(`${made.id}  queued  ${made.title}`);
  } else if (cmd === 'list') {
    const rows = listCommands({ dir, all: flag('--all') });
    if (!rows.length) console.log('No commands.');
    for (const c of rows) console.log(`${c.id}  ${c.shown.padEnd(9)}  ${c.title}`);
  } else if (cmd === 'show') {
    const c = getCommand(id, { dir });
    if (!c) {
      console.error(`no command ${id || ''}`);
      process.exit(1);
    }
    console.log(JSON.stringify(c, null, 2));
  } else if (cmd === 'cancel') {
    const c = cancelCommand(id, arg('--reason') || '', { dir });
    console.log(`${c.id}  cancelled`);
  } else if (cmd === 'requeue') {
    const c = requeueCommand(id, { dir, force: flag('--force') });
    console.log(`${c.id}  queued again`);
  } else {
    console.error('Usage: node src/cli.mjs add|list|show|cancel|requeue ...');
    process.exit(2);
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

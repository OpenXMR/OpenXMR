#!/usr/bin/env node
// Keeps TASKS.md honest: marks tasks in progress or done and recomputes the status table.
//
//   node infra/scripts/tasks.mjs start BR-01 BR-02
//   node infra/scripts/tasks.mjs done  BR-01 BR-02 --note "forge test: 120 passed, re-run by the reviewer"
//   node infra/scripts/tasks.mjs count            (prints totals per workstream)
//   node infra/scripts/tasks.mjs count --check    (exit 1 if the table and the task lines disagree)
//
// No dependencies. Dates are UTC.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const FILE = fileURLToPath(new URL('../../TASKS.md', import.meta.url));
const TASK = /^- \[( |~|x)\] \*\*([A-Z][A-Z0-9]-\d+)\*\*/;
const ROW = /^\| (\d+) \| ([^|]+) \| ([A-Z][A-Z0-9]) \| (\d+) \| (\d+) \|$/;
const ALL = /^\| \| \*\*All\*\* \| \| \*\*(\d+)\*\* \| \*\*(\d+)\*\* \|$/;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function tally(lines) {
  const stats = new Map();
  for (const line of lines) {
    const m = TASK.exec(line);
    if (!m) continue;
    const prefix = m[2].slice(0, 2);
    const s = stats.get(prefix) ?? { total: 0, done: 0, active: 0 };
    s.total += 1;
    if (m[1] === 'x') s.done += 1;
    if (m[1] === '~') s.active += 1;
    stats.set(prefix, s);
  }
  return stats;
}

function rewriteTable(lines, stats) {
  let total = 0;
  let done = 0;
  for (const s of stats.values()) {
    total += s.total;
    done += s.done;
  }
  return lines.map((line) => {
    const row = ROW.exec(line);
    if (row) {
      const s = stats.get(row[3]) ?? { total: 0, done: 0 };
      return `| ${row[1]} | ${row[2].trim()} | ${row[3]} | ${s.total} | ${s.done} |`;
    }
    if (ALL.test(line)) return `| | **All** | | **${total}** | **${done}** |`;
    return line;
  });
}

const [command, ...rest] = process.argv.slice(2);
const text = readFileSync(FILE, 'utf8');
const lines = text.split('\n');

if (command === 'count') {
  const stats = tally(lines);
  let total = 0;
  let done = 0;
  let active = 0;
  for (const [prefix, s] of stats) {
    console.log(`${prefix}  total ${String(s.total).padStart(3)}  in progress ${String(s.active).padStart(3)}  done ${String(s.done).padStart(3)}`);
    total += s.total;
    done += s.done;
    active += s.active;
  }
  console.log(`ALL total ${total}  in progress ${active}  done ${done}`);
  if (rest.includes('--check')) {
    const expected = rewriteTable(lines, stats).join('\n');
    if (expected !== text) fail('TASKS.md: the status table does not match the task lines');
  }
} else if (command === 'done' || command === 'start') {
  const noteAt = rest.indexOf('--note');
  const note = noteAt >= 0 ? rest[noteAt + 1] : undefined;
  const ids = (noteAt >= 0 ? rest.slice(0, noteAt) : rest).filter((a) => !a.startsWith('--'));
  if (ids.length === 0) fail('give at least one task ID');
  if (command === 'done' && !note) fail('done needs --note "how it was verified"');
  const date = new Date().toISOString().slice(0, 10);
  const missing = new Set(ids);
  const updated = lines.map((line) => {
    const m = TASK.exec(line);
    if (!m || !missing.has(m[2])) return line;
    missing.delete(m[2]);
    const body = line.slice(5).replace(/ · \*\*DONE\*\* .*$/, '');
    if (command === 'start') return m[1] === 'x' ? line : `- [~]${body}`;
    return `- [x]${body} · **DONE** ${date} — ${note}`;
  });
  if (missing.size > 0) fail(`unknown task ID: ${[...missing].join(', ')}`);
  writeFileSync(FILE, rewriteTable(updated, tally(updated)).join('\n'));
  console.log(`${command}: ${ids.join(', ')}`);
} else {
  fail('usage: tasks.mjs start|done|count …  (see the header of this file)');
}

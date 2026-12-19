// The server and the terminal race to cancel or claim the same file. Only
// the winner of unlink vs rename can report success, even for identical text.
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { root, isTaskId } from './lib.mjs';

function box(id) {
  if (!isTaskId(id)) throw new Error('invalid task id');
  return join(root(), 'inbox', id);
}

export function promptId() {
  return `${Date.now()}_${randomUUID()}`;
}

export function enqueue(id, message, legacy = false) {
  const dir = box(id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Only old terminals and Remote consume .json directly. Never let one
  // swallow a message intended for the new, session-bound scheduler.
  const name = promptId() + (legacy ? '.json' : '.prompt');
  const path = join(dir, name);
  writeFileSync(path + '.tmp', JSON.stringify(message), { mode: 0o600, flag: 'wx' });
  renameSync(path + '.tmp', path);
  return name;
}

export function pending(id) {
  const dir = box(id);
  let files;
  try { files = readdirSync(dir); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const items = [];
  for (const name of files.sort()) {
    if (!/^\d+_[a-f0-9-]+\.(json|prompt)$/.test(name)) continue;
    try {
      const item = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (typeof item?.text === 'string' && item.text.trim()) items.push({ ...item, id: name });
    } catch (e) {
      if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
    }
  }
  return items.sort((a,b) => Number(b.mode === 'now') - Number(a.mode === 'now'));
}

export function cancel(id, name) {
  if (!pending(id).some(item => item.id === name)) return false;
  try { unlinkSync(join(box(id), name)); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

export async function deliver(id, item, send) {
  const path = join(box(id), item.id);
  const claimed = path + '.taken' + process.pid;
  try { renameSync(path, claimed); }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  try { await send(item.text); }
  catch (e) { renameSync(claimed, path); throw e; }
  unlinkSync(claimed);
  return true;
}

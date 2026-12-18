// Cards need names before the first reply. omp updates the padded title at
// the head in place; older transcripts can also append a title change.
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { promptSummary } from './lib.mjs';

const HEAD = 64 * 1024, TAIL = 16 * 1024;

function readableTitle(value) {
  if (typeof value !== 'string') return '';
  const title = value.trim();
  return /^(?:(?:session )?[st]_[a-f0-9]+|(?:.*_)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}(?:\.jsonl)?|untitled|new session|session)$/i.test(title) ? '' : title;
}
const cache = new Map();

function readInfo(path, size) {
  const fd = openSync(path, 'r');
  const buf = Buffer.allocUnsafe(Math.min(size, HEAD));
  let title = '', cwd = '', prompt = '', sessionTitle = '';
  function scan(offset, length) {
    const n = readSync(fd, buf, 0, length, offset);
    for (const line of buf.toString('utf8', 0, n).split('\n')) {
      if (!line || (prompt && !line.includes('title'))) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.type === 'session') {
        cwd = typeof row.cwd === 'string' ? row.cwd : '';
        sessionTitle = readableTitle(row.title);
      } else if (row?.type === 'title' || row?.type === 'title_change') {
        title = readableTitle(row.title) || title;
      } else if (!offset && !prompt && row?.message?.role === 'user') {
        prompt = promptSummary(row.message.content);
      }
    }
  }
  try {
    scan(0, buf.length);
    if (size > HEAD) scan(size - TAIL, TAIL);
  } finally { closeSync(fd); }
  return { title: title || sessionTitle, project: cwd && basename(cwd), prompt };
}

function metadata(path) {
  try {
    const st = statSync(path);
    if (!st.isFile()) return;
    const key = `${st.ino}-${st.size}-${st.mtimeMs}-${st.ctimeMs}`;
    const hit = cache.get(path);
    if (hit?.key === key) return hit;
    const info = { ...readInfo(path, st.size), key, mtime: st.mtimeMs };
    if (cache.size >= 512) cache.delete(cache.keys().next().value);
    cache.set(path, info);
    return info;
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'EACCES') throw e;
  }
}

// Project onto a freshly folded task. Never write automatic changes back to
// the event log: they must neither race manual renames nor delay archiving.
export function describeSession(task) {
  if (!task?.session) return;
  const info = metadata(task.session);
  task.project = info?.project || task.project || '';
  task.activity = info?.mtime || Date.parse(task.updated);
  const prompt = info?.prompt || task.firstPrompt;
  if (task.autoTitle) {
    task.title = info?.title || prompt || (task.project ? `New session in ${task.project}` : 'New session');
  }
  task.preview = prompt && !task.title.startsWith(prompt) ? prompt : '';
}

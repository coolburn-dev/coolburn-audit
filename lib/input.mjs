import { createReadStream, constants } from 'node:fs';
import { lstat, opendir, open } from 'node:fs/promises';
import { join } from 'node:path';

export const lineLimit = 1024 * 1024;

export async function* entries(path, stats, ordered = false) {
  try {
    if (!(await lstat(path)).isDirectory()) return;
    if (ordered) {
      // Codex date directories and rollout files are named in chronological order.
      const names = [];
      for await (const entry of await opendir(path)) names.push(entry);
      yield* names.sort((a, b) => a.name.localeCompare(b.name));
    } else {
      yield* await opendir(path);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') stats.skipped++;
  }
}

export async function* files(path, stats, layout) {
  for await (const entry of entries(path, stats, layout === 'codex')) {
    if (entry.isSymbolicLink()) continue;
    const child = join(path, entry.name);
    if (entry.isFile() && layout !== 'projects') {
      if (entry.name.endsWith('.jsonl')) yield child;
      if (/\.jsonl\.(?:enc|encrypted)$/.test(entry.name)) stats.skipped++;
    }
    if (!entry.isDirectory()) continue;
    if (layout === 'projects') yield* files(child, stats, 'project');
    if (layout === 'codex') yield* files(child, stats, layout);
    if (layout === 'project') yield* files(join(child, 'subagents'), stats, 'agents');
  }
}

export async function* records(path, stats, onLoss = () => {}) {
  let chunks = [];
  let size = 0;
  let oversized = false;
  function parse() {
    try {
      return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    } catch {
      stats.malformed++;
      onLoss();
    }
  }
  try {
    for await (const chunk of createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })) {
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end === -1 ? chunk.length : end);
        if (!oversized && size + part.length <= lineLimit) {
          chunks.push(part);
          size += part.length;
        } else if (!oversized) {
          stats.oversized++;
          onLoss();
          oversized = true;
          chunks = [];
        }
        if (end === -1) break;
        if (!oversized && size) yield parse();
        chunks = [];
        size = 0;
        oversized = false;
        start = end + 1;
      }
    }
    if (!oversized && size) yield parse();
  } catch {
    stats.skipped++;
  }
}

export async function smallJson(path) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > lineLimit) return;
      const buffer = Buffer.alloc(stat.size);
      const { bytesRead } = await file.read(buffer);
      return JSON.parse(buffer.toString('utf8', 0, bytesRead));
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

async function directory(path) {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return false;
  }
}

export async function accounts(options, home = homedir()) {
  const absolute = (path) => resolve(path.startsWith('~/') ? join(home, path.slice(2)) : path);
  const primary = process.env.CLAUDE_CONFIG_DIR?.split(delimiter).filter(Boolean) ?? [];
  const claude = options['claude-home'] ?? [...primary, join(home, '.claude')];
  if (!options['claude-home']) {
    for (const entry of (await readdir(home)).sort()) {
      if (!entry.startsWith('.claude')) continue;
      const path = join(home, entry);
      if (await directory(path) && await directory(join(path, 'projects'))) claude.push(path);
    }
  }
  const codex = options['codex-home'] ?? [process.env.CODEX_HOME || join(home, '.codex')];
  const result = [];
  for (const [tool, paths] of [['claude', claude], ['codex', codex]]) {
    const seen = new Set();
    for (const path of paths) {
      const root = absolute(path);
      const canonical = await realpath(root).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return root;
      });
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      result.push({
        tool,
        root: canonical,
        available: await directory(canonical),
        label: (tool === 'claude' ? 'Claude Code' : 'Codex') + ' ' + seen.size,
      });
    }
  }
  return result;
}

export const accountId = ({ tool, root }, salt) =>
  createHash('sha256').update(JSON.stringify([salt, tool, root])).digest('hex');

export const scanOptions = ({ tool, root }) => ({ [tool + 'Home']: root });

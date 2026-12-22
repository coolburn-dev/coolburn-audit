import { extname } from 'node:path';

const source = new Set(['.js', '.jsx', '.mjs', '.ts', '.tsx', '.py', '.rs', '.go', '.java', '.swift', '.rb', '.php', '.css', '.html', '.sql', '.c', '.cpp']);
const docs = new Set(['.md', '.mdx', '.txt', '.rst', '.docx']);
export const categories = ['build', 'debug', 'research', 'writing', 'refactor', 'ops', 'mixed', 'unknown'];

export function signals() {
  return { newSource: 0, edits: 0, docs: 0, search: 0, test: 0, retry: 0, rename: 0, ops: 0, failed: false };
}

export function observeCodex(state, name, args) {
  if (name !== 'exec' || typeof args !== 'string') {
    observe(state, name, args);
    return;
  }
  // The tool wrapper records JavaScript. Read literal arguments only, without executing it.
  const calls = /\btools\.(exec_command|apply_patch)\s*\(\s*(?:\{\s*cmd\s*:\s*)?(["'`])((?:\\[\s\S]|(?!\2)[^\\])*)\2(?=\s*[,})])/g;
  for (const [, tool, quote, literal] of args.matchAll(calls)) {
    if (quote === '`' && literal.includes('${')) continue;
    const value = literal.replace(/\\([\\'"\`nr])/g, (_, char) => ({ n: '\n', r: '\r' })[char] ?? char);
    observe(state, tool, tool === 'apply_patch' ? value : { cmd: value });
  }
}

export function observe(state, name, args) {
  const path = args?.file_path ?? args?.path;
  const extension = typeof path === 'string' ? extname(path).toLowerCase() : '';
  if (['edit', 'write', 'multiedit', 'apply_patch'].includes(name)) {
    if (docs.has(extension)) state.docs++;
    if (source.has(extension)) state[name === 'write' ? 'newSource' : 'edits']++;
    const patch = typeof args === 'string' ? args : args?.patch;
    if (typeof patch === 'string') {
      for (const match of patch.matchAll(/^\*\*\* (Add File|Update File|Move to): (.+)$/gm)) {
        const ext = extname(match[2]).toLowerCase();
        if (docs.has(ext)) state.docs++;
        if (source.has(ext)) state[match[1] === 'Add File' ? 'newSource' : match[1] === 'Move to' ? 'rename' : 'edits']++;
      }
    }
  }
  if (/^(read|grep|glob|websearch|webfetch|web_search|web_search_call|mcp__.*(?:search|browse))$/.test(name)) state.search++;
  if (!['bash', 'exec_command', 'shell_command', 'shell'].includes(name)) return;
  const command = args?.command ?? args?.cmd;
  if (typeof command !== 'string') return;
  for (const part of command.split(/&&|\|\||[;|\n]/)) {
    const cmd = part.trim();
    if (/^(?:npx\s+)?(?:pytest|vitest|jest|make test|(?:npm|pnpm|yarn|bun|cargo|go) (?:run )?test|node --test|python3? -m (?:pytest|unittest))\b/.test(cmd)) {
      state.test++;
      if (state.failed) state.retry++;
      state.failed = false;
    }
    if (/^(?:kubectl|terraform|docker|systemctl|aws |fly deploy|vercel|wrangler|(?:npm|pnpm) run deploy)\b/.test(cmd)) state.ops++;
    if (/^(?:git mv|mv)\b/.test(cmd)) state.rename++;
    if (/^(?:rg|grep|find|ls|cat|sed -n|git (?:log|show|diff))\b/.test(cmd)) state.search++;
    if (/^(?:npm|pnpm|yarn|bun|cargo|go) (?:run )?build\b/.test(cmd)) state.edits++;
  }
}

export function classify(s) {
  const cap = (n) => Math.min(n, 4);
  const scores = [
    4 * cap(s.newSource) + cap(s.edits),
    5 * cap(s.retry),
    s.newSource + s.edits + s.docs < 2 ? cap(s.search) : 0,
    3 * cap(s.docs),
    4 * cap(s.rename) + (s.edits >= 3 && s.test && !s.newSource ? 3 : 0),
    4 * cap(s.ops)
  ];
  const best = Math.max(...scores);
  if (best < 2) return 'unknown';
  if (scores.filter((score) => score >= best - 1).length > 1) return 'mixed';
  return categories[scores.indexOf(best)];
}

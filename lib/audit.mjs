import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { scanOptions } from './accounts.mjs';
import { render, renderMarkdown } from './report.mjs';
import { shareSummary } from './summary.mjs';
import { scan } from './scan.mjs';

export async function audit(found, output, values) {
  const folder = output ? resolve(output) : await mkdtemp(join(tmpdir(), 'coolburn-report-'));
  const claude = found.filter((account) => account.tool === 'claude');
  const codex = found.filter((account) => account.tool === 'codex');
  const groups = [];
  let raw = 0;
  let calls = 0;
  for (let index = 0; index < Math.max(claude.length, codex.length); index++) {
    const pair = [claude[index], codex[index]];
    const scans = await scan(Object.assign({}, ...pair.filter(Boolean).map(scanOptions)));
    groups.push({ scans, labels: pair.map((account) => account?.label) });
    for (const [i, account] of pair.entries()) {
      if (!account) continue;
      const { totals, coverage } = scans.providers[i];
      raw += totals.raw;
      calls += totals.calls;
      const status = totals.checked && totals.calls ? ', checked' : '';
      console.log(`${account.label} (${account.root}): ${totals.raw} raw tokens, ${totals.calls} usage records, ${coverage.days} dated days${status}`);
    }
  }
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, 'report.html');
  await writeFile(file, render(groups[0]?.scans, groups), { flag: 'wx', mode: 0o600 });
  await writeFile(join(folder, 'report.md'), renderMarkdown(groups), { flag: 'wx', mode: 0o600 });
  console.log(`Combined: ${raw} raw tokens, ${calls} usage records\nReport: ${file}`);
  console.log('Audit data stays on your computer unless you choose to share a summary.');
  if (values) await shareSummary(groups, values);
  return file;
}

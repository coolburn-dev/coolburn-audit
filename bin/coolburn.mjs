#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { accounts } from '../lib/accounts.mjs';
import { ask, printAsk } from '../lib/ask.mjs';
import { fix, undo } from '../lib/fix.mjs';
import { baseline, check, weeklyChanges } from '../lib/measure.mjs';
import { jobDefinition, plan, printPlan } from '../lib/plan.mjs';
import { audit } from '../lib/audit.mjs';

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    ref: { type: 'string' }, share: { type: 'boolean' }, 'no-share': { type: 'boolean' },
    help: { type: 'boolean' }, open: { type: 'boolean' }, 'output-dir': { type: 'string' },
    'claude-home': { type: 'string', multiple: true }, 'codex-home': { type: 'string', multiple: true },
    kit: { type: 'string' }, undo: { type: 'boolean' }, date: { type: 'string' },
    days: { type: 'string' }, since: { type: 'string' }, json: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: coolburn [audit|baseline|check|plan|fix|ask|weekly] [--claude-home DIR] [--codex-home DIR]\n'
      + 'Audit sharing: [--share | --no-share]\nAudit and weekly: [--output-dir DIR] [--open]\nBaseline: [--date YYYY-MM-DD]\nFix: [--kit DIR] or fix --undo [id|all]\n'
      + 'Ask: [--days N | --since YYYY-MM-DD] [--json] (UTC calendar days, including today; default 7)\n' + jobDefinition);
    return;
  }
  const [command = 'audit', undoId = 'all'] = positionals;
  if (!['audit', 'baseline', 'check', 'plan', 'fix', 'ask', 'weekly'].includes(command)
    || (values.undo ? command !== 'fix' || positionals.length > 2 : positionals.length > 1)
    || ((values.share || values['no-share']) && (command !== 'audit' || (values.share && values['no-share'])))
    || (values.ref !== undefined && (command !== 'audit' || !/^[A-Za-z0-9_-]{1,128}\.[A-Za-z0-9_-]{43}$/.test(values.ref)))
    || (values.kit && command !== 'fix')
    || (values.date !== undefined && command !== 'baseline')
    || ((values.days !== undefined || values.since !== undefined || values.json) && command !== 'ask')
    || ((values.open || values['output-dir']) && !['audit', 'weekly'].includes(command))) {
    throw new Error('Invalid command or options. Run coolburn --help.');
  }
  const folder = join(homedir(), '.coolburn');
  if (values.undo) return undo(folder, undoId);
  const found = await accounts(values);
  if (command === 'ask') {
    const report = await ask(found, values);
    if (values.json) console.log(JSON.stringify(report, null, 2));
    else printAsk(report);
    return;
  }
  if (command === 'baseline' || command === 'check') {
    const result = command === 'baseline'
      ? await baseline(found, folder, Date.now(), values.date)
      : await check(found, folder);
    console.log(result.join('\n'));
    return;
  }
  if (command === 'plan' || command === 'fix') {
    const report = await plan(found);
    printPlan(report);
    if (command === 'fix') await fix({ findings: report.findings, folder, kit: values.kit ?? join(folder, 'kit') });
    return;
  }
  const file = await audit(found, values['output-dir'], command === 'audit' ? values : undefined);
  if (command === 'weekly') {
    console.log((await weeklyChanges(found)).join('\n'));
    try {
      console.log((await check(found, folder)).join('\n'));
    } catch (error) {
      if (error.message !== 'Run coolburn baseline first.') throw error;
      console.log(error.message);
    }
    printPlan(await plan(found, Date.now(), 7));
  }
  if (values.open) {
    const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open';
    await new Promise((resolve, reject) => {
      const child = spawn(command, [file], { stdio: 'ignore' });
      child.once('error', reject);
      child.once('spawn', resolve);
    });
  }
}

main().catch((error) => {
  const expected = /^(No measured usage|A baseline already exists|Run coolburn baseline first|The saved baseline|Expected |Unzip the kit|The kit is missing|Settings changed|Another Coolburn fix|Coolburn state|The original settings|Invalid command)/;
  console.error(expected.test(error.message) ? error.message
    : 'Coolburn could not finish. Check the options, input access and use a new writable output folder.');
  process.exitCode = 1;
});

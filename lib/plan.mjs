import { scanOptions } from './accounts.mjs';
import { day, scan } from './scan.mjs';

const countOf = (count, singular, plural = singular + 's') => number(count) + ' ' + (count === 1 ? singular : plural);
export const jobDefinition = 'A job is one chat session, including any helpers linked to it.';
const number = (value) => value.toLocaleString('en-US', { maximumFractionDigits: 1 });
const date = (time) => new Date(time).toISOString().slice(0, 10);
const id = (hash) => hash.slice(0, 16);
const byRaw = (a, b) => b.raw - a.raw || a.id.localeCompare(b.id);

export async function plan(accounts, now = Date.now(), days = 14) {
  const end = Math.floor(now / day) * day;
  const start = end - days * day;
  const scans = [];
  for (const account of accounts.filter((account) => account.available)) {
    const data = await scan({ ...scanOptions(account), now, findings: { start, end } });
    scans.push({ account, data });
  }

  const findings = [];
  const meters = [];
  const details = [];
  for (const { account, data } of scans) {
    const add = (file, raw, text, hooks = []) => findings.push({ account, file, raw, text, hooks });
    const { total, helperRaw, helpers, jobs, startup, largeResults } = data;
    if (helpers.length) {
      const top = helpers.sort(byRaw).slice(0, 5)
        .map((helper) => `helper ${id(helper.id)} in job ${id(helper.job)} (${number(helper.raw)} tokens)`).join('; ');
      add('03-helpers.md', helperRaw,
        `Helpers used ${number(helperRaw / total * 100)}% of ${account.label} tokens (${number(helperRaw)} of ${number(total)}), across ${countOf(helpers.length, "launch", "launches")}. Most expensive: ${top}.`,
        ['helper-launch-log']);
    }
    const heavy = jobs.filter(({ raw }) => raw > 40_000_000);
    const lateHeavy = heavy.filter(({ late }) => late).length;
    const lateRaw = jobs.reduce((sum, { late }) => sum + late, 0);
    if (heavy.length || lateRaw) {
      const top = heavy.sort(byRaw).slice(0, 5).map((job) => `${id(job.id)} (${number(job.raw)} tokens)`).join(', ');
      add('02-fresh-chat.md', lateRaw,
        `${countOf(heavy.length, "job")} exceeded 40M raw tokens. ${lateHeavy} of those recorded usage at root turn 8 or later. ${number(lateRaw)} tokens across all jobs arrived at turn 8 or later.${top ? ' Largest jobs: ' + top + '.' : ''}`);
    }
    if (startup.length) {
      const mid = Math.floor(startup.length / 2);
      const estimated = Math.round((startup[mid].bytes + startup[Math.floor((startup.length - 1) / 2)].bytes) / 8);
      const input = startup.reduce((sum, item) => sum + item.input, 0);
      add('05-stable-startup.md', estimated * startup.length,
        `CLAUDE.md was observed at ${countOf(startup.length, "chat start")}. Median combined instruction size was about ${number(estimated)} tokens (4 bytes per token). Those first calls carried ${number(input)} total input tokens.`);
    }
    if (largeResults.length) {
      const count = largeResults.reduce((sum, item) => sum + item.count, 0);
      const bytes = largeResults.reduce((sum, item) => sum + item.bytes, 0);
      const top = largeResults.sort((a, b) => b.bytes - a.bytes).slice(0, 3)
        .map((item) => `${id(item.id)} (${number(item.bytes)} bytes)`).join(', ');
      add('08-long-logs.md', bytes / 4,
        `${number(count)} tool results of at least 16 KiB totaled ${number(bytes)} bytes across ${largeResults.length} jobs. Largest jobs by result bytes: ${top}.`);
    }
    const builds = jobs.filter(({ kind }) => kind === 'build');
    if (builds.length && scans.length > 1) {
      const raw = builds.reduce((sum, job) => sum + job.raw, 0);
      add('01-routing.md', raw, `${countOf(builds.length, "job")} classified as builds used ${number(raw)} raw tokens (${number(raw / total * 100)}% of this account). Pilot a repeatable build on another measured account.`);
    }
    if (!total) details.push(`${account.label}: no dated token usage in this window.`);
    if (account.tool === 'codex') {
      if (!data.meters.length) details.push(`${account.label}: no weekly meter snapshots in this window. Check /status in this account.`);
      const latest = new Map();
      for (const meter of data.meters) latest.set(meter.scope, meter);
      for (const [index, meter] of [...latest.values()].entries()) {
        details.push(`${account.label} meter ${index + 1}: ${number(meter.used)}% used as of ${new Date(meter.time).toISOString()}, resets ${new Date(meter.reset).toISOString()}.`);
      }
      meters.push(...data.meters.map((meter) => ({ ...meter, account })));
    } else {
      details.push(`${account.label}: check the weekly meter with /usage in this account. Local session logs do not supply a weekly snapshot here.`);
    }
  }

  for (const { account } of scans) {
    const saturated = meters.filter((meter) => meter.account === account && meter.peak >= 100);
    if (!saturated.length) continue;
    const dates = [...new Set(saturated.map(({ day }) => day))];
    const headroom = [];
    for (const day of dates) {
      const full = saturated.filter((meter) => meter.day === day && !meter.scope.startsWith('unknown:'));
      const peers = meters.filter((meter) => meter.day === day && meter.account !== account && meter.peak < 100
        && !meter.scope.startsWith('unknown:') && full.some(({ scope }) => scope !== meter.scope));
      for (const peer of peers) headroom.push(`${day} ${peer.account.label} peaked at ${number(peer.peak)}%`);
    }
    findings.push({ account, file: '04-account-split.md', raw: 0, hooks: [],
      text: `Weekly meter reached 100% on ${dates.join(', ')}.${headroom.length ? ' Other accounts on those UTC days: ' + headroom.join('; ') + '.' : ''}` });
  }

  return { start: date(start), end: date(end), findings: findings.sort((a, b) => b.raw - a.raw), details };
}

export function printPlan({ start, end, findings, details }) {
  console.log(`Fix plan: ${start} to ${end} (UTC, end date excluded). Ranked by observed token volume or size estimates. Quota-only findings follow. Findings can overlap.`);
  if (!findings.length) console.log('No ranked fixes surfaced by these logs.');
  for (const [index, { account, file, text }] of findings.entries()) {
    console.log(`${index + 1}. ${account.label} | fixes/${file}\n   ${text}`);
  }
  for (const detail of details) console.log(detail);
}

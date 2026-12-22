import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { accountId, scanOptions } from './accounts.mjs';
import { jobDefinition } from './plan.mjs';
import { day, scan } from './scan.mjs';

const date = (time) => new Date(time).toISOString().slice(0, 10);
const startOfDay = (time) => Math.floor(time / day) * day;
const format = (value) => value == null ? 'unavailable' : value.toLocaleString('en-US', { maximumFractionDigits: 2 });
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const ratio = (count, total) => total ? count / total : null;
const horizon = 14;

const metrics = {
  medianPerJob: 'Raw tokens per job (median)',
  rawPerDay: 'Raw tokens per active day',
  jobsPerDay: 'Jobs per active day',
  weightedPerDay: 'API-weighted tokens per active day',
  meanPerJob: 'Raw tokens per job (mean)',
  rawPerCall: 'Raw tokens per call',
  activeDays: 'Active days',
};

function aggregate(rows) {
  const dates = new Set();
  const jobs = new Map();
  let raw = 0;
  let weighted = 0;
  let calls = 0;
  for (const row of rows) {
    dates.add(row.date);
    if (row.job !== null) jobs.set(row.job, (jobs.get(row.job) ?? 0) + row.raw);
    raw += row.raw;
    weighted += row.weighted;
    calls += row.calls;
  }
  const sizes = [...jobs.values()].sort((a, b) => a - b);
  const middle = Math.floor(sizes.length / 2);
  return {
    raw, weighted, calls, jobs: sizes.length, activeDays: dates.size,
    rawPerDay: ratio(raw, dates.size), jobsPerDay: ratio(sizes.length, dates.size), weightedPerDay: ratio(weighted, dates.size),
    medianPerJob: sizes.length ? (sizes[middle] + sizes[Math.floor((sizes.length - 1) / 2)]) / 2 : null,
    meanPerJob: ratio(sizes.reduce((total, size) => total + size, 0), sizes.length), rawPerCall: ratio(raw, calls),
  };
}

async function measure(entries, start, end, now) {
  const combined = [];
  const results = [];
  for (const { id, label, account } of entries) {
    const rows = account ? await scan({ ...scanOptions(account), now, window: { start, end } }) : [];
    results.push({ id, label, available: Boolean(account), ...aggregate(rows) });
    for (const row of rows) combined.push({ ...row, job: row.job === null ? null : id + ':' + row.job });
  }
  return { accounts: results, combined: aggregate(combined) };
}

export async function atomicWrite(file, bytes, mode = 0o600, exclusive = false) {
  const temp = file + '.' + randomUUID();
  try {
    await writeFile(temp, bytes, { mode, flag: 'wx' });
    if (exclusive) await link(temp, file);
    else await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

function lines(label, before, after) {
  return [label, ...Object.entries(metrics).map(([field, title]) => {
    if (!after) return `  ${title}: ${format(before[field])}`;
    const from = before[field];
    const to = after[field];
    const delta = from > 0 && to != null ? (to / from - 1) * 100 : null;
    return `  ${title}: ${format(from)} to ${format(to)} (${delta == null ? 'change unavailable' : (delta > 0 ? '+' : '') + format(delta) + '%'})`;
  })];
}

export async function baseline(accounts, folder, now = Date.now(), baselineDate = date(now)) {
  const end = Date.parse(baselineDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(baselineDate) || !Number.isFinite(end) || date(end) !== baselineDate || end > startOfDay(now)) {
    throw new Error('Expected --date in YYYY-MM-DD format, today or earlier (UTC).');
  }
  const start = end - horizon * day;
  const salt = randomUUID();
  const entries = accounts.filter((account) => account.available).map((account) => ({ account, label: account.label, id: accountId(account, salt) }));
  const result = await measure(entries, start, end, now);
  if (!result.combined.activeDays) throw new Error('No measured usage in the 14 complete UTC days before the baseline date.');
  const saved = { version: 3, date: date(end), start: date(start), salt, ...result };
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, 'baseline.json');
  try {
    await atomicWrite(file, json(saved), 0o600, true);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('A baseline already exists. Move baseline.json aside to start a new measurement.');
  }
  return [
    `Baseline: ${date(start)} through ${date(end - day)} (UTC). Recorded usage on ${result.combined.activeDays} of 14 days.`,
    ...lines('Combined', result.combined), ...result.accounts.flatMap((row) => lines(row.label, row)),
    'The guarantee needs job data in both 14-day windows. Days without work can stay empty.',
    ...(!result.combined.medianPerJob ? ['No jobs were measured in this baseline.'] : []),
    `Saved: ${file}`,
  ];
}

const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

async function baselineUsage(saved, entries, end, now) {
  if (saved.version === 3) return { accounts: saved.accounts, combined: saved.combined };
  // Rebuild earlier baseline versions with the current session grouping when their usage still matches.
  const measured = await measure(entries, Date.parse(saved.start), end, now);
  const comparable = (before, after) => before.raw === after.raw && before.calls === after.calls;
  const restoreJobs = (before, after, available) => ({
    ...before, jobs: available ? after.jobs : null, jobsPerDay: available ? after.jobsPerDay : null,
    medianPerJob: available ? after.medianPerJob : null,
    meanPerJob: available ? after.meanPerJob : null,
  });
  const available = saved.accounts.map((account, index) => comparable(account, measured.accounts[index]));
  return {
    accounts: saved.accounts.map((account, index) => restoreJobs(account, measured.accounts[index], available[index])),
    combined: restoreJobs(saved.combined, measured.combined, available.every(Boolean)),
  };
}

export async function check(accounts, folder, now = Date.now()) {
  const saved = await readFile(join(folder, 'baseline.json'), 'utf8').then(JSON.parse).catch((error) => {
    if (error.code === 'ENOENT') throw new Error('Run coolburn baseline first.');
    throw error;
  });
  const start = Date.parse(saved.date);
  if (![1, 2, 3].includes(saved.version) || !Number.isFinite(start) || start > now) throw new Error('The saved baseline date or version is invalid.');
  const end = Math.min(start + horizon * day, startOfDay(now));
  const elapsed = (end - start) / day;
  const discovered = new Map(accounts.filter((account) => account.available).map((account) => [accountId(account, saved.salt), account]));
  const entries = saved.accounts.map(({ id, label }) => ({ id, label, account: discovered.get(id) }));
  const before = await baselineUsage(saved, entries, start, now);
  const current = await measure(entries, start, end, now);
  const missing = current.accounts.filter((row) => !row.available);
  const from = before.combined.medianPerJob;
  const to = current.combined.medianPerJob;
  const beforeDaily = before.combined.rawPerDay;
  const afterDaily = current.combined.rawPerDay;
  const comparable = from > 0 && to != null && beforeDaily > 0 && afterDaily != null && !missing.length;
  const perJob = comparable ? to * 5 <= from * 3 : null;
  const perDay = comparable ? afterDaily <= beforeDaily : null;
  const met = perJob && perDay;
  const status = elapsed < horizon ? `too early (${elapsed} of ${horizon} days)`
    : !comparable ? 'unavailable' : met ? 'met' : 'not met';
  const result = {
    version: 3, date: date(now), baselineStart: saved.start, start: saved.date, endExclusive: date(end),
    elapsedDays: elapsed, guarantee: status, conditions: { perJob, perDay },
    medianPerJobReduction: elapsed >= 7 && comparable ? 1 - to / from : null,
    rawPerDayReduction: elapsed >= horizon && comparable ? 1 - afterDaily / beforeDaily : null,
    before, after: current,
  };
  const report = [
    `Baseline: ${saved.start} through ${date(start - day)} (UTC).`,
    `Re-check: ${saved.date} to ${date(end)} exclusive (UTC), ${current.combined.activeDays} recorded active days.`,
    ...(elapsed >= 7 ? lines('Combined', before.combined, current.combined) : []),
    ...before.accounts.flatMap((account, index) => {
      const after = current.accounts[index];
      if (!after.available) return [`${account.label}: account directory unavailable.`];
      return elapsed >= 7 ? lines(account.label, account, after) : [];
    }),
    `Guarantee: ${status}`,
    `Median raw tokens per job fell by at least 40%: ${elapsed < 7 ? 'pending' : condition(perJob)}`,
    `Raw tokens per active day did not rise: ${elapsed < 7 ? 'pending' : condition(perDay)}`,
    jobDefinition,
    'Both conditions use combined Claude Code and Codex usage across the original accounts. The verdict requires 14 complete days from the baseline date.',
    ...(elapsed < 7 ? ['Interim comparisons are available after 7 complete days.'] : []),
    ...(status === 'unavailable' ? ['The guarantee needs job data in both windows and access to the original account directories.'] : []),
    'API-weighted units compare cache costs against uncached input. They use 0.1 for cache reads, 1.25 for five-minute or unspecified Claude cache writes, 2 for one-hour Claude cache writes, and 1 for other input and output.',
  ];
  if (status !== 'met' && status !== 'not met') return report;
  const prefix = join(folder, 'check-' + date(now));
  await atomicWrite(prefix + '.json', json(result));
  await atomicWrite(prefix + '.html', `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Coolburn re-check</title><h1>Coolburn re-check</h1><pre style="white-space:pre-wrap">${escape(report.join('\n'))}</pre></html>\n`);
  return [...report, `Refund evidence: ${prefix}.html`];
}

function condition(passed) {
  return passed === null ? 'unavailable' : passed ? 'PASS' : 'FAIL';
}

export async function weeklyChanges(accounts, now = Date.now()) {
  const end = startOfDay(now);
  const entries = accounts.map((account, index) => ({ account, label: account.label, id: String(index) + ':' }));
  const before = await measure(entries, end - 14 * day, end - 7 * day, now);
  const current = await measure(entries, end - 7 * day, end, now);
  return [
    `Weekly comparison: ${date(end - 14 * day)} to ${date(end - 7 * day)} vs ${date(end - 7 * day)} to ${date(end)} (UTC, end dates excluded).`,
    ...lines('Combined', before.combined, current.combined),
    ...before.accounts.flatMap((account, index) => lines(account.label, account, current.accounts[index])),
  ];
}

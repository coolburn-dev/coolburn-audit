import { scanOptions } from './accounts.mjs';
import { day, scan } from './scan.mjs';
import { jobDefinition } from './plan.mjs';

const date = (time) => new Date(time).toISOString().slice(0, 10);
const ratio = (count, total) => total ? count / total : null;
const fields = ['vendor', 'account', 'jobType', 'project', 'model', 'vendorJobType'];
const metrics = {
  tokens: 'Total raw tokens',
  jobs: 'Jobs',
  jobsPerDay: 'Jobs per calendar day',
  jobsPerActiveDay: 'Jobs per active day',
  medianPerJob: 'Raw tokens per job (median)',
  meanPerJob: 'Raw tokens per job (mean)',
  tokensPerActiveDay: 'Raw tokens per active day',
  helperShare: 'Helper share of raw tokens',
};

function jobType(row) {
  if (/^(?:(?:please|can you|could you)\s+)?(?:review|audit|inspect|verify|check)\b/i.test(row.prompt ?? '')) return 'review';
  if (row.kind === 'refactor') return 'build';
  if (['build', 'research'].includes(row.kind)) return row.kind;
  return row.kind === 'unknown' && row.prompt ? 'chat' : 'other';
}

function periods(days, since, now) {
  const end = Math.ceil(now / day) * day;
  const count = Number(days ?? 7);
  const start = since === undefined ? end - count * day : Date.parse(since);
  if (days !== undefined && since !== undefined) throw new Error('Expected either --days or --since.');
  if (since !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(since) || !Number.isFinite(start)
    || date(start) !== since || start >= end)) {
    throw new Error('Expected --since in YYYY-MM-DD format, today or earlier (UTC).');
  }
  const previous = start - (end - start);
  if (!Number.isSafeInteger(count) || count < 1 || (days !== undefined && !/^\d+$/.test(days))
    || !Number.isFinite(previous) || previous < Date.UTC(1000, 0, 1)) {
    throw new Error('Expected a positive whole number of days and a comparison within the supported date range.');
  }
  return { previous, start, end };
}

function summarize(rows, start, end) {
  const daily = new Map();
  const jobs = new Map();
  const splits = Object.fromEntries(fields.map((field) => [field, new Map()]));
  let tokens = 0;
  let helperTokens = 0;
  let jobDays = 0;
  for (const row of rows) {
    const key = row.account + ':' + row.job;
    const job = jobs.get(key) ?? {
      vendor: row.provider, account: row.account, project: row.project, jobType: jobType(row),
      firstPromptLine: row.prompt, tokens: 0,
    };
    job.tokens += row.raw;
    jobs.set(key, job);
    if (!daily.has(row.date)) daily.set(row.date, { tokens: 0, jobs: new Set() });
    const usage = daily.get(row.date);
    usage.tokens += row.raw;
    if (!usage.jobs.has(key)) jobDays++;
    usage.jobs.add(key);
    tokens += row.raw;
    if (row.helper) helperTokens += row.raw;
    const names = { ...job, model: row.model ?? 'Unknown', vendorJobType: job.vendor + ' / ' + job.jobType };
    for (const field of fields) {
      const split = splits[field];
      const name = names[field];
      if (!split.has(name)) split.set(name, { tokens: 0, jobs: new Set() });
      const entry = split.get(name);
      entry.tokens += row.raw;
      entry.jobs.add(key);
    }
  }
  const days = (end - start) / day;
  const sorted = [...jobs.values()].sort((a, b) => b.tokens - a.tokens);
  const middle = Math.floor(sorted.length / 2);
  return {
    start: date(start), endExclusive: date(end), days, activeDays: daily.size,
    tokens, jobs: jobs.size, jobsPerDay: jobDays / days, jobsPerActiveDay: ratio(jobDays, daily.size),
    meanPerJob: ratio(tokens, jobs.size),
    medianPerJob: jobs.size ? (sorted[middle].tokens + sorted[Math.floor((sorted.length - 1) / 2)].tokens) / 2 : null,
    tokensPerActiveDay: ratio(tokens, daily.size), helperTokens, helperShare: ratio(helperTokens, tokens),
    daily: [...daily.entries()].sort().map(([date, usage]) => ({
      date, jobs: usage.jobs.size, tokens: usage.tokens, tokensPerJob: usage.tokens / usage.jobs.size,
    })),
    splits: Object.fromEntries(fields.map((field) => [field, [...splits[field]].map(([name, entry]) => ({
      name, tokens: entry.tokens, jobs: entry.jobs.size,
    })).sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name))])),
    biggestJobs: sorted.slice(0, 10),
  };
}

export async function ask(found, { days, since } = {}, now = Date.now()) {
  const { previous, start, end } = periods(days, since, now);
  const recent = [];
  const prior = [];
  for (const account of found.filter(({ available }) => available)) {
    const rows = await scan({ ...scanOptions(account), now, askWindow: { start: previous, end: now } });
    for (const row of rows) {
      const group = row.date >= date(start) ? recent : prior;
      group.push({ ...row, account: account.label });
    }
  }
  const current = summarize(recent, start, end);
  const comparison = summarize(prior, previous, start);
  const changePercent = Object.fromEntries(Object.keys(metrics).map((field) => [field,
    comparison[field] > 0 && current[field] !== null ? (current[field] / comparison[field] - 1) * 100 : null,
  ]));
  return { current, previous: comparison, changePercent, measuredThrough: new Date(now).toISOString(),
    unavailableAccounts: found.filter(({ available }) => !available).map(({ label }) => label) };
}

const format = (value) => value === null ? 'unavailable' : value.toLocaleString('en-US', { maximumFractionDigits: 2 });
const percent = (value) => value === null ? 'unavailable' : format(value) + '%';

export function printAsk(report) {
  const { previous, current, changePercent, measuredThrough, unavailableAccounts } = report;
  console.log(`Current: ${current.start} to ${current.endExclusive}. Prior: ${previous.start} to ${previous.endExclusive} (UTC, end dates excluded).`);
  console.log(`Measured through ${measuredThrough}. ${jobDefinition}`);
  for (const [field, title] of Object.entries(metrics)) {
    const display = field === 'helperShare' ? (value) => percent(value === null ? null : value * 100) : format;
    console.log(`${title}: ${display(previous[field])} to ${display(current[field])} (change ${percent(changePercent[field])})`);
  }
  if (unavailableAccounts.length) console.log('Unavailable accounts: ' + unavailableAccounts.join(', '));
  for (const [label, period] of [['Current', current], ['Prior', previous]]) {
    console.log(`\n${label} period`);
    console.log('Jobs by UTC day (dates without measured jobs omitted):');
    for (const row of period.daily) {
      console.log(`  ${row.date}: ${format(row.jobs)} jobs, ${format(row.tokens)} tokens, ${format(row.tokensPerJob)} tokens per job`);
    }
    for (const [field, title] of Object.entries({
      vendor: 'Vendor', account: 'Account', jobType: 'Job type', project: 'Project folder', model: 'Model',
    })) {
      console.log(title + ':');
      for (const row of period.splits[field]) console.log(`  ${row.name}: ${format(row.tokens)} tokens, ${format(row.jobs)} jobs`);
    }
    console.log('Biggest jobs:');
    for (const row of period.biggestJobs) {
      console.log(`  ${format(row.tokens)} tokens | ${row.account} | ${row.jobType} | ${row.firstPromptLine ?? 'Prompt unavailable'}`);
    }
  }
}

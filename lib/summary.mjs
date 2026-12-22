import { createInterface } from 'node:readline/promises';
import { siteOrigin } from './site-origin.mjs';

export const fixLabels = [
  'Fix 05: Keep startup stable (review unused connectors)',
  'Fix 05: Keep startup stable (load skills when needed)',
  'Fix 05: Keep startup stable',
  'Fix 05: Move changing notes out of startup instructions',
  'Fix 03: Give helpers a model and a stop condition',
  'Fix 02: Start a fresh chat with a short handover',
];

export function estimate(weekly) {
  const tokens = weekly.reduce((sum, week) => sum + week.raw, 0);
  const saved = weekly.reduce((sum, week) => sum + week.credited, 0);
  const extraJobs = weekly.reduce((sum, week) => sum + week.jobs * week.credited / (week.raw - week.credited), 0);
  return { tokens, saved, extraJobs: weekly.length ? extraJobs / weekly.length : 0 };
}

export function summaryPayload(groups) {
  const scans = groups.map((group) => group.scans);
  const weeks = new Map();
  const causes = fixLabels.map(() => ({ tokens: 0, saved: 0 }));
  for (const scan of scans) {
    for (const week of scan.weekly) {
      const combined = weeks.get(week.start) ?? { raw: 0, credited: 0, jobs: 0 };
      for (const key of ['raw', 'credited', 'jobs']) combined[key] += week[key];
      weeks.set(week.start, combined);
    }
    scan.driverTotals.forEach((cause, index) => {
      causes[index].tokens += cause.pool;
      causes[index].saved += cause.credited;
    });
  }
  return {
    start: scans.map((scan) => scan.since).sort()[0],
    end: scans.map((scan) => scan.now).sort().at(-1),
    accounts: groups.reduce((sum, group) => sum + group.labels.filter(Boolean).length, 0),
    plans: new Set(scans.flatMap((scan) => scan.plans)).size,
    weeks: weeks.size,
    ...estimate([...weeks.values()]),
    causes,
    measured: {
      claude: scans.reduce((sum, scan) => sum + scan.providers[0].totals.raw, 0),
      helpers: scans.reduce((sum, scan) => sum + scan.helpers.reduce((total, row) => total + row.raw, 0), 0),
      accounts: groups.flatMap(({ scans, labels }) => scans.providers.flatMap((provider, i) =>
        labels[i] ? [{ tool: i, tokens: provider.totals.raw, plans: i ? scans.plans.length : 0 }] : [])).slice(0, 20),
      inventory: ['connector', 'skill'].map((kind) => {
        const inventories = scans.flatMap((scan) => scan.inventory.filter((item) => item.kind === kind));
        return {
          count: inventories.reduce((sum, item) => sum + item.count, 0),
          calls: inventories.flatMap((item) => item.entries.map((entry) => entry.calls)).sort((a, b) => b - a).slice(0, 5),
        };
      }),
    },
  };
}

export async function shareSummary(groups, values) {
  if (!groups.length || values['no-share'] || (!values.share && (!process.stdin.isTTY || !process.stdout.isTTY))) return;
  console.log('Shared fields: data period, detected account and plan counts, observed week count, token and savings totals by cause, estimated extra jobs, and anonymous account and inventory counts.');
  if (values.ref) console.log('Your summary is linked to your email so we can send you advice on your numbers.');
  if (!values.share) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (!/^y(es)?$/i.test((await prompt.question('Put your summary on coolburn.dev? (y/N) ')).trim())) return;
    } finally {
      prompt.close();
    }
  }
  try {
    const response = await fetch(siteOrigin + '/api/results', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...summaryPayload(groups), ...(values.ref ? { ref: values.ref } : {}) }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error();
    const { id } = await response.json();
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error();
    console.log(`Private link: ${siteOrigin}/r/${id}`);
  } catch {
    console.error('Could not share the summary. Your local report is ready.');
    if (values.share) process.exitCode = 1;
  }
}

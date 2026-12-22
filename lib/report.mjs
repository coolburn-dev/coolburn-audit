import { readFileSync } from 'node:fs';

import { siteOrigin } from './site-origin.mjs';
import { estimate, fixLabels } from './summary.mjs';

import { extraJobsText, pct, size } from './format.mjs';

const n = size;
const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const table = (heading, data) => data.length ? `<div class="scroll" tabindex="0" role="region" aria-label="${escape(heading.join(', '))}"><table><thead><tr>${heading.map((item) => `<th scope="col">${escape(item)}</th>`).join('')}</tr></thead><tbody>${data.map(([label, ...cells]) => `<tr><th scope="row">${escape(label)}</th>${cells.map((item) => `<td>${escape(item)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : '<p>No observations.</p>';
const counted = (body) => `<details><summary>How we counted</summary>${body}</details>`;
const section = (title, body) => `<section><h2>${title}</h2>${body}</section>`;
const font = (name, weight) => {
  const base64 = readFileSync(new URL(`../fonts/${name}.woff2`, import.meta.url)).toString('base64');
  return `@font-face{font-family:${name};font-weight:${weight};src:url(data:font/woff2;base64,${base64}) format('woff2');font-display:swap}`;
};
const fonts = font('Geist', '400 700') + font('Newsreader', '400 600');
const workLabels = {
  build: 'Building', debug: 'Debugging', research: 'Research', writing: 'Writing',
  refactor: 'Reworking code', ops: 'Operations', mixed: 'Mixed work', unknown: 'Unclear'
};

function providerReport(provider, independent) {
  const { totals: t, stats: s, coverage: c, name } = provider;
  const claude = name === 'Claude Code';
  const checks = claude
    ? `The independent count found ${n(independent.raw)} raw tokens and ${n(independent.calls)} calls`
      + (t.checked && t.calls ? '. Totals matched (checked).' : t.checked ? '. No calls to verify.' : `. The report counted ${n(t.raw)} tokens and ${n(t.calls)} calls. Totals differ.`)
    : 'Usage comes from session token snapshots. Cached input is counted within input and reasoning within output.';
  const usage = [
    ['Information used again', t.read],
    ...(claude ? [['Information saved for reuse', t.write]] : []),
    ['New information read', t.input],
    ['AI output', t.output]
  ];
  return section(name, `
    <p>${c.days ? `${c.start} through ${c.end} across ${n(c.days)} days with records` : 'No dated records'}.</p>
    <p class="total"><strong>${size(t.raw)}</strong> tokens in total</p>
    ${table(['Where it went', 'Share'], usage.map(([label, value]) => [label, pct(value, t.raw)]))}
    <h3>Kinds of work</h3>
    ${table(['Work', 'Jobs', 'Typical job size', 'Share'], provider.categories.map((row) => [
      workLabels[row.kind], n(row.jobs), size(row.median), pct(row.raw, t.raw)
    ]))}
    ${counted(`
      <p>${n(s.files)} JSONL files visited. Skipped ${n(s.skipped)} unreadable files or folders, ${n(s.malformed)} invalid lines and ${n(s.oversized)} oversized lines.${s.missingIds ? ` Used record identity for ${n(s.missingIds)} usage rows without message IDs.` : ''}</p>
      <p>${checks}</p>
      <p>${n(t.calls)} ${claude ? 'model calls' : 'usage increments'}. Total of ${n(t.raw)} raw tokens.</p>
      ${table(['Where it went', 'Tokens', 'Share'], usage.map(([label, value]) => [label, n(value), pct(value, t.raw)]))}
      ${claude ? `<p><strong>${n(t.weighted)}</strong> API-weighted units. Cache reads count at 0.1, five-minute writes at 1.25, one-hour writes at 2, and uncached input and output at 1. For ${n(t.assumed)} write tokens of unspecified duration, the five-minute rate applies. Actual API billing depends on the model and output pricing. Anthropic does not publish how subscription limits weigh cache reads. <a href="https://platform.claude.com/docs/en/build-with-claude/prompt-caching">Anthropic cache pricing</a></p>` : '<p>API-weighted units and separate cache-write counts are unavailable for Codex from these records.</p>'}
      <p>Tool calls, commands and file extensions supply local classification signals. Sessions stand in for jobs, and linked helper usage counts toward the parent job. Typical size is the median.</p>
      ${table(['Work', 'Median tokens', 'Total tokens', 'Share'], provider.categories.map((row) => [
        workLabels[row.kind], n(row.median), n(row.raw), pct(row.raw, t.raw)
      ]))}
    `)}
  `);
}

function savings(data) {
  const rows = data.weekly.map((row) => ({
    ...row, extra: row.credited / (row.raw - row.credited),
    weightedExtra: row.weightedCredit / (row.weighted - row.weightedCredit)
  }));
  const { tokens, extraJobs } = estimate(data.weekly);
  const startup = data.driverTotals.slice(0, 4).reduce((sum, row) => sum + row.credited, 0);
  const total = rows.reduce((acc, row) => acc + row.extra, 0);
  const weighted = rows.reduce((acc, row) => acc + row.weightedExtra, 0);
  const weeks = `${rows.length} ${rows.length === 1 ? 'week' : 'weeks'}`;
  return `${section('Estimated savings', `
    <p>The figures below are estimates from your logs. The guarantee is measured after the kit is applied: median tokens per job down 40% in 2 weeks, or a full refund.</p>
    ${rows.length ? `<p>Startup savings alone: ${pct(startup, tokens)} of recorded weekly Claude Code usage. Across all estimated fixes, you could run ${extraJobsText(extraJobs)} at the same token budget.</p>` : '<p>No dated Claude Code usage to estimate from.</p>'}
    ${rows.length ? `<p>From ${rows[0].start} through ${data.now}, ${weeks} had usage records, including any partial weeks. Actual subscription headroom is unknown.</p>` : ''}
    ${table(['Savings driver', 'Eligible tokens', 'Assumed cut', 'Tokens saved', 'Confidence', 'Kit fix'], data.driverTotals.map((row, index) => [
      row.label, size(row.pool), row.rule, size(row.credited), row.pool ? row.confidence : 'No estimate', fixLabels[index]
    ]))}
    ${data.driverTotals.filter((row) => !row.pool).map((row) => `<p><strong>${row.label}.</strong> ${row.missing}</p>`).join('')}
    ${rows.length ? `<p>Counting rereads at Claude's API rates gives ${n(weighted)} weekly limits of extra use.</p>` : ''}
    ${counted(`
      <p>${data.since} through ${data.now}. Weeks start on Monday in UTC. For each week, we add S / (B - S), where B is recorded Claude Code usage and S is the estimated savings in the same units. The weekly estimate uses raw tokens. The API-weighted result uses the cache rates shown under Claude Code. Subscription weights are unavailable. Codex lacks the startup detail used to assign these credits.</p>
      <p>Credits are applied in table order. Startup on the first call uses its measured input. Later calls can reuse at most that much cached input. Startup credits stop after the recorded chat is compacted. Helper savings assume a smaller start on build or fix work. We estimate no savings from model prices alone. Long chats use cache growth above both the first input and the cache read at call 20, less the handover allowance on each later call.</p>
      <p>Estimated extra weekly limits: ${rows.length ? n(total) + ' raw and ' + n(weighted) + ' API-weighted' : 'Unavailable'}.</p>
      ${table(['Driver', 'Estimated pool', 'Raw tokens saved', 'API-weighted savings'], data.driverTotals.map((row) => [row.label, n(row.pool), n(row.credited), n(row.weighted)]))}
      ${table(['Week starting', 'Raw recorded', 'Raw saved', 'API-weighted recorded', 'API-weighted saved', 'Extra use, raw', 'Extra use, weighted'], rows.map((row) => [
        row.start, n(row.raw), n(row.credited), n(row.weighted), n(row.weightedCredit), n(row.extra), n(row.weightedExtra)
      ]))}
    `)}
  `)}`;
}

function auditBody(data, kitUsd) {
  const [claude, codex] = data.providers;
  const total = claude.totals.raw;
  const helperRaw = data.helpers.reduce((acc, row) => acc + row.raw, 0);
  const footprint = data.context.reduce((acc, row) => acc + row.footprint, 0);
  const candidate = data.context.reduce((acc, row) => acc + row.candidate, 0);
  const [connectors] = data.inventory;
  const [unusedConnectors, unusedSkills] = data.driverTotals;
  const datedUsage = data.weekly.reduce((sum, week) => sum + week.raw, 0);
  const unusedShare = pct(unusedConnectors.pool + unusedSkills.pool, datedUsage);
  const biggest = claude.categories.find(({ kind }) => kind !== 'unknown' && kind !== 'mixed');
  const drivers = [
    { label: 'Repeated startup reading', raw: candidate, fix: fixLabels[5], prefix: 'Up to ', action: 'Compare fresh chats with similar work done in long chats to see how much repeated reading changes.' },
    { label: 'Helpers', raw: helperRaw, fix: fixLabels[4], action: 'Compare similar jobs with and without helpers.' },
    ...(biggest ? [{ label: workLabels[biggest.kind], raw: biggest.raw, fix: 'Fix 01: Route recurring work by job type', action: `Compare the largest ${workLabels[biggest.kind].toLowerCase()} jobs with typical jobs of the same kind.` }] : [])
  ].filter((row) => row.raw > 0).sort((a, b) => b.raw - a.raw);
  const where = section('Where your usage went', `
    <p>Share of all recorded Claude Code usage. A job can appear in more than one line.</p>
    ${drivers.length ? `<dl>${drivers.map((row) => `<div><dt>${row.label}</dt><dd>${row.prefix ?? ''}${pct(row.raw, total)}</dd></div>`).join('')}</dl>` : '<p>No usage shares available.</p>'}
    <p><strong>Connectors with no recorded calls in the last 30 days</strong><br>${connectors.count ? `${pct(connectors.unused, connectors.count)} of connectors found locally` : 'No connectors found locally'}. ${unusedConnectors.pool || unusedSkills.pool ? `Unused connectors and skills account for an estimated ${unusedShare} of Claude Code usage in the headline period.` : 'Their share of usage could not be estimated.'}</p>
    ${counted(`
      <p>The startup reading share is an upper estimate based on later calls reusing up to the size of the first call's input. The logs do not identify which information was reused.</p>
      ${table(['Driver', 'Tokens', 'Share'], drivers.map((row) => [row.label, n(row.raw), pct(row.raw, total)]))}
      <p>${n(connectors.unused)} of ${n(connectors.count)} discovered connectors had zero calls in the last 30 days on this Mac. Startup estimates use entries visible in the first request. Calls on other machines are unavailable.</p>
    `)}
  `);
  const limit = section('Limit history', `
    <p>Codex has ${n(codex.coverage.recent)} days with records in the last three months. Claude Code logs do not show limit history.</p>
    ${table(['Codex limit', 'Times seen at 100%', 'Periods observed'], data.quotas.map((row) => [
      row.duration === 300 ? '5 hours' : 'Weekly', row.windows ? n(row.saturated) : 'Unavailable', n(row.windows)
    ]))}
    ${counted(`
      <p>${data.since} through ${data.now}. Readings at 100% or higher count once per duration, reset time and local meter. Confirmed blocks are unavailable. Observed plans are ${data.plans.length ? data.plans.join(', ') : 'unavailable'}.</p>
      ${table(['Codex limit', 'Peak used', 'Local meters'], data.quotas.map((row) => [
        row.duration === 300 ? '5 hours' : 'Weekly', row.peak == null ? 'Unavailable' : n(row.peak) + '%', n(row.meters)
      ]))}
    `)}
  `);
  const priorities = section('Look at this first', `
    <ol>${drivers.map((row) => `<li><strong>${row.label}.</strong> ${row.action} <strong>${row.fix}.</strong></li>`).join('')}
    <li><strong>Connectors and skills.</strong> Review call counts and measure what they add to a fresh chat. <strong>Fix 05: Keep startup stable.</strong></li>
    <li><strong>Startup instructions.</strong> Compare how much information similar fresh chats start with. <strong>Fix 05: Keep startup stable.</strong></li></ol>
    ${counted(`<p>Helpers and build jobs together account for ${pct(data.priorities.helperBuild, total)} of recorded Claude Code usage after removing overlap. Monthly time and cash savings require timing and billing evidence.</p>`)}
  `);
  const topJobs = data.providers.flatMap((provider) => provider.topJobs).sort((a, b) => b.raw - a.raw).slice(0, 5);
  const jobs = section('Five largest jobs', `
    ${table(['Kind of work', 'Size in tokens'], topJobs.map((row) => [workLabels[row.kind], size(row.raw)]))}
    ${counted(`<p>Ranked by total tokens across both tools. Linked helper usage counts toward the parent job.</p>${table(['Kind of work', 'Tokens'], topJobs.map((row) => [workLabels[row.kind], n(row.raw)]))}`)}
  `);
  const start = section('Startup reading and helpers', `
    ${table(['Claude Code', 'Typical starting size'], data.context.map((row, i) => [
      i ? 'Helpers' : 'Main chats', size(row.median)
    ]))}
    ${table(['Kind of helper', 'Model family', 'Helpers', 'Tokens'], data.helpers.map((row) => [row.helper, row.model, n(row.jobs), size(row.raw)]))}
    ${counted(`
      <p>The starting size is first-call input, including cached input and writes. First-call input times calls, including the initial load, is ${pct(footprint, total)} of recorded usage. The separate repeated reading estimate excludes the initial load and caps each later call at the smaller of cached input and first-call input.</p>
      ${table(['Claude Code', 'Chats', 'Median', 'Smallest', 'Largest', 'Start times calls', 'Estimated repeats'], data.context.map((row, i) => [
        i ? 'Helpers' : 'Main chats', n(row.jobs), n(row.median), n(row.min), n(row.max), n(row.footprint), n(row.candidate)
      ]))}
      <p>First call input totals are measured from usage records. The parts below are startup estimates from ${n(data.startup.profiledStarts)} chats with visible entries or matching files. Byte estimates use about four bytes per token. Connector estimates use the smaller of the byte estimate and any usable first call comparison. The comparisons use similar remaining request sizes and matching model, helper kind and other visible startup parts.</p>
      ${table(['Startup part', 'Estimated tokens on first calls', 'Evidence'], [
        ['Connector tools', data.startup.measured.tools, data.startup.toolRate == null ? 'Logged tool list bytes where visible' : `Logged list and first call differences, ${n(data.startup.toolRate)} tokens per tool before the byte cap`],
        ['Connector instructions', data.startup.measured.servers, data.startup.serverRate == null ? 'Logged server instruction bytes where visible' : `Logged instructions and first call differences, ${n(data.startup.serverRate)} tokens per server before the byte cap`],
        ['Skill list', data.startup.measured.skills, 'Logged skill list bytes'],
        ['Agent list', data.startup.measured.agents, 'Logged agent list bytes'],
        ['CLAUDE.md', data.startup.measured.claude, 'Local file sizes when referenced in startup'],
        ['MEMORY.md', data.startup.measured.memory, 'Local file sizes when referenced in startup']
      ].map(([label, amount, evidence]) => [label, amount ? n(amount) : 'Unavailable', amount ? evidence : 'No usable startup evidence']))}
      <p>Helper kind and model family come from local metadata. Descriptions stay private.</p>
      ${table(['Kind of helper', 'Model family', 'Tokens'], data.helpers.map((row) => [row.helper, row.model, n(row.raw)]))}
    `)}
  `);
  const inventory = section('Connectors and skills', `
    ${data.inventory.map(({ kind, entries, count }) => {
      let custom = 0;
      return `<h3>${kind === 'connector' ? 'Connectors' : 'Skills'} (${n(count)})</h3>`
        + table(['Local label', 'Calls in last 30 days', 'All recorded calls', ...(kind === 'connector' ? ['Tools seen at startup'] : [])], entries.slice(0, 5).map((row) => [
          row.label ?? 'Custom ' + kind + ' ' + ++custom, n(row.recent), n(row.calls),
          ...(kind === 'connector' ? [n(row.listedTools)] : [])
        ])) + (count > 5 ? `<p>and ${n(count - 5)} more</p>` : '');
    }).join('')}
    ${counted('<p>Tool records, local Claude Code settings and installed plugins identify entries. Custom labels keep private identifiers out of the report. Tool counts show the largest list observed for a connector in a first call. Skill calls include recorded slash commands for known skills. The logs show recorded calls on this Mac only.</p>')}
  `);
  const paste = [
    'Explain where my usage goes and what the evidence can support. Give me three things to measure first. Ask me before using any tools or editing anything.',
    ...data.providers.map((p) => `${p.name}, ${p.coverage.start ?? 'no dated records'} to ${p.coverage.end ?? 'unavailable'}, ${size(p.totals.raw)} tokens, ${pct(p.totals.read, p.totals.raw)} used again. Work shares: ${p.categories.map((row) => workLabels[row.kind] + ' ' + pct(row.raw, p.totals.raw)).join(', ') || 'unavailable'}.`),
    `Claude Code helpers account for ${pct(helperRaw, total)} of usage. Repeated startup reading accounts for up to ${pct(candidate, total)}. Actual subscription headroom is unknown.`
  ].join('\n\n');
  return `${where}${kitOffer(kitFinding(data, drivers), kitUsd)}${savings(data)}${limit}${priorities}
${data.providers.map((provider) => providerReport(provider, data.independent)).join('')}
${jobs}${start}${inventory}
${section('Paste into your AI', '<pre>' + escape(paste) + '</pre>')}
`;
}

const kitPromise = 'The kit fixes this first. 40% fewer tokens per job in 2 weeks, or a full refund.';
const checkoutUrl = siteOrigin + '/?checkout=1#kit';

function kitFinding(data, drivers) {
  const tokens = data.providers[0].totals.raw;
  if (!tokens) return '';
  const cause = drivers?.[0] ?? data.driverTotals.reduce((max, row) => row.pool > max.pool ? row : max);
  const dated = estimate(data.weekly).tokens;
  if (drivers?.length) return `Your largest measured cause was ${cause.label.toLowerCase()}, at ${(cause.prefix ?? '').toLowerCase()}${pct(cause.raw, tokens)} of recorded Claude Code usage.`;
  return cause.pool && dated ? `Your largest measured cause was ${cause.label.toLowerCase()}, at ${pct(cause.pool, dated)} of recorded Claude Code usage.` : '';
}

function kitOffer(finding, kitUsd) {
  return finding ? `<section class="kit-offer">
    <p>${escape(finding)}</p>
    <p>${kitPromise}</p>
    ${Number.isFinite(kitUsd) ? '<p>$' + kitUsd + '</p>' : ''}
    <p><a class="kit-button" href="${checkoutUrl}">Get the Coolburn Kit</a></p>
  </section>` : '';
}

export function renderMarkdown(groups, kitUsd) {
  return '# Your Coolburn audit\n\n' + groups.map(({ scans, labels }) => {
    const { tokens, extraJobs } = estimate(scans.weekly);
    const startup = scans.driverTotals.slice(0, 4).reduce((sum, row) => sum + row.credited, 0);
    const finding = kitFinding(scans);
    return [
      '## ' + labels.filter(Boolean).join(' and '),
      '### Where your usage went',
      ...scans.driverTotals.filter((row) => row.pool && tokens).sort((a, b) => b.pool - a.pool).map((row) => `- ${row.label}: ${size(row.pool)} eligible tokens (${pct(row.pool, tokens)} of recorded Claude Code usage)`),
      finding && [finding, kitPromise, Number.isFinite(kitUsd) ? `$${kitUsd}` : '', `[Get the Coolburn Kit](${checkoutUrl})`].filter(Boolean).join('\n\n'),
      '### Estimated savings',
      'The figures below are estimates from your logs. The guarantee is measured after the kit is applied: median tokens per job down 40% in 2 weeks, or a full refund.',
      tokens ? `Startup savings alone: ${pct(startup, tokens)} of recorded weekly Claude Code usage. Across all estimated fixes, you could run ${extraJobsText(extraJobs)} at the same token budget.` : 'No dated Claude Code usage to estimate from.',
    ].filter(Boolean).join('\n\n');
  }).join('\n\n') + '\n';
}

export function render(data, groups = [], kitUsd) {
  const accountRows = groups.flatMap(({ scans, labels }) => scans.providers.flatMap((provider, i) =>
    labels[i] ? [[labels[i], n(provider.totals.raw), n(provider.totals.calls), i && scans.plans.length ? scans.plans.join(', ') : 'Unavailable']] : []));
  const planCount = new Set(groups.flatMap(({ scans }) => scans.plans)).size;
  const combined = groups.length ? section(`Across your ${n(accountRows.length)} ${accountRows.length === 1 ? 'account' : 'accounts'}`,
    `<p>${n(planCount)} distinct plans detected.</p>` + table(['Account', 'Tokens', 'Calls or usage records', 'Observed plans'], [
    ...accountRows,
    ['Combined', n(groups.reduce((sum, group) => sum + group.scans.providers.reduce((total, provider) => total + provider.totals.raw, 0), 0)),
      n(groups.reduce((sum, group) => sum + group.scans.providers.reduce((total, provider) => total + provider.totals.calls, 0), 0)), ''],
  ])) : '';
  const details = groups.length ? groups.map(({ scans, labels }) =>
    `<h2>${escape(labels.filter(Boolean).join(' and '))}</h2>${auditBody(scans, kitUsd)}`).join('') : data ? auditBody(data, kitUsd) : '<p>No account directories found.</p>';
  const scans = groups.length ? groups.map((group) => group.scans) : data ? [data] : [];
  const claudeTokens = scans.reduce((sum, scan) => sum + scan.providers[0].totals.raw, 0);
  const helperTokens = scans.reduce((sum, scan) => sum + scan.helpers.reduce((total, row) => total + row.raw, 0), 0);
  const biggest = scans.reduce((max, scan) => Math.max(max,
    ...scan.providers.flatMap((provider) => provider.topJobs.map((job) => job.raw))), 0);
  const datedTokens = scans.reduce((sum, scan) => sum + estimate(scan.weekly).tokens, 0);
  const causes = scans[0]?.driverTotals.map((row, index) => ({
    label: row.label,
    tokens: scans.reduce((sum, scan) => sum + scan.driverTotals[index].pool, 0),
    index,
  })) ?? [];
  const [cause] = causes.filter(({ tokens }) => tokens > 0).sort((a, b) => b.tokens - a.tokens);
  let heading = biggest ? `Your largest job used ${size(biggest)} tokens` : 'Where your tokens went';
  if (datedTokens && cause && cause.index !== 4 && cause.tokens > helperTokens) {
    heading = `${cause.label} was your biggest measured cause (${pct(cause.tokens, datedTokens)} of recorded Claude Code usage)`;
  } else if (claudeTokens && helperTokens) {
    heading = `Helper agents used ${pct(helperTokens, claudeTokens)} of your Claude Code tokens`;
  }
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; base-uri 'none';">
<meta name="referrer" content="no-referrer">
<title>Coolburn usage audit</title>
<style>
${fonts}
:root{color-scheme:light;--paper:#F0EEE6;--panel:#FAF9F5;--rule:#DDD8CC;--ink:#1A1915;--muted:#6B6558;--burn:#D97757}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 Geist,system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{width:min(100% - 32px,960px);margin:clamp(24px,5vw,72px) auto}
header{margin-bottom:28px;border-top:4px solid var(--burn);padding-top:16px}
.brand{font-weight:600;color:var(--ink);margin:0 0 20px}
h1,h2,h3{font-family:Newsreader,Georgia,serif;font-weight:500;line-height:1.04;letter-spacing:-.035em}
h1{font-size:clamp(2.35rem,5vw,4.5rem);max-width:23ch;margin:0 0 16px}
h2{font-size:clamp(1.85rem,3vw,2.65rem);margin:0 0 12px}
h3{font-size:1.55rem;margin:20px 0 8px}
p{margin:8px 0;color:var(--muted);max-width:76ch}
header strong, section strong{color:var(--ink)}
section{min-width:0;background:var(--panel);border:1px solid var(--rule);padding:clamp(16px,3vw,32px);border-radius:12px;margin-bottom:16px}
dl{margin:12px 0}
dl div{display:flex;justify-content:space-between;align-items:baseline;gap:12px;border-bottom:1px solid var(--rule);padding:8px 0}
dd{margin:0;font-weight:650;white-space:nowrap}
ol{padding-left:1.3em;margin:8px 0}
li+li{margin-top:8px}
.total strong{font-size:1.45rem}
details{margin-top:16px;padding-top:10px;border-top:1px solid var(--rule)}
summary{cursor:pointer;font-size:.875rem;font-weight:550;width:fit-content}
.scroll{max-width:100%;overflow:auto}
table{border-collapse:collapse;width:100%;font-size:.875rem}
th,td{text-align:left;padding:8px;border-bottom:1px solid var(--rule);overflow-wrap:anywhere}
thead{color:var(--muted)}
th:first-child,td:first-child{padding-left:0}
tbody th{font-weight:550}
a{color:var(--ink)}
.kit-offer{padding:1rem;border:1px solid var(--rule);border-radius:8px}
.kit-button{display:inline-block;padding:.6rem .9rem;background:var(--burn);color:#1a1915;border-radius:6px;font-weight:700}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;color:var(--muted);margin:0}
@media(max-width:500px){table{font-size:.8rem}th,td{padding:6px 4px}}
</style></head>
<body><main>
<header><p class="brand">Coolburn usage audit</p><h1>${escape(heading)}</h1></header>
${combined}${biggest && helperTokens ? `<p>Your largest job used ${size(biggest)} tokens.</p>` : ''}${details}
</main></body></html>`;
}

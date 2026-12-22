import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { classify, observe, observeCodex, signals } from './classify.mjs';
import { entries, files, records, smallJson } from './input.mjs';
import { creditCall, drivers, encodeStartup, instructionBytes, longChatCalls, observeStartup, sizeStartup, startupEvidence } from './savings.mjs';
import { firstPromptLine, isClaudePrompt, trackTurns } from './turns.mjs';

export const day = 86_400_000;
const week = 7 * day;
const epochMonday = 4 * day;
export const weekOf = (time) => Math.floor((time - epochMonday) / week) * week + epochMonday;
const number = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const sum = (values) => values.reduce((total, value) => total + value, 0);
const timeOf = (value) => typeof value === 'string' ? Date.parse(value) : NaN;
const date = (time) => new Date(time).toISOString().slice(0, 10);
const knownConnectors = ['github', 'linear', 'notion', 'slack', 'figma', 'playwright', 'context7', 'supabase', 'stripe', 'sentry', 'atlassian', 'google-drive'];
const knownSkills = ['simplify', 'review', 'security-review', 'init', 'claude-api', 'frontend-design', 'pdf', 'docx', 'xlsx', 'pptx', 'skill-creator'];
const knownPlans = ['free', 'plus', 'pro', 'team', 'business', 'enterprise', 'edu'];
const agentKinds = ['explore', 'plan', 'general-purpose', 'architect', 'reviewer', 'verifier', 'debugger', 'worker'];

function safeModel(value) {
  const match = /^(?:claude-)?(haiku|sonnet|opus)(?:-[\d-]+)?$/i.exec(value ?? '');
  return match ? match[1].toLowerCase() : 'unknown';
}

function loggedModel(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(value) ? value : null;
}

function projectFolder(value) {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/[\\/]+$/, '') || '/' : null;
}

function helperKind(meta) {
  const kind = typeof meta?.agentType === 'string' ? meta.agentType.toLowerCase() : '';
  if (agentKinds.includes(kind)) return kind;
  const description = typeof meta?.description === 'string' ? meta.description : '';
  const hints = [
    ['reviewer', /\b(review|verify|audit)\b/i],
    ['explore', /\b(research|search|explore|find)\b/i],
    ['plan', /\b(plan|design|architect)\b/i],
    ['debugger', /\b(debug|diagnose|investigate)\b/i],
    ['worker', /\b(build|implement|write|edit)\b/i]
  ];
  return hints.find(([, pattern]) => pattern.test(description))?.[0] ?? 'other';
}

function claudeUsage(usage) {
  if (!usage) return;
  const read = number(usage.cache_read_input_tokens);
  const five = number(usage.cache_creation?.ephemeral_5m_input_tokens);
  const hour = number(usage.cache_creation?.ephemeral_1h_input_tokens);
  const write = Math.max(number(usage.cache_creation_input_tokens), five + hour);
  const input = number(usage.input_tokens);
  const output = number(usage.output_tokens);
  return [read, write, input, output, hour, write - five - hour];
}

function codexUsage(usage) {
  if (!usage || !Number.isSafeInteger(usage.input_tokens) || !Number.isSafeInteger(usage.output_tokens)) return;
  return [number(usage.input_tokens), Math.min(number(usage.cached_input_tokens), number(usage.input_tokens)), number(usage.output_tokens)];
}

function same(a, b) {
  return a && b && a.every((value, index) => value === b[index]);
}

function decode(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function evidence(db, provider, now, since) {
  const stats = { files: 0, skipped: 0, malformed: 0, oversized: 0, missingIds: 0 };
  const names = db.prepare('INSERT OR IGNORE INTO names VALUES (?, ?, ?, 0, 0, 0)');
  const count = db.prepare('UPDATE names SET calls = calls + 1, recent = recent + ?, undated = undated + ? WHERE kind = ? AND id = ?');
  const dateRow = db.prepare('INSERT OR IGNORE INTO days VALUES (?, ?, ?)');
  const toolRow = db.prepare('INSERT OR IGNORE INTO tool_events VALUES (?)');
  const slash = db.prepare('INSERT OR IGNORE INTO slash_events VALUES (?, ?, ?, ?)');
  const recent = (time) => Number(time >= now - 30 * day && time <= now);
  function name(kind, raw, time, used = false) {
    if (typeof raw !== 'string' || !raw || raw.length > 512) return;
    const known = kind === 'connector' ? knownConnectors : knownSkills;
    const id = hash(raw);
    names.run(kind, id, known.includes(raw) ? raw : null);
    if (used) count.run(recent(time), Number(!Number.isFinite(time)), kind, id);
    return id;
  }
  function tool(id, state, raw, args, time) {
    if (typeof raw !== 'string' || !toolRow.run(id).changes) return;
    const label = raw.toLowerCase();
    const connector = /^mcp__(.+?)__/.exec(raw);
    if (connector) name('connector', connector[1], time, true);
    if (label === 'skill') name('skill', args?.skill, time, true);
    (provider === 'Codex' ? observeCodex : observe)(state, label, args);
  }
  function dated(time) {
    if (Number.isFinite(time) && time <= now) dateRow.run(provider, date(time), Number(time >= since));
  }
  function slashCommand(id, message, time) {
    const content = typeof message?.content === 'string' ? [{ text: message.content }] : message?.content;
    if (!Array.isArray(content)) return;
    for (const item of content) {
      const match = typeof item?.text === 'string' && /^<command-name>\/([^<\s]{1,512})<\/command-name>/.exec(item.text);
      if (match) slash.run(hash(id + ':' + match[1]), hash(match[1]), recent(time), Number(!Number.isFinite(time)));
    }
  }
  return { stats, name, tool, dated, slashCommand };
}

async function inventory(home, ev) {
  const settings = await Promise.all(['settings.json', 'settings.local.json', '.mcp.json'].map((file) => smallJson(join(home, file))));
  settings.push(await smallJson(join(dirname(home), '.claude.json')));
  function connectors(config) {
    for (const key of Object.keys(config?.mcpServers ?? {})) ev.name('connector', key);
  }
  for (const config of settings) connectors(config);
  for await (const entry of entries(join(home, 'skills'), ev.stats)) {
    if (entry.isDirectory()) ev.name('skill', entry.name);
  }
  const plugins = join(home, 'plugins');
  const installed = await smallJson(join(plugins, 'installed_plugins.json'));
  for (const records of Object.values(installed?.plugins ?? {})) {
    if (!Array.isArray(records)) continue;
    for (const item of records) {
      if (typeof item?.installPath !== 'string') continue;
      const location = relative(join(plugins, 'cache'), item.installPath);
      if (!location || location.startsWith('..') || location.split(sep).length !== 3) continue;
      let base = join(plugins, 'cache');
      let safe = true;
      for (const part of location.split(sep)) {
        let found = false;
        for await (const entry of entries(base, ev.stats)) {
          if (entry.name === part && entry.isDirectory()) { found = true; break; }
        }
        if (!found) { safe = false; break; }
        base = join(base, part);
      }
      if (!safe) continue;
      const mcp = await smallJson(join(base, '.mcp.json'));
      connectors(mcp?.mcpServers ? mcp : { mcpServers: mcp });
      for await (const entry of entries(join(base, 'skills'), ev.stats)) {
        if (entry.isDirectory()) ev.name('skill', entry.name);
      }
    }
  }
}

function resultRecorder(db, findings) {
  if (!findings) return;
  const save = db.prepare('INSERT OR IGNORE INTO large_results VALUES (?, ?, ?)');
  function size(value) {
    if (typeof value === 'string') return Buffer.byteLength(value);
    if (!Array.isArray(value)) return 0;
    return value.reduce((total, item) => total + size(item?.text), 0);
  }
  return (key, job, time, content) => {
    if (!(time >= findings.start && time < findings.end)) return;
    const bytes = size(content);
    if (bytes >= 16_384) save.run(hash(key), job, bytes);
  };
}

async function scanClaude(db, home, ev, turns, findings, details) {
  const result = resultRecorder(db, findings);
  const existing = db.prepare('SELECT raw FROM claude WHERE id = ?');
  const audit = db.prepare('INSERT INTO claude_audit VALUES (?, ?, ?, ?, ?)');
  const put = db.prepare(`INSERT INTO claude VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET read=excluded.read, write=excluded.write, input=excluded.input,
    output=excluded.output, raw=excluded.raw, hour=excluded.hour, assumed=excluded.assumed, ask_model=excluded.ask_model
    WHERE excluded.raw > claude.raw OR (excluded.raw = claude.raw AND excluded.assumed < claude.assumed)`);
  const job = db.prepare('INSERT OR REPLACE INTO jobs VALUES (?, ?, ?, ?, ?, ?)');
  const saveStartup = db.prepare('INSERT OR IGNORE INTO startup_samples VALUES (?, ?, ?)');
  const saveBoundary = db.prepare('INSERT OR IGNORE INTO compact_boundaries VALUES (?, ?)');
  const statCache = new Map();
  let independent = 0;
  let calls = 0;
  await inventory(home, ev);
  const root = join(home, 'projects');
  for await (const path of files(root, ev.stats, 'projects')) {
    ev.stats.files++;
    const helper = basename(dirname(path)) === 'subagents';
    const id = hash(helper ? relative(root, path) : basename(path));
    const parent = helper ? hash(basename(dirname(dirname(path))) + '.jsonl') : id;
    const meta = helper ? await smallJson(path.replace(/\.jsonl$/, '.meta.json')) : undefined;
    const state = signals();
    let fileTotal = 0;
    let fileCalls = 0;
    let index = 0;
    let observedModel = 'unknown';
    let blobs;
    let reminders = startupEvidence();
    let first = true;
    let cwd;
    let prompt;
    let compacted = false;
    for await (const row of records(path, ev.stats)) {
      if (!row || typeof row !== 'object') continue;
      index++;
      const time = timeOf(row.timestamp);
      if (details && !prompt && !helper && isClaudePrompt(row)) prompt = firstPromptLine(row.message?.content);
      turns?.claude(row, id, parent, time, index);
      ev.dated(time);
      if (row.type === 'system' && row.subtype === 'compact_boundary') {
        saveBoundary.run(id, index);
        compacted = true;
      }
      if (first) {
        cwd ??= row.cwd;
        if (row.type === 'api-request-blob') observeStartup(blobs ??= startupEvidence(), row.message, row);
        if (row.type === 'user' && !blobs) observeStartup(reminders, row.message);
      }
      if (row.type === 'user') ev.slashCommand(row.uuid ?? id + ':' + index, row.message, time);
      if (row.type === 'user' && Array.isArray(row.message?.content)) {
        for (const [position, item] of row.message.content.entries()) {
          if (item?.type !== 'tool_result') continue;
          if (item.is_error) state.failed = true;
          result?.(item.tool_use_id ?? id + ':' + index + ':' + position, id, time, item.content);
        }
      }
      if (row.type !== 'assistant') continue;
      const msg = row.message;
      const usage = claudeUsage(msg?.usage);
      const event = typeof msg?.id === 'string' && msg.id ? msg.id : null;
      observedModel = safeModel(msg?.model) === 'unknown' ? observedModel : safeModel(msg.model);
      if (Array.isArray(msg?.content)) {
        for (const [position, item] of msg.content.entries()) {
          if (item?.type !== 'tool_use') continue;
          ev.tool(hash(JSON.stringify(['claude', item.id ?? [event ?? id, position, event ? 0 : index]])), state, item.name, item.input, time);
        }
      }
      if (!usage || !sum(usage.slice(0, 4))) continue;
      if (!event) ev.stats.missingIds++;
      const key = hash(event ? 'message:' + event : id + ':' + (row.uuid ?? index));
      const raw = sum(usage.slice(0, 4));
      audit.run(key, ...usage.slice(0, 4));
      const previous = existing.get(key);
      if (first) {
        first = false;
        if (!compacted) {
          const evidence = blobs ?? reminders;
          const project = join(root, relative(root, path).split(sep)[0]);
          const files = await instructionBytes(home, project, cwd, evidence.files, statCache);
          const sample = { ...encodeStartup(evidence, ev.name), ...files, request: Boolean(blobs) };
          if (sample.toolCount || sample.serverCount || sample.skills || sample.agents || files.claude || files.memory) {
            saveStartup.run(id, key, JSON.stringify(sample));
          }
        }
        blobs = reminders = undefined;
      }
      put.run(key, id, Number.isFinite(time) ? time : null, index, ...usage.slice(0, 4), raw, ...usage.slice(4),
        details ? loggedModel(msg?.model) ?? loggedModel(meta?.model) : null);
      fileTotal += Math.max(0, raw - (previous?.raw ?? 0));
      fileCalls += Number(!previous);
    }
    independent += fileTotal;
    calls += fileCalls;
    const model = safeModel(meta?.model);
    job.run(id, 'Claude Code', parent, helper ? helperKind(meta) : null, model === 'unknown' ? observedModel : model, classify(state));
    details?.set(id, { prompt, project: projectFolder(cwd) });
  }
  return { raw: independent, calls };
}

function saveLimits(db, since, now, findings) {
  const put = db.prepare(`INSERT INTO limits VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope, duration, reset) DO UPDATE SET used=max(used, excluded.used),
    first=min(first, excluded.first), last=max(last, excluded.last)`);
  const daily = findings && db.prepare(`INSERT INTO weekly_meters VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope, day, reset) DO UPDATE SET peak=max(peak, excluded.peak),
    used=CASE WHEN excluded.time >= time THEN excluded.used ELSE used END, time=max(time, excluded.time)`);
  return (limits, account, time) => {
    if (!limits || !Number.isFinite(time) || time < since || time > now) return;
    const scope = hash(JSON.stringify([account, limits.limit_id ?? 'codex']));
    const plan = knownPlans.includes(limits.plan_type) ? limits.plan_type : 'unknown';
    for (const slot of [limits.primary, limits.secondary]) {
      const length = slot?.window_minutes;
      if (![300, 10080].includes(length) || !Number.isFinite(slot.used_percent) || !number(slot.resets_at)) continue;
      const used = Math.max(0, slot.used_percent);
      const reset = slot.resets_at * 1000;
      put.run(scope, length, reset, used, time, time, plan);
      if (daily && length === 10080 && reset > time && reset <= time + week) {
        daily.run(account ? scope : 'unknown:' + scope, date(time), reset, time, used, used);
      }
    }
  };
}

async function scanCodex(db, home, ev, since, now, turns, includeArchives, findings, details) {
  const addLimits = saveLimits(db, since, now, findings);
  const result = resultRecorder(db, findings);
  const job = db.prepare('INSERT OR REPLACE INTO jobs VALUES (?, ?, ?, ?, ?, ?)');
  const put = db.prepare('INSERT OR IGNORE INTO codex VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const cursor = db.prepare('SELECT input, cached, output, signals FROM cursors WHERE id = ?');
  const update = db.prepare('INSERT OR REPLACE INTO cursors VALUES (?, ?, ?, ?, ?)');
  async function* rollouts() {
    yield* files(join(home, 'sessions'), ev.stats, 'codex');
    if (includeArchives) yield* files(join(home, 'archived_sessions'), ev.stats, 'codex');
  }
  for await (const path of rollouts()) {
    ev.stats.files++;
    let id = hash(path);
    let account = '';
    let parent = id;
    let inheritedBefore;
    let previous;
    let lastBoundary;
    let index = 0;
    let gap = false;
    let state = signals();
    let cwd;
    let model;
    let prompt;
    let fallbackPrompt;
    for await (const row of records(path, ev.stats, () => { gap = true; })) {
      if (!row || typeof row !== 'object') continue;
      index++;
      const time = timeOf(row.timestamp);
      ev.dated(time);
      const data = row.payload;
      if (!data) continue;
      if (row.type === 'session_meta') {
        if (index === 1) {
          if (typeof data.id === 'string') id = hash(data.id);
          account = data.creator_account_id ?? '';
          cwd = data.cwd;
          model = loggedModel(data.model);
          const parentId = data.source?.subagent?.thread_spawn?.parent_thread_id ?? data.parent_thread_id;
          parent = typeof parentId === 'string' ? hash(parentId) : id;
          inheritedBefore = data.forked_from_id || parent !== id ? timeOf(data.timestamp ?? row.timestamp) : undefined;
          const saved = cursor.get(id);
          if (saved) {
            if (saved.input != null) previous = [saved.input, saved.cached, saved.output];
            state = JSON.parse(saved.signals);
          }
        }
        turns?.codex(row, id, time, index);
        continue;
      }
      turns?.codex(row, id, time, index);
      if (details) {
        if (row.type === 'turn_context') {
          cwd ??= data.cwd;
          model = loggedModel(data.model) ?? model;
        }
        if (row.type === 'event_msg' && data.type === 'model_switch') model = loggedModel(data.to_model) ?? model;
        if (row.type === 'event_msg' && data.type === 'user_message') prompt ??= firstPromptLine(data.message);
        if (row.type === 'response_item' && data.type === 'message' && data.role === 'user') {
          fallbackPrompt ??= firstPromptLine(data.content);
        }
      }
      if (row.type === 'response_item') {
        if (data.type === 'function_call' || data.type === 'custom_tool_call' || data.type === 'web_search_call') {
          ev.tool(hash(JSON.stringify(['codex', data.call_id ?? [id, index]])), state, data.name ?? data.type, decode(data.arguments ?? data.input), time);
        }
        if (data.type === 'function_call_output' || data.type === 'custom_tool_call_output') {
          result?.(data.call_id ?? id + ':' + index, id, time, data.output);
          const output = Array.isArray(data.output) ? data.output.map((item) => item?.text) : [data.output];
          if (output.some((item) => typeof item === 'string' && /(?:Process exited with code|Exit code:)\s*[1-9]/i.test(item))) state.failed = true;
        }
      }
      if (row.type !== 'event_msg' || data.type !== 'token_count') continue;
      addLimits(data.rate_limits, account, time);
      const total = codexUsage(data.info?.total_token_usage);
      const last = codexUsage(data.info?.last_token_usage);
      if (!total && !last) continue;
      const boundary = JSON.stringify([row.timestamp ?? index, last]);
      if ((total && same(total, previous)) || (!total && boundary === lastBoundary)) continue;
      lastBoundary = boundary;
      const delta = total && previous ? total.map((value, i) => value - previous[i]) : null;
      if (total) previous = total;
      const amount = (delta?.every((value) => value >= 0) && (!gap || !last) ? delta : last ?? total);
      gap = false;
      if (time < inheritedBefore || !amount || !sum(amount)) continue;
      const [input, cache, output] = amount;
      const key = hash(JSON.stringify([row.timestamp ?? [id, index], total, last]));
      put.run(key, id, Number.isFinite(time) ? time : null, index, Math.max(0, input - cache), Math.min(cache, input),
        output, input + output, details ? loggedModel(data.info?.model) ?? model ?? null : null);
    }
    update.run(id, ...(previous ?? [null, null, null]), JSON.stringify(state));
    job.run(id, 'Codex', parent, null, 'unknown', classify(state));
    if (details) {
      const saved = details.get(id);
      details.set(id, { prompt: saved?.prompt ?? prompt ?? fallbackPrompt, project: saved?.project ?? projectFolder(cwd) });
    }
  }
}

const schema = `
  PRAGMA journal_mode=OFF;
  PRAGMA temp_store=FILE;
  PRAGMA cache_size=-8192;
  CREATE TABLE claude(id TEXT PRIMARY KEY, job TEXT, time INTEGER, seq INTEGER, read INTEGER, write INTEGER,
    input INTEGER, output INTEGER, raw INTEGER, hour INTEGER, assumed INTEGER, ask_model TEXT);
  CREATE TABLE claude_audit(id TEXT, read INTEGER, write INTEGER, input INTEGER, output INTEGER);
  CREATE TABLE codex(id TEXT PRIMARY KEY, job TEXT, time INTEGER, seq INTEGER, input INTEGER, read INTEGER, output INTEGER, raw INTEGER,
    ask_model TEXT);
  CREATE TABLE cursors(id TEXT PRIMARY KEY, input INTEGER, cached INTEGER, output INTEGER, signals TEXT);
  CREATE TABLE jobs(id TEXT, provider TEXT, parent TEXT, helper TEXT, model TEXT, kind TEXT, PRIMARY KEY(provider,id));
  CREATE TABLE days(provider TEXT, date TEXT, recent INTEGER, PRIMARY KEY(provider,date));
  CREATE TABLE limits(scope TEXT, duration INTEGER, reset INTEGER, used REAL, first INTEGER, last INTEGER,
    plan TEXT, PRIMARY KEY(scope,duration,reset));
  CREATE TABLE large_results(id TEXT PRIMARY KEY, job TEXT, bytes INTEGER);
  CREATE TABLE weekly_meters(scope TEXT, day TEXT, reset INTEGER, time INTEGER, used REAL, peak REAL,
    PRIMARY KEY(scope,day,reset));
  CREATE TABLE names(kind TEXT, id TEXT, label TEXT, calls INTEGER, recent INTEGER, undated INTEGER, PRIMARY KEY(kind,id));
  CREATE TABLE tool_events(id TEXT PRIMARY KEY);
  CREATE TABLE slash_events(id TEXT PRIMARY KEY, skill TEXT, recent INTEGER, undated INTEGER);
  CREATE TABLE startup_samples(job TEXT PRIMARY KEY, call TEXT, evidence TEXT);
  CREATE TABLE compact_boundaries(job TEXT, seq INTEGER, PRIMARY KEY(job,seq));
`;

function startOfHistory(now) {
  const date = new Date(now);
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 3, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return +target;
}

export async function scan({ claudeHome, codexHome, now = Date.now(), window, findings, askWindow }) {
  const folder = await mkdtemp(join(tmpdir(), 'coolburn-scan-'));
  let db;
  try {
    db = new DatabaseSync(join(folder, 'counts.sqlite'));
    db.exec(schema);
    db.exec('BEGIN');
    const since = startOfHistory(now);
    const claude = evidence(db, 'Claude Code', now, since);
    const codex = evidence(db, 'Codex', now, since);
    const claudeTurns = findings && claudeHome ? trackTurns(findings.end) : undefined;
    const codexTurns = findings && codexHome ? trackTurns(findings.end) : undefined;
    const claudeDetails = askWindow && new Map();
    const codexDetails = askWindow && new Map();
    const independent = claudeHome ? await scanClaude(db, claudeHome, claude, claudeTurns, findings, claudeDetails) : { raw: 0, calls: 0 };
    if (codexHome) await scanCodex(db, codexHome, codex, findings?.start ?? since,
      findings ? findings.end - 1 : now, codexTurns, Boolean(window || findings || askWindow), findings, codexDetails);
    if (askWindow) return [
      ...(claudeHome ? askUsage(db, askWindow, 'claude', 'Claude Code', claudeDetails) : []),
      ...(codexHome ? askUsage(db, askWindow, 'codex', 'Codex', codexDetails) : []),
    ];
    if (window) return [
      ...windowUsage(db, window, 'claude', 'Claude Code', 'read * 0.1 + (write - hour) * 1.25 + hour * 2 + input + output'),
      ...windowUsage(db, window, 'codex', 'Codex', 'read * 0.1 + input + output'),
    ];
    if (findings) return findingUsage(db, findings, claudeHome ? 'claude' : 'codex',
      claudeHome ? 'Claude Code' : 'Codex', claudeTurns ?? codexTurns);
    return summarize(db, { claude, codex, independent, since, now });
  } finally {
    db?.close();
    await rm(folder, { recursive: true, force: true });
  }
}

// Resolve helper chains once per session. A missing parent id still groups
// sibling helpers whose logs identify the same root.
function sessionRoots(db, provider) {
  const sessions = new Map(db.prepare('SELECT * FROM jobs WHERE provider = ?').all(provider).map((row) => [row.id, row]));
  const roots = new Map();
  function root(id) {
    if (roots.has(id)) return roots.get(id);
    const seen = new Set();
    let current = id;
    while (sessions.get(current)?.parent && sessions.get(current).parent !== current) {
      seen.add(current);
      current = sessions.get(current).parent;
      if (seen.has(current)) return id;
    }
    roots.set(id, current);
    return current;
  }
  return { sessions, root };
}

function windowUsage(db, { start, end }, table, provider, weighted) {
  const { root } = sessionRoots(db, provider);
  const groups = new Map();
  const usage = db.prepare(`SELECT job, time, raw, ${weighted} AS weighted
    FROM ${table} WHERE time >= ? AND time < ? AND raw > 0`);
  for (const row of usage.iterate(start, end)) {
    const day = date(row.time);
    const job = root(row.job);
    const key = day + job;
    if (!groups.has(key)) groups.set(key, { date: day, job, raw: 0, weighted: 0, calls: 0 });
    const group = groups.get(key);
    group.raw += row.raw;
    group.weighted += row.weighted;
    group.calls++;
  }
  return [...groups.values()];
}

function askUsage(db, { start, end }, table, provider, details) {
  const { sessions, root } = sessionRoots(db, provider);
  const groups = db.prepare(`SELECT job, strftime('%Y-%m-%d', time / 1000, 'unixepoch') AS date,
    ask_model AS model, sum(raw) AS raw FROM ${table}
    WHERE time >= ? AND time < ? AND raw > 0 GROUP BY job, date, model`);
  return Array.from(groups.iterate(start, end), (row) => {
    const job = root(row.job);
    return {
      ...row, job, provider, helper: job !== row.job,
      kind: sessions.get(job)?.kind ?? 'unknown',
      project: details.get(job)?.project ?? details.get(row.job)?.project ?? 'Unknown',
      prompt: details.get(job)?.prompt ?? null,
    };
  });
}

function findingUsage(db, { start, end }, table, provider, turns) {
  const { sessions, root } = sessionRoots(db, provider);
  const turnAt = turns.assign();
  const jobs = new Map();
  const helpers = new Map();
  let total = 0;
  let helperRaw = 0;
  const usage = db.prepare(`SELECT job, time, seq, raw FROM ${table} WHERE time >= ? AND time < ?`);
  for (const row of usage.iterate(start, end)) {
    const id = root(row.job);
    const job = jobs.get(id) ?? { id, raw: 0, late: 0, kind: sessions.get(id)?.kind };
    job.raw += row.raw;
    if (turnAt(id, row.time, id === row.job ? row.seq : Infinity) >= 8) job.late += row.raw;
    jobs.set(id, job);
    total += row.raw;
    if (table !== 'claude' || !sessions.get(row.job)?.helper) continue;
    const helper = helpers.get(row.job) ?? { id: row.job, job: id, raw: 0 };
    helper.raw += row.raw;
    helpers.set(row.job, helper);
    helperRaw += row.raw;
  }
  const startup = table === 'claude' ? db.prepare(`SELECT c.read+c.write+c.input AS input,
      coalesce(json_extract(s.evidence, '$.claude'),0) AS bytes
    FROM startup_samples s JOIN claude c ON c.id=s.call AND c.job=s.job
    JOIN jobs j ON j.id=c.job AND j.provider='Claude Code'
    WHERE j.helper IS NULL AND c.time >= ? AND c.time < ? AND json_extract(s.evidence, '$.claude') > 0
    ORDER BY bytes`).all(start, end) : [];
  const largeResults = new Map();
  for (const row of db.prepare('SELECT job, count(*) AS count, sum(bytes) AS bytes FROM large_results GROUP BY job').iterate()) {
    const id = root(row.job);
    const item = largeResults.get(id) ?? { id, count: 0, bytes: 0 };
    item.count += row.count;
    item.bytes += row.bytes;
    largeResults.set(id, item);
  }
  return { total, helperRaw, helpers: [...helpers.values()], jobs: [...jobs.values()], startup, largeResults: [...largeResults.values()],
    meters: db.prepare('SELECT * FROM weekly_meters ORDER BY day, time, scope').all() };
}

function summarize(db, { claude, codex, independent, since, now }) {
  db.exec('CREATE TEMP TABLE roots(provider TEXT, id TEXT, root TEXT, PRIMARY KEY(provider, id))');
  const saveRoot = db.prepare('INSERT INTO roots VALUES (?, ?, ?)');
  for (const provider of ['Claude Code', 'Codex']) {
    const { sessions, root } = sessionRoots(db, provider);
    for (const id of sessions.keys()) saveRoot.run(provider, id, root(id));
  }
  db.exec(`
    CREATE INDEX claude_job ON claude(job, time, seq);
    CREATE INDEX codex_job ON codex(job);
    CREATE TEMP TABLE context AS
      SELECT claude.*, jobs.helper, jobs.model, jobs.parent,
        row_number() OVER ordered AS position,
        first_value(read + write + input) OVER ordered AS startup,
        nth_value(read, ${longChatCalls}) OVER (ordered ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS threshold,
        jobs.kind
      FROM claude JOIN jobs ON claude.job = jobs.id AND jobs.provider = 'Claude Code'
      WINDOW ordered AS (PARTITION BY claude.job ORDER BY time IS NULL, time, seq);
    CREATE TEMP TABLE ledger AS
      SELECT rowid AS call, job, parent, time, raw,
        CASE WHEN position > 1 THEN min(read, startup) ELSE 0 END AS candidate
      FROM context;
    CREATE TEMP VIEW usage AS
      SELECT 'Claude Code' AS provider, job, time, raw FROM claude
      UNION ALL SELECT 'Codex', job, time, raw FROM codex;
    CREATE TEMP TABLE job_sizes AS
      SELECT usage.provider, coalesce(root.kind, 'unknown') AS kind,
        coalesce(roots.root, usage.job) AS job, sum(usage.raw) AS raw
      FROM usage LEFT JOIN roots ON roots.provider=usage.provider AND roots.id=usage.job
      LEFT JOIN jobs AS root ON root.id=roots.root AND root.provider=usage.provider
      GROUP BY 1, 2, 3;
  `);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const totals = (table, extra) => get(`SELECT count(*) AS calls, coalesce(sum(raw),0) AS raw,
    coalesce(sum(read),0) AS read, coalesce(sum(input),0) AS input, coalesce(sum(output),0) AS output ${extra}
    FROM ${table}`);
  const claudeTotals = totals('claude', ', coalesce(sum(write),0) AS write, coalesce(sum(hour),0) AS hour, coalesce(sum(assumed),0) AS assumed');
  claudeTotals.weighted = claudeTotals.read * 0.1 + (claudeTotals.write - claudeTotals.hour) * 1.25
    + claudeTotals.hour * 2 + claudeTotals.input + claudeTotals.output;
  const grouped = get(`SELECT count(*) AS calls, coalesce(sum(raw),0) AS raw FROM
    (SELECT max(read + write + input + output) AS raw FROM claude_audit GROUP BY id)`);
  claudeTotals.checked = claudeTotals.raw === independent.raw && claudeTotals.calls === independent.calls
    && grouped.raw === claudeTotals.raw && grouped.calls === claudeTotals.calls;
  const codexTotals = totals('codex', ', 0 AS write');
  const providers = [
    { name: 'Claude Code', totals: claudeTotals, stats: claude.stats },
    { name: 'Codex', totals: codexTotals, stats: codex.stats }
  ];
  for (const provider of providers) {
    provider.coverage = get(`SELECT min(date) AS start, max(date) AS end, count(*) AS days,
      coalesce(sum(recent),0) AS recent FROM days WHERE provider = ?`, provider.name);
    provider.categories = all(`WITH ranked AS (
      SELECT kind, raw, row_number() OVER (PARTITION BY kind ORDER BY raw) AS position,
        count(*) OVER (PARTITION BY kind) AS jobs FROM job_sizes WHERE provider=?
    ) SELECT kind, count(*) AS jobs, sum(raw) AS raw,
      avg(CASE WHEN position IN ((jobs+1)/2, (jobs+2)/2) THEN raw END) AS median
      FROM ranked GROUP BY kind ORDER BY raw DESC, kind`, provider.name);
    provider.topJobs = all('SELECT kind, raw FROM job_sizes WHERE provider=? ORDER BY raw DESC, kind LIMIT 5', provider.name);
  }

  const context = [false, true].map((helper) => {
    const where = `WHERE position=1 AND helper IS ${helper ? 'NOT ' : ''}NULL`;
    const range = get(`SELECT count(*) AS jobs, min(startup) AS min, max(startup) AS max FROM context ${where}`);
    const median = get(`SELECT avg(startup) AS value FROM (SELECT startup FROM context ${where}
      ORDER BY startup LIMIT ? OFFSET ?)`, range.jobs % 2 ? 1 : 2, Math.max(0, Math.floor((range.jobs - 1) / 2)));
    return {
      ...range, median: median.value,
      ...get(`SELECT coalesce(sum(startup),0) AS footprint, coalesce(sum(l.candidate),0) AS candidate
        FROM context c JOIN ledger l ON l.call=c.rowid WHERE helper IS ${helper ? 'NOT ' : ''}NULL`)
    };
  });
  const helpers = all(`SELECT helper, model, count(DISTINCT job) AS jobs, sum(raw) AS raw
    FROM context WHERE helper IS NOT NULL GROUP BY helper, model ORDER BY raw DESC`);
  const priorities = get(`SELECT coalesce(sum(CASE WHEN context.helper IS NOT NULL OR
    coalesce(parent.kind, jobs.kind) = 'build' THEN context.raw ELSE 0 END),0) AS helperBuild
    FROM context JOIN jobs ON jobs.id=context.job AND jobs.provider='Claude Code'
    LEFT JOIN jobs AS parent ON parent.id=context.parent AND parent.provider='Claude Code'`);

  db.exec(`WITH slash AS (SELECT skill, count(*) AS calls, sum(recent) AS recent, sum(undated) AS undated FROM slash_events GROUP BY skill)
    UPDATE names SET calls=names.calls+slash.calls, recent=names.recent+slash.recent, undated=names.undated+slash.undated
    FROM slash WHERE kind='skill' AND id=slash.skill`);
  const quotas = [300, 10080].map((duration) => ({
    duration,
    ...get(`SELECT count(*) AS windows, coalesce(sum(used >= 100),0) AS saturated,
      max(used) AS peak, count(DISTINCT scope) AS meters
      FROM limits WHERE duration=? AND last>=? AND first<=?`, duration, since, now)
  }));
  const plans = all('SELECT DISTINCT plan FROM limits WHERE last>=? AND first<=? ORDER BY plan', since, now).map(({ plan }) => plan);
  const samples = all(`SELECT c.job, c.startup, c.model, c.helper, s.evidence
    FROM startup_samples s JOIN context c ON c.job=s.job AND c.id=s.call
    WHERE c.position=1 AND c.time <= ?`, now)
    .map(({ evidence, ...row }) => ({ ...row, ...JSON.parse(evidence) }));
  const thirtyDays = Boolean(get(`SELECT 1 FROM claude WHERE time<=?
    AND EXISTS (SELECT 1 FROM claude WHERE time BETWEEN ? AND ?)`,
  now - 30 * day, now - 7 * day, now));
  const startup = sizeStartup(samples, all('SELECT kind, id, recent, undated FROM names')
    .map((item) => ({ ...item, callsKnown: thirtyDays })));
  const inventory = ['connector', 'skill'].map((kind) => ({
    kind,
    entries: all('SELECT id, label, calls, recent FROM names WHERE kind=? ORDER BY calls DESC, recent DESC, label, id LIMIT 200', kind)
      .map(({ id, ...entry }) => ({ ...entry, listedTools: startup.listedTools.get(id) })),
    ...get('SELECT count(*) AS count, coalesce(sum(recent=0),0) AS unused FROM names WHERE kind=?', kind)
  }));
  const weekly = new Map();
  const driverTotals = drivers.map((driver) => ({ ...driver, pool: 0, credited: 0, weighted: 0 }));
  if (!thirtyDays) {
    for (const driver of driverTotals.slice(0, 2)) driver.missing = 'There is insufficient local history to check 30 days of calls.';
  }
  for (const row of db.prepare(`SELECT c.*,
    EXISTS (SELECT 1 FROM compact_boundaries b WHERE b.job=c.job AND b.seq<c.seq) AS compacted,
    l.candidate FROM context c JOIN ledger l ON l.call=c.rowid WHERE c.time BETWEEN ? AND ?`).iterate(since, now)) {
    const start = weekOf(row.time);
    const item = weekly.get(start) ?? { start: date(start), raw: 0, weighted: 0, pool: 0, credited: 0, weightedCredit: 0,
      jobs: new Set(), drivers: drivers.map(() => ({ pool: 0, credited: 0, weighted: 0 })) };
    const eligibleHelper = !!row.helper && (['worker', 'debugger'].includes(row.helper) || ['build', 'debug'].includes(row.kind));
    const result = creditCall(row.compacted ? { ...row, startup: 0, threshold: null } : row,
      startup.byJob.get(row.job), eligibleHelper && !row.compacted);
    item.jobs.add(row.parent ?? row.job);
    item.raw += row.raw;
    item.weighted += result.weighted;
    item.pool += row.candidate;
    for (const [index, credit] of result.credits.entries()) {
      for (const metric of ['pool', 'credited', 'weighted']) {
        driverTotals[index][metric] += credit[metric];
        item.drivers[index][metric] += credit[metric];
      }
      item.credited += credit.credited;
      item.weightedCredit += credit.weighted;
    }
    weekly.set(start, item);
  }
  return { providers, context, helpers, priorities, inventory, quotas, plans, since: date(since), now: date(now),
    driverTotals, startup: startup.summary,
    weekly: [...weekly.values()].map((week) => ({ ...week, jobs: week.jobs.size })).sort((a, b) => a.start.localeCompare(b.start)), independent: grouped };
}

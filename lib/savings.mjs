import { lstat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';

const bytes = (text) => Buffer.byteLength(text);
const toolName = /^mcp__(.+?)__/;
const groups = ['tools', 'servers', 'skills', 'agents', 'claude', 'memory'];
export const longChatCalls = 20;
export const handoverTokens = 2000;
export const drivers = [
  { label: 'Unused connectors', rate: 1, rule: '100% with zero recorded calls in 30 days', confidence: 'Low', missing: 'No eligible connector startup entries were identified.' },
  { label: 'Unused skills', rate: 1, rule: '100% with zero recorded calls in 30 days', confidence: 'Low', missing: 'No eligible skill startup entries were identified.' },
  { label: 'Other controllable startup', rate: 0.25, rule: '25% of remaining tool, server, skill and agent entries', confidence: 'Low', missing: 'No remaining startup entries could be sized.' },
  { label: 'Instruction files', rate: 0.1, rule: '10% of observed instruction bytes still on disk', confidence: 'Low', missing: 'No matching startup instructions and disk sizes were found.' },
  { label: 'Build and fix helpers', rate: 0.15, rule: '15% of remaining helper startup for building or debugging', confidence: 'Medium', missing: 'No build or fix helper startup was available.' },
  { label: 'Long chats', rate: 0.15, rule: '15% of cache growth after 20 calls, allowing 2,000 tokens for handover', confidence: 'Low', missing: 'No cache growth past the threshold and handover allowance.' }
];

export function startupEvidence() {
  return { tools: new Map(), servers: new Map(), skills: new Map(), agents: 0, files: new Map(), other: 0 };
}

function add(map, key, size) {
  map.set(key, (map.get(key) ?? 0) + size);
}

export function observeStartup(sample, message, request) {
  const blocks = typeof message?.content === 'string' ? [{ text: message.content }] : message?.content;
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    if (typeof block?.text !== 'string') continue;
    const text = block.text;
    // Ordinary user messages can supply tagged startup reminders when request blobs are absent.
    const sections = request && message.role === 'system' ? [text]
      : [...text.matchAll(/<system-reminder>([\s\S]*?)<\/system-reminder>/g)].map((match) => match[1]);
    sample.other += bytes(text) - sections.reduce((sum, section) => sum + bytes(section), 0);
    for (const section of sections) {
      let remaining = bytes(section);
      for (const [line, name] of section.matchAll(/^(mcp__[^\s]+?__[^\s]+)[ \t]*$/gm)) {
        const length = bytes(line.trim());
        sample.tools.set(name, Math.max(sample.tools.get(name) ?? 0, length));
        remaining -= length;
      }
      for (const match of section.matchAll(/(?:^|\n)(?:#+ )?(?:The following skills are available[^\n]*|<available_skills>)[ \t]*\n(?:[ \t]*\n)?((?:- [^\n]+(?:\n|$))+)/gi)) {
        for (const [, name, description] of match[1].matchAll(/^- ([^:\n]+): ([^\n]+)$/gm)) {
          const length = bytes(name) + bytes(description) + 4;
          add(sample.skills, name, length);
          remaining -= length;
        }
      }
      for (const [, server, body] of section.matchAll(/<mcp-server-instructions\s+(?:name|server)="([^"]+)">([\s\S]*?)<\/mcp-server-instructions>/gi)) {
        add(sample.servers, server, bytes(body));
        remaining -= bytes(body);
      }
      for (const match of section.matchAll(/<available_agents>([\s\S]*?)<\/available_agents>|(?:^|\n)(?:Available agent types|The following agents are available)[^\n]*\n(?:[ \t]*\n)?((?:- [^\n]+(?:\n|$))+)/gi)) {
        const length = bytes(match[1] ?? match[2]);
        sample.agents += length;
        remaining -= length;
      }
      const instructionHeaders = [...section.matchAll(/^Contents of (.+?\/(?:CLAUDE|MEMORY)\.md)(?: \([^\n]*\))?:?[ \t]*$/gm)];
      for (let index = 0; index < instructionHeaders.length; index++) {
        const header = instructionHeaders[index];
        const from = header.index + header[0].length;
        const to = instructionHeaders[index + 1]?.index ?? section.length;
        const length = bytes(section.slice(from, to).split('</system-reminder>', 1)[0].trim());
        sample.files.set(header[1], length);
      }
      sample.other += Math.max(0, remaining);
    }
  }
  if (!request) return;
  const tools = message?.tools ?? request.tools;
  if (!Array.isArray(tools)) return;
  for (const tool of tools) {
    const name = typeof tool === 'string' ? tool : tool?.name ?? tool?.function?.name;
    if (typeof name === 'string' && toolName.test(name)) {
      const length = bytes(JSON.stringify(tool));
      sample.tools.set(name, Math.max(sample.tools.get(name) ?? 0, length));
    }
  }
}

export async function instructionBytes(localHome, project, cwd, evidence, statCache) {
  const allowed = [join(localHome, 'CLAUDE.md'), join(project, 'memory', 'MEMORY.md')];
  for (let folder = cwd; typeof folder === 'string' && isAbsolute(folder) && folder !== dirname(folder); folder = dirname(folder)) {
    allowed.push(join(folder, 'CLAUDE.md'), join(folder, '.claude', 'CLAUDE.md'));
  }
  const sizes = { claude: 0, memory: 0 };
  for (const file of new Set(allowed)) {
    if (!evidence.has(file)) continue;
    if (!statCache.has(file)) {
      const stat = await lstat(file).catch(() => undefined);
      statCache.set(file, stat?.isFile() ? stat.size : 0);
    }
    sizes[basename(file) === 'MEMORY.md' ? 'memory' : 'claude'] += Math.min(statCache.get(file), evidence.get(file));
  }
  return sizes;
}

// Match first calls with similar remaining request size and identical other visible
// component sizes. Lower-quartile positive slopes temper variation from hidden input.
function calibration(samples, field, other) {
  const buckets = new Map();
  for (const sample of samples) {
    if (!sample.request || !sample[field]) continue;
    const key = JSON.stringify([sample.model, sample.helper, Math.floor(sample.other / 256),
      sample[other], sample.skills, sample.agents]);
    const low = buckets.get(key);
    if (!low || sample[field] < low[field]) buckets.set(key, sample);
  }
  const slopes = [];
  for (const sample of samples) {
    if (!sample.request) continue;
    const low = buckets.get(JSON.stringify([sample.model, sample.helper, Math.floor(sample.other / 256),
      sample[other], sample.skills, sample.agents]));
    if (!low || sample[field] === low[field]) continue;
    const delta = sample.startup - low.startup;
    const added = sample[field] - low[field];
    if (added && delta / added > 0) slopes.push(delta / added);
  }
  slopes.sort((a, b) => a - b);
  return slopes.length >= 5 ? slopes[Math.floor(slopes.length / 4)] : null;
}

const total = (map) => [...map.values()].reduce((sum, size) => sum + size, 0);

export function sizeStartup(samples, inventory) {
  const toolRate = calibration(samples, 'toolCount', 'serverCount');
  const serverRate = calibration(samples, 'serverCount', 'toolCount');
  const byJob = new Map();
  const listedTools = new Map();
  const measured = Object.fromEntries(groups.map((group) => [group, 0]));
  const unused = [new Set(), new Set()];
  for (const [index, kind] of ['connector', 'skill'].entries()) {
    for (const item of inventory.filter((item) => item.kind === kind && item.callsKnown && !item.recent && !item.undated)) {
      unused[index].add(item.id);
    }
  }
  for (const sample of samples) {
    let unusedConnectors = 0;
    let unusedSkills = 0;
    const parts = { tools: 0, servers: 0, skills: 0, agents: sample.agents / 4,
      claude: sample.claude / 4, memory: sample.memory / 4 };
    for (const [group, rate] of [['tools', toolRate], ['servers', serverRate], ['skills', null]]) {
      for (const [id, length, count] of sample.parts[group]) {
        const tokens = Math.min(length / 4, rate == null ? Infinity : rate * count);
        parts[group] += tokens;
        if (group === 'tools') listedTools.set(id, Math.max(listedTools.get(id) ?? 0, count));
        if (group === 'skills' && unused[1].has(id)) unusedSkills += tokens;
        if (group !== 'skills' && unused[0].has(id)) unusedConnectors += tokens;
      }
    }
    const controllable = parts.tools + parts.servers + parts.skills + parts.agents;
    const instructions = parts.claude + parts.memory;
    const scale = Math.min(1, sample.startup / (controllable + instructions || 1));
    for (const group of groups) measured[group] += parts[group] * scale;
    byJob.set(sample.job, [unusedConnectors, unusedSkills,
      controllable - unusedConnectors - unusedSkills, instructions].map((tokens) => tokens * scale));
  }
  return { byJob, listedTools, summary: { measured, toolRate, serverRate, profiledStarts: samples.length } };
}

export function encodeStartup(sample, identify) {
  const toolBytes = new Map();
  const toolCounts = new Map();
  for (const [name, length] of sample.tools) {
    const [, server] = toolName.exec(name);
    add(toolBytes, server, length);
    add(toolCounts, server, 1);
  }
  const parts = {
    tools: [...toolBytes].map(([server, length]) => [identify('connector', server), length, toolCounts.get(server)]),
    servers: [...sample.servers].map(([server, length]) => [identify('connector', server), length, 1]),
    skills: [...sample.skills].map(([skill, length]) => [identify('skill', skill), length, 1])
  };
  return { parts, toolCount: sample.tools.size, serverCount: sample.servers.size, other: sample.other,
    skills: total(sample.skills), agents: sample.agents };
}

export function creditCall(row, parts, eligibleHelper) {
  const weights = row.position === 1
    ? [row.read, row.write - row.hour, row.hour, row.input]
    : [Math.min(row.read, row.startup), 0, 0, 0];
  const fixed = weights.reduce((sum, value) => sum + value, 0);
  const weightedFixed = weights[0] * 0.1 + weights[1] * 1.25 + weights[2] * 2 + weights[3];
  const fixedWeight = fixed ? weightedFixed / fixed : 0;
  let remaining = fixed;
  const credits = drivers.map(({ rate }, index) => {
    let pool;
    if (index < 4) {
      pool = Math.min(remaining, Math.max(0, (parts?.[index] ?? 0) * fixed / (row.startup || 1)));
    } else if (index === 4) {
      pool = eligibleHelper ? remaining : 0;
    } else {
      const baseline = Math.max(row.startup, row.threshold ?? row.read);
      pool = row.position > longChatCalls ? Math.max(0, row.read - baseline - handoverTokens) : 0;
    }
    // Reserve at least one token of each call for work so the weekly ratio is finite.
    const credited = Math.max(0, Math.min(pool * rate, row.raw - 1 - (fixed - remaining)));
    if (index < 5) remaining -= credited;
    return { pool, credited, weighted: credited * (index < 5 ? fixedWeight : 0.1) };
  });
  return { weighted: row.read * 0.1 + (row.write - row.hour) * 1.25 + row.hour * 2 + row.input + row.output,
    credits };
}

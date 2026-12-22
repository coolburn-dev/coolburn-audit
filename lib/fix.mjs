import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { atomicWrite } from './measure.mjs';

const encode = (object) => JSON.stringify(object, null, 2) + '\n';
const digest = (file) => file && createHash('sha256').update(file.bytes).digest('hex');
const shellQuote = (path) => "'" + path.replaceAll("'", "'\\''") + "'";

async function safeFile(path) {
  try {
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await fd.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4_000_000) throw new Error('Expected a regular settings or kit file.');
      return { bytes: await fd.readFile(), mode: stat.mode & 0o777 };
    } finally {
      await fd.close();
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function object(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Expected a JSON object in Claude settings.');
  return value;
}

const hooks = [
  { id: 'helper-launch-log', event: 'PreToolUse', matcher: 'Agent' },
  { id: 'context-size', event: 'UserPromptSubmit' },
];

function hookPresent(groups, hook) {
  return Array.isArray(groups) && groups.some((group) => group?.matcher === hook.matcher && Array.isArray(group.hooks)
    && group.hooks.some((item) => typeof item?.command === 'string' && item.command.includes(hook.id + '.py')));
}

async function proposal(id, settings, kit) {
  const hook = hooks.find((item) => item.id === id);
  if (!hook) return;
  const file = join(kit, 'hooks', id + '.py');
  if (!await safeFile(file)) throw new Error('The kit is missing a required hook.');
  const settingsHooks = object(settings.hooks ??= {});
  const groups = settingsHooks[hook.event] ??= [];
  if (!Array.isArray(groups)) throw new Error('Expected a hook group list in Claude settings.');
  if (hookPresent(groups, hook)) return;
  const command = `f=${shellQuote(file)}; [ -f "$f" ] || exit 0; python3 "$f"`;
  const group = { hooks: [{ type: 'command', command }] };
  if (hook.matcher) group.matcher = hook.matcher;
  groups.push(group);
  return ['+ hooks.' + hook.event + ': ' + JSON.stringify(group)];
}

const stateFile = (folder) => join(folder, 'applied.json');
const readState = async (folder) => JSON.parse((await safeFile(stateFile(folder)))?.bytes ?? '[]');
const saveState = (folder, state) => atomicWrite(stateFile(folder), encode(state));

async function locked(folder, action) {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const dir = await lstat(folder);
  if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error('Coolburn state must be a regular directory.');
  const path = join(folder, 'fix.lock');
  const lock = await open(path, 'wx', 0o600).catch((error) => {
    if (error.code === 'EEXIST') throw new Error('Another Coolburn fix is active. If it was interrupted, remove fix.lock after confirming it has stopped.');
    throw error;
  });
  try {
    return await action();
  } finally {
    await lock.close();
    await rm(path, { force: true });
  }
}

export async function fix({ findings, folder, kit, confirm }) {
  if (!findings.some(({ hooks }) => hooks.length)) return;
  const interactive = confirm || process.stdin.isTTY;
  kit = await realpath(kit).catch(() => { throw new Error('Unzip the kit and pass its folder with --kit.'); });
  if (!await safeFile(join(kit, 'START.md'))) throw new Error('Expected the Coolburn kit folder containing START.md.');
  let input;
  const ask = confirm ?? (async (message) => {
    if (!process.stdin.isTTY) return false;
    input ??= createInterface({ input: process.stdin, output: process.stdout });
    return (await input.question(message + ' Type yes to apply: ')).trim().toLowerCase() === 'yes';
  });
  try {
    const review = async () => {
      const state = interactive ? await readState(folder) : [];
      for (const { account, hooks } of findings) {
        const path = join(account.root, 'settings.json');
        for (const id of hooks) {
          const before = await safeFile(path);
          const settings = object(JSON.parse(before?.bytes ?? '{}'));
          const diff = await proposal(id, settings, kit);
          if (!diff) {
            console.log(id + ': already configured');
            continue;
          }
          console.log(['--- ' + account.label + ' settings', '+++ proposed settings', ...diff].join('\n'));
          if (!await ask('Apply ' + id + '?')) continue;
          if (digest(await safeFile(path)) !== digest(before)) throw new Error('Settings changed since the preview. Run coolburn fix again.');
          const change = id + '-' + randomUUID();
          const backup = before ? change + '.bak' : null;
          if (backup) await atomicWrite(join(folder, backup), before.bytes);
          const after = Buffer.from(encode(settings));
          state.push({ id: change, path, backup, mode: before?.mode ?? 0o600, before: digest(before), after: digest({ bytes: after }) });
          await saveState(folder, state);
          await atomicWrite(path, after, before?.mode ?? 0o600);
          console.log('Applied ' + change);
        }
      }
    };
    if (interactive) await locked(folder, review);
    else await review();
  } finally {
    input?.close();
  }
}

export async function undo(folder, id) {
  await locked(folder, async () => {
    const state = await readState(folder);
    const targets = state.slice().reverse().filter((entry) => id === 'all' || entry.id === id);
    if (!targets.length) {
      console.log('No recorded fix matches.');
      return;
    }
    for (const entry of targets) {
      const { path, backup, before, after, mode } = entry;
      const current = digest(await safeFile(path));
      if (current !== after && current !== before) {
        console.log('Skipped ' + entry.id + ': settings have changed. Undo newer fixes for this account first, or merge the backup manually.');
        process.exitCode = 1;
        continue;
      }
      if (current !== before) {
        if (backup) {
          const original = await safeFile(join(folder, backup));
          if (digest(original) !== before) throw new Error('The original settings backup is missing or changed.');
          await atomicWrite(path, original.bytes, mode);
        } else {
          await rm(path);
        }
      }
      state.splice(state.indexOf(entry), 1);
      await saveState(folder, state);
      // Keep the private backup available for manual recovery.
      console.log('Undid ' + entry.id);
    }
  });
}

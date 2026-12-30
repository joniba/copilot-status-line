import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  copilotHome, defaults, HOST_SECTION, installDir, readBoundedJson, recordsDir,
  sessionIdIsValid, validateConfig, validateRecord,
} from './protocol.mjs';

const MAX_PROVIDERS = 32;
const MAX_DIRECTORY_ENTRIES = 128;
const deadlineMs = 2000;
const count = value => Number.isSafeInteger(value) && value >= 0;
const providerName = /^provider-([a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?)\.json$/;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function contextLabel(context) {
  const tokens = context?.current_context_tokens;
  const limit = context?.displayed_context_limit ?? context?.context_window_size;
  if (!count(tokens) || !count(limit) || limit === 0) return '';
  const percent = Math.round(tokens / limit * 100);
  const amount = tokens < 1000 ? tokens : `${Math.round(tokens / 1000)}K`;
  const warning = percent >= 70 ? ' - compaction imminent' : percent >= 60 ? ' - nearing compaction' : '';
  return `tokens: ${amount} (${percent}%${warning})`;
}

async function loadProviders(home, sessionId, publish, report) {
  if (!sessionIdIsValid(sessionId)) return;
  const dir = recordsDir(home, sessionId);
  try {
    if (!(await lstat(dir)).isDirectory()) throw new Error('Expected a contribution directory.');
    const found = [];
    let visited = 0;
    for await (const entry of await opendir(dir)) {
      if (++visited > MAX_DIRECTORY_ENTRIES) { report('directory-limit'); break; }
      const match = entry.isFile() && providerName.exec(entry.name);
      if (match) found.push([entry.name, match[1]]);
    }
    found.sort((a, b) => compare(a[1], b[1]));
    await Promise.all(found.slice(0, MAX_PROVIDERS).map(async ([name, provider]) => {
      try {
        publish(validateRecord(await readBoundedJson(join(dir, name)), sessionId, provider));
      } catch (error) {
        if (error.code !== 'ENOENT') report('invalid-provider-record');
      }
    }));
    if (found.length > MAX_PROVIDERS) report('provider-limit');
  } catch (error) {
    if (error.code !== 'ENOENT') report('provider-directory-error');
  }
}

async function loadConfiguration(home) {
  try {
    return validateConfig(await readBoundedJson(join(installDir(home), 'config.json')));
  } catch (error) {
    if (error.code === 'ENOENT') return defaults;
    throw error;
  }
}

function format(host, records, config, now) {
  const sections = new Map(config.sections.map(section => [section, []]));
  if (host) sections.get(HOST_SECTION).push(host);
  for (const record of records.sort((a, b) => compare(a.provider, b.provider))) {
    if (record.text === null || (record.expiresAt !== null && record.expiresAt <= now)) continue;
    const preference = Object.hasOwn(config.providers, record.provider) ? config.providers[record.provider] : null;
    if (preference?.enabled === false) continue;
    const section = preference?.section ?? record.section;
    if (!sections.has(section)) sections.set(section, []);
    sections.get(section).push(record.text);
  }
  const unknown = [...sections.keys()].filter(section => !config.sections.includes(section)).sort(compare);
  return [...config.sections, ...unknown].flatMap(section => sections.get(section)).join(' | ');
}

export async function render(status, {
  home, readProviders = loadProviders, readConfig = loadConfiguration, timeout = deadlineMs,
  now = () => Date.now(), report = () => {},
} = {}) {
  const selectedHome = copilotHome(home);
  const host = contextLabel(status?.context_window);
  const records = [];
  let config = defaults;
  let timedOut = false;
  let timer;
  const limit = new Promise(resolve => {
    timer = setTimeout(() => { timedOut = true; resolve(); }, timeout);
  });
  const diagnostic = code => { if (!timedOut) report(code); };
  try {
    await Promise.race([
      limit,
      Promise.all([
        Promise.resolve().then(() => readConfig(selectedHome)).then(value => { config = value; }, () => diagnostic('invalid-config')),
        Promise.resolve().then(() => readProviders(selectedHome, status?.session_id, record => records.push(record), diagnostic))
          .catch(() => diagnostic('provider-read-error')),
      ]),
    ]);
  } finally { clearTimeout(timer); }
  if (timedOut) report('read-deadline');
  return { line: format(host, records, config, now()), timedOut };
}

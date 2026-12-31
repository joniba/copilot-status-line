import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  canonicalHome, copilotHome, HOST_SECTION, readBoundedJson, readConfig as readConfiguration, recordsDir,
  requireCanonical, sessionIdIsValid, validateRecord,
} from './protocol.mjs';
import { contributionText, paint } from './presentation.mjs';

const MAX_PROVIDERS = 32;
const MAX_DIRECTORY_ENTRIES = 128;
export const deadlineMs = 2000;
const count = value => Number.isSafeInteger(value) && value >= 0;
const providerName = /^(provider|owned)-([a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?)\.json$/;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function contextUsage(context) {
  const tokens = context?.current_context_tokens;
  const limit = context?.displayed_context_limit;
  return count(tokens) && count(limit) && limit > 0 ? { tokens, limit } : null;
}

function contextLabel(usage) {
  if (!usage) return '';
  const { tokens, limit } = usage;
  const percent = Math.round(tokens / limit * 100);
  const amount = tokens < 1000 ? tokens : `${Math.round(tokens / 1000)}K`;
  const warning = percent >= 70 ? ' \u2014 compaction imminent' : percent >= 60 ? ' \u2014 nearing compaction' : '';
  const style = percent >= 70 ? 'warning' : percent >= 60 ? 'attention' : 'neutral';
  return `tokens: ${amount} (${paint(`${percent}%${warning}`, style)})`;
}

async function loadProviders(home, sessionId, publish, report) {
  if (!sessionIdIsValid(sessionId)) return;
  const dir = recordsDir(home, sessionId);
  try {
    await requireCanonical(dir);
    if (!(await lstat(dir)).isDirectory()) throw new Error('Expected a contribution directory.');
    const found = new Map();
    let visited = 0;
    for await (const entry of await opendir(dir)) {
      if (++visited > MAX_DIRECTORY_ENTRIES) { report('directory-limit'); break; }
      const match = entry.isFile() && providerName.exec(entry.name);
      if (match) {
        const [, kind, provider] = match;
        if (found.has(provider)) {
          found.set(provider, null);
          report('conflicting-provider-records');
        } else found.set(provider, { name: entry.name, owned: kind === 'owned' });
      }
    }
    const providers = [...found].filter(([, entry]) => entry !== null).sort((a, b) => compare(a[0], b[0]));
    await Promise.all(providers.slice(0, MAX_PROVIDERS).map(async ([provider, { name, owned }]) => {
      try {
        const record = validateRecord(await readBoundedJson(join(dir, name)), sessionId, provider);
        if (Boolean(record.ownership) !== owned) throw new Error('Record mode does not match its slot.');
        publish(record);
      } catch (error) {
        if (error.code !== 'ENOENT') report('invalid-provider-record');
      }
    }));
    if (providers.length > MAX_PROVIDERS) report('provider-limit');
  } catch (error) {
    if (error.code !== 'ENOENT') report('provider-directory-error');
  }
}

function format(host, records, config, facts) {
  const sections = new Map(config.sections.map(section => [section, []]));
  if (host) sections.get(HOST_SECTION).push(host);
  for (const record of records.sort((a, b) => compare(a.provider, b.provider))) {
    if (record.expiresAt !== null && record.expiresAt <= facts.now) continue;
    const preference = Object.hasOwn(config.providers, record.provider) ? config.providers[record.provider] : null;
    if (preference?.enabled === false) continue;
    const label = contributionText(record, facts);
    if (!label) continue;
    const section = preference?.section ?? record.section;
    if (!sections.has(section)) sections.set(section, []);
    sections.get(section).push(label);
  }
  const unknown = [...sections.keys()].filter(section => !config.sections.includes(section)).sort(compare);
  return [...config.sections, ...unknown].flatMap(section => sections.get(section)).join(' | ');
}

export async function render(status, {
  home, readProviders = loadProviders, readConfig = readConfiguration, timeout = deadlineMs,
  now = () => Date.now(), report = () => {},
} = {}) {
  const selectedHome = copilotHome(home);
  const usage = contextUsage(status?.context_window);
  const host = contextLabel(usage);
  if (timeout <= 0) {
    report('read-deadline');
    return { line: host, timedOut: true };
  }
  const records = [];
  let config;
  let timedOut = false;
  let timer;
  const limit = new Promise(resolve => {
    timer = setTimeout(() => { timedOut = true; resolve(); }, timeout);
  });
  const diagnostic = code => { if (!timedOut) report(code); };
  try {
    const resolved = canonicalHome(selectedHome);
    await Promise.race([
      limit,
      Promise.all([
        resolved.then(readConfig).then(value => { config = value; }, () => diagnostic('invalid-config')),
        resolved.then(location => readProviders(location, status?.session_id, record => records.push(record), diagnostic))
          .catch(() => diagnostic('provider-read-error')),
      ]),
    ]);
  } finally { clearTimeout(timer); }
  if (timedOut) report('read-deadline');
  return { line: config ? format(host, records, config, { tokens: usage?.tokens, now: now() }) : host, timedOut };
}

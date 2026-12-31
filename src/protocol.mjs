import { lstat, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { displayTextIsValid, validPresentation } from './presentation.mjs';

export const MAX_RECORD_BYTES = 16_384;
export const HOST_SECTION = 'context';
export const defaults = Object.freeze({
  sections: Object.freeze(['identity', HOST_SECTION, 'activity', 'details']),
  providers: Object.freeze({}),
});
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const sessionIdIsValid = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
export const idIsValid = value => typeof value === 'string' && /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(value);

export function copilotHome(path = process.env.COPILOT_HOME || join(homedir(), '.copilot')) {
  if (!isAbsolute(path) || resolve(path) === parse(path).root) throw new Error('Choose an absolute, non-root Copilot home.');
  return resolve(path);
}

export const installDir = home => join(home, 'statusline', 'copilot-status-line');
export const recordsDir = (home, sessionId) => join(installDir(home), 'data', 'v1', `session-${sessionId}`);
export const fileName = (provider, owned = false) => `${owned ? 'owned' : 'provider'}-${provider}.json`;
export const pathMatches = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

export async function canonicalHome(home) {
  try { return copilotHome(await realpath(home)); }
  catch (error) {
    if (error.code === 'ENOENT') return home;
    throw error;
  }
}

export async function requireCanonical(path) {
  if (!pathMatches(path, await realpath(path))) throw new Error('Expected a canonical path, not a link.');
}

function validOwnership({ ownership, text, expiresAt, presentation }) {
  return object(ownership) && Number.isSafeInteger(ownership.issued) && ownership.issued >= 1
    && Number.isSafeInteger(ownership.visible) && ownership.visible >= 0 && ownership.visible <= ownership.issued
    && (ownership.visible !== 0 || (text === null && expiresAt === null && presentation === undefined));
}

export function validateRecord(record, sessionId, provider) {
  if (!object(record) || record.version !== 1 || record.sessionId !== sessionId || !sessionIdIsValid(sessionId)
    || record.provider !== provider || !idIsValid(provider) || !idIsValid(record.section) || record.section === HOST_SECTION
    || !(record.expiresAt === null || (Number.isSafeInteger(record.expiresAt) && record.expiresAt >= 0))
    || !(record.text === null || displayTextIsValid(record.text))
    || (Object.hasOwn(record, 'presentation') && (!validPresentation(record.presentation)
      || (record.text === null && !record.presentation.cases)))
    || (Object.hasOwn(record, 'ownership') && !validOwnership(record))) throw new Error('Invalid contributor record.');
  return record;
}

export function validateConfig(config) {
  if (!object(config) || !Array.isArray(config.sections) || config.sections.length > 32
    || !config.sections.every(idIsValid) || new Set(config.sections).size !== config.sections.length
    || !config.sections.includes(HOST_SECTION) || !object(config.providers)
    || Object.entries(config.providers).some(([provider, value]) => !idIsValid(provider) || !object(value)
      || (Object.hasOwn(value, 'enabled') && typeof value.enabled !== 'boolean')
      || (Object.hasOwn(value, 'section') && (!idIsValid(value.section) || value.section === HOST_SECTION)))) {
    throw new Error('Invalid renderer configuration.');
  }
  return config;
}

export async function readBoundedJson(path) {
  const info = await lstat(path);
  if (!info.isFile()) throw new Error('Expected a bounded regular file.');
  if (info.size > MAX_RECORD_BYTES) throw new RangeError('Expected a bounded regular file.');
  const file = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(MAX_RECORD_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_RECORD_BYTES) throw new RangeError('Record exceeded its size limit.');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
  } finally { await file.close(); }
}

export async function readConfig(home, { allowMissing = true } = {}) {
  const root = installDir(home);
  try {
    await requireCanonical(root);
    return validateConfig(await readBoundedJson(join(root, 'config.json')));
  } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return defaults;
    throw error;
  }
}

import { copilotHome, validateRecord } from './protocol.mjs';
import { emptyValue, reserve, transition } from './ownership.mjs';
import { createRecordStore } from './record-store.mjs';

function publisherData({ home, sessionId, provider, section = 'details' }) {
  const base = { version: 1, sessionId, provider, section };
  validateRecord({ ...base, ...emptyValue }, sessionId, provider);
  return { base, change: createRecordStore(copilotHome(home), base) };
}

function queue() {
  let pending = Promise.resolve();
  return action => {
    const operation = pending.then(action);
    pending = operation.catch(() => {});
    return operation;
  };
}

function displayValue(base, text, { expiresAt = null, presentation } = {}) {
  if (text === null && !presentation?.cases) throw new TypeError('Use an explicit empty operation to clear a section.');
  const value = structuredClone({ text, expiresAt, ...(presentation === undefined ? {} : { presentation }) });
  validateRecord({ ...base, ...value }, base.sessionId, base.provider);
  return value;
}

export function createPublisher(options) {
  const { base, change } = publisherData(options);
  const enqueue = queue();
  let last;

  function write(value) {
    const record = { ...base, ...value };
    const encoded = JSON.stringify(record);
    return enqueue(async () => {
      if (encoded === last) return;
      await change(previous => {
        if (previous?.ownership) throw new Error('This slot belongs to an owner-aware publisher.');
        return { record };
      });
      last = encoded;
    });
  }

  return {
    publish: (text, settings) => write(displayValue(base, text, settings)),
    clear: () => write(emptyValue),
  };
}

export async function createOwnedPublisher(options) {
  if (process.platform !== 'win32') throw new Error('Owner-aware publishing requires the Windows process-lifetime guard.');
  const { base, change } = publisherData(options);
  const { suppressOnFailedWrite = false } = options;
  if (typeof suppressOnFailedWrite !== 'boolean') throw new TypeError('Invalid publication policy.');
  const generation = await change(record => reserve(record, base));
  const enqueue = queue();
  let closed = false;
  let retirement;

  const commit = (action, value) => change(record => transition(record, base, generation, action, value));
  const submit = work => closed ? Promise.resolve('closed') : enqueue(() => closed ? 'closed' : work());

  async function confirmed(value) {
    try {
      return await commit('publish', value);
    } catch (error) {
      if (suppressOnFailedWrite && !error.fileCommitted && !closed) {
        try {
          await commit('suppress', value);
        } catch (suppression) {
          throw new AggregateError([error, suppression], 'Confirmed status could neither be published nor suppressed.');
        }
      }
      throw error;
    }
  }

  return Object.freeze({
    publish: (text, settings) => {
      const value = displayValue(base, text, settings);
      return submit(() => confirmed(value));
    },
    publishEmpty: () => submit(() => confirmed(emptyValue)),
    withdraw: () => submit(() => commit('withdraw')),
    retire() {
      closed = true;
      retirement ??= enqueue(() => commit('withdraw')).catch(error => {
        retirement = undefined;
        throw error;
      });
      return retirement;
    },
  });
}

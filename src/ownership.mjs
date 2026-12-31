export const emptyValue = Object.freeze({ text: null, expiresAt: null });

export function reserve(record, base) {
  if (record && !record.ownership) throw new Error('This slot belongs to a plain publisher.');
  const issued = (record?.ownership.issued ?? 0) + 1;
  if (!Number.isSafeInteger(issued)) throw new Error('Publisher generation exhausted.');
  return {
    record: { ...(record ?? { ...base, ...emptyValue }), ownership: { issued, visible: record?.ownership.visible ?? 0 } },
    outcome: issued,
  };
}

function sameValue(record, base, value) {
  return record.section === base.section && record.text === value.text && record.expiresAt === value.expiresAt
    && JSON.stringify(record.presentation) === JSON.stringify(value.presentation);
}

export function transition(record, base, generation, action, value = emptyValue) {
  const owner = record?.ownership;
  if (!owner || generation > owner.issued) throw new Error('Publisher reservation is missing.');
  if (generation < owner.visible) return { record, outcome: 'superseded' };
  if (action === 'withdraw' && generation !== owner.visible) return { record, outcome: 'not-owner' };
  if (generation === owner.visible && sameValue(record, base, value)) return { record, outcome: 'unchanged' };
  const next = action === 'suppress' && !sameValue(record, base, value) ? emptyValue : value;
  return {
    record: { ...base, ...next, ownership: { issued: owner.issued, visible: generation } },
    outcome: next.text === null && !next.presentation ? 'empty' : 'published',
  };
}

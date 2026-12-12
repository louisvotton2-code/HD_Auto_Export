import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readRuBulk500ReviewOrdinals, ruBulk500ApprovedOrdinals } from './ru-bulk500-cli.js';

const proof = 'a'.repeat(64);

test('preserves the prior contiguous review window and selects only explicit sparse members', () => {
  assert.deepEqual(readRuBulk500ReviewOrdinals('127', '5', 500), [127, 128, 129, 130, 131]);
  assert.deepEqual(readRuBulk500ReviewOrdinals('ordinals', '127,135,162,500', 500), [127, 135, 162, 500]);
  assert.deepEqual(ruBulk500ApprovedOrdinals({ first: 127, rows: [
    { ordinal: 127, status: 'ready', proof }, { ordinal: 128, status: 'unchanged' },
  ] }, 500), [127, 128]);
});

test('rejects ambiguous ordinals and retains the 32-vehicle limit', () => {
  for (const invalid of ['0,5', '05,7', '5,5', '7,5', '5, 7', '5,501', '5,', '5\n7', '']) {
    assert.throws(() => readRuBulk500ReviewOrdinals('ordinals', invalid, 500), /REVIEW_SCOPE/);
  }
  const ordinals = Array.from({ length: 32 }, (_, i) => 300 + i * 3);
  assert.deepEqual(readRuBulk500ReviewOrdinals('ordinals', ordinals.join(','), 500), ordinals);
  assert.throws(() => readRuBulk500ReviewOrdinals('ordinals', [...ordinals, 499].join(','), 500), /REVIEW_SCOPE/);
  assert.throws(() => readRuBulk500ReviewOrdinals('ordinals', '17,18', 17), /REVIEW_SCOPE/);
});

test('publication requires exact approved order and no extra proof or gap row', () => {
  const exact = { first: 127, ordinals: [127, 135, 162], rows: [
    { ordinal: 127, status: 'ready', proof },
    { ordinal: 135, status: 'unchanged' },
    { ordinal: 162, status: 'ready', proof },
  ] };
  assert.deepEqual(ruBulk500ApprovedOrdinals(exact, 500), [127, 135, 162]);
  assert.throws(() => ruBulk500ApprovedOrdinals({ ...exact, ordinals: [127, 128, 162] }, 500), /REVIEW_BINDING/);
  assert.throws(() => ruBulk500ApprovedOrdinals({ ...exact, ordinals: [127, 135, 135] }, 500), /REVIEW_BINDING/);
  assert.throws(() => ruBulk500ApprovedOrdinals({ ...exact, first: 135 }, 500), /REVIEW_BINDING/);
  assert.throws(() => ruBulk500ApprovedOrdinals({ ...exact, rows: [...exact.rows, { ordinal: 163, status: 'ready', proof }] }, 500), /REVIEW_BINDING/);
  assert.throws(() => ruBulk500ApprovedOrdinals({ ...exact, rows: [{ ...exact.rows[0]!, proof: undefined }, ...exact.rows.slice(1)] }, 500), /REVIEW_BINDING/);
  assert.throws(() => ruBulk500ApprovedOrdinals({ ...exact, rows: [
    exact.rows[0]!, { ...exact.rows[1]!, proof }, exact.rows[2]!,
  ] }, 500), /REVIEW_BINDING/);
});

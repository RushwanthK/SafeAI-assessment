'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { cleanRows, loadData } = require('../src/clean');

const row = (over = {}) => ({
  date: '2026-10-01',
  service: 'auth-api',
  region: 'ap-south-1',
  requests: 1000,
  errors: 10,
  p95_ms: 100,
  cost_usd: 5,
  ...over,
});
const types = (issues) => issues.map((i) => i.type);

test('exact duplicate rows are collapsed to one and reported', () => {
  const { rows, issues } = cleanRows([row(), row()]);
  assert.equal(rows.length, 1);
  assert.deepEqual(types(issues), ['duplicate']);
});

test('a negative cost becomes null (not sign-flipped) and is reported', () => {
  const { rows, issues } = cleanRows([row({ cost_usd: -42 })]);
  assert.equal(rows[0].cost_usd, null);
  assert.deepEqual(types(issues), ['invalid_value']);
});

test('a missing p95 stays null and is reported, other fields untouched', () => {
  const { rows, issues } = cleanRows([row({ p95_ms: null })]);
  assert.equal(rows[0].p95_ms, null);
  assert.equal(rows[0].requests, 1000);
  assert.deepEqual(types(issues), ['missing_value']);
});

test('service names are trimmed and lower-cased', () => {
  const { rows, issues } = cleanRows([row({ service: '  Auth-API ' })]);
  assert.equal(rows[0].service, 'auth-api');
  assert.deepEqual(types(issues), ['name_normalised']);
});

test('a row whose label clashes but whose traffic fits a missing service is relabelled', () => {
  // big = "gateway-like" (~600k/day), small = "payments-like" (~90k/day)
  const days = ['2026-10-01', '2026-10-02', '2026-10-03'];
  const raw = [];
  for (const date of days) {
    raw.push(row({ date, service: 'payments', requests: 90000 }));
    if (date !== '2026-10-03') raw.push(row({ date, service: 'gateway', requests: 600000 }));
  }
  raw.push(row({ date: '2026-10-03', service: 'Payments', requests: 590000 })); // the mislabelled one
  const { rows, issues } = cleanRows(raw);

  const oct3 = rows.filter((r) => r.date === '2026-10-03');
  assert.deepEqual(oct3.map((r) => r.service).sort(), ['gateway', 'payments']);
  assert.equal(oct3.find((r) => r.service === 'payments').requests, 90000, 'real payments row is kept');
  assert.equal(oct3.find((r) => r.service === 'gateway').requests, 590000, 'odd row moved to gateway');
  assert.ok(types(issues).includes('mislabelled_service'));
});

test('a clashing row that fits no missing service is dropped; the row matching normal traffic is kept', () => {
  const history = ['2026-10-02', '2026-10-03', '2026-10-04'].map((date) => row({ date, requests: 1000 }));
  const { rows, issues } = cleanRows([...history, row({ requests: 5000 }), row({ requests: 1010 })]);
  const oct1 = rows.filter((r) => r.date === '2026-10-01');
  assert.equal(oct1.length, 1);
  assert.equal(oct1[0].requests, 1010);
  assert.ok(types(issues).includes('conflict'));
});

test('errors greater than requests is rejected', () => {
  const { rows, issues } = cleanRows([row({ requests: 10, errors: 50 })]);
  assert.equal(rows[0].errors, null);
  assert.ok(types(issues).includes('invalid_value'));
});

test('rows are sorted by date, out-of-order input is reported, missing days are listed', () => {
  const { rows, issues } = cleanRows([
    row({ date: '2026-10-02' }),
    row({ date: '2026-10-02', service: 'ledger' }),
    row({ date: '2026-10-01' }),
  ]);
  assert.deepEqual(rows.map((r) => r.date), ['2026-10-01', '2026-10-02', '2026-10-02']);
  assert.ok(types(issues).includes('out_of_order'));
  const missing = issues.find((i) => i.type === 'missing_row');
  assert.equal(missing.service, 'ledger');
  assert.equal(missing.date, '2026-10-01');
});

test('rows with an invalid date are dropped', () => {
  const { rows, issues } = cleanRows([row({ date: '2026-02-30' }), row()]);
  assert.equal(rows.length, 1);
  assert.ok(types(issues).includes('invalid_row'));
});

test('input is not mutated', () => {
  const raw = [row({ service: 'Auth-API', cost_usd: -1 })];
  const copy = JSON.parse(JSON.stringify(raw));
  cleanRows(raw);
  assert.deepEqual(raw, copy);
});

test('the real file: 241 raw rows clean to a complete 30 × 8 grid with every known issue caught', () => {
  const data = loadData(path.join(__dirname, '..', 'data', 'service-usage.json'));
  assert.equal(data.rows.length, 240);
  assert.equal(data.services.length, 8);
  assert.deepEqual(data.dateRange, { from: '2026-10-01', to: '2026-10-30' });

  // One row per service per day.
  const keys = new Set(data.rows.map((r) => `${r.date}|${r.service}`));
  assert.equal(keys.size, 240);

  const find = (type, date, service) => data.issues.find((i) => i.type === type && i.date === date && i.service === service);
  assert.ok(find('duplicate', '2026-10-12', 'payments-api'));
  assert.ok(find('mislabelled_service', '2026-10-19', 'payments-api'));
  assert.ok(find('invalid_value', '2026-10-09', 'search'));
  assert.ok(find('missing_value', '2026-10-05', 'media-resize'));
  assert.ok(find('missing_value', '2026-10-15', 'auth-api'));
  assert.ok(find('out_of_order', '2026-10-25', 'ledger'));

  // The relabelled row now sits under web-gateway, and payments-api keeps its real row.
  const gw = data.rows.find((r) => r.date === '2026-10-19' && r.service === 'web-gateway');
  assert.equal(gw.requests, 588035);
  const pay = data.rows.find((r) => r.date === '2026-10-19' && r.service === 'payments-api');
  assert.equal(pay.requests, 95398);

  // No negative cost survives.
  assert.ok(data.rows.every((r) => r.cost_usd === null || r.cost_usd >= 0));
});

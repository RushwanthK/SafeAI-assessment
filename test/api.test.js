'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/server');

let server;
let base;

test.before(async () => {
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const get = async (p) => {
  const res = await fetch(base + p);
  return { status: res.status, body: await res.json() };
};

test('GET /api/meta lists eight services and the date range', async () => {
  const { status, body } = await get('/api/meta');
  assert.equal(status, 200);
  assert.equal(body.services.length, 8);
  assert.deepEqual(body.dateRange, { from: '2026-10-01', to: '2026-10-30' });
});

test('GET /api/usage filters by service (case-insensitive) and date', async () => {
  const { status, body } = await get('/api/usage?service=Search&from=2026-10-26&to=2026-10-30');
  assert.equal(status, 200);
  assert.equal(body.length, 5);
  assert.ok(body.every((r) => r.service === 'search'));
});

test('GET /api/summary returns the search alert', async () => {
  const { body } = await get('/api/summary');
  assert.equal(body.alerts[0].service, 'search');
});

test('bad filters get a clear 400', async () => {
  assert.equal((await get('/api/summary?service=nope')).status, 400);
  assert.equal((await get('/api/summary?from=yesterday')).status, 400);
  const r = await get('/api/summary?from=2026-10-20&to=2026-10-10');
  assert.equal(r.status, 400);
  assert.match(r.body.error, /from/);
});

test('GET /api/data-quality lists what was fixed', async () => {
  const { body } = await get('/api/data-quality');
  assert.ok(body.issues.length >= 5);
});

test('the page and Chart.js are served', async () => {
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  const lib = await fetch(base + '/vendor/chart.js/chart.umd.js');
  assert.equal(lib.status, 200);
});

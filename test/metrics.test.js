'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { loadData } = require('../src/clean');
const { buildSummary, aggregate, comparisonWindows, daysBetween } = require('../src/metrics');

const data = loadData(path.join(__dirname, '..', 'data', 'service-usage.json'));

test('aggregate skips missing values instead of counting them as zero', () => {
  const agg = aggregate([
    { requests: 100, errors: 1, p95_ms: 100, cost_usd: 10 },
    { requests: 100, errors: 3, p95_ms: null, cost_usd: null },
  ]);
  assert.equal(agg.errorRate, 4 / 200);
  assert.equal(agg.p95, 100, 'null p95 is ignored, not averaged in as 0');
  assert.equal(agg.cost, 10);
  assert.equal(agg.costMissingDays, 1);
  assert.equal(agg.costPer1k, (10 / 100) * 1000, 'cost per 1k only uses requests from days with known cost');
});

test('comparison windows: last 7 days vs the 7 before; short ranges compare with the same number of days before', () => {
  const w = comparisonWindows('2026-10-01', '2026-10-30');
  assert.deepEqual(w.current, { from: '2026-10-24', to: '2026-10-30' });
  assert.deepEqual(w.previous, { from: '2026-10-17', to: '2026-10-23' });
  assert.equal(w.sameWeekdays, true);

  const short = comparisonWindows('2026-10-28', '2026-10-30');
  assert.deepEqual(short.current, { from: '2026-10-28', to: '2026-10-30' });
  assert.deepEqual(short.previous, { from: '2026-10-25', to: '2026-10-27' }, 'reaches before the selected range');
  assert.equal(short.sameWeekdays, false);

  assert.equal(daysBetween('2026-10-30', '2026-11-02').length, 4, 'crosses month boundary');
});

test('regression: a short range inside the bad period still flags search', () => {
  // Bug found while testing the page: with "last 7 days" selected, search was compared
  // only with itself (bad days vs bad days) and showed OK.
  const s = buildSummary(data.rows, data.services, { from: '2026-10-24', to: '2026-10-30' });
  assert.deepEqual(s.windows.previous, { from: '2026-10-17', to: '2026-10-23' });
  assert.deepEqual(s.alerts.map((a) => a.service), ['search']);
  assert.equal(s.alerts[0].since, '2026-10-21', 'onset date uses history, not just the visible range');
  assert.equal(s.daily.search.length, 7, 'charts still show only the selected range');
});

test('no earlier data means no comparison and no alerts, rather than a false verdict', () => {
  const s = buildSummary(data.rows, data.services, { from: '2026-10-01', to: '2026-10-05' });
  assert.equal(s.windows.hasPrevious, false);
  assert.deepEqual(s.alerts, []);
  assert.equal(s.kpis.errorRate.rel, null);
});

test('search is flagged as getting worse, starting Oct 21, and nothing else is', () => {
  const s = buildSummary(data.rows, data.services, {});
  assert.deepEqual(s.alerts.map((a) => a.service), ['search']);
  const search = s.alerts[0];
  assert.equal(search.status, 'critical');
  assert.equal(search.since, '2026-10-21');
  assert.deepEqual(search.findings.map((f) => f.metric).sort(), ['errorRate', 'p95']);
  assert.equal(s.services[0].service, 'search', 'worst service is listed first');
  assert.equal(s.kpis.needsAttention, 1);
});

test('the steady-but-slow reports service is not flagged', () => {
  const s = buildSummary(data.rows, data.services, {});
  const reports = s.services.find((x) => x.service === 'reports');
  assert.ok(reports.current.p95 > 800, 'reports is slow');
  assert.equal(reports.status, 'ok', 'but not getting worse');
});

test('no false alarms before the search problem began (Oct 1–20)', () => {
  const s = buildSummary(data.rows, data.services, { from: '2026-10-01', to: '2026-10-20' });
  assert.deepEqual(s.alerts, []);
});

test('service and date filters scope every number', () => {
  const s = buildSummary(data.rows, data.services, { services: ['ledger'], from: '2026-10-10', to: '2026-10-23' });
  assert.deepEqual(s.services.map((x) => x.service), ['ledger']);
  assert.deepEqual(Object.keys(s.daily), ['ledger']);
  assert.equal(s.range.days, 14);
  assert.equal(s.daily.ledger.length, 14);
  const expected = data.rows
    .filter((r) => r.service === 'ledger' && r.date >= '2026-10-17' && r.date <= '2026-10-23')
    .reduce((n, r) => n + r.requests, 0);
  assert.equal(s.kpis.requests.now, expected);
});

test('the search day with an invalid cost is excluded from spend, and flagged as such', () => {
  const s = buildSummary(data.rows, data.services, { services: ['search'], from: '2026-10-03', to: '2026-10-16' });
  assert.equal(s.kpis.spendMissingDays, 1);
  assert.ok(s.kpis.spend.prev > 0, 'negative cost did not drag the total down');
  assert.ok(!s.alerts.some((a) => a.findings.some((f) => f.metric === 'cost')), 'no spend alert when a day is missing');
});

test('an empty selection returns an empty summary instead of crashing', () => {
  const s = buildSummary(data.rows, data.services, { from: '2027-01-01', to: '2027-01-05' });
  assert.equal(s.range, null);
  assert.deepEqual(s.services, []);
});

'use strict';

/**
 * Turns cleaned rows into the numbers the dashboard shows.
 *
 * Main idea: compare the most recent 7 days with the 7 days before.
 * Seven-day windows always hold the same weekdays, so the weekend traffic
 * dip (about half of weekday traffic) can't create a fake trend.
 */

// Thresholds for "getting worse". Kept here so they're easy to find and tune.
const RULES = {
  errorRate: { relative: 0.5, absolute: 0.002 }, // +50% AND +0.2 percentage points
  p95: { relative: 0.3, absolute: 50 }, // +30% AND +50 ms
  cost: { relative: 0.25 }, // +25% spend
  onsetFactor: { errorRate: 1.5, p95: 1.3 }, // "started on" = first day of a run above baseline × factor
};

const DAY_MS = 24 * 60 * 60 * 1000;

function addDays(date, n) {
  return new Date(Date.parse(date + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10);
}

function daysBetween(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

function median(values) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

function filterRows(rows, { services, from, to } = {}) {
  const set = services && services.length ? new Set(services) : null;
  return rows.filter(
    (r) => (!set || set.has(r.service)) && (!from || r.date >= from) && (!to || r.date <= to)
  );
}

/** Totals for any set of rows. Missing values are skipped, never treated as 0. */
function aggregate(rows) {
  let requests = 0;
  let errors = 0;
  let errReq = 0; // requests on rows where errors is known
  let cost = 0;
  let costReq = 0; // requests on rows where cost is known
  let costMissing = 0;
  let p95Weighted = 0;
  let p95Req = 0;
  for (const r of rows) {
    if (r.requests !== null) requests += r.requests;
    if (r.errors !== null && r.requests !== null) {
      errors += r.errors;
      errReq += r.requests;
    }
    if (r.cost_usd !== null) {
      cost += r.cost_usd;
      if (r.requests !== null) costReq += r.requests;
    } else {
      costMissing += 1;
    }
    if (r.p95_ms !== null && r.requests) {
      p95Weighted += r.p95_ms * r.requests;
      p95Req += r.requests;
    }
  }
  return {
    days: rows.length,
    requests,
    errors,
    errorRate: errReq ? errors / errReq : null,
    // Request-weighted mean of daily p95s: an approximation (true p95 needs raw latencies).
    p95: p95Req ? p95Weighted / p95Req : null,
    cost: round2(cost),
    costMissingDays: costMissing,
    costPer1k: costReq ? (cost / costReq) * 1000 : null,
  };
}

function round2(x) {
  return Math.round(x * 100) / 100;
}

function change(now, prev) {
  if (now === null || prev === null) return { now, prev, abs: null, rel: null };
  return { now, prev, abs: now - prev, rel: prev === 0 ? null : (now - prev) / prev };
}

/**
 * "Current" = the last N days of the selected range (N = 7, or fewer if the range is shorter).
 * "Previous" = the N days just before that, even if they fall outside the selected range.
 *
 * Why outside: if someone picks "last 7 days" while a service is already broken, comparing
 * bad days with bad days would say "nothing changed". The verdict needs the history.
 */
function comparisonWindows(from, to) {
  const size = Math.min(7, daysBetween(from, to).length);
  if (size < 1) return null;
  return {
    size,
    current: { from: addDays(to, -(size - 1)), to },
    previous: { from: addDays(to, -(2 * size - 1)), to: addDays(to, -size) },
    sameWeekdays: size === 7,
  };
}

/** Earliest date from which every day stays above baseline × factor, up to the end. */
function onsetDate(daily, key, baseline, factor) {
  if (baseline === null || baseline === 0) return null;
  let onset = null;
  for (let i = daily.length - 1; i >= 0; i--) {
    const v = daily[i][key];
    if (v === null) continue; // a gap doesn't break a run
    if (v > baseline * factor) onset = daily[i].date;
    else break;
  }
  return onset;
}

function dailySeries(rows, dates) {
  const byDate = new Map(rows.map((r) => [r.date, r]));
  return dates.map((date) => {
    const r = byDate.get(date);
    if (!r) return { date, requests: null, errorRate: null, p95: null, cost: null };
    return {
      date,
      requests: r.requests,
      errorRate: r.errors !== null && r.requests ? r.errors / r.requests : null,
      p95: r.p95_ms,
      cost: r.cost_usd,
    };
  });
}

/** Decide whether a service is getting worse, and write a plain-English reason. */
function assess(service, cur, prev, daily, windows) {
  const findings = [];
  const err = change(cur.errorRate, prev.errorRate);
  const lat = change(cur.p95, prev.p95);
  const cost = change(cur.cost, prev.cost);

  // Baseline for "started on": everything before the current window.
  const before = daily.filter((d) => d.date < windows.current.from);

  if (err.rel !== null && err.rel >= RULES.errorRate.relative && err.abs >= RULES.errorRate.absolute) {
    const since = onsetDate(daily, 'errorRate', median(before.map((d) => d.errorRate)), RULES.onsetFactor.errorRate);
    findings.push({
      metric: 'errorRate',
      severity: err.rel >= 1 ? 'critical' : 'warning',
      since,
      text: `error rate ${pct(err.prev)} → ${pct(err.now)} (${times(err.now, err.prev)})`,
    });
  }
  if (lat.rel !== null && lat.rel >= RULES.p95.relative && lat.abs >= RULES.p95.absolute) {
    const since = onsetDate(daily, 'p95', median(before.map((d) => d.p95)), RULES.onsetFactor.p95);
    findings.push({
      metric: 'p95',
      severity: lat.rel >= 1 ? 'critical' : 'warning',
      since,
      text: `p95 latency ${Math.round(lat.prev)} ms → ${Math.round(lat.now)} ms (${times(lat.now, lat.prev)})`,
    });
  }
  // Only compare spend when both windows have every day's cost; otherwise it's apples to oranges.
  if (
    cost.rel !== null &&
    cost.rel >= RULES.cost.relative &&
    cur.costMissingDays === 0 &&
    prev.costMissingDays === 0
  ) {
    findings.push({
      metric: 'cost',
      severity: 'watch',
      since: null,
      text: `spend $${cost.prev.toFixed(0)} → $${cost.now.toFixed(0)} (+${Math.round(cost.rel * 100)}%)`,
    });
  }

  const order = { critical: 3, warning: 2, watch: 1, ok: 0 };
  const worst = findings.reduce((m, f) => (order[f.severity] > order[m] ? f.severity : m), 'ok');
  const sinceDates = findings.map((f) => f.since).filter(Boolean).sort();
  return {
    status: worst === 'ok' ? 'ok' : worst,
    findings,
    since: sinceDates[0] ?? null,
    headline: findings.length
      ? `${service} is getting worse: ${findings.map((f) => f.text).join('; ')}`
      : null,
  };
}

function pct(x) {
  return x === null ? 'n/a' : `${(x * 100).toFixed(2)}%`;
}

function times(now, prev) {
  if (!prev) return 'new';
  const r = now / prev;
  return r >= 1.95 ? `${r.toFixed(1)}×` : `+${Math.round((r - 1) * 100)}%`;
}

/**
 * Everything the page needs for one view.
 * filters: { services?: string[], from?: string, to?: string }
 */
function buildSummary(allRows, allServices, filters = {}) {
  const services = filters.services && filters.services.length ? filters.services : allServices;
  const rows = filterRows(allRows, { services, from: filters.from, to: filters.to });
  const dates = [...new Set(rows.map((r) => r.date))].sort();
  if (!dates.length) {
    return { range: null, windows: null, kpis: null, services: [], alerts: [], daily: {} };
  }
  const from = filters.from || dates[0];
  const to = filters.to || dates[dates.length - 1];
  const allDates = daysBetween(from, to);
  const windows = comparisonWindows(from, to);

  // History = everything up to the end of the range (ignores "from"), used only for the
  // comparison and the "started on" date. The selected range is what's displayed.
  const history = filterRows(allRows, { services, to });
  const historyStart = history.reduce((m, r) => (r.date < m ? r.date : m), to);
  const historyDates = daysBetween(historyStart, to);
  windows.hasPrevious = history.some((r) => r.date >= windows.previous.from && r.date <= windows.previous.to);

  const inWindow = (w) => (r) => r.date >= w.from && r.date <= w.to;
  const none = { status: 'ok', findings: [], since: null, headline: null };

  const perService = services.map((service) => {
    const sRows = rows.filter((r) => r.service === service);
    const sHistory = history.filter((r) => r.service === service);
    const total = aggregate(sRows);
    const cur = aggregate(sHistory.filter(inWindow(windows.current)));
    const prev = aggregate(sHistory.filter(inWindow(windows.previous)));
    const verdict = windows.hasPrevious
      ? assess(service, cur, prev, dailySeries(sHistory, historyDates), windows)
      : none;
    return {
      service,
      region: sRows[0] ? sRows[0].region : null,
      total,
      current: cur,
      previous: prev,
      changes: {
        errorRate: change(cur.errorRate, prev.errorRate),
        p95: change(cur.p95, prev.p95),
        cost: change(cur.cost, prev.cost),
      },
      ...verdict,
    };
  });

  const severityRank = { critical: 0, warning: 1, watch: 2, ok: 3 };
  perService.sort((a, b) => severityRank[a.status] - severityRank[b.status] || b.total.cost - a.total.cost);

  const curAll = aggregate(history.filter(inWindow(windows.current)));
  const prevAll = aggregate(history.filter(inWindow(windows.previous)));

  const daily = {};
  for (const s of perService) daily[s.service] = dailySeries(rows.filter((r) => r.service === s.service), allDates);

  return {
    range: { from, to, days: allDates.length },
    windows,
    kpis: {
      needsAttention: perService.filter((s) => s.status === 'critical' || s.status === 'warning').length,
      servicesShown: perService.length,
      errorRate: change(curAll.errorRate, prevAll.errorRate),
      spend: change(curAll.cost, prevAll.cost),
      spendMissingDays: curAll.costMissingDays + prevAll.costMissingDays,
      costPer1k: change(curAll.costPer1k, prevAll.costPer1k),
      requests: change(curAll.requests, prevAll.requests),
    },
    services: perService,
    alerts: perService
      .filter((s) => s.status !== 'ok')
      .map((s) => ({ service: s.service, status: s.status, since: s.since, headline: s.headline, findings: s.findings })),
    daily,
  };
}

module.exports = { buildSummary, aggregate, filterRows, comparisonWindows, onsetDate, daysBetween, RULES };

'use strict';

/**
 * Data cleaning for service-usage.json.
 *
 * Every fix is recorded as an "issue" so the dashboard can tell the reader
 * what was changed and why. The rule: fix what we can justify from the data
 * itself, and never invent a number. When a value is untrustworthy we set it
 * to null and leave it out of totals, rather than guessing.
 */

const fs = require('fs');

const NUMERIC_FIELDS = ['requests', 'errors', 'p95_ms', 'cost_usd'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeName(name) {
  return String(name ?? '').trim().toLowerCase();
}

function isValidDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function median(values) {
  const v = values.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

function rowKey(r) {
  return `${r.date}|${r.service}`;
}

function sameValues(a, b) {
  return (
    a.date === b.date &&
    a.service === b.service &&
    a.region === b.region &&
    NUMERIC_FIELDS.every((f) => a[f] === b[f])
  );
}

/**
 * Clean raw rows. Returns { rows, issues, services, dateRange }.
 * Does not mutate the input.
 */
function cleanRows(rawRows) {
  if (!Array.isArray(rawRows)) {
    throw new TypeError('Expected an array of usage rows');
  }

  const issues = [];
  const note = (type, row, detail, action) =>
    issues.push({ type, date: row.date ?? null, service: row.service ?? null, detail, action });

  // 1. Shape check + name normalisation. Rows we can't place (no valid date
  //    or service) are dropped; everything else is kept and repaired.
  let rows = [];
  let latestDateSeen = null;
  rawRows.forEach((raw, index) => {
    if (raw === null || typeof raw !== 'object') {
      issues.push({ type: 'invalid_row', date: null, service: null, detail: `Row ${index} is not an object`, action: 'Dropped' });
      return;
    }
    const service = normalizeName(raw.service);
    const row = {
      date: raw.date,
      service,
      region: typeof raw.region === 'string' ? raw.region.trim() : null,
      requests: raw.requests,
      errors: raw.errors,
      p95_ms: raw.p95_ms,
      cost_usd: raw.cost_usd,
      _rawService: raw.service,
    };
    if (!isValidDate(row.date) || !service) {
      note('invalid_row', row, `Row ${index} has no usable date or service name`, 'Dropped');
      return;
    }
    if (latestDateSeen && row.date < latestDateSeen) {
      note('out_of_order', row, `Row appears after ${latestDateSeen} rows in the file`, 'Sorted by date (no data changed)');
    }
    if (!latestDateSeen || row.date > latestDateSeen) latestDateSeen = row.date;
    rows.push(row);
  });

  // 2. Exact duplicates (same date, service and every value): keep one.
  const deduped = [];
  for (const r of rows) {
    if (deduped.some((d) => sameValues(d, r))) {
      note('duplicate', r, 'Exact duplicate row (same date, service and values)', 'Kept one copy, dropped the other');
    } else {
      deduped.push(r);
    }
  }
  rows = deduped;

  // 3. Conflicts: two different rows for the same date + service.
  //    If a known service is missing that day, and the odd row's traffic
  //    fits that missing service much better, it was mislabelled. Otherwise
  //    we can't tell which row is right, so we keep the first and flag it.
  const services = [...new Set(rows.map((r) => r.service))];
  const typicalRequests = {};
  for (const s of services) {
    typicalRequests[s] = median(rows.filter((r) => r.service === s).map((r) => r.requests));
  }
  const fit = (requests, service) => {
    const t = typicalRequests[service];
    if (!(requests > 0) || !(t > 0)) return Infinity;
    return Math.abs(Math.log(requests / t)); // 0 = perfect fit
  };

  const byKey = new Map();
  const resolved = [];
  for (const r of rows) {
    const k = rowKey(r);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(r);
  }
  for (const group of byKey.values()) {
    if (group.length === 1) {
      resolved.push(group[0]);
      continue;
    }
    // Keep the row that best fits this service's normal traffic.
    group.sort((a, b) => fit(a.requests, a.service) - fit(b.requests, b.service));
    resolved.push(group[0]);
    for (const extra of group.slice(1)) {
      const date = extra.date;
      const present = new Set(rows.filter((r) => r.date === date).map((r) => r.service));
      const missing = services.filter((s) => !present.has(s));
      const best = missing.sort((a, b) => fit(extra.requests, a) - fit(extra.requests, b))[0];
      const label = extra._rawService;
      if (best && fit(extra.requests, best) < 0.5 && fit(extra.requests, best) < fit(extra.requests, extra.service)) {
        note(
          'mislabelled_service',
          extra,
          `Row labelled "${label}" clashes with the real ${extra.service} row, and ${best} has no row that day. ` +
            `Its traffic (${extra.requests.toLocaleString('en-US')} requests) matches ${best}, not ${extra.service}.`,
          `Relabelled as ${best}`
        );
        resolved.push({ ...extra, service: best });
      } else {
        note('conflict', extra, `Second, different row for ${extra.service} on this date`, 'Dropped (kept the row that fits normal traffic)');
      }
    }
  }
  rows = resolved;

  // Name-casing fixes that were NOT part of a conflict are still worth noting.
  for (const r of rows) {
    if (r._rawService !== r.service && normalizeName(r._rawService) === r.service) {
      note('name_normalised', r, `Service name "${r._rawService}" written inconsistently`, `Normalised to ${r.service}`);
    }
  }

  // 4. Field-level checks. Bad values become null and are left out of totals.
  for (const r of rows) {
    for (const f of ['requests', 'errors']) {
      if (!(Number.isInteger(r[f]) && r[f] >= 0)) {
        note('invalid_value', r, `${f} is ${JSON.stringify(r[f])}`, `Set to null, excluded from totals`);
        r[f] = null;
      }
    }
    if (r.requests !== null && r.errors !== null && r.errors > r.requests) {
      note('invalid_value', r, `errors (${r.errors}) exceed requests (${r.requests})`, 'errors set to null');
      r.errors = null;
    }
    if (r.p95_ms === null || r.p95_ms === undefined) {
      note('missing_value', r, 'p95 latency is missing', 'Left empty; skipped in latency averages');
      r.p95_ms = null;
    } else if (!(typeof r.p95_ms === 'number' && Number.isFinite(r.p95_ms) && r.p95_ms >= 0)) {
      note('invalid_value', r, `p95_ms is ${JSON.stringify(r.p95_ms)}`, 'Set to null, skipped in latency averages');
      r.p95_ms = null;
    }
    if (r.cost_usd === null || r.cost_usd === undefined) {
      note('missing_value', r, 'cost is missing', 'Left empty; excluded from cost totals');
      r.cost_usd = null;
    } else if (!(typeof r.cost_usd === 'number' && Number.isFinite(r.cost_usd)) || r.cost_usd < 0) {
      note(
        'invalid_value',
        r,
        `cost_usd is ${r.cost_usd}; a day's running cost can't be negative`,
        'Set to null, excluded from cost totals (not sign-flipped: we can\'t know the true value)'
      );
      r.cost_usd = null;
    }
  }

  // 5. Sort, and report any date/service combinations that are still missing.
  rows.sort((a, b) => (a.date === b.date ? a.service.localeCompare(b.service) : a.date.localeCompare(b.date)));
  const dates = [...new Set(rows.map((r) => r.date))];
  const finalServices = [...new Set(rows.map((r) => r.service))].sort();
  const have = new Set(rows.map(rowKey));
  for (const d of dates) {
    for (const s of finalServices) {
      if (!have.has(`${d}|${s}`)) {
        note('missing_row', { date: d, service: s }, 'No data for this service on this date', 'Shown as a gap');
      }
    }
  }

  const cleaned = rows.map(({ _rawService, ...rest }) => rest);
  return {
    rows: cleaned,
    issues,
    services: finalServices,
    dateRange: { from: dates[0] ?? null, to: dates[dates.length - 1] ?? null },
  };
}

function loadData(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return cleanRows(raw);
}

module.exports = { cleanRows, loadData, isValidDate };

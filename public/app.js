'use strict';

/* Dashboard front end. Plain JS: fetch from the API, build the DOM, draw two Chart.js charts.
   Everything that comes from data is inserted with textContent, never innerHTML. */

const state = {
  meta: null,
  selected: new Set(), // selected services
  from: null,
  to: null,
  summary: null,
};
const charts = {};
let requestSeq = 0;

// ---------- small helpers ----------
const $ = (sel) => document.querySelector(sel);
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'style') Object.assign(node.style, v);
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDate(iso) {
  const [, m, d] = iso.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}`;
}
function fmtRange(w) {
  if (!w) return '';
  const [fm] = w.from.split('-').slice(1);
  const [tm] = w.to.split('-').slice(1);
  return fm === tm ? `${fmtDate(w.from)}–${Number(w.to.slice(8))}` : `${fmtDate(w.from)} – ${fmtDate(w.to)}`;
}
function addDays(iso, n) {
  return new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
}
const isWeekend = (iso) => [0, 6].includes(new Date(iso + 'T00:00:00Z').getUTCDay());

const fmtPct = (x, digits = 2) => (x === null || x === undefined ? '—' : `${(x * 100).toFixed(digits)}%`);
const fmtMs = (x) => (x === null || x === undefined ? '—' : `${Math.round(x).toLocaleString('en-US')} ms`);
const fmtUsd = (x, digits = 0) =>
  x === null || x === undefined ? '—' : `$${x.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const fmtInt = (x) => (x === null || x === undefined ? '—' : Math.round(x).toLocaleString('en-US'));
function fmtCompact(x) {
  if (x === null || x === undefined) return '—';
  if (x >= 1e6) return `${(x / 1e6).toFixed(1)}M`;
  if (x >= 1e3) return `${(x / 1e3).toFixed(0)}k`;
  return String(x);
}

/** A change, as text plus a class saying whether it's good or bad news. higherIsBad for errors/latency/cost. */
function describeChange(ch, { higherIsBad = true, flatBelow = 0.05 } = {}) {
  if (!ch || ch.rel === null || ch.rel === undefined) return { text: 'no comparison', cls: 'flat' };
  if (Math.abs(ch.rel) < flatBelow) return { text: '≈ flat', cls: 'flat' };
  const up = ch.rel > 0;
  const size = up && ch.rel >= 0.95 ? `${(1 + ch.rel).toFixed(1)}×` : `${up ? '+' : '−'}${Math.round(Math.abs(ch.rel) * 100)}%`;
  const arrow = up ? '▲' : '▼';
  const bad = up === higherIsBad;
  return { text: `${arrow} ${size}`, cls: up ? (bad ? 'up-bad' : 'up-good') : bad ? 'down-bad' : 'down-good' };
}

const STATUS = {
  critical: { label: 'Critical', icon: '▲', color: '--critical' },
  warning: { label: 'Worsening', icon: '!', color: '--warning' },
  watch: { label: 'Watch', icon: '◆', color: '--watch' },
  ok: { label: 'OK', icon: '✓', color: '--good' },
};

/** Colour follows the service, never its rank: fixed by position in the full service list. */
function seriesColor(service) {
  const i = state.meta.services.indexOf(service);
  return cssVar(`--s${(i % 8) + 1}`);
}

// ---------- data loading ----------
async function getJSON(url) {
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

function queryString() {
  const p = new URLSearchParams();
  if (state.selected.size && state.selected.size < state.meta.services.length) {
    p.set('service', [...state.selected].join(','));
  }
  if (state.from) p.set('from', state.from);
  if (state.to) p.set('to', state.to);
  return p.toString();
}

async function refresh() {
  const seq = ++requestSeq;
  $('#content').classList.add('loading'); // keep the old render, just dim it
  try {
    const summary = await getJSON(`/api/summary?${queryString()}`);
    if (seq !== requestSeq) return; // a newer request has started; drop this one
    state.summary = summary;
    $('#error-msg').hidden = true;
    render();
  } catch (err) {
    if (seq !== requestSeq) return;
    $('#error-msg').textContent = err.message;
    $('#error-msg').hidden = false;
  } finally {
    if (seq === requestSeq) $('#content').classList.remove('loading');
  }
}

// ---------- filters ----------
function presetRanges() {
  const { from, to } = state.meta.dateRange;
  const clamp = (d) => (d < from ? from : d);
  return [
    { label: 'Last 7 days', from: clamp(addDays(to, -6)), to },
    { label: 'Last 14 days', from: clamp(addDays(to, -13)), to },
    { label: `All (${fmtDate(from)} – ${fmtDate(to)})`, from, to },
  ];
}

function renderFilters() {
  const presets = $('#presets');
  presets.replaceChildren(
    ...presetRanges().map((p) =>
      el(
        'button',
        {
          type: 'button',
          'aria-pressed': String(state.from === p.from && state.to === p.to),
          onclick: () => setRange(p.from, p.to),
        },
        p.label
      )
    )
  );
  $('#from').value = state.from;
  $('#to').value = state.to;

  const chips = $('#service-chips');
  chips.replaceChildren(
    ...state.meta.services.map((s) =>
      el(
        'button',
        {
          type: 'button',
          class: 'chip',
          'aria-pressed': String(state.selected.has(s)),
          title: state.selected.has(s) ? `Hide ${s}` : `Show ${s}`,
          onclick: () => toggleService(s),
        },
        el('span', { class: 'swatch', style: { background: seriesColor(s) } }),
        s
      )
    )
  );
}

function setRange(from, to) {
  state.from = from;
  state.to = to;
  renderFilters();
  refresh();
}

function toggleService(s) {
  if (state.selected.has(s)) {
    if (state.selected.size === 1) return; // always keep at least one
    state.selected.delete(s);
  } else {
    state.selected.add(s);
  }
  renderFilters();
  refresh();
}

function onlyService(s) {
  state.selected = new Set([s]);
  renderFilters();
  refresh();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function wireFilters() {
  const { from: min, to: max } = state.meta.dateRange;
  for (const id of ['from', 'to']) {
    const input = $(`#${id}`);
    input.min = min;
    input.max = max;
    input.addEventListener('change', () => {
      const f = $('#from').value || min;
      const t = $('#to').value || max;
      if (f > t) {
        $('#error-msg').textContent = '"From" date must be on or before "To" date.';
        $('#error-msg').hidden = false;
        return;
      }
      setRange(f, t);
    });
  }
  $('#all-services').addEventListener('click', () => {
    state.selected = new Set(state.meta.services);
    renderFilters();
    refresh();
  });
}

// ---------- rendering ----------
function render() {
  const s = state.summary;
  const w = s.windows;
  $('#subtitle').textContent = s.range
    ? `Data through ${fmtDate(state.meta.dateRange.to)}, 2026 · showing ${fmtDate(s.range.from)} – ${fmtDate(s.range.to)} (${s.range.days} days)`
    : 'No data for this selection';

  renderAlerts(s);
  renderKpis(s);

  $('#window-note').textContent = !w
    ? ''
    : !w.hasPrevious
    ? `No data before ${fmtDate(w.current.from)} to compare with, so trends and alerts are off for this range.`
    : w.sameWeekdays
    ? `Changes compare ${fmtRange(w.current)} with the 7 days before (${fmtRange(w.previous)}). Same weekdays in both, so the weekend traffic dip cancels out.`
    : `Short range: comparing ${fmtRange(w.current)} with the ${w.size} day(s) just before (${fmtRange(w.previous)}). The weekday mix differs, so read changes with care.`;

  renderTable(s);
  renderCharts(s);
}

function renderAlerts(s) {
  const box = $('#alerts');
  if (!s.windows || !s.windows.hasPrevious) {
    box.replaceChildren();
    return;
  }
  if (!s.alerts.length) {
    box.replaceChildren(
      el(
        'div',
        { class: 'alert ok', role: 'status' },
        el('span', { class: 'alert-icon', 'aria-hidden': 'true' }, '✓'),
        el(
          'div',
          {},
          el('h3', {}, 'Nothing is getting worse'),
          el('p', {}, `No selected service's error rate, latency or spend rose past the alert thresholds in ${fmtRange(s.windows.current)}.`)
        )
      )
    );
    return;
  }
  const flagged = s.alerts.filter((a) => a.status !== 'watch');
  box.replaceChildren(
    ...s.alerts.map((a) => {
      const st = STATUS[a.status];
      const svc = s.services.find((x) => x.service === a.service);
      const advice = [];
      if (a.since) advice.push(`Started around ${fmtDate(a.since)}: check deploys, config or dependency changes for ${a.service} on that day.`);
      if (flagged.length === 1 && a.status !== 'watch' && s.services.length > 1) {
        advice.push(`Other services look stable, so this looks specific to ${a.service}${svc && svc.region ? ` (${svc.region})` : ''}, not shared infrastructure.`);
      }
      return el(
        'div',
        { class: `alert ${a.status}`, role: 'alert' },
        el('span', { class: 'alert-icon', 'aria-hidden': 'true', style: { color: cssVar(st.color) } }, st.icon),
        el(
          'div',
          {},
          el('h3', {}, `${st.label}: ${a.service} is getting worse`, a.since ? ` since ${fmtDate(a.since)}` : ''),
          el('ul', {}, a.findings.map((f) => el('li', {}, f.text, ` (${fmtRange(s.windows.current)} vs ${fmtRange(s.windows.previous)})`))),
          advice.length ? el('p', {}, advice.join(' ')) : null
        )
      );
    })
  );
}

function kpiTile(label, value, change, sub) {
  return el(
    'div',
    { class: 'kpi' },
    el('div', { class: 'kpi-label' }, label),
    el('div', { class: 'kpi-value' }, value),
    change ? el('div', { class: `kpi-delta ${change.cls}` }, change.text) : null,
    sub ? el('div', { class: 'kpi-sub' }, sub) : null
  );
}

function renderKpis(s) {
  const box = $('#kpis');
  if (!s.kpis) {
    box.replaceChildren();
    return;
  }
  const k = s.kpis;
  const w = s.windows && s.windows.hasPrevious ? s.windows : null;
  const vs = w ? `vs ${fmtRange(w.previous)}` : '';
  const flagged = s.services.filter((x) => x.status === 'critical' || x.status === 'warning').map((x) => x.service);
  const errDelta = describeChange(k.errorRate);
  const spendDelta = describeChange(k.spend);
  const reqDelta = describeChange(k.requests, { higherIsBad: false });
  box.replaceChildren(
    kpiTile(
      'Services getting worse',
      `${k.needsAttention} of ${k.servicesShown}`,
      null,
      flagged.length ? flagged.join(', ') : 'All stable'
    ),
    kpiTile(
      `Error rate, ${fmtRange(s.windows.current)}`,
      fmtPct(k.errorRate.now),
      w ? { ...errDelta, text: `${errDelta.text} ${vs} (${fmtPct(k.errorRate.prev)})` } : null,
      'All selected services combined'
    ),
    kpiTile(
      `Spend, ${fmtRange(s.windows.current)}`,
      fmtUsd(k.spend.now),
      w ? { ...spendDelta, text: `${spendDelta.text} ${vs}` } : null,
      `${fmtUsd(k.costPer1k.now, 3)} per 1k requests` + (k.spendMissingDays ? ` · ${k.spendMissingDays} day(s) of cost missing` : '')
    ),
    kpiTile(
      `Requests, ${fmtRange(s.windows.current)}`,
      fmtCompact(k.requests.now),
      w ? { ...reqDelta, cls: 'flat', text: `${reqDelta.text} ${vs}` } : null,
      'Traffic context: is a change caused by load?'
    )
  );
}

function valueCell(main, ch, opts) {
  const d = describeChange(ch, opts);
  return el('td', { class: 'num' }, el('span', { class: 'cell-main' }, main), el('span', { class: `cell-delta ${d.cls}` }, d.text));
}

function renderTable(s) {
  const tbody = $('#svc-table tbody');
  tbody.replaceChildren(
    ...s.services.map((x) => {
      const st = STATUS[x.status];
      const row = el(
        'tr',
        {
          tabindex: '0',
          title: `Show only ${x.service}`,
          onclick: () => onlyService(x.service),
          onkeydown: (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onlyService(x.service);
            }
          },
        },
        el(
          'td',
          {},
          el('div', { class: 'svc-name' }, el('span', { class: 'swatch', style: { background: seriesColor(x.service) } }), x.service),
          el('div', { class: 'svc-region' }, x.region || '')
        ),
        el(
          'td',
          {},
          el('span', { class: 'status' }, el('span', { class: 'dot', style: { background: cssVar(st.color) } }), `${st.icon} ${st.label}`)
        ),
        valueCell(fmtPct(x.current.errorRate), x.changes.errorRate),
        valueCell(fmtMs(x.current.p95), x.changes.p95),
        valueCell(fmtUsd(x.current.cost), x.changes.cost),
        el('td', { class: 'num' }, el('span', { class: 'cell-main' }, fmtUsd(x.total.costPer1k, 3)), el('span', { class: 'cell-delta flat' }, 'selected range'))
      );
      return row;
    })
  );
  const w = s.windows;
  const head = $('#svc-table thead tr').children;
  const suffix = w ? ` (${fmtRange(w.current)})` : '';
  head[2].textContent = `Error rate${suffix}`;
  head[3].textContent = `p95 latency${suffix}`;
  head[4].textContent = `Spend${suffix}`;
}

// Chart.js plugin: shade weekends so the weekend traffic dip is obvious.
const weekendShading = {
  id: 'weekendShading',
  beforeDatasetsDraw(chart) {
    const dates = chart.data.labelsIso || [];
    const x = chart.scales.x;
    const { top, bottom } = chart.chartArea;
    const step = dates.length > 1 ? x.getPixelForValue(1) - x.getPixelForValue(0) : chart.chartArea.width;
    const ctx = chart.ctx;
    ctx.save();
    ctx.fillStyle = cssVar('--weekend');
    dates.forEach((d, i) => {
      if (isWeekend(d)) {
        const cx = x.getPixelForValue(i);
        ctx.fillRect(cx - step / 2, top, step, bottom - top);
      }
    });
    ctx.restore();
  },
};

function drawChart(key, canvasId, s, pick, formatValue, yTitle) {
  const services = s.services.map((x) => x.service);
  const anyDaily = s.daily[services[0]] || [];
  const labelsIso = anyDaily.map((d) => d.date);
  const flagged = new Set(s.alerts.filter((a) => a.status !== 'watch').map((a) => a.service));
  const datasets = services.map((svc) => ({
    label: svc,
    data: s.daily[svc].map(pick),
    borderColor: seriesColor(svc),
    backgroundColor: seriesColor(svc),
    borderWidth: flagged.has(svc) ? 3 : 2,
    pointRadius: 0,
    pointHoverRadius: 4,
    pointHoverBorderWidth: 2,
    pointHoverBorderColor: cssVar('--surface'),
    spanGaps: false,
    tension: 0,
  }));

  const ink2 = cssVar('--ink-2');
  const grid = cssVar('--grid');
  const config = {
    type: 'line',
    data: { labels: labelsIso.map(fmtDate), labelsIso, datasets },
    options: {
      animation: false,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          itemSort: (a, b) => (b.parsed.y ?? -1) - (a.parsed.y ?? -1),
          callbacks: {
            title: (items) => {
              const d = labelsIso[items[0].dataIndex];
              return `${fmtDate(d)}${isWeekend(d) ? ' (weekend)' : ''}`;
            },
            label: (item) => ` ${item.parsed.y === null ? 'no data' : formatValue(item.parsed.y)}  ${item.dataset.label}`,
          },
        },
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: ink2, maxRotation: 0, autoSkipPadding: 12 }, border: { color: cssVar('--axis') } },
        y: {
          beginAtZero: true,
          grid: { color: grid },
          border: { display: false },
          ticks: { color: ink2, callback: (v) => formatValue(v) },
          title: { display: false, text: yTitle },
        },
      },
    },
    plugins: [weekendShading],
  };

  if (charts[key]) charts[key].destroy();
  charts[key] = new Chart(document.getElementById(canvasId), config);

  // Legend: always present for 2+ series, a line key that mirrors the mark.
  const legend = document.querySelector(`[data-legend-for="${key}"]`);
  legend.replaceChildren(
    ...(services.length > 1
      ? services.map((svc) => el('span', {}, el('i', { style: { background: seriesColor(svc) } }), svc))
      : [])
  );
}

function renderCharts(s) {
  if (!s.services.length) return;
  drawChart('errors', 'chart-errors', s, (d) => (d.errorRate === null ? null : d.errorRate * 100), (v) => `${Number(v).toFixed(2)}%`, '%');
  drawChart('p95', 'chart-p95', s, (d) => d.p95, (v) => `${Math.round(v)} ms`, 'ms');
}

const ISSUE_LABELS = {
  duplicate: 'Duplicate row',
  mislabelled_service: 'Mislabelled service',
  conflict: 'Conflicting rows',
  name_normalised: 'Inconsistent name',
  invalid_value: 'Invalid value',
  missing_value: 'Missing value',
  missing_row: 'Missing day',
  out_of_order: 'Out of order',
  invalid_row: 'Unusable row',
};

function renderDataQuality(issues) {
  $('#dq-count').textContent = `${issues.length} issue${issues.length === 1 ? '' : 's'} handled`;
  $('#dq-list').replaceChildren(
    ...issues.map((i) =>
      el(
        'li',
        {},
        el(
          'div',
          {},
          el('div', { class: 'dq-type' }, ISSUE_LABELS[i.type] || i.type),
          el('div', { class: 'dq-where' }, [i.service, i.date && fmtDate(i.date)].filter(Boolean).join(' · '))
        ),
        el('div', {}, el('div', {}, i.detail), el('div', { class: 'dq-action' }, `→ ${i.action}`))
      )
    )
  );
}

// ---------- start ----------
async function init() {
  try {
    const [meta, dq] = await Promise.all([getJSON('/api/meta'), getJSON('/api/data-quality')]);
    state.meta = meta;
    state.selected = new Set(meta.services);
    state.from = meta.dateRange.from;
    state.to = meta.dateRange.to;
    wireFilters();
    renderFilters();
    renderDataQuality(dq.issues);
    await refresh();
  } catch (err) {
    $('#subtitle').textContent = 'Could not load data';
    $('#error-msg').textContent = `${err.message}. Is the server running (npm start)?`;
    $('#error-msg').hidden = false;
  }
}

// Redraw with the right colours if the OS theme changes.
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (state.summary) {
    renderFilters();
    render();
  }
});

init();

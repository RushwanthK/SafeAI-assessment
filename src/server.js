'use strict';

const path = require('path');
const express = require('express');
const { loadData, isValidDate } = require('./clean');
const { buildSummary, filterRows } = require('./metrics');

const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, '..', 'data', 'service-usage.json');

/**
 * Parse ?service=a,b&from=YYYY-MM-DD&to=YYYY-MM-DD.
 * Returns { filters } or { error } so bad input gets a clear 400, not a silent empty page.
 */
function parseFilters(query, data) {
  const filters = {};
  if (query.service) {
    const wanted = String(query.service)
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const unknown = wanted.filter((s) => !data.services.includes(s));
    if (unknown.length) return { error: `Unknown service: ${unknown.join(', ')}` };
    filters.services = wanted;
  }
  for (const key of ['from', 'to']) {
    if (query[key]) {
      if (!isValidDate(query[key])) return { error: `"${key}" must be a date like 2026-10-01` };
      filters[key] = query[key];
    }
  }
  if (filters.from && filters.to && filters.from > filters.to) {
    return { error: '"from" must be on or before "to"' };
  }
  return { filters };
}

function createApp(data = loadData(DATA_FILE)) {
  const app = express();

  const withFilters = (handler) => (req, res) => {
    const { filters, error } = parseFilters(req.query, data);
    if (error) return res.status(400).json({ error });
    return res.json(handler(filters));
  };

  // List of services and the full date range, for building the filters.
  app.get('/api/meta', (req, res) => {
    res.json({ services: data.services, dateRange: data.dateRange, rowCount: data.rows.length });
  });

  // Cleaned rows, filtered.
  app.get('/api/usage', withFilters((f) => filterRows(data.rows, f)));

  // Headline numbers, per-service table, alerts and chart series.
  app.get('/api/summary', withFilters((f) => buildSummary(data.rows, data.services, f)));

  // What the cleaning step changed, and why.
  app.get('/api/data-quality', (req, res) => res.json({ issues: data.issues }));

  app.use('/vendor/chart.js', express.static(path.join(__dirname, '..', 'node_modules', 'chart.js', 'dist')));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  createApp().listen(port, () => {
    console.log(`Service usage dashboard running at http://localhost:${port}`);
  });
}

module.exports = { createApp, parseFilters };

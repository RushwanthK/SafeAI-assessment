# Service Health Dashboard

The page an operations lead opens first each morning. It takes 30 days of usage data for eight services and answers three questions in under a minute:

1. **Is anything getting worse?** If so, what, since when, and where to look.
2. **How healthy are we overall** this week compared with last week?
3. **Where does the money go?** Spend, and cost per 1,000 requests.

---

## Run it

You need **Node.js 18 or newer** ([nodejs.org](https://nodejs.org)).

```bash
npm install     # once
npm start       # then open http://localhost:3000
```

Run the tests:

```bash
npm test
```

There's nothing to configure. To use a different port, set `PORT=4000`. To use a different data file, set `DATA_FILE=path/to/file.json`.

---

## How to read the page

| Part | What it tells you | The decision it supports |
|---|---|---|
| **Alert box** (top) | Which services are **getting worse**, by how much, and the day it started | "What does my team look at first today?" |
| **Services getting worse** | Count of services flagged | "Is today a normal day?" |
| **Error rate** | Errors ÷ requests for the last 7 days, vs the 7 days before | "Are users seeing more failures?" |
| **Spend** + cost per 1k requests | Money for the last 7 days, vs the 7 before | "Is cost under control? Which service is expensive for what it does?" |
| **Requests** | Traffic, for context | "Is a change explained by more load?" |
| **Services table** | Every service, worst first, with error rate, p95 latency, spend and cost per 1k, each with a change arrow. Click a row to focus on one service. | "Which service, which number?" |
| **Charts** | Daily error rate and p95 latency per service. Weekends are shaded. Gaps mean missing data. | "When did it start? Is it a spike or a trend?" |
| **Data quality** | Every problem found in the raw file and what was done about it | "Can I trust these numbers?" |

**Filters** (top row): a date range (presets or custom) and which services to include. They change everything on the page.

### What the page finds in this data

**search (ap-southeast-1) is getting worse.** Its error rate went from 0.84% to 2.70% (3.2×) and its p95 latency from 336 ms to 1,105 ms (3.3×), comparing Oct 24–30 with Oct 17–23. It started around **Oct 21**. Traffic and spend for search are flat, so this isn't extra load. Every other service is stable.

**reports** is the slowest service (~1 s p95) and has the highest cost per request (~$4.55 per 1k vs ~$0.24 for web-gateway). But it's *steady*, so it isn't flagged. That's a cost-optimisation question, not something to fix this morning.

---

## Data problems found and how they were handled

The rule: **fix what the data itself justifies, never invent a number.** When a value can't be trusted it becomes empty (`null`) and is left out of totals. Every fix is listed on the page and returned by `GET /api/data-quality`.

| Problem | Where | What I did | Why |
|---|---|---|---|
| **Exact duplicate row** | payments-api, Oct 12 | Kept one | Counting it twice would inflate that day's traffic and cost. |
| **Mislabelled service** | `"Payments-API"`, Oct 19 | Relabelled as **web-gateway** | There was already a normal payments-api row that day, and web-gateway had *no* row. The odd row's numbers (588k requests, 46 ms, $147) match web-gateway, not payments-api (~90k requests). Lower-casing the name alone would have quietly given payments-api 6× its real traffic for that day. |
| **Negative cost** | search, Oct 9: `-130.28` | Set to empty and left out of cost totals | A day's running cost can't be negative. Flipping the sign is a guess (it might be a refund or credit). Where it affects a total, the page says how many days of cost are missing. |
| **Missing p95** | media-resize Oct 5, auth-api Oct 15 | Left empty. Skipped in latency averages, shown as a gap in the chart | Treating missing as 0 would make the service look faster. |
| **Row out of order** | ledger, Oct 25 (sat among Oct 26 rows) | Sorted by date | No data changed. |

The cleaning code also handles problems this file doesn't have, in case the next file does: inconsistent name casing, conflicting rows that match no missing service (dropped, keeping the row that fits normal traffic), `errors > requests`, invalid dates, and missing service/day combinations.

After cleaning: **241 raw rows → 240 rows = 30 days × 8 services**, one row each.

---

## How "getting worse" is decided

All of this is in [`src/metrics.js`](src/metrics.js). The thresholds sit at the top of the file in `RULES`.

- **Compare the last 7 days with the 7 days before.** Seven-day windows always hold the same weekdays. That matters because **weekend traffic is about half of weekday traffic**. A day-by-day comparison would make every Monday look like a spike.
- **Use rates, not counts.** Error *rate* (errors ÷ requests), not error count, so busier days don't look worse.
- A service is flagged when:
  - its **error rate** rises by **≥ 50% and ≥ 0.2 percentage points** (both, so tiny services with tiny rates don't trigger noise), or
  - its **p95 latency** rises by **≥ 30% and ≥ 50 ms**.
  - It's **Critical** if the rise is 2× or more, otherwise **Worsening**.
  - A spend rise of ≥ 25% is a softer **Watch**. It's only checked when both weeks have every day's cost.
- **"Since" date:** the first day of an unbroken run above 1.5× the service's normal error rate (1.3× for latency). "Normal" is the median of the days before the current week.
- **The comparison always uses history.** If you pick "Last 7 days", the page still compares with the 7 days *before* that, even though they're outside the shown range. (An early version compared only inside the selected range. It showed search as "OK" because it was comparing bad days with bad days. I caught this while testing the page, and there's a regression test for it.)

p95 over several days is shown as a request-weighted average of the daily p95s. That's an approximation, because a true 7-day p95 needs the raw latencies, which this data doesn't have.

---

## Project layout

```
data/service-usage.json   the raw file, unchanged
src/clean.js              loading + cleaning, records every fix as an "issue"
src/metrics.js            totals, 7-vs-7 comparison, "getting worse" rules
src/server.js             Express API + serves the page
public/                   the page: index.html, styles.css, app.js (plain JS + Chart.js)
test/                     node:test tests for cleaning, metrics and the API
```

### API

| Endpoint | Returns |
|---|---|
| `GET /api/meta` | Service list, date range, row count |
| `GET /api/usage?service=a,b&from=YYYY-MM-DD&to=YYYY-MM-DD` | Cleaned rows, filtered |
| `GET /api/summary?service=…&from=…&to=…` | Everything the page shows: headline numbers, per-service table, alerts, chart series |
| `GET /api/data-quality` | Every cleaning fix, with what was done |

Bad filters (unknown service, malformed date, `from` after `to`) return **400** with a plain message, not an empty page.

### Tests (27, `npm test`)

- **Cleaning:** each rule on small synthetic inputs, plus the real file end to end (all five known issues caught, 240 rows, one per service per day, the relabelled row lands on web-gateway, no negative cost survives, input not mutated).
- **Metrics:** missing values skipped rather than counted as 0; window maths, including across month ends; search flagged with onset Oct 21 and nothing else flagged; steady-but-slow reports *not* flagged; no false alarms on Oct 1–20; filters scope every number; a range with no earlier data gives no verdict instead of a wrong one.
- **API:** each endpoint, case-insensitive service filter, 400s for bad input, page and Chart.js served.

---

## Choices and trade-offs

- **Stack: Node + Express + plain JS + Chart.js.** It needs one `npm install` and has no build step or framework. With one page and four endpoints, React and a bundler would add setup without adding anything for the reader. Tests use Node's built-in runner, so there's no test framework to install either.
- **Data is cleaned once, at startup, on the server.** The page never sees raw data, and the API and page always agree. With 241 rows this is instant. A bigger dataset would move to a database.
- **Free-text search was skipped.** With eight services, a row of toggle chips is faster than typing.
- **Each service keeps the same colour** no matter which filters are on. Status uses an icon and a word as well as colour. Dark mode follows the OS setting.

## What I'd change with more time

**Make the "getting worse" check smarter than two fixed windows.** Right now it compares two blocks of 7 days with fixed thresholds. That works well for a clear problem like search, but it would miss a slow leak, such as error rate creeping up 5% every week for a month. I'd add a per-service trend over the whole history (for example, a slope over a weekday-adjusted series), and set thresholds from each service's own normal day-to-day variation instead of one rule for everyone.

Beyond that:

- **A proper data pipeline instead of a static file.** Stream usage data into the app as it arrives. Put a database in between that checks each record first: rejected or repaired records go into an exceptions table with the reason, so the raw data is never lost and integrity is kept. Only clean data reaches the dashboard. The cleaning rules in `src/clean.js` would become that validation step.
- **Email alerts the operations lead controls.** Let the lead set their own thresholds per service (for example "error rate above 1%" or "spend up 20%") and choose a schedule (a morning summary, or immediately for critical issues). Emails carry the same alert text and a link back to the dashboard, so the lead hears about problems without having to open the page.
- **Show how fresh the data is.** A visible "data last updated at …" line, with a warning when the feed is late. Once data is streamed, a stalled pipeline looks exactly like a quiet, healthy day, and the lead shouldn't make decisions on stale numbers.
- **Attach an owner and a next step to every alert.** Each service gets an owning team and a runbook link, so an alert says who to contact and what to check first, not just that something is wrong.
- **Let alerts be acknowledged** ("seen, team is on it", with a name and time) so the same issue doesn't shout at the lead every morning, and everyone can see it's being handled.
- **Keep the filters in the URL** so a filtered view can be shared as a link. The lead can send "search, last 7 days" to the owning team, and they open exactly the same view instead of rebuilding it.

## How this was built

Built with an AI coding assistant (Claude Code). The brief suggested Codex. I used Claude, following the same approach the brief describes: agree a plan first, push back on it, then build. Before any code was written, I reviewed the data by hand and decided how to handle each problem and which numbers matter. The assistant wrote the code to that plan. I checked the results against hand calculations and the running page. That's how the "Last 7 days shows search as OK" bug was found and fixed.

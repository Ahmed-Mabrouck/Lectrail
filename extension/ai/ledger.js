/**
 * @file The usage ledger's rules: pricing, budget periods, summaries, budget state and CSV export.
 * Pure module: no browser APIs; storage lives in db.js (the `ledger` store). Usage always has the
 * normalized shape `{ input, output, cacheRead, cacheWrite }`, where `input` counts uncached input
 * tokens only. The service worker writes rows with it and the pages read them.
 */

import { PROVIDERS, capUsd } from '../shared/settings.js';

/** The share of the cap from which the learner is warned. */
const WARN_PERCENT = 80;
/** Tolerance for float sums of many small costs against the cap. */
const EPSILON = 1e-9;

/** The fields of a price entry that are rates. */
const RATE_FIELDS = [
  'input',
  'output',
  'cacheRead',
  'cacheWrite',
  'longInput',
  'longOutput',
  'perMinute'
];

/**
 * A count or amount.
 *
 * @param {unknown} value Anything.
 * @returns {number} The value when it is a positive finite number, else 0.
 */
const num = value => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/**
 * The cost of one response. A model without a price costs 0 and returns `priced: false`, so callers
 * can warn that it slips past the cap.
 *
 * Claude Haiku 5.5's long tier: when the whole prompt (input + cacheRead + cacheWrite) exceeds
 * `longInputThreshold`, the long rates apply to the whole request. Cache rates scale with the input
 * rate (cacheRead x longInput/input), which is 0.1x and 1.25x of the long input rate with the
 * default table.
 *
 * @param {{ input?: number, output?: number, cacheRead?: number, cacheWrite?: number,
 *   audioSeconds?: number }} usage Tokens, and seconds of audio.
 * @param {object} [price] One entry of `settings.prices`: US dollars per 1 million tokens, or
 *   `perMinute` for audio.
 * @returns {{ cost: number, priced: boolean }} US dollars.
 */
export function costOf(usage, price) {
  if (!price || typeof price !== 'object') return { cost: 0, priced: false };
  // An entry with no positive rate (for example `{}` or a blanked row) is no price at all:
  // counting it as $0 would let its calls slip past the budget unflagged.
  if (!RATE_FIELDS.some(field => num(price[field]) > 0)) return { cost: 0, priced: false };
  const input = num(usage?.input),
    output = num(usage?.output),
    cacheRead = num(usage?.cacheRead),
    cacheWrite = num(usage?.cacheWrite),
    audioSeconds = num(usage?.audioSeconds);
  let inputRate = num(price.input),
    outputRate = num(price.output),
    readRate = num(price.cacheRead),
    writeRate = num(price.cacheWrite);
  const threshold = num(price.longInputThreshold);
  if (threshold && input + cacheRead + cacheWrite > threshold) {
    const longInput = num(price.longInput) || inputRate;
    const scale = inputRate > 0 ? longInput / inputRate : 0;
    readRate = inputRate > 0 ? readRate * scale : longInput * 0.1;
    writeRate = inputRate > 0 ? writeRate * scale : longInput * 1.25;
    inputRate = longInput;
    outputRate = num(price.longOutput) || outputRate;
  }
  const cost =
    (input * inputRate +
      output * outputRate +
      cacheRead * readRate +
      cacheWrite * writeRate +
      (num(price.perMinute) * audioSeconds * 1e6) / 60) /
    1e6;
  return { cost, priced: true };
}

/**
 * The stored row of one response. Cost is computed at write time from the price table, so a later
 * price edit does not rewrite history.
 *
 * @param {object} call The response: `at` (epoch milliseconds, now when missing), `provider`,
 *   `model`, `step`, `course`, `courseId`, `lecture`, `lectureId`, `usage`, `audioSeconds` and
 *   `images`.
 * @param {Record<string, object>} prices The price table, by model.
 * @returns {import('../shared/types.js').LedgerRow}
 */
export function ledgerRow(
  { at, provider, model, step, course, courseId, lecture, lectureId, usage, audioSeconds, images },
  prices
) {
  const audio = num(audioSeconds ?? usage?.audioSeconds);
  const { cost, priced } = costOf({ ...usage, audioSeconds: audio }, prices?.[model]);
  const text = value => (value === undefined || value === null ? '' : String(value));
  return {
    at: Number.isFinite(Number(at)) ? Number(at) : Date.now(),
    provider: text(provider),
    model: text(model),
    step: text(step),
    course: text(course),
    courseId: text(courseId),
    lecture: text(lecture),
    lectureId: text(lectureId),
    input: num(usage?.input),
    output: num(usage?.output),
    cacheRead: num(usage?.cacheRead),
    cacheWrite: num(usage?.cacheWrite),
    audioSeconds: audio,
    images: Math.trunc(num(images)),
    cost,
    priced
  };
}

/** A day in milliseconds. */
const DAY_MS = 86400000;
/**
 * A row as a backup file gives it, built again from its known fields, since a file could hold
 * anything. Its own number in the store stays behind.
 *
 * @param {unknown} row One entry of the file.
 * @param {number} [now] Epoch milliseconds; a row dated more than a day later is refused.
 * @returns {import('../shared/types.js').LedgerRow|null} Null when it is no row.
 */
export function storedRow(row, now = Date.now()) {
  if (!row || !Number.isFinite(row.at) || row.at <= 0 || row.at > now + DAY_MS) return null;
  if (!PROVIDERS.includes(row.provider)) return null;
  const text = value => (typeof value === 'string' ? value : '');
  return {
    at: row.at,
    provider: row.provider,
    model: text(row.model),
    step: text(row.step),
    course: text(row.course),
    courseId: text(row.courseId),
    lecture: text(row.lecture),
    lectureId: text(row.lectureId),
    input: num(row.input),
    output: num(row.output),
    cacheRead: num(row.cacheRead),
    cacheWrite: num(row.cacheWrite),
    audioSeconds: num(row.audioSeconds),
    images: Math.trunc(num(row.images)),
    cost: num(row.cost),
    priced: row.priced !== false
  };
}
/**
 * The rows of `rows` that `stored` doesn't have yet. Rows have no name of their own, and every part
 * of a backup carries them all, so they are compared by content, each stored row counting once: a
 * file restored twice adds nothing, and two calls that really were alike stay two.
 *
 * @param {object[]} stored The ledger now.
 * @param {import('../shared/types.js').LedgerRow[]} rows Rows from a backup, as `storedRow` built
 *   them.
 * @returns {import('../shared/types.js').LedgerRow[]} The ones to add.
 */
export function missingRows(stored, rows) {
  const key = row => JSON.stringify(row),
    have = new Map();
  for (const row of stored.map(x => storedRow(x)).filter(Boolean))
    have.set(key(row), (have.get(key(row)) || 0) + 1);
  return rows.filter(row => {
    const count = have.get(key(row)) || 0;
    if (count) have.set(key(row), count - 1);
    return !count;
  });
}

/**
 * A moment as a Date.
 *
 * @param {Date|number} [now] A Date or epoch milliseconds; missing means the current time.
 * @returns {Date}
 */
const asDate = now => (now instanceof Date ? now : new Date(now ?? Date.now()));

/**
 * The start of the current budget period: local midnight on the most recent `resetDay` on or before
 * `now`. Local time, not UTC, because the learner picks the reset day on their own calendar.
 *
 * @param {Date|number} now A Date or epoch milliseconds.
 * @param {number} [resetDay=1] 1 to 28.
 * @returns {Date}
 */
export function periodStart(now, resetDay = 1) {
  const date = asDate(now),
    day = Math.min(28, Math.max(1, Math.trunc(Number(resetDay)) || 1));
  const month = date.getDate() >= day ? date.getMonth() : date.getMonth() - 1;
  return new Date(date.getFullYear(), month, day);
}

/**
 * The start of the next period (local midnight): when a paused service resumes.
 *
 * @param {Date|number} now A Date or epoch milliseconds.
 * @param {number} [resetDay=1] 1 to 28.
 * @returns {Date}
 */
export function periodEnd(now, resetDay = 1) {
  const start = periodStart(now, resetDay);
  return new Date(start.getFullYear(), start.getMonth() + 1, start.getDate());
}

/**
 * Totals of nothing: `cost` in US dollars, `unpriced` the calls with no price.
 *
 * @returns {object}
 */
const emptyTotals = () => ({
  calls: 0,
  cost: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  audioSeconds: 0,
  unpriced: 0
});

/**
 * Adds a row to totals.
 *
 * @param {object} totals Changed in place.
 * @param {import('../shared/types.js').LedgerRow} row The call.
 * @returns {void}
 */
function add(totals, row) {
  totals.calls++;
  totals.cost += row.cost || 0;
  totals.input += row.input || 0;
  totals.output += row.output || 0;
  totals.cacheRead += row.cacheRead || 0;
  totals.cacheWrite += row.cacheWrite || 0;
  totals.audioSeconds += row.audioSeconds || 0;
  if (row.priced === false) totals.unpriced++;
}

/**
 * Adds a row to the totals of its group.
 *
 * @param {Map<string, object>} map Totals by key.
 * @param {string} key The group's key.
 * @param {string} label Its name, used when the group is new.
 * @param {import('../shared/types.js').LedgerRow} row The call.
 * @returns {void}
 */
function group(map, key, label, row) {
  let entry = map.get(key);
  if (!entry) map.set(key, (entry = { key, label, ...emptyTotals() }));
  add(entry, row);
}

/**
 * A map's totals, highest cost first, then by key.
 *
 * @param {Map<string, object>} map Totals by key.
 * @returns {object[]}
 */
const byCost = map => [...map.values()].sort((a, b) => b.cost - a.cost || (a.key < b.key ? -1 : 1));

/**
 * Totals per service, with per course, lecture, step and model breakdowns inside each (arrays,
 * highest cost first). Rows with `at` in [from, to) are counted. A course is keyed by its id (or
 * name), a lecture by course plus lecture id (or title).
 *
 * @param {import('../shared/types.js').LedgerRow[]} rows The ledger.
 * @param {object} [window] The time window; either bound may be omitted.
 * @param {number} [window.from] Epoch milliseconds, included.
 * @param {number} [window.to] Epoch milliseconds, excluded.
 * @returns {{ from: number|undefined, to: number|undefined, providers: Record<string, object> }}
 */
export function summarize(rows, { from, to } = {}) {
  const result = { from, to, providers: {} };
  const maps = {};
  for (const provider of PROVIDERS) {
    result.providers[provider] = { ...emptyTotals() };
    maps[provider] = {
      course: new Map(),
      lecture: new Map(),
      step: new Map(),
      model: new Map()
    };
  }
  for (const row of rows || []) {
    if (from !== undefined && row.at < from) continue;
    if (to !== undefined && row.at >= to) continue;
    const provider = row.provider;
    if (!result.providers[provider]) {
      result.providers[provider] = { ...emptyTotals() };
      maps[provider] = { course: new Map(), lecture: new Map(), step: new Map(), model: new Map() };
    }
    const m = maps[provider];
    add(result.providers[provider], row);
    const courseKey = row.courseId || row.course || '',
      lectureKey = `${courseKey}\u0000${row.lectureId || row.lecture || ''}`;
    group(m.course, courseKey, row.course || courseKey, row);
    group(m.lecture, lectureKey, row.lecture || row.lectureId || '', row);
    group(m.step, row.step || '', row.step || '', row);
    group(m.model, row.model || '', row.model || '', row);
  }
  for (const [provider, m] of Object.entries(maps))
    Object.assign(result.providers[provider], {
      byCourse: byCost(m.course),
      byLecture: byCost(m.lecture),
      byStep: byCost(m.step),
      byModel: byCost(m.model)
    });
  return result;
}

/**
 * Where a service stands against its cap: `none` without a credit (so no cap), `ok` below 80% of
 * the cap, `warn` from 80%, `paused` from 100%. `percent` is spend as a share of the cap, not
 * clamped.
 *
 * @param {import('../shared/types.js').Settings} settings Holds the budgets.
 * @param {string} provider The AI service.
 * @param {number} spentUsd US dollars spent in the period.
 * @returns {{ state: 'none'|'ok'|'warn'|'paused', spent: number, cap: number, percent: number }}
 */
export function budgetState(settings, provider, spentUsd) {
  const spent = num(spentUsd),
    cap = capUsd(settings, provider);
  if (!(cap > 0)) return { state: 'none', spent, cap: 0, percent: 0 };
  const percent = (spent / cap) * 100;
  const state =
    spent >= cap - EPSILON ? 'paused' : percent >= WARN_PERCENT - EPSILON ? 'warn' : 'ok';
  return { state, spent, cap, percent };
}

/** The CSV export's header, in order. */
export const CSV_COLUMNS = Object.freeze([
  'time',
  'provider',
  'model',
  'step',
  'course',
  'courseId',
  'lecture',
  'lectureId',
  'input',
  'output',
  'cacheRead',
  'cacheWrite',
  'audioSeconds',
  'images',
  'costUsd',
  'priced'
]);

/**
 * One CSV cell. Text that starts with `=`, `+`, `-`, `@`, a tab or a CR would run as a formula in a
 * spreadsheet, so a leading apostrophe keeps it text. Applied to text only, so numbers are written
 * as they are.
 *
 * @param {unknown} value The field.
 * @returns {string} Quoted when it holds a comma, a quote or a line break.
 */
function cell(value) {
  let text = String(value ?? '');
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * One CSV row per call after a header row. RFC 4180: CRLF line ends, fields with commas, quotes or
 * line breaks quoted, quotes doubled.
 *
 * @param {import('../shared/types.js').LedgerRow[]} rows The ledger.
 * @returns {string}
 */
export function toCsv(rows) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const row of rows || []) {
    lines.push(
      [
        new Date(row.at).toISOString(),
        row.provider,
        row.model,
        row.step,
        row.course,
        row.courseId,
        row.lecture,
        row.lectureId,
        row.input ?? 0,
        row.output ?? 0,
        row.cacheRead ?? 0,
        row.cacheWrite ?? 0,
        row.audioSeconds ?? 0,
        row.images ?? 0,
        Number((row.cost || 0).toFixed(8)),
        row.priced === false ? 'false' : 'true'
      ]
        .map(cell)
        .join(',')
    );
  }
  return lines.join('\r\n') + '\r\n';
}

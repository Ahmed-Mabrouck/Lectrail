/**
 * @file The usage ledger (ledger.js): prices, budget periods, budget state and the CSV export.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, PRICE_DEFAULTS, settingsFrom } from '../../extension/shared/settings.js';
import {
  costOf,
  ledgerRow,
  periodStart,
  periodEnd,
  summarize,
  budgetState,
  toCsv,
  CSV_COLUMNS
} from '../../extension/ai/ledger.js';

const HAIKU = PRICE_DEFAULTS['claude-haiku-5-5'];
const SONNET = PRICE_DEFAULTS['claude-sonnet-5-5'];
const close = (actual, expected) =>
  assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} is not ${expected}`);
const withCredit = (provider, credit, extra = {}) =>
  settingsFrom({ budgets: { [provider]: { credit, ...extra } } });

test('costOf: tokens times rates per million, cached tokens priced separately', () => {
  const { cost, priced } = costOf(
    { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 300 },
    SONNET
  );
  assert.equal(priced, true);
  close(cost, (1000 * 2 + 500 * 10 + 2000 * 0.1 + 300 * 2.5) / 1e6);
});

test('costOf: OpenAI uncached input plus cached reads, no cache write fee', () => {
  const price = PRICE_DEFAULTS['gpt-6-sol'];
  const { cost } = costOf({ input: 1000, output: 100, cacheRead: 9000, cacheWrite: 0 }, price);
  close(cost, (1000 * 2 + 100 * 10 + 9000 * 0.2) / 1e6);
});

test('costOf: Haiku long tier applies at more than the threshold, not at it', () => {
  const at = costOf({ input: 100000, output: 1000 }, HAIKU);
  close(at.cost, (100000 * 0.1 + 1000 * 0.5) / 1e6);
  const above = costOf({ input: 100001, output: 1000 }, HAIKU);
  close(above.cost, (100001 * 0.5 + 1000 * 2.5) / 1e6);
});

test('costOf: the long tier counts cached tokens toward the prompt and scales their rates', () => {
  const { cost } = costOf({ input: 1000, output: 100, cacheRead: 99000, cacheWrite: 1001 }, HAIKU);
  // prompt = 101001 > 100000: long rates, cache read 0.1x and write 1.25x of 0.5
  close(cost, (1000 * 0.5 + 100 * 2.5 + 99000 * 0.05 + 1001 * 0.625) / 1e6);
  const short = costOf({ input: 1000, output: 100, cacheRead: 99000, cacheWrite: 0 }, HAIKU);
  close(short.cost, (1000 * 0.1 + 100 * 0.5 + 99000 * 0.01) / 1e6);
});

test('costOf: transcription is priced per audio minute', () => {
  const price = PRICE_DEFAULTS['gpt-4o-mini-transcribe'];
  close(costOf({ audioSeconds: 90 }, price).cost, 0.0045);
  close(costOf({ audioSeconds: 30 }, price).cost, 0.0015);
});

test('costOf: embeddings have input only; missing fields count as zero', () => {
  close(costOf({ input: 1_000_000 }, PRICE_DEFAULTS['text-embedding-3-small']).cost, 0.02);
  assert.deepEqual(costOf({}, SONNET), { cost: 0, priced: true });
});

test('costOf: an unpriced model costs nothing and says so', () => {
  assert.deepEqual(costOf({ input: 5e6, output: 5e6 }, undefined), { cost: 0, priced: false });
  assert.deepEqual(costOf({ input: 5e6 }, null), { cost: 0, priced: false });
});

test('costOf: garbage token counts do not produce NaN or negative costs', () => {
  const { cost } = costOf({ input: -5, output: 'x', cacheRead: NaN }, SONNET);
  assert.equal(cost, 0);
});

test('ledgerRow: computes the cost at write time from the price table', () => {
  const row = ledgerRow(
    {
      at: 1700000000000,
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      step: 'cleanup',
      course: 'Intro',
      courseId: 'c1',
      lecture: 'Hello',
      lectureId: 'l1',
      usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 }
    },
    PRICE_DEFAULTS
  );
  close(row.cost, (1000 * 2 + 500 * 10) / 1e6);
  assert.equal(row.priced, true);
  assert.equal(row.at, 1700000000000);
  assert.equal(row.audioSeconds, 0);
  assert.equal(row.step, 'cleanup');
  const unknown = ledgerRow({ provider: 'openai', model: 'mystery', usage: { input: 10 } }, {});
  assert.deepEqual([unknown.cost, unknown.priced], [0, false]);
  assert.equal(unknown.course, '');
});

test('ledgerRow: transcription takes audioSeconds from the argument', () => {
  const row = ledgerRow(
    {
      provider: 'openai',
      model: 'gpt-4o-mini-transcribe',
      step: 'transcription',
      audioSeconds: 60
    },
    PRICE_DEFAULTS
  );
  close(row.cost, 0.003);
  assert.equal(row.audioSeconds, 60);
});

const day = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min);

test('periodStart: reset day today starts at local midnight today', () => {
  assert.deepEqual(periodStart(day(2026, 3, 15, 13, 30), 15), day(2026, 3, 15));
  assert.deepEqual(periodStart(day(2026, 3, 15, 0, 0), 15), day(2026, 3, 15));
});

test('periodStart: reset day tomorrow belongs to last month, yesterday to this month', () => {
  assert.deepEqual(periodStart(day(2026, 3, 14, 23, 59), 15), day(2026, 2, 15));
  assert.deepEqual(periodStart(day(2026, 3, 16, 8), 15), day(2026, 3, 15));
});

test('periodStart: end of month and the default reset day', () => {
  assert.deepEqual(periodStart(day(2026, 1, 31, 12), 1), day(2026, 1, 1));
  assert.deepEqual(periodStart(day(2026, 4, 30, 23, 59), 28), day(2026, 4, 28));
  assert.deepEqual(periodStart(day(2026, 4, 27), 28), day(2026, 3, 28));
});

test('periodStart: a 28th reset in February, including a leap year', () => {
  assert.deepEqual(periodStart(day(2026, 2, 28), 28), day(2026, 2, 28));
  assert.deepEqual(periodStart(day(2026, 2, 27), 28), day(2026, 1, 28));
  assert.deepEqual(periodStart(day(2028, 2, 29), 28), day(2028, 2, 28));
  assert.deepEqual(periodStart(day(2026, 3, 1), 28), day(2026, 2, 28));
});

test('periodStart: crosses the year boundary', () => {
  assert.deepEqual(periodStart(day(2027, 1, 10), 15), day(2026, 12, 15));
  assert.deepEqual(periodStart(day(2026, 12, 31, 23, 59), 15), day(2026, 12, 15));
  assert.deepEqual(periodStart(day(2027, 1, 1), 1), day(2027, 1, 1));
});

test('periodStart: accepts epoch milliseconds and clamps a bad reset day', () => {
  assert.deepEqual(periodStart(day(2026, 3, 15, 9).getTime(), 10), day(2026, 3, 10));
  assert.deepEqual(periodStart(day(2026, 3, 15), 31), day(2026, 2, 28));
  assert.deepEqual(periodStart(day(2026, 3, 15), 0), day(2026, 3, 1));
});

test('periodEnd: the next reset, across month and year ends', () => {
  assert.deepEqual(periodEnd(day(2026, 3, 15), 15), day(2026, 4, 15));
  assert.deepEqual(periodEnd(day(2026, 12, 20), 15), day(2027, 1, 15));
  assert.deepEqual(periodEnd(day(2026, 2, 10), 28), day(2026, 2, 28));
});

const mk = (provider, model, step, course, lecture, cost, extra = {}) => ({
  at: 1000,
  provider,
  model,
  step,
  course,
  courseId: course.toLowerCase(),
  lecture,
  lectureId: lecture.toLowerCase(),
  input: 100,
  output: 10,
  cacheRead: 0,
  cacheWrite: 0,
  audioSeconds: 0,
  cost,
  priced: true,
  ...extra
});

test('summarize: totals per provider with course, lecture, step and model breakdowns', () => {
  const rows = [
    mk('claude', 'claude-haiku-5-5', 'draft', 'Intro', 'One', 0.5),
    mk('claude', 'claude-sonnet-5-5', 'cleanup', 'Intro', 'One', 1.5),
    mk('claude', 'claude-haiku-5-5', 'draft', 'Intro', 'Two', 0.25),
    mk('claude', 'claude-haiku-5-5', 'draft', 'Other', 'One', 0.25, { priced: false }),
    mk('openai', 'gpt-6-luna', 'draft', 'Intro', 'One', 0.1)
  ];
  const { providers } = summarize(rows);
  const claude = providers.claude;
  close(claude.cost, 2.5);
  assert.equal(claude.calls, 4);
  assert.equal(claude.input, 400);
  assert.equal(claude.unpriced, 1);
  assert.deepEqual(
    claude.byCourse.map(c => [c.key, c.cost]),
    [
      ['intro', 2.25],
      ['other', 0.25]
    ]
  );
  // "One" in different courses stays separate
  assert.equal(claude.byLecture.length, 3);
  assert.equal(claude.byLecture[0].label, 'One');
  close(claude.byLecture[0].cost, 2);
  assert.deepEqual(
    claude.byStep.map(s => [s.key, s.calls]),
    [
      ['cleanup', 1],
      ['draft', 3]
    ]
  );
  assert.deepEqual(
    claude.byModel.map(m => m.key),
    ['claude-sonnet-5-5', 'claude-haiku-5-5']
  );
  close(providers.openai.cost, 0.1);
  assert.equal(providers.openai.byModel[0].key, 'gpt-6-luna');
});

test('summarize: range is from inclusive, to exclusive; both providers always present', () => {
  const rows = [1, 2, 3].map(at => mk('claude', 'm', 'draft', 'C', 'L', 1, { at }));
  assert.equal(summarize(rows, { from: 2, to: 3 }).providers.claude.calls, 1);
  assert.equal(summarize(rows, { from: 2 }).providers.claude.calls, 2);
  assert.equal(summarize(rows, { to: 3 }).providers.claude.calls, 2);
  const empty = summarize([]);
  assert.equal(empty.providers.openai.calls, 0);
  assert.deepEqual(empty.providers.openai.byCourse, []);
});

test('budgetState: no credit means no cap and never pauses', () => {
  assert.deepEqual(budgetState(DEFAULTS, 'claude', 1e6), {
    state: 'none',
    spent: 1e6,
    cap: 0,
    percent: 0
  });
});

test('budgetState: 79%, 80%, 99.99% and 100% of the cap', () => {
  // credit 100 at 95% leaves a cap of 95
  const s = withCredit('claude', 100);
  const at = percent => budgetState(s, 'claude', (95 * percent) / 100);
  assert.equal(at(0).state, 'ok');
  assert.equal(at(79).state, 'ok');
  assert.equal(at(79.99).state, 'ok');
  assert.equal(at(80).state, 'warn');
  assert.equal(at(99.99).state, 'warn');
  assert.equal(at(100).state, 'paused');
  assert.equal(at(250).state, 'paused');
  const state = budgetState(s, 'claude', 95);
  assert.equal(state.cap, 95);
  assert.equal(state.percent, 100);
});

test('budgetState: an exact 80% in a clean cap warns, and providers are independent', () => {
  const s = settingsFrom({
    budgets: { claude: { credit: 100, capPercent: 100 }, openai: { credit: 10, capPercent: 100 } }
  });
  assert.equal(budgetState(s, 'claude', 80).state, 'warn');
  assert.equal(budgetState(s, 'claude', 79.999).state, 'ok');
  assert.equal(budgetState(s, 'openai', 80).state, 'paused');
  assert.throws(() => budgetState(s, 'gemini', 1), /provider/);
});

test('toCsv: header plus one row per call', () => {
  const rows = [
    ledgerRow(
      {
        at: Date.UTC(2026, 0, 2, 3, 4, 5),
        provider: 'claude',
        model: 'claude-sonnet-5-5',
        step: 'cleanup',
        course: 'Intro',
        courseId: 'c1',
        lecture: 'One',
        lectureId: 'l1',
        usage: { input: 1000, output: 500, cacheRead: 7, cacheWrite: 3 }
      },
      PRICE_DEFAULTS
    ),
    ledgerRow({ provider: 'openai', model: 'unknown', step: 'draft' }, {})
  ];
  const lines = toCsv(rows).split('\r\n');
  assert.equal(lines.at(-1), '');
  assert.equal(lines.length, 4);
  assert.equal(lines[0], CSV_COLUMNS.join(','));
  assert.equal(lines[1].split(',').length, CSV_COLUMNS.length);
  assert.ok(
    lines[1].startsWith(
      '2026-01-02T03:04:05.000Z,claude,claude-sonnet-5-5,cleanup,Intro,c1,One,l1,1000,500,7,3,0,'
    )
  );
  assert.ok(lines[1].endsWith(',true'));
  assert.ok(lines[2].endsWith(',0,false'));
  assert.equal(toCsv([]), CSV_COLUMNS.join(',') + '\r\n');
});

test('toCsv: RFC 4180 quoting of commas, quotes and line breaks', () => {
  const row = ledgerRow(
    { provider: 'claude', course: 'A, "B"', lecture: 'line\nbreak', model: 'm' },
    {}
  );
  const csv = toCsv([row]);
  assert.ok(csv.includes('"A, ""B"""'));
  assert.ok(csv.includes('"line\nbreak"'));
});

test('toCsv: neutralizes spreadsheet formulas in text cells only', () => {
  for (const evil of ['=1+1', '+SUM(A1)', '-2+3', '@cmd', '\tx']) {
    const csv = toCsv([ledgerRow({ provider: 'claude', model: 'm', lecture: evil }, {})]);
    const cells = csv.split('\r\n')[1];
    assert.ok(cells.includes(`'${evil}`), evil);
  }
  // a formula that also needs quoting is neutralized first, then quoted
  const both = toCsv([ledgerRow({ provider: 'claude', lecture: '=A1,B1' }, {})]);
  assert.ok(both.includes('"\'=A1,B1"'));
  // numbers and ordinary text are untouched
  const plain = toCsv([ledgerRow({ provider: 'claude', lecture: 'Hello' }, {})]);
  assert.ok(plain.includes(',Hello,'));
  assert.ok(!plain.includes("'"));
});

test('a price entry with no positive rate is unpriced, not free', () => {
  for (const price of [{}, { input: 0, output: 0 }, { input: '', output: null }])
    assert.deepEqual(costOf({ input: 1000, output: 1000 }, price), { cost: 0, priced: false });
  assert.equal(costOf({ input: 1e6 }, { input: 0.5, output: 0 }).priced, true);
});

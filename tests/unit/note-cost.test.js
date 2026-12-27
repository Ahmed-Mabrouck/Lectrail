/**
 * @file The expected cost (note-cost.js) follows every preference that changes it, stays close to
 * what real videos cost, and names a model without a price. The ledger's own figure too.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  costLine,
  estimateHourly,
  estimateRedraft,
  ledgerHourly,
  screenshotsPerHour
} from '../../extension/ai/note-cost.js';
import { DEFAULTS, settingsFrom } from '../../extension/shared/settings.js';

/**
 * What 12 screen recordings cost with Interval notes every 2 minutes, Comprehensive, and the
 * cleanup pass: seconds, characters of speech, screenshots, dollars for the notes, dollars for one
 * cleanup.
 */
const REAL = [
    [2836, 48541, 131, 0.0432, 0.0786],
    [2627, 42301, 116, 0.0362, 0.0962],
    [1314, 19836, 73, 0.0187, 0.0564],
    [1186, 19359, 41, 0.0145, 0.034],
    [2378, 38039, 82, 0.0279, 0.0555],
    [4659, 60582, 191, 0.0668, 0.146],
    [2930, 48188, 114, 0.0344, 0.0807],
    [2788, 48619, 182, 0.0534, 0.0951],
    [2795, 48083, 142, 0.0519, 0.0839],
    [2445, 40500, 132, 0.0356, 0.0676],
    [3089, 49779, 155, 0.0483, 0.0912],
    [3087, 45590, 170, 0.0563, 0.0887]
  ],
  STRONG = 'claude-sonnet-5-5',
  /** Settings with some of them changed. */
  choose = changes => settingsFrom({ ...DEFAULTS, noteMode: 'interval', ...changes }),
  /** What an hour costs with them, watched in the browser. */
  hour = changes => estimateHourly(choose(changes), { live: true }).usd,
  /** Claude's models with some of them changed. */
  models = changes => ({
    models: { ...DEFAULTS.models, claude: { ...DEFAULTS.models.claude, ...changes } }
  });

test('it is close to what real videos cost', () => {
  const settings = choose({ noteInterval: 2, detail: 'comprehensive', cleanupPass: true });
  let expected = 0,
    real = 0;
  for (const [seconds, cueChars, frames, notes, cleanup] of REAL) {
    const { usd } = estimateRedraft(settings, { seconds, cueChars, frames });
    assert.ok(Math.abs(usd / (notes + cleanup) - 1) < 0.25, `${seconds} s: ${usd}`);
    expected += usd;
    real += notes + cleanup;
  }
  assert.ok(Math.abs(expected / real - 1) < 0.05, `${expected} for ${real}`);
  // An hour's figure is made for any video, so it is only near the average of these.
  const hours = REAL.reduce((sum, [seconds]) => sum + seconds, 0) / 3600;
  assert.ok(Math.abs(estimateHourly(settings).usd / (real / hours) - 1) < 0.1);
});

test('an hour watched with the default preferences on Claude', () => {
  for (const [noteMode, plain, tidied] of [
    ['interval', 0.058, 0.15],
    ['hybrid', 0.079, 0.169],
    ['realtime', 0.081, 0.169]
  ]) {
    assert.equal(Number(hour({ noteMode }).toFixed(3)), plain, noteMode);
    assert.equal(Number(hour({ noteMode, cleanupPass: true }).toFixed(3)), tidied, noteMode);
  }
  assert.equal(hour({ noteMode: 'off' }), 0);
});

test('every preference that changes the cost moves the estimate the right way', () => {
  const realtime = changes => ({ noteMode: 'realtime', ...changes }),
    dearer = [
      [{ noteInterval: 10 }, { noteInterval: 1 }],
      [{ detail: 'concise' }, { detail: 'detailed' }],
      [{ detail: 'detailed' }, { detail: 'comprehensive' }],
      [{ cleanupPass: false }, { cleanupPass: true }],
      [{ screenshots: 'off' }, { screenshots: 'changes' }],
      [{ screenshots: 'manual' }, { screenshots: 'changes' }],
      [{ screenshotGap: 60 }, { screenshotGap: 20 }],
      [{ screenshotCap: 1 }, { screenshotCap: 3 }],
      [realtime({ realtimeSeconds: 120 }), realtime({ realtimeSeconds: 20 })],
      [{ extraInstructions: '' }, { extraInstructions: 'Keep the terms in English. '.repeat(40) }],
      [{ screenshotPolicy: 'Code.' }, { screenshotPolicy: 'Keep every diagram. '.repeat(40) }],
      [{ noteMode: 'interval' }, { noteMode: 'hybrid' }],
      [{ noteMode: 'hybrid' }, { noteMode: 'realtime' }],
      [{}, models({ interval: STRONG })],
      [realtime(), realtime(models({ draft: STRONG }))],
      [{ noteMode: 'hybrid' }, { noteMode: 'hybrid', ...models({ interval: STRONG }) }],
      [{ cleanupPass: true, ...models({ cleanup: 'claude-haiku-5-5' }) }, { cleanupPass: true }]
    ];
  for (const [less, more] of dearer)
    assert.ok(hour(less) < hour(more), `${JSON.stringify(less)} < ${JSON.stringify(more)}`);
  assert.notEqual(hour({ provider: 'openai' }), hour({ provider: 'claude' }));
  // A model that no step of the mode uses changes nothing.
  assert.equal(
    hour(models({ draft: STRONG, cleanup: STRONG, escalation: STRONG, tutor: STRONG })),
    hour({})
  );
  assert.equal(hour(realtime(models({ interval: STRONG }))), hour(realtime()));
});

test('the instructions are paid for again when the calls are five minutes apart', () => {
  const cost = (noteInterval, live) => estimateHourly(choose({ noteInterval }), { live }).usd;
  assert.ok(cost(5, true) > cost(5, false));
  assert.equal(cost(4, true), cost(4, false));
  // Drafts are seconds apart, however far apart Hybrid's rewrites are.
  const drafts = choose({ noteMode: 'realtime', noteInterval: 15 });
  assert.equal(estimateHourly(drafts, { live: true }).usd, estimateHourly(drafts).usd);
  // A lecture about to be watched is live too; a redraft isn't.
  const lesson = { seconds: 3000, cueChars: 40000, frames: 90 };
  assert.ok(
    estimateRedraft(choose({}), { ...lesson, live: true }).usd >
      estimateRedraft(choose({}), lesson).usd
  );
});

test('Hybrid is never put above Real-time', () => {
  let held = 0;
  for (const noteInterval of [1, 2, 5, 10, 15])
    for (const realtimeSeconds of [20, 45, 120])
      for (const detail of ['concise', 'detailed', 'comprehensive'])
        for (const screenshots of ['off', 'changes'])
          for (const interval of ['claude-haiku-5-5', STRONG])
            for (const live of [true, false]) {
              const chosen = {
                  noteInterval,
                  realtimeSeconds,
                  detail,
                  screenshots,
                  ...models({ interval })
                },
                cost = noteMode => estimateHourly(choose({ ...chosen, noteMode }), { live }).usd;
              assert.ok(cost('hybrid') <= cost('realtime'), JSON.stringify(chosen));
              held += cost('hybrid') === cost('realtime');
            }
  assert.ok(held > 0);
  // Then it makes Real-time's calls, and no rewrite.
  const lesson = { seconds: 3000, cueChars: 40000, frames: 90 },
    dear = { ...models({ interval: STRONG }) };
  assert.deepEqual(
    { ...estimateRedraft(choose({ noteMode: 'hybrid', ...dear }), lesson), mode: '' },
    { ...estimateRedraft(choose({ noteMode: 'realtime', ...dear }), lesson), mode: '' }
  );
});

test('code escalation adds a figure for an hour of coding, on both services', () => {
  for (const provider of ['claude', 'openai'])
    for (const noteMode of ['realtime', 'hybrid', 'interval']) {
      const plain = estimateHourly(choose({ provider, noteMode })),
        on = estimateHourly(choose({ provider, noteMode, codeEscalation: true }));
      assert.equal(plain.code, undefined);
      assert.equal(on.usd, plain.usd);
      assert.ok(on.code > 5 * on.usd, `${provider} ${noteMode} ${on.code}`);
    }
  const escalated = escalation =>
    estimateHourly(choose({ codeEscalation: true, ...models({ escalation }) }));
  assert.match(
    costLine({ estimate: escalated(STRONG) }),
    /^About \$0\.0\d\d per hour of video, or about \$1\.\d\d per hour of coding on screen \(estimate\)\.$/
  );
  // The same model for code: nothing extra to say. No price for it: no guess.
  assert.doesNotMatch(costLine({ estimate: escalated('claude-haiku-5-5') }), /coding/);
  assert.deepEqual(escalated('claude-new').missing, ['claude-new']);
  // Without screenshots nothing is read from the screen, so nothing goes to that model.
  const blind = estimateHourly(choose({ codeEscalation: true, screenshots: 'off' }));
  assert.equal(blind.code, blind.usd);
});

test('a price typed in the table counts, and a model without one is named', () => {
  const { prices } = DEFAULTS,
    model = 'claude-haiku-5-5',
    twice = Object.fromEntries(
      Object.entries(prices[model]).map(([field, rate]) => [
        field,
        field === 'longInputThreshold' ? rate : rate * 2
      ])
    );
  assert.ok(Math.abs(hour({ prices: { ...prices, [model]: twice } }) / hour({}) - 2) < 1e-9);
  const both = models({ draft: 'claude-new', interval: 'claude-newer' }),
    estimate = estimateHourly(choose({ noteMode: 'hybrid', ...both }));
  assert.deepEqual(estimate.missing, ['claude-new', 'claude-newer']);
  assert.match(costLine({ estimate }), /^No price is set for claude-new, claude-newer\./);
  assert.doesNotMatch(costLine({ estimate }), /\$/);
});

test('an hour without captions adds its transcription, when Lectrail transcribes', () => {
  const line = changes => costLine({ estimate: estimateHourly(choose(changes)) }),
    said = /An hour without captions adds \$0\.180 for transcription\./;
  for (const provider of ['claude', 'openai']) assert.match(line({ audio: true, provider }), said);
  assert.doesNotMatch(line({}), /captions/);
  // With notes off nothing is transcribed either.
  assert.doesNotMatch(line({ audio: true, noteMode: 'off' }), /captions/);
  // Priced by the chosen model, by the minute. A price per token doesn't make it free.
  const other = prices => ({
    audio: true,
    models: {
      ...DEFAULTS.models,
      openai: { ...DEFAULTS.models.openai, transcription: 'whisper-new' }
    },
    prices: { ...DEFAULTS.prices, ...prices }
  });
  assert.match(line(other({ 'whisper-new': { perMinute: 0.006 } })), /adds \$0\.360/);
  for (const prices of [{}, { 'whisper-new': { input: 2 } }])
    assert.match(line(other(prices)), /No price per minute is set for whisper-new/);
});

test('the screenshots an hour are those the capture rules keep', () => {
  // Gap, limit per minute, and what the rules (live.js) kept in an hour of four recordings.
  for (const [screenshotGap, screenshotCap, kept] of [
    [8, 6, 179],
    [0, 30, 216],
    [15, 6, 143],
    [30, 6, 98],
    [60, 6, 68],
    [8, 1, 51],
    [8, 3, 128],
    [20, 2, 90]
  ]) {
    const count = screenshotsPerHour({ screenshots: 'changes', screenshotGap, screenshotCap });
    assert.ok(Math.abs(count / kept - 1) < 0.08, `${screenshotGap}, ${screenshotCap}: ${count}`);
  }
  for (const screenshots of ['off', 'manual'])
    assert.equal(screenshotsPerHour(choose({ screenshots })), 0);
});

test('the line says what a choice changes, and what was really paid', () => {
  const saved = estimateHourly(choose({}), { live: true }),
    estimate = estimateHourly(choose({ cleanupPass: true }), { live: true }),
    off = estimateHourly(choose({ noteMode: 'off' })),
    ledger = { usd: 0.1634, hours: 6.59 };
  assert.equal(costLine({ estimate: saved }), 'About $0.058 per hour of video (estimate).');
  assert.equal(costLine({ estimate: saved, saved }), costLine({ estimate: saved }));
  assert.equal(
    costLine({ estimate, saved, ledger }),
    'About $0.150 per hour of video (estimate). With your saved preferences: $0.058. Your 6.6 hours in this mode so far: $0.163 per hour.'
  );
  // Off is a choice too, saved or not.
  assert.equal(
    costLine({ estimate: off, saved, ledger }),
    'No AI service is called, so there is no AI cost. With your saved preferences: $0.058.'
  );
  assert.equal(
    costLine({ estimate: saved, saved: off }),
    'About $0.058 per hour of video (estimate). With your saved preferences: no AI cost.'
  );
  assert.equal(
    costLine({ estimate: off, saved: off }),
    'No AI service is called, so there is no AI cost.'
  );
});

test('the real cost comes from the ledger once it holds an hour of that mode', () => {
  // The play clock is in ms of video, as the engine counts it (live.js advancePlayClock).
  const lectures = [
    { id: 'a', lessonId: 'la', noteMode: 'hybrid', playClock: 1_800_000 },
    { id: 'b', lessonId: 'lb', noteMode: 'hybrid', playClock: 1_800_000 },
    { id: 'c', lessonId: 'lc', noteMode: 'interval', playClock: 7_200_000 }
  ];
  const row = (lectureId, cost, extra = {}) => ({
    provider: 'claude',
    step: 'draft',
    lectureId,
    cost,
    ...extra
  });
  const rows = [row('la', 0.01), row('lb', 0.03), row('lb', 0.5, { step: 'tutor' }), row('lc', 9)];
  const hybrid = { mode: 'hybrid', provider: 'claude' };
  // Half an hour is not enough.
  assert.equal(ledgerHourly(rows, lectures.slice(0, 1), hybrid), null);
  // One hour of Hybrid on Claude is $0.04: the tutor's cost, other modes and services don't count.
  const real = ledgerHourly(rows, lectures, hybrid);
  assert.equal(real.hours, 1);
  assert.equal(Math.round(real.usd * 100) / 100, 0.04);
  assert.equal(ledgerHourly(rows, lectures, { ...hybrid, provider: 'openai' }), null);
});

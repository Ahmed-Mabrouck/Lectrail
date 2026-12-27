/**
 * @file Hybrid note mode (hybrid.js): real-time drafts plus a rewrite of each
 * stretch by reference, behind a cost guard. The fixture lectures are played with their recorded
 * answers, through the real trigger, guard, validation and merge, and replayed on both services
 * with no network.
 * Run with UPDATE_GOLDEN=1 after a deliberate change to the seminar's Hybrid note.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { generate } from '../../extension/ai/providers.js';
import { createReplayFetch } from '../../extension/ai/replay.js';
import {
  LEAN_NOTE_INSTRUCTIONS,
  LIMITS,
  NOTE_INSTRUCTIONS,
  NOTE_MAX_TOKENS,
  inferenceInput,
  notePrompt,
  resultSchema,
  sectionReach,
  validateGenerated
} from '../../extension/ai/inference.js';
import {
  REWRITE_INSTRUCTIONS,
  REWRITE_MAX_TOKENS,
  applyNoteDraft,
  applyRewrite,
  closeWindow,
  draftSectionIds,
  draftSaving,
  hybridInput,
  linesOf,
  planDraft,
  rewriteCost,
  rewriteDue,
  rewriteInput,
  rewritePrompt,
  rewriteSchema,
  rewriteWindow,
  windowOf
} from '../../extension/ai/hybrid.js';
import { applyCleanup } from '../../extension/ai/cleanup.js';
import { noteStep } from '../../extension/ai/escalation.js';
import { costOf } from '../../extension/ai/ledger.js';
import { DEFAULTS } from '../../extension/shared/settings.js';
import { noteCoverage, renderLesson, validateResult } from '../../extension/notes/core.js';
import { aiView } from '../../extension/library/study.js';
import { fileStore } from '../support/replay-store.mjs';
import {
  KEYS,
  LECTURE_MODELS,
  SCENARIOS,
  hybridScenario,
  lectureScenario,
  rewriteScenario
} from '../support/provider-scenarios.mjs';
import {
  LECTURES,
  LONG_LECTURES,
  applyStep,
  cleanupRequest,
  forcedRewrite,
  lectureSettings,
  lectureSteps,
  lectureSession,
  loadLecture,
  playMode,
  playRecorded,
  standInAnswer
} from '../support/lecture-scenarios.mjs';

const golden = name => new URL(`../fixtures/golden/${name}.md`, import.meta.url);

let networkCalls = 0;
const realFetch = globalThis.fetch;
test.beforeEach(() => {
  networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls++;
    throw Error('Network access is not allowed in Hybrid tests.');
  };
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
  assert.equal(networkCalls, 0, 'a test reached the network');
});

// Characters a step sends and receives, as the harness counts them.
const charsOf = step => {
  const prompt = step.kind === 'rewrite' ? rewritePrompt(step.input) : notePrompt(step.input);
  return prompt.system.length + prompt.text.length + JSON.stringify(step.answer).length;
};
const totalOf = steps => steps.reduce((n, step) => n + charsOf(step), 0);

/* ----------------------------------- Lean drafts ----------------------------------- */

test('Real-time keeps its instructions and schema; a lean draft drops only the summary and question', () => {
  assert.ok(LEAN_NOTE_INSTRUCTIONS.length < NOTE_INSTRUCTIONS.length);
  assert.doesNotMatch(LEAN_NOTE_INSTRUCTIONS, /^- (?:summary|questions):/m);
  assert.match(NOTE_INSTRUCTIONS, /^- summary:/m);
  // Every other line of the instructions is kept, byte for byte.
  const kept = NOTE_INSTRUCTIONS.split('\n').filter(
    line =>
      !/^- (?:summary|questions):|^- previous holds|^Summary, questions and doubts$/.test(line)
  );
  for (const line of kept) assert.ok(LEAN_NOTE_INSTRUCTIONS.includes(line), line);
  assert.deepEqual(Object.keys(resultSchema().properties), [
    'sections',
    'screenshots',
    'skipped',
    'summary',
    'questions',
    'uncertainties'
  ]);
  assert.deepEqual(Object.keys(resultSchema({ lean: true }).properties), [
    'sections',
    'screenshots',
    'skipped',
    'uncertainties'
  ]);
  // The same earlier notes as Real-time, less the summary and the questions.
  const { session } = playRecorded(loadLecture('dictionaries'));
  session.cues.push({ id: 'late', start: 290, end: 295, text: 'One more point.' });
  const full = inferenceInput(session, {}, []),
    lean = inferenceInput(session, {}, [], { lean: true });
  assert.deepEqual(Object.keys(full.previous), [
    'summary',
    'sections',
    'latestSectionId',
    'images',
    'questions',
    'uncertainties'
  ]);
  assert.deepEqual(lean.previous, {
    sections: full.previous.sections,
    latestSectionId: full.previous.latestSectionId,
    images: full.previous.images,
    uncertainties: full.previous.uncertainties
  });
  const prompt = notePrompt(lean);
  assert.equal(prompt.system, LEAN_NOTE_INSTRUCTIONS);
  assert.deepEqual(prompt.schema, resultSchema({ lean: true }));
  // It saves more than the summary a full draft would write, at the draft model's price.
  const perCharacter = draftSaving(session, settings(), full) / (session.result.summary.length + 1);
  assert.ok(perCharacter > DEFAULTS.prices['claude-haiku-5-5'].input / 4e6);
});

test('a lean draft never sets the summary or a question, even if it sends them', () => {
  const lecture = loadLecture('intro'),
    session = lectureSession(lecture);
  const [step] = lectureSteps(lecture, { session });
  const input = hybridInput(step.input, { lean: true, savingUsd: 0.001 }, 47000);
  const answer = { ...lecture.answers[0], questions: ['Why?'] };
  const fields = applyNoteDraft(session, input, answer);
  assert.equal(fields.result.summary, '');
  assert.deepEqual(fields.result.questions, []);
  assert.equal(validateGenerated(answer, input, session).summary, '');
  // The stretch records the draft: its sections, what it saved, the pace.
  assert.deepEqual(fields.hybrid.sectionIds, ['s1', 's2', 's3']);
  assert.equal(fields.hybrid.savedUsd, 0.001);
  assert.equal(fields.hybrid.lean, 1);
  assert.equal(fields.hybrid.from, 47000);
});

/* ----------------------------------- Cost guard ------------------------------------ */

for (const name of LECTURES)
  test(`Hybrid sends no more than Real-time on the ${name} lecture`, () => {
    const lecture = loadLecture(name),
      realtime = playMode(lecture, 'realtime'),
      hybrid = playMode(lecture, 'hybrid');
    assert.ok(totalOf(hybrid.steps) <= totalOf(realtime.steps));
    // Too short for a rewrite to pay: the guard leaves it exactly as Real-time.
    assert.deepEqual(
      hybrid.steps.map(step => [step.kind, !!step.input.lean]),
      realtime.steps.map(() => ['draft', false])
    );
    assert.equal(renderLesson(hybrid.session), renderLesson(realtime.session));
  });

test('on the 20-minute lecture, rewrites pay for themselves and Hybrid sends less', () => {
  const lecture = loadLecture('seminar'),
    realtime = playMode(lecture, 'realtime'),
    hybrid = playMode(lecture, 'hybrid');
  assert.ok(totalOf(hybrid.steps) < totalOf(realtime.steps));
  const rewrites = hybrid.steps.filter(step => step.kind === 'rewrite');
  assert.equal(rewrites.length, 3);
  // The first stretch never commits (its summary is still short), so it stays Real-time.
  assert.ok(hybrid.steps.slice(0, 7).every(step => step.kind === 'draft' && !step.input.lean));
  // Each rewrite costs less than its stretch's lean drafts saved, counted afterwards.
  let saved = 0;
  hybrid.steps.forEach((step, i) => {
    if (step.kind === 'draft' && step.input.lean) {
      const twin = realtime.steps[step.index];
      saved += charsOf(twin) - charsOf(step);
    }
    if (step.kind === 'rewrite') {
      assert.ok(charsOf(step) < saved, `rewrite ${step.index + 1} at step ${i}`);
      saved = 0;
    }
  });
  // Nothing is lost: every cue is cited or skipped, and only the talking heads go unused.
  for (const { session } of [realtime, hybrid]) {
    assert.equal(noteCoverage(session).percent, 100);
    assert.deepEqual([session.carriedCueIds.length, session.uncoveredCueIds.length], [0, 0]);
  }
  assert.deepEqual(hybrid.session.unusedFrameIds, realtime.session.unusedFrameIds);
  assert.equal(hybrid.session.result.questions.length, realtime.session.result.questions.length);
  // The clarification moved into the section it belongs to, and its restated line went.
  const parser = hybrid.session.result.sections.find(s => /argparse/.test(s.heading));
  assert.match(parser.body, /Each subparser can take its own `help` text/);
  assert.doesNotMatch(parser.body, /^- `argparse` writes a help message for free\.$/m);
  assert.equal(hybrid.session.repeatsDropped, 1);
  assert.ok(
    !hybrid.session.result.sections.some(s => s.heading === 'Help text for each subcommand')
  );
});

const settings = (extra = {}) => ({
  ...lectureSettings(loadLecture('seminar'), 'hybrid'),
  ...extra
});

test('a stretch commits to a rewrite only when its lean drafts are projected to pay', () => {
  // Early in a lecture the summary is short: a draft saves little, and the stretch stays full.
  const lecture = loadLecture('seminar'),
    session = lectureSession(lecture),
    steps = lectureSteps(lecture, { session, mode: 'hybrid' });
  const first = steps.next().value;
  assert.equal(first.input.lean, undefined);
  assert.equal(session.hybrid.committed, false);
  // A stretch that never committed closes without a rewrite, and nothing catches up.
  session.hybrid = { ...windowOf(session), from: 0, drafts: 1 };
  assert.equal(rewriteDue(session, settings(), { now: 300000 }), 'close');
  assert.equal(closeWindow(session).catchUp, false);
  // Not before its interval, unless the lecture was left.
  assert.equal(rewriteDue(session, settings(), { now: 299000 }), null);
  assert.equal(rewriteDue(session, settings(), { now: 1000, ended: true }), 'close');
});

test('a committed stretch rewrites when it pays, else closes and the next draft catches up', () => {
  const lecture = loadLecture('seminar'),
    { session } = playRecorded(lecture);
  const ids = session.result.sections.slice(-3).map(s => s.id);
  session.hybrid = {
    ...windowOf(session),
    from: 0,
    committed: true,
    lean: 3,
    drafts: 26,
    firstAt: 47000,
    sectionIds: ids
  };
  const cost = rewriteCost(session, settings(), 0);
  assert.equal(
    rewriteDue({ ...session, hybrid: { ...session.hybrid, savedUsd: cost } }, settings(), {
      now: 300000
    }),
    'rewrite'
  );
  const short = { ...session, hybrid: { ...session.hybrid, savedUsd: cost * 0.999 } };
  assert.equal(rewriteDue(short, settings(), { now: 300000 }), 'close');
  assert.equal(closeWindow(short).catchUp, true);
  // The lecture's end always gets the rewrite: its closing draft already checked that it pays.
  assert.equal(rewriteDue(short, settings(), { now: 1000, ended: true }), 'rewrite');
  // Real-time again: an open stretch just closes.
  assert.equal(rewriteDue(session, settings({ noteMode: 'realtime' }), { now: 1000 }), 'close');
  // The next draft after a catch-up is full, and a full draft ends the catch-up.
  session.cues.push({ id: 'late', start: 1199, end: 1200, text: 'And one more thing.' });
  const input = inferenceInput(session, lecture.settings, []),
    caught = { ...session, hybrid: closeWindow(short) },
    plan = planDraft(caught, settings(), input, { now: 1200000 });
  assert.equal(plan.lean, false);
  const after = applyNoteDraft(caught, hybridInput(input, plan, 1200000), {
    sections: [],
    screenshots: [],
    skipped: ['late'],
    summary: 'A summary.',
    questions: [],
    uncertainties: []
  });
  assert.equal(after.hybrid.catchUp, false);
});

test('the draft that closes a committed stretch is lean only if the stretch has paid', () => {
  const lecture = loadLecture('seminar'),
    { session } = playRecorded(lecture);
  session.cues.push({ id: 'late', start: 1199, end: 1200, text: 'And one more thing.' });
  const input = inferenceInput(session, lecture.settings, []),
    base = {
      ...windowOf(session),
      from: 900000,
      committed: true,
      lean: 4,
      drafts: 26,
      firstAt: 47000,
      sectionIds: session.result.sections.slice(-2).map(s => s.id)
    };
  const unpaid = planDraft({ ...session, hybrid: { ...base, savedUsd: 0 } }, settings(), input, {
    now: 1199000,
    left: true
  });
  assert.equal(unpaid.lean, false);
  assert.equal(unpaid.hybrid.committed, false, 'it writes the summary itself; no rewrite');
  const paid = planDraft({ ...session, hybrid: { ...base, savedUsd: 1 } }, settings(), input, {
    now: 1199000,
    left: true
  });
  assert.equal(paid.lean, true);
  assert.ok(paid.savingUsd > 0);
  // In mid-stretch a committed stretch's drafts are lean.
  const middle = planDraft({ ...session, hybrid: { ...base, savedUsd: 0 } }, settings(), input, {
    now: 1000000
  });
  assert.equal(middle.lean, true);
});

const HAIKU = 'claude-haiku-5-5',
  SONNET = 'claude-sonnet-5-5',
  /** Claude's models for the drafts and the rewrites. */
  models = (draft, interval) => ({
    models: { ...DEFAULTS.models, claude: { ...DEFAULTS.models.claude, draft, interval } }
  });

/**
 * Plays the 20-minute lecture with other settings: which drafts were lean (l) or full (F), where a
 * rewrite ran (R), and what the calls cost.
 */
function played(mode, extra = {}) {
  const lecture = loadLecture('seminar'),
    session = lectureSession(lecture),
    chosen = { ...lectureSettings(lecture, mode), ...extra },
    price = step => chosen.prices[chosen.models[chosen.provider][step]];
  let pattern = '',
    usd = 0,
    drafts = 0;
  for (const step of lectureSteps(lecture, { mode, session, settings: chosen })) {
    const rewrite = step.kind === 'rewrite',
      prompt = rewrite ? rewritePrompt(step.input) : notePrompt(step.input),
      answer = standInAnswer(lecture, step, drafts);
    if (!rewrite) drafts++;
    pattern += rewrite ? 'R' : step.input.lean ? 'l' : 'F';
    // The drafts' instructions are kept by the service; a rewrite's are too short for that.
    usd += costOf(
      {
        input: ((rewrite ? prompt.system.length : 0) + prompt.text.length) / 4,
        cacheRead: rewrite ? 0 : prompt.system.length / 4,
        output: JSON.stringify(answer).length / 4
      },
      price(rewrite ? 'interval' : noteStep(step.input))
    ).cost;
    applyStep(session, step, answer);
  }
  return { pattern, usd, rewrites: pattern.split('R').length - 1 };
}

test('Hybrid tidies only when that costs less than it saves, at the prices of the two models', () => {
  for (const noteInterval of [2, 5, 10]) {
    const realtime = played('realtime', { noteInterval }),
      usual = played('hybrid', { noteInterval });
    assert.ok(usual.rewrites > 0 && usual.usd < realtime.usd, `${noteInterval}: ${usual.pattern}`);
    // With one price for both, or with one or both missing, the characters decide, as here.
    for (const same of [
      models(SONNET, SONNET),
      models(HAIKU, 'claude-new'),
      models('claude-new', SONNET),
      { prices: {} },
      { provider: 'openai' }
    ])
      assert.equal(played('hybrid', { noteInterval, ...same }).pattern, usual.pattern);
    // A rewrite 20 times dearer than a draft never pays, so it is plain Real-time.
    const dear = played('hybrid', { noteInterval, ...models(HAIKU, SONNET) });
    assert.equal(dear.pattern, realtime.pattern);
    // One 20 times cheaper pays sooner.
    const cheap = played('hybrid', { noteInterval, ...models(SONNET, HAIKU) });
    assert.ok(cheap.rewrites >= usual.rewrites);
    assert.ok(cheap.usd < 0.9 * played('realtime', models(SONNET, HAIKU)).usd);
  }
});

test('Hybrid costs no more than Real-time with a rewrite model a little dearer or cheaper', () => {
  for (const times of [0.5, 1.2, 1.5, 2, 3])
    for (const noteInterval of [2, 5, 10]) {
      const { input, output } = DEFAULTS.prices[HAIKU],
        extra = {
          noteInterval,
          ...models(HAIKU, 'claude-other'),
          prices: {
            ...DEFAULTS.prices,
            'claude-other': { input: input * times, output: output * times }
          }
        },
        hybrid = played('hybrid', extra);
      assert.ok(
        hybrid.usd <= played('realtime', extra).usd,
        `${times} times, ${noteInterval} minutes: ${hybrid.pattern}`
      );
    }
});

test('a draft for the code model saves at that model’s price', () => {
  const lecture = loadLecture('seminar'),
    { session } = playRecorded(lecture);
  session.cues.push({ id: 'late', start: 1199, end: 1200, text: 'And one more thing.' });
  const input = inferenceInput(session, lecture.settings, []),
    saving = (extra, given = input) => draftSaving(session, settings(extra), given),
    code = { ...input, escalate: true };
  assert.ok(Math.abs(saving({}, code) / saving({}) - 20) < 1e-6);
  // Without a price for it, it counts as a draft.
  const unpriced = { ...DEFAULTS.prices, [SONNET]: undefined };
  assert.equal(saving({ prices: unpriced }, code), saving({}));
  // The service that writes the notes sets the price.
  const twice = Object.fromEntries(
    Object.entries(DEFAULTS.prices['gpt-6-luna']).map(([field, rate]) => [field, rate * 2])
  );
  const prices = { ...DEFAULTS.prices, 'gpt-6-luna': twice };
  assert.ok(Math.abs(saving({ prices, provider: 'openai' }) / saving({ prices }) - 2) < 1e-9);
});

test('a stretch saved with its savings in characters is not taken for dollars', () => {
  const { session } = playRecorded(loadLecture('seminar')),
    ids = session.result.sections.slice(-3).map(s => s.id),
    old = { from: 0, committed: true, lean: 3, saved: 9000, sectionIds: ids, drafts: 26 },
    lesson = { ...session, hybrid: old };
  // It closes without its rewrite, and the next draft writes the summary.
  assert.equal(rewriteDue(lesson, settings(), { now: 300000 }), 'close');
  assert.equal(closeWindow(lesson).catchUp, true);
  // So is a lean draft that was waiting in the queue.
  const steps = lectureSteps(loadLecture('intro'), {
      session: lectureSession(loadLecture('intro'))
    }),
    step = steps.next().value,
    input = { ...hybridInput(step.input, { lean: true, savingUsd: 0 }, 0) };
  input.hybrid = { at: 0, saving: 900 };
  assert.equal(
    applyNoteDraft(step.session, input, loadLecture('intro').answers[0]).hybrid.savedUsd,
    0
  );
});

/* --------------------------------- Rewrite contract -------------------------------- */

test('the rewrite has one fixed system prompt and one fixed schema, and no transcript or frames', () => {
  const prompts = [
    ...LECTURES.map(name => rewritePrompt(forcedRewrite(loadLecture(name)).input)),
    ...playMode(loadLecture('seminar'), 'hybrid')
      .steps.filter(step => step.kind === 'rewrite')
      .map(step => rewritePrompt(step.input))
  ];
  assert.equal(new Set(prompts.map(p => p.system)).size, 1);
  assert.equal(prompts[0].system, REWRITE_INSTRUCTIONS);
  assert.equal(new Set(prompts.map(p => JSON.stringify(p.schema))).size, 1);
  assert.deepEqual(prompts[0].schema, rewriteSchema());
  for (const prompt of prompts) {
    assert.deepEqual(prompt.images, []);
    const sent = JSON.parse(prompt.text);
    assert.deepEqual(Object.keys(sent), [
      'preferences',
      'course',
      'lesson',
      'summary',
      'questions',
      'questionsWanted',
      'sections'
    ]);
    for (const section of sent.sections)
      assert.deepEqual(Object.keys(section), ['id', 'heading', 'lines']);
  }
});

// Every unit of every window section, as text: where each ends up after a rewrite.
const unitsOf = sections => sections.flatMap(s => linesOf(s.body).map(text => text.trim()));

// The lossless checks for one applied rewrite.
function assertLossless(before, input, after, dropped = 0) {
  const window = input.sections.map(w => before.result.sections.find(s => s.id === w.id)),
    windowIds = new Set(window.map(s => s.id)),
    kept = before.result.sections.filter(s => !windowIds.has(s.id));
  // Sections outside the window are untouched.
  for (const s of kept)
    assert.deepEqual(
      after.result.sections.find(x => x.id === s.id),
      s
    );
  const fresh = after.result.sections.filter(s => !kept.some(k => k.id === s.id));
  // Every line of the window ends in exactly one section (a confirmed repeat in none).
  const lines = unitsOf(window),
    placed = fresh.map(s => s.body);
  let missing = 0;
  for (const line of lines) {
    const homes = placed.filter(body => body.includes(line)).length;
    if (homes === 0) missing++;
    else assert.equal(homes, 1, line);
  }
  assert.equal(missing, dropped, 'only confirmed repeats leave the note');
  // Every cue and frame cited before is cited after, and each section starts at its earliest.
  const cited = new Set(window.flatMap(s => s.evidenceIds)),
    citedAfter = new Set(fresh.flatMap(s => s.evidenceIds));
  assert.deepEqual([...cited].sort(), [...citedAfter].sort());
  validateResult(after.result, after);
  // Images are all kept, each in a section.
  assert.deepEqual(
    after.result.screenshots.map(f => f.id).sort(),
    before.result.screenshots.map(f => f.id).sort()
  );
  for (const image of after.result.screenshots)
    assert.ok(
      after.result.sections.some(s => s.id === image.sectionId),
      image.id
    );
  // Coverage is unchanged: no new uncovered cue, no new unused frame.
  assert.deepEqual(noteCoverage(after), noteCoverage(before));
}

for (const name of LECTURES)
  test(`a rewrite of the whole ${name} note loses nothing`, () => {
    const lecture = loadLecture(name),
      { session, input } = forcedRewrite(lecture),
      before = structuredClone(session);
    const fields = applyRewrite(session, input, lecture.rewrite);
    const after = { ...session, ...fields };
    assertLossless(before, input, after);
    assert.deepEqual(
      after.result.sections.map(s => s.heading),
      lecture.rewrite.sections.map(s => s.heading)
    );
    // The stretch closed: the next draft starts a new one.
    assert.equal(fields.hybrid.from, null);
    assert.equal(fields.hybrid.committed, false);
    assert.equal(
      after.result.questions.length,
      before.result.questions.length + lecture.rewrite.questions.length
    );
  });

test('every rewrite of the 20-minute lecture in Hybrid loses nothing', () => {
  const lecture = loadLecture('seminar'),
    session = lectureSession(lecture);
  let rewrites = 0;
  for (const step of lectureSteps(lecture, { session, mode: 'hybrid' })) {
    const answer =
      step.kind === 'rewrite'
        ? lecture.hybrid.rewrites[step.index]
        : lecture.hybrid.answers[step.index];
    const before = structuredClone(session);
    applyStep(session, step, answer);
    if (step.kind === 'rewrite') {
      rewrites++;
      assertLossless(before, step.input, session, answer.repeats.length);
      assert.equal(session.hybrid.from, null, 'the stretch closed');
    }
  }
  assert.equal(rewrites, 3);
});

// A small stretch to refuse rewrites against: the intro's whole note.
function intro() {
  const lecture = loadLecture('intro'),
    { session, input } = forcedRewrite(lecture);
  return { lecture, session, input, answer: structuredClone(lecture.rewrite) };
}

test('a rewrite of another shape, or one that names no section of the request, is refused', () => {
  const cases = [
    [a => a.sections.forEach(s => (s.lines = ['first line'])), /No line named is in the request/],
    [a => a.sections.forEach(s => (s.lines = ['s9.1'])), /No line named is in the request/],
    [a => (a.sections = []), /No line named is in the request/],
    [a => (a.sections[0].lines = 's1.1-3'), /needs a heading and a list of lines/],
    [a => delete a.sections[0].heading, /needs a heading and a list of lines/],
    [a => delete a.summary, /required structure/]
  ];
  for (const [change, reason] of cases) {
    const { session, input, answer } = intro(),
      before = structuredClone(session.result);
    change(answer);
    assert.throws(() => applyRewrite(session, input, answer), reason);
    assert.deepEqual(session.result, before, 'the drafts stay');
  }
});

test('a rewrite that counts lines wrongly gives the note of the right count', () => {
  const merged = change => {
    const { session, input, answer } = intro();
    answer.sections[0].heading = 'A new heading';
    change?.(answer);
    return applyRewrite(session, input, answer).result;
  };
  const right = merged(),
    [first, second] = right.sections;
  const cases = {
    'a line past the end': a => (a.sections[0].lines = ['s1.1-4']),
    'lines that are not there': a => a.sections[0].lines.push('s1.7', 's9.1', 'the last line'),
    'the last line left out': a => (a.sections[0].lines = ['s1.1-2']),
    'the first line left out': a => (a.sections[0].lines = ['s1.2-3']),
    'a line placed twice': a => a.sections[1].lines.push('s1.3'),
    'a whole section by its name': a => (a.sections[0].lines = ['s1']),
    'a run with both ends in full': a => (a.sections[0].lines = ['s1.1-s1.3']),
    'a repeat that is not there': a => a.repeats.push('s7.1', 's1.9')
  };
  for (const [name, change] of Object.entries(cases)) assert.deepEqual(merged(change), right, name);
  // A section the answer left empty or forgot, gave no heading, or named only by lines past its
  // end keeps the heading it had.
  const old = intro().session.result.sections[0].heading;
  for (const change of [
    a => (a.sections[0].lines = []),
    a => a.sections.shift(),
    a => (a.sections[0].lines = ['s1.8']),
    a => (a.sections[0].heading = ' ')
  ])
    assert.deepEqual(merged(change).sections.slice(0, 2), [{ ...first, heading: old }, second]);
});

test('a note of one section takes the new summary when only its line numbers are wrong', () => {
  const lecture = loadLecture('clip'),
    { session, input } = forcedRewrite(lecture);
  assert.equal(input.sections.length, 1);
  const { result } = applyRewrite(session, input, { ...regrouped([['s1.8-9']]), summary: 'New.' });
  const textAndHeading = result.sections.map(s => [s.id, s.heading, s.body]);
  assert.deepEqual(
    textAndHeading,
    session.result.sections.map(s => [s.id, s.heading, s.body])
  );
  assert.equal(result.summary, 'New.');
});

test('lines without evidence of their own go back to their section', () => {
  // faults' s1.2 and s3.3 hold no caption or screenshot: alone or together they can't be linked to
  // a moment of the lecture.
  const { session, input } = forcedRewrite(loadLecture('faults')),
    { result } = applyRewrite(
      session,
      input,
      regrouped([
        ['s1.1', 's1.3-7'],
        ['s1.2', 's3.3'],
        ['s2.1-2'],
        ['s3.1-2', 's3.4-5'],
        ['s4.1-4'],
        ['s5.1-3'],
        ['s6.1-3']
      ])
    );
  assert.deepEqual(
    result.sections.map(s => s.body),
    session.result.sections.map(s => s.body)
  );
});

test('edited and locked sections stay out of the window, and naming one changes nothing', () => {
  const { session, answer } = intro();
  session.userEditedSectionIds = ['s2'];
  assert.deepEqual(
    rewriteWindow(session).map(s => s.id),
    ['s1', 's3', 's4', 's5']
  );
  const input = rewriteInput(session, {});
  assert.ok(!JSON.parse(rewritePrompt(input).text).sections.some(s => s.id === 's2'));
  // The recorded answer still places s2's lines, which are not in the request: they are passed over.
  const without = {
    ...answer,
    sections: answer.sections.filter(s => !s.lines[0].startsWith('s2'))
  };
  const fields = applyRewrite(session, input, without);
  assert.deepEqual(applyRewrite(session, input, answer), fields);
  assert.deepEqual(
    fields.result.sections.find(s => s.id === 's2'),
    session.result.sections.find(s => s.id === 's2')
  );
  // A section open for editing counts as edited (study.js aiView).
  const locked = {
    ...session,
    userEditedSectionIds: [],
    editLock: { sectionId: 's4', token: 't', at: Date.now() }
  };
  assert.ok(!rewriteWindow(aiView(locked)).some(s => s.id === 's4'));
});

test('a rewrite whose sections changed while it was written is dropped as stale', () => {
  const { session, input, answer } = intro();
  session.result.sections[2].body += '\n- A new point.';
  assert.throws(
    () => applyRewrite(session, input, answer),
    error => error.code === 'stale-rewrite'
  );
  const edited = intro();
  edited.session.userEditedSectionIds = ['s3'];
  assert.throws(
    () => applyRewrite(edited.session, edited.input, edited.answer),
    error => error.code === 'stale-rewrite'
  );
});

test('a line marked as a repeat goes only when the repeats rule confirms it', () => {
  const { session, input } = intro();
  // s1.3 restated in fewer words as a line of s5: a confirmed repeat once both share a section.
  const s5 = session.result.sections.find(s => s.id === 's5');
  s5.body += '\n- Every section ends with working code.';
  const fresh = rewriteInput(session, {}),
    answer = {
      sections: [
        { heading: 'Who the course is for and how to study it', lines: ['s1.1-3', 's5.1-4'] },
        { heading: "What you'll build", lines: ['s2.1-2'] },
        { heading: 'The six sections', lines: ['s3.1-7'] },
        { heading: 'Tools and versions', lines: ['s4.1-3'] }
      ],
      repeats: ['s5.4', 's4.2'],
      summary: '',
      questions: []
    };
  const before = structuredClone(session),
    fields = applyRewrite(session, fresh, answer),
    after = { ...session, ...fields };
  const merged = after.result.sections.find(s => s.id === 's1');
  assert.doesNotMatch(merged.body, /Every section ends with working code\.$/m);
  assert.equal(fields.repeatsDropped, 1);
  // s4.2 holds words no other line of its section has: marked, but kept.
  assert.match(after.result.sections.find(s => s.id === 's4').body, /older than 3\.10/);
  // The dropped line's cues stay cited by its section; the summary stays when none is given.
  assertLossless(before, fresh, after, 1);
  assert.equal(after.result.summary, before.result.summary);
  assert.equal(input.sections.length, 5);
});

test('a rewrite splits and joins sections: ids, starts and images follow the lines', () => {
  const lecture = loadLecture('faults'),
    { session, input } = forcedRewrite(lecture),
    fields = applyRewrite(session, input, lecture.rewrite);
  const [retrying, herd] = fields.result.sections;
  assert.equal(retrying.id, 's1', 'the part holding the first line keeps the id');
  assert.match(herd.id, /^s\d+$/);
  assert.notEqual(herd.id, 's1');
  assert.ok(herd.seconds > retrying.seconds);
  assert.match(herd.body, /^- Don't retry straight away/);
  const demo = loadLecture('demo'),
    played = forcedRewrite(demo),
    joined = applyRewrite(played.session, played.input, demo.rewrite).result;
  const merged = joined.sections.find(s => s.heading === 'Timeline view and weekly digest');
  assert.equal(merged.id, 's5');
  assert.ok(!joined.sections.some(s => s.id === 's6'));
  for (const image of joined.screenshots)
    assert.ok(joined.sections.some(s => s.id === image.sectionId));
});

// A section joined from several sections may not pass the limits a draft's sections keep
// (LIMITS.sectionBullets, sectionSeconds). The instructions don't name them, so such a join is kept
// apart here instead of refused: no answer is lost over a limit the model never heard of.
const regrouped = sections => ({
  sections: sections.map((lines, i) => ({ heading: `Part ${i + 1}`, lines })),
  repeats: [],
  summary: '',
  questions: []
});
// The note's text, line by line: joining two lines can change how linesOf cuts them, never this.
const textOf = result =>
  result.sections
    .flatMap(s => s.body.split('\n').map(x => x.trim()))
    .filter(Boolean)
    .sort();
const shapeOf = result =>
  result.sections.map(s => [s.id, s.heading, linesOf(s.body).length].join(' | '));

test('a rewrite or cleanup joining sections past a limit keeps them apart', () => {
  assert.ok(LIMITS.sectionBullets === 8 && LIMITS.sectionSeconds === 120);
  const merged = (name, sections) => {
    const { session, input } = forcedRewrite(loadLecture(name)),
      { result } = applyRewrite(session, input, regrouped(sections));
    assert.deepEqual(textOf(result), textOf(session.result));
    assert.deepEqual(
      result.screenshots.map(x => x.id),
      session.result.screenshots.map(x => x.id)
    );
    return shapeOf(result);
  };
  // s1 (7 bullets) with s2 (2) would be 9 bullets: both stand alone again, as they were called.
  assert.deepEqual(
    merged('faults', [['s1.1-7', 's2.1-2'], ['s3.1-5'], ['s4.1-4'], ['s5.1-3'], ['s6.1-3']]),
    [
      's1 | Retries and fixed delays | 7',
      's2 | Exponential backoff | 2',
      's3 | Part 2 | 5',
      's4 | Part 3 | 4',
      's5 | Part 4 | 3',
      's6 | Part 5 | 3'
    ]
  );
  // s2 (1:45) with s5 (to 4:30) would span 2:45 of the lecture.
  assert.deepEqual(
    merged('faults', [['s1.1-7'], ['s2.1-2', 's5.1-3'], ['s3.1-5'], ['s4.1-4'], ['s6.1-3']]).filter(
      x => /^s[25] /.test(x)
    ),
    ['s2 | Exponential backoff | 2', 's5 | Dead-letter queue | 3']
  );
  // Everything in one section: only what doesn't fit leaves it, from the end of the lecture.
  assert.deepEqual(
    merged('faults', [['s1.1-7', 's2.1-2', 's3.1-5', 's4.1-4', 's5.1-3', 's6.1-3']]),
    [
      's1 | Retries and fixed delays | 7',
      's2 | Exponential backoff | 2',
      's3 | Jitter | 5',
      's4 | Retry only transient errors | 4',
      's5 | Dead-letter queue | 3',
      's6 | Idempotent jobs | 3'
    ]
  );
  // A join within both limits stays: s4 (4 bullets, 3:00) and s5 (3, to 4:30) make 7 over 1:30.
  assert.deepEqual(
    merged('faults', [['s1.1-7'], ['s2.1-2'], ['s3.1-5'], ['s4.1-4', 's5.1-3'], ['s6.1-3']])[3],
    's4 | Part 4 | 7'
  );
  // One point moved into a section far away goes back to its own, and both keep their new headings.
  assert.deepEqual(
    merged('faults', [
      ['s1.1-3', 's1.5-7'],
      ['s2.1-2'],
      ['s3.1-5'],
      ['s4.1-4'],
      ['s5.1-3'],
      ['s1.4', 's6.1-3']
    ]),
    [
      's1 | Part 1 | 7',
      's2 | Part 2 | 2',
      's3 | Part 3 | 5',
      's4 | Part 4 | 4',
      's5 | Part 5 | 3',
      's6 | Part 6 | 3'
    ]
  );
  // intro's s3 already holds more than 8 bullets (a draft may take a section past the limit): kept
  // whole or split it stays as the answer has it; a line of s4 joined to it goes back to s4.
  const kept = [['s1.1-3'], ['s2.1-2'], ['s3.1-7'], ['s4.1-3'], ['s5.1-3']];
  assert.equal(merged('intro', kept)[2], 's3 | Part 3 | 7');
  const split = [['s1.1-3'], ['s2.1-2'], ['s3.1-3'], ['s3.4-7'], ['s4.1-3'], ['s5.1-3']];
  assert.equal(merged('intro', split).length, 6);
  assert.deepEqual(
    merged('intro', [['s1.1-3'], ['s2.1-2'], ['s3.1-7', 's4.1'], ['s4.2-3'], ['s5.1-3']]).slice(
      2,
      4
    ),
    ['s3 | Part 3 | 7', 's4 | Part 4 | 3']
  );
  // The cleanup regroups through the same rule, and keeps its summary, questions and key terms.
  const lecture = loadLecture('faults'),
    { session, input } = cleanupRequest(lecture),
    joined = structuredClone(lecture.cleanup.realtime);
  joined.sections = [
    { heading: 'Retries', lines: ['s1.1-7', 's2.1-2'] },
    ...joined.sections.filter(s => !/^s[12]\./.test(s.lines[0]))
  ];
  const { result } = applyCleanup(session, input, joined);
  assert.deepEqual(shapeOf(result).slice(0, 2), [
    's1 | Retries and fixed delays | 7',
    's2 | Exponential backoff | 2'
  ]);
  assert.equal(result.summary, joined.summary.trim());
  assert.ok(result.terms.length && result.questions.length);
});

test('lines without evidence leave a long join before the lines that hold some', () => {
  // Only the first line of s1 holds evidence, and its other six are joined with three of s3: taking
  // s3's lines out first would leave six lines that no moment of the lecture stands behind.
  const { session } = forcedRewrite(loadLecture('faults'));
  session.result.sections[0].evidenceIds = ['faults-c01'];
  session.result.screenshots = session.result.screenshots.filter(x => x.sectionId !== 's1');
  const input = rewriteInput(session, lectureSettings(loadLecture('faults'), 'hybrid'));
  const { result } = applyRewrite(
    session,
    input,
    regrouped([
      ['s1.1'],
      ['s1.2-7', 's3.1-3'],
      ['s2.1-2'],
      ['s3.4-5'],
      ['s4.1-4'],
      ['s5.1-3'],
      ['s6.1-3']
    ])
  );
  assert.deepEqual(textOf(result), textOf(session.result));
  assert.ok(shapeOf(result).includes('s1 | Part 1 | 7'));
});

test('a join that fits once its repeated line is dropped stays one section', () => {
  // s4 (4 bullets) with s5 (3 of its own, one it repeats from s4 and one more) is 9 bullets.
  const { session } = forcedRewrite(loadLecture('faults')),
    s5 = session.result.sections[4];
  s5.body += '\n- A **timeout** is a transient error and worth retrying.\n- Look at it every day.';
  const input = rewriteInput(session, lectureSettings(loadLecture('faults'), 'hybrid')),
    joined = regrouped([['s1.1-7'], ['s2.1-2'], ['s3.1-5'], ['s4.1-4', 's5.1-5'], ['s6.1-3']]);
  const merged = repeats => {
    const { result, repeatsDropped } = applyRewrite(session, input, { ...joined, repeats });
    return [repeatsDropped - (session.repeatsDropped || 0), ...shapeOf(result).slice(3, -1)];
  };
  assert.deepEqual(merged(['s5.4']), [1, 's4 | Part 4 | 8']);
  // Without the mark, or with one on a line that repeats nothing, all 9 stay, in two sections.
  const apart = [0, 's4 | Retry only transient errors | 4', 's5 | Dead-letter queue | 5'];
  assert.deepEqual(merged([]), apart);
  assert.deepEqual(merged(['s5.5']), apart);
});

test('any grouping of a lecture fits the section limits without losing a line', () => {
  // A fixed series of groupings, from tidy ones to lines scattered over the whole note.
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let tooLong = 0;
  for (const name of ['intro', 'dictionaries', 'overview', 'demo', 'faults']) {
    const { session, input } = forcedRewrite(loadLecture(name)),
      text = textOf(session.result),
      refs = input.sections.map(s => linesOf(s.body).map((_, i) => `${s.h}.${i + 1}`));
    for (let i = 0; i < 40; i++) {
      const count = 1 + Math.floor(random() * refs.length),
        scattered = [0, 0.05, 0.15, 0.4][i % 4],
        groups = Array.from({ length: count }, () => []);
      refs.forEach((lines, k) => {
        for (const line of lines)
          groups[
            random() < scattered
              ? Math.floor(random() * count)
              : Math.floor((k / refs.length) * count)
          ].push(line);
      });
      const answer = regrouped(groups.filter(x => x.length));
      // Every other one is miscounted too: a line forgotten, one twice, one that isn't there.
      if (i % 2) {
        const some = () => answer.sections[Math.floor(random() * answer.sections.length)];
        some().lines.pop();
        some().lines.push(refs[0][0], 's1.99');
      }
      const { result } = applyRewrite(structuredClone(session), input, answer);
      assert.deepEqual(textOf(result), text, `${name}, grouping ${i}`);
      if (result.sections.length > answer.sections.length) tooLong++;
      for (const section of result.sections) {
        const reach = sectionReach(section, session),
          own = session.result.sections.some(old =>
            section.body.split('\n').every(line => old.body.includes(line.trim()))
          );
        assert.ok(
          own || (reach.bullets <= LIMITS.sectionBullets && reach.seconds <= LIMITS.sectionSeconds),
          `${name}, grouping ${i}: “${section.heading}” is past a limit`
        );
      }
      for (const image of result.screenshots)
        assert.ok(result.sections.some(s => s.id === image.sectionId));
    }
  }
  assert.ok(tooLong > 50, 'most of them join too much');
});

test('an id a rewrite retires is never given to a later section', () => {
  const { session, input, answer } = intro();
  answer.sections.splice(3, 2, { heading: 'Tools and study habits', lines: ['s4.1-3', 's5.1-3'] });
  Object.assign(session, applyRewrite(session, input, answer));
  assert.deepEqual(session.retiredSectionIds, ['s5']);
  session.cues.push({ id: 'late', start: 126, end: 127, text: 'Pandas comes in section five.' });
  const next = inferenceInput(session, {}, []),
    fields = applyNoteDraft(session, next, {
      sections: [
        {
          action: 'new',
          id: 'n1',
          heading: 'pandas',
          body: '- pandas is section five.',
          evidenceIds: ['late']
        }
      ],
      screenshots: [],
      skipped: [],
      summary: '',
      questions: [],
      uncertainties: []
    });
  assert.equal(fields.result.sections.at(-1).id, 's6');
});

test('Hybrid stores which sections show as drafts until their rewrite', () => {
  const lecture = loadLecture('seminar'),
    session = lectureSession(lecture);
  const seen = [];
  for (const step of lectureSteps(lecture, { session, mode: 'hybrid' })) {
    applyStep(
      session,
      step,
      step.kind === 'rewrite'
        ? lecture.hybrid.rewrites[step.index]
        : lecture.hybrid.answers[step.index]
    );
    seen.push(draftSectionIds(session).length);
  }
  assert.ok(
    seen.some(n => n > 0),
    'a committed stretch shows drafts'
  );
  assert.deepEqual(draftSectionIds(session), [], 'none after the last rewrite');
});

/* -------------------------------- Both services, replayed ------------------------------- */

async function replayed(name, provider, mode = 'hybrid') {
  const lecture = loadLecture(name),
    session = lectureSession(lecture),
    bodies = [];
  const inner = createReplayFetch({ mode: 'replay', store: fileStore() });
  const fetchImpl = (url, init = {}) => {
    bodies.push(JSON.parse(init.body));
    return inner(url, init);
  };
  for (const step of lectureSteps(lecture, { session, mode })) {
    const rewrite = step.kind === 'rewrite',
      prompt = rewrite ? rewritePrompt(step.input) : notePrompt(step.input),
      { args } =
        SCENARIOS[
          mode === 'hybrid'
            ? hybridScenario(name, step.kind, step.index, provider)
            : lectureScenario(name, step.index, provider)
        ].call;
    assert.equal(args.model, LECTURE_MODELS[provider]);
    const output = await generate({
      provider,
      apiKey: KEYS[provider],
      model: args.model,
      prompt,
      schema: prompt.schema,
      schemaName: prompt.schemaName,
      maxTokens: rewrite ? REWRITE_MAX_TOKENS : NOTE_MAX_TOKENS,
      fetchImpl,
      maxRetries: 0
    });
    applyStep(session, step, output.result);
  }
  return { session, bodies, markdown: renderLesson(session) };
}

for (const name of LONG_LECTURES)
  test(`the ${name} lecture replays in Real-time into its golden note on both services`, async () => {
    const claude = await replayed(name, 'claude', 'realtime'),
      openai = await replayed(name, 'openai', 'realtime');
    assert.equal(openai.markdown, claude.markdown);
    if (process.env.UPDATE_GOLDEN) await writeFile(golden(name), claude.markdown);
    assert.equal(claude.markdown, await readFile(golden(name), 'utf8'));
    assert.equal(new Set(claude.bodies.map(b => b.system[0].text)).size, 1);
  });

for (const name of LONG_LECTURES)
  test(`the ${name} lecture replays in Hybrid into its golden note on both services`, async () => {
    const claude = await replayed(name, 'claude'),
      openai = await replayed(name, 'openai');
    assert.equal(openai.markdown, claude.markdown);
    if (process.env.UPDATE_GOLDEN) await writeFile(golden(name + '-hybrid'), claude.markdown);
    assert.equal(claude.markdown, await readFile(golden(name + '-hybrid'), 'utf8'));
    // Three system prompts and three schemas: full drafts (Real-time's), lean drafts, rewrites.
    const systems = new Set(claude.bodies.map(b => b.system[0].text)),
      schemas = new Set(openai.bodies.map(b => JSON.stringify(b.text.format.schema)));
    assert.deepEqual(
      [...systems].sort(),
      [NOTE_INSTRUCTIONS, LEAN_NOTE_INSTRUCTIONS, REWRITE_INSTRUCTIONS].sort()
    );
    assert.equal(schemas.size, 3);
  });

for (const name of LECTURES)
  test(`the ${name} lecture's rewrite replays the same on both services`, async () => {
    const lecture = loadLecture(name),
      results = [];
    for (const provider of ['claude', 'openai']) {
      const { input } = forcedRewrite(lecture),
        prompt = rewritePrompt(input),
        { args } = SCENARIOS[rewriteScenario(name, provider)].call;
      const output = await generate({
        provider,
        apiKey: KEYS[provider],
        model: args.model,
        prompt,
        schema: prompt.schema,
        schemaName: prompt.schemaName,
        maxTokens: REWRITE_MAX_TOKENS,
        fetchImpl: createReplayFetch({ mode: 'replay', store: fileStore() }),
        maxRetries: 0
      });
      results.push(output.result);
    }
    assert.deepEqual(results[0], lecture.rewrite);
    assert.deepEqual(results[1], lecture.rewrite);
  });

/**
 * @file Interval note mode (interval.js): one note call per interval of play
 * time, no live drafts, evidence over one request's limits sent in parts. The fixture lectures are
 * played with their recorded interval answers through the real trigger and merge, and replayed on
 * both services with no network. Run with UPDATE_GOLDEN=1 after a deliberate change to the
 * seminar's Interval note.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { generate } from '../../extension/ai/providers.js';
import { createReplayFetch } from '../../extension/ai/replay.js';
import {
  NOTE_INSTRUCTIONS,
  NOTE_MAX_TOKENS,
  assignHandles,
  inferenceInput,
  notePrompt
} from '../../extension/ai/inference.js';
import { linesOf } from '../../extension/ai/hybrid.js';
import {
  FRAME_BUDGET,
  advancePlayClock,
  draftPlan,
  intervalDue
} from '../../extension/capture/live.js';
import {
  intervalInput,
  intervalLesson,
  intervalMs,
  intervalPart,
  questionsFor,
  partsLeft,
  windowStart
} from '../../extension/ai/interval.js';
import { DEFAULTS, settingsFrom } from '../../extension/shared/settings.js';
import { renderLesson } from '../../extension/notes/core.js';
import { aiView } from '../../extension/library/study.js';
import { fileStore } from '../support/replay-store.mjs';
import {
  KEYS,
  LECTURE_MODELS,
  SCENARIOS,
  intervalScenario
} from '../support/provider-scenarios.mjs';
import {
  LECTURES,
  LONG_LECTURES,
  applyStep,
  lectureSession,
  lectureSettings,
  lectureSteps,
  loadLecture,
  playMode
} from '../support/lecture-scenarios.mjs';
import { syntheticAnswer, syntheticLecture } from '../support/long-lecture.mjs';

const golden = name => new URL(`../fixtures/golden/${name}.md`, import.meta.url);
const ALL = [...LECTURES, ...LONG_LECTURES];

let networkCalls = 0;
const realFetch = globalThis.fetch;
test.beforeEach(() => {
  globalThis.fetch = () => {
    networkCalls++;
    throw Error('No network in tests.');
  };
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
  assert.equal(networkCalls, 0);
});

// Characters sent and received by a played mode: system prompts, user text and answers.
const characters = steps =>
  steps.reduce((n, step) => {
    const prompt = notePrompt(step.input);
    return n + prompt.system.length + prompt.text.length + JSON.stringify(step.answer).length;
  }, 0);

/* ----------------------------------- Cost ------------------------------------ */

for (const name of ALL)
  test(`Interval sends fewer calls and fewer characters than Real-time on the ${name} lecture`, () => {
    const lecture = loadLecture(name),
      realtime = playMode(lecture, 'realtime').steps,
      interval = playMode(lecture, 'interval').steps;
    // A lecture Real-time drafts in one call can't be done in fewer: Interval sends the same one.
    if (realtime.length === 1) {
      assert.equal(interval.length, 1);
      assert.ok(characters(interval) <= characters(realtime));
    } else {
      assert.ok(interval.length < realtime.length, `${interval.length} < ${realtime.length}`);
      assert.ok(characters(interval) < characters(realtime));
    }
    assert.ok(
      interval.every(step => step.input.interval && !step.input.hybrid && !step.input.lean)
    );
  });

test('on the six reference lectures Interval makes fewer calls and uses fewer characters in all', () => {
  const sum = mode =>
    LECTURES.map(name => playMode(loadLecture(name), mode).steps).reduce(
      (n, steps) => ({ calls: n.calls + steps.length, chars: n.chars + characters(steps) }),
      { calls: 0, chars: 0 }
    );
  const realtime = sum('realtime'),
    interval = sum('interval');
  assert.ok(interval.calls < realtime.calls);
  assert.ok(interval.chars < realtime.chars);
});

/* ---------------------------------- Lossless ---------------------------------- */

for (const name of ALL)
  test(`Interval loses nothing on the ${name} lecture`, () => {
    const lecture = loadLecture(name),
      real = playMode(lecture, 'realtime'),
      played = playMode(lecture, 'interval'),
      session = played.session;
    // Each cue is cited, skipped, carried or uncovered; none is new, and no frame is unused that
    // Real-time used.
    const cited = new Set(session.result.sections.flatMap(s => s.evidenceIds)),
      realCited = new Set(real.session.result.sections.flatMap(s => s.evidenceIds)),
      skipped = new Set(session.skippedCueIds),
      carried = new Set(session.carriedCueIds),
      uncovered = new Set(session.uncoveredCueIds);
    for (const cue of lecture.cues)
      assert.ok(
        cited.has(cue.id) || skipped.has(cue.id) || carried.has(cue.id) || uncovered.has(cue.id),
        `${cue.id} is accounted for`
      );
    for (const id of realCited) assert.ok(cited.has(id), `${id} is still cited`);
    assert.ok(session.uncoveredCueIds.length <= real.session.uncoveredCueIds.length);
    assert.ok(session.unusedFrameIds.length <= real.session.unusedFrameIds.length);
    // Every point of the Real-time note is in the Interval note.
    const text = session.result.sections.map(s => s.body).join('\n');
    for (const section of real.session.result.sections)
      for (const line of linesOf(section.body))
        assert.ok(text.includes(line.trim()), `${name}: “${line.trim().slice(0, 50)}” is kept`);
    // Each caption and frame is sent once (a caption carried over is sent once more), within the
    // frame budget, so parts drop and duplicate nothing.
    const sent = new Map(),
      frames = new Map();
    for (const step of played.steps) {
      assert.ok(step.input.images.length <= FRAME_BUDGET);
      for (const cue of step.input.cues) sent.set(cue.id, (sent.get(cue.id) || 0) + 1);
      for (const image of step.input.images) frames.set(image.id, (frames.get(image.id) || 0) + 1);
    }
    for (const cue of lecture.cues) assert.ok(sent.has(cue.id), `${cue.id} was sent`);
    for (const [id, n] of sent) assert.ok(n <= 2, id);
    for (const frame of lecture.frames) assert.equal(frames.get(frame.id), 1, `${frame.id} once`);
  });

/* ----------------------------------- Timing ----------------------------------- */

test('Interval calls come once per interval of play time, and the rest at the lecture end', () => {
  const lecture = loadLecture('seminar'),
    ms = intervalMs(lectureSettings(lecture, 'interval')),
    firstAt = lecture.cues[0].end,
    times = playMode(lecture, 'interval').steps.map(step => step.seconds);
  assert.equal(ms, 300000);
  assert.ok(times.length >= 3);
  // No call before a whole interval has played since the first evidence, and no two in a row
  // sooner than an interval apart, but for the last: the lecture's end.
  assert.ok(times[0] - firstAt >= ms / 1000);
  const calls = [...new Set(times)];
  for (let i = 1; i < calls.length - 1; i++) assert.ok(calls[i] - calls[i - 1] >= ms / 1000);
  assert.equal(times.at(-1), Math.ceil(lecture.session.duration));
  assert.ok(
    playMode(lecture, 'interval').steps.every(s => !s.input.hybrid),
    'no live drafts and no rewrites'
  );
});

test('the noteInterval setting moves the calls', () => {
  const lecture = loadLecture('seminar'),
    firstCall = minutes =>
      lectureSteps(lecture, {
        mode: 'interval',
        settings: { ...lectureSettings(lecture, 'interval'), noteInterval: minutes }
      }).next().value.seconds;
  const begin = lecture.cues[0].end;
  assert.equal(firstCall(2), begin + 120);
  assert.equal(firstCall(10), begin + 600);
});

test('a pause makes no call, and leaving the lecture sends the rest', () => {
  const lecture = loadLecture('intro'),
    ms = 300000,
    session = lectureSession(lecture);
  // Seven minutes of wall time with the video playing for one: only the play clock counts.
  let clock = 0,
    previous = null,
    wall = 0;
  const tick = (paused, seconds = 1) => {
    wall += seconds * 1000;
    const sample = { paused };
    clock = advancePlayClock(clock, previous, sample, wall);
    previous = { paused, wall };
    session.playClock = clock;
  };
  session.cues.push({ ...lecture.cues[0] });
  session.lastCueAt = 0;
  tick(false);
  const from = windowStart(session, session.playClock);
  assert.equal(from, 0, 'the window opens when evidence first waits');
  session.intervalFrom = from;
  for (let i = 0; i < 60; i++) tick(false);
  for (let i = 0; i < 420; i++) tick(true);
  assert.ok(wall > ms + 60000);
  assert.equal(intervalDue(session, ms, { flush: false }), false, 'a pause is not an interval');
  assert.equal(draftPlan(session, [], 45, { interval: ms }).due, false);
  // The same video keeps playing: the interval is up after five minutes of play time.
  for (let i = 0; i < 238; i++) tick(false);
  assert.equal(intervalDue(session, ms), false);
  for (let i = 0; i < 10; i++) tick(false);
  assert.equal(intervalDue(session, ms), true);
  // Leaving flushes sooner than that.
  session.intervalFrom = session.playClock;
  assert.equal(intervalDue(session, ms), false);
  assert.equal(draftPlan(session, [], 45, { interval: ms, flush: true }).due, true);
  // Update notes now asks at once.
  assert.equal(draftPlan(session, [], 45, { interval: ms, force: true }).due, true);
});

test('evidence that is only carried over opens no window, and a call closes it', () => {
  const session = { cues: [{ id: 'a', start: 0, end: 5, text: 'x' }], carriedCueIds: ['a'] };
  assert.equal(windowStart(session, 1000), null);
  assert.equal(intervalDue({ ...session, intervalFrom: 0 }, 1000, { now: 5000 }), false);
  assert.equal(windowStart({ ...session, carriedCueIds: [] }, 1000), 1000);
  assert.equal(windowStart({ ...session, carriedCueIds: [], intervalFrom: 0 }, 1000), null);
  // A closed window (null, as the engine stores it) is not moment 0.
  const fresh = { cues: [{ id: 'b', start: 0, end: 5, text: 'y' }], intervalFrom: null };
  assert.equal(intervalDue(fresh, 1000, { now: 600000 }), false);
});

test('Interval is for recorded video only, and only when its mode is chosen', () => {
  const on = settingsFrom({ noteMode: 'interval', provider: 'claude' });
  assert.equal(intervalLesson(on, {}), true);
  assert.equal(intervalLesson(on, { sourceKind: 'video' }), true);
  assert.equal(intervalLesson(on, { sourceKind: 'document' }), false);
  for (const noteMode of ['off', 'realtime', 'hybrid'])
    assert.equal(intervalLesson({ ...on, noteMode }, {}), false);
  assert.equal(intervalMs({ noteInterval: 15 }), 900000);
  assert.equal(intervalMs({}), 300000);
});

/* ------------------------------------- Parts ------------------------------------- */

test('an interval with more than 8 frames is sent in parts that keep captions and frames together', () => {
  const lecture = loadLecture('demo'),
    steps = playMode(lecture, 'interval').steps;
  assert.equal(lecture.frames.length, 12);
  assert.ok(steps.length >= 2);
  assert.ok(steps.every(s => s.input.images.length <= FRAME_BUDGET));
  // Same moment, one after the other: a part's frames and captions lie in the same stretch.
  const [first, second] = steps,
    lastFrame = Math.max(...first.input.images.map(f => f.seconds));
  assert.ok(first.input.cues.every(c => c.start < second.input.images[0].seconds));
  assert.ok(second.input.cues.every(c => c.start >= first.input.cues.at(-1).start));
  assert.ok(lastFrame < second.input.images[0].seconds);
  assert.equal(first.seconds, second.seconds, 'parts follow one another');
});

test('a part ends where the request cannot hold more captions', () => {
  const cues = Array.from({ length: 5 }, (_, i) => ({
    id: 'c' + i,
    start: i * 10,
    end: i * 10 + 10,
    text: 'x'.repeat(9000)
  }));
  const session = { cues, frames: [], processedFrameIds: [], processedCueIds: [] };
  const part = intervalPart(session);
  assert.deepEqual(part, { until: 20, frames: [] });
  const input = inferenceInput(assignAndView(session), {}, [], { until: part.until });
  assert.equal(input.cues.length, 2, '24,000 characters hold two of these');
  assert.equal(partsLeft(session, input), true);
});

function assignAndView(session) {
  assignHandles(session);
  return session;
}

/* --------------------------------- A long lecture --------------------------------- */

// The 15-minute ceiling keeps each request under 100,000 tokens. Counted as the harness
// does, characters / 4, plus 1,600 tokens for each image (a 1280×720 frame).
const IMAGE_TOKENS = 1600;
const tokensOf = prompt =>
  (prompt.system.length + prompt.text.length) / 4 + prompt.images.length * IMAGE_TOKENS;

test('a long lecture at a 15-minute interval keeps every request under 100,000 tokens, sent in parts, and loses nothing', () => {
  const lecture = syntheticLecture(),
    settings = { ...lectureSettings(lecture, 'interval'), noteInterval: 15 },
    session = lectureSession(lecture),
    sent = new Map(),
    frames = new Map(),
    calls = [];
  let biggest = 0;
  for (const step of lectureSteps(lecture, { mode: 'interval', settings, session })) {
    const prompt = notePrompt(step.input);
    biggest = Math.max(biggest, tokensOf(prompt));
    assert.ok(step.input.images.length <= FRAME_BUDGET);
    for (const cue of step.input.cues) sent.set(cue.id, (sent.get(cue.id) || 0) + 1);
    for (const image of step.input.images) frames.set(image.id, (frames.get(image.id) || 0) + 1);
    calls.push(step.seconds);
    applyStep(session, step, syntheticAnswer(step.input));
  }
  assert.ok(biggest < 100000, `${Math.round(biggest)} tokens`);
  console.log(
    `Long lecture: ${calls.length} calls in 4 intervals, largest request ${Math.round(biggest)} tokens`
  );
  // Nothing dropped, nothing sent twice, nothing left uncovered.
  assert.equal(sent.size, lecture.cues.length);
  assert.ok([...sent.values()].every(n => n === 1));
  assert.equal(frames.size, lecture.frames.length);
  assert.ok([...frames.values()].every(n => n === 1));
  assert.deepEqual(session.uncoveredCueIds, []);
  assert.deepEqual(session.carriedCueIds, []);
  // Four intervals of 15 minutes, each in several parts, then the end.
  assert.ok(calls.length > 4 * 3);
  assert.equal(new Set(calls).size, 4, `calls at ${[...new Set(calls)]}`);
});

/* --------------------------------- Questions --------------------------------- */

test('an Interval call may ask about one question per two minutes it covers, within the lecture limit', () => {
  const span = seconds => ({
    cues: [{ start: 0, end: seconds, text: 'x' }],
    images: []
  });
  assert.equal(questionsFor(span(10)), 1);
  assert.equal(questionsFor(span(300)), 3);
  assert.equal(questionsFor({ cues: [], images: [] }), 1);
  // The seminar asks as many questions in Interval as in Real-time.
  const lecture = loadLecture('seminar'),
    count = mode => playMode(lecture, mode).session.result.questions.length;
  assert.equal(count('interval'), count('realtime'));
  // Real-time's requests carry no quota, and an Interval call's states it.
  const steps = playMode(lecture, 'interval').steps;
  assert.ok(
    steps.every(
      s =>
        JSON.parse(notePrompt(s.input).text).questionsAllowed >= 1 || s.input.questionsPerCall === 1
    )
  );
  assert.equal(
    'questionsAllowed' in JSON.parse(notePrompt(playMode(lecture, 'realtime').steps[0].input).text),
    false
  );
  // The merge never passes the lecture-wide limit, however many a call is allowed.
  const session = lectureSession(lecture);
  for (const step of lectureSteps(lecture, { mode: 'interval', session }))
    applyStep(session, step, {
      ...lecture.interval.answers[step.index],
      questions: Array.from(
        { length: 9 },
        (_, i) => `Why does point number ${i} hold in a different way?`
      )
    });
  assert.ok(session.result.questions.length <= 8);
});

/* ------------------------------ Editing and locks ------------------------------ */

test('a section you edited is marked in an Interval request, as in any other', () => {
  const lecture = loadLecture('intro'),
    session = lectureSession(lecture);
  for (const step of lectureSteps(lecture, { mode: 'interval', session }))
    applyStep(session, step, lecture.interval.answers[step.index]);
  session.userEditedSectionIds = [session.result.sections[0].id];
  session.cues.push({ id: 'late', start: 200, end: 210, text: 'One more point.' });
  assignHandles(session);
  const input = intervalInput(inferenceInput(aiView(session), DEFAULTS, []));
  assert.equal(input.interval, true);
  assert.equal(input.previous.sections[0].edited, true);
});

/* -------------------------------- Both services, replayed ------------------------------- */

async function replayed(name, provider) {
  const lecture = loadLecture(name),
    session = lectureSession(lecture),
    bodies = [];
  const inner = createReplayFetch({ mode: 'replay', store: fileStore() });
  const fetchImpl = (url, init = {}) => {
    bodies.push(JSON.parse(init.body));
    return inner(url, init);
  };
  for (const step of lectureSteps(lecture, { session, mode: 'interval' })) {
    const prompt = notePrompt(step.input),
      { args } = SCENARIOS[intervalScenario(name, step.index, provider)].call;
    assert.equal(args.model, LECTURE_MODELS[provider]);
    const output = await generate({
      provider,
      apiKey: KEYS[provider],
      model: args.model,
      prompt,
      schema: prompt.schema,
      schemaName: prompt.schemaName,
      maxTokens: NOTE_MAX_TOKENS,
      fetchImpl,
      maxRetries: 0
    });
    applyStep(session, step, output.result);
  }
  return { session, bodies, markdown: renderLesson(session) };
}

for (const name of ALL)
  test(`the ${name} lecture replays in Interval into the same note on both services`, async () => {
    const claude = await replayed(name, 'claude'),
      openai = await replayed(name, 'openai');
    assert.equal(openai.markdown, claude.markdown);
    // The same one system prompt as every note request: no instructions of its own.
    assert.equal(new Set(claude.bodies.map(b => b.system[0].text)).size, 1);
    assert.equal(claude.bodies[0].system[0].text, NOTE_INSTRUCTIONS);
    if (name === 'seminar') {
      if (process.env.UPDATE_GOLDEN) await writeFile(golden('seminar-interval'), claude.markdown);
      assert.equal(claude.markdown, await readFile(golden('seminar-interval'), 'utf8'));
    }
  });

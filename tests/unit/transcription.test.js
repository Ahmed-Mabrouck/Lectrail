/**
 * @file The transcription fallback (extension/capture/transcription.js): captions first, 30-s
 * segments cut at a pause with a 1-s overlap, and the overlap's repeated words dropped. The
 * replayed runs drive the Transcriber with a simulated lecture, the real AI runner and a stubbed
 * transcription service, so nothing leaves the machine.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TRANSCRIBE_RULES,
  TRANSCRIBED_SOURCE,
  Transcriber,
  captionsAt,
  coverage,
  cutDue,
  dropOverlap,
  dropRepeatedTail,
  fallbackDue,
  hear,
  hearing,
  overlapLength,
  spreadText,
  transcriptCues
} from '../../extension/capture/transcription.js';
import { advancePlayClock } from '../../extension/capture/live.js';
import { addCue } from '../../extension/notes/core.js';
import { createRunner } from '../../extension/background/ai-runner.js';
import { leaseJob } from '../../extension/shared/jobs.js';
import { settingsFrom } from '../../extension/shared/settings.js';
import { KEYS } from '../support/provider-scenarios.mjs';

/* ------------------------------ When it is due ----------------------------- */

test('the fallback is due after 30 s of playback without a caption cue', () => {
  assert.equal(fallbackDue({ captionAt: 0, clock: 29999 }), false);
  assert.equal(fallbackDue({ captionAt: 0, clock: 30000 }), true);
  // A cue at 25 s of play starts the wait again.
  assert.equal(fallbackDue({ captionAt: 25000, clock: 40000 }), false);
  assert.equal(fallbackDue({ captionAt: 25000, clock: 55000 }), true);
  // A lecture that ends with no caption at all is due even when it is short.
  assert.equal(fallbackDue({ captionAt: 0, clock: 12000, ended: true, captioned: false }), true);
  assert.equal(fallbackDue({ captionAt: 0, clock: 12000, ended: true, captioned: true }), false);
});

test('paused time never counts toward the fallback', () => {
  // The engine's play clock: 20 s of play, a 60 s pause, then 9 s more.
  let clock = 0,
    previous = null;
  const at = (second, paused) => {
    const sample = { seconds: second, paused };
    clock = advancePlayClock(clock, previous, sample, second * 1000);
    previous = { ...sample, wall: second * 1000 };
  };
  for (let s = 0; s <= 20; s++) at(s, false);
  for (let s = 21; s <= 80; s++) at(s, true);
  for (let s = 81; s <= 90; s++) at(s, false);
  assert.equal(clock, 29000);
  assert.equal(fallbackDue({ captionAt: 0, clock }), false);
  at(91, false);
  assert.equal(fallbackDue({ captionAt: 0, clock }), true);
});

test('a replay finds the captions the lesson already holds', () => {
  const cues = [
    { start: 10, end: 14, text: 'Held caption.', source: 'player captions' },
    { start: 40, end: 70, text: 'Transcribed.', source: TRANSCRIBED_SOURCE }
  ];
  assert.equal(captionsAt(cues, 12).length, 1);
  assert.equal(captionsAt(cues, 50).length, 0, 'Transcribed text is not a caption');
  assert.equal(captionsAt(cues, 20).length, 0);
});

/* ------------------------------ Segment cuts ------------------------------ */

// Speech: words of 0.35 s with 0.05 s between them, in sentences of 8 to 14 words, with pauses
// of 0.5 to 1.1 s between sentences. Every word is unique, so a repeat is easy to see.
function lecture(seconds) {
  const words = [];
  let t = 0.3,
    i = 0,
    sentence = 0;
  while (t < seconds) {
    const length = 8 + (sentence % 7);
    for (let w = 0; w < length && t < seconds; w++) {
      words.push({ text: `w${i++}${w === length - 1 ? '.' : ''}`, start: t, end: t + 0.35 });
      t += 0.4;
    }
    t += 0.5 + (sentence % 4) * 0.2;
    sentence++;
  }
  return words;
}
const SPEECH = 0.1,
  SILENCE = 0.0005;
const levelAt = (words, t) => (words.some(w => t >= w.start && t < w.end) ? SPEECH : SILENCE);

test('segments are cut at the first pause after 28 s, or at 34 s without one', () => {
  const words = lecture(60);
  let heard = hearing(),
    cut = null;
  for (let ms = 0; ms <= 40000 && !cut; ms += 100) {
    heard = hear(heard, levelAt(words, ms / 1000), ms);
    if (cutDue(ms, heard, ms)) cut = ms;
  }
  assert.ok(cut >= 28000 && cut < 34000, `cut at ${cut} ms`);
  // The cut is inside a pause between sentences, not in a word.
  assert.equal(levelAt(words, cut / 1000), SILENCE);
  // A tone that never pauses is cut at the limit.
  heard = hearing();
  cut = null;
  for (let ms = 0; ms <= 40000 && !cut; ms += 100) {
    heard = hear(heard, 0.7, ms);
    cut = cutDue(ms, heard, ms) && ms;
  }
  assert.equal(cut, TRANSCRIBE_RULES.latest * 1000);
  // Quiet follows the speaker: a soft voice is not a pause.
  heard = hearing();
  for (let ms = 0; ms <= 1000; ms += 100) heard = hear(heard, 0.01, ms);
  assert.equal(heard.quietSince, null);
});

/* -------------------------------- Overlaps -------------------------------- */

test('words repeated across an overlap are dropped once', () => {
  assert.equal(
    dropOverlap('so the gradient points uphill.', 'Points uphill. Then we step down.'),
    'Then we step down.'
  );
  assert.equal(dropOverlap('The end.', 'A new start.'), 'A new start.', 'Nothing in common');
  // The next recording began mid-word: its first word is the end of one already held.
  assert.equal(
    dropOverlap('we compute the gradient update', 'dient update and apply it'),
    'and apply it'
  );
  // The previous recording ended mid-word: the whole word is kept from the next one.
  assert.equal(
    dropOverlap('we compute the gradi', 'the gradient update and apply it'),
    'gradient update and apply it'
  );
  // A fragment alone is not enough to drop a word.
  assert.equal(dropOverlap('the cat', 'at last'), 'at last');
  // Applied in the other order: the earlier segment loses the tail the later one holds.
  assert.equal(
    dropRepeatedTail('so the gradient points uphill.', 'Points uphill. Then we step down.'),
    'so the gradient'
  );
  assert.deepEqual(overlapLength(['a', 'b'], ['c']), { length: 0, fragment: false, cut: false });
});

test('a segment’s text is spread over its time as approximate cues', () => {
  const text =
    'First sentence here. Second one is a bit longer than that. Third. Fourth sentence ends it.';
  const pieces = spreadText(text, 30, 60);
  assert.ok(pieces.length >= 3 && pieces.length <= 6, JSON.stringify(pieces));
  assert.equal(pieces[0].start, 30);
  assert.equal(pieces.at(-1).end, 60);
  for (let i = 1; i < pieces.length; i++) assert.equal(pieces[i].start, pieces[i - 1].end);
  assert.equal(pieces.map(p => p.text).join(' '), text);
  const cues = transcriptCues([], { segment: 's.1', start: 30, end: 60 }, text, 'job');
  assert.ok(cues.every(c => c.source === TRANSCRIBED_SOURCE && /approximate/.test(c.source)));
  assert.deepEqual(
    cues.map(c => c.id),
    cues.map((_, i) => `audio-s.1-${i + 1}`)
  );
  assert.deepEqual(spreadText('   ', 0, 30), []);
  // The first segment after captions drops the caption's words it repeats.
  const after = transcriptCues(
    [],
    { segment: 's.2', start: 60, end: 90, prev: { text: 'as the caption said' } },
    'caption said. And then more.',
    'job'
  );
  assert.equal(after.map(c => c.text).join(' '), 'And then more.');
});

test('coverage measures the share of a span cues already hold', () => {
  const cues = [
    { start: 0, end: 10 },
    { start: 5, end: 20 },
    { start: 25, end: 30 }
  ];
  assert.equal(coverage(cues, 0, 30), 25 / 30);
  assert.equal(coverage(cues, 40, 50), 0);
  assert.equal(coverage([], 0, 0), 1);
});

/* ------------------------------ Replayed runs ------------------------------ */

// A recorder that notes the stretches of the simulated clock it recorded; its "audio" is that list.
function fakeRecorder(now, made) {
  const spans = [];
  let since = now();
  made.push(spans);
  return {
    pause() {
      if (since === null) return;
      spans.push([since, now()]);
      since = null;
    },
    resume() {
      if (since === null) since = now();
    },
    async stop() {
      if (since !== null) spans.push([since, now()]);
      since = null;
      return new Blob([JSON.stringify(spans)], { type: 'audio/webm' });
    }
  };
}

// The transcription service, stubbed: it hears the words whose middle falls in the recorded
// stretches (a word cut in two is guessed whole, as a real model does).
function transcriptionService(words, calls) {
  return async (input, init = {}) => {
    const url = String(input?.url ?? input);
    assert.match(url, /\/audio\/transcriptions$/);
    const spans = JSON.parse(await init.body.get('file').text()).map(([a, b]) => [
      a / 1000,
      b / 1000
    ]);
    calls.push(spans);
    const text = words
      .filter(w => spans.some(([a, b]) => (w.start + w.end) / 2 >= a && (w.start + w.end) / 2 < b))
      .map(w => w.text)
      .join(' ');
    return new Response(JSON.stringify({ text }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
}

function memoryStore(settings, lesson) {
  const records = new Map([
      ['settings', settings],
      ['session:' + lesson.id, lesson]
    ]),
    jobs = new Map(),
    assets = new Map(),
    ledger = [];
  const clone = value => (value === undefined ? undefined : structuredClone(value));
  const store = {
    records,
    jobsMap: jobs,
    assets,
    ledger,
    async get(key) {
      return clone(records.get(key));
    },
    async put(key, value) {
      records.set(key, clone(value));
    },
    async jobs() {
      return [...jobs.values()].map(clone);
    },
    async getAsset(key) {
      return assets.get(key);
    },
    async updateJob(id, change) {
      const job = clone(jobs.get(id));
      const answer = change(job);
      if (answer === null && job) {
        jobs.delete(id);
        assets.delete(job.payload?.assetKey);
      } else if (answer) jobs.set(id, clone(answer));
      return answer;
    },
    async claimJob(id, owner, now, ttl) {
      return store.updateJob(id, job => leaseJob(job, owner, now, ttl) ?? undefined);
    },
    async reserveRequest() {},
    async assertBudget() {},
    async appendLedger(row) {
      ledger.push(row);
    },
    async recordUsage() {}
  };
  return store;
}

// One simulated lecture of `seconds` at 1×: the engine's ticks every second and level readings
// every 100 ms, with `captionsAt(second)` giving the caption cues that arrive then and
// `allowedAt(second)` the `audio` preference or the button.
async function replay({
  seconds,
  captions = () => [],
  allowed = () => 'audio',
  pressAt = null,
  extra = () => {}
}) {
  const words = lecture(seconds),
    calls = [],
    made = [],
    sent = [],
    events = [];
  const lesson = {
    id: 'replay-session',
    course: 'Replay Course',
    courseId: 'replay-course',
    lesson: 'Gradient descent',
    lessonId: 'gd',
    cues: []
  };
  const settings = settingsFrom({
    noteMode: 'realtime',
    provider: 'claude',
    audio: true,
    budgets: { claude: { credit: 20 }, openai: { credit: 20 } }
  });
  const store = memoryStore(settings, lesson);
  let wall = 0,
    created = 0;
  const transcriber = new Transcriber({
    sessionId: lesson.id,
    record: () => fakeRecorder(() => wall, made),
    // As engine.js sendSegment does: the audio is stored and a job queued, oldest first.
    send: async segment => {
      sent.push({ ...segment, at: wall });
      const assetKey = `${lesson.id}:audio:${segment.id}`;
      store.assets.set(assetKey, segment.blob);
      store.jobsMap.set('job-' + segment.id, {
        id: 'job-' + segment.id,
        kind: 'transcribe',
        sessionId: lesson.id,
        payload: {
          assetKey,
          start: segment.start,
          end: segment.end,
          audioSeconds: segment.audioSeconds,
          segment: segment.id,
          prev: segment.prev,
          next: segment.next
        },
        state: 'queued',
        attempts: 0,
        nextAt: 0,
        created: ++created
      });
    },
    started: info => events.push({ started: info.trigger, from: info.from, at: wall }),
    stopped: info => events.push({ stopped: info.seconds, at: wall })
  });
  const runner = createRunner({
    store,
    getKey: async provider => KEYS[provider],
    fetchImpl: transcriptionService(words, calls),
    // As engine.js applyJob does for a transcription.
    applyResult: async ({ jobId }) => {
      const job = store.jobsMap.get(jobId),
        current = store.records.get('session:' + lesson.id);
      for (const cue of transcriptCues(current.cues, job.payload, job.output.text, job.id))
        addCue(current.cues, cue);
      await store.updateJob(jobId, () => null);
      return { ok: true };
    }
  });
  const held = [];
  for (let ms = 0; ms <= seconds * 1000; ms += 100) {
    wall = ms;
    if (ms % 1000 === 0) {
      const second = ms / 1000,
        arrived = captions(second);
      held.push(...arrived);
      if (pressAt === second) await transcriber.start('button');
      await transcriber.tick({
        wall,
        clock: ms,
        seconds: second,
        rate: 1,
        paused: false,
        seek: false,
        arrived,
        cues: held,
        ended: false,
        captioned: held.length > 0,
        notesOn: true,
        possible: true,
        allowed: allowed(second)
      });
      await extra(second, { transcriber, store, calls, runner });
    }
    await transcriber.level(levelAt(words, ms / 1000), ms);
  }
  await transcriber.stop({ wall, seconds });
  await runner.pump();
  const text = store.records
    .get('session:' + lesson.id)
    .cues.map(c => c.text)
    .join(' ');
  return { words, calls, made, sent, events, store, transcriber, text, lesson };
}

const spoken = text => text.match(/w\d+/g) || [];
const repeats = list => list.filter((w, i) => list.indexOf(w) !== i);

test('ten minutes without captions: about 20 calls, every word once', async () => {
  const run = await replay({ seconds: 600 });
  assert.ok(
    run.calls.length >= 18 && run.calls.length <= 22,
    `${run.calls.length} transcription calls`
  );
  const heard = spoken(run.text);
  assert.deepEqual(repeats(heard), [], 'No word appears twice');
  const said = run.words.filter(w => w.end <= 599.5).map(w => w.text.replace('.', ''));
  assert.deepEqual(
    said.filter(w => !heard.includes(w)),
    [],
    'Nothing is lost'
  );
  // Segments start at the cut and the one before records 1 s more.
  const spans = run.calls.map(s => [s[0][0], s.at(-1)[1]]);
  for (let i = 1; i < spans.length; i++)
    assert.ok(
      Math.abs(spans[i - 1][1] - spans[i][0] - TRANSCRIBE_RULES.overlap) < 0.15,
      `overlap ${spans[i - 1][1] - spans[i][0]}`
    );
  // Every cut but the last is at least 28 s from the previous one.
  for (let i = 1; i < spans.length - 1; i++) assert.ok(spans[i][0] - spans[i - 1][0] >= 27.9);
  // The fallback started automatically after 30 s and sent the first 30 s too.
  assert.deepEqual(run.events[0], { started: 'automatic', from: 0, at: 30000 });
  assert.equal(spans[0][0], 0);
  // Ledger rows: the transcription step, its audio's length, no images.
  assert.equal(run.store.ledger.length, run.calls.length);
  for (const row of run.store.ledger) {
    assert.equal(row.step, 'transcription');
    assert.equal(row.provider, 'openai');
    assert.equal(row.model, 'gpt-4o-mini-transcribe');
    assert.equal(row.images, 0);
    assert.ok(row.audioSeconds > 0 && row.audioSeconds <= TRANSCRIBE_RULES.latest + 1.2);
  }
  const billed = run.store.ledger.reduce((n, r) => n + r.audioSeconds, 0);
  assert.ok(Math.abs(billed - (600 + run.calls.length - 1)) < 2, `${billed} s billed`);
  assert.equal(run.store.jobsMap.size, 0);
  assert.equal(run.store.assets.size, 0, 'Sent audio is deleted with its job');
});

test('captions arriving at 2:00 stop the recorder and no further call is made', async () => {
  let atTwo = null;
  // At 2:00 the player's track loads: its cues up to the furthest point played arrive at once,
  // then one cue every 4 s as playback reaches it.
  const captions = second =>
    second === 120
      ? Array.from({ length: 31 }, (_, i) => ({
          start: i * 4,
          end: i * 4 + 4,
          text: `caption ${i}`
        }))
      : second > 120 && second % 4 === 0
        ? [{ start: second, end: second + 4, text: `caption ${second / 4}` }]
        : [];
  const run = await replay({
    seconds: 300,
    captions,
    extra: async (second, { transcriber, runner, calls }) => {
      if (second === 121) {
        await runner.pump();
        atTwo = calls.length;
        assert.equal(transcriber.active, false);
        assert.equal(transcriber.offer, false);
      }
    }
  });
  assert.ok(atTwo >= 3 && atTwo <= 5, `${atTwo} calls before captions`);
  assert.equal(run.calls.length, atTwo, 'No call after the captions arrived');
  assert.equal(run.events.filter(e => e.stopped !== undefined).length, 1);
  assert.equal(run.events.at(-1).stopped, 120);
  // The recorder that was transcribing stopped at 2:00; any later one is a local buffer that
  // never left the machine.
  assert.ok(run.sent.every(s => s.at <= 120000));
  assert.deepEqual(repeats(spoken(run.text)), []);
});

test('on-screen captions at 2:00 still send the audio they do not cover', async () => {
  // Captions turned on at 2:00 show only what is said from then on.
  const captions = second =>
    second >= 120 && second % 3 === 0
      ? [{ start: second, end: second + 0.5, text: `shown ${second}` }]
      : [];
  const run = await replay({ seconds: 200, captions });
  const heard = spoken(run.text);
  const said = run.words.filter(w => w.end <= 119.5).map(w => w.text.replace('.', ''));
  assert.deepEqual(
    said.filter(w => !heard.includes(w)),
    [],
    'The stretch before the captions is transcribed to its end'
  );
  assert.ok(run.sent.every(s => s.at <= 120000));
  assert.deepEqual(repeats(heard), []);
});

test('with audio off nothing is sent until the button, then the whole stretch from its start', async () => {
  let offered = null,
    before = null;
  const run = await replay({
    seconds: 240,
    allowed: second => (second >= 180 ? 'button' : false),
    pressAt: 180,
    extra: async (second, { transcriber, runner, calls, store }) => {
      if (second === 31) offered = transcriber.state.offer;
      if (second === 179) {
        await runner.pump();
        before = { calls: calls.length, jobs: store.jobsMap.size };
      }
    }
  });
  assert.equal(offered, true, 'The panel offers the button after 30 s without captions');
  assert.deepEqual(before, { calls: 0, jobs: 0 }, 'No call and no queued audio before the button');
  assert.deepEqual(
    run.events.map(e => e.started),
    ['button']
  );
  assert.equal(run.events[0].from, 0, 'From the start of the stretch without captions');
  const heard = spoken(run.text);
  const said = run.words.filter(w => w.end <= 239.5).map(w => w.text.replace('.', ''));
  assert.deepEqual(
    said.filter(w => !heard.includes(w)),
    []
  );
  assert.deepEqual(repeats(heard), []);
  assert.ok(run.calls.length >= 7 && run.calls.length <= 9, `${run.calls.length} calls`);
});

test('kept audio is dropped when captions arrive or the lesson is left untranscribed', async () => {
  const made = [],
    sent = [];
  let wall = 0;
  const t = new Transcriber({
    sessionId: 's',
    record: () => fakeRecorder(() => wall, made),
    send: async segment => void sent.push(segment)
  });
  const tick = (second, extra = {}) =>
    t.tick({
      wall: (wall = second * 1000),
      clock: second * 1000,
      seconds: second,
      rate: 1,
      paused: false,
      notesOn: true,
      possible: true,
      allowed: false,
      ...extra
    });
  for (let s = 0; s <= 40; s++) {
    await tick(s);
    for (let ms = 100; ms < 1000; ms += 100) await t.level(0.1, (wall = s * 1000 + ms));
  }
  assert.equal(t.offer, true);
  assert.ok(t.holding);
  await tick(41, { arrived: [{ start: 41, end: 44, text: 'A caption.' }] });
  assert.equal(t.offer, false, 'A cue cancels the fallback');
  assert.equal(t.held.length, 0, 'Kept audio is dropped when captions arrive');
  // No captions again for 40 s, then the lesson is left without pressing the button.
  for (let s = 42; s <= 85; s++) await tick(s);
  assert.equal(t.offer, true);
  await t.end({ wall, seconds: 85 });
  assert.equal(t.holding, false);
  assert.deepEqual(sent, [], 'Nothing left the machine');
});

test('silence is not sent, and note mode Off keeps nothing', async () => {
  const made = [],
    sent = [];
  let wall = 0;
  const t = new Transcriber({
    sessionId: 's',
    record: () => fakeRecorder(() => wall, made),
    send: async segment => void sent.push(segment)
  });
  for (let s = 0; s <= 70; s++) {
    await t.tick({
      wall: (wall = s * 1000),
      clock: s * 1000,
      seconds: s,
      rate: 1,
      notesOn: true,
      possible: true,
      allowed: 'audio'
    });
    for (let ms = 100; ms < 1000; ms += 100) await t.level(0, (wall = s * 1000 + ms));
  }
  assert.equal(t.active, true);
  await t.stop({ wall, seconds: 70 });
  assert.deepEqual(sent, [], 'A silent stretch makes no call');
  await t.tick({
    wall: (wall = 71000),
    clock: 71000,
    seconds: 71,
    rate: 1,
    notesOn: false,
    possible: true,
    allowed: 'audio'
  });
  assert.equal(t.active, false);
  assert.equal(t.holding, false);
  const opened = made.length;
  await t.level(0.1, (wall = 71500));
  assert.equal(made.length, opened, 'No recorder starts while note mode is Off');
});

test('a player pause pauses the segment instead of cutting it', async () => {
  const made = [],
    sent = [];
  let wall = 0;
  const t = new Transcriber({
    sessionId: 's',
    record: () => fakeRecorder(() => wall, made),
    send: async segment => void sent.push(segment)
  });
  let position = 0;
  for (let s = 0; s <= 90; s++) {
    const paused = s >= 20 && s < 50;
    await t.tick({
      wall: (wall = s * 1000),
      clock: s * 1000 - Math.min(30, Math.max(0, s - 20)) * 1000,
      seconds: position,
      rate: 1,
      paused,
      notesOn: true,
      possible: true,
      allowed: 'audio'
    });
    for (let ms = 100; ms < 1000; ms += 100) await t.level(0.1, (wall = s * 1000 + ms));
    if (!paused) position++;
  }
  await t.stop({ wall, seconds: position });
  // 30 s of pause add no audio: the first segment holds 34 s of play (and its 1-s overlap)
  // over 65 s of wall time, in two stretches.
  assert.equal(made[0].length, 2);
  const audio = TRANSCRIBE_RULES.latest + TRANSCRIBE_RULES.overlap;
  assert.ok(Math.abs(sent[0].audioSeconds - audio) < 0.15, String(sent[0].audioSeconds));
  assert.equal(sent[0].start, 0);
});

test('a short lecture without any caption is transcribed when its video ends', async () => {
  const made = [],
    sent = [];
  let wall = 0;
  const t = new Transcriber({
    sessionId: 's',
    record: () => fakeRecorder(() => wall, made),
    send: async segment => void sent.push(segment)
  });
  for (let s = 0; s <= 21; s++) {
    const paused = s >= 20;
    await t.tick({
      wall: (wall = s * 1000),
      clock: Math.min(s, 20) * 1000,
      seconds: Math.min(s, 20),
      rate: 1,
      paused,
      ended: s >= 19,
      captioned: false,
      notesOn: true,
      possible: true,
      allowed: 'audio'
    });
    if (!paused)
      for (let ms = 100; ms < 1000; ms += 100) await t.level(0.1, (wall = s * 1000 + ms));
  }
  assert.equal(t.active, true);
  assert.equal(sent.length, 1, 'Sent when the video stops at its end, not when it is left');
  assert.deepEqual([sent[0].start, sent[0].end], [0, 20]);
});

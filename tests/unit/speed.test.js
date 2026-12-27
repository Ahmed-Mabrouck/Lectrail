/**
 * @file Speed-aware timing. The play clock counts video time: real
 * time while the video plays, times the player's speed (live.js advancePlayClock). Every timed
 * rule reads it, so at 0.75×, 1.5× or 2× Lectrail sees as much video per rule as at 1×: the
 * real-time draft trigger, the Interval and Hybrid windows, the screenshot gap and cap, and the
 * transcription fallback. The protected-player check and transcription segments stay real time.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPTURE_RULES,
  PLAY_RATE,
  VisualTracker,
  advancePlayClock,
  draftDue,
  draftPlan,
  intervalDue,
  playRate,
  screenDue,
  screenSeen,
  screenWatch
} from '../../extension/capture/live.js';
import { intervalMs, windowStart } from '../../extension/ai/interval.js';
import { rewriteDue } from '../../extension/ai/hybrid.js';
import {
  TRANSCRIBE_RULES,
  Transcriber,
  fallbackDue
} from '../../extension/capture/transcription.js';
import { ledgerHourly } from '../../extension/ai/note-cost.js';

const SPEEDS = [0.75, 1.5, 2];

// The engine's ticks (engine.js tick): one each second of real time while recording. Each
// stretch is { seconds (real), rate, paused }; a new speed is first read at the stretch's first
// tick. Each tick has its wall time, its sample, the play clock (video time, ms) and the
// real-time play clock the black-screen check reads (engine.js screenClock).
function* player(stretches) {
  let previous = null,
    clock = 0,
    real = 0,
    wall = 0;
  for (const { seconds, rate = 1, paused = false } of stretches)
    for (let i = 0; i < seconds; i++) {
      const sample = { rate, paused };
      clock = advancePlayClock(clock, previous, sample, wall);
      real = advancePlayClock(real, previous, sample, wall, { speed: false });
      yield { wall, sample, clock, real };
      previous = { ...sample, wall };
      wall += 1000;
    }
}
const clockAfter = stretches => [...player(stretches)].at(-1).clock;

/* -------------------------------- The play clock -------------------------------- */

test('the play clock counts video time: real time times the player’s speed', () => {
  // 61 ticks are 60 s of real time between the first and the last.
  for (const rate of [0.75, 1, 1.5, 2])
    assert.equal(clockAfter([{ seconds: 61, rate }]), 60000 * rate, `${rate}×`);
  const tick = (wall, rate) => ({ wall, paused: false, ...(rate === undefined ? {} : { rate }) });
  assert.equal(advancePlayClock(0, tick(1000), tick(2000), 2000), 1000, 'no speed read: 1×');
  assert.equal(
    advancePlayClock(5000, tick(1000, 2), tick(600000, 2), 600000),
    11000,
    'a gap after a sleep still counts as one tick'
  );
  assert.equal(
    advancePlayClock(0, tick(0, 0), tick(1000, 0), 1000),
    0,
    'a speed of 0 plays nothing'
  );
  // The real-time clock of the black-screen check ignores the speed.
  assert.equal(advancePlayClock(0, tick(0, 2), tick(1000, 2), 1000, { speed: false }), 1000);
  // The factor: a missing or unreadable speed is 1×; any other stays in the browser's range.
  for (const missing of [undefined, null, '', NaN, 'fast', -1, Infinity])
    assert.equal(playRate(missing), 1, String(missing));
  assert.equal(playRate(0), 0);
  assert.equal(playRate('1.5'), 1.5);
  assert.equal(playRate(0.01), PLAY_RATE.min);
  assert.equal(playRate(100), PLAY_RATE.max);
});

test('a speed change counts each stretch at its own speed, and a pause counts nothing', () => {
  // 30 s at 1×, then 30 s at 2×: the tick that first reads 2× counts half its second at each.
  assert.equal(
    clockAfter([
      { seconds: 31, rate: 1 },
      { seconds: 30, rate: 2 }
    ]),
    30000 + 1500 + 29 * 2000
  );
  // 20 s at 2×, a minute paused, then 20 s more: only the playing seconds count, at their speed.
  const ticks = [
    ...player([
      { seconds: 21, rate: 2 },
      { seconds: 60, rate: 2, paused: true },
      { seconds: 21, rate: 2 }
    ])
  ];
  assert.equal(ticks[20].clock, 40000);
  assert.equal(ticks[81].clock, 40000, 'the pause and the tick that resumes add nothing');
  assert.equal(ticks.at(-1).clock, 80000);
  assert.equal(ticks.at(-1).real, 40000);
});

/* ------------------------------- Note triggers ------------------------------- */

// A lesson whose speech so far is drafted, with one screenshot waiting since the first tick.
const waitingShot = () => ({
  cues: [{ id: 'a', start: 0, end: 10, text: 'Drafted already.' }],
  processedCueIds: ['a'],
  frames: [{ id: 'shot', seconds: 12, capturedAt: 0 }],
  lastCueAt: 0,
  playClock: 0
});
const firstDue = (stretches, due) => {
  for (const t of player(stretches)) if (due(t)) return t;
  return null;
};

test('a waiting screenshot starts a draft after 20 s of video without speech, at any speed', () => {
  for (const rate of [1, ...SPEEDS]) {
    const s = waitingShot(),
      t = firstDue([{ seconds: 100, rate }], t => draftDue(s, 45, { now: t.clock }));
    assert.equal(t.wall, Math.ceil(20 / rate) * 1000, `${rate}×`);
    assert.ok(t.clock >= 20000 && t.clock - 1000 * rate < 20000, `${rate}×: ${t.clock}`);
  }
  // The speed changes while the screenshot waits: 5 s at 1×, then 2×.
  const s = waitingShot(),
    t = firstDue(
      [
        { seconds: 6, rate: 1 },
        { seconds: 60, rate: 2 }
      ],
      t => draftDue(s, 45, { now: t.clock })
    );
  assert.deepEqual([t.wall, t.clock], [13000, 20500]);
});

test('a draft starts after 45 s of new speech, which is video time at any speed', () => {
  // Captions of 5 s each arrive once playback passes their end.
  const cues = Array.from({ length: 20 }, (_, i) => ({
    id: `c${i}`,
    start: i * 5,
    end: i * 5 + 5,
    text: `Line ${i}.`
  }));
  for (const rate of [1, ...SPEEDS]) {
    const s = { cues: [], frames: [] },
      t = firstDue([{ seconds: 200, rate }], t => {
        s.cues = cues.filter(c => c.end <= t.clock / 1000);
        return draftDue(s, 45, { now: t.clock });
      });
    assert.equal(t.wall, Math.ceil(45 / rate) * 1000, `${rate}×`);
  }
});

test('an Interval window holds noteInterval minutes of video, with a speed change or a pause in it', () => {
  const ms = intervalMs({ noteMode: 'interval', noteInterval: 5 });
  const dueAt = stretches => {
    const s = {
      cues: [{ id: 'a', start: 0, end: 4, text: 'Waiting.' }],
      frames: [],
      intervalFrom: null
    };
    return firstDue(stretches, t => {
      s.playClock = t.clock;
      const from = windowStart(s, t.clock);
      if (from != null) s.intervalFrom = from;
      return intervalDue(s, ms);
    });
  };
  for (const rate of [1, ...SPEEDS]) {
    const t = dueAt([{ seconds: 1000, rate }]);
    assert.deepEqual([t.wall, t.clock], [(300 / rate) * 1000, ms], `${rate}×`);
  }
  // Two minutes at 1×, then 2×: due after 3.5 minutes of real time, not 5.
  let t = dueAt([
    { seconds: 121, rate: 1 },
    { seconds: 1000, rate: 2 }
  ]);
  assert.deepEqual([t.wall, t.clock], [211000, 301500]);
  // A minute at 2×, two minutes paused, then 2× again: the pause adds nothing.
  t = dueAt([
    { seconds: 61, rate: 2 },
    { seconds: 120, paused: true, rate: 2 },
    { seconds: 1000, rate: 2 }
  ]);
  assert.deepEqual([t.wall, t.clock], [271000, ms]);
});

test('a Hybrid stretch lasts noteInterval minutes of video, with a speed change in it', () => {
  const settings = { noteMode: 'hybrid', noteInterval: 5 };
  const endsAt = stretches => {
    const s = { hybrid: { from: 0 }, result: { sections: [] } };
    return firstDue(stretches, t => {
      s.playClock = t.clock;
      return rewriteDue(s, settings);
    });
  };
  for (const rate of [1, ...SPEEDS]) {
    const t = endsAt([{ seconds: 1000, rate }]);
    assert.deepEqual([t.wall, t.clock], [(300 / rate) * 1000, 300000], `${rate}×`);
  }
  const t = endsAt([
    { seconds: 121, rate: 1 },
    { seconds: 1000, rate: 1.5 }
  ]);
  // 120 s, then 1.25 s for the tick that reads 1.5×, then 1.5 s a tick: 180 s more of video.
  assert.deepEqual([t.wall, t.clock], [241000, 301250]);
});

// Twenty minutes of video: speech in 5-s captions, a silent demo from 8:00 to 10:00 with a
// screenshot every 15 s, and speech again.
function lectureEvidence() {
  const cues = [],
    frames = [];
  for (let s = 0; s < 1200; s += 5)
    if (s < 480 || s >= 600) cues.push({ id: `c${s}`, start: s, end: s + 5, text: `Line ${s}.` });
  for (let s = 480; s < 600; s += 15) frames.push({ id: `f${s}`, seconds: s });
  return { cues, frames };
}
// The calls the trigger makes for that lecture (engine.js draftLesson), each taking everything
// waiting. `clock` picks the clock the rules read.
function noteCalls(mode, stretches, clock = t => t.clock) {
  const { cues, frames } = lectureEvidence(),
    interval = mode === 'interval' ? intervalMs({ noteMode: mode, noteInterval: 5 }) : null,
    s = { cues: [], frames: [], processedCueIds: [], processedFrameIds: [], intervalFrom: null };
  let calls = 0;
  for (const t of player(stretches)) {
    const now = clock(t),
      video = t.clock / 1000;
    s.playClock = now;
    for (const c of cues)
      if (c.end <= video && !s.cues.includes(c)) {
        s.cues.push(c);
        s.lastCueAt = now;
      }
    for (const f of frames)
      if (f.seconds <= video && !s.frames.some(x => x.id === f.id))
        s.frames.push({ ...f, capturedAt: now });
    if (interval) {
      const from = windowStart(s, now);
      if (from != null) s.intervalFrom = from;
    }
    if (!draftPlan(s, [], 45, { interval }).due) continue;
    calls++;
    s.processedCueIds = s.cues.map(c => c.id);
    s.processedFrameIds = s.frames.map(f => f.id);
    s.intervalFrom = null;
  }
  return calls;
}

test('calls per minute of video match 1× at every speed, a speed change included', () => {
  const real = seconds => [{ seconds, rate: 1 }];
  for (const mode of ['realtime', 'interval']) {
    const base = noteCalls(mode, real(1201));
    assert.ok(base > 0);
    for (const rate of SPEEDS)
      assert.equal(noteCalls(mode, [{ seconds: 1200 / rate + 1, rate }]), base, `${mode} ${rate}×`);
    assert.equal(
      noteCalls(mode, [
        { seconds: 301, rate: 1 },
        { seconds: 451, rate: 2 }
      ]),
      base,
      `${mode}, 1× then 2×`
    );
  }
  // On the computer's clock, 2× would make half the Interval calls, each over twice the video.
  assert.ok(
    noteCalls('interval', [{ seconds: 601, rate: 2 }], t => t.real) <
      noteCalls('interval', real(1201))
  );
});

/* -------------------------------- Screenshots -------------------------------- */

const W = CAPTURE_RULES.width,
  H = CAPTURE_RULES.height;
// A slide on which a bullet (six cells of the tracker's grid) appears every `every` seconds of
// video, up to 18 of them.
function slideAt(seconds, every) {
  const img = new Float64Array(W * H).fill(100),
    bullets = Math.min(18, Math.floor(seconds / every));
  for (let k = 0; k < bullets; k++) {
    const row = k % 9,
      col = Math.floor(k / 9);
    for (let y = row * 6 + 1; y < row * 6 + 5; y++)
      for (let x = col * 48 + 6; x < col * 48 + 42; x++) img[y * W + x] = 160;
  }
  return img;
}
// A new full-screen picture (a cut to a new slide or scene) every `every` seconds of video.
function sceneAt(seconds, every) {
  let seed = ((Math.floor(seconds / every) + 1) * 2654435761) >>> 0;
  return Float64Array.from({ length: W * H }, () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed % 256;
  });
}
// Automatic screenshots as engine.js captureFrame takes them: one look a tick while the video
// plays, at the picture the video shows then. Returns the play clock of each one kept. `clock`
// picks the clock the tracker is given.
function shots(picture, stretches, limits, clock = t => t.clock) {
  const tracker = new VisualTracker(),
    kept = [];
  tracker.limit(limits);
  for (const t of player(stretches)) {
    if (t.sample.paused) continue;
    const pixels = picture(t.clock / 1000, t),
      now = clock(t);
    if (!tracker.observe(pixels, false, now)) continue;
    tracker.keep(pixels, false, now);
    kept.push(t.clock);
  }
  return kept;
}
const spacing = kept => Math.min(...kept.slice(1).map((t, i) => t - kept[i]));

test('the screenshot gap counts video time: as many screenshots per minute of video as at 1×', () => {
  const limits = { gapSeconds: 8, perMinute: 30 },
    bullets = seconds => slideAt(seconds, 10),
    at1 = shots(bullets, [{ seconds: 181, rate: 1 }], limits);
  assert.equal(at1.length, 18, 'the first picture and one for each bullet but the last');
  for (const rate of SPEEDS) {
    const kept = shots(bullets, [{ seconds: 180 / rate + 1, rate }], limits);
    assert.equal(kept.length, at1.length, `${rate}×`);
    assert.ok(spacing(kept) >= 8000, `${rate}×: at least 8 s of video apart`);
  }
  // On the computer's clock, 2× would leave 16 s of video between screenshots and miss bullets.
  assert.ok(shots(bullets, [{ seconds: 91, rate: 2 }], limits, t => t.real).length < at1.length);
  // A paused stretch in the middle changes nothing.
  assert.equal(
    shots(bullets, [
      { seconds: 46, rate: 2 },
      { seconds: 30, rate: 2, paused: true },
      { seconds: 46, rate: 2 }
    ]).length,
    at1.length
  );
});

test('a speed change inside the gap: the next screenshot waits 8 s of video, not 8 s', () => {
  // A blank slide is kept at once; a bullet appears a second later and settles, then waits for the
  // gap. The speed goes from 1× to 2× three seconds in.
  const picture = (seconds, t) => slideAt(t.wall ? 10 : 0, 10),
    kept = shots(
      picture,
      [
        { seconds: 4, rate: 1 },
        { seconds: 20, rate: 2 }
      ],
      { gapSeconds: 8, perMinute: 30 }
    );
  // Clock: 0, 1000, 2000, 3000, 4500, 6500, 8500: kept at the first tick 8 s of video on.
  assert.deepEqual(kept, [0, 8500]);
});

test('the per-minute cap counts video time: as many screenshots per minute of video as at 1×', () => {
  // A new slide every 8 s of video, more than a cap of 3 a minute allows.
  const limits = { gapSeconds: 8, perMinute: 3 },
    slides = seconds => sceneAt(seconds, 8),
    at1 = shots(slides, [{ seconds: 241, rate: 1 }], limits);
  assert.equal(at1.length, 12, 'three in each of the four minutes');
  const window = kept =>
    Math.max(...kept.map(t => kept.filter(u => u >= t && u - t < 60000).length));
  for (const rate of SPEEDS) {
    const kept = shots(slides, [{ seconds: 240 / rate + 1, rate }], limits);
    assert.equal(kept.length, at1.length, `${rate}×`);
    assert.equal(window(kept), 3, `${rate}×: at most 3 in any minute of video`);
  }
  // On the computer's clock, 2× would allow 3 per two minutes of video.
  assert.ok(shots(slides, [{ seconds: 121, rate: 2 }], limits, t => t.real).length < at1.length);
});

test('the protected-player check counts real time, whatever the speed', () => {
  const run = (rate, clock) => {
    let watch = screenWatch();
    const notices = [],
      looks = [];
    for (const t of player([{ seconds: 70, rate }])) {
      if (!screenDue(watch, clock(t))) continue;
      const seen = screenSeen(watch, {
        black: true,
        guarded: true,
        clock: clock(t),
        seconds: t.clock / 1000
      });
      watch = seen.watch;
      looks.push(t.wall);
      if (seen.notice) notices.push([t.wall, seen.notice]);
    }
    return { notices, looks };
  };
  for (const rate of [1, 2, 4]) {
    const { notices, looks } = run(rate, t => t.real);
    assert.deepEqual(notices, [[5000, 'blocked']], `${rate}×: after 5 s of playback`);
    assert.deepEqual(looks, [0, 1000, 2000, 3000, 4000, 5000, 35000, 65000], `${rate}×`);
  }
  // On the video clock, looks a second apart at 4× would be 4 s apart, more than the check allows
  // between looks of one black stretch: the block would never be found.
  assert.deepEqual(run(4, t => t.clock).notices, []);
});

/* ------------------------------- Transcription ------------------------------- */

test('the transcription fallback waits 30 s of video; its segments stay 30 s of real audio', async () => {
  for (const rate of [1, ...SPEEDS]) {
    const t = firstDue([{ seconds: 100, rate }], t =>
      fallbackDue({ captionAt: 0, clock: t.clock })
    );
    assert.equal(t.wall, Math.ceil(30 / rate) * 1000, `${rate}×`);
  }
  // At 2×, with no captions: automatic after 15 s, and the first segment is cut by its real
  // length (audio is sent and billed by its length), so it holds twice as much video.
  const sent = [],
    started = [];
  const t = new Transcriber({
    sessionId: 'speed',
    record: () => ({ pause() {}, resume() {}, stop: async () => new Blob(['audio']) }),
    send: async segment => sent.push(segment),
    started: info => started.push(info)
  });
  for (const tick of player([{ seconds: 40, rate: 2 }]))
    await t.tick({
      wall: tick.wall,
      clock: tick.clock,
      seconds: tick.clock / 1000,
      rate: 2,
      paused: false,
      seek: false,
      arrived: [],
      cues: [],
      ended: false,
      captioned: false,
      notesOn: true,
      possible: true,
      allowed: 'audio'
    });
  assert.equal(started[0].wall, 15000);
  const [first] = sent;
  assert.equal(first.audioSeconds, TRANSCRIBE_RULES.latest + TRANSCRIBE_RULES.overlap);
  assert.equal(first.end - first.start, 2 * first.audioSeconds);
});

/* ------------------------------- Cost per hour ------------------------------- */

test('an hour of video watched at 2× counts as an hour in the ledger’s cost per hour', () => {
  const playClock = clockAfter([{ seconds: 1801, rate: 2 }]);
  assert.equal(playClock, 3_600_000);
  const rows = [{ provider: 'claude', step: 'draft', lectureId: 'l', cost: 0.05 }],
    lectures = [{ id: 's', lessonId: 'l', noteMode: 'realtime', playClock }];
  assert.deepEqual(ledgerHourly(rows, lectures, { mode: 'realtime', provider: 'claude' }), {
    usd: 0.05,
    hours: 1
  });
});

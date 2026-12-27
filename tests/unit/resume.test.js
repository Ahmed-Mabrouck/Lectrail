/**
 * @file Resume after a crash or restart (resume.js): what is kept of a recording, and
 * what a new engine does with it. The engine itself runs in the browser smoke tests (the native
 * smoke closes the engine's document mid-lecture); here are the rules it follows. No network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { addCue } from '../../extension/notes/core.js';
import { CAPTURE_RULES, VisualTracker, advancePlayClock } from '../../extension/capture/live.js';
import {
  TRANSCRIBE_RULES,
  Transcriber,
  fallbackDue
} from '../../extension/capture/transcription.js';
import { badgeFor } from '../../extension/background/ai-runner.js';
import {
  RESUME_RULES,
  RESUME_TEXT,
  RESUME_VERSION,
  nextLook,
  resumeBlock,
  resumeGap,
  resumePlan,
  resumeRecord,
  resumeTab,
  resumedCaptionAt
} from '../../extension/capture/resume.js';

const W = CAPTURE_RULES.width,
  H = CAPTURE_RULES.height;
// A slide: a plain background with a block of text at `x`, as a 96×54 grayscale thumbnail.
function slide(x, value = 210) {
  const img = new Float64Array(W * H).fill(30.333);
  for (let j = 10; j < 40; j++) for (let i = x; i < x + 30; i++) img[j * W + i] = value;
  return img;
}
// Shows `picture` to the tracker once a second of video for `seconds`, from play clock `from`
// (ms), keeping what it asks for, as engine.js captureFrame does. Returns how many were kept.
function show(tracker, picture, seconds, from) {
  let kept = 0;
  for (let t = 0; t < seconds; t++) {
    const now = from + t * 1000;
    if (tracker.observe(picture, false, now)) {
      tracker.keep(picture, false, now);
      kept++;
    }
  }
  return kept;
}
// What IndexedDB gives back: a structured clone.
const stored = value => structuredClone(value);

const lesson = {
  id: 'lecture-7',
  lesson: 'Gradient descent',
  identity: 'udemy:www.udemy.com/course/ml/learn:lecture:7',
  url: 'https://www.udemy.com/course/ml/learn/lecture/7#overview',
  platform: 'udemy',
  courseId: 'ml',
  playClock: 95000,
  lastSeconds: 130,
  cues: [{ id: 'c1', start: 120, end: 124, text: 'The gradient points uphill.' }],
  result: { summary: 'Notes', sections: [] },
  personalNotes: 'Mine'
};

test('the record says which lecture records where, with the tracker, and nothing else', () => {
  const tracker = new VisualTracker();
  show(tracker, slide(10), 4, 0);
  const record = stored(
    resumeRecord(lesson, { tabId: 41, visuals: tracker.snapshot(), at: 1700000000000 })
  );
  assert.deepEqual(Object.keys(record).sort(), [
    'at',
    'courseId',
    'identity',
    'lesson',
    'local',
    'platform',
    'sessionId',
    'tabId',
    'url',
    'version',
    'visuals'
  ]);
  assert.equal(record.version, RESUME_VERSION);
  assert.equal(record.sessionId, 'lecture-7');
  assert.equal(record.tabId, 41);
  assert.equal(record.local, false);
  // No captions, notes or the learner's own words: those stay in the lesson record.
  assert.doesNotMatch(JSON.stringify(record), /uphill|Notes|Mine/);
  // Thumbnails as bytes: a fifth of their size as numbers.
  assert.ok(record.visuals.retained instanceof Uint8Array);
  assert.equal(record.visuals.retained.length, W * H);
  assert.equal(resumeRecord(lesson, { tabId: undefined }).tabId, null);
});

test('a resumed tracker does not take the screen it last kept again', () => {
  const before = new VisualTracker();
  assert.equal(show(before, slide(10), 6, 0), 1, 'the slide is kept once');
  const snapshot = stored(before.snapshot());
  // The engine stops and a new one starts: the same slide is still on screen.
  const resumed = new VisualTracker().restore(snapshot);
  assert.equal(show(resumed, slide(10), 6, 6000), 0, 'not kept twice');
  // Without the snapshot (a manual start after a pause), it would be kept again.
  assert.equal(show(new VisualTracker(), slide(10), 6, 6000), 1);
  // A real change after the resume is still kept.
  assert.equal(show(resumed, slide(55), 6, 12000), 1);
});

test('a slide that returns after the resume is matched against the screens kept before it', () => {
  const before = new VisualTracker();
  show(before, slide(5), 6, 0);
  show(before, slide(60), 12, 6000);
  const resumed = new VisualTracker().restore(stored(before.snapshot()));
  // Slide 5 comes back: it is one of the recent screens, so it is not taken again.
  assert.equal(show(resumed, slide(5), 6, 30000), 0);
});

test('the per-minute cap and the gap count the screenshots kept before the resume', () => {
  const rules = { perMinute: 2, minGapMs: 0 };
  const before = new VisualTracker(rules);
  assert.equal(show(before, slide(5), 4, 0), 1);
  assert.equal(show(before, slide(35), 4, 4000), 1);
  const resumed = new VisualTracker(rules).restore(stored(before.snapshot()));
  assert.deepEqual(resumed.autoTimes.length, 2);
  // Two were kept in this minute of video: a third waits for the minute to pass.
  assert.equal(show(resumed, slide(65), 4, 10000), 0);
  assert.equal(show(resumed, slide(65), 4, 62000), 1);
});

test('the tracker changes version only when what a snapshot holds changes', () => {
  const tracker = new VisualTracker();
  const start = tracker.version;
  show(tracker, slide(10), 6, 0);
  const kept = tracker.version;
  assert.ok(kept > start, 'a kept screen is a change');
  show(tracker, slide(10), 6, 6000);
  assert.equal(tracker.version, kept, 'the same screen is not');
  assert.ok(new VisualTracker().restore(tracker.snapshot()).version > 0);
  assert.equal(new VisualTracker().restore(null).retained, null, 'nothing to restore');
});

test('the same lecture resumes; another lecture starting leaves the interrupted one', () => {
  const record = resumeRecord(lesson, { tabId: 41 });
  assert.deepEqual(resumePlan(record, 'lecture-7'), { same: true, leave: null });
  assert.deepEqual(resumePlan(record, 'lecture-8'), { same: false, leave: 'lecture-7' });
  // No interrupted recording: nothing is resumed or left.
  assert.deepEqual(resumePlan(null, 'lecture-8'), { same: false, leave: null });
  assert.deepEqual(resumePlan(undefined, 'lecture-7'), { same: false, leave: null });
});

test('a lecture deleted or moved to Trash meanwhile is not resumed', () => {
  const record = resumeRecord(lesson, { tabId: 41 });
  assert.equal(resumeBlock(record, lesson), null);
  assert.equal(resumeBlock(null, lesson), 'none');
  assert.equal(resumeBlock(record, undefined), 'gone');
  assert.equal(resumeBlock(record, { ...lesson, deletedAt: '2026-12-21' }), 'gone');
  assert.equal(resumeBlock(record, { ...lesson, identity: 'udemy:other' }), 'moved');
});

test('the engine looks for the tab quickly at first, then every 15 s, for 10 minutes', () => {
  const since = 1000000;
  assert.equal(nextLook(since, 0, since), 1000);
  assert.equal(nextLook(since, 1, since + 1000), 2000);
  assert.equal(nextLook(since, 5, since + 30000), 15000);
  assert.equal(nextLook(since, 40, since + 200000), 15000);
  // The last look is at the end of the wait, not after it.
  assert.equal(nextLook(since, 40, since + RESUME_RULES.waitMs - 4000), 4000);
  assert.equal(nextLook(since, 40, since + RESUME_RULES.waitMs), null);
  assert.equal(RESUME_RULES.waitMs, 10 * 60000);
});

test('the tab to resume on: the recorded one, else one showing the lecture', () => {
  const record = resumeRecord(lesson, { tabId: 41 });
  const tab = (id, url, more = {}) => ({ id, url, status: 'complete', ...more });
  const other = 'https://www.udemy.com/course/ml/learn/lecture/8#overview';
  // The recorded tab still shows the lecture (its hash may differ).
  assert.equal(
    resumeTab([tab(9, lesson.url), tab(41, lesson.url.replace('#overview', '#notes'))], record).id,
    41
  );
  // A restart gave the tabs new ids: the one showing the lecture, the one in front first.
  assert.equal(resumeTab([tab(3, other), tab(5, lesson.url)], record).id, 5);
  assert.equal(resumeTab([tab(5, lesson.url), tab(6, lesson.url, { active: true })], record).id, 6);
  // The recorded id now belongs to a tab that shows another lecture: not that one.
  assert.equal(resumeTab([tab(41, other)], record), null);
  // ...or to a tab Lectrail can't read, while a readable tab shows the lecture.
  assert.equal(resumeTab([tab(41, undefined), tab(7, lesson.url)], record).id, 7);
  // An unreadable recorded tab counts only when nothing else shows the lecture.
  assert.equal(resumeTab([tab(41, undefined)], record).id, 41);
  // Tabs Chrome hasn't loaded yet wait.
  assert.equal(resumeTab([tab(5, lesson.url, { status: 'unloaded' })], record), null);
  assert.equal(resumeTab([tab(5, lesson.url, { discarded: true })], record), null);
  assert.equal(resumeTab([], record), null);
  assert.equal(resumeTab([tab(5, lesson.url)], null), null);
});

test('a video further on than where recording stopped marks the gap like a seek', () => {
  const gap = resumeGap(130, 171.25);
  assert.equal(gap, 'Seek near 171.3 seconds: intervening content may be missing.');
  // Back where it was, a little on, or earlier: nothing was missed.
  assert.equal(resumeGap(130, 130), null);
  assert.equal(resumeGap(130, 130 + RESUME_RULES.gapSeconds), null);
  assert.equal(resumeGap(130, 12), null);
  assert.equal(resumeGap(undefined, 40), null);
});

test('the play clock goes on from where it stopped; the time in between never counts', () => {
  // The lesson record holds the clock as of its last tick. The engine's first reading after the
  // resume has no reading before it, so it adds nothing; from the next tick on it counts.
  const wall = 1700000000000,
    first = { seconds: 171, paused: false, rate: 1.5 },
    clock = advancePlayClock(lesson.playClock, null, first, wall);
  assert.equal(clock, 95000);
  const next = advancePlayClock(
    clock,
    { ...first, wall },
    { ...first, seconds: 172.5 },
    wall + 1000
  );
  assert.equal(next, 96500, 'one second at 1.5× is 1.5 s of video');
});

test('cues the page hands over again after a resume are not added twice', () => {
  // The resumed engine asks the page under a new caption recording, so the page hands over its
  // caption track up to where it has played again (content.js), each cue with a new id.
  const cues = [];
  const track = [
    { start: 100, end: 104, text: 'Gradient descent takes small steps.', source: 'caption' },
    { start: 104, end: 108, text: 'Each step goes against the gradient.', source: 'caption' }
  ];
  track.forEach((cue, i) => addCue(cues, { ...cue, id: 'first-' + i }));
  const arrived = [
    ...track,
    { start: 108, end: 112, text: 'The rate sets the step size.', source: 'caption' }
  ].filter((cue, i) => addCue(cues, { ...cue, id: 'again-' + i }));
  assert.equal(cues.length, 3);
  assert.deepEqual(
    arrived.map(c => c.text),
    ['The rate sets the step size.'],
    'only the new cue is new'
  );
});

test('a transcription fallback that was running picks up at once after a resume', () => {
  const running = {
    ...lesson,
    transcription: { trigger: 'automatic', starts: 1, stoppedAt: null }
  };
  const stopped = { ...lesson, transcription: { trigger: 'automatic', starts: 1, stoppedAt: 80 } };
  assert.equal(resumedCaptionAt(running), lesson.playClock - TRANSCRIBE_RULES.fallbackMs);
  assert.equal(resumedCaptionAt(stopped), lesson.playClock);
  assert.equal(resumedCaptionAt(lesson), lesson.playClock);
  assert.equal(
    fallbackDue({ captionAt: resumedCaptionAt(running), clock: lesson.playClock }),
    true
  );
  // The resumed Transcriber is due on its first tick, without another 30 s of video.
  const tick = transcriber =>
    transcriber.tick({
      wall: 1000,
      clock: lesson.playClock,
      seconds: 171,
      rate: 1,
      paused: false,
      arrived: [],
      cues: [],
      captioned: true,
      notesOn: true,
      possible: false,
      allowed: false
    });
  const make = captionAt =>
    new Transcriber({
      sessionId: lesson.id,
      clock: lesson.playClock,
      captionAt,
      record: () => ({ pause() {}, resume() {}, stop: async () => null }),
      send: async () => {}
    });
  const resumed = make(resumedCaptionAt(running)),
    fresh = make(undefined);
  return Promise.all([tick(resumed), tick(fresh)]).then(() => {
    assert.equal(resumed.state.due, true);
    assert.equal(fresh.state.due, false, 'a new stretch waits 30 s of video');
  });
});

test('recording from captions alone says so on the toolbar badge, with the click that helps', () => {
  const badge = badgeFor({ recording: true, lecture: 'Gradient descent', captionsOnly: true });
  assert.equal(badge.text, 'REC');
  assert.equal(
    badge.title,
    'Lectrail: recording Gradient descent from captions. Click to resume screenshots.'
  );
  assert.equal(
    badgeFor({ recording: true, lecture: 'Gradient descent' }).title,
    'Lectrail: recording Gradient descent'
  );
  // The panel's lines name the same one action.
  for (const line of [
    RESUME_TEXT.captionsOnly('Gradient descent'),
    RESUME_TEXT.needsClick,
    RESUME_TEXT.banner
  ])
    assert.match(line, /Lectrail’s toolbar icon on the lesson tab/);
  assert.match(RESUME_TEXT.resumed('Gradient descent'), /^Resumed “Gradient descent”/);
});

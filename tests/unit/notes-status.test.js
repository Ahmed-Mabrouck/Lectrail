/**
 * @file Signs of life on Notes (notes-status.js): the next-update line from the
 * real-time trigger and Interval's window, the lecture's cost and budget share, and the banner a
 * failed or held task becomes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { settingsFrom, DEFAULTS } from '../../extension/shared/settings.js';
import { jobLabel } from '../../extension/library/study.js';
import { NO_VAULT } from '../../extension/library/vault-connect.js';
import {
  BANNER_TEXT,
  STATUS_TEXT,
  jobBanner,
  needsAttention,
  lectureSpend,
  money,
  nextUpdate
} from '../../extension/ui/notes-status.js';

const settings = (fields = {}) => settingsFrom({ ...DEFAULTS, noteMode: 'realtime', ...fields });
const cue = (id, start, end) => ({ id, start, end, text: `Caption ${id}.`, source: 'captions' });
const lesson = (fields = {}) => ({
  id: 'L1',
  lessonId: 'lesson-1',
  courseId: 'course-1',
  cues: [],
  frames: [],
  processedCueIds: [],
  processedFrameIds: [],
  playClock: 60_000,
  lastSeconds: 60,
  ...fields
});
const job = (fields = {}) => ({
  id: 'j1',
  sessionId: 'L1',
  kind: 'generate',
  state: 'queued',
  ...fields
});

test('Off, or a lecture that is not recording with no task: nothing to say', () => {
  assert.equal(nextUpdate({ session: lesson(), settings: settings({ noteMode: 'off' }) }), null);
  assert.equal(nextUpdate({ session: lesson(), settings: settings(), recording: false }), null);
  assert.equal(nextUpdate({ session: null, settings: settings(), recording: true }), null);
});

test('A draft running or queued says Writing…, a waiting one says why', () => {
  for (const state of ['running', 'queued'])
    assert.deepEqual(
      nextUpdate({ session: lesson(), jobs: [job({ state })], settings: settings() }),
      { key: 'writing', text: 'Writing…', help: STATUS_TEXT.writingHelp }
    );
  const waiting = nextUpdate({
    session: lesson(),
    jobs: [job({ error: 'AI notes are paused: the Claude cap is reached.' })],
    settings: settings(),
    recording: true
  });
  assert.equal(waiting.key, 'waiting');
  assert.equal(waiting.text, 'Notes waiting. AI notes are paused: the Claude cap is reached.');
  // A Redraft's task, another lecture's, a vault save or a failed chunk isn't this lecture's draft.
  for (const other of [
    job({ state: 'running', payload: { redraft: { call: 1 } } }),
    job({ state: 'running', sessionId: 'L2' }),
    job({ state: 'running', kind: 'save' }),
    job({ state: 'blocked', chunkFailed: true })
  ])
    assert.equal(
      nextUpdate({ session: lesson(), jobs: [other], settings: settings(), recording: true })?.key,
      'speech',
      JSON.stringify(other)
    );
});

test('Real-time: the speech still needed before the trigger, in steps of 5 s', () => {
  const at = (cues, seconds = 45) =>
    nextUpdate({
      session: lesson({ cues }),
      settings: settings({ realtimeSeconds: seconds }),
      recording: true
    }).text;
  assert.equal(at([]), 'Next update after about 45 s of speech');
  // 15 s of new speech: about 30 s to go.
  assert.equal(at([cue('a', 10, 25)]), 'Next update after about 30 s of speech');
  // 33 s spoken of 45: 12 s, said as about 15.
  assert.equal(at([cue('a', 10, 25), cue('b', 25, 43)]), 'Next update after about 15 s of speech');
  assert.equal(at([cue('a', 10, 25)], 20), 'Next update after about 5 s of speech');
  // Speech already drafted doesn't count; a cue carried to the next chunk doesn't either.
  assert.equal(
    nextUpdate({
      session: lesson({
        cues: [cue('a', 0, 40), cue('b', 40, 44)],
        processedCueIds: ['a'],
        carriedCueIds: ['b']
      }),
      settings: settings(),
      recording: true
    }).text,
    'Next update after about 45 s of speech'
  );
  // Enough speech waits: the update is about to start.
  assert.deepEqual(
    nextUpdate({
      session: lesson({ cues: [cue('a', 0, 50)] }),
      settings: settings(),
      recording: true
    }),
    { key: 'soon', text: STATUS_TEXT.soon, help: STATUS_TEXT.soonHelp }
  );
});

test('Real-time with screenshots waiting and no speech: the quiet that starts one too', () => {
  const line = nextUpdate({
    session: lesson({
      frames: [{ id: 'f1', seconds: 50, capturedAt: 52_000 }],
      lastCueAt: 50_000,
      playClock: 60_000
    }),
    settings: settings(),
    recording: true
  });
  // 8 s of quiet since the screenshot of 20: about 15 s left.
  assert.equal(line.text, 'Next update after about 45 s of speech, or 15 s without speech');
  assert.match(line.help, /20 seconds of video without captions/);
  // Six screenshots waiting start one at once.
  assert.equal(
    nextUpdate({
      session: lesson({
        frames: Array.from({ length: 6 }, (_, i) => ({ id: 'f' + i, capturedAt: 59_000 }))
      }),
      settings: settings(),
      recording: true
    }).key,
    'soon'
  );
});

test('Interval: the video left in the window, in minutes', () => {
  const at = fields =>
    nextUpdate({
      session: lesson(fields),
      settings: settings({ noteMode: 'interval', noteInterval: 5 }),
      recording: true
    });
  assert.equal(at({ intervalFrom: null }).text, 'Next update in about 5 min of video');
  assert.equal(
    at({ intervalFrom: 0, playClock: 90_000 }).text,
    'Next update in about 4 min of video'
  );
  assert.equal(
    at({ intervalFrom: 0, playClock: 290_000 }).text,
    'Next update in about 1 min of video'
  );
  assert.equal(at({ intervalFrom: 0, playClock: 300_000 }).key, 'soon');
  assert.match(at({ intervalFrom: 0 }).help, /once every 5 minutes of video/);
  // An imported document has no play clock: it keeps Real-time's line.
  assert.equal(
    nextUpdate({
      session: lesson({ sourceKind: 'pdf' }),
      settings: settings({ noteMode: 'interval' }),
      recording: true
    }).key,
    'speech'
  );
});

test('The lecture’s cost and its share of the budget of the service it spent most on', () => {
  const rows = [
    { lectureId: 'lesson-1', courseId: 'course-1', provider: 'claude', cost: 0.12, priced: true },
    { lectureId: 'lesson-1', courseId: 'course-1', provider: 'claude', cost: 0.07, priced: true },
    { lectureId: 'lesson-1', courseId: 'course-1', provider: 'openai', cost: 0.02, priced: true },
    // Another lecture, and the same lesson id in another course, don't count.
    { lectureId: 'lesson-2', courseId: 'course-1', provider: 'claude', cost: 5, priced: true },
    { lectureId: 'lesson-1', courseId: 'course-2', provider: 'claude', cost: 5, priced: true }
  ];
  const withBudget = settings({
    budgets: { claude: { credit: 20, capPercent: 95, resetDay: 1 } }
  });
  const spend = lectureSpend({ rows, session: lesson(), settings: withBudget });
  assert.equal(Math.round(spend.cost * 100), 21);
  assert.equal(spend.provider, 'claude');
  assert.equal(spend.text, 'This lecture: $0.21 · 1.0% of your Claude budget');
  assert.match(spend.help, /Claude \$0\.19, OpenAI \$0\.02\./);
  assert.match(spend.help, /monthly cap of \$19\.00/);
  // No budget set: the cost alone.
  assert.equal(
    lectureSpend({ rows, session: lesson(), settings: settings() }).text,
    'This lecture: $0.21'
  );
  // Tiny shares and costs.
  assert.equal(
    lectureSpend({
      rows: [{ lectureId: 'lesson-1', provider: 'claude', cost: 0.004 }],
      session: lesson(),
      settings: withBudget
    }).text,
    'This lecture: < $0.01 · < 0.1% of your Claude budget'
  );
  // An imported source is named by its id; no rows: nothing to say.
  assert.equal(
    lectureSpend({
      rows: [{ lectureId: 'S9', provider: 'openai', cost: 1 }],
      session: { id: 'S9' },
      settings: settings()
    }).text,
    'This lecture: $1.00'
  );
  assert.equal(lectureSpend({ rows: [], session: lesson(), settings: withBudget }), null);
  assert.match(
    lectureSpend({
      rows: [{ lectureId: 'lesson-1', provider: 'claude', cost: 0, priced: false }],
      session: lesson(),
      settings: withBudget
    }).help,
    /without a price counts as \$0/
  );
  assert.equal(money(12.345), '$12.35');
});

test('A failed task of the open lecture becomes a banner with Retry, a held one with Review', () => {
  assert.equal(jobBanner([], 'L1'), null);
  assert.equal(jobBanner([job({ state: 'blocked' })], ''), null);
  // Waiting, running, another lecture's and an upload's tasks are not the banner's.
  assert.equal(
    jobBanner(
      [
        job({ state: 'queued' }),
        job({ state: 'running' }),
        job({ state: 'blocked', sessionId: 'L2' }),
        job({ state: 'blocked', kind: 'upload' })
      ],
      'L1'
    ),
    null
  );
  const failed = jobBanner(
    [job({ state: 'blocked', kind: 'rewrite', error: 'Claude refused the request (400)' })],
    'L1'
  );
  assert.equal(failed.kind, 'failed');
  assert.equal(failed.title, BANNER_TEXT.failedTitle);
  assert.equal(
    failed.text,
    'A rewrite of the notes failed: Claude refused the request (400). Choose Retry to run it again.'
  );
  assert.deepEqual(failed.actions, ['retry', 'activity']);
  assert.equal(
    jobBanner([job({ state: 'blocked', error: 'Stopped.' })], 'L1').text,
    'A note update failed: Stopped. Choose Retry to run it again.'
  );
  assert.equal(
    jobBanner([job({ state: 'blocked', payload: { redraft: { call: 2 } } })], 'L1').text,
    'A Redraft call failed. Choose Retry to run it again.'
  );
  // A save that waits for a vault to be chosen has not failed, and hides nothing that did.
  const unsaved = job({ id: 's', state: 'blocked', kind: 'save', error: NO_VAULT });
  assert.equal(needsAttention(unsaved), false);
  assert.equal(jobBanner([unsaved], 'L1'), null);
  assert.equal(jobLabel(unsaved), 'Saving to vault — Waiting');
  assert.equal(
    jobBanner([unsaved, job({ state: 'blocked', error: 'Stopped.' })], 'L1').text,
    'A note update failed: Stopped. Choose Retry to run it again.'
  );
  const full = job({ state: 'blocked', kind: 'save', error: 'The disk is full.' });
  assert.equal(needsAttention(full), true);
  assert.equal(jobLabel(full), 'Saving to vault — Needs attention');
  const held = jobBanner([job({ state: 'review' })], 'L1');
  assert.equal(held.kind, 'review');
  assert.equal(held.title, BANNER_TEXT.reviewTitle);
  assert.deepEqual(held.actions, ['review', 'activity']);
  // A failure comes first; the rest are counted.
  const both = jobBanner(
    [job({ id: 'r', state: 'review' }), job({ id: 'b', state: 'blocked', kind: 'cleanup' })],
    'L1'
  );
  assert.equal(both.job.id, 'b');
  assert.match(
    both.text,
    /^The cleanup of the notes failed\. .* 1 more task of this lecture needs attention in Activity\.$/
  );
  assert.match(
    jobBanner(
      [
        job({ id: 'a', state: 'review' }),
        job({ id: 'b', state: 'review' }),
        job({ id: 'c', state: 'review' })
      ],
      'L1'
    ).text,
    /2 more tasks of this lecture need attention in Activity\.$/
  );
});

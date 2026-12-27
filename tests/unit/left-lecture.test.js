/**
 * @file A lecture that was left never stays a draft. A Hybrid stretch can still be waiting for a
 * rewrite that failed after the lecture was left; its section must not stay `status: "draft"` with
 * every caption covered, or it never goes to Gemini Notebook by itself. Here: what is kept when a
 * stretch's rewrite has ended (hybrid.js rewriteEnded), what a failed rewrite holds back (live.js
 * openEvidence), and the screenshots a left lecture will never send (live.js strandedFrames). No
 * network and no AI call.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  noteCoverage,
  noteScreenshots,
  noteStatus,
  OWN_FRAMES
} from '../../extension/notes/core.js';
import { closeWindow, draftSectionIds, rewriteEnded, windowOf } from '../../extension/ai/hybrid.js';
import { openEvidence, skipFrames, strandedFrames } from '../../extension/capture/live.js';
import { forcedRewrite, lectureSettings, loadLecture } from '../support/lecture-scenarios.mjs';

const lecture = loadLecture('intro'),
  settings = lectureSettings(lecture, 'hybrid');
// The stuck lecture: every caption drafted (coverage 100), left, and a Hybrid
// stretch whose rewrite was queued (`rewriting`).
const stuck = () => forcedRewrite(lecture).session;
const rewriteJob = (state, fields = {}) => ({
  id: 'rewrite-1',
  kind: 'rewrite',
  sessionId: stuck().id,
  payload: { input: { window: 0 } },
  state,
  ...fields
});

test('a left lecture whose rewrite ended is a draft only until its stretch closes', () => {
  const session = stuck();
  assert.equal(session.left, true);
  assert.equal(noteCoverage(session).percent, 100, 'every caption covered, as in the real run');
  assert.equal(windowOf(session).rewriting, 0);
  assert.ok(draftSectionIds(session).length > 0);
  assert.equal(noteStatus(session, settings), 'draft');
  // While the rewrite waits or runs, the stretch stays as it is.
  assert.equal(rewriteEnded(session, [rewriteJob('queued')]), false);
  assert.equal(rewriteEnded(session, [rewriteJob('running')]), false);
  // It ended without being applied: refused twice (a failed chunk), failed for good (a provider
  // error after its retries), canceled (gone), or dropped as stale (gone). Each closes it.
  for (const jobs of [
    [rewriteJob('blocked', { chunkFailed: true })],
    [rewriteJob('blocked', { error: 'Bad request.' })],
    [],
    [rewriteJob('running', { payload: { input: { window: 90000 } } })]
  ])
    assert.equal(rewriteEnded(session, jobs), true, JSON.stringify(jobs));
  // A stretch with no rewrite asked for has nothing that ended.
  assert.equal(rewriteEnded({ ...session, hybrid: closeWindow(session) }, []), false);
  // Closed, its sections are no longer drafts, and the notes are final: nothing was lost.
  const closed = { ...session, hybrid: closeWindow(session) };
  assert.deepEqual(draftSectionIds(closed), []);
  assert.equal(noteStatus(closed, settings), 'final');
  assert.deepEqual(closed.result, session.result, 'the drafts stay as they were');
});

test('a failed rewrite holds nothing back; a failed draft still does', () => {
  const session = stuck();
  assert.deepEqual(openEvidence(session, [rewriteJob('blocked')]), session);
  assert.equal(openEvidence(session, [rewriteJob('queued')]), null);
  assert.equal(
    openEvidence(session, [{ ...rewriteJob('blocked'), kind: 'generate', id: 'draft-1' }]),
    null,
    'a draft that failed (not on its own) still holds its lecture'
  );
});

test('screenshots a left lecture will never send count as unused; your own still reach the note', () => {
  const base = { ...stuck(), hybrid: null };
  const late = { id: 'frame-late', seconds: 126, capturedAt: 126000, reason: 'Visual change' },
    mine = { id: 'frame-mine', seconds: 126.5, capturedAt: 126500, reason: OWN_FRAMES.manual };
  const session = { ...base, frames: [...base.frames, late, mine] };
  // Captured after the last draft: the notes stay a draft while they wait.
  assert.equal(noteStatus(session, settings), 'draft');
  assert.deepEqual(strandedFrames(session, []), ['frame-late', 'frame-mine']);
  // Not when something can still send them: a task waiting or running, captions still to draft,
  // a lecture still recording, automatic notes stopped by Cancel, or no notes at all.
  const job = state => ({ id: 'j', kind: 'generate', sessionId: session.id, state });
  assert.deepEqual(strandedFrames(session, [job('queued')]), []);
  assert.deepEqual(strandedFrames(session, [job('running')]), []);
  assert.deepEqual(
    strandedFrames(session, [{ ...job('queued'), kind: 'transcribe' }]),
    [],
    'a transcription brings more captions'
  );
  assert.deepEqual(
    strandedFrames(session, [{ ...job('running'), kind: 'save' }]),
    ['frame-late', 'frame-mine'],
    'a vault save is not about the notes'
  );
  assert.deepEqual(
    strandedFrames(
      {
        ...session,
        cues: [...session.cues, { id: 'c-new', start: 125, end: 126, text: 'And one more thing.' }]
      },
      []
    ),
    []
  );
  assert.deepEqual(strandedFrames({ ...session, left: false }, []), []);
  assert.deepEqual(strandedFrames({ ...session, generationPaused: true }, []), []);
  assert.deepEqual(strandedFrames({ ...session, result: null }, []), []);
  // A screenshot in a chunk that failed waits for that chunk's Retry; an excluded one never counts.
  const failed = {
    ...job('blocked'),
    chunkFailed: true,
    payload: { input: { cues: [], images: [{ id: 'frame-late' }] } }
  };
  assert.deepEqual(strandedFrames(session, [failed]), ['frame-mine']);
  assert.deepEqual(
    strandedFrames({ ...session, frames: [...base.frames, { ...late, excluded: true }] }, []),
    []
  );
  // Counted as sent and not used, as the engine does (engine.js settleLecture): the notes are
  // final, coverage names the automatic one as unused, and the learner's screenshot is still in the
  // note.
  const ids = strandedFrames(session, []),
    settled = {
      ...session,
      processedFrameIds: skipFrames(session, ids),
      unusedFrameIds: [...new Set([...(session.unusedFrameIds || []), ...ids])]
    };
  assert.equal(noteStatus(settled, settings), 'final');
  assert.equal(noteCoverage(settled).unusedFrames, noteCoverage(base).unusedFrames + 1);
  assert.ok(noteScreenshots(settled).some(f => f.id === 'frame-mine' && f.own));
  assert.deepEqual(settled.result, session.result, 'no note text changes');
});

/**
 * @file Interval note mode: one note call per `noteInterval` minutes of play time, on the
 * `interval` step, and no live drafts. A pure module: the engine (engine.js), the tests and the
 * harness (tests/support/measure-notes.mjs) share it.
 *
 * An Interval call is an ordinary note request (inference.js inferenceInput and notePrompt, the
 * same instructions, schema and answer: new, add and fix sections, summary, questions), carrying
 * the interval's captions and screenshots and the notes so far. So the merge, the coverage
 * bookkeeping (cited, skipped, carried once, uncovered), the editing locks and the image rules are
 * the other modes' own, and Interval needs no prompt, schema or merge of its own.
 *
 * When it runs (live.js intervalDue):
 *
 * - The window opens when evidence first waits (session.intervalFrom, on the play clock) and is
 *   due once `noteInterval` minutes of play time have passed. The play clock counts video time
 *   (live.js advancePlayClock), so at 2x a window still holds `noteInterval` minutes of video. A
 *   paused video or recording adds nothing, so a pause never starts a call.
 * - Leaving the lecture (the video ends, the next lecture begins, the tab closes, capture stops)
 *   or Update notes now sends whatever is left, at once. Each call closes the window; the next one
 *   opens when new evidence waits, so a silent stretch costs nothing.
 *
 * Parts: one request never holds more than FRAME_BUDGET (8) frames or more captions than
 * inference.js chunkCues allows (160 captions, 24,000 characters). An interval with more is sent in
 * parts, one call after another, each applied before the next is built (the notes so far grow in
 * between). A part ends where its evidence does: the next frame after the eighth, or the next
 * caption the request cannot hold, marks the moment (`until`, video seconds) before which the
 * part's captions lie, so a part keeps captions and frames of the same stretch together. A caption
 * starting at that moment, and every frame at or after it, goes in a later part; nothing is dropped
 * or sent twice, since a part's evidence is marked processed when its answer is applied. The
 * remaining parts are sent as a flush (engine.js keeps it across the calls, as in Real-time).
 */

import { FRAME_BUDGET, pendingCues } from '../capture/live.js';
import { LIMITS, chunkCues } from './inference.js';

const intervalOn = settings => settings?.noteMode === 'interval';
/**
 * Whether a lecture's notes are made in Interval mode. Interval runs on the play clock, so only a
 * recorded video has it: an imported document keeps one Real-time draft per Update notes now.
 *
 * @param {import('../shared/types.js').Settings} settings The lecture's effective preferences.
 * @param {import('../shared/types.js').Lesson} [session] The lecture.
 * @returns {boolean} True for a recorded video in Interval mode.
 */
export const intervalLesson = (settings, session) =>
  intervalOn(settings) && (!session?.sourceKind || session.sourceKind === 'video');
/**
 * The interval's length on the play clock.
 *
 * @param {import('../shared/types.js').Settings} [settings] Read for `noteInterval`, in minutes; 5
 *   when unset.
 * @returns {number} Milliseconds.
 */
export const intervalMs = settings => (Number(settings?.noteInterval) || 5) * 60000;

/**
 * The frames no applied request has held and the learner has not excluded.
 *
 * @param {import('../shared/types.js').Lesson} session The lecture.
 * @returns {import('../shared/types.js').Frame[]} In the lesson's order.
 */
const unusedFrames = session => {
  const used = new Set(session.processedFrameIds || []);
  return (session.frames || []).filter(f => !used.has(f.id) && !f.excluded);
};

/**
 * The play-clock moment the window opens at. A caption carried to the next chunk is not new
 * evidence and does not open a window.
 *
 * @param {import('../shared/types.js').Lesson} session The lecture.
 * @param {number} [now] The play clock, in milliseconds.
 * @returns {number|null} `now`, or null when a window is open already or nothing waits.
 */
export function windowStart(session, now = session.playClock || 0) {
  if (session.intervalFrom != null) return null;
  const carried = new Set(session.carriedCueIds || []);
  return unusedFrames(session).length || pendingCues(session).some(c => !carried.has(c.id))
    ? now
    : null;
}

/**
 * The next part of the evidence waiting.
 *
 * @param {import('../shared/types.js').Lesson} open The lecture's open evidence (live.js
 *   openEvidence).
 * @returns {{ until: number|null, frames: import('../shared/types.js').Frame[] }} At most
 *   FRAME_BUDGET frames, and the video second before which the part's captions lie (null: no
 *   limit).
 */
export function intervalPart(open) {
  const waiting = unusedFrames(open),
    finite = value => (Number.isFinite(Number(value)) ? Number(value) : null);
  let until = waiting.length > FRAME_BUDGET ? finite(waiting[FRAME_BUDGET].seconds) : null;
  const before = list => list.filter(c => until == null || !(Number(c.start) >= until)),
    pending = before(pendingCues(open)),
    cues = chunkCues(pending);
  // The request cannot hold every caption of the stretch: the part ends at the first it leaves.
  if (cues.length < pending.length) {
    const cut = finite(pending[cues.length].start);
    if (cut != null) until = cut;
  }
  const frames = waiting
    .slice(0, FRAME_BUDGET)
    .filter(f => until == null || !(Number(f.seconds) >= until));
  return { until, frames };
}

/**
 * Whether evidence is left after a request, so that the next part follows.
 *
 * @param {import('../shared/types.js').Lesson} open The lecture's open evidence.
 * @param {object} input The request's input, with the `cues` and `images` it holds.
 * @param {number} [missing=0] Frames left out because their images were missing.
 * @returns {boolean} True when frames or captions still wait.
 */
export const partsLeft = (open, input, missing = 0) =>
  unusedFrames(open).length > input.images.length + missing ||
  pendingCues(open).length > input.cues.length;

/**
 * How many review questions a call may ask: about one per two minutes of lecture it covers, at
 * least one. The lecture-wide limit and the questions already asked still apply in the merge.
 *
 * @param {object} input The request's input, with its `cues` and `images`.
 * @returns {number} The call's quota.
 */
export function questionsFor(input) {
  const times = [
    ...input.cues.flatMap(c => [Number(c.start), Number(c.end ?? c.start)]),
    ...input.images.map(f => Number(f.seconds))
  ].filter(Number.isFinite);
  const span = times.length ? Math.max(...times) - Math.min(...times) : 0;
  return Math.max(1, Math.ceil(span / LIMITS.secondsPerQuestion));
}

/**
 * The request as it is queued: an ordinary note request, marked so the runner bills it to the
 * interval step, with its question quota.
 *
 * @param {object} input As inference.js inferenceInput returns it.
 * @returns {object} The input with `interval` and `questionsPerCall`.
 */
export const intervalInput = input => ({
  ...input,
  interval: true,
  questionsPerCall: questionsFor(input)
});

/**
 * @file Plays the reference lectures in tests/fixtures/lectures/ through Lectrail's real-time note
 * pipeline, second by second as the engine does: a caption arrives when it ends and a screenshot
 * when it is taken, the real trigger (live.js draftPlan) decides when a draft is due, and each
 * draft becomes one note request (inferenceInput, then notePrompt) whose answer is validated and
 * merged into the notes (inference.js applyDraft). Each fixture holds the transcript, the frames
 * (described in words; replay never decodes images) and, per draft, the answer a good model
 * should give: the target note quality. Answers use the model's short ids (c1, f1, s1, n1).
 *
 * In Hybrid mode (lectureSteps with mode 'hybrid') the player also does what the engine does for a
 * Hybrid lesson (engine.js draftLesson, endStretch): each draft is planned full or lean
 * (hybrid.js planDraft), and when no draft is due a stretch may end in a rewrite (rewriteDue).
 * In Interval mode (mode 'interval') it does what the engine does for an Interval lesson: a note
 * request once per `noteInterval` of play time, and when the lecture ends, in parts when one
 * request cannot hold the evidence (interval.js). The lecture plays without a pause.
 * With the cleanup pass on (settings.cleanupPass, cleanup.js) every draft or Interval call is lean,
 * Hybrid runs as Real-time, and once the lecture is left and no draft is due one cleanup request
 * follows (engine.js draftLesson, queueCleanup).
 */
import { readFileSync } from 'node:fs';
import * as live from '../../extension/capture/live.js';
import * as hybridCode from '../../extension/ai/hybrid.js';
import * as intervalCode from '../../extension/ai/interval.js';
import * as cleanupCode from '../../extension/ai/cleanup.js';
import {
  applyDraft,
  assignHandles,
  cueGroups,
  inferenceInput,
  notePrompt
} from '../../extension/ai/inference.js';
import { DEFAULTS } from '../../extension/shared/settings.js';

/** The names of the six short reference lectures. */
export const LECTURES = ['intro', 'dictionaries', 'overview', 'demo', 'clip', 'faults'];
/**
 * A 20-minute lecture, long enough for Hybrid's rewrites to pay. Its answers are written by
 * tests/support/make-seminar.mjs from tests/fixtures/seminar-script.json, for Real-time (`answers`)
 * and for Hybrid (`hybrid.answers`, `hybrid.rewrites`).
 */
export const LONG_LECTURES = ['seminar'];
/**
 * The lectures whose notes must read as study notes. `faults` records answers that make known
 * mistakes on purpose; Lectrail fixes them locally, so it is one of them. No test of this list
 * checks its image placement.
 */
export const STUDY_LECTURES = LECTURES;

/** A tiny JPEG header that stands in for every frame: replay never decodes images. */
export const FRAME = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQ==';

/**
 * Reads one fixture lecture.
 *
 * @param {string} name A file name in tests/fixtures/lectures/, without `.json`.
 * @returns {object} The parsed fixture.
 */
export const loadLecture = name =>
  JSON.parse(readFileSync(new URL(`../fixtures/lectures/${name}.json`, import.meta.url), 'utf8'));

/**
 * The lesson as Lectrail holds it before the first chunk.
 *
 * @param {object} lecture A fixture lecture.
 * @returns {import('../../extension/shared/types.js').Lesson} A new lesson with no evidence and no
 *   notes.
 */
export function lectureSession(lecture) {
  return {
    ...structuredClone(lecture.session),
    cues: [],
    frames: [],
    events: [],
    result: null,
    processedCueIds: [],
    processedFrameIds: [],
    carriedCueIds: [],
    skippedCueIds: [],
    uncoveredCueIds: [],
    userEditedSectionIds: []
  };
}

/**
 * The settings a lecture plays with in a note mode: Lectrail's defaults with the lecture's
 * preferences on top.
 *
 * @param {object} lecture A fixture lecture.
 * @param {'realtime'|'hybrid'|'interval'} [mode] The note mode.
 * @param {import('../../extension/shared/types.js').Settings} [defaults] The defaults of the
 *   version that plays.
 * @param {object} [options]
 * @param {boolean} [options.cleanup] Turns the cleanup pass on.
 * @param {boolean} [options.escalation] Turns code escalation on.
 * @returns {import('../../extension/shared/types.js').Settings} The merged settings.
 */
export const lectureSettings = (
  lecture,
  mode = 'realtime',
  defaults = DEFAULTS,
  { cleanup = false, escalation = false } = {}
) => ({
  ...defaults,
  ...lecture.settings,
  noteMode: mode,
  ...(cleanup ? { cleanupPass: true } : {}),
  ...(escalation ? { codeEscalation: true } : {})
});

/**
 * The drafts of a lecture in Real-time, in order. Each step yields `{ input, index, session,
 * seconds }`; the consumer applies an answer to `session` before asking for the next step.
 *
 * @param {object} lecture A fixture lecture.
 * @param {object} [options] As `lectureSteps` takes them; the mode is always Real-time.
 * @returns {Generator<object>} The steps.
 */
export function* lectureDrafts(lecture, options = {}) {
  yield* lectureSteps(lecture, { ...options, mode: 'realtime' });
}

/**
 * Every note request of a lecture in a note mode, in order: `{ kind: 'draft'|'rewrite'|'cleanup',
 * input, index, session, seconds, mode }`, `index` counting per kind. The timeline itself is
 * live.js timelineSteps, shared with Redraft; this only hands it a fixture lecture.
 *
 * The options replace the modules of the working tree with those of another commit, as the
 * measurement script does. `trigger` is the module with draftPlan and draftFrames, `prepare`
 * assigns short ids, `build` makes the request input, and `hybrid`, `interval` and `cleanup` are
 * those modules (`cleanup` is null for a commit without one).
 *
 * @param {object} lecture A fixture lecture.
 * @param {object} [options]
 * @param {'realtime'|'hybrid'|'interval'} [options.mode] The note mode.
 * @param {object} [options.settings] The engine's settings.
 * @param {number} [options.seconds] Seconds of speech between Real-time drafts.
 * @param {object} [options.session] The lesson to play into.
 * @param {Function} [options.jobs] Gives the lesson's note jobs still queued when a draft is
 *   decided, such as an answer held for review, whose evidence waits aside (live.js openEvidence).
 * @returns {Generator<object>} The steps.
 */
export function* lectureSteps(
  lecture,
  {
    mode = 'realtime',
    trigger = live,
    prepare = assignHandles,
    build = inferenceInput,
    hybrid = hybridCode,
    interval = intervalCode,
    cleanup = cleanupCode,
    settings = lectureSettings(lecture, mode),
    seconds = DEFAULTS.realtimeSeconds,
    session = lectureSession(lecture),
    jobs = () => []
  } = {}
) {
  yield* live.timelineSteps(
    { duration: lecture.session.duration, cues: lecture.cues, frames: lecture.frames },
    {
      mode,
      session,
      settings,
      buildSettings: { ...lecture.settings, codeEscalation: settings.codeEscalation },
      seconds,
      trigger,
      prepare,
      build,
      hybrid,
      interval,
      cleanup,
      image: () => ({ dataUrl: FRAME }),
      jobs
    }
  );
}

/**
 * What the engine does with an answer (engine.js applyJob): a draft's is merged (a Hybrid draft
 * also records itself in its stretch), a rewrite's regroups its stretch, a cleanup's the note.
 *
 * @param {import('../../extension/shared/types.js').Lesson} session The lesson, updated in place.
 * @param {object} step A step from `lectureSteps`.
 * @param {object} answer The model's answer to it.
 * @param {object} [hybrid] The hybrid.js module to apply with.
 * @param {object} [cleanup] The cleanup.js module to apply with.
 * @returns {import('../../extension/shared/types.js').Lesson} The same lesson.
 */
export function applyStep(session, step, answer, hybrid = hybridCode, cleanup = cleanupCode) {
  const apply =
    step.kind === 'cleanup'
      ? cleanup.applyCleanup
      : step.kind === 'rewrite'
        ? hybrid.applyRewrite
        : step.input.hybrid
          ? hybrid.applyNoteDraft
          : applyDraft;
  return Object.assign(session, apply(session, step.input, answer));
}

/**
 * The recorded answer for a step. A Hybrid lecture's own answers come first (`hybrid`); else a
 * Hybrid draft has the Real-time draft's answer, less the summary and questions a lean draft
 * doesn't write, and a rewrite has `rewrite`, written for a stretch holding the whole note. A lean
 * Interval call (the cleanup pass on) has its Interval answer, less the same, and a cleanup has
 * `cleanup`, written for the note its mode leaves (Hybrid's is Real-time's).
 *
 * @param {object} lecture A fixture lecture.
 * @param {object} step A step from `lectureSteps`.
 * @returns {object|undefined} The answer; undefined when the fixture records none.
 */
export function recordedAnswer(lecture, step) {
  if (step.kind === 'cleanup')
    return lecture.cleanup?.[step.mode === 'interval' ? 'interval' : 'realtime'];
  // An Interval note: the lecture's `interval` answers, one per call.
  if (step.input?.interval) return leanAnswer(lecture.interval?.answers[step.index], step);
  if (step.kind === 'rewrite') return (lecture.hybrid?.rewrites || [lecture.rewrite])[step.index];
  const own = !!lecture.hybrid && !!step.input.hybrid,
    answer = (own ? lecture.hybrid.answers : lecture.answers)[step.index];
  return own ? answer : leanAnswer(answer, step);
}
/**
 * An answer for a lecture played in another order of calls than the recorded one, as Hybrid's is with
 * other prices: a draft's Real-time answer, and a rewrite that keeps every section as it is.
 *
 * @param {object} lecture A fixture lecture.
 * @param {object} step A draft or rewrite, as `lectureSteps` yields it.
 * @param {number} drafts How many drafts came before it.
 * @returns {object} The answer.
 */
export function standInAnswer(lecture, step, drafts) {
  if (step.kind !== 'rewrite') return leanAnswer(lecture.answers[step.index], step);
  return {
    sections: step.input.sections.map(({ id, heading }) => ({ heading, lines: [id] })),
    repeats: [],
    summary: lecture.answers[drafts - 1].summary,
    questions: []
  };
}
/**
 * Drops what a lean draft doesn't write.
 *
 * @param {object|undefined} answer A recorded answer.
 * @param {object} step The step it answers.
 * @returns {object|undefined} The answer without summary and questions when the step is lean.
 */
function leanAnswer(answer, step) {
  if (!answer || !step.input.lean) return answer;
  // eslint-disable-next-line no-unused-vars -- rest destructuring drops what a lean draft leaves out
  const { summary, questions, ...lean } = answer;
  return lean;
}

/**
 * A recorded note answer as a model following the range rule writes it: in evidenceIds and skipped,
 * each cue goes by the handle the request showed for its sentence, and a run of sentences next to
 * each other in the request becomes one range, "c12-c31". Frames, and any id the request didn't
 * show, stay where they are. A rewrite or cleanup answer, which names lines, is returned as it is.
 *
 * @param {object|undefined} answer The recorded answer.
 * @param {object} input The request input it answers.
 * @param {object} [code] The inference module that built the request (the measurement script passes
 *   the version it plays).
 * @returns {object|undefined} The answer with ranges.
 */
export function rangedAnswer(answer, input, code = { cueGroups, notePrompt }) {
  if (!answer?.sections || answer.sections.some(s => !Array.isArray(s.evidenceIds))) return answer;
  const shown = JSON.parse(code.notePrompt(input).text).cues.map(c => c.id),
    at = new Map(shown.map((id, i) => [id, i])),
    head = new Map(),
    number = id => Number(/^c(\d+)$/.exec(id)?.[1]);
  for (const group of code.cueGroups?.(input) ?? input.cues.map(c => [c]))
    for (const cue of group) head.set(cue.h, group[0].h);
  const ranged = ids => {
    const out = [];
    let run = null;
    const close = () => {
      if (run) out.push(run.from === run.to ? run.from : `${run.from}-${run.to}`);
      run = null;
    };
    for (const raw of ids) {
      const id = head.get(raw) ?? raw;
      if (!at.has(id)) {
        close();
        out.push(raw);
      } else if (run && id === run.to) continue;
      else if (run && at.get(id) === at.get(run.to) + 1 && number(id) > number(run.to)) run.to = id;
      else {
        close();
        run = { from: id, to: id };
      }
    }
    close();
    return out;
  };
  return {
    ...answer,
    sections: answer.sections.map(s => ({ ...s, evidenceIds: ranged(s.evidenceIds) })),
    skipped: ranged(answer.skipped || [])
  };
}

/**
 * Plays a lecture in a note mode with its recorded answers.
 *
 * @param {object} lecture A fixture lecture.
 * @param {'realtime'|'hybrid'|'interval'} [mode] The note mode.
 * @param {object} [options]
 * @param {boolean} [options.cleanup] Turns the cleanup pass on.
 * @param {boolean} [options.ranges] Plays each note answer as `rangedAnswer` writes it.
 * @returns {{ session: object, steps: object[] }} The lesson and the steps, each with its answer.
 * @throws {Error} When a step has no recorded answer.
 */
export function playMode(lecture, mode = 'realtime', { cleanup = false, ranges = false } = {}) {
  const steps = [];
  let session = lectureSession(lecture);
  for (const step of lectureSteps(lecture, {
    mode,
    session,
    settings: lectureSettings(lecture, mode, DEFAULTS, { cleanup })
  })) {
    const recorded = recordedAnswer(lecture, step),
      answer = ranges && step.kind === 'draft' ? rangedAnswer(recorded, step.input) : recorded;
    if (!answer)
      throw Error(`${lecture.session.id}: ${step.kind} ${step.index + 1} has no recorded answer.`);
    steps.push({ ...step, answer });
    applyStep(step.session, step, answer);
    session = step.session;
  }
  return { session, steps };
}

/**
 * The cleanup request that ends a lecture played with the cleanup pass on.
 *
 * @param {object} lecture A fixture lecture.
 * @param {'realtime'|'hybrid'|'interval'} [mode] The note mode.
 * @returns {{ session: object, input: object }} The lesson as it stands when the request is built,
 *   before its answer is applied, and the request input.
 * @throws {Error} When an answer is missing or the lecture asks for no cleanup.
 */
export function cleanupRequest(lecture, mode = 'realtime') {
  const session = lectureSession(lecture),
    settings = lectureSettings(lecture, mode, DEFAULTS, { cleanup: true });
  for (const step of lectureSteps(lecture, { mode, session, settings })) {
    if (step.kind === 'cleanup') return { session, input: step.input };
    const answer = recordedAnswer(lecture, step);
    if (!answer)
      throw Error(`${lecture.session.id}: ${step.kind} ${step.index + 1} has no recorded answer.`);
    applyStep(session, step, answer);
  }
  throw Error(`${lecture.session.id}: no cleanup request in ${mode}.`);
}

/**
 * What the engine does with a draft's answer (engine.js applyJob).
 *
 * @param {import('../../extension/shared/types.js').Lesson} session The lesson, updated in place.
 * @param {object} input The draft's request input.
 * @param {object} answer The model's answer.
 * @returns {import('../../extension/shared/types.js').Lesson} The same lesson.
 */
export function applyChunk(session, input, answer) {
  return Object.assign(session, applyDraft(session, input, answer));
}

/**
 * Plays a lecture in Real-time with its recorded answers.
 *
 * @param {object} lecture A fixture lecture.
 * @returns {{ session: object, inputs: object[] }} The lesson and each request input.
 * @throws {Error} When the drafts and the recorded answers don't match in number.
 */
export function playRecorded(lecture) {
  const inputs = [];
  let session;
  for (const step of lectureDrafts(lecture)) {
    if (step.index >= lecture.answers.length)
      throw Error(`${lecture.session.id}: draft ${step.index + 1} has no recorded answer.`);
    inputs.push(step.input);
    applyChunk(step.session, step.input, lecture.answers[step.index]);
    session = step.session;
  }
  if (inputs.length !== lecture.answers.length)
    throw Error(
      `${lecture.session.id}: ${inputs.length} drafts for ${lecture.answers.length} recorded answers.`
    );
  return { session, inputs };
}

/**
 * Every draft's request input, computed by playing the recorded answers through the merge. The
 * fixture generator records one replay request per draft and provider from these.
 *
 * @param {object} lecture A fixture lecture.
 * @returns {object[]} The inputs in draft order.
 */
export const lectureInputs = lecture => playRecorded(lecture).inputs;

/**
 * A rewrite of a whole Real-time note: the lecture played with its recorded drafts, then one
 * stretch holding every section, as if each draft had been lean. Its recorded answer is the
 * fixture's `rewrite`.
 *
 * @param {object} lecture A fixture lecture.
 * @param {object} [settings] The settings, in Hybrid mode.
 * @returns {{ session: object, input: object }} The lesson and the rewrite's input.
 */
export function forcedRewrite(lecture, settings = lectureSettings(lecture, 'hybrid')) {
  const { session } = playRecorded(lecture),
    drafts = lecture.answers.length;
  session.hybrid = {
    ...hybridCode.windowOf(session),
    from: 0,
    committed: true,
    rewriting: 0,
    lean: drafts,
    sectionIds: session.result.sections.map(s => s.id)
  };
  return { session, input: hybridCode.rewriteInput(session, settings) };
}

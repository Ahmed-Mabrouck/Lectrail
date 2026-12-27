/**
 * @file Redraft from saved evidence. A recorded lecture keeps its captions and screenshots, so its
 * notes can be written again, in another note mode or by another AI service, without the video:
 * the saved evidence is played back through the chosen mode's own code (live.js `timelineSteps`,
 * the player the measurement harness uses too) onto a shadow of the lesson, never the lesson
 * itself. Only when the last answer is in does the shadow's note replace the lesson's, as a new
 * revision whose predecessor stays in History. Sections the learner edited and My notes stay
 * exactly as they are. Pure module: no browser APIs. engine.js runs it, ai-runner.js makes the
 * calls.
 */

import { timelineSteps } from '../capture/live.js';
import { assignHandles, inferenceInput } from './inference.js';
import * as hybrid from './hybrid.js';
import * as interval from './interval.js';
import * as cleanup from './cleanup.js';
import { t } from '../shared/i18n.js';

/** The note modes a lecture can be redrafted in. */
export const REDRAFT_MODES = Object.freeze(['realtime', 'hybrid', 'interval']);
/**
 * Why the lesson is saved to History: under this reason it is kept apart from live notes'
 * 30-revision cap.
 */
export const REDRAFT_REASON = 'redraft';

/**
 * Deletes properties from an object.
 *
 * @param {object} object Changed in place.
 * @param {...string} keys The properties to delete.
 * @returns {object} The same object.
 */
const without = (object, ...keys) => {
  for (const key of keys) delete object[key];
  return object;
};
/**
 * A number, or 0 for anything that is not one.
 *
 * @param {unknown} value A time or length.
 * @returns {number}
 */
const finite = value => (Number.isFinite(Number(value)) ? Number(value) : 0);

/**
 * Why a lesson cannot be redrafted. An imported document has no timeline, and a lecture still
 * recording keeps its own live notes: stop it first.
 *
 * @param {import('../shared/types.js').Lesson} [session] The lesson.
 * @param {object} [options] Its state.
 * @param {boolean} [options.recording=false] Whether it is being recorded.
 * @returns {string} The reason in words, or '' when it can be redrafted.
 */
export function redraftBlock(session, { recording = false } = {}) {
  if (!session) return t('Open a lesson first.');
  if (session.sourceKind && session.sourceKind !== 'video')
    return t('Only a recorded lecture can be redrafted.');
  if (recording) return t('Pause or stop recording this lecture before redrafting its notes.');
  if (!session.cues?.length && !session.frames?.length)
    return t('This lecture has no saved captions or screenshots to redraft from.');
  return '';
}

/**
 * The lecture's saved evidence as the player takes it: in time order, with the length of the
 * lecture's play time. Screenshots the learner excluded stay excluded.
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @returns {{ duration: number, cues: object[], frames: object[], cueChars: number,
 *   sentFrames: number }} `duration` in video seconds; `sentFrames` counts the screenshots not
 *   excluded.
 */
export function evidenceOf(session) {
  const cues = [...(session.cues || [])].sort(
      (a, b) => finite(a.end ?? a.start) - finite(b.end ?? b.start)
    ),
    frames = [...(session.frames || [])].sort((a, b) => finite(a.seconds) - finite(b.seconds));
  const duration = Math.max(
    finite(session.duration),
    ...cues.map(c => finite(c.end ?? c.start)),
    ...frames.map(f => finite(f.seconds))
  );
  return {
    duration,
    cues,
    frames,
    cueChars: cues.reduce((n, c) => n + String(c.text || '').length, 0),
    sentFrames: frames.filter(f => !f.excluded).length
  };
}

/**
 * A short fingerprint of the evidence (ids and caption versions), to see whether the lecture's
 * evidence changed while a redraft ran.
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @returns {string} `<cues>:<frames>:<hash>`.
 */
export function evidenceSignature(session) {
  let hash = 2166136261;
  const mix = text => {
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  };
  for (const cue of session.cues || []) mix(`${cue.id}|${cue.start}|${cue.text}\n`);
  for (const frame of session.frames || []) mix(`${frame.id}|${frame.excluded ? 1 : 0}\n`);
  return `${(session.cues || []).length}:${(session.frames || []).length}:${(hash >>> 0).toString(16)}`;
}

/**
 * The notes the shadow starts with: only what the learner edited. Their sections, summary and
 * screenshots stay as they are; the evidence they cite counts as covered, so it is not sent again.
 *
 * @param {import('../shared/types.js').Lesson} owner The lesson being redrafted.
 * @returns {{ result: object|null, cues: string[], frames: string[] }} The starting notes, and the
 *   ids of the covered cues and frames.
 */
function seedOf(owner) {
  const edited = new Set(owner.userEditedSectionIds || []),
    old = owner.result;
  if (!old) return { result: null, cues: [], frames: [] };
  const sections = old.sections.filter(s => edited.has(s.id)).map(s => structuredClone(s)),
    screenshots = (old.screenshots || [])
      .filter(f => edited.has(f.sectionId))
      .map(f => structuredClone(f));
  if (!sections.length && !owner.userEditedSummary) return { result: null, cues: [], frames: [] };
  const cited = new Set(sections.flatMap(s => s.evidenceIds || [])),
    cues = new Set((owner.cues || []).map(c => c.id)),
    frames = new Set((owner.frames || []).map(f => f.id));
  return {
    result: {
      sessionId: old.sessionId ?? owner.id,
      summary: owner.userEditedSummary ? old.summary : '',
      sections,
      screenshots,
      questions: [],
      uncertainties: []
    },
    cues: [...cited].filter(id => cues.has(id)),
    frames: [...new Set([...cited, ...screenshots.map(f => f.id)])].filter(id => frames.has(id))
  };
}

/**
 * The lesson as the player starts it: its own identity, capture notices and settings, but no
 * evidence yet, no notes of its own and nothing processed. Short ids start over: they live on this
 * copy only, and map back to the lecture's real cue, frame and section ids in the answers.
 *
 * @param {import('../shared/types.js').Lesson} owner The lesson; not changed.
 * @returns {import('../shared/types.js').Lesson} The shadow.
 */
export function shadowOf(owner) {
  const seed = seedOf(owner),
    // eslint-disable-next-line no-unused-vars -- rest destructuring drops what a fresh draft never carries
    { editLock, savedMarkdown, personalNotes, hybrid: _h, ...base } = owner;
  return {
    ...structuredClone({ ...base, cues: [], frames: [] }),
    cues: [],
    frames: [],
    result: seed.result,
    userEditedSectionIds: seed.result ? [...(owner.userEditedSectionIds || [])] : [],
    userEditedSummary: !!(seed.result && owner.userEditedSummary),
    processedCueIds: seed.cues,
    processedCueVersions: {},
    processedFrameIds: seed.frames,
    carriedCueIds: [],
    skippedCueIds: [],
    uncoveredCueIds: [],
    unusedFrameIds: [],
    repeatsDropped: 0,
    sectionHandles: {},
    hybrid: null,
    intervalFrom: null,
    flushPending: false,
    cleanupFor: undefined,
    cleanedAt: undefined,
    left: false,
    lastCueAt: undefined
  };
}

/**
 * The settings the redraft plays with: the lecture's own (its course's profile included), with the
 * learner's choice of mode, service and cleanup. Nothing here is stored.
 *
 * @param {import('../shared/types.js').Settings} base The lecture's settings.
 * @param {{ mode: string, cleanup?: boolean, provider?: 'claude'|'openai' }} choice What the learner
 *   picked. Hybrid weighs a rewrite by the prices of the service that writes it.
 * @returns {import('../shared/types.js').Settings}
 */
export const redraftSettings = (
  base,
  { mode, cleanup: cleanupPass, provider = base.provider }
) => ({
  ...base,
  provider,
  noteMode: mode,
  cleanupPass: !!cleanupPass
});

/**
 * The redraft's requests, in order, played over a shadow of the lecture. A consumer applies each
 * answer to `shadow` (`applyAnswer`) before asking for the next. `images` carry no data: the engine
 * reads each stored screenshot itself.
 *
 * @param {import('../shared/types.js').Lesson} owner The lesson.
 * @param {import('../shared/types.js').Settings} settings As `redraftSettings` returns them.
 * @param {object} [options] What to leave out.
 * @param {Set<string>} [options.skip] Ids of screenshots whose image is gone.
 * @returns {{ shadow: object, steps: Generator<object>, evidence: object }} `steps` as
 *   `timelineSteps` yields them.
 */
export function redraftPlayer(owner, settings, { skip = new Set() } = {}) {
  const evidence = evidenceOf(owner),
    shadow = shadowOf(owner),
    steps = timelineSteps(evidence, {
      mode: settings.noteMode,
      session: shadow,
      settings,
      seconds: settings.realtimeSeconds,
      prepare: assignHandles,
      build: inferenceInput,
      hybrid,
      interval,
      cleanup,
      // The player files cues and screenshots as the engine does, minus the handles the lecture
      // already carries: this copy numbers its own.
      cueOf: cue => without({ ...cue }, 'h'),
      frameOf: (frame, t) => ({
        ...without({ ...frame }, 'h', 'blob'),
        // A screenshot whose image is gone is left out (engine.js startRedraft).
        ...(skip.has(frame.id) ? { excluded: true } : {}),
        capturedAt: t * 1000
      })
    });
  return { shadow, steps, evidence };
}

/**
 * What the engine does with an answer (engine.js `applyJob`): a draft's is merged, a rewrite's
 * regroups its stretch, a cleanup's the note. It throws what the live path throws, so a bad answer
 * is asked for again once, as live notes are.
 *
 * @param {import('../shared/types.js').Lesson} shadow Changed in place.
 * @param {{ kind: string, input: object }} step The request answered.
 * @param {object} answer The model's parsed answer.
 * @returns {import('../shared/types.js').Lesson} `shadow`.
 * @throws {Error} When the answer can't be applied.
 */
export function applyAnswer(shadow, step, answer) {
  const apply =
    step.kind === 'cleanup'
      ? cleanup.applyCleanup
      : step.kind === 'rewrite'
        ? hybrid.applyRewrite
        : hybrid.applyNoteDraft;
  return Object.assign(
    shadow,
    apply(shadow, step.input, answer),
    step.kind === 'cleanup' ? { cleanedAt: Date.now() } : {}
  );
}

/**
 * The new notes with the learner's edits as they are now: an edited section, wherever the redraft
 * put it, is the current one (a section edited while the redraft ran included), and so are an
 * edited summary and the screenshots of edited sections.
 *
 * @param {import('../shared/types.js').NoteResult} result The redraft's notes.
 * @param {import('../shared/types.js').Lesson} current The lesson as stored now.
 * @returns {import('../shared/types.js').NoteResult}
 */
function keepEdits(result, current) {
  const edited = new Set(current.userEditedSectionIds || []),
    old = current.result;
  if (!old) return result;
  const sections = result.sections.filter(s => !edited.has(s.id)),
    mine = old.sections.filter(s => edited.has(s.id)).map(s => structuredClone(s));
  const ids = new Set([...sections, ...mine].map(s => s.id)),
    shots = new Map(result.screenshots.map(f => [f.id, f]));
  for (const f of old.screenshots || []) if (edited.has(f.sectionId)) shots.set(f.id, f);
  return {
    ...result,
    summary: current.userEditedSummary ? old.summary : result.summary,
    sections: [...sections, ...mine].sort((a, b) => a.seconds - b.seconds),
    screenshots: [...shots.values()].filter(f => !f.sectionId || ids.has(f.sectionId))
  };
}

/**
 * What replaces the lesson's note when the redraft is done: the fields of the lesson to change
 * (db.js `saveSession` `update`). The coverage the live notes keep is replaced too, so the study
 * window's Coverage line describes the new note. `noteMode` is cleared: the lecture's ledger rows
 * now hold two drafts' cost, so it no longer counts toward any mode's own cost per hour.
 *
 * @param {import('../shared/types.js').Lesson} current The lesson as stored now.
 * @param {import('../shared/types.js').Lesson} shadow The shadow with every answer applied.
 * @param {string} signature The `evidenceSignature` taken when the redraft started.
 * @returns {object} The fields to set.
 * @throws {Error} When the evidence changed meanwhile, or the redraft wrote no notes.
 */
export function redraftFields(current, shadow, signature) {
  if (evidenceSignature(current) !== signature)
    throw Error(
      t(
        'This lecture’s captions or screenshots changed while its notes were being redrafted. Its notes were left as they were. Redraft again to use the new evidence.'
      )
    );
  if (!shadow.result)
    throw Error(t('The redraft wrote no notes. The lesson’s notes were left as they were.'));
  return {
    result: keepEdits(shadow.result, current),
    processedCueIds: shadow.processedCueIds,
    processedCueVersions: shadow.processedCueVersions,
    processedFrameIds: shadow.processedFrameIds,
    carriedCueIds: shadow.carriedCueIds,
    skippedCueIds: shadow.skippedCueIds,
    uncoveredCueIds: shadow.uncoveredCueIds,
    unusedFrameIds: shadow.unusedFrameIds,
    repeatsDropped: shadow.repeatsDropped,
    sectionHandles: shadow.sectionHandles,
    hybrid: null,
    intervalFrom: null,
    cleanupFor: shadow.cleanupFor,
    cleanedAt: shadow.cleanedAt,
    noteMode: ''
  };
}

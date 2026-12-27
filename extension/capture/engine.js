/**
 * @file The recording engine. It runs in the offscreen document and owns the tab capture, the audio
 * recording, the real-time trigger, vault saves, upload checks, Redrafts and applying AI answers
 * to lessons. It takes commands from messages with `target: 'engine'` and reports through the
 * `engine-state` record.
 *
 * Two rules to know. This module makes no AI calls: it queues jobs, and the service worker's runner
 * makes them and hands the answers back. And every read-modify-write of a lesson runs through that
 * lesson's queue (withLesson), so changes made at once can't overwrite each other.
 */

import {
  settingsFrom,
  newIdentity,
  numberMoved,
  sameLesson,
  sameVideo,
  addCue,
  describesNew,
  hasNotes,
  lecturePosition as positionOf,
  noteStatus,
  OWN_FRAMES,
  provisionalTitle,
  timestamp,
  updateTitle
} from '../notes/core.js';
import {
  SCREEN_RULES,
  SCREEN_TEXT,
  SNIP_TEXT,
  VisualTracker,
  advancePlayClock,
  intervalDue,
  cropArea,
  draftDue,
  draftFrames,
  draftPlan,
  pendingCues,
  recordedLecture,
  screenDue,
  screenSeen,
  screenWatch,
  screenshotsBlocked,
  skipFrames,
  snipArea,
  strandedFrames
} from './live.js';
import { PROVIDERS, aiNotesOn } from '../shared/settings.js';
import {
  get,
  put,
  patchSession,
  takeCourseNames,
  saveSession,
  findLesson,
  courseSessions,
  courseOutline,
  getAsset,
  putAsset,
  jobs,
  saveJob,
  updateJob,
  claimJob,
  remove,
  storageHealth,
  getUploads,
  updateUploads,
  updateProfiles,
  sessions
} from '../library/db.js';
import {
  AI_KINDS,
  LOCAL_KINDS,
  failedJob,
  NOTE_KINDS,
  holds,
  leaseDead,
  ownerId,
  keyedQueue,
  requeuedJob,
  retriedJob
} from '../shared/jobs.js';
import { assignHandles, inferenceInput, previousNotes, sectionRefs } from '../ai/inference.js';
import {
  applyNoteDraft,
  applyRewrite,
  closeWindow,
  hybridInput,
  hybridLesson,
  leanInput,
  planDraft,
  rewriteDue,
  rewriteEnded,
  rewriteInput,
  windowOf
} from '../ai/hybrid.js';
import {
  CLEANUP_DONE,
  applyCleanup,
  cleanupDue,
  cleanupInput,
  cleanupLesson,
  evidenceMark
} from '../ai/cleanup.js';
import {
  intervalInput,
  intervalLesson,
  intervalMs,
  intervalPart,
  partsLeft,
  windowStart
} from '../ai/interval.js';
import { addPlayedRange } from './played.js';
import { structureKey, updateStructure } from '../library/structure.js';
import {
  REDRAFT_MODES,
  REDRAFT_REASON,
  applyAnswer,
  evidenceSignature,
  redraftBlock,
  redraftFields,
  redraftPlayer,
  redraftSettings
} from '../ai/redraft.js';
import { courseKey, effectiveSettings } from '../library/knowledge.js';
import { organizeDue, organizeFill, organizeInput, organizeStatus } from '../ai/organize.js';
import { aiView, editSection, editablePart } from '../library/study.js';
import { lostImagesLine, saveToVault, writeCourseIndex } from '../library/vault.js';
import {
  UPLOAD_KIND,
  UPLOAD_TEXT,
  checkCourse,
  googleReady,
  joinChecks,
  notebookStates,
  uploadSection
} from '../notebook/uploads.js';
import {
  TRANSCRIBE_TEXT,
  Transcriber,
  coverage,
  transcribed,
  transcriptCues
} from './transcription.js';
import {
  ENGINE_PORT,
  RESUME_KEY,
  RESUME_RULES,
  RESUME_TEXT,
  nextLook,
  resumeBlock,
  resumeGap,
  resumePlan,
  resumeRecord,
  resumedCaptionAt
} from './resume.js';
import { lectrailSelf, trustedSender } from '../shared/senders.js';
import { isVaultMissing, shownError } from '../library/vault-connect.js';
import { takeVaultThoughts } from '../notes/thoughts.js';
import { t, tn } from '../shared/i18n.js';

let session, tabId, stream, audioContext, analyser, settings;
// The transcription fallback of the lesson being recorded (transcription.js). It outlives a
// pause of the same lesson, so the button still sends audio kept before the pause.
let transcriber = null;
let running = false,
  ticking = false,
  transitioning = false;
let localSourceUrl;
// Each start or resume is a recording of its own: the page hands its samples the caption cues
// playback has reached since it began (content.js), in the note language.
let captionsRecording = null;
/**
 * What a sample asks the page to hand over besides the player's state.
 *
 * @returns {{ recording: string|null, language: string|undefined }} This recording's id and the
 *   note language of the lecture.
 */
const captionsRequest = () => ({
  recording: captionsRecording,
  language: languageHere || settings?.language
});
let lastSample,
  lastLayout = '',
  visuals = new VisualTracker(),
  // Whether the player blocks screenshots (live.js screenSeen), for the lesson being recorded.
  shots = screenWatch(),
  // The play clock in real time (ms the video played, whatever its speed), for that rule alone:
  // the lesson's own clock (session.playClock) counts video time (live.js advancePlayClock).
  // `shots` compares only its own readings, so the clock is never stored or reset.
  screenClock = 0;
const queueing = new Set(),
  processing = new Set();
// A flush or force asked for while another pass for the same lesson was deciding: that pass runs
// again with it when it ends. lesson id -> { owner, force, flush }
const deferred = new Map();
// Lectures whose notes are on their way although no task of theirs waits or runs: an answer being
// applied (lesson id -> how many), or the lesson's next pass being decided (queueing, deferred).
// Between a task's end and the task it leads to (the next part of a flush, a Hybrid rewrite) a
// lecture has none, so an upload check counts these as being written (uploads.js lectureState)
// and checks their course again once they are idle (idleChecks: lesson id -> lecture).
const applying = new Map(),
  idleChecks = new Map();
/**
 * Whether notes of this lecture are still on their way: an answer is being applied, or the next
 * pass is being decided or waits to be.
 *
 * @param {string} id The lesson's id.
 * @returns {boolean} True while it is busy.
 */
const notesBusy = id => applying.has(id) || queueing.has(id) || deferred.has(id);
/**
 * Runs the upload check that was put off while this lecture's notes were on their way, once they
 * are no longer.
 *
 * @param {string} id The lesson's id.
 */
function noteIdle(id) {
  if (notesBusy(id) || !idleChecks.has(id)) return;
  const lecture = idleChecks.get(id);
  idleChecks.delete(id);
  checkUploads(lecture);
}
// Every read-modify-write of a lesson in this document runs through that lesson's queue, so two
// answers applied at once (a late transcription and a draft, say) can't overwrite each other's
// changes. Nothing may wait on a lesson's queue from inside it: follow-ups run after it.
const withLesson = keyedQueue();
// Recorded lectures that are not stored yet, by id: the one a pause is saving, and any whose save
// failed, as with full storage. Until a later pause or start has saved it, or a recording goes on
// with it, this is the copy to change (ownerFor).
const unsavedLessons = new Map();
// Pictures being encoded, each a promise that it is kept (keepPicture): a pause waits for them.
const pictures = new Set();
// Milliseconds a pause waits for them. One that takes longer is still kept, without this draft.
const PICTURE_WAIT_MS = 3000;
/**
 * The `records` key of a lecture's owed flush: one asked for while a chunk of the lesson runs
 * (live.js draftPlan). It is kept apart from the lesson record, so a save from an older copy of the
 * lesson (the study window's) can't drop it.
 *
 * @param {string} id The lesson's id.
 * @returns {string} The key.
 */
const flushKey = id => 'flush-pending:' + id;
let storageChecked = 0,
  storageWarning = '';
// This document's lease owner id (jobs.js). AI jobs belong to the service worker's runner.
const OWNER = ownerId('offscreen', crypto.randomUUID());
// Whether an OpenAI key is saved: transcription uses it whatever service writes the notes.
let openaiKey = false,
  aiChecked = 0,
  // Transcription jobs are created in recording order, one millisecond apart at least, so the
  // runner transcribes and applies them in that order (it takes the oldest first).
  lastAudioJob = 0;
const video = document.getElementById('capture');

/**
 * Sends a request to the service worker.
 *
 * @param {string} type The message type, such as `SAMPLE`.
 * @param {object} [data={}] The rest of the message.
 * @returns {Promise<any>} The reply's value.
 * @throws {Error} When the worker answers with an error. With `transport` set, the request never
 *   reached it or the worker stopped before answering, which says nothing about the lesson (tick,
 *   RESUME_RULES).
 */
async function background(type, data = {}) {
  let reply;
  try {
    reply = await chrome.runtime.sendMessage({ target: 'background', type, ...data });
  } catch (error) {
    throw Object.assign(Error(error.message, { cause: error }), { transport: true });
  }
  if (reply?.error) throw Error(reply.error);
  return reply?.value;
}
/**
 * Whether recording runs without the tab's picture and sound: resumed after a restart, before
 * Chrome lets Lectrail capture the tab again (a click on its toolbar icon, resume.js). An imported
 * video plays here, so it never waits.
 *
 * @returns {boolean} True when screenshots and audio are off for that reason.
 */
const needsCapture = () => running && !stream && !localSourceUrl;
// The latest state record, while storage has no room for it (state, storeState).
let unstored = null;
/**
 * Writes the status line and the engine state record, which is how every window learns what this
 * engine does, and tells the open windows. It never fails its caller.
 *
 * When storage is full even this small record is refused (db.js storageFull), and the one stored
 * would say recording for ever: it is removed, which still works, the state rides along to the open
 * windows, and it is stored once there is room.
 *
 * @param {string} message The status line.
 * @param {boolean} [error=false] Whether to show it as a problem.
 * @returns {Promise<void>} Resolves once written and announced.
 */
async function state(message, error = false) {
  const record = {
    running,
    sessionId: session?.id,
    tabId,
    message,
    error,
    updated: Date.now(),
    transcription: transcriptionState(),
    needsCapture: needsCapture()
  };
  unstored = null;
  try {
    await put('engine-state', record);
  } catch {
    unstored = record;
    await remove('engine-state').catch(() => {});
  }
  // The line rides along so each one written can be told apart, as the browser smoke counts them.
  await chrome.runtime
    .sendMessage({
      target: 'workbench',
      type: 'ENGINE_UPDATED',
      sessionId: session?.id,
      message,
      ...(unstored === record ? { state: record } : {})
    })
    .catch(() => {});
}
// Why recording stopped by itself, until it starts again or the learner pauses. Notes and saves
// still finish in the background after that, and what they report never takes this line's place.
let stoppedBy = '';
/**
 * Reports the end of background work. While recording is stopped by a failure, the reason for that
 * stays on the status line.
 *
 * @param {string} message The line for work that finished.
 * @returns {Promise<void>} Resolves once the state is written.
 */
const finishedLine = message => (stoppedBy ? state(stoppedBy, true) : state(message));
/**
 * Ends the recording because of `error`, or because what it had could not be saved (pause).
 *
 * @param {Error} error Why it stops.
 * @returns {Promise<void>} Resolves once paused and reported.
 */
async function stopRecording(error) {
  const unsaved = await pause();
  stoppedBy = (unsaved || error).message;
  await state(stoppedBy, true);
}
/**
 * Tries again to store the latest state, when it could not be stored.
 *
 * @returns {Promise<void>} Rejects while storage is still full.
 */
async function storeState() {
  const record = unstored;
  if (!record) return;
  await put('engine-state', record);
  if (unstored === record) unstored = null;
}
/**
 * A short, stable id for a lesson's identity.
 *
 * @param {string} value The identity to hash.
 * @returns {Promise<string>} The first 12 hex digits of its SHA-256.
 */
async function hash(value) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))]
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 12);
}
/**
 * Reads a blob as base64.
 *
 * @param {Blob} blob The data.
 * @param {boolean} [withHeader=false] Keep the `data:…;base64,` prefix.
 * @returns {Promise<string>} A data URL, or its base64 part alone.
 */
function base64(blob, withHeader = false) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(withHeader ? r.result : r.result.split(',')[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
/**
 * Wakes the service worker's AI runner. The runner also finds queued jobs on its own alarm.
 *
 * @returns {Promise<void>} Resolves even when the message fails.
 */
const kickRunner = () =>
  chrome.runtime.sendMessage({ target: 'background', type: 'AI_KICK' }).catch(() => {});
/**
 * Asks the runner whether an OpenAI key is saved, so tab audio is kept only when it could be
 * transcribed. Asks at most every 30 s.
 *
 * @param {boolean} [force=false] Ask now.
 * @returns {Promise<void>} Sets `openaiKey`; a failed request counts as no key.
 */
async function refreshAiStatus(force = false) {
  if (!force && Date.now() - aiChecked < 30000) return;
  aiChecked = Date.now();
  try {
    openaiKey = !!(await background('AI_STATUS'))?.keys?.openai;
  } catch {
    openaiKey = false;
  }
}
/**
 * Queues a job. A job id that already exists is left alone, except a `save`: it is queued again, or
 * marked to run once more if it is running.
 *
 * @param {import('../shared/types.js').Job['kind']} kind What the job does.
 * @param {import('../shared/types.js').Lesson} owner The lesson it belongs to.
 * @param {object} [payload={}] What the job needs, by kind.
 * @param {string} [id] The job's id; a fixed one keeps it from being queued twice.
 * @returns {Promise<void>} Resolves once stored. An AI job also wakes the runner.
 */
async function schedule(kind, owner, payload = {}, id = crypto.randomUUID()) {
  const prior = (await jobs()).find(j => j.id === id);
  if (prior) {
    if (kind !== 'save') return;
    // A save already running reruns when it finishes. Checked and written in one transaction,
    // so a save that just finished is not brought back as running.
    const kept = await updateJob(id, current =>
      current
        ? {
            ...current,
            rerun: current.state === 'running',
            state: current.state === 'running' ? 'running' : 'queued',
            nextAt: 0,
            attempts: 0
          }
        : undefined
    );
    if (kept) return;
  }
  await saveJob({
    id,
    kind,
    sessionId: owner.id,
    payload,
    state: 'queued',
    attempts: 0,
    nextAt: 0,
    created: Date.now()
  });
  if (AI_KINDS.includes(kind)) kickRunner();
}

/* ------------------------- Transcription fallback ------------------------- */

/**
 * One recorder of the tab audio for transcription.js: compact speech-quality Opus, kept in memory
 * until it is sent or dropped. Without tab audio it records nothing.
 *
 * @returns {{ pause: () => void, resume: () => void, stop: () => Promise<Blob|null> }} The
 *   recorder's controls; `stop` resolves with what it holds, or null.
 */
function audioRecorder() {
  // A tick that was under way when recording paused finds no tab audio: it records nothing.
  if (!running || !stream?.getAudioTracks().length)
    return { pause() {}, resume() {}, stop: async () => null };
  const chunks = [],
    recorder = new MediaRecorder(new MediaStream(stream.getAudioTracks()), {
      mimeType: 'audio/webm',
      audioBitsPerSecond: 32000
    });
  recorder.addEventListener('dataavailable', e => {
    if (e.data.size) chunks.push(e.data);
  });
  recorder.start();
  const blob = () => (chunks.length ? new Blob(chunks, { type: 'audio/webm' }) : null);
  return {
    pause: () => recorder.state === 'recording' && recorder.pause(),
    resume: () => recorder.state === 'paused' && recorder.resume(),
    stop: () =>
      new Promise(resolve => {
        if (recorder.state === 'inactive') return resolve(blob());
        // A recorder that fails never fires stop; what it holds is used after a moment.
        const timer = setTimeout(() => resolve(blob()), 3000);
        recorder.addEventListener(
          'stop',
          () => {
            clearTimeout(timer);
            resolve(blob());
          },
          { once: true }
        );
        recorder.stop();
      })
  };
}
// audioLevel's sample buffer, reused between readings.
let levelData = new Float32Array(0);
/**
 * The tab audio's level now, from which the pauses in speech are found.
 *
 * @returns {number|null} RMS from 0 to 1, or null when it can't be read.
 */
function audioLevel() {
  if (!analyser || audioContext?.state !== 'running') return null;
  if (levelData.length !== analyser.fftSize) levelData = new Float32Array(analyser.fftSize);
  const data = levelData;
  analyser.getFloatTimeDomainData(data);
  let sum = 0;
  for (const v of data) sum += v * v;
  return Math.sqrt(sum / data.length);
}
/**
 * Queues one segment of audio for the service worker's runner. A segment the lesson already holds
 * in transcribed text (a rewind replayed it) is not paid for twice.
 *
 * @param {object} segment From transcription.js: `sessionId`, `id`, the `blob`, `start` and `end`
 *   in video seconds, `audioSeconds`, and the `prev` and `next` segment links.
 * @returns {Promise<void>} Resolves once the job is stored.
 */
async function sendSegment(segment) {
  const lesson = await ownerFor(segment.sessionId);
  if (!lesson || lesson.deletedAt) return;
  if (coverage(lesson.cues.filter(transcribed), segment.start, segment.end) >= 0.9) return;
  const assetKey = `${segment.sessionId}:audio:${segment.id}`;
  await putAsset(assetKey, segment.blob);
  lastAudioJob = Math.max(Date.now(), lastAudioJob + 1);
  await saveJob({
    id: crypto.randomUUID(),
    kind: 'transcribe',
    sessionId: segment.sessionId,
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
    created: lastAudioJob
  });
  kickRunner();
}
/**
 * Records on the lesson when the fallback started and what started it (capture-report.js).
 *
 * @param {string} id The lesson's id.
 * @param {(owner: import('../shared/types.js').Lesson) => void} change Edits the lesson in place.
 * @returns {Promise<void>} A failure goes to the status line.
 */
const noteTranscription = (id, change) =>
  withLesson(id, async () => {
    const owner = await ownerFor(id);
    if (!owner || owner.deletedAt) return;
    change(owner);
    await saveSession(owner);
  }).catch(error => state(error.message, true));
/**
 * Rounds to one decimal.
 *
 * @param {number|undefined} n A time in seconds.
 * @returns {number|null} Null when there is no finite number.
 */
const tenth = n => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
/**
 * The transcription fallback of a lesson: the current one if it is that lesson's, else a new one.
 *
 * @param {import('../shared/types.js').Lesson} lesson The lesson being recorded.
 * @param {object} [options] How to start.
 * @param {number} [options.captionAt] Where the stretch without captions began, on the play clock:
 *   a resumed recording's (resume.js). Defaults to now.
 * @returns {Transcriber} The fallback, wired to the lesson and the status line.
 */
function transcriberFor(lesson, { captionAt } = {}) {
  if (transcriber?.sessionId === lesson.id) return transcriber;
  const id = lesson.id;
  transcriber = new Transcriber({
    sessionId: id,
    clock: lesson.playClock || 0,
    captionAt: captionAt ?? (lesson.playClock || 0),
    record: audioRecorder,
    send: sendSegment,
    started: ({ trigger, wall, seconds, from }) => {
      void noteTranscription(id, owner => {
        const prior = owner.transcription;
        owner.transcription = {
          trigger: prior?.trigger || trigger,
          at: prior?.at || new Date(wall || Date.now()).toISOString(),
          seconds: prior ? prior.seconds : tenth(seconds),
          from: prior ? prior.from : tenth(from),
          starts: (prior?.starts || 0) + 1,
          stoppedAt: null
        };
      });
      if (trigger === 'automatic') void state(TRANSCRIBE_TEXT.automatic);
    },
    stopped: ({ seconds }) => {
      void noteTranscription(id, owner => {
        if (owner.transcription) owner.transcription.stoppedAt = tenth(seconds);
      });
      void state(TRANSCRIBE_TEXT.stopped);
    },
    changed: () => void publishTranscription().catch(() => {}),
    failed: () => void state(TRANSCRIBE_TEXT.failed, true)
  });
  return transcriber;
}
/**
 * The fallback's state as the engine state record holds it.
 *
 * @returns {object|null} Null when no lesson has a fallback.
 */
const transcriptionState = () => transcriber?.state || null;
/**
 * Puts the fallback's state in the engine state record and tells the windows: the panel's button
 * and "Transcribing audio" follow it (workbench.js).
 *
 * @returns {Promise<void>} Resolves once stored.
 */
async function publishTranscription() {
  const record = (await get('engine-state')) || {};
  await put('engine-state', { ...record, transcription: transcriptionState() });
  await chrome.runtime
    .sendMessage({ target: 'workbench', type: 'ENGINE_UPDATED', sessionId: session?.id })
    .catch(() => {});
}
/**
 * "Transcribe this lecture": turns transcription on for this lecture only; the `audio` preference
 * is not changed.
 *
 * @param {string} sessionId The lesson's id.
 * @returns {Promise<{ ok: boolean, message: string }>} What the panel says: audio is being sent, or
 *   it starts once recording resumes.
 * @throws {Error} When the lesson is gone, AI notes are off for it or no OpenAI key is saved.
 */
async function transcribeLecture(sessionId) {
  settings = settingsFrom(await get('settings'));
  const owner = await ownerFor(sessionId);
  if (!owner || owner.deletedAt) throw Error(t('This lesson is unavailable.'));
  if (!(await notesOnFor(owner))) throw Error(TRANSCRIBE_TEXT.notesOff);
  await refreshAiStatus(true);
  if (!openaiKey) throw Error(TRANSCRIBE_TEXT.needsKey);
  await noteTranscription(sessionId, lesson => {
    lesson.transcribeAudio = true;
  });
  const live =
    transcriber?.sessionId === sessionId &&
    (transcriber.holding || (running && stream?.getAudioTracks().length));
  if (!live) return { ok: true, message: TRANSCRIBE_TEXT.afterResume };
  await transcriber.start('button');
  return { ok: true, message: TRANSCRIBE_TEXT.button };
}

/**
 * Whether there is room for another image; when storage is short, says so. Storage is measured at
 * most every 10 s.
 *
 * @returns {Promise<boolean>} False while storage is short.
 */
async function imageRoom() {
  if (Date.now() - storageChecked > 10000) {
    const health = await storageHealth(),
      waited = !!storageWarning;
    storageChecked = Date.now();
    storageWarning = health.pressure
      ? t(
          'Screenshots are waiting for free storage. Captions and notes continue. Back up your library and free device storage.'
        )
      : '';
    await put('storage-health', { ...health, checked: storageChecked });
    if (waited && !storageWarning) await state(RESUME_TEXT.screenshots);
  }
  if (storageWarning) await state(storageWarning, true);
  return !storageWarning;
}
/**
 * The 96×54 grayscale thumbnail of part of a picture, as VisualTracker compares it, and whether
 * that part is black (SCREEN_RULES.black).
 *
 * @param {CanvasImageSource} source The picture.
 * @param {number} sx Left of the part, in the source's pixels.
 * @param {number} sy Top of the part.
 * @param {number} sw Its width.
 * @param {number} sh Its height.
 * @returns {{ pixels: number[], black: boolean }} One 0 to 255 value per pixel, and the verdict.
 */
function thumbnail(source, sx, sy, sw, sh) {
  const mini = document.createElement('canvas');
  mini.width = 96;
  mini.height = 54;
  const ctx = mini.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, 96, 54);
  const rgba = ctx.getImageData(0, 0, 96, 54).data,
    pixels = [];
  for (let i = 0; i < rgba.length; i += 4) pixels.push((rgba[i] + rgba[i + 1] + rgba[i + 2]) / 3);
  return { pixels, black: pixels.reduce((a, b) => a + b, 0) / pixels.length < SCREEN_RULES.black };
}
/**
 * Takes a screenshot of the player and adds it to the lesson being recorded, if the tracker finds
 * it worth keeping. The caller saves the lesson.
 *
 * @param {boolean} [manual=false] The learner asked for it, so the change rules don't hold it back.
 * @param {object} sample The player reading: where the player is, its time and whether it is
 *   protected.
 * @returns {Promise<boolean>} False when screenshots are off, storage is short or the tracker
 *   declined the picture.
 * @throws {Error} When no usable picture can be taken; `black` is set on the error for a black one.
 */
async function captureFrame(manual = false, sample) {
  if (settings.screenshots === 'off') return false;
  const lessonId = session.id;
  if (!(await imageRoom())) return false;
  if (!video.videoWidth)
    throw Error(t('Screenshot skipped: the tab has not shown a video frame yet.'));
  // The player's picture inside the captured frame (live.js cropArea): tab capture letterboxes
  // the tab when its shape differs from the frame's, for example with the side panel docked.
  const frame = { width: video.videoWidth, height: video.videoHeight },
    area = localSourceUrl
      ? cropArea({ x: 0, y: 0, ...frame }, frame, frame)
      : cropArea(sample.rect, sample.viewport, frame);
  if (!area) throw Error(t('Screenshot skipped: keep the full player visible in its tab.'));
  const canvas = document.createElement('canvas');
  canvas.width = area.width;
  canvas.height = area.height;
  canvas
    .getContext('2d')
    .drawImage(video, area.sx, area.sy, area.sw, area.sh, 0, 0, canvas.width, canvas.height);
  const { pixels, black } = thumbnail(canvas, 0, 0, canvas.width, canvas.height);
  await look(black, sample, manual);
  // A black picture is never kept. look() wrote any notice once, so `black` tells the tick not to
  // write one every second.
  if (black)
    throw Object.assign(
      Error(
        !manual
          ? t('Screenshot skipped: the picture is black.')
          : screenshotsBlocked(shots.record)
            ? SCREEN_TEXT.manualBlocked
            : SCREEN_TEXT.manualBlack
      ),
      { black: true }
    );
  // The gap and the per-minute cap count video time (live.js VisualTracker).
  const now = session.playClock || 0,
    tracker = visuals;
  if (!tracker.observe(pixels, manual, now, sample?.captionBoxes)) return false;
  const kept = await keepPicture(canvas, lessonId, {
    seconds: sample.seconds,
    // On the play clock (live.js draftDue), so a paused video never counts as quiet.
    capturedAt: now,
    // English only: a stored frame reason; the UI translates it where it shows
    reason: manual ? OWN_FRAMES.manual : 'Visual change candidate'
  });
  if (!kept) throw Error(t('Screenshot skipped: the image could not be encoded.'));
  tracker.keep(pixels, manual, now);
  return true;
}
/**
 * Encodes a picture and adds it to the lecture it was taken in, whatever recording did meanwhile: a
 * pause waits for it (picturesKept), and once the next lecture is recorded, it goes to the copy of
 * its own.
 *
 * @param {HTMLCanvasElement} canvas The picture.
 * @param {string} lessonId The lecture it was taken in.
 * @param {object} frame The frame's `seconds`, `capturedAt` and `reason`.
 * @returns {Promise<boolean>} False when it could not be encoded.
 */
async function keepPicture(canvas, lessonId, frame) {
  const add = owner => owner.frames.push(frame);
  const kept = (async () => {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.88));
    if (!blob) return false;
    frame = { id: 'frame-' + crypto.randomUUID(), ...frame, blob };
    // Being recorded: the next save of that lecture stores it.
    if (running && session?.id === lessonId) add(session);
    else
      await withLesson(lessonId, async () => {
        const owner = await ownerFor(lessonId);
        if (!owner || owner.deletedAt) return;
        add(owner);
        // A copy that waits to be saved takes the picture with it.
        if (!unsavedLessons.has(lessonId)) await saveSession(owner);
      });
    return true;
  })();
  pictures.add(kept);
  try {
    return await kept;
  } finally {
    pictures.delete(kept);
  }
}
/**
 * Waits for the pictures being encoded, for PICTURE_WAIT_MS at most.
 *
 * @returns {Promise<void>} Resolves once they are kept, or the wait is over.
 */
async function picturesKept() {
  if (!pictures.size) return;
  let timer;
  await Promise.race([
    Promise.allSettled([...pictures]),
    new Promise(resolve => (timer = setTimeout(resolve, PICTURE_WAIT_MS)))
  ]);
  clearTimeout(timer);
}
/**
 * One look at the player's picture for the blocked-screenshots rule: the lesson keeps its record
 * (`screenshotsBlocked`), and a notice is written as the status line once, not every tick.
 *
 * @param {boolean} black Whether the picture was black.
 * @param {object} sample The player reading.
 * @param {boolean} manual The learner asked for this picture.
 * @returns {Promise<void>} Resolves once any notice is written.
 */
async function look(black, sample, manual) {
  const seen = screenSeen(shots, {
    black,
    guarded: !!sample.protected,
    clock: screenClock,
    seconds: sample.seconds,
    manual
  });
  shots = seen.watch;
  if (shots.record) session.screenshotsBlocked = shots.record;
  if (seen.notice) await state(SCREEN_TEXT[seen.notice], seen.notice !== 'resumed');
}

/* ------------------------------ Region snips ------------------------------ */
// A region snip. The frame is taken when the learner asks, before the overlay is drawn on the
// lesson page (snip.js), and kept here until the overlay sends back the rectangle (or says it was
// canceled). One snip at a time: asking again cancels it. Automatic screenshots wait while it is
// open, so the overlay never ends up in one.
let snip = null;
// Milliseconds after which a snip whose overlay has not answered is dropped (openSnip).
const SNIP_WAIT_MS = 70000;
/**
 * The snip being drawn. One whose overlay never answered (its page went away; the overlay gives up
 * after a minute) is dropped, so it holds neither the next snip nor automatic screenshots.
 *
 * @returns {object|null} The pending snip: its token, tab, lesson, sample, frame size and still
 *   picture.
 */
function openSnip() {
  if (snip && Date.now() - snip.at >= SNIP_WAIT_MS) snip = null;
  return snip;
}
/**
 * Starts a region snip, or cancels the one that is open: freezes the current frame and asks for the
 * overlay on the lesson page.
 *
 * @returns {Promise<{ ok: boolean, canceled?: boolean, waiting?: boolean }>} Which of the two it
 *   did.
 * @throws {Error} When no snip can be taken, in words the learner reads.
 */
async function startSnip() {
  if (openSnip()) {
    await closeSnip();
    await state(SNIP_TEXT.canceled);
    return { ok: true, canceled: true };
  }
  if (!running) throw Error(SNIP_TEXT.notRecording);
  if (needsCapture()) throw Error(RESUME_TEXT.needsClick);
  if (localSourceUrl) throw Error(SNIP_TEXT.local);
  if (settings.screenshots === 'off') throw Error(SNIP_TEXT.off);
  const sample = await background('SAMPLE', { tabId });
  if (sample.ad) throw Error(SNIP_TEXT.ad);
  if (!sample.video) throw Error(t('No accessible video player.'));
  if (movedOn(sample)) throw Error(t('A recording is starting. Try again in a moment.'));
  if (!(await imageRoom())) throw Error(storageWarning);
  if (!video.videoWidth) throw Error(SNIP_TEXT.noFrame);
  const frame = { width: video.videoWidth, height: video.videoHeight },
    area = cropArea(sample.rect, sample.viewport, frame);
  if (!area) throw Error(SNIP_TEXT.hidden);
  const still = document.createElement('canvas');
  still.width = frame.width;
  still.height = frame.height;
  still.getContext('2d').drawImage(video, 0, 0, frame.width, frame.height);
  // The blocked-player rules of a screenshot (live.js screenSeen), on the player's picture.
  const { black } = thumbnail(still, area.sx, area.sy, area.sw, area.sh);
  await look(black, sample, true);
  if (black) throw Error(screenshotsBlocked(shots.record) ? SNIP_TEXT.blocked : SNIP_TEXT.black);
  const token = crypto.randomUUID();
  snip = {
    token,
    tabId,
    sessionId: session.id,
    sample,
    frame,
    still,
    capturedAt: session.playClock || 0,
    at: Date.now()
  };
  try {
    // A player inside a frame is measured in the top page's layout pixels (background.js).
    await background('SNIP', { tabId, token, rect: sample.rect, visual: !sample.frameId });
  } catch (error) {
    snip = null;
    throw error;
  }
  await state(SNIP_TEXT.drawing);
  return { ok: true, waiting: true };
}
/**
 * Takes the overlay's answer: a rectangle in the sample's CSS pixels, or why it was canceled. A
 * rectangle is cut from the still picture and added to the lesson.
 *
 * @param {object} message `token`, then `rect` or `canceled`.
 * @param {chrome.runtime.MessageSender} sender Its tab must be the snip's.
 * @returns {Promise<void>} Resolves once handled; a stale answer is ignored.
 */
async function finishSnip(message, sender) {
  const pending = snip;
  if (!pending || message.token !== pending.token || sender.tab?.id !== pending.tabId) return;
  snip = null;
  if (!message.rect)
    return state(message.canceled === 'moved' ? SNIP_TEXT.moved : SNIP_TEXT.canceled);
  if (!running || session?.id !== pending.sessionId) return state(SNIP_TEXT.changed, true);
  const { sample, frame, still } = pending,
    area = snipArea(message.rect, sample.rect, sample.viewport, frame);
  if (!area) return state(SNIP_TEXT.small, true);
  const canvas = document.createElement('canvas');
  canvas.width = area.width;
  canvas.height = area.height;
  canvas
    .getContext('2d')
    .drawImage(still, area.sx, area.sy, area.sw, area.sh, 0, 0, area.width, area.height);
  const kept = await keepPicture(canvas, pending.sessionId, {
    seconds: sample.seconds,
    capturedAt: pending.capturedAt,
    reason: OWN_FRAMES.snip
  });
  if (!kept) return state(t('Snip skipped: the image could not be encoded.'), true);
  await ownFrameTaken(pending.sessionId, SNIP_TEXT.saved(timestamp(sample.seconds)));
}
/**
 * Drops the open snip and removes its overlay.
 *
 * @returns {Promise<void>} Resolves even when the page is gone.
 */
async function closeSnip() {
  const pending = snip;
  snip = null;
  if (pending) await background('SNIP_CLOSE', { tabId: pending.tabId }).catch(() => {});
}
/**
 * A screenshot or snip the learner took rides with the next draft like any screenshot, and is in
 * the note at once (core.js noteScreenshots): with auto-save and a vault, the note is saved.
 *
 * @param {string} lessonId The lecture it was taken in.
 * @param {string} [message] The status line that says it was kept.
 * @returns {Promise<void>} Resolves once the draft and save are queued.
 */
async function ownFrameTaken(lessonId, message) {
  // Paused or on the next lecture since: the picture was stored with its own lecture.
  if (running && session?.id === lessonId) await saveSession(session);
  if (message) await finishedLine(message);
  const owner = await ownerFor(lessonId);
  if (!owner) return;
  await queueGeneration(owner);
  if (settings.autoSave && hasNotes(owner) && (await get('vault')))
    await schedule('save', owner, {}, 'save:' + owner.id);
}

/**
 * Queues a draft when the real-time trigger fires (live.js draftPlan). Chunks of a lesson run one
 * at a time: a flush or force asked for while one is open is kept in its own record (flushKey) and
 * honored by the call after that chunk is applied or fails.
 *
 * @param {import('../shared/types.js').Lesson} [owner] The lesson; the one being recorded by
 *   default. Only its id is needed, since the pass reloads the lesson.
 * @param {boolean} [force=false] An explicit request (Update notes now, a lesson change).
 * @param {boolean} [flush=false] The end of a stretch of the lesson: draft what is left.
 * @returns {Promise<void>} Resolves once this pass, and any asked for during it, has decided.
 */
async function queueGeneration(owner = session, force = false, flush = false) {
  if (!owner || (owner.generationPaused && !force)) return;
  const id = owner.id;
  if (queueing.has(id)) {
    // Another pass for this lesson is deciding; a flush or force runs again once it ends.
    if (force || flush) {
      const prior = deferred.get(owner.id);
      deferred.set(owner.id, {
        owner,
        force: force || !!prior?.force,
        flush: flush || !!prior?.flush
      });
    }
    return;
  }
  queueing.add(id);
  try {
    await withLesson(id, () => draftLesson(owner, force, flush));
  } finally {
    queueing.delete(id);
    const again = deferred.get(id);
    if (again) {
      deferred.delete(id);
      await queueGeneration(again.owner, again.force, again.flush);
    }
    noteIdle(id);
  }
}
/**
 * A course with no subject or no learning path gets them suggested once, with the first notes of
 * any of its lectures (organize.js). The job is the course's: its id is the course's, so two
 * lectures never ask twice, and the course is marked as asked before the call.
 *
 * @param {import('../shared/types.js').Lesson} owner A lecture of the course.
 * @param {import('../shared/types.js').Settings} profileSettings That lecture's settings, for the
 *   language.
 * @returns {Promise<void>} Resolves once the job is queued, or at once when none is due.
 */
async function suggestOrganization(owner, profileSettings) {
  const key = courseKey(owner),
    profiles = await updateProfiles(stored => {
      if (!organizeDue(owner, stored.courses[key])) return false;
      stored.courses[key] = { ...stored.courses[key], organizeAsked: Date.now() };
      return stored;
    });
  if (!profiles) return;
  await schedule(
    'organize',
    owner,
    {
      courseKey: key,
      platform: owner.platform,
      courseId: owner.courseId,
      input: organizeInput(owner, profiles, profileSettings.language)
    },
    'organize:' + key
  );
}

/**
 * Fills what is still empty with the suggested subject and path: on the course's profile, which its
 * next lectures inherit, and on each of its lectures, the one recording included. What the learner
 * set meanwhile stays. The status line names what was filled.
 *
 * @param {import('../shared/types.js').Job} job The `organize` job with its answer.
 * @param {(change: (job: import('../shared/types.js').Job) =>
 *   import('../shared/types.js').Job|null) => Promise<any>} finalize Updates or removes the job
 *   under the runner's lease.
 * @returns {Promise<void>} Resolves once applied.
 */
async function applyOrganization(job, finalize) {
  const key = job.payload.courseKey,
    answer = job.output.result;
  let course = {},
    fill = {};
  await updateProfiles(profiles => {
    course = profiles.courses[key] || {};
    fill = organizeFill(course, answer);
    if (!Object.keys(fill).length) return false;
    profiles.courses[key] = { ...course, ...fill, suggested: { ...fill, at: Date.now() } };
  });
  // Lectures take the course's names: the learner's where set, else the suggestion.
  const names = {
      subject: course.subject || answer?.subject,
      learningPath: course.learningPath || answer?.learningPath
    },
    lectures = await courseSessions(job.payload, false);
  for (const entry of lectures)
    await withLesson(entry.id, async () => {
      const lesson = await ownerFor(entry.id);
      if (!lesson || lesson.deletedAt) return;
      const own = organizeFill(lesson, names);
      if (!Object.keys(own).length) return;
      Object.assign(lesson, own);
      // Subject and path are the learner's fields: a plain save keeps what is stored, even an empty
      // one (db.js saveSession), so they are written by name first.
      await patchSession(entry.id, own);
      await saveSession(lesson);
      // The note's frontmatter (and a folder pattern with {subject} or {path}) follow.
      if (settings.autoSave && lesson.result)
        await schedule('save', lesson, {}, 'save:' + lesson.id);
    });
  await finalize(() => null);
  // Only what the AI filled is named: a lecture that took the learner's own name for the course
  // isn't.
  const line = organizeStatus(lectures[0]?.course || '', fill);
  if (line) await state(line);
}

/**
 * One pass of queueGeneration, inside the lesson's queue, on the lesson's latest copy: decides
 * whether a draft, Interval notes, a Hybrid rewrite or the cleanup is due, and queues it.
 *
 * @param {import('../shared/types.js').Lesson} owner The lesson.
 * @param {boolean} force An explicit request.
 * @param {boolean} flush Draft everything left.
 * @returns {Promise<void>} Resolves once queued, or once found not due.
 */
async function draftLesson(owner, force, flush) {
  owner = await ownerFor(owner.id);
  if (!owner || owner.deletedAt || (owner.generationPaused && !force)) return;
  if (force && owner.generationPaused) {
    owner.generationPaused = false;
    await saveSession(owner);
  }
  settings = settingsFrom(await get('settings'));
  const profileSettings = effectiveSettings(settings, owner, (await get('profiles')) || {});
  // The lecture's own mode and interval: its course's profile may override the global ones.
  const notes = aiNotesOn(profileSettings);
  if (session?.id === owner.id) {
    notesHere = notes;
    languageHere = profileSettings.language;
  }
  if (!notes || (!owner?.cues.length && !owner?.frames.length))
    return await saveFinal(owner, profileSettings);
  await suggestOrganization(owner, profileSettings);
  // Preferences shows the ledger's cost per hour of each mode from this stamp. It rides on the
  // lecture's next ordinary save: a save of its own here could overwrite cues written meanwhile.
  owner.noteMode = profileSettings.noteMode;
  if (session?.id === owner.id) session.noteMode = profileSettings.noteMode;
  // A chunk that failed on its own waits for Retry, and an answer held for review waits for
  // Review; neither stops the lecture (live.js openEvidence): new evidence generates as usual.
  // A section open for editing counts as edited in the request (study.js aiView).
  const pending = !!(await get(flushKey(owner.id)));
  // A Redraft's jobs belong to its own shadow of the lecture, never to the live notes.
  const lessonJobs = (await jobs()).filter(j => j.sessionId === owner.id && !j.payload?.redraft),
    // Audio still being transcribed, or recorded for the fallback, is speech on its way, not
    // quiet (live.js draftDue).
    transcribing =
      lessonJobs.some(j => j.kind === 'transcribe' && ['queued', 'running'].includes(j.state)) ||
      (transcriber?.sessionId === owner.id && transcriber.active);
  // Interval mode (interval.js): a pause is not leaving, so only a left lecture flushes; the rest
  // of an interval sent in parts is kept in flushKey, as Real-time keeps its flush.
  const interval = intervalLesson(profileSettings, owner);
  if (interval && !owner.left) flush = false;
  // A lecture that was left and is no longer recording drafts whatever it still holds, whichever
  // event asked for this pass (a chunk that failed, a task canceled, a transcription applied).
  if (finished(owner)) flush = true;
  // Drafts, Interval notes and Hybrid rewrites of a lesson run one at a time.
  const plan = draftPlan(
    { ...owner, flushPending: pending },
    lessonJobs.filter(j => NOTE_KINDS.includes(j.kind)),
    settings.realtimeSeconds,
    { force, flush, transcribing, interval: interval ? intervalMs(profileSettings) : null }
  );
  if (plan.flushPending !== pending) await put(flushKey(owner.id), plan.flushPending);
  // The interval's window opens when evidence first waits, and a call closes it.
  if (interval && plan.open) {
    const from = windowStart(plan.open, owner.playClock || 0);
    if (from != null) {
      owner.intervalFrom = from;
      await saveSession(owner);
    }
  }
  // A Hybrid rewrite that ended without being applied (it failed, was canceled or found its notes
  // changed) closes its stretch before anything else, so the next draft catches up. A lecture
  // that was left gets no new evidence to start that pass: the runner's word that the rewrite
  // failed or was canceled does (the engine's 'drafts' command), and so does the upload check.
  if (rewriteEnded(owner, lessonJobs)) {
    owner.hybrid = closeWindow(owner);
    await saveSession(owner);
  }
  // With the cleanup pass on (cleanup.js), drafts leave the summary and questions to it, and
  // Hybrid runs as Real-time: its rewrites would save nothing the cleanup doesn't already save.
  // The course's own note mode decides: a course with notes on under a global Off is cleaned too.
  const cleanup = cleanupLesson(profileSettings, owner);
  if (!plan.due) {
    // No draft is due, so a Hybrid stretch may end here (hybrid.js), or a lecture that was left
    // gets its cleanup.
    if (plan.open && cleanup) await queueCleanup(owner, profileSettings, lessonJobs, transcribing);
    else if (plan.open && owner.hybrid?.from != null) await endStretch(owner, profileSettings);
    return await saveFinal(owner, profileSettings);
  }
  // Short ids for the model (inference.js), kept on the lesson so they stay the same. The draft's
  // evidence (plan.open) shares the lesson's cues, frames and notes, so it has them too. The
  // notes themselves never change here, so the save records no revision.
  if (assignHandles(owner)) await saveSession(owner, { reason: 'generated' });
  const { open } = plan;
  const images = [],
    missing = [];
  // An Interval call takes the next part of the interval's evidence (interval.js intervalPart); a
  // forced one with no new evidence resends the latest frames, as a forced draft does.
  const part = interval ? intervalPart(open) : null,
    chosen =
      part && (part.frames.length || pendingCues(open).length)
        ? part.frames
        : draftFrames(open, force);
  for (const f of chosen) {
    const blob = f.blob || (await getAsset(f.assetKey));
    if (blob)
      images.push({ id: f.id, h: f.h, seconds: f.seconds, dataUrl: await base64(blob, true) });
    else missing.push(f.id);
  }
  if (missing.length) {
    // Their images are gone from local storage: mark them processed so they stop triggering
    // drafts, and draft only if something else is still due.
    owner.processedFrameIds = skipFrames(owner, missing);
    await saveSession(owner);
    await state(
      tn(
        missing.length,
        {
          one: 'A screenshot of “{lesson}” could not be read from local storage and was skipped. Notes continue from the rest of the evidence.',
          other:
            '{n} screenshots of “{lesson}” could not be read from local storage and were skipped. Notes continue from the rest of the evidence.'
        },
        { lesson: owner.lesson || t('this lesson') }
      ),
      true
    );
    const rest = { ...open, processedFrameIds: owner.processedFrameIds };
    if (
      !force &&
      !images.length &&
      !(interval
        ? intervalDue(rest, intervalMs(profileSettings), { flush: plan.flush })
        : draftDue(rest, settings.realtimeSeconds, { flush: plan.flush, transcribing }))
    )
      return;
  }
  if (!open.cues.length && !images.length) return;
  // A flush, a forced draft and an Interval call send every caption waiting; any other draft ends
  // at a sentence end (inference.js inferenceInput).
  let payload = inferenceInput(aiView(open), profileSettings, images, {
    until: part?.until,
    whole: plan.flush || force || !!interval
  });
  if (interval) {
    payload = intervalInput(payload);
    // This call closes the window; the next opens when new evidence waits.
    owner.intervalFrom = null;
    await saveSession(owner);
  }
  if (cleanup) payload = leanInput(payload);
  else if (hybridLesson(profileSettings, owner)) {
    // Full, exactly as in Real-time, or lean when its stretch's rewrite will pay (hybrid.js).
    const now = owner.playClock || 0,
      decision = planDraft(aiView(owner), profileSettings, payload, { now, left: !!owner.left });
    owner.hybrid = decision.hybrid;
    await saveSession(owner);
    payload = hybridInput(payload, decision, now);
  }
  await schedule('generate', owner, {
    input: payload,
    priorResult: JSON.stringify(owner.result)
  });
  // A flush drafts everything left, one request at a time (at most FRAME_BUDGET frames and a
  // bounded set of cues each): whatever this draft could not take is flushed after it.
  // The rest of an interval is sent in parts, one call after another, the same way.
  if ((plan.flush || interval) && partsLeft(open, payload, missing.length))
    await put(flushKey(owner.id), true);
  void processJobs().catch(error => state(error.message, true));
}

/**
 * A Hybrid stretch with no draft due (hybrid.js rewriteDue): once its interval is up or the lecture
 * was left, its rewrite is queued if it pays, or the stretch closes and the next draft catches up.
 *
 * @param {import('../shared/types.js').Lesson} owner The lesson.
 * @param {import('../shared/types.js').Settings} profileSettings The lesson's settings.
 * @returns {Promise<void>} Resolves once queued or closed.
 */
async function endStretch(owner, profileSettings) {
  const h = windowOf(owner);
  if (h.rewriting != null) return;
  const view = aiView(owner),
    due = rewriteDue(view, profileSettings, { ended: !!owner.left });
  if (due === 'close') {
    owner.hybrid = closeWindow(owner);
    await saveSession(owner);
  } else if (due === 'rewrite') {
    const input = rewriteInput(view, profileSettings);
    owner.hybrid = { ...h, rewriting: h.from };
    await saveSession(owner);
    await schedule('rewrite', owner, { input });
  }
}

/**
 * Queues the cleanup of a lecture that was left, with no draft due or running (cleanup.js
 * cleanupDue). It is asked once for the evidence its notes cover: a cleanup that fails, is refused
 * or is canceled is not asked for again until new evidence is drafted, and one waiting in Activity
 * holds back another.
 *
 * @param {import('../shared/types.js').Lesson} owner The lesson.
 * @param {import('../shared/types.js').Settings} profileSettings The lesson's settings.
 * @param {import('../shared/types.js').Job[]} lessonJobs The lesson's jobs, a Redraft's left out.
 * @param {boolean} transcribing Audio is still on its way.
 * @returns {Promise<void>} Resolves once queued, or at once when not due.
 */
async function queueCleanup(owner, profileSettings, lessonJobs, transcribing) {
  const view = aiView(owner),
    pending = lessonJobs.some(j => j.kind === 'cleanup');
  if (!cleanupDue(view, profileSettings, { pending, transcribing })) return;
  if (assignHandles(owner)) await saveSession(owner, { reason: 'generated' });
  const input = cleanupInput(aiView(owner), profileSettings);
  owner.cleanupFor = evidenceMark(owner);
  await saveSession(owner);
  await schedule('cleanup', owner, { input });
}

/**
 * A lecture's note says `status: "final"` once nothing more will be added to it (core.js
 * noteStatus). Leaving a lecture with nothing left to draft changes no notes, so no save follows by
 * itself: with auto-save, a note the vault still has as a draft is saved here. A save waiting for
 * Reconnect vault is left to it.
 *
 * @param {import('../shared/types.js').Lesson} owner The lesson.
 * @param {import('../shared/types.js').Settings} profileSettings The lesson's settings.
 * @returns {Promise<void>} Resolves once any save is queued.
 */
async function saveFinal(owner, profileSettings) {
  const status = noteStatus(owner, profileSettings),
    all = await jobs();
  // A left lecture whose notes just became final, or whose last note task just ended, may finish
  // its section (uploads.js lectureState).
  if (owner.left)
    noteLeft(
      owner,
      status,
      all.filter(j => j.sessionId === owner.id && !j.payload?.redraft)
    );
  const saved = owner.savedMarkdown || '',
    front = saved.slice(0, saved.indexOf('\n---\n') + 1);
  if (
    !settings.autoSave ||
    !/^status: "draft"$/m.test(front) ||
    status !== 'final' ||
    all.some(j => j.id === 'save:' + owner.id && j.state === 'blocked')
  )
    return;
  await schedule('save', owner, {}, 'save:' + owner.id);
}

/**
 * Settles a lecture that was left and that nothing will draft again, before an upload check of its
 * course (uploads.js checkCourse `settle`), with no AI call: a Hybrid stretch whose rewrite ended
 * closes, and screenshots no draft will send count as unused (live.js strandedFrames). Its notes
 * are then saved as final, if they now are. This covers a rewrite that failed or was canceled while
 * the engine wasn't open to hear of it.
 *
 * @param {object} lecture The lesson.
 * @param {string} lecture.id Its id.
 * @returns {Promise<void>} Resolves once settled.
 */
async function settleLecture({ id }) {
  await withLesson(id, async () => {
    const owner = await ownerFor(id);
    if (!owner || owner.deletedAt || !finished(owner)) return;
    const lessonJobs = (await jobs()).filter(j => j.sessionId === id && !j.payload?.redraft);
    let changed = false;
    if (rewriteEnded(owner, lessonJobs)) {
      owner.hybrid = closeWindow(owner);
      changed = true;
    }
    const stranded = strandedFrames(owner, lessonJobs);
    if (stranded.length) {
      owner.processedFrameIds = skipFrames(owner, stranded);
      owner.unusedFrameIds = [...new Set([...(owner.unusedFrameIds || []), ...stranded])];
      changed = true;
    }
    if (!changed) return;
    await saveSession(owner);
    settings = settingsFrom(await get('settings'));
    await saveFinal(owner, effectiveSettings(settings, owner, (await get('profiles')) || {}));
  });
}

/**
 * Writes a lesson to the vault inside its queue, on its latest copy.
 *
 * @param {string} id The lesson's id.
 * @returns {Promise<import('../shared/types.js').Lesson|null>} That copy, or null when the lesson
 *   is gone or in Trash.
 */
const saveOwner = id =>
  withLesson(id, async () => {
    const owner = await ownerFor(id);
    return owner && !owner.deletedAt ? writeOwner(owner) : null;
  });
/**
 * Saves a lesson's note, its course index and its section's source to the vault, takes in the
 * learner's edits of **My notes** and stores where the note went. Call it inside the lesson's
 * queue.
 *
 * @param {import('../shared/types.js').Lesson} owner The copy to update with what the save
 *   recorded.
 * @returns {Promise<import('../shared/types.js').Lesson>} `owner`.
 * @throws {Error} When the vault can't be written.
 */
async function writeOwner(owner) {
  const hydrated = await get('session:' + owner.id),
    thoughts = hydrated.personalNotes;
  const vault = await get('vault'),
    vaultId = await get('vault-id'),
    profiles = (await get('profiles')) || {};
  // _Course.md's outline, each lecture's own settings for the section's Gemini Notebook source,
  // and each section's upload state.
  await saveToVault(
    vault,
    effectiveSettings(settings, hydrated, profiles),
    hydrated,
    await courseSessions(owner, false),
    vaultId,
    {
      ...(await courseOutline(owner)),
      settingsFor: s => effectiveSettings(settings, s, profiles),
      notebook: notebookStates(await getUploads(courseKey(owner))),
      library: await sessions()
    }
  );
  await takeVaultThoughts(owner.id, thoughts, hydrated.personalNotes);
  for (const key of [
    'savedNoteName',
    'savedRoot',
    'savedPath',
    'savedPlace',
    'savedVaultId',
    'savedMarkdown',
    'relatedNotes',
    'lostImages'
  ])
    owner[key] = hydrated[key];
  await saveSession(owner);
  return owner;
}
/* ------------------------- Gemini Notebook upload ------------------------- */
// A finished section goes to Gemini Notebook (uploads.js decides, the service worker's
// upload-runner.js sends). The check runs when a lecture starts or its section becomes known, when
// a left lecture's notes become final, when the course's last lecture ends, and after a save;
// checks of one course never overlap, and one asked for meanwhile runs once after it.
/** The parts of db.js that the upload check uses (uploads.js). */
const uploadStore = {
  courseSessions,
  courseOutline,
  get,
  getUploads,
  jobs,
  updateJob,
  updateUploads
};
// Sections whose lectures haven't changed since the last check are skipped (checkCourse memo).
const uploadMemo = new Map(),
  uploadChecks = new Map(),
  finalSeen = new Map();
/**
 * Wakes the service worker's upload runner.
 *
 * @returns {Promise<void>} Resolves even when the message fails.
 */
const kickUploads = () =>
  chrome.runtime.sendMessage({ target: 'background', type: 'UPLOAD_KICK' }).catch(() => {});
/**
 * Whether uploads can reach Google now.
 *
 * @returns {Promise<boolean>} False when the status can't be read.
 */
async function googleConnected() {
  try {
    return googleReady(await background('GOOGLE_STATUS'));
  } catch {
    return false;
  }
}
/**
 * Checks a course for finished sections to upload (runUploadCheck). Checks of one course never
 * overlap, and those asked for meanwhile run as one after it: of the whole course if any of them
 * was, else of every section they named.
 *
 * @param {import('../shared/types.js').Lesson|{ platform: string, courseId: string }} lecture A
 *   lecture of the course; an import or a lesson without a course is ignored.
 * @param {object} [options] Why the check runs.
 * @param {boolean} [options.started=false] A lecture was just started (not resumed): an update
 *   waiting in another section of its course goes now (uploads.js checkCourse, updates batched per
 *   section).
 * @param {string|null} [options.section=null] Look at this section alone, by its number.
 */
function checkUploads(lecture, { started = false, section = null } = {}) {
  if (!lecture?.platform || !lecture.courseId || lecture.platform === 'local') return;
  const key = courseKey(lecture),
    pending = uploadChecks.get(key),
    asked = {
      lecture,
      started: started ? lecture : null,
      only: section === null ? null : [section]
    };
  if (pending) {
    pending.again = joinChecks(pending.again, asked);
    return;
  }
  const entry = { again: null };
  uploadChecks.set(key, entry);
  void (async () => {
    let next = asked;
    while (next) {
      entry.again = null;
      await runUploadCheck(next.lecture, next).catch(error =>
        state(t('Gemini Notebook upload: {error}', { error: error.message }), true)
      );
      next = entry.again;
    }
    uploadChecks.delete(key);
  })();
}
/**
 * One upload check of a course: queues finished sections and says what was queued, batched or
 * changed since its upload.
 *
 * @param {import('../shared/types.js').Lesson} lecture A lecture of the course.
 * @param {object} [options] As checkCourse takes them.
 * @param {import('../shared/types.js').Lesson|null} [options.started=null] The lecture just
 *   started, if one was.
 * @param {string[]|null} [options.only=null] The sections to look at, by number; all by default.
 * @returns {Promise<void>} Resolves once reported; at once when uploads are off.
 */
async function runUploadCheck(lecture, { started = null, only = null } = {}) {
  const saved = settingsFrom(await get('settings'));
  if (!saved.notebookUpload) return;
  const outcome = await checkCourse(uploadStore, lecture, {
    settings: saved,
    connected: await googleConnected(),
    current: running && session?.id === lecture.id ? session : undefined,
    memo: uploadMemo,
    started,
    only,
    settle: settleLecture,
    // A left lecture whose notes are on their way: checked again once it is idle. (One still
    // being recorded holds its section anyway.)
    busy: lecture => {
      if (!lecture.left || !notesBusy(lecture.id)) return false;
      idleChecks.set(lecture.id, lecture);
      return true;
    }
  });
  if (outcome.queued.length) {
    kickUploads();
    const record = await getUploads(courseKey(lecture));
    await state(
      UPLOAD_TEXT.queued(
        outcome.queued.map(
          n => record?.sections?.[n]?.title || t('Section {number}', { number: Number(n) })
        )
      )
    );
  }
  if (outcome.batched.length) {
    const record = await getUploads(courseKey(lecture));
    await state(
      UPLOAD_TEXT.batched(
        outcome.batched.map(
          n => record?.sections?.[n]?.title || t('Section {number}', { number: Number(n) })
        )
      )
    );
  }
  if (outcome.marked) await rewriteCourseIndex(lecture);
  if (outcome.changed.length)
    await state(
      tn(
        outcome.changed.length,
        {
          one: 'Section {sections} changed after its upload to Gemini Notebook. Choose Upload update under Course & export to send the new version.',
          other:
            'Sections {sections} changed after their upload to Gemini Notebook. Choose Upload update under Course & export to send the new version.'
        },
        { sections: outcome.changed.join(', ') }
      )
    );
}
/**
 * Checks the course of a left lecture once for each version of its notes, their status and its
 * tasks: the moment its notes became final or its last note task ended.
 *
 * @param {import('../shared/types.js').Lesson} owner The left lecture.
 * @param {string} status Its note status (core.js noteStatus).
 * @param {import('../shared/types.js').Job[]} lessonJobs Its jobs, a Redraft's left out.
 */
function noteLeft(owner, status, lessonJobs) {
  const version = JSON.stringify([
    owner.noteRevision || 0,
    status,
    lessonJobs.map(j => [j.id, j.state])
  ]);
  if (finalSeen.get(owner.id) === version) return;
  finalSeen.set(owner.id, version);
  checkUploads(owner);
}
/**
 * Rewrites a course's `_Course.md` with its upload states, when the service worker's runner says
 * they changed or the check marked a section. With no vault, or no permission now, the next save of
 * the course writes it.
 *
 * @param {object} course The course.
 * @param {string} course.platform Its platform.
 * @param {string} course.courseId The platform's id of it.
 * @returns {Promise<void>} Resolves even when the write fails.
 */
async function rewriteCourseIndex({ platform, courseId }) {
  const vault = await get('vault');
  if (!vault || !platform || !courseId) return;
  const course = { platform, courseId },
    profiles = (await get('profiles')) || {};
  settings = settingsFrom(await get('settings'));
  await writeCourseIndex(vault, await courseSessions(course, false), await get('vault-id'), {
    ...(await courseOutline(course)),
    settingsFor: s => effectiveSettings(settings, s, profiles),
    notebook: notebookStates(await getUploads(courseKey(course)))
  }).catch(() => '');
}
/**
 * Retry in Activity for an upload: sends the section's notes as they stand now.
 *
 * @param {object} job The upload job; its payload names the course and section.
 * @returns {Promise<void>} A failure goes to the status line.
 */
async function retryUpload(job) {
  const saved = settingsFrom(await get('settings'));
  try {
    await uploadSection(uploadStore, job.payload, job.payload.section.number, {
      settings: saved,
      connected: await googleConnected()
    });
  } catch (error) {
    await state(t('Gemini Notebook upload: {error}', { error: error.message }), true);
  }
}

// Whether AI notes are on for the lecture being recorded, and its note language, as last read: its
// course's settings may differ from the global ones (settingsHere, draftLesson).
let notesHere = false,
  languageHere = '';
/**
 * Reads both for the lecture being recorded.
 *
 * @returns {Promise<void>} Resolves once `notesHere` and `languageHere` are set.
 */
async function settingsHere() {
  const own = effectiveSettings(settings, session, (await get('profiles')) || {});
  notesHere = aiNotesOn(own);
  languageHere = own.language;
}
/**
 * Whether AI notes are on for this lecture: its course's profile may override the global mode.
 *
 * @param {import('../shared/types.js').Lesson} lesson The lecture.
 * @returns {Promise<boolean>} True when they are on.
 */
async function notesOnFor(lesson) {
  return aiNotesOn(effectiveSettings(settings, lesson, (await get('profiles')) || {}));
}
/**
 * The copy of a lesson to change: the one in memory while it is being recorded and until it is saved
 * after that, else the stored one.
 *
 * @param {string} id The lesson's id.
 * @returns {Promise<import('../shared/types.js').Lesson|undefined>} Undefined when there is no such
 *   lesson.
 */
async function ownerFor(id) {
  if (running && session?.id === id) return session;
  return unsavedLessons.get(id) || (await get('session:' + id, false));
}

/**
 * Changes a lesson and saves it, inside its queue. A change that can't be saved, as with full
 * storage, is taken back from the copy in memory: whoever asked for it tries again, and it would
 * be there twice.
 *
 * @param {import('../shared/types.js').Lesson} owner The copy to change (ownerFor).
 * @param {Partial<import('../shared/types.js').Lesson>} fields What changes, each a new value.
 * @param {object} [options] As saveSession takes them.
 * @returns {Promise<void>} Resolves once stored.
 * @throws {Error} As saveSession does.
 */
async function saveChanged(owner, fields, options) {
  const before = Object.keys(fields).map(key => [key, key in owner, owner[key]]);
  Object.assign(owner, fields);
  try {
    await saveSession(owner, options);
  } catch (error) {
    for (const [key, had, value] of before)
      if (had) owner[key] = value;
      else delete owner[key];
    throw error;
  }
}

/**
 * Runs the queued local jobs, which are vault saves: they run here, where the vault's directory
 * handle can be written. AI jobs run in the service worker (ai-runner.js), which hands each answer
 * back through applyJob.
 *
 * @returns {Promise<void>} Resolves when each kind has had one turn.
 */
async function processJobs() {
  await Promise.all(LOCAL_KINDS.map(processLane));
}
/** How long, in milliseconds, a course's first save waits for its subject and path suggestion. */
const ORGANIZE_SAVE_WAIT = 120000;
/**
 * Claims and runs the oldest queued job of one local kind, one at a time per kind.
 *
 * @param {string} kind A kind in LOCAL_KINDS.
 * @returns {Promise<void>} A failure is recorded on the job and shown, not thrown.
 */
async function processLane(kind) {
  if (processing.has(kind)) return;
  processing.add(kind);
  let job;
  try {
    settings = settingsFrom(await get('settings'));
    const next = (await jobs())
      .filter(j => j.kind === kind && j.state === 'queued' && j.nextAt <= Date.now())
      .sort((a, b) => a.created - b.created)[0];
    if (!next) return;
    const pendingOwner = await get('session:' + next.sessionId, false);
    if (!pendingOwner || pendingOwner.deletedAt) {
      await updateJob(next.id, current => (current?.state === 'queued' ? null : undefined));
      return;
    }
    // A save waits while its course's subject and path are being suggested (organize.js), at most
    // ORGANIZE_SAVE_WAIT, so the course's first notes land in its category's folder at once
    // instead of being written under Unsorted and moved.
    if (kind === 'save') {
      const organizing = (await jobs()).find(
        j =>
          j.id === 'organize:' + courseKey(pendingOwner) &&
          ['queued', 'running'].includes(j.state) &&
          Date.now() - (j.created || 0) < ORGANIZE_SAVE_WAIT
      );
      if (organizing) {
        await updateJob(next.id, current =>
          current?.state === 'queued' ? { ...current, nextAt: Date.now() + 3000 } : undefined
        );
        return;
      }
    }
    job = await claimJob(next.id, OWNER, Date.now(), 300000);
    if (!job) return;
    const written = await saveOwner(job.sessionId);
    // A change to a section already uploaded is found here (Updates after upload).
    checkUploads(pendingOwner);
    await updateJob(job.id, current => {
      if (!holds(current, OWNER)) return undefined;
      if (!current.rerun) return null;
      // eslint-disable-next-line no-unused-vars -- rest destructuring drops the lease
      const { lease, ...rest } = current;
      return { ...rest, state: 'queued', rerun: false, nextAt: 0 };
    });
    await finishedLine(
      [t('Notes saved to your Obsidian vault.'), lostImagesLine(written?.lostImages?.length)]
        .filter(Boolean)
        .join(' ')
    );
  } catch (error) {
    if (!job) {
      await state(error.message, true);
      return;
    }
    let failed;
    await updateJob(job.id, current =>
      holds(current, OWNER) ? (failed = failedJob(current, error, Date.now())) : undefined
    );
    // Without a vault the save waits, and the window's own line says to connect one.
    if (failed && !isVaultMissing(error.message))
      // The only local job is a save (jobs.js LOCAL_KINDS).
      await state(
        failed.state === 'queued'
          ? t('Saving will be tried again: {error}', { error: shownError(error.message) })
          : t('Saving needs attention: {error}', { error: shownError(error.message) }),
        true
      );
  } finally {
    processing.delete(kind);
  }
}

/**
 * Whether a lesson's drafts end in a flush: a recorded lecture that was left (`left`: the video
 * ended, the next lecture began, the tab closed or the capture stopped) and is no longer recording.
 * A pause is not leaving: what a chunk left out rides with the next one on resume.
 *
 * @param {import('../shared/types.js').Lesson|null|undefined} lesson The lesson.
 * @returns {boolean} True when the rest should be drafted.
 */
const finished = lesson =>
  !!lesson && !(running && session?.id === lesson.id) && recordedLecture(lesson) && !!lesson.left;

/**
 * Runs what follows an applied answer. The answer is in the lesson and its job is gone, so a
 * failure here is shown as the status instead of going back to the runner, which would apply it
 * again.
 *
 * @param {() => Promise<any>} action What follows.
 * @returns {Promise<any>} The action's result; it never rejects because of it.
 */
const followUp = action => action().catch(error => state(error.message, true));

/**
 * Applies an AI answer the service worker saved on a job it leases. The lesson being recorded lives
 * in this document's memory, so its cues and notes are updated here. The job is deleted (or kept
 * for review) under the runner's lease; an error goes back to the runner, which applies the retry
 * rules. Until the answer and what follows it are done, the lesson counts as busy.
 *
 * @param {object} message `jobId` and the runner's lease `owner`.
 * @returns {Promise<void>} Resolves once applied.
 * @throws {Error} When the job is no longer running or the answer is refused.
 */
async function applyJob(message) {
  const id = (await jobs()).find(j => j.id === message.jobId)?.sessionId;
  if (!id) return applyAnswerOf(message);
  applying.set(id, (applying.get(id) || 0) + 1);
  try {
    return await applyAnswerOf(message);
  } finally {
    const left = applying.get(id) - 1;
    if (left > 0) applying.set(id, left);
    else applying.delete(id);
    noteIdle(id);
  }
}
/**
 * The work of applyJob: applies the answer by the job's kind.
 *
 * @param {object} message The `apply` message.
 * @param {string} message.jobId The job that holds the answer.
 * @param {string} message.owner The runner's lease owner id.
 * @returns {Promise<void>} Resolves once applied and followed up.
 * @throws {Error} With `retryable: false` for a lost task or an unknown kind, and with code
 *   `invalid-answer` for an answer that fails validation.
 */
async function applyAnswerOf({ jobId, owner: lease }) {
  settings = settingsFrom(await get('settings'));
  const job = (await jobs()).find(j => j.id === jobId);
  if (!holds(job, lease) || !job.output)
    throw Object.assign(Error(t('This task is no longer running.')), { retryable: false });
  const finalize = change =>
    updateJob(jobId, current => (holds(current, lease) ? change(current) : undefined));
  if (job.payload?.redraft) return applyRedraft(job, finalize);
  if (job.kind === 'organize') return applyOrganization(job, finalize);
  if (job.kind === 'transcribe') {
    const owner = await withLesson(job.sessionId, async () => {
      const owner = await ownerFor(job.sessionId);
      if (!owner || owner.deletedAt) {
        await finalize(() => null);
        return null;
      }
      // The words its overlaps repeat are dropped, and its text is spread over its play time.
      const added = transcriptCues(owner.cues, job.payload, job.output.text, job.id).map(cue =>
        addCue(owner.cues, cue)
      );
      if (added.some(Boolean)) owner.lastCueAt = owner.playClock || 0;
      await saveSession(owner);
      await finalize(() => null);
      return owner;
    });
    if (!owner) return;
    // Audio is transcribed after it is recorded, so the last segment of a lesson arrives after
    // its pause or lesson change already flushed: a lesson no longer recording drafts the text
    // it brings even when it is short.
    await followUp(() => queueGeneration(owner, false, !(running && session?.id === owner.id)));
  } else if (job.kind === 'generate') {
    const output = job.output;
    // Read, merge and save inside the lesson's queue, so a transcription applied at the same
    // moment can't overwrite this answer, or this answer its cue.
    const outcome = await withLesson(job.sessionId, async () => {
      const owner = await ownerFor(job.sessionId);
      const current = await get('session:' + job.sessionId, false);
      if (!current || current.deletedAt) {
        await finalize(() => null);
        return null;
      }
      // An answer that fails validation goes back to the runner as an invalid answer (code
      // invalid-answer): it retries the chunk once with a corrective message, then marks only
      // this chunk failed. Nothing is changed on the lesson until the whole answer passes.
      const draft = lesson => {
        try {
          return applyNoteDraft(aiView(lesson), job.payload.input, output.result);
        } catch (error) {
          // English only: the reason goes back to the AI as its correction
          throw Object.assign(
            error instanceof TypeError
              ? Error('The answer did not match the required structure.')
              : error,
            { code: 'invalid-answer', retryable: false }
          );
        }
      };
      if (
        JSON.stringify(current.result) !== (job.payload.priorResult ?? JSON.stringify(owner.result))
      ) {
        // The answer (its actions and the sections it names) waits for the learner, who can
        // merge it into the notes as they are then ('merge-review'), never as they were. Its
        // evidence waits aside with it (live.js openEvidence), so later drafts carry on.
        await finalize(saved => {
          // eslint-disable-next-line no-unused-vars -- rest destructuring drops the lease and answer
          const { lease: held, output: answer, ...rest } = saved;
          return {
            ...rest,
            state: 'review',
            review: answer.result,
            error: t(
              'Your notes changed while this update was being written, so it waits for your review. Later notes continue.'
            )
          };
        });
        return { owner, held: true };
      }
      const applied = draft(owner);
      owner.noteRevision = current.noteRevision;
      // The notes, and which cues they account for: processed, carried to the next chunk once,
      // skipped as filler, or recorded as uncovered.
      await saveChanged(owner, applied, { reason: 'generated' });
      await finalize(() => null);
      return { owner, held: false };
    });
    if (!outcome) return;
    const { owner, held } = outcome;
    // A recorded lecture no longer recording drafts what is left, cues carried from this chunk
    // included, as the transcription path does: nothing else would start that draft. After a
    // held answer this drafts the evidence that came in meanwhile. An imported document keeps
    // one draft per Update notes now.
    await followUp(async () => {
      if (settings.autoSave && !held) await schedule('save', owner, {}, 'save:' + owner.id);
      const latest = await ownerFor(job.sessionId);
      await queueGeneration(latest, false, finished(latest));
    });
    if (held) {
      await state(t('A note update waits for your review in Activity. Later notes continue.'));
      return;
    }
  } else if (job.kind === 'rewrite') {
    // A Hybrid rewrite (hybrid.js) regroups its stretch's sections by reference. A refused answer
    // goes back to the runner as an invalid answer (one corrective retry, then Activity); one
    // whose sections changed meanwhile is dropped, and its stretch closes with the drafts kept.
    const outcome = await withLesson(job.sessionId, async () => {
      const owner = await ownerFor(job.sessionId);
      const current = await get('session:' + job.sessionId, false);
      if (!owner || !current || current.deletedAt) {
        await finalize(() => null);
        return null;
      }
      let applied;
      try {
        applied = applyRewrite(aiView(owner), job.payload.input, job.output.result);
      } catch (error) {
        if (error.code !== 'stale-rewrite')
          // English only: the reason goes back to the AI as its correction
          throw Object.assign(
            error instanceof TypeError
              ? Error('The answer did not match the required structure.')
              : error,
            { code: 'invalid-answer', retryable: false }
          );
        if (windowOf(owner).rewriting === job.payload.input.window) {
          owner.hybrid = closeWindow(owner);
          await saveSession(owner);
        }
        await finalize(() => null);
        return { owner, stale: error.message };
      }
      owner.noteRevision = current.noteRevision;
      await saveChanged(owner, applied, { reason: 'generated' });
      await finalize(() => null);
      return { owner };
    });
    if (!outcome) return;
    await followUp(async () => {
      if (settings.autoSave && !outcome.stale)
        await schedule('save', outcome.owner, {}, 'save:' + outcome.owner.id);
      const latest = await ownerFor(job.sessionId);
      await queueGeneration(latest, false, finished(latest));
    });
    if (outcome.stale) {
      await state(outcome.stale);
      return;
    }
  } else if (job.kind === 'cleanup') {
    // The lecture-end cleanup (cleanup.js) regroups the whole note by reference and adds the
    // summary, questions, key terms and tags. A refused answer goes back to the runner as an
    // invalid answer (one corrective retry, then Activity); one whose notes changed meanwhile
    // waits in Activity with Retry, and the drafts' note stays as it is.
    const outcome = await withLesson(job.sessionId, async () => {
      const owner = await ownerFor(job.sessionId);
      const current = await get('session:' + job.sessionId, false);
      if (!owner || !current || current.deletedAt) {
        await finalize(() => null);
        return null;
      }
      let applied;
      try {
        applied = applyCleanup(aiView(owner), job.payload.input, job.output.result);
      } catch (error) {
        if (error.code !== 'stale-cleanup')
          // English only: the reason goes back to the AI as its correction
          throw Object.assign(
            error instanceof TypeError
              ? Error('The answer did not match the required structure.')
              : error,
            { code: 'invalid-answer', retryable: false }
          );
        await finalize(saved => {
          // eslint-disable-next-line no-unused-vars -- rest destructuring drops the lease and answer
          const { lease: held, output: answer, ...rest } = saved;
          return {
            ...failedJob(rest, { message: error.message, retryable: false }, Date.now()),
            chunkFailed: true
          };
        });
        return { owner, stale: error.message };
      }
      owner.noteRevision = current.noteRevision;
      // When the cleanup tidied the notes: the save line of the lesson shows it (workbench.js).
      await saveChanged(owner, { ...applied, cleanedAt: Date.now() }, { reason: 'generated' });
      await finalize(() => null);
      return { owner };
    });
    if (!outcome) return;
    await followUp(async () => {
      if (settings.autoSave && !outcome.stale)
        await schedule('save', outcome.owner, {}, 'save:' + outcome.owner.id);
      const latest = await ownerFor(job.sessionId);
      await queueGeneration(latest, false, finished(latest));
    });
    if (outcome.stale) {
      await state(outcome.stale, true);
      return;
    }
    await finishedLine(CLEANUP_DONE(outcome.owner.lesson));
    return;
  } else throw Object.assign(Error(t('Unknown AI task.')), { retryable: false });
  await finishedLine(t('Evidence processed. Notes and jobs are checkpointed locally.'));
}

/* ---------------------------- Redraft from saved evidence ---------------------------- */

/**
 * The Redrafts in progress. A Redraft (redraft.js) plays a recorded lecture's saved captions and
 * screenshots through the learner's chosen mode on a shadow of the lesson, one AI call at a time:
 * each request is queued as an ordinary note job (the service worker's runner makes the call with
 * the chosen service's own models, writes the ledger row and enforces the budget and key rules),
 * its answer is applied to the shadow here, and the player's next request follows. The lesson
 * itself is not touched until the last answer is in. Runs live in this document's memory, one per
 * lecture, so a Redraft never mixes with another lecture's evidence and can run while another
 * lecture records.
 *
 * By lesson id: { id, provider, mode, shadow, steps, signature, calls, frames, lesson }.
 */
const redrafts = new Map();
const JOB_KINDS = { draft: 'generate', rewrite: 'rewrite', cleanup: 'cleanup' };
const MODE_NAMES = { realtime: t('Real-time'), hybrid: t('Hybrid'), interval: t('Interval') };
const SERVICE_NAMES = { claude: 'Claude', openai: 'OpenAI' };

/**
 * Starts a Redraft of a lecture and queues its first call.
 *
 * @param {string} sessionId The lesson's id.
 * @param {object} [choice={}] What the learner chose in the dialog.
 * @param {string} choice.mode One of REDRAFT_MODES.
 * @param {'claude'|'openai'} choice.provider The AI service to use.
 * @param {boolean} [choice.cleanup] Run the cleanup pass at the end.
 * @returns {Promise<void>} Resolves once the first call is queued.
 * @throws {Error} When the choice is invalid or this lecture can't be redrafted now.
 */
async function startRedraft(sessionId, choice = {}) {
  const { mode, provider, cleanup: withCleanup } = choice;
  if (!REDRAFT_MODES.includes(mode)) throw Error(t('Choose Real-time, Hybrid or Interval.'));
  if (!PROVIDERS.includes(provider)) throw Error(t('Choose Claude or OpenAI.'));
  if (redrafts.has(sessionId))
    throw Error(
      t('This lecture’s notes are already being redrafted. Cancel that in Activity first.')
    );
  // Its answers are applied to the stored lesson.
  await saveHeld(sessionId);
  const run = await withLesson(sessionId, async () => {
    const owner = await get('session:' + sessionId, false);
    if (!owner || owner.deletedAt) throw Error(t('This lesson is unavailable.'));
    const block = redraftBlock(owner, { recording: running && session?.id === sessionId });
    if (block) throw Error(block);
    settings = settingsFrom(await get('settings'));
    const options = redraftSettings(
      effectiveSettings(settings, owner, (await get('profiles')) || {}),
      { mode, provider, cleanup: withCleanup }
    );
    // A screenshot whose image is gone from local storage is left out, as live notes skip it.
    const frames = new Map(),
      missing = new Set();
    for (const f of owner.frames || [])
      if (f.excluded) continue;
      else if (await getAsset(f.assetKey)) frames.set(f.id, f.assetKey);
      else missing.add(f.id);
    const { shadow, steps } = redraftPlayer(owner, options, { skip: missing });
    const run = {
      id: crypto.randomUUID(),
      provider,
      mode,
      shadow,
      steps,
      signature: evidenceSignature(owner),
      calls: 0,
      frames,
      lesson: owner.lesson || t('this lesson')
    };
    redrafts.set(sessionId, run);
    if (missing.size)
      await state(
        tn(
          missing.size,
          {
            one: 'A screenshot of “{lesson}” could not be read from local storage and is left out of the redraft.',
            other:
              '{n} screenshots of “{lesson}” could not be read from local storage and are left out of the redraft.'
          },
          { lesson: run.lesson }
        ),
        true
      );
    return run;
  });
  await state(
    t('Redrafting “{lesson}” in {mode} with {service}. The current notes stay until it finishes.', {
      lesson: run.lesson,
      mode: MODE_NAMES[mode],
      service: SERVICE_NAMES[provider]
    })
  );
  // A Redraft is AI work on the course as well: a course recorded before it had a subject or
  // path gets them suggested now (organize.js), once.
  const lesson = await get('session:' + sessionId, false);
  if (lesson)
    await suggestOrganization(
      lesson,
      effectiveSettings(settings, lesson, (await get('profiles')) || {})
    );
  await followUp(() => advanceRedraft(sessionId, run));
}

/**
 * Asks for the player's next request, or finishes when there is none.
 *
 * @param {string} sessionId The lesson's id.
 * @param {object} run Its entry in `redrafts`; a run that was replaced or canceled does nothing.
 * @returns {Promise<void>} A failure ends the Redraft instead of rejecting.
 */
async function advanceRedraft(sessionId, run) {
  if (redrafts.get(sessionId) !== run) return;
  let next;
  try {
    next = run.steps.next();
    if (next.done) return await finishRedraft(sessionId, run);
    const step = next.value;
    // Each screenshot is read from local storage, as a live draft reads it.
    for (const image of step.input.images || []) {
      const blob = await getAsset(run.frames.get(image.id));
      if (!blob) throw Error(t('A saved screenshot could not be read from local storage.'));
      image.dataUrl = await base64(blob, true);
    }
    run.calls++;
    await saveJob({
      id: `redraft:${run.id}:${run.calls}`,
      kind: JOB_KINDS[step.kind],
      sessionId,
      provider: run.provider,
      payload: { input: step.input, redraft: { run: run.id, call: run.calls } },
      state: 'queued',
      attempts: 0,
      nextAt: 0,
      created: Date.now()
    });
    kickRunner();
    await state(
      t('Redrafting “{lesson}”: call {call}, up to {time} of the lecture.', {
        lesson: run.lesson,
        call: run.calls,
        time: timestamp(step.seconds)
      })
    );
  } catch (error) {
    await failRedraft(sessionId, run, error);
  }
}

/**
 * Applies an answer to one of the Redraft's calls to its shadow. A bad answer goes back to the
 * runner as an invalid answer (one corrective retry, then Activity), as a live note's does.
 *
 * @param {import('../shared/types.js').Job} job The job with its answer.
 * @param {(change: (job: import('../shared/types.js').Job) =>
 *   import('../shared/types.js').Job|null) => Promise<any>} finalize Updates or removes the job
 *   under the runner's lease.
 * @returns {Promise<void>} Resolves once applied and the next call is queued.
 * @throws {Error} With code `invalid-answer` when the answer is refused.
 */
async function applyRedraft(job, finalize) {
  const sessionId = job.sessionId,
    run = redrafts.get(sessionId);
  if (!run || run.id !== job.payload.redraft.run) {
    // The Redraft was canceled or lost with a restart: the answer is not wanted any more.
    await finalize(() => null);
    return;
  }
  try {
    applyAnswer(
      run.shadow,
      { kind: job.kind === 'generate' ? 'draft' : job.kind, input: job.payload.input },
      job.output.result
    );
  } catch (error) {
    if (['stale-rewrite', 'stale-cleanup'].includes(error.code)) {
      await finalize(() => null);
      await failRedraft(sessionId, run, error);
      return;
    }
    // English only: the reason goes back to the AI as its correction
    throw Object.assign(
      error instanceof TypeError
        ? Error('The answer did not match the required structure.')
        : error,
      { code: 'invalid-answer', retryable: false }
    );
  }
  await finalize(() => null);
  await followUp(() => advanceRedraft(sessionId, run));
}

/**
 * The last answer is in: the shadow's notes become the lecture's new revision, and the notes they
 * replace stay in History. The learner's edited sections and My notes are kept as they are now.
 *
 * @param {string} sessionId The lesson's id.
 * @param {object} run Its Redraft.
 * @returns {Promise<void>} Resolves once saved.
 */
async function finishRedraft(sessionId, run) {
  const saved = await withLesson(sessionId, () =>
    saveSession(
      { id: sessionId },
      {
        reason: REDRAFT_REASON,
        update: current => redraftFields(current, run.shadow, run.signature)
      }
    )
  );
  redrafts.delete(sessionId);
  settings = settingsFrom(await get('settings'));
  if (settings.autoSave) await schedule('save', saved, {}, 'save:' + sessionId);
  await state(
    t('Redrafted “{lesson}” in {mode} with {service}. The earlier notes are in History.', {
      lesson: run.lesson,
      mode: MODE_NAMES[run.mode],
      service: SERVICE_NAMES[run.provider]
    })
  );
}

/**
 * Stops a Redraft that cannot go on: its waiting calls are dropped and the lecture's notes stay as
 * they were.
 *
 * @param {string} sessionId The lesson's id.
 * @param {object} run Its Redraft.
 * @param {Error} error Why, shown on the status line.
 * @returns {Promise<void>} Resolves once reported.
 */
async function failRedraft(sessionId, run, error) {
  if (redrafts.get(sessionId) === run) redrafts.delete(sessionId);
  await dropRedraftJobs(run.id);
  await state(
    t('The redraft of “{lesson}” stopped: {error} The notes were left as they were.', {
      lesson: run.lesson,
      error: error.message
    }),
    true
  );
}

/**
 * Cancels a lecture's Redraft at the learner's request.
 *
 * @param {string} sessionId The lesson's id.
 * @returns {Promise<void>} Resolves once its calls are dropped.
 */
async function cancelRedraft(sessionId) {
  const run = redrafts.get(sessionId);
  redrafts.delete(sessionId);
  await dropRedraftJobs(run?.id);
  if (run)
    await state(
      t('Redraft of “{lesson}” canceled. The lecture’s notes were not changed.', {
        lesson: run.lesson
      })
    );
}

/**
 * Removes a Redraft's calls that are not running. A running call is aborted by the runner, and its
 * answer, when it arrives, finds no Redraft to apply to.
 *
 * @param {string} [runId] The Redraft; without one, every Redraft's calls go.
 * @returns {Promise<void>} Resolves once removed.
 */
async function dropRedraftJobs(runId) {
  for (const job of await jobs())
    if (job.payload?.redraft && (!runId || job.payload.redraft.run === runId))
      await updateJob(job.id, current =>
        current && current.state !== 'running' ? null : undefined
      );
}

/**
 * Merges an answer the learner reviewed (workbench.js) into the lesson's notes as they are now,
 * through the same checks and guards as any answer: an "add" appends to the section as it is now, a
 * "fix" that would drop points is refused, and new sections take new ids. Its cues are marked as an
 * applied answer's are. An answer that no longer fits the notes is not merged.
 *
 * @param {string} jobId The job held for review.
 * @returns {Promise<void>} Resolves once merged and followed up.
 * @throws {Error} When the review was already handled, the lesson is gone or the answer no longer
 *   fits.
 */
async function mergeReview(jobId) {
  const job = (await jobs()).find(j => j.id === jobId);
  if (job?.state !== 'review' || !job.review)
    throw Error(t('This update was already handled. Close this review.'));
  const owner = await withLesson(job.sessionId, async () => {
    const owner = await ownerFor(job.sessionId);
    if (!owner || owner.deletedAt) throw Error(t('This lesson is unavailable.'));
    let applied;
    try {
      applied = applyNoteDraft(aiView(owner), job.payload.input, job.review);
    } catch (error) {
      throw Error(
        t(
          'This update no longer fits the notes: {error} Cancel the task in Activity; its evidence goes into a later update.',
          { error: error.message }
        ),
        { cause: error }
      );
    }
    await saveChanged(owner, applied, { reason: 'generated' });
    await updateJob(job.id, current => (current?.state === 'review' ? null : undefined));
    return owner;
  });
  settings = settingsFrom(await get('settings'));
  await followUp(async () => {
    if (settings.autoSave) await schedule('save', owner, {}, 'save:' + owner.id);
    await queueGeneration(owner, false, finished(owner));
  });
}

/**
 * One step of the learner editing a section or the summary (study.js editSection): open it, renew
 * its lock, save or cancel. It runs in the lesson's queue on its live copy, the one being recorded
 * included, so an answer applied at the same moment can neither undo the edit nor be undone by it.
 * Recording carries on throughout.
 *
 * @param {string} id The lesson's id.
 * @param {object} edit The step, as editSection takes it.
 * @returns {Promise<{ saved: boolean, part: object }>} Whether the notes changed, and the part as
 *   it is now: the text a new editor starts from, which no draft changes while it is locked.
 * @throws {Error} When the lesson is gone.
 */
async function editLesson(id, edit) {
  return withLesson(id, async () => {
    const owner = await ownerFor(id);
    if (!owner || owner.deletedAt) throw Error(t('This lesson is unavailable.'));
    const fields = editSection(owner, edit, Date.now());
    if (Object.keys(fields).length) await saveChanged(owner, fields, { lock: true });
    return { saved: 'result' in fields, part: editablePart(owner, edit) };
  });
}

/**
 * Moves the recording to the lecture the player now shows: the one before is left and drafted, and
 * the next one's lesson is found or made.
 *
 * @param {object} sample The player reading of the new lecture.
 * @returns {Promise<void>} Resolves once the new lecture is the active one.
 * @throws {Error} When recording may not move by itself (auto-advance off, another course or
 *   platform, a local file), so the tick pauses.
 */
async function transition(sample) {
  // The tick that called this pauses the recording and says why.
  if (
    localSourceUrl ||
    sample.platform === 'local' ||
    !settings.autoAdvance ||
    sample.platform !== session.platform ||
    sample.courseId !== session.courseId ||
    // Its platform was switched off in Preferences meanwhile (workbench.js sample).
    (sample.platform !== 'web' && !settings.platforms.includes(sample.platform))
  )
    throw Error(t('Lesson changed. Start or resume the next lesson in Lectrail.'));
  // The lecture is left: transcribed audio up to its last position is sent, unsent audio dropped.
  await transcriber?.end({ wall: lastSample?.wall, seconds: lastSample?.seconds });
  // The lecture is left: what its last chunk leaves out gets its second pass (live.js draftDue).
  session.left = true;
  await queueGeneration(session, true);
  await saveSession(session);
  if (!running) return;
  const previous = { lesson: session.lesson, numbers: positionOf(session) },
    fresh = !provisionalTitle(sample) && describesNew(sample, previous);
  const identity = newIdentity(sample.url),
    lessonId = await hash(identity),
    existing = await findLesson(sample.platform, sample.courseId, lessonId, sample);
  let known = false;
  // As starting it does (startRecording): taken in its queue, so an answer or a vault save still
  // running for it is on this copy; automatic notes that a canceled task stopped go on, and it is
  // being recorded again.
  if (existing)
    await withLesson(existing.id, async () => {
      const next = await ownerFor(existing.id);
      if (!next || !running) return;
      next.generationPaused = false;
      next.left = false;
      session = next;
      unsavedLessons.delete(next.id);
      known = true;
    });
  if (!running) return;
  if (!known)
    session = {
      id: crypto.randomUUID(),
      identity,
      lessonId,
      courseId: sample.courseId,
      course: session.course,
      platform: sample.platform,
      url: sample.url,
      lesson: sample.lesson,
      module: sample.module || '',
      // The title, section and numbers are provisional while the page still describes the
      // previous lecture; tick replaces them once it shows this one (pendingTitle).
      ...(fresh
        ? positionOf(sample)
        : {
            pendingTitle: {
              lesson: previous.lesson,
              numbers: previous.numbers,
              provisional: sample.lesson,
              module: sample.module || ''
            }
          }),
      // The platform's lecture number once the page shows this lecture; until then the next
      // number, provisional (core.js lessonOrder, updateTitle).
      ...(fresh && positionOf(sample).lectureNumber
        ? { order: Math.min(9999, positionOf(sample).lectureNumber) }
        : { order: session.order + 1, orderProvisional: true }),
      duration: sample.duration,
      cues: [],
      frames: [],
      events: [],
      result: null,
      personalNotes: '',
      created: new Date().toISOString()
    };
  await takeCourseNames(session, (await get('profiles'))?.courses?.[courseKey(session)]);
  await settingsHere();
  visuals = new VisualTracker();
  shots = screenWatch(session.screenshotsBlocked);
  transcriberFor(session);
  lastSample = null;
  lastLayout = '';
  gapFrom = null;
  await saveSession(session);
  // A crash or restart from now on resumes this lecture (resume.js).
  await writeResume();
  // Starting a lecture in a later section finishes the sections before it (uploads.js).
  checkUploads(session, { started: true });
  await state(t('Moved to the next lesson. Its own notes and evidence are active.'));
}

/**
 * Whether the player shows another lecture than the one being recorded. The next tick moves there
 * (transition).
 *
 * @param {object} sample The player reading.
 * @returns {boolean} True when it does.
 */
const movedOn = sample => !sameLesson(session, sample);
/**
 * Whether the page has gone to another `t` and its video hasn't loaded, so whether it is the next
 * lesson can't be told yet (core.js sameLesson).
 *
 * @param {object} sample The player reading.
 * @returns {boolean} True while it can't.
 */
const maybeMoved = sample =>
  session.duration > 0 && !(sample.duration > 0) && numberMoved(session, sample);
// The recorded video, still on the page after its address changed: its latest reading, and since
// when.
let oldVideo = null;
/**
 * Whether the page has gone to another lecture or a reading and still shows the recorded lecture's
 * video (core.js sameVideo). A video that stands still is waited for like a missing one
 * (awaitPlayer); one that plays on for RESUME_RULES oldVideoMs is taken as the new lesson's, and
 * the page hands its captions over again.
 *
 * @param {object} sample The player reading.
 * @returns {boolean} True while the page's own video is still to come.
 */
function oldVideoStays(sample) {
  const wall = Date.now();
  if (!movedOn(sample) || !sameVideo(session, oldVideo || lastSample, sample, wall)) {
    oldVideo = null;
    return false;
  }
  oldVideo = { seconds: sample.seconds, wall, since: oldVideo?.since ?? wall };
  if (sample.paused || wall - oldVideo.since < RESUME_RULES.oldVideoMs) return true;
  oldVideo = null;
  captionsRecording = crypto.randomUUID();
  return false;
}
// Whether the ad notice was shown for the ad now playing.
let adNoticed = false;
/** Milliseconds a failed tick waits for the report that its tab closed before it pauses. */
const TAB_CLOSE_MS = 300;
// The page shows no player: another part of the course is loading, or a reading stands between two
// lectures. `since` is when that began, `said` whether the status line said that recording waits.
let playerLost = null;
/**
 * Whether to go on waiting for a player (RESUME_RULES playerWaitMs). As with an ad, the lecture's
 * audio is closed where the lecture stopped and the last reading dropped, so its return is no seek;
 * a video found further on marks the part between as a gap (resumeGap).
 *
 * @returns {Promise<boolean>} False once the wait is over.
 */
async function awaitPlayer() {
  playerLost ??= { since: Date.now(), said: false };
  const waited = Date.now() - playerLost.since;
  if (waited >= RESUME_RULES.playerWaitMs) return false;
  if (playerLost.said || waited < RESUME_RULES.playerQuietMs) return true;
  playerLost.said = true;
  await transcriber
    ?.stop({ wall: lastSample?.wall, seconds: lastSample?.seconds })
    .catch(error => state(t('Audio transcription: {error}', { error: error.message }), true));
  if (!running) return true;
  gapFrom ??= session.lastSeconds ?? null;
  lastSample = null;
  await state(RESUME_TEXT.noPlayer);
  return true;
}
/**
 * The once-a-second step of a recording: reads the player, moves to the next lecture, advances the
 * clocks, keeps new cues and screenshots, runs the transcription fallback, saves the lesson and
 * queues a draft. Ticks never overlap. A failure pauses the recording, except a service worker that
 * stopped mid-request.
 *
 * @returns {Promise<void>} Resolves when the step is done; it does not reject for a capture
 *   failure.
 */
async function tick() {
  if (!running || ticking || transitioning) return;
  ticking = true;
  try {
    const sample = await background('SAMPLE', { tabId, captions: captionsRequest() });
    workerLost = null;
    if (!running) return;
    const stays = !!sample.video && oldVideoStays(sample);
    if (stays && !sample.paused) return;
    if (!sample.video || stays || maybeMoved(sample)) {
      if (await awaitPlayer()) return;
      throw Error(
        t('The video player is unavailable. Capture was paused with its checkpoint retained.')
      );
    }
    const back = playerLost?.said;
    playerLost = null;
    // An ad is playing: nothing of it is captured, and its clock is not the lecture's. The
    // lecture's audio is closed where the lecture stopped (kept or sent as transcription.js
    // decides), so the ad's audio is never recorded; a new segment starts when the lecture
    // returns. The previous reading is dropped so that return is no seek.
    if (sample.ad) {
      if (!adNoticed)
        await transcriber
          ?.stop({ wall: Date.now(), seconds: lastSample?.seconds })
          .catch(error => state(t('Audio transcription: {error}', { error: error.message }), true));
      lastSample = null;
      if (!adNoticed)
        await state(t('An ad is playing. Capture continues when the lecture returns.'));
      adNoticed = true;
      return;
    }
    if (adNoticed) {
      adNoticed = false;
      await state(t('Recording lesson evidence. The ad is over.'));
    }
    const switched = movedOn(sample);
    if (switched) await transition(sample);
    else if (back) await state(RESUME_TEXT.playerBack);
    if (!running) return;
    if (localSourceUrl) await syncLocalVideo(sample);
    // The first reading of a lecture resumed after a crash or restart: a video further on than
    // where recording stopped played unwatched in between (resume.js resumeGap).
    if (gapFrom != null) {
      const gap = switched ? null : resumeGap(gapFrom, sample.seconds);
      if (gap) session.events.push(gap);
      gapFrom = null;
    }
    session.lastSeconds = sample.seconds;
    // The last length known stays while the player loads.
    if (sample.duration > 0 || !session.duration) session.duration = sample.duration;
    // For the capture report's DRM state (capture-report.js).
    session.playerProtected = !!sample.protected;
    const sectionBefore = session.sectionNumber;
    if (!switched) updateTitle(session, sample);
    // The page now names the lecture's section: a later one finishes those before it.
    if (session.sectionNumber !== sectionBefore) checkUploads(session);
    const wall = Date.now();
    // The play clock counts video time, only while the video plays (live.js advancePlayClock):
    // every timed rule that reads it sees as much video per rule at any speed. The black-screen
    // check counts real time instead (screenClock).
    session.playClock = advancePlayClock(session.playClock, lastSample, sample, wall);
    screenClock = advancePlayClock(screenClock, lastSample, sample, wall, { speed: false });
    const seek =
      lastSample &&
      Math.abs(sample.seconds - lastSample.seconds) >
        ((wall - lastSample.wall) / 1000) * Math.max(sample.rate, 1) + 2;
    if (seek)
      // English only: a gap event, written into the saved note
      session.events.push(
        `Seek near ${sample.seconds.toFixed(1)} seconds: intervening content may be missing.`
      );
    const before = lastSample;
    // The stretch that just played, for the capture report's caption coverage (played.js). A seek
    // or a lesson change adds nothing: the video skipped, it didn't play.
    if (before && !before.paused && !sample.paused && !seek && !switched)
      session.playedRanges = addPlayedRange(session.playedRanges, before.seconds, sample.seconds);
    lastSample = { seconds: sample.seconds, wall, rate: sample.rate, paused: sample.paused };
    // Quiet (live.js draftDue) is measured from the last cue that brought something new.
    const arrived = sample.cues.filter(cue => addCue(session.cues, cue));
    if (arrived.length) session.lastCueAt = session.playClock || 0;
    // The course's sections as this page shows them, merged into the detected structure
    // (structure.js); an imported outline is never touched. A page that puts the video in another
    // course (a lesson recorded in a playlist, resumed on its own) says nothing of this one.
    const ownCourse = sample.courseId === session.courseId;
    if (ownCourse && sample.sections?.length) {
      const key = structureKey(session.platform, session.courseId),
        next = updateStructure(await get(key), sample.sections);
      if (next) await put(key, next);
    }
    if (ownCourse && sample.outline?.length) {
      const key = `outline:${session.platform}:${session.courseId}`,
        old = await get(key);
      if (old?.source !== 'imported') await put(key, { source: 'detected', items: sample.outline });
    }
    // While the tab or the player changes size (the side panel docking, a resize, a scroll),
    // the captured frame can lag a tick behind the page's measurements: wait for both to settle.
    const layout = JSON.stringify(
      [sample.viewport, sample.rect, video.videoWidth, video.videoHeight].map(v =>
        v && typeof v === 'object' ? Object.values(v).map(Math.round) : v
      )
    );
    const resized = layout !== lastLayout;
    lastLayout = layout;
    // Preferences saved while recording apply from this tick: the screenshot mode, gap and cap.
    settings = await get('settings')
      .then(settingsFrom)
      .catch(() => settings);
    visuals.limit({ gapSeconds: settings.screenshotGap, perMinute: settings.screenshotCap });
    if (
      !sample.paused &&
      settings.screenshots === 'changes' &&
      // Resumed after a restart without the tab's picture: captions only, until a toolbar click.
      !needsCapture() &&
      !resized &&
      // The snip overlay is on the page while the learner draws.
      !openSnip() &&
      // A player that blocks screenshots is looked at again every 30 s of playback, not every tick.
      screenDue(shots, screenClock)
    ) {
      try {
        await captureFrame(false, sample);
      } catch (error) {
        if (running && !error.black)
          await state(
            t('Capture continues; image skipped: {error}', { error: error.message }),
            true
          );
      }
    }
    // The end of the video is the end of the lesson: draft whatever new text is left.
    const ended = sample.duration > 0 && sample.seconds >= sample.duration - 1.5;
    // Captions first: the fallback transcribes only after 30 s of playback without a caption
    // cue (transcription.js). A failure there never stops the capture.
    await refreshAiStatus();
    await transcriberFor(session)
      .tick({
        wall,
        clock: session.playClock || 0,
        seconds: sample.seconds,
        rate: sample.rate,
        paused: sample.paused,
        seek: !!seek,
        before: before?.seconds,
        arrived,
        cues: session.cues,
        ended,
        captioned: session.cues.some(c => !transcribed(c)),
        notesOn: notesHere,
        possible: openaiKey && !!stream?.getAudioTracks().length,
        allowed: settings.audio ? 'audio' : session.transcribeAudio ? 'button' : false
      })
      .catch(error => state(t('Audio transcription: {error}', { error: error.message }), true));
    // Recording stopped while this tick ran (a pause, or the tab closed): the pause saves this
    // copy, and once it has, answers go to the stored one. How the lecture ended is already on it,
    // so `left` must not be written from this older sample.
    if (!running) return;
    await saveSession(session);
    if (!running) return;
    // The tracker kept or retained a screen: a resumed recording must know it (resume.js). The
    // lesson itself was just saved; this record is written only when the tracker changed.
    if (visuals.version !== resumeVersion) await writeResume();
    // At the end of the video the lecture is left; playing it again from earlier is not.
    // The course's last lecture ending finishes its sections (uploads.js), once its notes are.
    if (ended && !session.left) checkUploads(session);
    session.left = ended;
    await queueGeneration(session, false, ended);
    const record = await get('engine-state');
    if (!running) return;
    await put('engine-state', {
      ...record,
      running,
      sessionId: session.id,
      tabId,
      updated: wall,
      transcription: transcriptionState(),
      needsCapture: needsCapture()
    });
  } catch (error) {
    // The service worker stopped while it answered (Chrome stops it at will; the next request
    // starts a new one). Recording goes on: the next tick asks again, and the page hands over
    // its caption track again under a new caption recording (content.js), so cues the stopped
    // worker took are not lost; addCue drops the ones already here.
    if (
      error.transport &&
      running &&
      Date.now() - (workerLost ??= Date.now()) < RESUME_RULES.workerWaitMs
    ) {
      captionsRecording = crypto.randomUUID();
      return;
    }
    workerLost = null;
    // A lesson tab that closes makes the request in flight fail a moment before its close is
    // reported ('tab-closed'), and only that says whether the lecture is left or the browser is
    // quitting. Whatever stopped the recording meanwhile has said so.
    await new Promise(resolve => setTimeout(resolve, TAB_CLOSE_MS));
    if (!running) return;
    await stopRecording(error);
  } finally {
    ticking = false;
  }
}

// The pause under way: a promise of its end, with what pause answers.
let pausing = null;
/**
 * Stops the recording. A pause asked for while one is under way is that one.
 *
 * @param {object} [options] How it stops.
 * @param {boolean} [options.keep=false] The lecture may still be resumed (resume.js), as when its
 *   tab closed with its window; any other pause is the learner's or final, so nothing is resumed
 *   after it.
 * @returns {Promise<Error|null>} The error of what could not be saved, or null.
 */
async function pause({ keep = false } = {}) {
  const under = pausing;
  if (under) {
    if (!keep) await clearResume().catch(() => {});
    return under;
  }
  // With nothing being recorded (a start that was refused) there is nothing to save, unless an
  // earlier save failed.
  const lesson = running ? session : null;
  if (lesson) unsavedLessons.set(lesson.id, lesson);
  pausing = endRecording(keep).finally(() => {
    pausing = null;
  });
  return pausing;
}
/**
 * The work of pause. It never fails: whatever goes wrong, the badge and the state say that
 * recording stopped. What could not be saved is said instead of the usual line.
 *
 * @param {boolean} keep As pause takes it.
 * @returns {Promise<Error|null>} The error of what could not be saved, or null.
 */
async function endRecording(keep) {
  running = false;
  stoppedBy = '';
  releasePort();
  workerLost = null;
  playerLost = null;
  oldVideo = null;
  gapFrom = null;
  if (!keep) await clearResume().catch(() => {});
  await closeSnip();
  // Audio recorded so far is sent if the fallback runs; else it stays for the button.
  await transcriber
    ?.stop({ wall: lastSample?.wall, seconds: lastSample?.seconds })
    .catch(error => state(t('Audio transcription: {error}', { error: error.message }), true));
  await stopCapture();
  await picturesKept();
  const unsaved = await saveUnsaved();
  // A service worker that stopped mid-request is started again by the next one.
  const stopped = () => background('RECORDING', { running: false });
  await stopped()
    .catch(stopped)
    .catch(() => {});
  stoppedBy = unsaved?.message || '';
  if (unsaved) await state(stoppedBy, true);
  else await state(t('Collection paused. Evidence is retained; queued jobs can finish.'));
  return unsaved;
}
/**
 * Saves what was recorded and isn't stored yet: the lecture a pause ends, and any that an earlier
 * save refused, as with full storage. Each is saved in its lesson's queue: an answer being applied
 * to that copy is saved with it, and the next one is applied to the stored lesson. A copy that
 * can't be saved stays in unsavedLessons. The text left in a saved one is drafted.
 *
 * @returns {Promise<Error|null>} Why one could not be saved, or null.
 */
async function saveUnsaved() {
  let failure = null;
  const saved = [];
  for (const [id, lesson] of [...unsavedLessons])
    await withLesson(id, async () => {
      // Taken by a start meanwhile.
      if (unsavedLessons.get(id) !== lesson) return;
      try {
        await saveSession(lesson);
        saved.push(lesson);
      } catch (error) {
        failure ??= error;
        // One deleted for good has no lesson to be kept for.
        if (error.code !== 'lesson-deleted') return;
      }
      unsavedLessons.delete(id);
    });
  // A pause ends this stretch of the lesson: draft whatever new text is left.
  for (const lesson of saved) await queueGeneration(lesson, false, true).catch(() => {});
  return failure;
}
/**
 * Saves the lessons an earlier save refused, before one of them is changed in the store: a copy of
 * it kept here would be saved over the change later. Another lesson that still can't be saved is in
 * nobody's way.
 *
 * @param {string} [id] The lesson about to change.
 * @returns {Promise<void>} Resolves once its stored copy is the latest one.
 * @throws {Error} When that lesson still can't be saved.
 */
async function saveHeld(id) {
  await pausing;
  const failure = await saveUnsaved();
  if (failure && unsavedLessons.has(id)) throw failure;
}
/**
 * Ends the tab capture (or the imported video's playback) and what listens to it.
 *
 * @returns {Promise<void>} Resolves once released.
 */
async function stopCapture() {
  stream?.getTracks().forEach(t => t.stop());
  stream = null;
  if (audioContext) await audioContext.close().catch(() => {});
  audioContext = null;
  analyser = null;
  video.srcObject = null;
  if (localSourceUrl) {
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(localSourceUrl);
    localSourceUrl = null;
  }
}
/**
 * Makes the hidden copy of an imported video follow the player the learner watches.
 *
 * @param {object} sample The player reading.
 * @returns {Promise<void>} Resolves once at the same position and playing state.
 * @throws {Error} When the seek doesn't finish within 5 s.
 */
async function syncLocalVideo(sample) {
  video.playbackRate = sample.rate || 1;
  if (Math.abs(video.currentTime - sample.seconds) > 0.3) {
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        video.removeEventListener('seeked', done);
      };
      const done = () => {
        cleanup();
        resolve();
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(Error(t('The local video could not seek to the source position.')));
      }, 5000);
      video.addEventListener('seeked', done, { once: true });
      video.currentTime = sample.seconds;
    });
  }
  if (sample.paused) video.pause();
  else if (video.paused) await video.play();
}
/* ---------------------- Resume after a crash or restart ---------------------- */
// resume.js holds the rules. The record of the lecture being recorded (RESUME_KEY) is written
// when recording starts or moves to the next lecture and when the screenshot tracker keeps a
// screen; the lesson record itself is saved every tick. A new engine that finds the record
// carries on with that lecture once its tab is found.
let resumeVersion = -1,
  // A recording this engine found when it loaded, waiting for its lesson tab:
  // { record, since, looks }.
  waiting = null,
  waitTimer = null,
  // Where a resumed lecture's recording stopped (its lastSeconds), for the first tick's gap.
  gapFrom = null,
  // A lesson tab that closed with its window, or whose capture ended: { id, tabId, timer }.
  closing = null,
  // Held while recording: when this document closes or crashes, the service worker sees the
  // port drop and opens a new engine (background.js).
  enginePort = null,
  // Since when ticks fail because the service worker stopped mid-request.
  workerLost = null,
  starting = false;

/**
 * Writes the record of the lecture being recorded (resume.js), with the tracker's snapshot.
 *
 * @returns {Promise<void>} Resolves once stored; at once when nothing records.
 */
async function writeResume() {
  if (!running || !session) return;
  resumeVersion = visuals.version;
  await put(
    RESUME_KEY,
    resumeRecord(session, { tabId, local: !!localSourceUrl, visuals: visuals.snapshot() })
  );
}
/**
 * Removes the resume record: nothing is resumed after this.
 *
 * @param {string} [id] Remove it only if it is this lecture's.
 * @returns {Promise<void>} Resolves once removed.
 */
async function clearResume(id) {
  const record = await get(RESUME_KEY);
  if (record && (!id || record.sessionId === id)) await remove(RESUME_KEY);
}
/**
 * Opens the port that tells the service worker this engine is alive (ENGINE_PORT), and opens it
 * again when the worker stops.
 */
function holdPort() {
  if (enginePort || !running || typeof chrome.runtime.connect !== 'function') return;
  try {
    enginePort = chrome.runtime.connect({ name: ENGINE_PORT });
  } catch {
    enginePort = null;
    return;
  }
  const port = enginePort;
  port.onDisconnect.addListener(() => {
    if (enginePort !== port) return;
    enginePort = null;
    // The service worker stopped: the port is held again with the next one.
    setTimeout(holdPort, 1000);
  });
}
/** Closes that port once recording stops. */
function releasePort() {
  const port = enginePort;
  enginePort = null;
  port?.disconnect();
}
/**
 * Marks a lecture as left for good: what its drafts left out gets its pass (live.js draftDue). The
 * copy in memory says so too, so a pause still saving it can't write it back as not left.
 *
 * @param {string} id The lesson's id.
 * @returns {Promise<void>} Resolves once stored; the draft follows on its own.
 */
async function leaveLecture(id) {
  if (session?.id === id && !running) session.left = true;
  await withLesson(id, async () => {
    const left = await ownerFor(id);
    if (left && !left.deletedAt && !left.left) {
      left.left = true;
      await saveSession(left);
    }
  });
  void queueGeneration({ id }, false, true).catch(() => {});
}
/**
 * The lesson's tab closed with its window, or its capture ended: recording stops now, and the
 * lecture is left only if this engine still runs a moment later (RESUME_RULES.closeGraceMs). A
 * browser quitting closes its windows this way and ends the engine first, so the next start carries
 * on with the lecture instead.
 *
 * @returns {Promise<void>} Resolves once paused.
 */
async function leaveSoon() {
  clearTimeout(closing?.timer);
  // Set first: the tab's own close may be reported while the pause is still saving.
  closing = {
    id: session.id,
    tabId,
    timer: setTimeout(
      () => void leaveClosed().catch(error => state(error.message, true)),
      RESUME_RULES.closeGraceMs
    )
  };
  await pause({ keep: true });
}
/**
 * Leaves the lecture of a closed tab, unless it is being recorded again.
 *
 * @returns {Promise<void>} Resolves at once when no close is pending.
 */
async function leaveClosed() {
  const closed = closing;
  closing = null;
  if (!closed) return;
  clearTimeout(closed.timer);
  if (running && session?.id === closed.id) return;
  await clearResume(closed.id);
  await leaveLecture(closed.id);
}
/** Gives up looking for the tab of an interrupted recording. */
function stopWaiting() {
  waiting = null;
  clearTimeout(waitTimer);
  waitTimer = null;
}
/**
 * At load: a recording that stopped with the previous engine (its document closed or crashed, the
 * browser quit or restarted) is resumed once its lesson tab is found.
 *
 * @returns {Promise<void>} Resolves after the first look.
 */
async function resumeAtLoad() {
  const record = await get(RESUME_KEY);
  if (!record?.sessionId || running || starting) return;
  waiting = { record, since: Date.now(), looks: 0 };
  await state(RESUME_TEXT.waiting(record.lesson || t('this lecture')));
  await lookForTab();
}
/**
 * One look for the waiting lecture's tab (background.js RESUME_TAB finds it, and the stream id when
 * Chrome still lets Lectrail capture it). Found, the recording resumes; else the next look follows
 * (resume.js nextLook), until the wait is over.
 *
 * @returns {Promise<void>} Resolves when this look is done.
 */
async function lookForTab() {
  clearTimeout(waitTimer);
  waitTimer = null;
  const wait = waiting;
  if (!wait) return;
  if (running) return stopWaiting();
  const record = await get(RESUME_KEY);
  // A start or a pause meanwhile replaced or removed it.
  if (record?.sessionId !== wait.record.sessionId) {
    if (waiting === wait) stopWaiting();
    return;
  }
  if (resumeBlock(record, await get('session:' + record.sessionId, false))) {
    if (waiting === wait) stopWaiting();
    await clearResume(record.sessionId);
    return;
  }
  const found = await background('RESUME_TAB', { url: record.url, tabId: record.tabId }).catch(
    () => null
  );
  if (waiting !== wait || running || starting) return;
  if (found?.tabId)
    try {
      await start({
        resume: true,
        sessionId: record.sessionId,
        tabId: found.tabId,
        streamId: found.streamId || null
      });
      return;
    } catch {
      // The player isn't ready yet, or the page shows something else for now: look again.
      if (!running) await stopCapture();
    }
  if (waiting !== wait) return;
  const delay = nextLook(wait.since, wait.looks++, Date.now());
  if (delay == null) {
    stopWaiting();
    await clearResume(record.sessionId);
    await state(RESUME_TEXT.gaveUp(record.lesson || t('this lecture')), true);
    return;
  }
  waitTimer = setTimeout(() => void lookForTab().catch(error => state(error.message, true)), delay);
}

/**
 * Marks the other lectures of a course that still say they are being recorded as left: only one
 * lecture records at a time. One that Lectrail lost track of (the browser closed mid-lecture, say)
 * would otherwise keep its section from going to Gemini Notebook for ever (uploads.js
 * lectureState). Nothing is drafted for them here; Update notes now does that.
 *
 * @param {import('../shared/types.js').Lesson} current The lecture that is starting.
 * @returns {Promise<void>} Resolves once stored.
 */
async function leaveOthers(current) {
  if (!current.platform || !current.courseId || current.platform === 'local') return;
  for (const other of await courseSessions(current, false))
    if (other.id !== current.id && !other.deletedAt && !other.left && recordedLecture(other))
      await withLesson(other.id, async () => {
        const latest = await ownerFor(other.id);
        if (!latest || latest.deletedAt || latest.left) return;
        latest.left = true;
        await saveSession(latest);
      });
}
/**
 * Sets up what records from `stream`: the tab's sound played back, the level the transcription
 * fallback finds pauses in, and the end of the capture.
 *
 * @returns {Promise<void>} Resolves once the audio graph runs.
 */
async function useStream() {
  if (stream.getAudioTracks().length) {
    audioContext = new AudioContext();
    const source = audioContext.createMediaStreamSource(stream);
    // Tab capture silences the tab: its sound is played back so the lecture stays audible.
    if (!localSourceUrl) source.connect(audioContext.destination);
    // The level of the audio, where the fallback finds pauses to cut its segments at.
    analyser = audioContext.createAnalyser();
    analyser.fftSize = 4096;
    source.connect(analyser);
    await audioContext.resume();
  }
  const captured = stream;
  captured.getVideoTracks()[0]?.addEventListener('ended', () => {
    if (!running || stream !== captured) return;
    // The tab closed, or its capture ended: the lecture is left, unless the browser is quitting.
    void leaveSoon().catch(error => state(error.message, true));
  });
}
/**
 * Captures the lesson's tab and starts using it.
 *
 * @param {string} streamId Chrome's tab capture stream id.
 * @param {boolean} keepAudio Capture the tab's sound too, for transcription.
 * @param {() => boolean} [wanted] Whether the capture is still wanted once Chrome has opened it.
 * @returns {Promise<boolean>} True once the picture plays; false when recording stopped meanwhile,
 *   with the capture closed.
 * @throws {Error} When Chrome refuses the capture.
 */
async function openTabCapture(streamId, keepAudio, wanted = () => true) {
  const captured = await navigator.mediaDevices.getUserMedia({
    audio: keepAudio
      ? { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } }
      : false,
    video: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } }
  });
  if (!wanted()) {
    captured.getTracks().forEach(track => track.stop());
    return false;
  }
  video.muted = false;
  video.loop = false;
  stream = captured;
  video.srcObject = captured;
  await video.play().catch(error => {
    // A pause meanwhile closed the capture, which ends this call.
    if (stream === captured) throw error;
  });
  if (stream === captured) await useStream();
  return stream === captured;
}
/**
 * Starts or resumes recording a lecture.
 *
 * @param {object} message `sessionId`, `tabId`, `streamId` and `resume`. With `resume`, this
 *   engine carries on with a recording interrupted with the one before it (lookForTab); without a
 *   stream id it records from captions until Chrome lets it capture the tab again (`attach`).
 * @returns {Promise<void>} Resolves once recording.
 * @throws {Error} With `busy` set when another recording runs or starts, before anything changed.
 */
async function start(message) {
  // Refused before anything changed (`busy`): the recording that runs or starts goes on.
  const refusal = running
    ? t('Pause the existing recording before starting another.')
    : starting && t('A recording is starting. Try again in a moment.');
  if (refusal) throw Object.assign(Error(refusal), { busy: true });
  starting = true;
  try {
    // A pause still saving its lecture ends first: it closes the capture that this start opens.
    await pausing;
    await saveUnsaved();
    await startRecording(message);
  } finally {
    starting = false;
  }
}
/**
 * The work of start: leaves the lecture before, checks the tab shows this one, opens the capture
 * and sets up the recording's state.
 *
 * @param {object} message The `start` message.
 * @returns {Promise<void>} Resolves after the first tick.
 * @throws {Error} When the lesson or its player is missing, or the capture can't be opened.
 */
async function startRecording(message) {
  const resuming = !!message.resume;
  // A recording interrupted by a crash or restart (resume.js): the same lecture carries on with
  // what was kept of it; any other lecture starting leaves it.
  const record = await get(RESUME_KEY),
    plan = resumePlan(record, message.sessionId);
  if (!resuming) stopWaiting();
  // A lesson tab that closed with its window a moment ago: reopened, its lecture carries on.
  const closed = closing;
  if (closed) {
    clearTimeout(closed.timer);
    closing = null;
  }
  // Starting another lecture leaves the paused one for good: its left-out cues get their pass.
  for (const id of new Set([session?.id, plan.leave, closed?.id]))
    if (id && id !== message.sessionId) await leaveLecture(id);
  session = await get('session:' + message.sessionId, false);
  tabId = message.tabId;
  if (!session) throw Error(t('Lesson session not found.'));
  await leaveOthers(session);
  settings = settingsFrom(await get('settings'));
  const sample = await background('SAMPLE', { tabId });
  if (!sample.video || !sameLesson(session, sample))
    throw Error(t('Connect the matching lesson before resuming.'));
  // Another lesson's audio that was never sent is dropped.
  if (transcriber && transcriber.sessionId !== session.id) await transcriber.end();
  // Tab audio is kept only when it could be transcribed: note mode on and an OpenAI key saved.
  await refreshAiStatus(true);
  await settingsHere();
  const keepAudio = notesHere && openaiKey;
  if (session.platform === 'local' && session.resourceKey) {
    const blob = await getAsset(session.resourceKey);
    if (!blob) throw Error(t('The imported video file is missing. Restore its backup first.'));
    localSourceUrl = URL.createObjectURL(blob);
    video.srcObject = null;
    video.src = localSourceUrl;
    video.muted = true;
    video.loop = true;
    await video.play();
    await syncLocalVideo(sample);
    stream = video.captureStream();
    await useStream();
  } else if (message.streamId ? !(await openTabCapture(message.streamId, keepAudio)) : !resuming)
    throw Error(t('Click Lectrail’s toolbar icon on the lesson tab, then start.'));
  // Resumed without a stream id: captions only, until a toolbar click lets Chrome capture the
  // tab again (background.js resumeScreenshots, 'attach').
  // The lesson as it is stored now, taken in its queue: an answer applied while the capture was
  // opening stays, and from here on answers go to this copy (ownerFor).
  // One that could not be saved carries on from the copy that was kept.
  await withLesson(session.id, async () => {
    const current = await ownerFor(session.id);
    if (!current || current.deletedAt) throw Error(t('This lesson is unavailable.'));
    current.generationPaused = false;
    current.left = false;
    session = current;
    running = true;
    unsavedLessons.delete(session.id);
    stoppedBy = '';
  });
  stopWaiting();
  captionsRecording = crypto.randomUUID();
  visuals = new VisualTracker();
  // The same lecture interrupted: its last kept screens, so none is taken twice, and the
  // transcription fallback's stretch without captions.
  if (plan.same) visuals.restore(record.visuals);
  resumeVersion = -1;
  shots = screenWatch(session.screenshotsBlocked);
  transcriberFor(session, plan.same ? { captionAt: resumedCaptionAt(session) } : {});
  lastSample = null;
  lastLayout = '';
  gapFrom = plan.same ? session.lastSeconds : null;
  workerLost = null;
  playerLost = null;
  holdPort();
  await writeResume().catch(error => state(error.message, true));
  await background('RECORDING', {
    running: true,
    lecture: session.lesson,
    screenshots: !needsCapture()
  }).catch(() => {});
  // Opening a lecture in a later section finishes the sections before it (uploads.js).
  checkUploads(session, { started: !resuming });
  await state(
    !resuming
      ? t('Recording lesson evidence. You can close the study window; collection continues.')
      : needsCapture()
        ? RESUME_TEXT.captionsOnly(session.lesson || t('this lecture'))
        : RESUME_TEXT.resumed(session.lesson || t('this lecture'))
  );
  await tick();
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  // From a lesson's tab, only the snip overlay's answer (senders.js).
  if (message?.target !== 'engine' || !trustedSender(sender, message, lectrailSelf(), ['snipped']))
    return;
  (async () => {
    switch (message.type) {
      case 'start':
        try {
          await start(message);
        } catch (error) {
          if (!error.busy) await stopRecording(error);
          throw error;
        }
        break;
      // Chrome lets Lectrail capture the lesson tab again (a click on its toolbar icon on that
      // tab, background.js resumeScreenshots): a recording resumed from captions alone gets its
      // screenshots and sound back.
      case 'attach': {
        if (!needsCapture() || message.tabId !== tabId) return { ok: true, attached: false };
        const attached = await openTabCapture(
          message.streamId,
          notesHere && openaiKey,
          () => needsCapture() && message.tabId === tabId
        );
        if (!attached) return { ok: true, attached };
        await background('RECORDING', {
          running: true,
          lecture: session.lesson,
          screenshots: true
        }).catch(() => {});
        await state(RESUME_TEXT.screenshots);
        return { ok: true, attached };
      }
      case 'pause':
        await pause();
        break;
      case 'save-held':
        await saveHeld(message.sessionId);
        break;
      case 'capture': {
        if (!running) throw Error(t('Resume the lesson to capture a screenshot.'));
        if (needsCapture()) throw Error(RESUME_TEXT.needsClick);
        const sample = await background('SAMPLE', { tabId, captions: captionsRequest() });
        if (sample.ad) throw Error(t('Screenshot skipped: an ad is playing.'));
        if (!sample.video) throw Error(t('No accessible video player.'));
        if (movedOn(sample)) {
          // The captions this sample took are the next lecture's: the page hands them over again.
          captionsRecording = crypto.randomUUID();
          throw Error(t('A recording is starting. Try again in a moment.'));
        }
        if ((sample.cues || []).map(cue => addCue(session.cues, cue)).some(Boolean))
          session.lastCueAt = session.playClock || 0;
        const lessonId = session.id;
        if (!(await captureFrame(true, sample)))
          throw Error(
            settings.screenshots === 'off'
              ? t('Screenshot skipped: screenshots are Off in Preferences.')
              : t('Screenshot skipped: this lesson has reached its image storage limit.')
          );
        await ownFrameTaken(lessonId);
        break;
      }
      case 'snip':
        return await startSnip();
      case 'snipped':
        await finishSnip(message, sender);
        break;
      case 'generate': {
        const owner = await ownerFor(message.sessionId);
        await queueGeneration(owner, true);
        break;
      }
      case 'drafts': {
        // A note chunk failed on its own (ai-runner.js failChunk): later evidence, and any
        // remembered end-of-lesson flush, no longer wait for it.
        const owner = await ownerFor(message.sessionId);
        if (owner && !owner.deletedAt) await queueGeneration(owner);
        break;
      }
      case 'changed': {
        // In the lesson's queue: an answer being applied has its notes on the live copy before they
        // are stored, and this would put the older ones back.
        const owner = await withLesson(message.sessionId, async () => {
          const live = await ownerFor(message.sessionId),
            saved = await get('session:' + message.sessionId, false);
          if (!live || !saved) return null;
          for (const k of [
            'personalNotes',
            'subject',
            'learningPath',
            'tags',
            'concepts',
            'watched',
            'reviewed',
            'deletedAt',
            'noteRevision',
            'result',
            'resultRevision',
            'userEditedSectionIds',
            'userEditedSummary'
          ])
            live[k] = saved[k];
          return live;
        });
        if (
          owner &&
          settingsFrom(await get('settings')).autoSave &&
          (owner.result || owner.personalNotes?.trim())
        )
          await schedule('save', owner, {}, 'save:' + owner.id);
        break;
      }
      case 'cancel': {
        const job = (await jobs()).find(j => j.id === message.jobId);
        if (job?.payload?.redraft) {
          // A Redraft stops; the lecture's notes were never touched, and live notes carry on.
          await cancelRedraft(job.sessionId);
        } else if (job) {
          if (job.kind === 'generate') {
            // Canceling stops automatic notes for the lesson, including a remembered flush.
            await withLesson(job.sessionId, async () => {
              const owner = await ownerFor(job.sessionId);
              if (!owner) return;
              owner.generationPaused = true;
              await saveSession(owner);
              await put(flushKey(owner.id), false);
            });
          }
          // A running AI job is aborted by the service worker's runner (background.js), which
          // then tells this engine (the 'drafts' command).
          const removed = await updateJob(job.id, current =>
            current && current.state !== 'running' ? null : undefined
          );
          // A rewrite, cleanup or transcription that will never come: a lecture that was left
          // closes its Hybrid stretch and drafts what it still holds (draftLesson).
          if (
            removed === null &&
            job.sessionId &&
            ['rewrite', 'cleanup', 'transcribe'].includes(job.kind)
          )
            void followUp(async () => {
              const owner = await ownerFor(job.sessionId);
              if (owner && !owner.deletedAt) await queueGeneration(owner);
            });
        }
        break;
      }
      case 'retry':
        // `lectureId`: only that lecture's tasks (Course & export's Retry beside a lecture);
        // Activity's Retry retries every task that needs attention.
        for (const job of await jobs())
          if (message.lectureId && job.sessionId !== message.lectureId) continue;
          else if (job.state === 'blocked' && job.kind === UPLOAD_KIND) await retryUpload(job);
          else if (job.state === 'blocked') {
            // A failed chunk runs again from its saved evidence, against the notes as they are
            // now (later chunks may have been written), with a fresh single corrective retry.
            // A rewrite runs again as it was asked: it is dropped if its sections changed since.
            // A cleanup runs again on the notes as they are now, and covers their evidence.
            // A Redraft's chunk runs again as it was asked, against its own shadow.
            const redraft = !!job.payload?.redraft;
            if (job.kind === 'cleanup' && !redraft) {
              await retryCleanup(job);
              continue;
            }
            const owner =
              !redraft && job.chunkFailed && job.kind === 'generate'
                ? await withLesson(job.sessionId, async () => {
                    const lesson = await ownerFor(job.sessionId);
                    if (lesson && assignHandles(lesson))
                      await saveSession(lesson, { reason: 'generated' });
                    return lesson;
                  })
                : null;
            await updateJob(job.id, current =>
              current?.state === 'blocked'
                ? retriedJob(
                    current,
                    owner && {
                      priorResult: JSON.stringify(owner.result),
                      previous: previousNotes(aiView(owner), current.payload?.input),
                      sectionRefs: sectionRefs(owner)
                    }
                  )
                : undefined
            );
          }
        kickRunner();
        break;
      case 'apply':
        await applyJob(message);
        break;
      case 'merge-review':
        await mergeReview(message.jobId);
        break;
      case 'redraft':
        await startRedraft(message.sessionId, message.redraft);
        break;
      case 'redraft-cancel':
        await cancelRedraft(message.sessionId);
        break;
      case 'edit-section':
        return await editLesson(message.sessionId, message.edit);
      // The service worker's upload runner changed a course's upload states.
      case 'course-index':
        await rewriteCourseIndex(message);
        // Notes saved while a section went up were not looked at then (uploads.js checkCourse).
        if (message.ended !== undefined) checkUploads(message, { section: message.ended });
        break;
      // Check a course's sections for upload now, as starting one of its lectures does.
      case 'upload-check': {
        const lecture = await get('session:' + message.sessionId, false);
        if (lecture && !lecture.deletedAt) await runUploadCheck(lecture);
        break;
      }
      case 'ai-status':
        // Status lines from the service worker's AI runner, written with this engine's state.
        await state(String(message.text || ''), !!message.error);
        break;
      case 'tab-closed':
        if (message.tabId !== tabId) break;
        // With its window, which is also how a browser quits: left a moment later, unless the
        // browser quit meanwhile (leaveSoon). On its own: left now, as its capture's end may
        // already have stopped recording.
        if (running && message.windowClosing) await leaveSoon();
        else if (running) {
          session.left = true;
          await pause();
        } else if (closing?.tabId === message.tabId && !message.windowClosing) await leaveClosed();
        break;
      case 'recover':
        await recoverLocalJobs();
        kickRunner();
        break;
      case 'transcribe':
        return await transcribeLecture(message.sessionId);
      case 'status':
        return await get('engine-state');
      default:
        throw Error(t('Unknown engine command.'));
    }
    return { ok: true };
  })().then(reply, error =>
    // `retryable: false` marks a failure that a retry cannot fix (background.js applyReply).
    reply({ error: error.message, code: error.code, retryable: error.retryable })
  );
  return true;
});
/**
 * Retry for a cleanup waiting in Activity: its request is built again from the lesson's notes as
 * they are now (an edit may have made it stale), in the lesson's queue.
 *
 * @param {import('../shared/types.js').Job} job The blocked cleanup job.
 * @returns {Promise<void>} Resolves once queued again.
 */
async function retryCleanup(job) {
  await withLesson(job.sessionId, async () => {
    const owner = await ownerFor(job.sessionId);
    if (!owner || owner.deletedAt) return;
    if (assignHandles(owner)) await saveSession(owner, { reason: 'generated' });
    const input = cleanupInput(
      aiView(owner),
      effectiveSettings(settingsFrom(await get('settings')), owner, (await get('profiles')) || {})
    );
    owner.cleanupFor = evidenceMark(owner);
    await saveSession(owner);
    await updateJob(job.id, current =>
      current?.state === 'blocked'
        ? { ...retriedJob(current), payload: { ...current.payload, input } }
        : undefined
    );
  });
}
/**
 * Requeues vault saves left running by an earlier offscreen document. AI jobs are left to the
 * service worker, which resumes them under its own lease rules.
 *
 * @returns {Promise<void>} Resolves once requeued.
 */
async function recoverLocalJobs() {
  for (const job of await jobs())
    if (LOCAL_KINDS.includes(job.kind) && job.state === 'running')
      await updateJob(job.id, current =>
        current?.state === 'running' && leaseDead(current.lease, OWNER, Date.now())
          ? requeuedJob(current)
          : undefined
      );
}
setInterval(() => void tick(), 1000);
// The tab audio's level for the fallback's pauses, about ten times a second while recording.
setInterval(() => {
  if (running && transcriber) void transcriber.level(audioLevel(), Date.now()).catch(() => {});
}, 100);
setInterval(() => {
  void processJobs().catch(error => state(error.message, true));
}, 500);
setInterval(() => void storeState().catch(() => {}), 5000);
// A new engine records nothing yet. A recording interrupted with the previous one resumes
// below (resumeAtLoad); Chrome may need a toolbar click before it captures the tab again.
await put('engine-state', {
  running: false,
  message: t('Ready. Resume a lesson to start tab capture.'),
  updated: Date.now()
});
await recoverLocalJobs();
// A Redraft lives in this document's memory, so one that was running when it stopped cannot go
// on: its waiting calls are dropped (a call already running is dropped when its answer arrives).
await dropRedraftJobs();
// Nothing records in a new engine until a recording resumes: the toolbar badge stops saying REC
// for one that stopped with the previous engine. Then that recording carries on (resume.js),
// unless a recording was started meanwhile.
if (!running && !starting) {
  await background('RECORDING', { running: false }).catch(() => {});
  await resumeAtLoad().catch(error => state(error.message, true));
}

/**
 * @file Resume after a crash or restart. A recording interrupted by Lectrail itself (its engine's
 * document closed or crashed, the browser quit or restarted, the extension reloaded) carries on
 * with the same note when the engine comes back, instead of waiting for the learner to notice and
 * start it again. These are the pure rules, shared with the tests; the engine (engine.js, in the
 * offscreen document) and the service worker (background.js) do the rest.
 *
 * What survives by itself: the lesson record (`session:<id>`), saved every tick by the engine
 * (cues, screenshots, the play clock, what is drafted, the Interval and Hybrid windows), a flush
 * it still owes (`flush-pending:<id>`), and every AI job and upload (jobs.js, the runners'
 * alarms).
 *
 * What lived only in the engine's memory is what this module keeps: which lecture was recording in
 * which tab (RESUME_KEY), and the screenshot tracker's last kept screens, so the resumed recording
 * doesn't take the same screen again. That record is written when recording starts or moves to the
 * next lecture and when the tracker keeps a screen, never once a second, and removed when the
 * learner pauses or leaves the lecture. It isn't part of a backup (backup.js keeps lesson records
 * only).
 *
 * Not kept: audio recorded for the transcription fallback and not yet sent (a recorder can't be
 * saved half-way), a snip being drawn, and a Redraft (it is dropped at a restart). A screenshot
 * taken in the last second before a crash may be lost, never kept twice.
 */
import { sameLesson } from '../notes/note-links.js';
import { TRANSCRIBE_RULES } from './transcription.js';
import { t } from '../shared/i18n.js';

/** The key, in the `records` store (db.js), of the record of the lecture being recorded. */
export const RESUME_KEY = 'recording';
/**
 * The name of the port a recording engine holds to the service worker (background.js): when the
 * engine's document closes or crashes, the port drops and the worker opens a new engine at once.
 */
export const ENGINE_PORT = 'lectrail-engine';
/** The shape version of the resume record, for a later migration. */
export const RESUME_VERSION = 1;
/** The timings and limits of resuming a recording. */
export const RESUME_RULES = Object.freeze({
  // After the engine comes back, how long it looks for the lesson's tab (a browser restart
  // reopens it as the tabs are restored). Then it stops waiting and says so.
  waitMs: 10 * 60000,
  // Between looks for the tab: quick at first, then every 15 s.
  looksMs: [1000, 2000, 3000, 5000, 10000, 15000],
  // The lesson's tab closed with its window, which is also how a browser quits: recording stops
  // at once, but the lecture is left (and the record removed) only if Lectrail is still running
  // this long after. A quit ends Lectrail before then, so the next start resumes the lecture.
  closeGraceMs: 10000,
  // The service worker stopped while it answered a tick (Chrome stops it at will; the next
  // request starts a new one): ticks are skipped this long before recording pauses.
  workerWaitMs: 15000,
  // The page shows no player (another part of the course is loading, or a reading stands between
  // two lectures): a moment without one is nothing, then the status line says that recording waits,
  // and after a minute without a video it pauses.
  playerQuietMs: 3000,
  playerWaitMs: 60000,
  // The page has gone to another address and still plays the lecture's video: a course player swaps
  // it a moment later. A site that goes on playing it for longer than this has a new lesson.
  oldVideoMs: 10000,
  // A resumed video found more than this many seconds past where recording stopped: what played
  // in between was not watched, so the gap is marked like a seek.
  gapSeconds: 2
});

/**
 * The status lines about resuming (engine.js writes them; the panel and the badge show them). The
 * voice is that of docs/BRAND.md: state, then the next action.
 */
export const RESUME_TEXT = Object.freeze({
  noPlayer: t(
    'This page has no video right now. Recording waits up to a minute for the next one, then it pauses.'
  ),
  playerBack: t('Recording lesson evidence. The video is back.'),
  waiting: lesson =>
    t(
      'Lectrail stopped while recording “{lesson}”. It carries on with the same note when the lesson tab is open again.',
      { lesson }
    ),
  resumed: lesson =>
    t('Resumed “{lesson}” after an interruption. Recording continues in the same note.', {
      lesson
    }),
  captionsOnly: lesson =>
    t(
      'Resumed “{lesson}” after a restart, in the same note. Captions continue. To resume screenshots, click Lectrail’s toolbar icon on the lesson tab.',
      { lesson }
    ),
  screenshots: t('Screenshots resumed.'),
  needsClick: t(
    'Screenshots are paused after a restart. Click Lectrail’s toolbar icon on the lesson tab to resume them.'
  ),
  gaveUp: lesson =>
    t(
      '“{lesson}” did not open again, so Lectrail stopped waiting for it. Open the lesson and choose Resume recording to carry on with its note.',
      { lesson }
    ),
  bannerTitle: t('Screenshots paused.'),
  banner: t(
    'Recording resumed after a restart. Captions and notes continue. To resume screenshots, click Lectrail’s toolbar icon on the lesson tab.'
  ),
  connection: t('Recording captions'),
  badge: lecture =>
    lecture
      ? t('Lectrail: recording {lecture} from captions. Click to resume screenshots.', { lecture })
      : t('Lectrail: recording from captions. Click to resume screenshots.')
});

/**
 * Builds the record of the lecture being recorded: which it is, where it plays and the screenshot
 * tracker's snapshot. It holds no captions, notes or keys.
 *
 * @param {import('../shared/types.js').Lesson} session The lecture being recorded.
 * @param {object} options Where it records.
 * @param {number} options.tabId The lesson's tab; anything but an integer is stored as null.
 * @param {boolean} [options.local=false] True for an imported video that plays in the engine.
 * @param {object|null} [options.visuals=null] `VisualTracker.snapshot()` (live.js).
 * @param {number} [options.at] Epoch milliseconds.
 * @returns {object} The record to store under RESUME_KEY.
 */
export function resumeRecord(session, { tabId, local = false, visuals = null, at = Date.now() }) {
  return {
    version: RESUME_VERSION,
    sessionId: session.id,
    lesson: session.lesson || '',
    identity: session.identity,
    url: session.url,
    platform: session.platform,
    courseId: session.courseId,
    tabId: Number.isInteger(tabId) ? tabId : null,
    local: !!local,
    at,
    visuals
  };
}

/**
 * What starting a lecture makes of a stored record. The same lecture carries on (`same`): its
 * tracker, its transcription stretch and the gap check come back. An interrupted lecture that is
 * not the one starting is left (`leave`), as starting any other lecture leaves the one before it.
 *
 * @param {object|undefined} record The stored resume record.
 * @param {string} sessionId The id of the lesson that is starting.
 * @returns {{ same: boolean, leave: string|null }} `leave` is the id of the lesson to leave.
 */
export function resumePlan(record, sessionId) {
  if (!record?.sessionId) return { same: false, leave: null };
  return record.sessionId === sessionId
    ? { same: true, leave: null }
    : { same: false, leave: record.sessionId };
}

/**
 * Whether a stored record can still be resumed: the lesson exists, isn't in Trash and is the same
 * lecture.
 *
 * @param {object|undefined} record The stored resume record.
 * @param {import('../shared/types.js').Lesson|undefined} lesson The lesson the record names, as
 *   stored.
 * @returns {'none'|'gone'|'moved'|null} Why it can't be resumed (no record, lesson gone or trashed,
 *   lesson now a different lecture), or null when it can.
 */
export function resumeBlock(record, lesson) {
  if (!record?.sessionId) return 'none';
  if (!lesson || lesson.deletedAt) return 'gone';
  if (record.identity && lesson.identity !== record.identity) return 'moved';
  return null;
}

/**
 * The wait before the next look for the lesson's tab.
 *
 * @param {number} since When the engine came back, in epoch milliseconds.
 * @param {number} look How many waits came before this one; 0 for the first.
 * @param {number} now Epoch milliseconds.
 * @param {typeof RESUME_RULES} [rules] The timings, replaceable in tests.
 * @returns {number|null} Milliseconds to wait, or null once `rules.waitMs` has passed.
 */
export function nextLook(since, look, now, rules = RESUME_RULES) {
  if (now - since >= rules.waitMs) return null;
  const steps = rules.looksMs;
  return Math.min(steps[Math.min(look, steps.length - 1)], since + rules.waitMs - now);
}

/**
 * The tab to resume on: the recorded tab while it still shows the lecture, else a tab showing it
 * (the one in front first, since a restart gives restored tabs new ids). A tab whose address
 * Lectrail can't read counts only as the recorded tab itself, and only when no readable tab shows
 * the lecture, since a restart may give its id to another tab. A tab Chrome hasn't loaded
 * (discarded, or restored but not opened yet) can't be read, so it waits.
 *
 * @param {chrome.tabs.Tab[]} tabs The open tabs.
 * @param {object|undefined} record The stored resume record.
 * @returns {chrome.tabs.Tab|null} The tab, or null while none will do.
 */
export function resumeTab(tabs, record) {
  if (!record?.url) return null;
  const ready = (tabs || []).filter(t => !t.discarded && t.status !== 'unloaded'),
    showing = ready.filter(t => t.url && sameLesson(t.url, record.url));
  return (
    showing.find(t => t.id === record.tabId) ||
    showing.find(t => t.active) ||
    showing[0] ||
    ready.find(t => t.id === record.tabId && t.url == null) ||
    null
  );
}

/**
 * The gap event a resumed recording writes when the video is further on than where recording
 * stopped. Only a forward jump counts: a video back where it was, or earlier, misses nothing. The
 * words are those of a seek (engine.js), which the note request reads as a boundary.
 *
 * @param {number} from Where recording stopped (the lesson's `lastSeconds`), in video seconds.
 * @param {number} seconds Where the video is now, in video seconds.
 * @param {typeof RESUME_RULES} [rules] The limits, replaceable in tests.
 * @returns {string|null} The event line, or null when nothing was missed.
 */
export function resumeGap(from, seconds, rules = RESUME_RULES) {
  if (!Number.isFinite(from) || !Number.isFinite(seconds) || seconds - from <= rules.gapSeconds)
    return null;
  // English only: a gap event, written into the saved note
  return `Seek near ${seconds.toFixed(1)} seconds: intervening content may be missing.`;
}

/**
 * Where the resumed transcription fallback's stretch without captions starts (the `captionAt` of
 * transcription.js `Transcriber`, on the play clock). The lesson records when the fallback started
 * and when captions stopped it. A fallback that ran and wasn't stopped was transcribing when the
 * recording was interrupted, so it is due again at once instead of after another 30 s of video.
 *
 * @param {import('../shared/types.js').Lesson|undefined} lesson The lecture being resumed.
 * @param {typeof TRANSCRIBE_RULES} [rules] The fallback's timings, replaceable in tests.
 * @returns {number} Play-clock milliseconds; may be negative.
 */
export function resumedCaptionAt(lesson, rules = TRANSCRIBE_RULES) {
  const clock = Number(lesson?.playClock) || 0,
    running = lesson?.transcription && lesson.transcription.stoppedAt == null;
  return running ? clock - rules.fallbackMs : clock;
}

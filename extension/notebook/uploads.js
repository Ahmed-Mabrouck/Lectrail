/**
 * @file Gemini Notebook upload: when a course section is finished, what its upload ledger says, and
 * what to queue. The service worker's runner (upload-runner.js) makes the calls; the capture engine
 * (engine.js) and Course & export (notebook-panel.js) decide what goes up, through `checkCourse`
 * and `uploadSection` here.
 *
 * The ledger is the IndexedDB store `uploads` (db.js), one record per course, keyed
 * `platform:courseId`:
 *
 *   { id, platform, courseId, course,
 *     notebook: { name, displayName, createdAt, url } | null,
 *     notebookPending: { displayName, startedAt } | null,   while the notebook is being made
 *     sections: { '04': { number, title, state, error, queuedAt, startedAt, uploadedAt,
 *                         changedAt, updatedAt,
 *                         sources: [{ part, fileName, hash, displayName, name, state, bytes,
 *                                     words, startedAt, createdAt, settledAt, error,
 *                                     replaces, file, count }],
 *                         old: [{ name, displayName, hash, uploadedAt, reason, at }] } },
 *     log: [{ at, section, part, action, displayName, name, bytes, words, hash, result }],
 *     updated }
 *
 * A section's state is queued, uploading, processing, active, failed or changed (changed since its
 * upload). A source's is uploading (asked for, its name not known yet), processing, active or
 * failed. `replaces` is the source a new version takes over from: it moves to `old`, the list of
 * sources to delete by hand in Gemini Notebook, once the new one is active, since the API can't
 * delete or replace a source. The log keeps what was sent, when, and its result.
 *
 * With the setting `notebookPictures` on, a section whose notes show screenshots goes up as a PDF of
 * the same text with the screenshots in it (section-pdf.js): its source has `file: 'pdf'` and
 * `count`, how many it holds. Whether a section changed is always decided by its text, so turning
 * the setting on or off never sends a section again. One that is there as text offers Upload
 * with screenshots, and the text it replaces goes to `old`. A record can also list pictures that went up
 * as a file of their own (`pictures`, as `sources`); the first PDF of the section replaces them.
 * Nothing sends the same notes twice but Upload again, which only the learner can choose: every part
 * goes up once as a new source, and the ones they replace go to `old`.
 *
 * A section with more than 500 screenshots goes up in parts, split between lectures, so its PDFs stay
 * under the 200 MB Google takes per file. They are counted with the setting off too, so the setting
 * alone never changes the parts. One that is there whole stays whole until its notes change.
 *
 * Everything here is pure, or reads and writes through a `db` argument (db.js's functions), so Node
 * tests drive it with an in-memory store. No AI call, no AI budget.
 */

import { lecturePlace, noteStatus } from '../notes/core.js';
import { courseKey, effectiveSettings } from '../library/knowledge.js';
import { courseSections } from '../library/course-index.js';
import { cleanSections } from '../library/structure.js';
import { SOURCE_LIMITS, sectionSources } from './notebook-source.js';
import { sectionPictures } from './pictures.js';
import { NOTE_KINDS } from '../shared/jobs.js';
import { pendingCues, recordedLecture, strandedFrames } from '../capture/live.js';
import { rewriteEnded } from '../ai/hybrid.js';
import { aiNotesOn } from '../shared/settings.js';
import { locale, t, tn, uiLanguage } from '../shared/i18n.js';

/** The `kind` of an upload job. */
export const UPLOAD_KIND = 'upload';

/**
 * How many sources a notebook holds on each Google plan: free, Plus, Pro and the two Ultra plans.
 * Google doesn't say which plan an account has, so Lectrail asks for one source more and takes a
 * refusal at one of these counts as a full notebook (upload-runner.js).
 */
export const PLAN_SOURCES = Object.freeze([50, 100, 300, 500, 600]);
/** The most sources any plan allows: past it nothing is asked. */
export const SOURCE_LIMIT = PLAN_SOURCES.at(-1);

/** A source's display name: at most 500 characters. */
export const NAME_MAX = 500;

/** Lines kept in a record's upload log. */
const LOG_MAX = 200;

/** The record (in `records`) that holds the runner's pause: a sign-in that could not be renewed. */
export const UPLOAD_PAUSE = 'upload-pause';

/** Gemini Notebook's home page. */
export const NOTEBOOK_HOME = 'https://notebook.google.com';

/** A notebook's own address, when Google's answer carries one. */
const NOTEBOOK_URL = /^https:\/\/notebook\.google\.com\/[^\s"'<>]*$/;

/**
 * How long a source may take to process, in milliseconds, before the job waits for the alarm
 * (notebook-api.js `waitForSource` polls for 2 minutes), and how long it waits then.
 */
export const PROCESSING_WAIT_MS = 30_000;

/**
 * Updates are batched per section: Gemini Notebook can't replace or delete a source, so every
 * update is one more source in the notebook (at most its plan's `PLAN_SOURCES`) to clean up.
 * With Updates after upload set to Upload automatically, a change to an uploaded section waits as
 * one update. It goes up once none of the section's lectures has changed for this many
 * milliseconds, or when the learner starts a lecture in another section (they moved on again), with
 * every change made by then. Each new change starts the quiet time again. Upload update sends it at
 * once; Ask first is unchanged. The wait is the upload job's own `nextAt`, so it survives a restart
 * and the upload runner's alarm sends it on time.
 */
export const UPDATE_QUIET_MS = 30 * 60_000;

/**
 * The id of a section's upload job: one per section.
 *
 * @param {string} key The course's key.
 * @param {string} number The section's two-digit number.
 * @returns {string} The id.
 */
export const uploadJobId = (key, number) => `upload:${key}:${number}`;

/** What the learner reads about uploads: why nothing is sent, what failed and what is queued. */
export const UPLOAD_TEXT = Object.freeze({
  off: t(
    'Upload to Gemini Notebook is off, so finished sections stay in your vault’s _notebook folder only. Turn it on under Preferences → Gemini Notebook.'
  ),
  notConnected: t(
    'Lectrail is not connected to Google, so finished sections are not uploaded. Choose Connect Google account under Preferences → Gemini Notebook.'
  ),
  paused: t(
    'Uploads to Gemini Notebook are paused: your Google sign-in has ended. Choose Connect Google account under Preferences → Gemini Notebook, and uploads resume.'
  ),
  pausedSignedOut: t(
    'Uploads to Gemini Notebook are paused: Lectrail is not connected to Google. Choose Connect Google account under Preferences → Gemini Notebook, and uploads resume.'
  ),
  held: t(
    'Waiting: upload to Gemini Notebook is off. Turn it on under Preferences → Gemini Notebook, or cancel this task.'
  ),
  limit: t(
    'The course’s notebook is full: your Google plan allows no more sources in it. Delete old sources there, then choose Retry.'
  ),
  picturesInVault: t(
    'Some of this section’s screenshots are only in your vault, which Lectrail can’t read now. Choose Reconnect vault, then Retry.'
  ),
  pdfFailed: t(
    'Lectrail could not make this section’s PDF. Choose Retry to try again, or first turn off Upload the notes’ screenshots too under Preferences → Gemini Notebook to send its notes alone.'
  ),
  notebookGone: t(
    'Gemini Notebook could not find this course’s notebook; it may have been deleted there. Choose Retry to make a new notebook and upload the section to it.'
  ),
  sourceGone: t(
    'Gemini Notebook could not find the source Lectrail added; it may have been deleted there. Choose Retry to send the section again.'
  ),
  sourceFailed: reason =>
    reason
      ? t(
          'Gemini Notebook could not process this section’s source: {reason}. Choose Retry to send it again.',
          { reason }
        )
      : t(
          'Gemini Notebook could not process this section’s source. Choose Retry to send it again.'
        ),
  stopped: t('The upload stopped before it finished. Choose Retry to upload this section.'),
  interrupted: count =>
    t('Stopped: the upload was interrupted {count} times. Choose Retry to try again.', { count }),
  nothingNew: t(
    'This section is already in Gemini Notebook with the same notes, so nothing was uploaded.'
  ),
  noNotes: t('This section has no notes to upload yet.'),
  queued: titles =>
    tn(
      titles.length,
      {
        one: '{titles} is queued for Gemini Notebook.',
        other: '{titles} are queued for Gemini Notebook.'
      },
      { titles: titles.join(', ') }
    ),
  batched: titles =>
    tn(
      titles.length,
      {
        one: '{titles} changed after its upload. Lectrail sends one update with every change once its lectures have had no changes for 30 minutes, or when you start a lecture in another section.',
        other:
          '{titles} changed after their upload. Lectrail sends one update with every change once their lectures have had no changes for 30 minutes, or when you start a lecture in another section.'
      },
      { titles: titles.join(', ') }
    )
});

/**
 * Puts text on one line.
 *
 * @param {*} value Any value; nothing becomes an empty string.
 * @returns {string} The text.
 */
const oneLine = value =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * A text's characters, so that cutting never splits one.
 *
 * @param {*} value Any value.
 * @returns {string[]} The characters.
 */
const chars = value => Array.from(String(value));

/**
 * Cuts a text to a number of characters, ending in an ellipsis.
 *
 * @param {*} value Any value.
 * @param {number} max The most characters.
 * @returns {string} The text.
 */
const clip = (value, max) => {
  const all = chars(value);
  return all.length > max ? all.slice(0, Math.max(0, max - 1)).join('') + '…' : all.join('');
};

/** Month names for dates written in English. */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * A date in English, such as `12 Dec 2026`. It goes into a source's name, which Gemini Notebook
 * keeps.
 *
 * @param {number} at Epoch milliseconds.
 * @returns {string} The date.
 */
const englishDate = at => {
  const d = new Date(at);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
};

/**
 * The same date as the interface shows it.
 *
 * @param {number} at Epoch milliseconds.
 * @returns {string} The date.
 */
export const dateLabel = at =>
  uiLanguage() === 'en'
    ? englishDate(at)
    : new Intl.DateTimeFormat(locale(), { dateStyle: 'medium' }).format(new Date(at));

/**
 * The local time as `HH:MM`.
 *
 * @param {number} at Epoch milliseconds.
 * @returns {string} The time.
 */
const timeLabel = at => {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/**
 * Whether Lectrail can upload with the service worker's Google status (google-auth.js `status`): a
 * usable sign-in now, or one it can renew without asking.
 *
 * @param {object|null} [status] The status.
 * @returns {boolean} True when it can.
 */
export const googleReady = status =>
  !!status &&
  typeof status === 'object' &&
  (status.connected === true || (status.renewable === true && status.ended !== true));

/**
 * The notebook's name: the course title, on one line.
 *
 * @param {string} course The course's title.
 * @returns {string} The name.
 */
// English only: the name of a Gemini Notebook notebook
export const notebookName = course => clip(oneLine(course) || 'Lectrail course', NAME_MAX);

/**
 * A notebook's own address from Google's answer.
 *
 * @param {object} [notebook] Google's notebook, or a stored one.
 * @returns {string} The address, or empty when it carries none of Gemini Notebook's.
 */
export function notebookUrl(notebook) {
  for (const key of ['url', 'uri', 'notebookUrl', 'notebookUri', 'webUri', 'webUrl'])
    if (typeof notebook?.[key] === 'string' && NOTEBOOK_URL.test(notebook[key]))
      return notebook[key];
  return '';
}

/**
 * A source's display name: "04 Middleware · Node.js: The Complete Guide", with " (part 2)" after
 * the section for a section in parts and " (updated 12 Dec 2026)" for a new version of an uploaded
 * section (with the time too when that name is already in `taken`). At most `NAME_MAX` characters:
 * the course title is shortened, never the section or the date.
 *
 * @param {object} options What the name is made of.
 * @param {string} options.section The section's title, such as `04 Middleware`.
 * @param {string} options.course The course's title.
 * @param {number} [options.part] The part, from 1.
 * @param {number} [options.parts] How many parts.
 * @param {number|null} [options.updated] Epoch milliseconds of a new version, or null.
 * @param {string[]} [options.taken] Names already used.
 * @returns {string} The name.
 */
export function sourceName({ section, course, part = 1, parts = 1, updated = null, taken = [] }) {
  const head = `${oneLine(section)}${parts > 1 ? ` (part ${part})` : ''} · `;
  let tail = '';
  if (updated !== null && updated !== undefined) {
    tail = ` (updated ${englishDate(updated)})`;
    const room = NAME_MAX - chars(head).length - chars(tail).length;
    const plain = head + clip(oneLine(course), room) + tail;
    if (taken.includes(plain)) tail = ` (updated ${englishDate(updated)}, ${timeLabel(updated)})`;
  }
  const room = NAME_MAX - chars(head).length - chars(tail).length;
  return clip(head + clip(oneLine(course) || 'Course', Math.max(1, room)) + tail, NAME_MAX);
}

/* ------------------------------ Section finished ------------------------------ */

/**
 * A lecture's section number, as its folder in the vault has it.
 *
 * @param {import('../shared/types.js').Lesson} s The lecture.
 * @returns {number} The number.
 */
export const sectionOf = s => Number(lecturePlace(s).sectionNumber);

/**
 * Whether the course's outline lists its lectures: sections detected with their lectures, or an
 * outline the learner imported. Only then is "the course's last lecture" known.
 *
 * @param {{ structure?: object, outline?: object }} [known] As db.js `courseOutline` returns them.
 * @returns {boolean} True when it does.
 */
export function courseListed({ structure, outline } = {}) {
  return (
    cleanSections(structure?.sections).some(d => d.lectures.length > 0) ||
    (outline?.source === 'imported' &&
      Array.isArray(outline.items) &&
      outline.items.some(x => x && (x.title || x.url)))
  );
}

/** The kinds of task that will give a lecture more notes. */
const NOTE_JOB_KINDS = [...NOTE_KINDS, 'transcribe'];

/**
 * A lecture's note tasks and transcriptions, a Redraft's left out.
 *
 * @param {import('../shared/types.js').Job[]} [jobs] Any tasks.
 * @param {string} id The lesson's id.
 * @returns {import('../shared/types.js').Job[]} The lecture's.
 */
const lectureJobs = (jobs, id) =>
  (jobs || []).filter(
    j => j.sessionId === id && !j.payload?.redraft && NOTE_JOB_KINDS.includes(j.kind)
  );

/**
 * Whether a task is waiting or running.
 *
 * @param {import('../shared/types.js').Job} j The task.
 * @returns {boolean} True when it is.
 */
const inFlight = j => j.state === 'queued' || j.state === 'running';

/**
 * Where a lecture's notes stand for its section's upload (the section-finished rule). `hold`: it
 * keeps a section the learner moved past waiting. `reason` says why its notes are what they are:
 *
 *   final      nothing more will be added
 *   recording  it is being recorded, or paused in Lectrail and not left yet (holds)
 *   writing    a draft, rewrite, cleanup or transcription of it is waiting or running (holds)
 *   attention  a note task of it failed and waits for Retry in Activity
 *   review     a note update of it waits for review in Activity
 *   undrafted  captions or screenshots of it are not drafted yet (Update notes now drafts them)
 *   draft      a draft for another reason, for example a cleanup that never ran
 *
 * A lecture that was left with no note task waiting or running is settled: its section goes up with
 * its notes as they are (the source marks a draft lecture), and a later change to them follows
 * Updates after upload.
 *
 * @param {import('../shared/types.js').Lesson} lecture The lecture.
 * @param {object} [facts] What is known of it.
 * @param {string} [facts.status] Its note status (core.js `noteStatus` with its own settings).
 * @param {import('../shared/types.js').Job[]} [facts.jobs] The store's tasks; its own are picked
 *   out.
 * @param {boolean} [facts.busy] The capture engine is applying an answer of it or deciding its next
 *   pass, between one task and the next.
 * @returns {{ hold: boolean, reason: string }} The state.
 */
export function lectureState(
  lecture,
  { status = noteStatus(lecture), jobs = [], busy = false } = {}
) {
  const own = lectureJobs(jobs, lecture.id);
  if (recordedLecture(lecture) && !lecture.left) return { hold: true, reason: 'recording' };
  // Its evidence may count as drafted while a call runs, so its notes alone could look final.
  if (busy || own.some(inFlight)) return { hold: true, reason: 'writing' };
  if (status === 'final') return { hold: false, reason: 'final' };
  if (own.some(j => j.state === 'blocked')) return { hold: false, reason: 'attention' };
  if (own.some(j => j.state === 'review')) return { hold: false, reason: 'review' };
  const used = new Set(lecture.processedFrameIds || []);
  if (
    pendingCues({ ...lecture, cues: lecture.cues || [] }).length ||
    (lecture.frames || []).some(f => !f.excluded && !used.has(f.id))
  )
    return { hold: false, reason: 'undrafted' };
  return { hold: false, reason: 'draft' };
}

/**
 * Whether the capture engine should settle a lecture before an upload check (engine.js
 * `settleLecture`): it was left, its notes are a draft, and its Hybrid stretch waits for a rewrite
 * that ended, or screenshots wait that no draft will send (live.js `strandedFrames`).
 *
 * @param {import('../shared/types.js').Lesson} lecture The lecture.
 * @param {import('../shared/types.js').Job[]} jobs The store's tasks.
 * @param {import('../shared/types.js').Settings} settings The lecture's settings.
 * @returns {boolean} True when it should.
 */
export function settleDue(lecture, jobs, settings) {
  if (lecture.deletedAt || !lecture.left || !aiNotesOn(settings)) return false;
  if (noteStatus(lecture, settings) !== 'draft') return false;
  const own = lectureJobs(jobs, lecture.id);
  return rewriteEnded(lecture, own) || strandedFrames(lecture, own).length > 0;
}

/**
 * The section-finished rule, per section of `sections`: `empty` (no lecture of it has notes),
 * `open` (the learner hasn't moved past it), `waiting` (moved past it, but a lecture recorded in it
 * is still being recorded, not left yet, or its notes are being written) or `finished` (moved past
 * it and every lecture recorded in it is settled, see `lectureState`).
 *
 * The learner moved past a section once they started a lecture in a later section of the course, or
 * once the course's last lecture ended: the last lecture the outline lists (only when it lists them
 * all, `listed`) was recorded and left.
 *
 * @param {object[]} sections From course-index.js `courseSections`.
 * @param {object} [facts] What is known of the course.
 * @param {object[]} [facts.started] Every lecture recorded in the course, with or without notes,
 *   the one just started included.
 * @param {boolean} [facts.listed] The outline lists the course's lectures (`courseListed`).
 * @param {(lecture: object) => string} [facts.statusOf] A lecture's note status; stands in for
 *   `stateOf`, with no tasks known.
 * @param {(lecture: object) => object} [facts.stateOf] A lecture's `lectureState`.
 * @returns {Record<string, string>} The progress by section number.
 */
export function sectionProgress(
  sections,
  { started = [], listed = false, statusOf, stateOf } = {}
) {
  const status = statusOf || (s => noteStatus(s)),
    state = stateOf || (s => lectureState(s, { status: status(s) }));
  const reached = Math.max(
    0,
    ...started
      .filter(s => s && !s.deletedAt)
      .map(sectionOf)
      .filter(Number.isFinite)
  );
  const ordered = [...sections].sort((a, b) => Number(a.number) - Number(b.number)),
    last = ordered.at(-1),
    lastEntry = last?.entries.at(-1),
    ended = listed && !!last && last.known === last.entries.length && !!lastEntry?.lecture?.left;
  const progress = {};
  for (const x of ordered) {
    const lectures = x.entries.filter(e => e.lecture).map(e => e.lecture),
      movedOn = reached > Number(x.number) || ended;
    progress[x.number] = !lectures.length
      ? 'empty'
      : !movedOn
        ? 'open'
        : lectures.some(s => state(s).hold)
          ? 'waiting'
          : 'finished';
  }
  return progress;
}

/* ------------------------------- What to upload ------------------------------- */

/**
 * Whether the ledger's section has these sources, part by part.
 *
 * @param {import('../shared/types.js').UploadSection} [entry] The ledger's section.
 * @param {string[]} hashes The hash of each part, in order.
 * @returns {boolean} True for the same parts with the same hashes.
 */
const hasParts = (entry, hashes) =>
  (entry?.sources || []).length === hashes.length &&
  hashes.every((hash, i) => entry.sources.find(p => p.part === i + 1)?.hash === hash);

/**
 * Whether the ledger's section has these very notes in fewer parts, from before their screenshots
 * were counted (`SOURCE_LIMITS`).
 *
 * @param {import('../shared/types.js').UploadSection} [entry] The ledger's section.
 * @param {object[]} sources From `sourcesOf`.
 * @returns {boolean} True when it has.
 */
const sentWhole = (entry, sources) =>
  !!sources[0]?.whole &&
  hasParts(
    entry,
    sources[0].whole.map(x => x.hash)
  );

/**
 * Whether sources are what the ledger's section has.
 *
 * @param {import('../shared/types.js').UploadSection} [entry] The ledger's section.
 * @param {object[]} sources From `sourcesOf`.
 * @returns {boolean} True for the same notes, whatever parts they were sent in.
 */
export const sameSources = (entry, sources) =>
  hasParts(
    entry,
    sources.map(x => x.hash)
  ) || sentWhole(entry, sources);

/**
 * How many screenshots a section's notes show that its source lacks, since it went up as text.
 *
 * @param {import('../shared/types.js').UploadSection} [entry] The ledger's section.
 * @param {object[]} sources From `sourcesOf`, with the settings.
 * @returns {number} The count; 0 when the setting is off.
 */
export const picturesDue = (entry, sources) =>
  sentWhole(entry, sources) && entry.sources.some(x => x.file === 'pdf')
    ? 0
    : sources
        .filter(x => entry?.sources?.find(y => y.part === x.part)?.file !== 'pdf')
        .reduce((n, x) => n + (x.pictures?.length || 0), 0);

/**
 * How a section's source is written. Raise it when the same notes start to give a different text
 * (an image in another place, say), so an update of Lectrail never sends a section again on its
 * own: Gemini Notebook can't replace or delete the source it has. A ledger entry can lack the
 * number.
 */
export const SOURCE_FORMAT = 2;

/**
 * An uploaded section whose text differs only because Lectrail writes it differently: no note of it
 * changed since it was sent, and each source has the words it had. The entry then takes today's
 * text as what was sent, so later changes are found as usual.
 *
 * @param {object} db The library (db.js).
 * @param {object} course The course.
 * @param {object} section The section.
 * @param {import('../shared/types.js').UploadSection} [entry] The ledger's section.
 * @param {object[]} sources Today's sources.
 * @param {number} now Epoch milliseconds.
 * @returns {Promise<import('../shared/types.js').UploadSection|undefined>} The entry to go by.
 */
async function sentAsWritten(db, course, section, entry, sources, now) {
  if (!entry?.uploadedAt || entry.format === SOURCE_FORMAT || sameSources(entry, sources))
    return entry;
  const parts = entry.sources || [],
    sent = Math.min(...parts.map(x => Number(x.startedAt) || 0)),
    // In as many parts as it was sent: its screenshots may split it now.
    today = [sources, sources[0]?.whole || []].find(x => x.length === parts.length),
    written = part => today[part - 1];
  if (
    !today ||
    // An entry without a format number may have been sent with Lectrail's own words in English,
    // whatever the Note language.
    parts.some(x => written(x.part)?.englishWords !== x.words) ||
    section.entries.some(
      ({ lecture }) => lecture && !(Date.parse(lecture.noteUpdated || lecture.updated) <= sent)
    )
  )
    return entry;
  const kept = {
    format: SOURCE_FORMAT,
    sources: parts.map(x => ({ ...x, hash: written(x.part).hash, bytes: written(x.part).bytes }))
  };
  await db.updateUploads(courseKey(course), record =>
    record?.sections?.[section.number]
      ? withSection(record, course, section, () => kept, now)
      : undefined
  );
  return { ...entry, ...kept };
}

/**
 * What a section's sources call for, against its ledger entry: `none` (nothing to do: the same
 * notes are uploaded or on their way, or it failed and waits for Retry, and only a manual upload
 * sends it again), `unchanged` (it was marked changed since upload, and the notes are back to what
 * was uploaded), `upload` (never uploaded), `update` (changed since its upload: send the new
 * version, with Updates after upload set to Upload automatically, or a manual Upload update) or
 * `ask` (changed since its upload, with Ask first: mark it and offer Upload update).
 *
 * @param {import('../shared/types.js').UploadSection} [entry] The ledger's section.
 * @param {object[]} sources From `sectionSources`.
 * @param {object} [options] How it was asked.
 * @param {string} [options.updates] The setting Updates after upload, `ask` or `auto`.
 * @param {boolean} [options.manual] The learner asked for this upload.
 * @returns {'none'|'unchanged'|'upload'|'update'|'ask'} What to do.
 */
export function uploadAction(entry, sources, { updates = 'ask', manual = false } = {}) {
  const same = sameSources(entry, sources),
    uploaded = !!entry?.uploadedAt;
  if (same) {
    if (entry?.state === 'changed') return 'unchanged';
    // Retry: the same notes failed, or their upload stopped before it finished.
    if (manual && entry?.state !== 'active') return uploaded ? 'update' : 'upload';
    return 'none';
  }
  if (!manual && entry?.state === 'failed') return 'none';
  if (!uploaded) return 'upload';
  if (manual || updates === 'auto') return 'update';
  return entry?.state === 'changed' ? 'none' : 'ask';
}

/* ---------------------------------- Ledger ---------------------------------- */

/**
 * An empty upload record for a course.
 *
 * @param {{ platform: string, courseId: string, course: string }} course The course.
 * @returns {import('../shared/types.js').UploadRecord} The record.
 */
export const newRecord = ({ platform, courseId, course }) => ({
  id: `${platform}:${courseId}`,
  platform,
  courseId,
  course: oneLine(course),
  notebook: null,
  notebookPending: null,
  sections: {},
  log: [],
  updated: 0
});

/**
 * An empty section of a record.
 *
 * @param {{ number: string, title: string }} section The section.
 * @returns {import('../shared/types.js').UploadSection} The entry.
 */
export const newSection = ({ number, title }) => ({
  number,
  title,
  state: '',
  error: '',
  sources: [],
  old: []
});

/**
 * The record with one section changed.
 *
 * @param {object|null|undefined} record The course's record; a new one is made when there is none.
 * @param {object} course The course.
 * @param {{ number: string, title: string }} section The section.
 * @param {(current: object) => object} change Returns the section's new fields.
 * @param {number} now Epoch milliseconds.
 * @returns {import('../shared/types.js').UploadRecord} A new record.
 */
export function withSection(record, course, section, change, now) {
  const base = record || newRecord(course),
    current = base.sections?.[section.number] || newSection(section);
  return {
    ...base,
    course: oneLine(course?.course) || base.course,
    sections: {
      ...base.sections,
      [section.number]: { ...current, title: section.title || current.title, ...change(current) }
    },
    updated: now
  };
}

/**
 * The record of a course whose notebook was deleted in Gemini Notebook: its sources went with it, so
 * no section is uploaded any more, and each one that was offers Retry.
 *
 * @param {import('../shared/types.js').UploadRecord} record The record.
 * @param {number} now Epoch milliseconds.
 * @returns {import('../shared/types.js').UploadRecord} A new record.
 */
export const withoutNotebook = (record, now) => ({
  ...record,
  notebook: null,
  notebookPending: null,
  sections: Object.fromEntries(
    Object.entries(record.sections || {}).map(([number, x]) => [
      number,
      x.sources?.length || x.old?.length
        ? {
            ...x,
            sources: [],
            ...(x.pictures ? { pictures: [] } : {}),
            old: [],
            uploadedAt: null,
            state: 'failed',
            error: UPLOAD_TEXT.notebookGone
          }
        : x
    ])
  ),
  updated: now
});

/**
 * The record with a line added to its upload log (at most `LOG_MAX` lines, the latest kept).
 *
 * @param {import('../shared/types.js').UploadRecord} record The record.
 * @param {object} entry The line, without its time.
 * @param {number} now Epoch milliseconds.
 * @returns {import('../shared/types.js').UploadRecord} A new record.
 */
export const logged = (record, entry, now) => ({
  ...record,
  log: [...(record.log || []), { at: now, ...entry }].slice(-LOG_MAX),
  updated: now
});

/** `_Course.md`'s Gemini Notebook state of each section (course-index.js `notebookState`). */
// English only: written into _Course.md; the UI translates it where it shows
const STATE_WORDS = Object.freeze({
  queued: 'queued',
  uploading: 'uploading',
  processing: 'processing',
  active: 'active',
  failed: 'failed',
  changed: 'changed since upload'
});

/**
 * The state word of each section of a course.
 *
 * @param {import('../shared/types.js').UploadRecord} [record] The course's record.
 * @returns {Record<string, string>} By section number; a section without a state is left out.
 */
export function notebookStates(record) {
  const states = {};
  for (const [number, x] of Object.entries(record?.sections || {}))
    if (STATE_WORDS[x?.state]) states[number] = STATE_WORDS[x.state];
  return states;
}

/* ---------------------------------- Backup ---------------------------------- */

/** The form of a notebook's or source's resource name. */
const RESOURCE_ID = /^(?:notebooks\/)?[A-Za-z0-9_-]+(?:\/sources\/[A-Za-z0-9_-]+)?$/;

/**
 * Whether a value is an object that isn't a list.
 *
 * @param {*} value Anything.
 * @returns {boolean} True when it is.
 */
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Whether a value is missing or of the type.
 *
 * @param {*} value Anything.
 * @param {string} type A `typeof` name.
 * @returns {boolean} True when it is.
 */
const optional = (value, type) => value === undefined || value === null || typeof value === type;

/**
 * Whether an item's resource name, if it has one, is well formed.
 *
 * @param {object} item A notebook or source.
 * @returns {boolean} True when it is.
 */
const named = item => optional(item.name, 'string') && (!item.name || RESOURCE_ID.test(item.name));

/**
 * Whether a value is a replaced source as the ledger writes one.
 *
 * @param {*} item Anything.
 * @returns {boolean} True when it is.
 */
const oldSource = item =>
  isObject(item) &&
  named(item) &&
  ['displayName', 'hash', 'reason'].every(k => optional(item[k], 'string'));

/**
 * Whether a value is a section's source as the ledger writes one.
 *
 * @param {*} item Anything.
 * @returns {boolean} True when it is.
 */
const partOf = item =>
  oldSource(item) &&
  Number.isInteger(item.part) &&
  optional(item.error, 'string') &&
  optional(item.state, 'string') &&
  (!item.replaces || oldSource(item.replaces));

/**
 * Whether a value holds only finite numbers, text and plain lists and objects, not nested deeply.
 *
 * @param {*} value Anything.
 * @param {number} [depth=6] Levels still allowed.
 * @returns {boolean} True when it does.
 */
const plain = (value, depth = 6) =>
  value === null ||
  ['string', 'boolean', 'undefined'].includes(typeof value) ||
  (typeof value === 'number' && Number.isFinite(value)) ||
  (depth > 0 && typeof value === 'object' && Object.values(value).every(x => plain(x, depth - 1)));

/**
 * A course's upload record as a backup file gives it: a file could hold anything. A notebook's
 * address becomes a link, so only Gemini Notebook's own is kept. A section that was on its way
 * comes back without its task and shows as stopped, with Retry (notebook-panel.js).
 *
 * @param {*} record What the file holds.
 * @returns {import('../shared/types.js').UploadRecord|null} Null when it isn't one Lectrail could
 *   have written.
 */
export function storedUploads(record) {
  if (
    !isObject(record) ||
    !plain(record) ||
    !record.platform ||
    !record.courseId ||
    record.id !== `${record.platform}:${record.courseId}` ||
    !optional(record.course, 'string') ||
    !isObject(record.sections)
  )
    return null;
  const { notebook, notebookPending, log } = record;
  if (notebook && (!isObject(notebook) || !notebook.name || !named(notebook))) return null;
  if (
    notebookPending &&
    (!isObject(notebookPending) || !optional(notebookPending.displayName, 'string'))
  )
    return null;
  for (const [number, x] of Object.entries(record.sections))
    if (
      !/^\d{1,4}$/.test(number) ||
      !isObject(x) ||
      x.number !== number ||
      !['title', 'state', 'error'].every(key => optional(x[key], 'string')) ||
      !Array.isArray(x.sources) ||
      !x.sources.every(partOf) ||
      (x.pictures !== undefined && !(Array.isArray(x.pictures) && x.pictures.every(partOf))) ||
      !Array.isArray(x.old) ||
      !x.old.every(oldSource)
    )
      return null;
  return {
    id: record.id,
    platform: record.platform,
    courseId: record.courseId,
    course: oneLine(record.course),
    notebook: notebook ? { ...notebook, url: notebookUrl({ url: notebook.url }) } : null,
    notebookPending: notebookPending || null,
    sections: record.sections,
    log: (Array.isArray(log) ? log : [])
      .filter(line => isObject(line) && Number.isFinite(line.at))
      .slice(-LOG_MAX),
    updated: Number(record.updated) || 0
  };
}

/* ------------------------------ Reading a course ------------------------------ */

/**
 * Everything known of a course's sections for upload, from the store: its lectures, outline,
 * sections and their progress, its upload record and upload jobs.
 *
 * @param {object} db The library (db.js).
 * @param {object} course The course, or any lecture of it.
 * @param {object} [options] What the caller knows.
 * @param {object} [options.current] The lecture being recorded, newer than its stored copy.
 * @param {import('../shared/types.js').Settings} [options.settings] The saved settings; each
 *   lecture's own (its subject's and course's profile) render its notes.
 * @param {(lecture: object) => boolean} [options.busy] As `lectureState` takes it.
 * @returns {Promise<object>} The course's state.
 */
export async function courseUploads(db, course, { current, settings, busy } = {}) {
  const key = courseKey(course);
  const [stored, known, profiles, record, jobs] = await Promise.all([
    db.courseSessions(course, false),
    db.courseOutline(course),
    db.get('profiles'),
    db.getUploads(key),
    db.jobs()
  ]);
  const lectures =
    current && courseKey(current) === key
      ? [...stored.filter(s => s.id !== current.id), current]
      : stored;
  // A lecture with a draft, rewrite, cleanup or transcription still waiting or running will get
  // more notes, whatever its notes say now: its evidence may count as drafted while the call
  // runs. A failed task waiting for Retry, or an answer waiting for review, doesn't hold it.
  const ids = new Set(lectures.map(s => s.id)),
    noteJobs = jobs.filter(
      j => ids.has(j.sessionId) && !j.payload?.redraft && NOTE_JOB_KINDS.includes(j.kind)
    ),
    writing = new Set(noteJobs.filter(inFlight).map(j => j.sessionId));
  const settingsFor = s => effectiveSettings(settings, s, profiles || {}),
    statusOf = s => (writing.has(s.id) ? 'draft' : noteStatus(s, settingsFor(s))),
    stateOf = s =>
      lectureState(s, {
        status: noteStatus(s, settingsFor(s)),
        jobs: noteJobs,
        busy: !!busy?.(s)
      }),
    structure = known?.structure,
    outline = known?.outline,
    sections = courseSections(lectures, { structure, outline });
  return {
    key,
    course: {
      platform: course.platform,
      courseId: course.courseId,
      course: oneLine(
        lectures.reduce((a, b) => (!a || String(b.updated) > String(a.updated) ? b : a), null)
          ?.course || course.course
      )
    },
    lectures,
    structure,
    outline,
    settingsFor,
    statusOf,
    stateOf,
    sections,
    progress: sectionProgress(sections, {
      started: lectures,
      listed: courseListed({ structure, outline }),
      stateOf
    }),
    record: record || null,
    jobs: jobs.filter(j => j.kind === UPLOAD_KIND && j.courseKey === key),
    noteJobs
  };
}

/**
 * A section's sources as they stand (notebook-source.js `sectionSources`, the same Markdown the
 * vault writer puts in `_notebook`), each with its part number. The header names the course as the
 * section's latest lecture has it, as the file's last save did.
 *
 * @param {object} state From `courseUploads`.
 * @param {number|string} number The section's number.
 * @param {import('../shared/types.js').Settings} [settings] The saved settings, for what is
 *   uploaded: split by its screenshots too, and with `notebookPictures` on, each source has the
 *   `pictures` its lectures show (pictures.js), if any, and goes up as a PDF with them. Without
 *   them the sources are the vault's files.
 * @returns {Promise<object[]>} The sources; empty when no lecture has notes. When the screenshots
 *   split them, the first has `whole`, the sources the section has without that.
 */
export async function sourcesOf(state, number, settings) {
  const section = state.sections.find(x => Number(x.number) === Number(number)),
    latest = (section?.entries || [])
      .map(e => e.lecture)
      .filter(Boolean)
      .reduce((a, b) => (!a || String(b.updated) > String(a.updated) ? b : a), null);
  if (!latest) return [];
  const shown = settings ? sectionPictures(section, { settingsFor: state.settingsFor }) : [],
    perLecture = Map.groupBy(shown, picture => picture.session),
    pictures = id => perLecture.get(id)?.length || 0,
    build = more =>
      sectionSources(state.lectures, Number(number), {
        structure: state.structure,
        outline: state.outline,
        settingsFor: state.settingsFor,
        course: latest,
        ...more
      });
  const sources = await build({ pictures }),
    plain = shown.length > SOURCE_LIMITS.pictures ? await build() : sources;
  return sources.map((x, i) => {
    const own = settings?.notebookPictures
      ? x.lectures.flatMap(id => perLecture.get(id) || [])
      : [];
    return {
      ...x,
      part: i + 1,
      ...(own.length ? { pictures: own } : {}),
      ...(!i && plain.length < sources.length ? { whole: plain } : {})
    };
  });
}

/* ---------------------------------- Queueing ---------------------------------- */

/**
 * Queues (or refreshes) a section's upload job with its sources, and marks the section queued. A
 * job already running is left alone: a change made meanwhile is found by the next check. A blocked
 * job is replaced only by a manual upload or Retry. With `batch` (an automatic update) the job
 * waits `UPDATE_QUIET_MS` from now, and a refresh of a waiting batched job starts the wait again; a
 * job queued to go at once stays so, and a manual upload sends any job at once.
 *
 * @param {object} db The library (db.js).
 * @param {object} course The course.
 * @param {object} section The section.
 * @param {object[]} sources From `sourcesOf`.
 * @param {object} [options] How it was asked.
 * @param {boolean} [options.manual] The learner asked for this upload.
 * @param {boolean} [options.again] And for notes that are there as text to go up again as a PDF with
 *   their screenshots, which nothing else may do.
 * @param {number} [options.resend] When the learner chose Upload again (epoch milliseconds): every
 *   part goes up as a new source, but for one sent since then. Only `uploadSection` may set it.
 * @param {boolean} [options.batch] Wait for the quiet time.
 * @param {number} [options.now] Epoch milliseconds.
 * @returns {Promise<boolean>} Whether it queued.
 */
export async function queueUpload(
  db,
  course,
  section,
  sources,
  { manual = false, again = false, resend = 0, batch = false, now = Date.now() } = {}
) {
  const key = courseKey(course),
    id = uploadJobId(key, section.number);
  let queued = false;
  await db.updateJob(id, current => {
    if (current?.state === 'running' || (current?.state === 'blocked' && !manual)) return undefined;
    queued = true;
    // A request that hasn't been carried out yet stays one, whatever refreshes its job.
    const since = resend || current?.payload?.resend;
    const waits =
      !manual && batch && (!current || current.state !== 'queued' || !!current.payload?.batch);
    return {
      id,
      kind: UPLOAD_KIND,
      courseKey: key,
      payload: {
        platform: course.platform,
        courseId: course.courseId,
        course: oneLine(course.course),
        section: { number: section.number, name: section.name, title: section.title },
        ...(again || current?.payload?.again ? { again: true } : {}),
        ...(since ? { resend: since } : {}),
        sources: sources.map(({ part, fileName, markdown, hash, bytes, words, pictures }) => ({
          part,
          fileName,
          markdown,
          hash,
          bytes,
          words,
          ...(pictures ? { pictures } : {})
        })),
        ...(waits
          ? { batch: { since: current?.payload?.batch?.since ?? now, changedAt: now } }
          : {})
      },
      state: 'queued',
      attempts: 0,
      nextAt: waits ? now + UPDATE_QUIET_MS : 0,
      created: current?.created ?? now
    };
  });
  if (queued)
    await db.updateUploads(key, record =>
      withSection(
        record,
        course,
        section,
        x => ({
          // A section with a source still processing keeps saying so; the job polls it first.
          state: x.state === 'processing' ? 'processing' : 'queued',
          error: '',
          queuedAt: now,
          format: SOURCE_FORMAT
        }),
        now
      )
    );
  return queued;
}

/**
 * Whether an upload job is a batched update still waiting for its quiet time (`UPDATE_QUIET_MS`).
 *
 * @param {import('../shared/types.js').Job} [job] The task.
 * @param {number} [now] Epoch milliseconds.
 * @returns {boolean} True when it is waiting.
 */
export const batchWaiting = (job, now = Date.now()) =>
  job?.state === 'queued' && !!job.payload?.batch && Number(job.nextAt) > now;

/**
 * Marks a section changed since its upload (Ask first), or back to active when its notes are what
 * was uploaded again. A section the ledger doesn't have is left alone.
 *
 * @param {object} db The library (db.js).
 * @param {object} course The course.
 * @param {object} section The section.
 * @param {'changed'|'active'} state The new state.
 * @param {number} now Epoch milliseconds.
 * @returns {Promise<void>} Resolves once stored.
 */
async function markSection(db, course, section, state, now) {
  await db.updateUploads(courseKey(course), record =>
    record?.sections?.[section.number]
      ? withSection(
          record,
          course,
          section,
          () => ({ state, ...(state === 'changed' ? { changedAt: now } : {}) }),
          now
        )
      : undefined
  );
}

/**
 * Takes a batched update that hasn't started back out of the queue, leaving its section `state`:
 * `changed` (Ask first was chosen while it waited, or its section is being added to again) or
 * `active` (its notes are what is uploaded again).
 *
 * @param {object} db The library (db.js).
 * @param {import('../shared/types.js').Job} job The upload task.
 * @param {'changed'|'active'} state The section's state.
 * @param {number} [now] Epoch milliseconds.
 * @returns {Promise<boolean>} Whether it did.
 */
export async function withdrawBatch(db, job, state, now = Date.now()) {
  const p = job.payload,
    course = { platform: p.platform, courseId: p.courseId, course: p.course };
  const left = await db.updateJob(job.id, current =>
    current?.state === 'queued' && current.payload?.batch ? null : undefined
  );
  if (left !== null) return false;
  await markSection(db, course, p.section, state, now);
  return true;
}

/**
 * Whether these very notes are in Gemini Notebook already, whatever waits in the queue.
 *
 * @param {import('../shared/types.js').UploadSection} [entry] The ledger's section.
 * @param {object[]} sources Today's sources.
 * @returns {boolean} True when they are.
 */
export const inNotebook = (entry, sources) =>
  !!entry?.uploadedAt &&
  sameSources(entry, sources) &&
  entry.sources.every(x => x.state === 'active');

/**
 * Two checks of a course asked for while one runs, as the one check that then does both: of the
 * whole course if either was, else of every section they name.
 *
 * @param {{ lecture: object, started: object|null, only: string[]|null }|null} before The one
 *   already waiting, if any; `started` and `only` are checkCourse's.
 * @param {{ lecture: object, started: object|null, only: string[]|null }} asked The new one.
 * @returns {{ lecture: object, started: object|null, only: string[]|null }} The check to run.
 */
export const joinChecks = (before, asked) =>
  before
    ? {
        lecture: asked.lecture,
        started: asked.started || before.started,
        only: asked.only && before.only && [...new Set([...before.only, ...asked.only])]
      }
    : asked;

/**
 * The automatic check, run when a lecture starts, its section number becomes known, a left
 * lecture's notes become final or its last note task ends, the course's last lecture ends, or a
 * lecture is saved: every finished section of the course goes up once; a section changed after its
 * upload follows Updates after upload. With upload off or Google not connected nothing is queued.
 *
 * @param {object} db The library (db.js).
 * @param {object} course The course, or any lecture of it.
 * @param {object} [options] What the caller knows.
 * @param {import('../shared/types.js').Settings} [options.settings] The saved settings.
 * @param {boolean} [options.connected] Google is ready (`googleReady`).
 * @param {object} [options.current] The lecture being recorded.
 * @param {Map} [options.memo] Kept by the caller; skips sections whose lectures haven't changed
 *   since the last check.
 * @param {(lecture: object) => Promise<void>} [options.settle] The engine's: first settles each
 *   left lecture that `settleDue` names, so its notes go up final rather than as a draft.
 * @param {(lecture: object) => boolean} [options.busy] The engine's: its notes are on their way
 *   although no task of it waits (`lectureState`).
 * @param {object|null} [options.started] The lecture just started, when a start asked for this
 *   check: an automatic update of another section then goes at once (the learner moved on again),
 *   and one of its own section is withdrawn until they move on, since that section is being added
 *   to again.
 * @param {string[]|null} [options.only] The numbers of the sections to look at; all of them by
 *   default. The end of an upload looks at its own section alone, so choosing Upload now for one
 *   sends no other.
 * @param {number} [options.now] Epoch milliseconds.
 * @returns {Promise<{ queued: string[], batched: string[], changed: string[], marked: boolean }>}
 *   Section numbers; `batched` names the sections whose update now waits (`UPDATE_QUIET_MS`), the
 *   first time.
 */
export async function checkCourse(
  db,
  course,
  {
    settings,
    connected,
    current,
    memo,
    settle,
    busy,
    started = null,
    only = null,
    now = Date.now()
  } = {}
) {
  const outcome = { queued: [], batched: [], changed: [], marked: false };
  if (!settings?.notebookUpload || !connected) return outcome;
  let state = await courseUploads(db, course, { current, settings, busy });
  if (settle) {
    const due = state.lectures.filter(
      s => !busy?.(s) && settleDue(s, state.noteJobs, state.settingsFor(s))
    );
    for (const lecture of due) await settle(lecture);
    if (due.length) state = await courseUploads(db, course, { current, settings, busy });
  }
  const here = started ? sectionOf(started) : NaN,
    elsewhere = number => !started || Number(number) !== here;
  if (started) {
    for (const job of state.jobs.filter(j => batchWaiting(j, now))) {
      const number = job.payload?.section?.number;
      if (elsewhere(number)) {
        // The learner moved on again: the waiting update goes now, with the notes it holds.
        await db.updateJob(job.id, current =>
          batchWaiting(current, now) ? { ...current, nextAt: now } : undefined
        );
        outcome.queued.push(number);
      } else {
        // Its section is being added to again: the update waits for the learner to move on, marked
        // changed since upload meanwhile.
        if (await withdrawBatch(db, job, 'changed', now)) outcome.marked = true;
      }
    }
    if (outcome.queued.length || outcome.marked)
      state = await courseUploads(db, course, { current, settings, busy });
  }
  for (const section of state.sections) {
    if (state.progress[section.number] !== 'finished') continue;
    if (only && !only.some(number => Number(number) === Number(section.number))) continue;
    let entry = state.record?.sections?.[section.number];
    const job = state.jobs.find(j => j.id === uploadJobId(state.key, section.number));
    if (job && job.state !== 'queued') continue;
    const signature = JSON.stringify([
      settings.uploadUpdates,
      !!settings.notebookPictures,
      entry?.state,
      entry?.sources?.map(x => x.hash),
      job?.state,
      section.entries.map(e =>
        e.lecture ? [e.lecture.id, e.lecture.noteRevision, e.lecture.updated] : null
      )
    ]);
    const memoKey = `${state.key}:${section.number}`;
    if (memo?.get(memoKey) === signature) continue;
    const sources = await sourcesOf(state, section.number, settings);
    if (!sources.length) continue;
    const contents = files => (files || []).map(x => [x.hash, !!x.pictures]).join();
    entry = await sentAsWritten(db, state.course, section, entry, sources, now);
    // A batched update still follows what the learner does while it waits: undone, there is nothing
    // to send; with Ask first chosen since, it waits for Upload update instead.
    if (job?.payload?.batch) {
      const undone = inNotebook(entry, sources);
      if (undone || settings.uploadUpdates !== 'auto') {
        if (await withdrawBatch(db, job, undone ? 'active' : 'changed', now)) {
          if (!undone) outcome.changed.push(section.number);
          outcome.marked = true;
        }
        continue;
      }
    }
    // A job already waiting with these very notes needs nothing more.
    if (job && contents(job.payload?.sources) === contents(sources)) {
      memo?.set(memoKey, signature);
      continue;
    }
    // A section already queued (Upload update, say) goes up with its notes as they are now.
    const action = job
      ? 'update'
      : uploadAction(entry, sources, { updates: settings.uploadUpdates });
    // An automatic update waits as one batch, unless the learner just moved on to another section.
    const batch = action === 'update' && !(started && elsewhere(section.number));
    if (action === 'upload' || action === 'update') {
      if (await queueUpload(db, state.course, section, sources, { batch, now })) {
        const waiting = batchWaiting(
          (await db.jobs()).find(j => j.id === uploadJobId(state.key, section.number)),
          now
        );
        if (!waiting) outcome.queued.push(section.number);
        else if (!job) outcome.batched.push(section.number);
      }
    } else if (action === 'ask') {
      await markSection(db, state.course, section, 'changed', now);
      outcome.changed.push(section.number);
      outcome.marked = true;
    } else if (action === 'unchanged') {
      await markSection(db, state.course, section, 'active', now);
      outcome.marked = true;
    }
    memo?.set(memoKey, signature);
  }
  return outcome;
}

/**
 * Upload now, Upload update, Upload with screenshots, Upload again and Retry: the section's notes as
 * they stand go up whatever its progress, with their screenshots when the setting is on. When the same
 * are already there, only Upload again sends them.
 *
 * @param {object} db The library (db.js).
 * @param {object} course The course.
 * @param {number|string} number The section's number.
 * @param {object} [options] What the caller knows.
 * @param {import('../shared/types.js').Settings} [options.settings] The saved settings.
 * @param {boolean} [options.connected] Google is ready.
 * @param {boolean} [options.again] Upload again: send notes that are there already as a new source.
 * @param {number} [options.now] Epoch milliseconds.
 * @returns {Promise<'upload'|'update'|'pictures'|'again'|'none'>} `pictures` when the same notes go
 *   up again with their screenshots, `again` when they do for Upload again, `none` when there is
 *   nothing new.
 * @throws {Error} With a plain sentence when upload is off, Google isn't connected or the section
 *   has no notes.
 */
export async function uploadSection(
  db,
  course,
  number,
  { settings, connected, again = false, now = Date.now() } = {}
) {
  if (!settings?.notebookUpload) throw Error(UPLOAD_TEXT.off);
  if (!connected) throw Error(UPLOAD_TEXT.notConnected);
  const state = await courseUploads(db, course, { settings }),
    section = state.sections.find(x => Number(x.number) === Number(number));
  const sources = section ? await sourcesOf(state, section.number, settings) : [];
  if (!sources.length) throw Error(UPLOAD_TEXT.noNotes);
  const known = state.record?.sections?.[section.number],
    entry = await sentAsWritten(db, state.course, section, known, sources, now),
    waiting = state.jobs.find(j => j.id === uploadJobId(state.key, section.number));
  // A batched update whose changes were undone has nothing to send.
  if (waiting?.payload?.batch && inNotebook(entry, sources))
    if (await withdrawBatch(db, waiting, 'active', now)) return 'none';
  let action = uploadAction(entry, sources, { updates: settings.uploadUpdates, manual: true });
  const same = ['none', 'unchanged'].includes(action);
  if (same && picturesDue(entry, sources)) action = 'pictures';
  else if (same && again) action = 'again';
  else if (same) {
    if (action === 'unchanged') await markSection(db, state.course, section, 'active', now);
    // A failed upload of notes that are in Gemini Notebook already has nothing left to do.
    await db.updateJob(uploadJobId(state.key, section.number), current =>
      current?.state === 'blocked' ? null : undefined
    );
    return 'none';
  }
  await queueUpload(db, state.course, section, sources, {
    manual: true,
    again: picturesDue(entry, sources) > 0,
    resend: action === 'again' ? now : 0,
    now
  });
  return action;
}

/**
 * @file Course & export → Gemini Notebook in the study window: each section of the open lesson's
 * course with its noted lectures and their status, its merge and upload state, its error in plain
 * words, Upload now, Upload update, Retry, the old sources to delete by hand in Gemini Notebook,
 * and a link that opens Gemini Notebook. When upload is on and Google is not connected or the
 * sign-in has ended, the part says so, with a way to Preferences → Gemini Notebook.
 *
 * The part leads with what needs no Google setup: Copy section source, and Show the _notebook file.
 * An extension can't open Finder or File Explorer, so the second shows the file's path in the
 * vault, whether it is there, and a link that opens it in Obsidian. The Google setup is optional,
 * as steps with a check each (notebook-setup.js).
 *
 * A section that waits names each lecture holding it back and why, with the action in place (Retry,
 * Update notes now, Review in Activity); an upload shows its steps in its row (Queued → Uploading →
 * Processing → Active); an Active section links to its notebook; and the Notes header carries the
 * open lecture's section state (notebookHeader), which opens this part.
 *
 * What it shows for a state is uploadPanelView() and notebookHeader(), pure functions with unit
 * tests. The buttons queue through uploads.js (uploadSection) and wake the service worker's upload
 * runner.
 */
import { lecturePlace } from '../notes/core.js';
import { courseKey } from '../library/knowledge.js';
import * as db from '../library/db.js';
import { obsidianLink } from '../library/course-dashboard.js';
import { titleText } from '../notes/markdown.js';
import { sourceFileName } from '../notebook/notebook-source.js';
import { drawSteps, readSetup } from '../notebook/notebook-setup.js';
import { COURSE_FILES } from '../notes/core.js';
import { permissionState, vaultFileExists } from '../library/vault.js';
import {
  NOTEBOOK_HOME,
  UPLOAD_PAUSE,
  UPLOAD_TEXT,
  batchWaiting,
  courseUploads,
  dateLabel,
  googleReady,
  picturesDue,
  sameSources,
  sourcesOf,
  uploadJobId,
  uploadSection
} from '../notebook/uploads.js';
import { t, tn } from '../shared/i18n.js';

const $ = id => document.getElementById(id);

/** Each state's short label and the sentence that explains it (docs/BRAND.md Voice). */
export const UPLOAD_STATES = Object.freeze({
  open: {
    label: t('Not finished yet'),
    help: t(
      'This section goes to Gemini Notebook when you start a lecture in a later section, or when the course’s last lecture ends.'
    )
  },
  waiting: {
    label: t('Waiting for notes'),
    help: t(
      'You moved on, but a lecture in this section is still being recorded, or its notes are being written. The section goes to Gemini Notebook as soon as that is done.'
    )
  },
  ready: {
    label: t('Not uploaded'),
    help: t('This section is finished but not in Gemini Notebook. Choose Upload now to add it.')
  },
  queued: {
    label: t('Queued'),
    help: t(
      'This section is waiting to go to Gemini Notebook. Lectrail uploads one section at a time.'
    )
  },
  batched: {
    label: t('Update waiting'),
    help: t(
      'You changed this section after its upload. Lectrail sends one update with every change once its lectures have had no changes for 30 minutes, or when you start a lecture in another section. Choose Upload update to send it now.'
    )
  },
  paused: { label: t('Paused'), help: UPLOAD_TEXT.paused },
  uploading: {
    label: t('Uploading'),
    help: t('Lectrail is adding this section to the course’s notebook in Gemini Notebook.')
  },
  processing: {
    label: t('Processing'),
    help: t(
      'Gemini Notebook is processing this section’s source. That can take a few minutes; Lectrail keeps checking.'
    )
  },
  active: {
    label: t('Active'),
    help: t('This section is in the course’s notebook in Gemini Notebook, ready to use.')
  },
  failed: {
    label: t('Failed'),
    help: t('This section did not reach Gemini Notebook. Choose Retry to try again.')
  },
  changed: {
    label: t('Changed since upload'),
    help: t(
      'You changed this section after its upload. Choose Upload update to add the new version as a new source, then delete the old one in Gemini Notebook.'
    )
  },
  stopped: { label: t('Stopped'), help: UPLOAD_TEXT.stopped }
});
/**
 * Why a lecture's notes are what they are (uploads.js lectureState): a short label, the sentence
 * that explains it, and what can be done about it here: `retry` (the same Retry as Activity's, for
 * this lecture's tasks), `generate` (Update notes now) or `review` (opens Activity).
 */
export const LECTURE_REASONS = Object.freeze({
  final: { label: t('Final'), help: t('Final: Lectrail has nothing more to add to these notes.') },
  recording: {
    label: t('Not left yet'),
    help: t(
      'Lectrail is still recording this lecture, or it is paused there. Its section waits until you move on to another lecture.'
    )
  },
  writing: {
    label: t('Notes being written'),
    help: t('Lectrail is writing notes for this lecture. Its section waits until they are in.')
  },
  attention: {
    label: t('Needs attention'),
    help: t(
      'A note update for this lecture failed and waits in Activity. Choose Retry to run it again. Its section doesn’t wait for it.'
    ),
    action: 'retry'
  },
  review: {
    label: t('Update to review'),
    help: t(
      'A note update for this lecture waits for your review in Activity, because its notes changed while it was written. Its section doesn’t wait for it.'
    ),
    action: 'review'
  },
  undrafted: {
    label: t('Not drafted yet'),
    help: t(
      'Some captions or screenshots of this lecture are not in its notes yet. Choose Update notes now to draft them. Its section doesn’t wait for them.'
    ),
    action: 'generate'
  },
  draft: { label: t('Draft'), help: t('Draft: Lectrail may still add to these notes.') }
});
/** The buttons beside a lecture, with their full sentences. */
export const LECTURE_ACTIONS = Object.freeze({
  retry: {
    label: t('Retry'),
    help: t('Runs this lecture’s failed note tasks again, as Retry in Activity does.')
  },
  generate: {
    label: t('Update notes now'),
    help: t(
      'Drafts this lecture’s captions and screenshots that are not in its notes yet. This uses your AI service.'
    )
  },
  review: {
    label: t('Review in Activity'),
    help: t('Opens Activity, where the update waits for your review.')
  }
});
// An upload's steps, shown in its row while it is on its way.
const UPLOAD_STEPS = Object.freeze([t('Queued'), t('Uploading'), t('Processing'), t('Active')]);
// The states in which nothing of a section is on its way.
const UPLOAD_OVER = new Set(['active', 'changed', 'failed', 'stopped']);
const STEP_OF = { queued: 0, paused: 0, uploading: 1, processing: 2 };
const OLD_REASONS = Object.freeze({
  replaced: t('replaced by a newer version'),
  failed: t('Gemini Notebook could not process it'),
  removed: t('no longer part of this section')
});
/** The part's other sentences; the functions fill in names and counts. */
export const PANEL_TEXT = Object.freeze({
  ready: course =>
    t(
      'Each finished section goes to the notebook “{course}” in Gemini Notebook as one source. Nothing here uses AI.',
      { course }
    ),
  readyPictures: course =>
    t(
      'Each finished section goes to the notebook “{course}” in Gemini Notebook as one source, with its notes and the screenshots they show. Nothing here uses AI.',
      { course }
    ),
  picturesMissing: n =>
    tn(
      n,
      {
        one: 'It is there as text. Its notes also show a screenshot.',
        other: 'It is there as text. Its notes also show {n} screenshots.'
      },
      { n }
    ),
  pictures: t(
    'Sends this section again as one PDF, with its notes and the screenshots they show. Lectrail then names the source it replaces, for you to delete there.'
  ),
  again: t(
    'Adds this section as a new source, though its notes haven’t changed. Gemini Notebook can’t replace a source, so Lectrail then names the old one for you to delete.'
  ),
  againHelp: t(
    'Upload again adds it once more as a new source and names the old one for you to delete.'
  ),
  againNow: title =>
    t(
      '{title} is queued for Gemini Notebook as a new source. Delete the old one once it is active.',
      { title }
    ),
  picturesNow: title => t('{title} is queued for Gemini Notebook with its screenshots.', { title }),
  old: t(
    'Gemini Notebook can’t delete sources for Lectrail. Delete these old sources in the course’s notebook:'
  ),
  more: n =>
    tn(
      n,
      {
        one: '{n} more section has no notes yet. A section is listed once a lecture in it has notes.',
        other:
          '{n} more sections have no notes yet. A section is listed once a lecture in it has notes.'
      },
      { n }
    ),
  offSection: t(
    'Upload is off, so Lectrail doesn’t send this section. Copy its source, or add its file, to use it in Gemini Notebook.'
  ),
  copy: t(
    'Copies this section’s notes as one plain Markdown source. In Gemini Notebook, add a source, choose Copied text and paste. It needs no setup and uses no AI.'
  ),
  copied: title =>
    t('{title} is copied. In Gemini Notebook, add a source, choose Copied text and paste.', {
      title
    }),
  copiedPart: (title, part, parts) =>
    part < parts
      ? t(
          '{title}, part {part} of {parts}, is copied. Paste it as a source in Gemini Notebook, then choose Copy section source again for part {next}.',
          { title, part, parts, next: part + 1 }
        )
      : t('{title}, part {part} of {parts}, is copied. That is the last part.', {
          title,
          part,
          parts
        }),
  copyFailed: t('Chrome didn’t let Lectrail copy. Click in this window, then try again.'),
  noSource: t('This section has no notes to copy yet.'),
  file: t(
    'Shows where this section’s source file is in your vault, to open it in Obsidian or add it to Gemini Notebook.'
  ),
  fileThere: t(
    'In your vault. Extensions can’t open Finder or File Explorer, so open it in Obsidian, or copy its path and find it there.'
  ),
  fileMissing: t(
    'Not in your vault yet. Lectrail writes it when it saves a lecture of this section: choose Save to vault on Notes.'
  ),
  fileUnchecked: t(
    'Chrome needs your permission to read the vault folder. Choose Reconnect vault to check that the file is there.'
  ),
  noVault: t(
    'No vault is connected, so there is no file yet. Choose your vault in Preferences, or use Copy section source.'
  ),
  notSaved: t(
    'No lecture of this section is saved in this vault yet. Choose Save to vault on Notes, and Lectrail writes the file.'
  ),
  openObsidian: t('Open in Obsidian'),
  openObsidianHelp: t('Opens this file in Obsidian, when the vault folder is a vault there.'),
  copyPath: t('Copy path'),
  copyPathHelp: t('Copies the file’s path inside the vault.'),
  pathCopied: t('Path copied.'),
  link: t('Opens Gemini Notebook in a new tab.'),
  linkNotebook: name => t('Opens the notebook “{name}” in Gemini Notebook in a new tab.', { name }),
  open: t('Open in Gemini Notebook'),
  upload: t(
    'Merges this section’s lecture notes into one source, the same Markdown as in your vault’s _notebook folder, and adds it to the course’s notebook in Gemini Notebook now, even if the section isn’t finished.'
  ),
  update: t(
    'Adds the section as it is now as a new source. Gemini Notebook can’t replace a source, so Lectrail then names the old one for you to delete.'
  ),
  retry: t('Sends the section to Gemini Notebook again.'),
  preferences: t('Opens Preferences at Gemini Notebook.'),
  noLesson: t('Open a lesson to see its course’s sections.'),
  steps: t('The upload’s steps; the current one is marked.'),
  queuedNow: title => t('{title} is queued for Gemini Notebook.', { title }),
  updateNow: title =>
    t('{title} is queued as an update. Delete the old source once it is active.', { title }),
  retried: name => t('{name}: its failed note tasks are queued again.', { name }),
  drafting: name => t('{name}: drafting what is not in its notes yet.', { name })
});
// The Notes header's line for the open lecture's section (notebookHeader), and its sentences.
const HEADER_TEXT = Object.freeze({
  prefix: t('Gemini Notebook'),
  off: t('Upload off'),
  notConnected: t('Not connected'),
  paused: t('Paused'),
  waitingFor: (name, more) =>
    more
      ? t('Waiting for {name} and {more} more', { name, more })
      : t('Waiting for {name}', { name }),
  open: t('Choose to open Course & export at Gemini Notebook.')
});
// The banner on Notes for a section that did not reach Gemini Notebook (uploadBanner).
const BANNER_TEXT = Object.freeze({
  title: section => t('{section} is not in Gemini Notebook.', { section }),
  more: n =>
    tn(
      n,
      {
        one: '{n} more section of this course isn’t there either.',
        other: '{n} more sections of this course aren’t there either.'
      },
      { n }
    )
});
const IN_FLIGHT = new Set(['queued', 'uploading', 'processing']);

/**
 * The part's view. While upload is off there is no notice: Copy section source and the files need
 * no upload, and the optional steps say how to turn it on.
 *
 * @param {object} options What is known.
 * @param {object} options.state courseUploads() for the course (uploads.js).
 * @param {Record<number, boolean>} [options.changed] By section number, whether the notes differ
 *   from what was uploaded.
 * @param {Record<number, number>} [options.pictures] By section number, how many pictures of an
 *   uploaded section Gemini Notebook doesn't have, with the setting on.
 * @param {import('../shared/types.js').Settings} [options.settings] The saved preferences.
 * @param {object} [options.google] The service worker's connection status.
 * @param {object} [options.pause] The upload runner's pause, if any.
 * @param {number} [options.now] Epoch milliseconds.
 * @returns {object} The switches and notice, the link to Gemini Notebook, one row per section with
 *   notes (state, lectures, steps, buttons, old sources) and `more`, the count of sections without.
 */
export function uploadPanelView({
  state,
  changed = {},
  pictures = {},
  settings = {},
  google,
  pause,
  now = Date.now()
}) {
  const on = !!settings.notebookUpload,
    connected = googleReady(google),
    blocked = !on || !connected || !!pause;
  const notice = !on
    ? ''
    : pause
      ? pause.message || UPLOAD_TEXT.paused
      : !connected
        ? UPLOAD_TEXT.notConnected
        : '';
  const record = state?.record,
    notebook = record?.notebook;
  const view = {
    on,
    connected,
    paused: !!pause,
    notice,
    summary:
      notice || !on
        ? ''
        : PANEL_TEXT[settings.notebookPictures ? 'readyPictures' : 'ready'](
            record?.course || state?.course?.course || ''
          ),
    link: {
      href: notebook?.url || NOTEBOOK_HOME,
      title: notebook?.url ? PANEL_TEXT.linkNotebook(notebook.displayName) : PANEL_TEXT.link
    },
    sections: [],
    more: 0
  };
  if (!state) return view;
  for (const section of state.sections) {
    const lectures = section.entries.filter(e => e.lecture).map(e => e.lecture);
    if (!lectures.length) {
      view.more++;
      continue;
    }
    const entry = record?.sections?.[section.number],
      job = state.jobs.find(j => j.id === uploadJobId(state.key, section.number)),
      progress = state.progress[section.number];
    let key;
    if (job?.state === 'running') key = entry?.state === 'processing' ? 'processing' : 'uploading';
    else if (job?.state === 'blocked') key = 'failed';
    else if (job?.state === 'queued')
      key = pause
        ? 'paused'
        : !blocked && batchWaiting(job, now)
          ? 'batched'
          : entry?.state === 'processing'
            ? 'processing'
            : 'queued';
    else if (entry && IN_FLIGHT.has(entry.state)) key = 'stopped';
    else if (entry?.state === 'failed') key = 'failed';
    else if (entry?.uploadedAt && (entry.state === 'changed' || changed[section.number]))
      key = 'changed';
    else if (entry?.state === 'active') key = 'active';
    else key = progress === 'finished' ? 'ready' : progress === 'waiting' ? 'waiting' : 'open';
    const idle = !on && ['open', 'waiting', 'ready'].includes(key),
      due = key === 'active' && !!pictures[section.number],
      again = !blocked && key === 'active' && !due;
    const error =
      key === 'failed'
        ? job?.error || entry?.error || ''
        : key === 'queued' && job?.error && job.error !== pause?.message
          ? job.error
          : '';
    const rows = lectures.map(s => {
      const status = state.statusOf(s),
        where = state.stateOf ? state.stateOf(s) : { hold: false, reason: status },
        reason = LECTURE_REASONS[where.reason]
          ? where.reason
          : status === 'final'
            ? 'final'
            : 'draft',
        // A task waiting with a reason (AI paused for the budget, say) says so.
        task =
          reason === 'writing'
            ? (state.noteJobs || []).find(
                j => j.sessionId === s.id && j.state === 'queued' && j.error
              )
            : null;
      return {
        id: s.id,
        name: lecturePlace(s).lectureName,
        status: status === 'final' ? t('Final') : t('Draft'),
        help: status === 'final' ? LECTURE_REASONS.final.help : LECTURE_REASONS.draft.help,
        hold: !!where.hold,
        reason,
        label: LECTURE_REASONS[reason].label,
        why:
          // With upload off nothing waits; a reason with a button still helps.
          reason === 'final' || reason === 'draft' || (!on && !LECTURE_REASONS[reason].action)
            ? ''
            : task
              ? `${LECTURE_REASONS[reason].help} ${t('Waiting: {error}', { error: task.error })}`
              : LECTURE_REASONS[reason].help,
        action: LECTURE_REASONS[reason].action || ''
      };
    });
    view.sections.push({
      number: section.number,
      title: section.title,
      key,
      // While upload is off, no section is on its way by itself.
      label: idle ? UPLOAD_STATES.ready.label : UPLOAD_STATES[key].label,
      help: idle
        ? PANEL_TEXT.offSection
        : key === 'paused' && pause?.message
          ? pause.message
          : again
            ? `${UPLOAD_STATES[key].help} ${PANEL_TEXT.againHelp}`
            : UPLOAD_STATES[key].help,
      error,
      pictures: due ? PANEL_TEXT.picturesMissing(pictures[section.number]) : '',
      // The lectures a waiting section waits for, by name.
      holding: key === 'waiting' ? rows.filter(l => l.hold).map(l => l.name) : [],
      lectures: rows,
      steps:
        key in STEP_OF
          ? UPLOAD_STEPS.map((label, i) => ({
              label,
              done: i < STEP_OF[key],
              current: i === STEP_OF[key]
            }))
          : [],
      notebook: key === 'active' ? { href: view.link.href, title: view.link.title } : null,
      actions: {
        upload: !blocked && ['open', 'waiting', 'ready'].includes(key),
        update: !blocked && ['changed', 'batched'].includes(key),
        pictures: !blocked && due,
        again,
        retry: !blocked && ['failed', 'stopped'].includes(key)
      },
      old: (entry?.old || []).map(x => ({
        name: x.displayName || x.name,
        when: x.uploadedAt ? t('uploaded {date}', { date: dateLabel(x.uploadedAt) }) : '',
        reason: OLD_REASONS[x.reason] || ''
      }))
    });
  }
  return view;
}

/**
 * Where a section's source files are in the vault, from its top: the folder the section's latest
 * saved lecture is in, then `_notebook/<NN Section>.md`, one per part (vault.js writeSources).
 *
 * @param {object} section A section of courseUploads().
 * @param {string} vaultId The connected vault's id.
 * @param {number} [parts] How many parts the source has.
 * @returns {string[]} The paths; empty when none of its lectures is saved in this vault in that
 *   layout.
 */
export function sectionFiles(section, vaultId, parts = 1) {
  const latest = (section?.entries || [])
    .map(e => e.lecture)
    .filter(s => s?.savedPath && s.savedRoot && s.savedVaultId === vaultId)
    .reduce((a, b) => (!a || String(b.updated) > String(a.updated) ? b : a), null);
  if (!latest) return [];
  return Array.from(
    { length: Math.max(1, parts) },
    (_x, i) => `${latest.savedRoot}/${COURSE_FILES.notebook}/${sourceFileName(section, i + 1)}`
  );
}

/**
 * The open lecture's section: the one listing it, else the one with its section number.
 *
 * @param {object|null} state courseUploads().
 * @param {import('../shared/types.js').Lesson|null} lecture The open lecture.
 * @returns {object|null} The section.
 */
export function sectionOfLecture(state, lecture) {
  if (!state || !lecture) return null;
  return (
    state.sections.find(x => x.entries.some(e => e.lecture?.id === lecture.id)) ||
    state.sections.find(x => x.number === lecturePlace(lecture).sectionNumber) ||
    null
  );
}

/**
 * The Notes header's line for the open lecture's section, such as "Gemini Notebook: 04 Middleware ·
 * Active", "· Waiting for 02 Run" or "· Upload off".
 *
 * @param {object} view uploadPanelView().
 * @param {{ number: number, title: string }|null} section The lecture's section.
 * @returns {{ number: number, key: string, text: string, help: string }|null} Null when there is
 *   nothing to say: no section known, or a section without notes while upload is on.
 */
export function notebookHeader(view, section) {
  if (!view || !section) return null;
  const shown = view.sections.find(x => x.number === section.number),
    name = shown?.title || section.title;
  let state, help;
  if (!view.on) [state, help] = [HEADER_TEXT.off, UPLOAD_TEXT.off];
  else if (view.paused && !shown) [state, help] = [HEADER_TEXT.paused, view.notice];
  else if (!view.connected && !view.paused)
    [state, help] = [HEADER_TEXT.notConnected, UPLOAD_TEXT.notConnected];
  else if (!shown) return null;
  else if (shown.key === 'waiting' && shown.holding.length) {
    const [first, ...rest] = shown.holding,
      lecture = shown.lectures.find(l => l.name === first);
    state = HEADER_TEXT.waitingFor(first, rest.length);
    help = `${shown.help} ${first}: ${lecture?.why || lecture?.label || ''}`.trim();
  } else [state, help] = [shown.label, shown.help];
  return {
    number: section.number,
    key: !view.on ? 'off' : shown?.key || (view.paused ? 'paused' : 'notConnected'),
    text: `${HEADER_TEXT.prefix}: ${name} · ${state}`,
    help: `${help} ${HEADER_TEXT.open}`
  };
}

/**
 * The banner on Notes for an upload that failed, whichever section of the open course it is: a
 * section goes up once you are in the next one, so its own lectures are seldom the open one. It
 * stays until the section is sent. An upload you canceled has none; Course & export lists it.
 *
 * @param {object} view uploadPanelView().
 * @returns {{ number: string, title: string, section: string, text: string, retry: boolean }|null}
 *   Null when no upload failed, or upload is off.
 */
export function uploadBanner(view) {
  const failed = view?.on
      ? view.sections.filter(
          x => x.key === 'stopped' || (x.key === 'failed' && x.error !== UPLOAD_TEXT.stopped)
        )
      : [],
    [first, ...rest] = failed;
  if (!first) return null;
  return {
    number: first.number,
    section: first.title,
    title: BANNER_TEXT.title(titleText(first.title)),
    text: [
      first.error || first.help,
      // Retry can't help before this is put right.
      first.actions.retry ? '' : view.notice,
      rest.length ? BANNER_TEXT.more(rest.length) : ''
    ]
      .filter(Boolean)
      .join(' '),
    retry: first.actions.retry
  };
}

/**
 * While Course & export is hidden and a lecture records, the Notes header's line is worked out at
 * most this often, in milliseconds: each check reads the course's lectures.
 */
const HEADER_EVERY_MS = 4000;

/**
 * Wires the Gemini Notebook part of Course & export.
 *
 * @param {object} api What the study window provides.
 * @param {() => import('../shared/types.js').Lesson|null} api.session The open lesson.
 * @param {() => import('../shared/types.js').Settings} api.settings The saved preferences.
 * @param {(type: string, data?: object) => Promise<*>} api.background Sends the service worker a
 *   message.
 * @param {(command: string, data: object) => Promise<*>} api.engine Sends the capture engine a
 *   command.
 * @param {(text: string, error?: boolean) => void} api.status The status line.
 * @param {() => void} api.preferences Opens Preferences at Gemini Notebook.
 * @param {() => void} api.activity Opens Activity.
 * @param {() => FileSystemDirectoryHandle|null} api.vault The vault folder.
 * @param {() => string} api.vaultId Its id.
 * @param {() => boolean} api.visible Whether Course & export is on screen.
 * @param {(banner: object|null, course?: object) => void} api.banner Shows the banner on Notes for
 *   a failed upload, or hides it.
 * @param {(line: object|null) => void} api.header Shows the Notes header's line (notebookHeader),
 *   or hides it when null.
 * @returns {{ refresh: (force?: boolean) => Promise<void> }} Redraws when something changed.
 */
export function setupNotebookPanel(api) {
  let signature = '',
    drawn = '',
    computedAt = 0,
    shownId = '',
    google = null,
    googleAt = 0,
    busy = false,
    refocus = null,
    // What the line under the heading says of a section just queued, until that upload is over.
    queuedLine = null;
  // The part of a section to copy next, by course, section and content; the sections whose file
  // is shown, by course and section.
  const nextPart = new Map(),
    showing = new Set();
  const element = (tag, text, className) => {
    const e = document.createElement(tag);
    if (text !== undefined) e.textContent = text;
    if (className) e.className = className;
    return e;
  };
  /**
   * A button that runs one action at a time, then redraws the part.
   *
   * @param {string} text Its words.
   * @param {string} title Its tooltip.
   * @param {() => Promise<*>} action The work; its error is shown.
   * @returns {HTMLButtonElement} The button.
   */
  const button = (text, title, action) => {
    const b = element('button', text);
    b.type = 'button';
    b.title = title;
    b.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      refocus = document.activeElement === b ? focusPlace(b) : null;
      b.disabled = true;
      try {
        await action();
      } catch (error) {
        api.status(error.message, true);
        $('uploadStatus').textContent = error.message;
      } finally {
        busy = false;
        b.disabled = false;
        await refresh(true);
      }
    });
    return b;
  };
  /**
   * A button that changes nothing the list shows, so it isn't redrawn and the focus stays.
   *
   * @param {string} text Its words.
   * @param {string} title Its tooltip.
   * @param {(button: HTMLButtonElement) => *} action The work; its error is shown.
   * @returns {HTMLButtonElement} The button.
   */
  const quiet = (text, title, action) => {
    const b = element('button', text);
    b.type = 'button';
    b.title = title;
    b.addEventListener('click', () =>
      Promise.resolve()
        .then(() => action(b))
        .catch(error => say(error.message, true))
    );
    return b;
  };
  const say = (text, error = false) => {
    $('uploadStatus').textContent = text;
    api.status(text, error);
  };
  /**
   * Redrawing replaces the section rows: notes where the keyboard focus was, to put it back.
   *
   * @param {Element|null} node The focused element.
   * @returns {{ section: string, text: string }|null} The section and the control's words; null
   *   outside the list.
   */
  const focusPlace = node => {
    const li = node?.closest?.('#uploadSections li[data-section]');
    return li ? { section: li.dataset.section, text: node === li ? '' : node.textContent } : null;
  };
  /**
   * Focuses the same control in the redrawn list, or its section.
   *
   * @param {{ section: string, text: string }|null} place From focusPlace.
   */
  function restoreFocus(place) {
    const li =
      place && [...$('uploadSections').children].find(x => x.dataset.section === place.section);
    if (!li) return;
    const same =
      place.text && [...li.querySelectorAll('button, a')].find(x => x.textContent === place.text);
    (same || li).focus({ preventScroll: true });
  }
  $('uploadPreferences').addEventListener('click', () => api.preferences());
  $('uploadSetupPreferences').addEventListener('click', () => api.preferences());

  /**
   * The connection status from the service worker, asked again after 15 seconds.
   *
   * @param {boolean} [force] Ask now.
   * @returns {Promise<object|null>} Null when it could not be read.
   */
  async function googleStatus(force) {
    if (force || Date.now() - googleAt > 15000) {
      googleAt = Date.now();
      try {
        google = await api.background('GOOGLE_STATUS');
      } catch {
        google = null;
      }
    }
    return google;
  }

  /**
   * Queues a section's upload and says what was queued.
   *
   * @param {object} course `platform`, `courseId` and `course`.
   * @param {number} number The section's number.
   * @param {string} title The section's title.
   * @param {'upload'|'update'|'pictures'|'again'|'retry'} kind Which button was chosen.
   */
  async function send(course, number, title, kind) {
    const settings = api.settings();
    const outcome = await uploadSection(db, course, number, {
      settings,
      connected: googleReady(await googleStatus(true)),
      again: kind === 'again'
    });
    await api.background('UPLOAD_KICK').catch(() => {});
    const text =
      outcome === 'none'
        ? UPLOAD_TEXT.nothingNew
        : outcome === 'pictures'
          ? PANEL_TEXT.picturesNow(title)
          : outcome === 'again'
            ? PANEL_TEXT.againNow(title)
            : outcome === 'update' || kind === 'update'
              ? PANEL_TEXT.updateNow(title)
              : PANEL_TEXT.queuedNow(title);
    queuedLine = outcome === 'none' ? null : { course: courseKey(course), number, text };
    $('uploadStatus').textContent = text;
    api.status(text);
  }
  /**
   * Takes away the line about a queued section once its upload is over, or another course is open:
   * the section's own badge says what became of it. A line that came later stays.
   *
   * @param {string} course The open course's key.
   * @param {object[]} sections Its sections, as uploadPanelView gives them.
   */
  function endQueuedLine(course, sections) {
    if (!queuedLine) return;
    const key = sections.find(x => x.number === queuedLine.number)?.key;
    if (course === queuedLine.course && key && !UPLOAD_OVER.has(key)) return;
    if ($('uploadStatus').textContent === queuedLine.text) $('uploadStatus').textContent = '';
    queuedLine = null;
  }

  // The course's upload state, read now.
  const latestState = course => courseUploads(db, course, { settings: api.settings() });
  /**
   * Copies the section as it is now, the same Markdown as its _notebook file. One in several parts
   * copies one part per click, in turn.
   *
   * @param {object} course `platform`, `courseId` and `course`.
   * @param {number} number The section's number.
   * @param {string} title The section's title.
   */
  async function copySource(course, number, title) {
    const sources = await sourcesOf(await latestState(course), number);
    if (!sources.length) return say(PANEL_TEXT.noSource, true);
    const key = [courseKey(course), number, ...sources.map(x => x.hash)].join(' '),
      at = (nextPart.get(key) || 0) % sources.length;
    try {
      await navigator.clipboard.writeText(sources[at].markdown);
    } catch {
      return say(PANEL_TEXT.copyFailed, true);
    }
    nextPart.set(key, at + 1);
    say(
      sources.length === 1
        ? PANEL_TEXT.copied(title)
        : PANEL_TEXT.copiedPart(title, at + 1, sources.length)
    );
  }
  /**
   * Draws Show the _notebook file: each part's path, whether it is there, Open in Obsidian and Copy
   * path.
   *
   * @param {HTMLElement} box Where to draw.
   * @param {object} course `platform`, `courseId` and `course`.
   * @param {number} number The section's number.
   */
  async function drawFile(box, course, number) {
    const state = await latestState(course),
      section = state.sections.find(x => x.number === number),
      sources = await sourcesOf(state, number),
      vault = api.vault(),
      paths = vault ? sectionFiles(section, api.vaultId(), sources.length) : [];
    if (!paths.length) {
      box.replaceChildren(element('p', vault ? PANEL_TEXT.notSaved : PANEL_TEXT.noVault, 'help'));
      return;
    }
    const readable = (await permissionState(vault)) === 'granted',
      rows = [];
    for (const path of paths) {
      const there = readable && (await vaultFileExists(vault, path)),
        actions = element('div', undefined, 'actions');
      if (there) {
        const link = element('a', PANEL_TEXT.openObsidian, 'button-link');
        link.href = obsidianLink(vault.name, path);
        link.title = PANEL_TEXT.openObsidianHelp;
        actions.append(link);
      }
      actions.append(
        quiet(PANEL_TEXT.copyPath, PANEL_TEXT.copyPathHelp, async () => {
          try {
            await navigator.clipboard.writeText(path);
          } catch {
            return say(PANEL_TEXT.copyFailed, true);
          }
          say(PANEL_TEXT.pathCopied);
        })
      );
      rows.push(
        element('code', path),
        element(
          'p',
          !readable
            ? PANEL_TEXT.fileUnchecked
            : there
              ? PANEL_TEXT.fileThere
              : PANEL_TEXT.fileMissing,
          'help'
        ),
        actions
      );
    }
    box.replaceChildren(...rows);
  }

  /**
   * Runs a lecture's button (LECTURE_ACTIONS).
   *
   * @param {{ id: string, name: string, action: string }} l The lecture's row.
   */
  async function act(l) {
    if (l.action === 'review') return api.activity();
    if (l.action === 'retry') {
      await api.engine('retry', { lectureId: l.id });
      api.status(PANEL_TEXT.retried(l.name));
    } else if (l.action === 'generate') {
      await api.engine('generate', { sessionId: l.id });
      api.status(PANEL_TEXT.drafting(l.name));
    }
  }

  /**
   * Draws the view and puts the focus back.
   *
   * @param {object} view uploadPanelView().
   * @param {object} course `platform`, `courseId` and `course`.
   */
  function draw(view, course) {
    endQueuedLine(courseKey(course), view.sections);
    const place = focusPlace(document.activeElement) || refocus;
    refocus = null;
    $('uploadNotice').hidden = !view.notice;
    if ($('uploadNoticeText').textContent !== view.notice)
      $('uploadNoticeText').textContent = view.notice;
    $('uploadSummary').textContent = view.summary;
    $('uploadSummary').hidden = !view.summary;
    $('openNotebook').href = view.link.href;
    $('openNotebook').title = view.link.title;
    const list = $('uploadSections');
    list.replaceChildren();
    for (const x of view.sections) {
      const item = element('li', undefined, 'upload-section');
      item.dataset.section = x.number;
      item.dataset.state = x.key;
      item.tabIndex = -1;
      // Said when the focus comes back to the section rather than to one of its buttons.
      item.setAttribute('aria-label', x.title);
      const head = element('div', undefined, 'upload-head');
      const state = element('span', x.label, 'badge upload-state');
      state.title = x.help;
      head.append(element('h3', titleText(x.title)), state);
      item.append(head, element('p', x.help, 'help'));
      if (x.steps.length) {
        const steps = element('ol', undefined, 'upload-steps');
        steps.setAttribute('aria-label', PANEL_TEXT.steps);
        for (const step of x.steps) {
          const li = element('li', step.label, step.done ? 'done' : step.current ? 'current' : '');
          if (step.current) li.setAttribute('aria-current', 'step');
          steps.append(li);
        }
        item.append(steps);
      }
      if (x.error) item.append(element('p', x.error, 'notice upload-error'));
      if (x.pictures) item.append(element('p', x.pictures, 'help upload-pictures'));
      const lectures = element('ul', undefined, 'upload-lectures');
      for (const l of x.lectures) {
        const row = element('li', l.name),
          status = element('span', l.status, 'upload-lecture-status');
        status.title = l.help;
        row.dataset.reason = l.reason;
        row.append(' · ', status);
        if (l.why) {
          const why = element('p', l.why, 'help upload-reason');
          if (l.action) {
            const doing = LECTURE_ACTIONS[l.action];
            why.append(
              ' ',
              button(doing.label, doing.help, () => act(l))
            );
          }
          row.append(why);
        }
        lectures.append(row);
      }
      item.append(lectures);
      const actions = element('div', undefined, 'actions'),
        file = element('div', undefined, 'upload-file'),
        fileKey = `${courseKey(course)} ${x.number}`;
      file.id = `uploadFile-${x.number}`;
      file.hidden = !showing.has(fileKey);
      const show = quiet(t('Show the _notebook file'), PANEL_TEXT.file, async b => {
        const open = !showing.delete(fileKey);
        if (open) showing.add(fileKey);
        if (open) await drawFile(file, course, x.number);
        file.hidden = !open;
        b.setAttribute('aria-expanded', String(open));
      });
      show.setAttribute('aria-expanded', String(!file.hidden));
      show.setAttribute('aria-controls', file.id);
      if (!file.hidden) void drawFile(file, course, x.number).catch(() => {});
      actions.append(
        quiet(t('Copy section source'), PANEL_TEXT.copy, () =>
          copySource(course, x.number, x.title)
        ),
        show
      );
      if (x.notebook) {
        const link = element('a', PANEL_TEXT.open, 'button-link');
        link.href = x.notebook.href;
        link.title = x.notebook.title;
        link.target = '_blank';
        link.rel = 'noopener';
        actions.append(link);
      }
      if (x.actions.upload)
        actions.append(
          button(t('Upload now'), PANEL_TEXT.upload, () =>
            send(course, x.number, x.title, 'upload')
          )
        );
      if (x.actions.update)
        actions.append(
          button(t('Upload update'), PANEL_TEXT.update, () =>
            send(course, x.number, x.title, 'update')
          )
        );
      if (x.actions.pictures)
        actions.append(
          button(t('Upload with screenshots'), PANEL_TEXT.pictures, () =>
            send(course, x.number, x.title, 'pictures')
          )
        );
      if (x.actions.again)
        actions.append(
          button(t('Upload again'), PANEL_TEXT.again, () =>
            send(course, x.number, x.title, 'again')
          )
        );
      if (x.actions.retry)
        actions.append(
          button(t('Retry'), PANEL_TEXT.retry, () => send(course, x.number, x.title, 'retry'))
        );
      item.append(actions, file);
      if (x.old.length) {
        const old = element('div', undefined, 'upload-old');
        old.append(element('p', PANEL_TEXT.old, 'help'));
        const names = element('ul');
        for (const o of x.old)
          names.append(
            element(
              'li',
              `“${o.name}”${[o.when, o.reason].filter(Boolean).length ? ` (${[o.when, o.reason].filter(Boolean).join(', ')})` : ''}`
            )
          );
        old.append(names);
        item.append(old);
      }
      list.append(item);
    }
    $('uploadMore').textContent = view.more ? PANEL_TEXT.more(view.more) : '';
    $('uploadMore').hidden = !view.more;
    restoreFocus(place);
  }
  /**
   * Draws the optional steps: hidden once all are done, otherwise open or closed as they were left.
   *
   * @param {object} setup readSetup().
   */
  function drawSetup(setup) {
    $('uploadSetup').hidden = setup.ready;
    $('uploadSetupCount').textContent = setup.summary;
    drawSteps($('uploadSteps'), setup);
  }

  /**
   * Redraws when anything it shows may have changed: the course, the settings, the Google
   * connection, the upload records and tasks, or the course's lectures and their note tasks. The
   * Notes header's line follows the same view; while Course & export is hidden only that line is
   * worked out, at most every HEADER_EVERY_MS.
   *
   * @param {boolean} [force] Redraw whatever changed or not.
   */
  async function refresh(force = false) {
    const visible = api.visible(),
      s = api.session();
    if (!s?.platform || !s.courseId || s.platform === 'local') {
      signature = drawn = '';
      shownId = '';
      api.header(null);
      api.banner(null);
      $('uploadSections').replaceChildren();
      $('uploadSummary').textContent = PANEL_TEXT.noLesson;
      $('uploadSummary').hidden = false;
      $('uploadIntro').hidden = true;
      $('uploadSetup').hidden = true;
      $('uploadNotice').hidden = true;
      $('uploadMore').hidden = true;
      return;
    }
    const course = { platform: s.platform, courseId: s.courseId, course: s.course },
      key = courseKey(course),
      settings = api.settings();
    const [record, jobs, index, pause] = await Promise.all([
      db.getUploads(key),
      db.jobs(),
      db.sessions(),
      db.get(UPLOAD_PAUSE)
    ]);
    const status = await googleStatus(force);
    const setup = visible ? await readSetup(db, settings, status) : null;
    const lectures = index.filter(e => e.platform === s.platform && e.courseId === s.courseId),
      ids = new Set(lectures.map(e => e.id));
    const next = JSON.stringify([
      key,
      s.id,
      visible,
      settings.notebookUpload,
      settings.uploadUpdates,
      settings.notebookPictures,
      googleReady(status),
      setup?.steps.map(x => x.help),
      api.vaultId(),
      pause,
      record?.updated,
      jobs
        .filter(j => j.courseKey === key || ids.has(j.sessionId))
        .map(j => [j.id, j.state, j.error, batchWaiting(j), j.payload?.sources?.map(x => x.hash)]),
      lectures.map(e => [e.id, e.updated])
    ]);
    if (!force && next === signature) return;
    // Another lecture opened: its line at once.
    if (!force && !visible && s.id === shownId && Date.now() - computedAt < HEADER_EVERY_MS) return;
    signature = next;
    computedAt = Date.now();
    shownId = s.id;
    const state = await courseUploads(db, course, { settings }),
      open = sectionOfLecture(state, s);
    // Sections uploaded and marked active: are their notes still what was uploaded? Hidden, only
    // the open lecture's section is asked.
    const changed = {},
      pictures = {};
    for (const [number, entry] of Object.entries(state.record?.sections || {}))
      if (entry.state === 'active' && entry.uploadedAt && (visible || number === open?.number)) {
        const sources = await sourcesOf(state, number, settings);
        changed[number] = !sameSources(entry, sources);
        pictures[number] = picturesDue(entry, sources);
      }
    const view = uploadPanelView({ state, changed, pictures, settings, google: status, pause });
    api.header(notebookHeader(view, open));
    api.banner(uploadBanner(view), course);
    if (visible) {
      $('uploadIntro').hidden = false;
      drawSetup(setup);
      // The same view again (the lecture was only saved): what is on screen stays as it is, for
      // whoever is on it with a keyboard. A shown file is read again.
      const now = JSON.stringify([key, view]);
      if (force || showing.size || now !== drawn) draw(view, course);
      drawn = now;
    }
  }
  return {
    refresh,
    /**
     * Sends a failed section again, as Retry in its row does.
     *
     * @param {object} course `platform`, `courseId` and `course`.
     * @param {string} number The section's number.
     * @param {string} title The section's title.
     */
    retry: async (course, number, title) => {
      await send(course, number, title, 'retry');
      await refresh(true);
    }
  };
}

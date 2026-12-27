/**
 * @file The study window and the docked side panel (`workbench.html`, loaded by `bootstrap.js`):
 * connecting a lesson, recording controls, the notes and their inline editor, Your thoughts, the
 * library, Activity, Preferences, the vault connection and export. It hands recording to the engine
 * in the offscreen document; notes are written by the service worker, never from this page.
 *
 * Two rules to keep:
 * - Several windows may be open at once: a preferences save sends only what changed, and a part of
 *   the notes open for editing is locked on the lesson.
 * - `session` is the lesson on screen and can move to the next lecture while the learner types, so
 *   Your thoughts and the editor remember their own lesson.
 */
import {
  platformOf,
  lessonIdentity,
  newIdentity,
  sameLesson,
  courseTitle,
  timestamp,
  playerLink,
  markdownUrl,
  addCue,
  parseVtt,
  validateResult,
  renderLesson,
  safeName,
  coverageOf,
  noteCoverageText,
  screenshotCoverageText,
  startingTitle,
  lessonOrder,
  splitCourse,
  hasNotes,
  noteScreenshots,
  OWN_FRAMES
} from '../notes/core.js';
import {
  get,
  put,
  getAsset,
  sessions,
  saveSession,
  findLesson,
  findElsewhere,
  courseSessions,
  courseOutline,
  jobs,
  ledgerRows,
  deleteJob,
  updateJob,
  queueSave,
  searchIndex,
  updateSessionResult,
  allUploads,
  takeCourseNames
} from '../library/db.js';
import { requeuedJob } from '../shared/jobs.js';
import { captureReport, courseCaptureReport } from '../capture/capture-report.js';
import { structureKey } from '../library/structure.js';
import {
  readSettings,
  saveChanges,
  replaceSettings,
  onSettingsChanged
} from '../shared/settings-store.js';
import {
  applyChanges,
  changesBetween,
  hasChanges,
  importedSettings
} from '../shared/settings-save.js';
import {
  PERMISSION_NOT_GIVEN,
  PERMISSION_TIP,
  isPermissionFailure,
  isVaultMissing,
  pickerMessage,
  reconnectBanner,
  reconnectErrorMessage,
  shownError
} from '../library/vault-connect.js';
import { courseFacts, courseSections, importedOutline } from '../library/course-index.js';
import { ankiFile, sectionCards } from '../notes/flashcards.js';
import { setupHub } from './hub.js';
import { setupGuidance } from './guidance.js';
import { noteError } from './diagnostics-panel.js';
import { setupCourses } from './courses-panel.js';
import { setupProviderSettings } from './provider-settings.js';
import { setupNotebookSettings } from './notebook-settings.js';
import { setupNotebookPanel } from './notebook-panel.js';
import { readSetup } from '../notebook/notebook-setup.js';
import { setupRedraft } from './redraft-dialog.js';
import { keyStatus } from '../shared/keys.js';
import { aiNotesOn, noteParts } from '../shared/settings.js';
import { costLine, estimateHourly, ledgerHourly } from '../ai/note-cost.js';
import { TRANSCRIBE_TEXT } from '../capture/transcription.js';
import { RESUME_TEXT } from '../capture/resume.js';
import { SNIP_TEXT, notesCurrent } from '../capture/live.js';
import { mergeGenerated, placeImages, validateGenerated } from '../ai/inference.js';
import { codePart } from '../notes/code-part.js';
import {
  searchChunks,
  inScope,
  effectiveSettings,
  startSettings,
  sourceLink,
  courseKey
} from '../library/knowledge.js';
import {
  LOCK_RULES,
  aiView,
  libraryGroups,
  liveLock,
  mergeCaptions,
  jobLabel,
  sectionKey
} from '../library/study.js';
import {
  lineDirection,
  proseDirection,
  renderLine,
  renderMarkdown,
  titleText
} from '../notes/markdown.js';
import { openMoment, seekRequest, seekable } from '../notes/note-links.js';
import { draftSectionIds } from '../ai/hybrid.js';
import { CLEANUP_MARK } from '../ai/cleanup.js';
import { lectrailSelf, trustedSender } from '../shared/senders.js';
import { jobBanner, lectureSpend, needsAttention, nextUpdate } from './notes-status.js';
import { hasCode, sectionHasCode, sectionMarkdown } from '../notes/note-reading.js';
import {
  ensurePermission,
  permissionState,
  lostImagesLine,
  unprintedImagesLine,
  savedFile,
  courseMarkdown,
  courseHtml,
  courseReport
} from '../library/vault.js';
import { t, tn } from '../shared/i18n.js';
import {
  dropDraft,
  keepDraft,
  openThoughts,
  retainThoughts,
  saveThoughts
} from '../notes/thoughts.js';
import { showSupport } from './support.js';
import { platformName } from '../library/course-dashboard.js';

/**
 * The element of `workbench.html` with this id.
 *
 * @param {string} id Element id.
 * @returns {HTMLElement|null} The element.
 */
const $ = id => document.getElementById(id);
let hub, ai, notebook, uploadsPanel, courses, guidance;
let settings = await readSettings(),
  vault = await get('vault');
let vaultId = (await get('vault-id')) || crypto.randomUUID();
await put('vault-id', vaultId);
let tabId = Number(new URL(location.href).searchParams.get('tab')) || null;
// In the side panel beside the lesson, or in the study window (background.js Layout).
const docked = new URL(location.href).searchParams.has('docked');
let session,
  running = false,
  polling = false,
  unstoredState = null,
  listSignature = '',
  lastMessage = '',
  viewedId = '',
  renderedFingerprint = '',
  renderedFrameCount = -1,
  // Counts the draws of the evidence images, so that only the latest is placed.
  frameDraws = 0;
const objectUrls = new Map();
// Start waits until the window has connected its lesson (`detect`), first at start-up: until then
// the form holds neither the section nor the number. It waits at most CONNECT_WAIT_MS.
const CONNECT_WAIT_MS = 5000,
  // A course page can take its player away for a moment while it loads: Start looks again so long.
  PLAYER_WAIT_MS = 4000,
  opened = Promise.withResolvers();
let connecting = opened.promise;
let actionsActive = 0,
  draftWrites = Promise.resolve(),
  exportBundle,
  awaitingNewLesson = false,
  // Goes up when the learner opens a lesson, at the click and once it is loaded. What was asked for
  // before that (the connected tab's answer) no longer changes the view.
  lessonOpens = 0,
  // Goes up when a tab panel is shown, so one the learner picks while a lesson loads stays.
  viewsShown = 0,
  // Whether a lesson was being recorded at any time since the window opened: it is the one shown,
  // and pausing it doesn't connect the tab's in its place.
  sawRecording = false,
  // The lecture title the form was filled with when the lesson was connected (startingTitle).
  detectedLesson = '',
  // The order detection proposed, and whether it is provisional (core.js lessonOrder).
  detectedOrder = { order: 0, provisional: false },
  // The transcription fallback's state from the engine (transcription.js): the button is
  // offered, or audio is being transcribed.
  transcription = null,
  // Recording resumed after a restart from captions alone, until a click on the toolbar icon on
  // the lesson tab lets Chrome capture it again (resume.js).
  needsCapture = false;
let reviewedResponse;
// The lesson the engine is recording now, if any: a recording lecture can't be redrafted.
let recordingId = '',
  redraft;
// Inline editing (Edit notes): whether the Edit buttons show, and the one open editor, if any:
// { sessionId, key, token, before, form, heading, body, status, timer, busy }.
let editMode = false,
  editor = null;
// The summary's key among the parts that can be edited; a section's is sectionKey().
const SUMMARY_KEY = ':summary';
const initialEmpty = $('preview').cloneNode(true);
// Words stored in English and shown in the interface's language: why a screenshot was taken
// (engine.js), and the captions core.js noteScreenshots gives the learner's own captures.
// English only: the keys are the words as stored.
const REASONS = {
  [OWN_FRAMES.manual]: t('Manual capture'),
  [OWN_FRAMES.snip]: t('Region snip'),
  'Visual change candidate': t('Screen changed')
};
// English only: the keys are the captions as core.js writes them.
const OWN_CAPTIONS = { 'My screenshot': t('My screenshot'), 'My snip': t('My snip') };
/**
 * A note image's caption as shown: the fixed captions of the learner's own captures are translated.
 *
 * @param {{ own?: boolean, caption: string }} image One of `noteScreenshots`.
 * @returns {string} The caption.
 */
const shownCaption = image => (image.own && OWN_CAPTIONS[image.caption]) || image.caption;
/**
 * The lecture's number as the lesson line shows it.
 *
 * @param {number|string} order The lecture's place in the course, from 1.
 * @returns {string} The label in the interface's language.
 */
const lessonNumber = order => t('Lesson {order}', { order });
/**
 * Shows a message in the status line, and in the open dialog that would hide it. An error is also
 * kept for the diagnostics report.
 *
 * @param {string} text The message, already translated.
 * @param {boolean} [error=false] Whether it reports a failure.
 */
const status = (text, error = false) => {
  $('status').textContent = text;
  $('status').classList.toggle('error', error);
  if (error) noteError(text);
  if ($('preferencesDialog').open) $('preferencesStatus').textContent = text;
  if ($('exportDialog').open && error) $('exportWarnings').textContent = text;
  if ($('responseDialog').open && error) $('responseStatus').textContent = text;
};
/**
 * Shows what the recorder says, once for each new line.
 *
 * @param {{ message?: string, error?: boolean }|null|undefined} record The engine's state record.
 */
function showRecorderLine(record) {
  if (!record?.message || record.message === lastMessage) return;
  lastMessage = record.message;
  status(record.message, record.error);
}
/**
 * Wraps an event handler. A pressed button stays disabled until the action ends, a second press
 * is ignored, an error goes to the status line, and `poll` waits while the action runs.
 *
 * @param {(e?: Event) => unknown} action The handler; it may be async.
 * @returns {(e?: Event) => Promise<void>} The wrapped handler, which never rejects for the
 * action's errors.
 */
const attempt = action => async e => {
  const button = e?.currentTarget?.tagName === 'BUTTON' ? e.currentTarget : null;
  if (button?.dataset.busy) return;
  if (button) {
    button.dataset.busy = 'true';
    button.disabled = true;
  }
  actionsActive++;
  try {
    await action(e);
  } catch (error) {
    status(shownError(error.message), true);
  } finally {
    actionsActive--;
    if (button) {
      delete button.dataset.busy;
      button.disabled = false;
    }
    buttons();
  }
};
/**
 * The open lesson, for an action that needs one.
 *
 * @returns {import('../shared/types.js').Lesson} The lesson on screen.
 * @throws {Error} When no lesson is open.
 */
const requireSession = () => {
  if (!session) throw Error(t('Start or open a lesson first.'));
  return session;
};
/**
 * Sends a request to the service worker and returns its answer.
 *
 * @param {string} type The message type, such as `SAMPLE` or `ENGINE`.
 * @param {object} [data] Fields sent with it.
 * @returns {Promise<unknown>} The reply's `value`.
 * @throws {Error} When the reply or its value carries an error.
 */
async function background(type, data = {}) {
  const reply = await chrome.runtime.sendMessage({ target: 'background', type, ...data });
  if (reply?.error || reply?.value?.error) throw Error(reply.error || reply.value.error);
  return reply?.value;
}
/**
 * Sends a command to the engine in the offscreen document, about the open lesson unless `data`
 * names another.
 *
 * @param {string} command Such as `start`, `pause` or `capture`.
 * @param {object} [data] Fields sent with it; `sessionId` replaces the open lesson's id.
 * @returns {Promise<unknown>} The engine's answer.
 * @throws {Error} When the engine reports an error.
 */
const engine = (command, data = {}) =>
  background('ENGINE', { command, sessionId: session?.id, ...data });
/**
 * Downloads a file made in the page.
 *
 * @param {Blob|string} content What the file holds.
 * @param {string} name The wanted file name with its extension; it is made safe and shortened.
 * @param {string} [type='text/plain'] MIME type, used when `content` is not a Blob.
 */
function download(content, name, type = 'text/plain') {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const url = URL.createObjectURL(blob),
    a = document.createElement('a');
  const extension = name.match(/\.[a-z0-9]+$/i)?.[0] || '';
  a.href = url;
  a.download =
    safeName(name.slice(0, extension ? -extension.length : undefined), 'Untitled', 180) + extension;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 20000);
}
// What the form held when it was last filled from the stored settings. A save sends only what
// differs from it (settings-save.js), so a window with an older copy cannot undo a change
// saved in another window.
let baseline;
/** Puts the stored settings into the Preferences form. The AI notes section has its own `load`. */
function fillForm() {
  for (const [key, value] of Object.entries(settings)) {
    const control = $('settings').elements.namedItem(key);
    if (!control) continue;
    if (control.type === 'checkbox') control.checked = value;
    else control.value = value;
  }
  for (const c of document.querySelectorAll('[name=platform]'))
    c.checked = settings.platforms.includes(c.value);
  showNoteMode(settings.noteMode);
}
// The stored subject and course profiles, and the lesson they were last read for.
let profiles = {},
  profilesFor = '';
/**
 * Whether AI notes are on for the open lesson. Its subject's and course's profiles may override the
 * global mode (`effectiveSettings`). The profiles are cached and reloaded when the lesson changes
 * or a profile is saved, so the Generate button and the hints stay in step with the engine.
 *
 * @returns {boolean} True when notes are written for this lesson. Until the reload ends, the
 * profiles read before are used.
 */
function lessonNotesOn() {
  const key = session ? `${session.platform}:${session.courseId}:${session.subject || ''}` : '';
  if (key !== profilesFor) {
    profilesFor = key;
    void reloadProfiles();
  }
  return aiNotesOn(effectiveSettings(settings, session, profiles));
}
/**
 * The settings a lesson's note is drawn with: its profiles decide which optional parts (key terms,
 * review questions, needs verification) it shows, as in the vault note.
 *
 * @param {import('../shared/types.js').Lesson|null|undefined} lesson The lesson.
 * @returns {import('../shared/types.js').Settings} The preferences with its profiles applied.
 */
const lessonSettings = lesson => effectiveSettings(settings, lesson, profiles);
/**
 * Reads the subject and course profiles again and redraws the labels.
 *
 * @returns {Promise<void>}
 */
async function reloadProfiles() {
  profiles = (await get('profiles')) || {};
  showSettings();
}
// A saved profile may turn a note part on or off: draw the notes again.
window.addEventListener(
  'lectrail-profiles',
  () =>
    void reloadProfiles()
      .then(() => session && render())
      .catch(() => {})
);
/**
 * Writes the line under Study notes about the vault: whether one is connected and, with a lesson
 * open, whether its note is in it as it stands here.
 */
function showVaultLine() {
  let line;
  if (!session)
    line = vault ? t('Ready to save into {name}', { name: vault.name }) : t('Vault not connected');
  else if (!vault) line = t('Connect a vault to save to Obsidian');
  else if (!hasNotes(session) || session.savedVaultId !== vaultId || !session.savedMarkdown)
    line = t('Not saved to vault yet');
  else if (session.savedMarkdown === renderLesson(session, lessonSettings(session)))
    line = t('Saved in {name}', { name: vault.name });
  else line = t('Local changes not saved to vault yet');
  $('vaultState').textContent = line;
}
/**
 * Empties the page of the lesson it showed: notes, thoughts, captions, screenshots, and the lines
 * about them. Called with no lesson open, after another one is connected or the open one is moved
 * to the Trash.
 */
function showNoLesson() {
  $('preview').replaceChildren(...initialEmpty.cloneNode(true).childNodes);
  emptyThoughts();
  $('frames').replaceChildren();
  $('counts').textContent = t('0 captions · 0 images');
  $('evidenceCount').textContent = '0';
  $('coverage').textContent = t('Coverage has not been measured yet.');
  $('transcript').textContent = t('Caption or audio evidence will appear here.');
  $('localState').textContent = t('No lesson saved yet');
  showVaultLine();
}
/**
 * Redraws the labels and buttons that follow the saved settings. Called whenever they change, in
 * this window or another, so the label under Study notes is never out of date.
 */
function showSettings() {
  const provider = settings.provider === 'openai' ? 'OpenAI' : 'Claude';
  $('vaultName').textContent = vault ? vault.name : t('Local storage only');
  $('chooseVault').textContent = vault ? t('Change vault') : t('Connect vault');
  $('setupVault').textContent = vault
    ? t('Connected: {name}', { name: vault.name })
    : t('Keep your notes');
  $('setupVaultText').textContent = vault
    ? t('Your notes stay on this device, and their files go to this folder.')
    : t(
        'Notes stay on this device. Connect a vault to save into Obsidian too. When your browser asks, choose “Allow on every visit” so Lectrail does not have to ask again.'
      );
  $('setupChooseVault').textContent = vault ? t('Change vault') : t('Connect Obsidian');
  showVaultLine();
  const notesOn = lessonNotesOn(),
    // The lesson's own mode (a course profile can set it), named as Preferences names it.
    mode = { hybrid: t('Hybrid'), interval: t('Interval') }[
      effectiveSettings(settings, session, profiles).noteMode
    ];
  $('setupEngine').textContent = notesOn ? t('AI notes selected') : t('Live capture ready');
  $('engineLabel').textContent = notesOn
    ? t('{mode} AI notes with {provider}', { mode: mode || t('Real-time'), provider })
    : t('Capture only · AI notes off');
  $('generate').hidden = !notesOn;
  void refreshAiAvailability().catch(() => {});
  buttons();
}
/**
 * Fills Preferences from the stored settings, drops any warning about unsaved changes, and
 * remembers what the form holds as the baseline a save is compared with.
 */
function loadForm() {
  $('unsavedWarning').hidden = true;
  fillForm();
  ai?.load();
  baseline = currentValues();
  // The AI section's models are in the form only now, and the cost line reads them.
  showNoteCost();
  notebook?.load();
  showSettings();
}
// One line per note mode: what it does and when to pick it.
const NOTE_MODE_HELP = {
  off: t(
    'Off: captions and screenshots only, and no AI is called. Pick it to record and write your own notes.'
  ),
  realtime: t(
    'Real-time: the AI drafts notes while you watch, within seconds. Pick it to see notes as the lecture plays.'
  ),
  hybrid: t(
    'Hybrid: real-time drafts, then the AI tidies each stretch into clean notes every few minutes. Pick it for live notes that cost less on long lectures.'
  ),
  interval: t(
    'Interval: one set of notes every few minutes, with no drafts between. Pick it for slow, lecture-style courses and the lowest cost.'
  )
};
/**
 * Shows the Preferences rows that belong to a note mode, with its one-line description and cost.
 *
 * @param {'off'|'realtime'|'hybrid'|'interval'} mode The mode chosen in the form.
 */
function showNoteMode(mode) {
  $('automaticSettings').hidden = mode === 'off';
  $('captureSettings').hidden = mode !== 'off';
  $('noteModeHelp').textContent = NOTE_MODE_HELP[mode] || '';
  $('noteIntervalRow').hidden = mode !== 'hybrid' && mode !== 'interval';
  showNoteCost();
}
// The usage record and the lessons, as they were when Preferences opened.
let usage = { rows: [], lessons: [] };
/**
 * Reads what notes have really cost so far, and says it in the cost line.
 *
 * @returns {Promise<void>}
 */
async function readUsage() {
  const [rows, lessons] = await Promise.all([ledgerRows(), sessions()]);
  usage = { rows, lessons };
  showNoteCost();
}
/**
 * Writes what an hour of video costs with the choices as Preferences shows them, before they are
 * saved: it counts what a save would store. When a save would be refused, the line says why, in the
 * same words.
 */
function showNoteCost() {
  // The form is not filled yet.
  if (!baseline) return;
  let line;
  // The limits of the main form's own fields: the browser checks them before it lets a save start.
  const refused = [...$('settings').elements].find(c => c.willValidate && !c.validity.valid);
  if (refused) {
    const field = refused.closest('label').firstChild.textContent.trim();
    line = `${field}: ${refused.validationMessage}`;
  } else
    try {
      const chosen = applyChanges(settings, changesBetween(baseline, currentValues())),
        { noteMode: mode, provider } = chosen;
      line = costLine({
        estimate: estimateHourly(chosen, { live: true }),
        saved: estimateHourly(settings, { live: true }),
        ledger: ledgerHourly(usage.rows, usage.lessons, { mode, provider })
      });
    } catch (error) {
      line = error.message;
    }
  // Written only when it changed, so a screen reader doesn't say it again at every click.
  if ($('noteCost').textContent !== line) $('noteCost').textContent = line;
}
/**
 * Enables the tutor and search by meaning by the keys saved, whatever the note mode: they run only
 * when asked for. The tutor uses the selected provider. Search uses OpenAI embeddings when an
 * OpenAI key is saved, otherwise Claude ranks the closest keyword matches.
 *
 * @returns {Promise<void>}
 */
async function refreshAiAvailability() {
  const keys = await keyStatus(),
    name = settings.provider === 'openai' ? 'OpenAI' : 'Claude';
  $('askTutor').disabled = !keys[settings.provider];
  $('tutorAvailability').textContent = keys[settings.provider]
    ? t('Uses {name}.', { name })
    : t(
        'AI tutoring needs a {name} API key. Your saved answers and review queue remain available.',
        {
          name
        }
      );
  $('semanticSearch').disabled = !keys.openai && !keys.claude;
  if ($('semanticSearch').disabled) $('semanticSearch').checked = false;
  $('semanticHint').textContent = keys.openai
    ? t('Uses OpenAI embeddings.')
    : keys.claude
      ? t('Claude ranks the closest keyword matches.')
      : t('Full-text search works locally. Search by meaning needs a Claude or OpenAI key.');
}
/**
 * The main Preferences form as it stands now. API keys are not in it: they have their own fields
 * and buttons (provider-settings.js) and never pass through a form.
 *
 * @returns {object} Settings values by name, with `platforms` as a list and each checkbox as a
 * boolean.
 */
function formValues() {
  const data = new FormData($('settings')),
    values = Object.fromEntries(data);
  delete values.platform;
  return {
    ...values,
    platforms: data.getAll('platform'),
    autoSave: data.has('autoSave'),
    saveTranscripts: data.has('saveTranscripts'),
    evidenceLines: data.has('evidenceLines'),
    flashcardDecks: data.has('flashcardDecks'),
    cleanupPass: data.has('cleanupPass'),
    codeEscalation: data.has('codeEscalation'),
    notebookUpload: data.has('notebookUpload'),
    notebookPictures: data.has('notebookPictures'),
    autoAdvance: data.has('autoAdvance'),
    audio: data.has('audio')
  };
}
/**
 * Everything Preferences shows now, in the shape `changesBetween` compares.
 *
 * @returns {{ form: object, ai: object }} The main form and the AI notes section.
 */
const currentValues = () => ({ form: formValues(), ai: ai.readValues() });
/**
 * Whether Preferences holds changes that are not saved. A typed API key doesn't count.
 *
 * @returns {boolean} True when a save would change something.
 */
const unsavedChanges = () => hasChanges(changesBetween(baseline, currentValues()));
/**
 * Sets which lesson controls show and can be used, and the recording labels, from the open lesson,
 * the recording state and the connected tab.
 */
function buttons() {
  for (const id of ['course', 'lesson', 'module', 'order', 'start', 'detect'])
    $(id).disabled = running;
  $('start').hidden = !!session;
  $('start').disabled = !tabId || running;
  $('pause').hidden = !session || (session.sourceKind && session.sourceKind !== 'video');
  $('pause').disabled = !session || !tabId;
  // The docked panel's one row has room for short labels only; the full label is the button's
  // name for screen readers (it contains the short one) and its tooltip.
  const pauseLabel = running ? t('Pause recording') : t('Resume recording');
  $('pause').textContent = docked ? (running ? t('Pause') : t('Resume')) : pauseLabel;
  if (docked) $('pause').setAttribute('aria-label', pauseLabel);
  $('pause').classList.toggle('primary', !!session);
  $('manual').disabled = !running || needsCapture || settings.screenshots === 'off';
  $('snip').disabled = $('manual').disabled;
  // The one action that brings screenshots back, shown while the lesson on screen records
  // without them.
  $('captureBanner').hidden = !(running && needsCapture && recordingId === session?.id);
  for (const id of ['personalNotes', 'stampNote', 'savePersonal', 'exportCourse', 'exportAnki'])
    $(id).disabled = !session;
  for (const id of ['saveVault', 'downloadNote']) $(id).disabled = !hasNotes(session);
  $('editNotes').disabled = !session?.result;
  redraft?.update();
  $('activityRedraft').disabled = $('redraftNotes').disabled;
  $('editNotes').setAttribute('aria-pressed', String(editMode));
  $('generate').disabled = !session?.cues?.length && !session?.frames?.length;
  $('recordingDot').classList.toggle('recording', running);
  $('rowDot').classList.toggle('recording', running);
  // Docked, Get ready to learn makes room for the notes once a lesson is open: its steps are done.
  $('gettingStarted').hidden = docked && !!session;
  $('connection').textContent = running
    ? needsCapture
      ? RESUME_TEXT.connection
      : t('Recording')
    : session
      ? t('Recording paused')
      : tabId
        ? t('Player connected')
        : t('Connect a lesson');
  const fallback = transcription?.sessionId === session?.id ? transcription : null;
  $('generate').hidden = !lessonNotesOn();
  $('transcribeLecture').hidden = !fallback?.offer;
  $('transcribing').hidden = !fallback?.active;
  $('captureHint').textContent = fallback?.offer
    ? TRANSCRIBE_TEXT.offer
    : running
      ? lessonNotesOn()
        ? t('Notes update as new evidence arrives. Screenshots follow visual changes.')
        : t('Captions and screenshots are recording. Note mode is Off, so no AI notes are written.')
      : t('Recording continues when this window closes. Pause here to stop.');
  for (const button of document.querySelectorAll('button[data-busy]')) button.disabled = true;
}
/**
 * Switches the tab panel on screen.
 *
 * @param {string} name The tab's `data-view`, such as `notes` or `course`.
 * @param {boolean} [focus=false] Move keyboard focus to the tab.
 */
function showView(name, focus = false) {
  viewsShown++;
  for (const tab of document.querySelectorAll('[data-view]')) {
    const active = tab.dataset.view === name;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    $('panel-' + tab.dataset.view).hidden = !active;
    if (active && focus) tab.focus();
  }
  // Course & export shows the course's Gemini Notebook states as they are now.
  if (name === 'course')
    void uploadsPanel?.refresh(true).catch(error => status(error.message, true));
}
/**
 * Opens the Preferences dialog and refreshes its cost line, AI section and Gemini Notebook section.
 * While it is open, leaving the page with unsaved changes asks first.
 */
function openPreferences() {
  $('preferencesStatus').textContent = '';
  if (!$('preferencesDialog').open) $('preferencesDialog').showModal();
  window.addEventListener('beforeunload', warnBeforeLeaving);
  void readUsage().catch(() => {});
  void ai?.refresh();
  void notebook?.refresh();
}
/**
 * The warning shown before Preferences closes with something unsaved.
 *
 * @returns {string} What would be lost and how to keep it, or '' when nothing would be.
 */
function unsavedWarning() {
  const parts = [];
  if (unsavedChanges()) parts.push(t('You have preference changes that are not saved yet.'));
  const keys = ai.typedKeys();
  if (keys.length)
    parts.push(
      keys.length > 1
        ? t('You typed a Claude and an OpenAI key that is not saved. Choose Save key next to it.')
        : keys[0] === 'openai'
          ? t('You typed an OpenAI key that is not saved. Choose Save key next to it.')
          : t('You typed a Claude key that is not saved. Choose Save key next to it.')
    );
  return parts.length
    ? `${parts.join(' ')} ${t('Choose Save preferences to keep your changes, or close without saving to drop them.')}`
    : '';
}
/**
 * Closes Preferences. With changes that are not saved it warns first and keeps the dialog open. A
 * second press of Close (or Escape) while the warning shows, or "Close without saving", leaves
 * without saving.
 */
function requestClosePreferences() {
  const dialog = $('preferencesDialog');
  if (!dialog.open) return;
  const warning = unsavedWarning();
  if (warning && $('unsavedWarning').hidden) {
    $('unsavedText').textContent = warning;
    $('unsavedWarning').hidden = false;
    $('keepEditing').focus();
    return;
  }
  leavePreferences();
}
/** Closes Preferences and drops what was not saved: the form goes back to the saved settings. */
function leavePreferences() {
  resetPreferences();
  if ($('preferencesDialog').open) $('preferencesDialog').close();
}
/**
 * Puts the form and the key fields back to what is saved, and stops asking before the page closes.
 */
function resetPreferences() {
  window.removeEventListener('beforeunload', warnBeforeLeaving);
  $('unsavedWarning').hidden = true;
  const dropped = unsavedChanges() || ai.typedKeys().length > 0;
  ai.clearTypedKeys();
  if (dropped) loadForm();
}
$('preferencesDialog').addEventListener('cancel', e => {
  if (!unsavedWarning() || !$('unsavedWarning').hidden) return;
  e.preventDefault();
  requestClosePreferences();
});
// Also covers a close Lectrail did not start (the browser's own Escape handling).
$('preferencesDialog').addEventListener('close', resetPreferences);
/**
 * Asks before the window closes with unsaved preferences. It is attached only while Preferences is
 * open, so it never affects the page otherwise.
 *
 * @param {BeforeUnloadEvent} e The close being asked about.
 */
const warnBeforeLeaving = e => {
  if (unsavedWarning()) e.preventDefault();
};
// Your thoughts (thoughts.js has the rules). The box belongs to the lesson it was filled for,
// `personalOwner`, not to `session`: recording can move `session` on to the next lecture while the
// learner types. `personalBaseline` is that lesson's text the box started from.
let personalTimer,
  personalCommits = Promise.resolve(),
  personalBaseline = '',
  personalRevision = 0,
  personalOwner = '';
/**
 * Whether Your thoughts holds text its lesson doesn't have yet.
 *
 * @returns {boolean} True when the box differs from the text it started from.
 */
const thoughtsTyped = () => !!personalOwner && $('personalNotes').value !== personalBaseline;
/**
 * Runs draft writes one after another. A failed write doesn't stop the next one.
 *
 * @param {() => unknown} action The write; it may be async.
 * @returns {Promise<unknown>} What `action` returns, or its rejection.
 */
const queueDraft = action => (draftWrites = draftWrites.catch(() => {}).then(action));
/**
 * Keeps what is in Your thoughts as a local draft of its lesson.
 *
 * @returns {Promise<void>} Rejects when the draft can't be stored; the status line says so.
 */
function persistDraft() {
  if (!personalOwner) return Promise.resolve();
  const id = personalOwner,
    value = $('personalNotes').value,
    base = personalBaseline;
  $('draftState').textContent = t('Saving draft…');
  return queueDraft(() =>
    keepDraft(id, value, base).then(
      () => {
        if (personalOwner === id && $('personalNotes').value === value)
          $('draftState').textContent =
            value === personalBaseline ? t('Saved to lesson') : t('Draft saved locally');
      },
      error => {
        status(t('Draft could not be saved: {message}', { message: error.message }), true);
        throw error;
      }
    )
  );
}
/**
 * Puts typed text into its lesson: the draft first, so nothing is lost if the rest fails.
 *
 * @param {string} id The lesson's id.
 * @param {string} text What the box holds.
 * @param {string} base The lesson's text the box started from.
 * @param {boolean} replace Use the typed text even when the lesson's text changed meanwhile.
 * @returns {Promise<object>} What `saveThoughts` answers. With `conflict` the text stays a draft.
 */
async function storeThoughts(id, text, base, replace) {
  await queueDraft(() => keepDraft(id, text, base));
  const outcome = await saveThoughts(id, text, base, replace);
  if (outcome.conflict) return outcome;
  if (outcome.wrote) await engine('changed', { sessionId: id });
  await queueDraft(() => dropDraft(id, text));
  return outcome;
}
/**
 * Shows a lesson's text in the box. What was typed for the lesson it showed before goes into that
 * lesson.
 *
 * @param {string} id The lesson's id, or '' for none.
 * @param {object} thoughts What to show.
 * @param {string} thoughts.text What the box holds.
 * @param {string} thoughts.stored The lesson's own text, which later typing is compared with.
 * @param {number} thoughts.revision The lesson's note revision.
 */
function showThoughts(id, { text, stored, revision }) {
  if (thoughtsTyped() && personalOwner !== id) {
    const left = [personalOwner, $('personalNotes').value, personalBaseline];
    personalCommits = personalCommits
      .then(() => storeThoughts(...left))
      .catch(error => status(error.message, true));
  }
  clearTimeout(personalTimer);
  personalOwner = id;
  personalBaseline = stored;
  personalRevision = revision;
  $('personalNotes').value = text;
}
/**
 * Empties Your thoughts when no lesson is open; typed text still goes into its lesson.
 *
 * @returns {void}
 */
const emptyThoughts = () => showThoughts('', { text: '', stored: '', revision: 0 });
/**
 * Fills Your thoughts for a lesson being opened, from its stored text and its draft, once pending
 * writes have finished. A draft that lost to a later change of the lesson is retained.
 *
 * @param {string} id The lesson's id.
 * @returns {Promise<void>} Fills nothing when another lesson was opened meanwhile.
 */
async function openLessonThoughts(id) {
  for (;;) {
    const writes = draftWrites,
      commits = personalCommits;
    await Promise.allSettled([writes, commits]);
    const [lesson, draft] = [await get('session:' + id, false), await get('draft:' + id)];
    if (session?.id !== id) return;
    // Typed in the meantime: read again, so the last words count too.
    if (writes !== draftWrites || commits !== personalCommits) continue;
    const stored = lesson?.personalNotes || '',
      { text, state, retain } = openThoughts(stored, draft);
    showThoughts(id, { text, stored, revision: lesson?.noteRevision || 0 });
    $('draftState').textContent = {
      saved: t('Saved to lesson'),
      draft: t('Draft restored · Save to lesson to include in exports'),
      moved: t(
        'This text changed in Obsidian or another window after you typed here. What you typed is in History as a retained draft.'
      )
    }[state];
    if (state === 'draft') return;
    await queueDraft(async () => {
      if (retain) await retainThoughts(id, retain);
      if (draft) await dropDraft(id, draft.text);
    });
    return;
  }
}
/**
 * Updates an untouched box when the lesson's text changes, as when a vault save takes it back from
 * Obsidian.
 */
function followThoughts() {
  if (personalOwner !== session.id || thoughtsTyped()) return;
  const stored = session.personalNotes || '',
    revision = session.noteRevision || 0;
  if (stored === personalBaseline || revision < personalRevision) return;
  showThoughts(session.id, { text: stored, stored, revision });
  $('draftState').textContent = t('Saved to lesson');
}
/**
 * Puts what was typed into its lesson. When the lesson's text changed meanwhile, the typed text
 * stays a draft, and only Save to lesson (`replace`) uses it. One commit runs at a time, so the
 * next one starts from what this one saved.
 *
 * @param {object} [options]
 * @param {boolean} [options.replace=false] Use the typed text over a changed lesson text.
 * @returns {Promise<void>} Rejects when the text can't be stored.
 */
function commitPersonal({ replace = false } = {}) {
  clearTimeout(personalTimer);
  const commit = personalCommits.then(async () => {
    if (!thoughtsTyped()) return;
    const id = personalOwner,
      text = $('personalNotes').value,
      { saved, conflict } = await storeThoughts(id, text, personalBaseline, replace);
    if (personalOwner !== id) return;
    if (conflict) {
      $('draftState').textContent = t(
        'This text also changed in Obsidian or another window. Yours is kept as a draft: choose Save to lesson to use it, or open the lesson again to see the other one.'
      );
      return;
    }
    personalBaseline = text;
    personalRevision = saved?.noteRevision || personalRevision;
    if (saved && session?.id === id) session = saved;
    if ($('personalNotes').value === text) $('draftState').textContent = t('Saved to lesson');
  });
  personalCommits = commit.catch(() => {});
  return commit;
}
/**
 * Asks the connected tab what its player shows now.
 *
 * @returns {Promise<object>} The player sample from content.js or the imported source's page.
 * @throws {Error} When no tab is connected, the player is unavailable or its platform is turned
 * off.
 */
async function sample() {
  if (!tabId) throw Error(t('Open a lesson and click Lectrail’s toolbar icon to connect it.'));
  const value = await background('SAMPLE', { tabId });
  if (
    !value ||
    (!['local', 'web'].includes(value.platform) && !settings.platforms.includes(value.platform))
  )
    throw Error(t('This player is unavailable or its platform is disabled.'));
  return value;
}
/**
 * Connects the lesson on the tab: reads its course, title and numbers into the form, and leaves the
 * open lesson when the page shows another video. A lesson the learner opens while the tab is being
 * read stays open.
 *
 * @returns {Promise<void>}
 * @throws {Error} With `code` `pause-first` while recording; also when the player can't be read.
 */
function detect() {
  const work = connectLesson();
  connecting = work.catch(() => {});
  return work;
}
/**
 * The work of `detect`.
 *
 * @returns {Promise<void>}
 * @throws {Error} As `detect`.
 */
async function connectLesson() {
  if (running)
    throw Object.assign(Error(t('Pause collection before connecting another lesson.')), {
      code: 'pause-first'
    });
  const opens = lessonOpens,
    s = await sample(),
    identity = lessonIdentity(s.url),
    aliases = (await get('course-labels')) || {};
  if (opens !== lessonOpens) return;
  if (session && !sameLesson(session, s)) {
    finishEditing();
    await commitPersonal();
    if (opens !== lessonOpens) return;
    session = null;
    viewedId = '';
    showNoLesson();
  }
  awaitingNewLesson = !session;
  // The open lesson, when this page puts its video in another course (a YouTube video recorded in a
  // playlist, now on its own): it keeps the course and the place it was recorded in.
  const kept = session && session.courseId !== s.courseId ? session : null;
  $('course').value = kept?.course || courseTitle(aliases[`${s.platform}:${s.courseId}`], s);
  $('lesson').value = s.lesson;
  $('module').value = s.module || '';
  const related = await courseSessions(kept || s, false);
  const known = kept || related.find(x => sameLesson(x, s));
  // The same video saved in another course: offered, so that starting here is the learner's choice.
  const elsewhere =
    session || known
      ? null
      : await findElsewhere(s.platform, s.courseId, await lessonIdOf(s, identity));
  if (opens !== lessonOpens) return;
  // The platform's lecture number when the page shows it (core.js lessonOrder).
  detectedOrder = lessonOrder(s, known, related);
  $('order').value = detectedOrder.order;
  if (known) {
    $('lesson').value = known.lesson;
    $('module').value = known.module || '';
  }
  detectedLesson = $('lesson').value;
  guidance?.detected(s, elsewhere);
  $('courseCrumb').textContent = `${platformName(s.platform)} / ${$('course').value}`;
  $('activeTitle').textContent = titleText($('lesson').value);
  $('setupPlayer').textContent = s.video ? t('Lesson connected') : t('Open a lesson');
  $('setupProgress').textContent = s.video ? t('Ready to start learning') : t('Connect a lesson');
  $('lessonMeta').textContent = [$('module').value, lessonNumber($('order').value)]
    .filter(Boolean)
    .join(' / ');
  buttons();
  $('time').textContent = timestamp(s.seconds || 0);
  status(
    s.video
      ? t('Lesson connected. Start or resume to record its evidence.')
      : t('No accessible video. An embedded player may need its domain allowed in Preferences.')
  );
}
/**
 * Stops the recording, if one is running, and reads the lesson again. What a full storage kept the
 * recorder from saving is saved first, if there is room now.
 *
 * @param {string} [change] The id of a lesson whose captions or pictures change next: nothing may
 *   change while the recorder holds a copy it can't save, which would undo it later.
 * @returns {Promise<void>}
 * @throws {Error} With `change`, when such a copy of that lesson still can't be saved.
 */
async function pause(change) {
  if (running) {
    await engine('pause');
    // Said now: read a moment later, it would replace what the action itself says next.
    showRecorderLine(unstoredState || (await get('engine-state')));
  }
  running = false;
  const saving = engine('save-held', change ? { sessionId: change } : {});
  await (change ? saving : saving.catch(() => {}));
  await reread();
  buttons();
}
/**
 * Reads the open lesson again. Another lesson opened while it is read stays open.
 *
 * @returns {Promise<void>}
 */
async function reread() {
  const id = session?.id;
  if (!id) return;
  const stored = await get('session:' + id, false);
  if (session?.id === id) session = stored;
}
/**
 * A short digest of a string.
 *
 * @param {string} value What to hash.
 * @returns {Promise<string>} The first 12 hex characters of its SHA-256.
 */
async function hash(value) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))]
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 12);
}
/**
 * A lesson's id within its course, from its identity.
 *
 * @param {object} page The player sample.
 * @param {string} identity Its identity (core.js).
 * @returns {string|null|Promise<string>} For an imported source the id in its address; otherwise a
 * promise of a hash of the identity.
 */
const lessonIdOf = (page, identity) =>
  page.platform === 'local' ? new URL(page.url).searchParams.get('id') : hash(identity);
/**
 * Starts or resumes recording the lesson the connected tab plays: finds or creates the lesson,
 * takes the form's course, title, section and number, and tells the engine to begin.
 *
 * @returns {Promise<void>}
 * @throws {Error} When there is no video, the AI key is missing while notes are on, or the lesson
 * order is not a whole number from 1 to 9999.
 */
async function start() {
  const opens = lessonOpens;
  await Promise.race([connecting, new Promise(done => setTimeout(done, CONNECT_WAIT_MS))]);
  await commitPersonal();
  let s = await sample();
  for (const until = Date.now() + PLAYER_WAIT_MS; !s.video && Date.now() < until;) {
    await new Promise(done => setTimeout(done, 500));
    s = await sample();
  }
  if (!s.video) throw Error(t('No accessible video player.'));
  const identity = newIdentity(s.url),
    lessonId = await lessonIdOf(s, identity),
    // The open lesson goes on while the page shows its video, whatever course the page puts it in.
    open = session && sameLesson(session, s) ? await get('session:' + session.id, false) : null,
    prior = open && !open.deletedAt ? open : await findLesson(s.platform, s.courseId, lessonId, s),
    // Its settings, subject and course name are those of the course it is saved in.
    course = { platform: s.platform, courseId: prior?.courseId || s.courseId };
  await checkAutomaticReady(startSettings(settings, course, prior, (await get('profiles')) || {}));
  const order = Number($('order').value);
  if (!Number.isInteger(order) || order < 1 || order > 9999)
    throw Error(t('Choose a valid lesson order.'));
  // Detection's own provisional order stays replaceable; a typed one is kept.
  const provisional = detectedOrder.provisional && order === detectedOrder.order;
  // A lecture started while the page shows only the course or document title gets a
  // provisional title, replaced once the page names the lecture (core.js startingTitle).
  const title = stored =>
    startingTitle({
      typed: $('lesson').value,
      detected: detectedLesson,
      sample: s,
      stored,
      module: $('module').value.trim()
    });
  let lesson;
  if (prior) {
    // What the recorder could not save of it earlier comes first: the form's changes go on top.
    await engine('save-held', { sessionId: prior.id });
    lesson = await get('session:' + prior.id, false);
    const named = title(lesson);
    lesson.course = courseTitle($('course').value.trim() || lesson.course, s);
    lesson.lesson = named.lesson;
    if (named.pendingTitle) lesson.pendingTitle = named.pendingTitle;
    lesson.module = $('module').value.trim();
    if (order !== lesson.order) delete lesson.orderProvisional;
    lesson.order = order;
  } else {
    const named = title(null);
    lesson = {
      id: crypto.randomUUID(),
      identity,
      lessonId,
      courseId: s.courseId,
      course: courseTitle($('course').value.trim(), s),
      lesson: named.lesson,
      ...(named.pendingTitle ? { pendingTitle: named.pendingTitle } : {}),
      module: $('module').value.trim(),
      order,
      ...(provisional ? { orderProvisional: true } : {}),
      platform: platformOf(s.url, true),
      url: s.url,
      duration: s.duration,
      cues: [],
      frames: [],
      events: [],
      result: null,
      personalNotes: '',
      created: new Date().toISOString()
    };
  }
  const profile = (await get('profiles'))?.courses?.[courseKey(course)];
  await takeCourseNames(lesson, profile);
  const aliases = (await get('course-labels')) || {};
  aliases[courseKey(course)] = lesson.course;
  await put('course-labels', aliases);
  for (const cue of s.cues || []) addCue(lesson.cues, cue);
  // Another lesson opened since Start was pressed: that one stays, and nothing is recorded.
  if (opens !== lessonOpens) return;
  await saveSession(lesson);
  session = lesson;
  await engine('start', { tabId, sessionId: lesson.id });
  running = true;
  // Opened in the last moment: as opening a lesson does, it pauses the recording.
  if (opens !== lessonOpens) return pause();
  awaitingNewLesson = false;
  $('gettingStarted').open = false;
  viewedId = '';
  await render(true);
  buttons();
  await listSessions();
  status(t('Lesson recording started. Collection continues if you close this study window.'));
}
/**
 * Draws the library of lessons, grouped by course, under the search box and the subject and path
 * filters. Draws nothing when the list would not change.
 *
 * @returns {Promise<void>}
 */
async function listSessions() {
  const all = await sessions(),
    query = $('librarySearch').value;
  let index = all.filter(s =>
    inScope(s, { subject: $('subjectFilter').value, path: $('pathFilter').value })
  );
  if (query.trim()) {
    const hits = new Set(searchChunks(await searchIndex(), query, 500).map(c => c.sessionId));
    const metadata = new Set(libraryGroups(index, query).flatMap(g => g.lessons.map(s => s.id)));
    index = index.filter(s => hits.has(s.id) || metadata.has(s.id));
  }
  const signature = JSON.stringify([
    query,
    session?.id,
    index.map(x => [
      x.id,
      x.course,
      x.lesson,
      x.module,
      x.order,
      x.result,
      x.personal,
      x.subject,
      x.learningPath,
      x.tags,
      x.watched,
      x.reviewed
    ])
  ]);
  if (signature === listSignature) return;
  listSignature = signature;
  $('sessionList').replaceChildren();
  $('libraryCount').textContent = tn(
    index.length,
    { one: '{n} lesson', other: '{n} lessons' },
    { n: index.length }
  );
  const groups = libraryGroups(index);
  for (const group of groups) {
    const container = document.createElement('div'),
      title = document.createElement('h3'),
      meta = document.createElement('small');
    container.className = 'course-group';
    title.textContent = titleText(group.course);
    meta.textContent = [
      group.lessons[0]?.subject || t('Unsorted'),
      platformName(group.platform) || t('Saved course'),
      tn(
        group.lessons.length,
        { one: '{n} lesson', other: '{n} lessons' },
        { n: group.lessons.length }
      )
    ].join(' / ');
    title.append(meta);
    container.append(title);
    for (const entry of group.lessons) {
      const button = document.createElement('button'),
        number = document.createElement('span'),
        label = document.createElement('span'),
        detail = document.createElement('small');
      button.className = 'lesson-item';
      if (entry.id === session?.id) button.setAttribute('aria-current', 'page');
      number.className = 'lesson-number';
      number.textContent = String(entry.order || '–').padStart(2, '0');
      label.textContent = titleText(entry.lesson);
      detail.textContent = entry.result
        ? t('Study notes ready')
        : entry.personal
          ? t('Personal notes')
          : t('Evidence collected');
      label.append(detail);
      button.append(number, label);
      button.addEventListener(
        'click',
        attempt(async () => {
          await openLesson(entry.id);
        })
      );
      container.append(button);
    }
    $('sessionList').append(container);
  }
  if (!groups.length) {
    const p = document.createElement('p');
    p.className = 'empty-library';
    p.textContent = all.length
      ? t('No matching lessons. Try another term or clear the subject and path filters.')
      : t('Your learning trail starts here. Open a course, then click Lectrail in Chrome.');
    $('sessionList').append(p);
  }
}
/**
 * A lesson with one screenshot left out of its notes, or taken back in.
 *
 * @param {import('../shared/types.js').Lesson} lesson The lesson as it is stored now.
 * @param {string} id The screenshot's id.
 * @returns {object} The lesson's changed fields.
 */
function toggleFrame(lesson, id) {
  const excluded = !lesson.frames.find(f => f.id === id)?.excluded;
  return {
    frames: lesson.frames.map(f => (f.id === id ? { ...f, excluded } : f)),
    ...(excluded && lesson.result
      ? {
          result: {
            ...lesson.result,
            screenshots: lesson.result.screenshots.filter(x => x.id !== id)
          }
        }
      : {}),
    // Taken back in, it is evidence for the next draft again.
    ...(excluded
      ? {}
      : { processedFrameIds: (lesson.processedFrameIds || []).filter(x => x !== id) })
  };
}
/**
 * Opens a lesson from the library. It pauses the recording first.
 *
 * @param {string} id The lesson's id.
 * @returns {Promise<void>}
 * @throws {Error} When a part of the notes is being edited, or the lesson is gone or in Trash.
 */
async function openLesson(id) {
  finishEditing();
  const views = viewsShown;
  lessonOpens++;
  await commitPersonal();
  await pause();
  const stored = await get('session:' + id, false);
  if (!stored || stored.deletedAt)
    throw Error(t('This lesson is unavailable. Restore it from Trash.'));
  session = stored;
  lessonOpens++;
  awaitingNewLesson = false;
  viewedId = '';
  await render(true);
  buttons();
  listSignature = '';
  await listSessions();
  await hub?.refresh({ opened: true });
  if (views === viewsShown) showView('notes');
  $('gettingStarted').open = false;
  status(t('Lesson opened. Use its source link to continue learning.'));
}
/**
 * A screenshot's image: from this browser, or from the vault once it was removed from here
 * (storage-panel.js).
 *
 * @param {import('../shared/types.js').Frame} f The screenshot.
 * @returns {Promise<Blob|null>} The image, or null when neither place has it.
 */
const imageBlob = async f =>
  f.blob || (await getAsset(f.assetKey)) || (await guidance?.vaultImage(f)) || null;
/**
 * An object URL of a screenshot's image, kept until another lesson is drawn.
 *
 * @param {import('../shared/types.js').Frame} f The screenshot.
 * @returns {Promise<string|null>} The URL, or null when the image is gone.
 */
async function imageUrl(f) {
  if (!objectUrls.has(f.id)) {
    const blob = await imageBlob(f);
    if (!blob) return null;
    objectUrls.set(f.id, URL.createObjectURL(blob));
  }
  return objectUrls.get(f.id);
}
/**
 * Marks a timestamp link to seek the lecture's own player (note-links.js). The href stays for a
 * copied or modified click (new tab, new window) and for a lesson whose tab is closed.
 *
 * @param {HTMLAnchorElement} link The link.
 * @param {number} seconds Video seconds it points at.
 */
function seekLink(link, seconds) {
  if (!seekable(session)) return;
  link.dataset.seek = String(seconds);
}
document.addEventListener('click', event => {
  const link = event.target.closest?.('a[data-seek]');
  if (!link || !session || event.button || event.metaKey || event.ctrlKey || event.shiftKey) return;
  event.preventDefault();
  void openMoment(seekRequest(session, link.dataset.seek, tabId, link.href), {
    ask: background,
    open: url => chrome.tabs.create({ url })
  });
});
/**
 * A figure with a screenshot and a caption linking to its moment. An image that is gone from this
 * browser's storage says so in its place, marked `data-missing`.
 *
 * @param {import('../shared/types.js').Frame} f The screenshot.
 * @param {string} caption The description shown after the time, also the image's alternative text.
 * @returns {Promise<HTMLElement>} Always a `figure`, so a caller can add to it.
 */
async function imageFigure(f, caption) {
  const figure = document.createElement('figure'),
    figcaption = document.createElement('figcaption'),
    link = document.createElement('a'),
    url = await imageUrl(f),
    picture = document.createElement(url ? 'img' : 'p');
  if (url) {
    picture.src = url;
    picture.alt = caption;
  } else {
    figure.dataset.missing = '';
    picture.className = 'image-missing';
    picture.textContent = (await guidance?.missingText(f)) || t('Image unavailable.');
  }
  link.href = playerLink(session.url, f.seconds);
  link.target = '_blank';
  link.rel = 'noopener';
  seekLink(link, f.seconds);
  link.append(`${timestamp(f.seconds)} · `, renderLine(caption));
  figcaption.append(link);
  figure.append(picture, figcaption);
  return figure;
}
/**
 * Draws the study notes. The summary and each section are one top-level node each, keyed for
 * editing (`sectionKey`). While one of them is open for editing its editor takes its place as the
 * very same node, so notes that arrive meanwhile are drawn around it and the text, caret and focus
 * stay as they are.
 *
 * @returns {Promise<void>}
 */
async function renderNotes() {
  const preview = $('preview'),
    expanded = new Set([...preview.querySelectorAll('details[open]')].map(d => d.dataset.section)),
    nodes = [],
    // The AI's images and the learner's own screenshots and snips, as in the vault note.
    images = noteScreenshots(session, session.result, lessonSettings(session).language),
    figureOf = async image =>
      imageFigure(
        session.frames.find(f => f.id === image.id),
        shownCaption(image)
      );
  const add = (node, key = '') => nodes.push([key, node]);
  if (!session.result) {
    if (session.personalNotes) {
      const h = document.createElement('h3');
      h.textContent = t('Your lesson notes');
      add(h);
      add(renderMarkdown(session.personalNotes));
    } else if (!images.length)
      for (const node of initialEmpty.cloneNode(true).childNodes) add(node);
    // With no notes, the learner's screenshots and snips are listed by time.
    for (const image of images) add(await figureOf(image));
    placeNotes(preview, nodes);
    afterNotes(false);
    return;
  }
  // Whether the newest section was in view before these notes replace the drawn ones.
  const wasFollowing = latestInView();
  if (editMode) {
    const help = document.createElement('p');
    help.className = 'help edit-help';
    help.textContent = t(
      'Edit one part at a time. Recording and notes continue: the part you edit gets no new notes, and new material goes to a new section. What you change is protected from automatic rewrites.'
    );
    add(help);
  }
  const summary = document.createElement('div');
  summary.className = 'note-summary';
  summary.append(renderMarkdown(session.result.summary));
  summary.dir = proseDirection(summary) || 'auto';
  const elsewhere = editedElsewhere();
  if (elsewhere === SUMMARY_KEY) summary.append(elsewhereLabel());
  if (editMode)
    summary.append(
      editButton(
        SUMMARY_KEY,
        t('Edit summary'),
        t('Edit the lesson summary'),
        t('Edit the lesson summary. Recording and notes continue while you edit.')
      )
    );
  add(summary, SUMMARY_KEY);
  const drafts = new Set(draftSectionIds(session));
  for (const [index, section] of session.result.sections.entries()) {
    const article = document.createElement('article'),
      heading = document.createElement('h3'),
      top = document.createElement('div'),
      link = document.createElement('a'),
      body = document.createElement('div');
    article.className = 'note-section';
    top.className = 'section-top';
    article.dataset.key = sectionKey(section, index);
    article.dataset.seconds = String(Number(section.seconds) || 0);
    article.classList.toggle('has-code', sectionHasCode(section));
    heading.append(renderLine(section.heading));
    body.className = 'note-body';
    heading.dir = lineDirection(section.heading) || 'auto';
    link.href = sourceLink(
      session,
      section.seconds,
      session.sourceKind === 'pdf' ? section.seconds : undefined
    );
    link.target = '_blank';
    link.rel = 'noopener';
    link.className = 'source-time';
    link.textContent = sectionTime(section);
    link.setAttribute(
      'aria-label',
      t('Open lesson at {time}', { time: timestamp(section.seconds) })
    );
    if (session.sourceKind !== 'pdf') seekLink(link, section.seconds);
    top.append(link);
    if (session.userEditedSectionIds?.includes(section.id)) {
      const edited = document.createElement('span');
      edited.className = 'edited-label';
      edited.textContent = t('Edited by you');
      top.append(edited);
    } else if (drafts.has(section.id)) {
      // A Hybrid section its stretch's rewrite hasn't covered yet (hybrid.js draftSectionIds).
      const draft = document.createElement('span');
      draft.className = 'draft-label';
      draft.textContent = t('Draft');
      draft.title = t('Not yet regrouped by the next rewrite');
      top.append(draft);
    }
    if (elsewhere === sectionKey(section, index)) top.append(elsewhereLabel());
    top.append(copyButton(section, images));
    if (editMode)
      top.append(
        editButton(
          sectionKey(section, index),
          t('Edit'),
          t('Edit section: {heading}', { heading: section.heading }),
          t(
            'Edit this section. Recording and notes continue; new material goes to a new section while you edit.'
          )
        )
      );
    // The section's images sit beside the bullets they illustrate, as in the vault note.
    const placed = placeImages(
      section,
      images.filter(f => f.sectionId === section.id && f.sectionId),
      session
    );
    const figure = async image =>
      body.append(
        await imageFigure(
          session.frames.find(f => f.id === image.id),
          shownCaption(image)
        )
      );
    for (const image of placed.start) await figure(image);
    for (const part of placed.parts) {
      body.append(renderMarkdown(part.text));
      for (const image of part.images) await figure(image);
    }
    body.dir = proseDirection(body) || 'auto';
    article.append(top, heading, body);
    const evidence = document.createElement('details'),
      label = document.createElement('summary');
    evidence.className = 'source-details';
    evidence.dataset.section = section.id || String(section.seconds);
    evidence.open = expanded.has(evidence.dataset.section);
    const cues = session.cues.filter(c => section.evidenceIds?.includes(c.id));
    const visualEvidence = session.frames.filter(f => section.evidenceIds?.includes(f.id));
    if (visualEvidence.length && !cues.length) {
      const label = document.createElement('p');
      label.className = 'notice';
      label.textContent = t('Visual interpretation — verify against the captured image.');
      article.append(label);
    }
    label.textContent =
      visualEvidence.length && !cues.length
        ? tn(
            visualEvidence.length,
            { one: 'View {n} visual source', other: 'View {n} visual sources' },
            { n: visualEvidence.length }
          )
        : cues.length
          ? tn(
              cues.length,
              { one: 'View {n} source excerpt', other: 'View {n} source excerpts' },
              { n: cues.length }
            )
          : t('Source references unavailable for this manual result');
    evidence.append(label);
    for (const cue of cues) {
      const quote = document.createElement('blockquote');
      quote.dir = 'auto';
      const at = document.createElement('a');
      at.href = playerLink(session.url, cue.start);
      at.target = '_blank';
      at.rel = 'noopener';
      at.textContent = `[${timestamp(cue.start)}]`;
      seekLink(at, cue.start);
      quote.append(at, ` ${cue.text}`);
      evidence.append(quote);
    }
    for (const f of visualEvidence) evidence.append(await imageFigure(f, t('Visual evidence')));
    article.append(evidence);
    add(article, sectionKey(section, index));
  }
  for (const image of images.filter(f => !f.sectionId)) add(await figureOf(image));
  const parts = noteParts(lessonSettings(session));
  // The Code part (code-part.js), as in the vault note: the final version of each file or snippet,
  // folded away so it never pushes the notes down.
  const finals = parts.code ? codePart(session.result.sections) : [];
  if (finals.length) {
    const detail = document.createElement('details'),
      summary = document.createElement('summary');
    detail.className = 'final-code';
    detail.dataset.section = 'code';
    detail.open = expanded.has('code');
    summary.textContent = t('Final code ({count})', { count: finals.length });
    detail.append(summary);
    for (const item of finals) {
      const label = document.createElement('p'),
        name = document.createElement('strong'),
        at = document.createElement('a');
      label.dir = 'auto';
      name.textContent = item.label;
      at.href = sourceLink(session, item.seconds);
      at.target = '_blank';
      at.rel = 'noopener';
      at.className = 'source-time';
      at.textContent = timestamp(item.seconds);
      at.setAttribute('aria-label', t('Open lesson at {time}', { time: timestamp(item.seconds) }));
      if (session.sourceKind !== 'pdf') seekLink(at, item.seconds);
      label.append(name, ' ', at);
      if (item.versions > 1)
        label.append(
          ` · ${tn(
            item.versions,
            { one: 'final of {n} versions', other: 'final of {n} versions' },
            { n: item.versions }
          )}`
        );
      detail.append(label, renderMarkdown(item.text));
    }
    add(detail);
  }
  if (parts.terms && session.result.terms?.length) {
    const terms = document.createElement('section'),
      heading = document.createElement('h3'),
      list = document.createElement('ul');
    terms.className = 'key-terms';
    terms.dataset.section = 'terms';
    heading.textContent = t('Key terms');
    for (const { term, definition } of session.result.terms) {
      const item = document.createElement('li'),
        strong = document.createElement('strong');
      strong.append(renderLine(term), ':');
      item.append(strong, ' ', renderLine(definition));
      item.dir = lineDirection(item.textContent) || 'auto';
      list.append(item);
    }
    terms.append(heading, list);
    add(terms);
  }
  if (parts.questions && session.result.questions.length) {
    const detail = document.createElement('details'),
      summary = document.createElement('summary'),
      list = document.createElement('ol');
    detail.className = 'review-questions';
    summary.textContent = t('Check your understanding ({count})', {
      count: session.result.questions.length
    });
    detail.append(summary);
    detail.dataset.section = 'review';
    detail.open = expanded.has('review');
    for (const question of session.result.questions) {
      const item = document.createElement('li');
      item.append(renderLine(question));
      item.dir = lineDirection(question) || 'auto';
      list.append(item);
    }
    detail.append(list);
    add(detail);
  }
  if (parts.doubts && session.result.uncertainties.length) {
    const p = document.createElement('p');
    p.className = 'notice';
    // Each point by itself, so that a mark in one can't pair up with a mark in the next.
    const [before, after] = t('Worth checking: {points}', { points: '\n' }).split('\n');
    p.append(
      before,
      ...session.result.uncertainties.flatMap((point, i) => [i ? ' · ' : '', renderLine(point)]),
      after
    );
    add(p);
  }
  placeNotes(preview, nodes);
  afterNotes(wasFollowing);
}
/* ------------------------------- Reading the notes ------------------------------- */
// A Copy button on each section, a Code only view for coding lectures, and the newest section
// followed as notes arrive, with Jump to latest when the learner scrolled away from it.
let codeOnly = false,
  // The newest section drawn for the open lesson: its lesson and its time.
  latest = { id: '', seconds: -1 };
/**
 * The Copy button of one section: its heading and time, its text, and each image as a sentence, as
 * Markdown.
 *
 * @param {import('../shared/types.js').NoteSection} section The section.
 * @param {object[]} images The note's images, as `noteScreenshots` lists them.
 * @returns {HTMLButtonElement} The button.
 */
function copyButton(section, images) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'section-copy';
  b.textContent = t('Copy');
  b.setAttribute('aria-label', t('Copy section: {heading}', { heading: section.heading }));
  b.title = t(
    'Copies this section as Markdown: its heading and time, its text, and each image as a sentence.'
  );
  b.addEventListener(
    'click',
    attempt(async () => {
      const text = sectionMarkdown(section, {
        session,
        language: lessonSettings(session).language,
        images: images.filter(f => f.sectionId && f.sectionId === section.id)
      });
      try {
        await navigator.clipboard.writeText(text);
      } catch (error) {
        throw Error(t('Could not copy the section: {message}', { message: error.message }), {
          cause: error
        });
      }
      status(t('Section copied: {heading}.', { heading: section.heading }));
    })
  );
  return b;
}
/**
 * The last section drawn in the notes.
 *
 * @returns {Element|null} The section, or null when there is none.
 */
const newestSection = () => [...$('preview').querySelectorAll('.note-section')].at(-1) || null;
/**
 * Whether the newest section shows on screen, at least in part.
 *
 * @returns {boolean} True with no section at all. False while the Notes tab is hidden.
 */
function latestInView() {
  const last = newestSection();
  if (!last || $('panel-notes').hidden) return !last;
  const r = last.getBoundingClientRect();
  return r.bottom > 0 && r.top < innerHeight;
}
/**
 * Whether the system asks for less motion, so scrolling jumps instead of gliding.
 *
 * @returns {boolean} The preference now.
 */
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
/**
 * Applies the Code only view after the notes are drawn, and follows the newest section. A section
 * later than the newest drawn before is scrolled to when the learner was reading the newest and
 * isn't typing; otherwise Jump to latest appears. Opening a lesson follows nothing.
 *
 * @param {boolean} wasFollowing Whether the newest section was in view before this drawing.
 */
function afterNotes(wasFollowing) {
  const code = !!session?.result && hasCode(session.result);
  $('readingBar').hidden = !code;
  if (!code || editMode) codeOnly = false;
  $('codeOnly').disabled = editMode;
  $('codeOnly').setAttribute('aria-pressed', String(codeOnly));
  $('preview').classList.toggle('code-only', codeOnly);
  const last = newestSection(),
    seconds = last ? Number(last.dataset.seconds) : -1;
  if (latest.id !== session?.id) {
    latest = { id: session?.id || '', seconds };
    $('jumpLatest').hidden = true;
    return;
  }
  if (!last || seconds <= latest.seconds) {
    latest.seconds = Math.max(latest.seconds, seconds);
    return;
  }
  latest.seconds = seconds;
  const typing =
    !!editor ||
    ['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement?.tagName) ||
    codeOnly;
  if (wasFollowing && !typing) {
    last.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
    $('jumpLatest').hidden = true;
  } else $('jumpLatest').hidden = latestInView();
}
$('jumpLatest').addEventListener('click', () => {
  const last = newestSection();
  $('jumpLatest').hidden = true;
  if (!last) return;
  last.tabIndex = -1;
  last.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
  last.focus({ preventScroll: true });
});
let scrollCheck = 0;
addEventListener(
  'scroll',
  () => {
    if ($('jumpLatest').hidden || scrollCheck) return;
    scrollCheck = requestAnimationFrame(() => {
      scrollCheck = 0;
      if (latestInView()) $('jumpLatest').hidden = true;
    });
  },
  { passive: true }
);
$('codeOnly').addEventListener('click', () => {
  codeOnly = !codeOnly;
  afterNotes(false);
  status(
    codeOnly
      ? t('Showing only the code of each section. Choose Code only again to show the whole notes.')
      : t('Showing the whole notes.')
  );
});
/**
 * What the drawn notes depend on: the notes, their Draft labels, the parts a profile turns off, and
 * the part another window has open for editing.
 *
 * @returns {string} Equal strings mean nothing needs redrawing.
 */
function notesSignature() {
  const lock = liveLock(session),
    // The Draft labels change when a rewrite lands, though the section text may not.
    notes =
      (session.noteFingerprint || JSON.stringify(session.result)) +
      '|' +
      draftSectionIds(session).join() +
      // A profile turning a part off or on redraws the notes.
      '|' +
      Object.values(noteParts(lessonSettings(session))).join();
  return lock ? `${notes}|${lock.summary ? SUMMARY_KEY : lock.sectionId}|${lock.token}` : notes;
}
/**
 * The part another Lectrail window has open for editing.
 *
 * @returns {string} Its key (`sectionKey` or the summary's), or '' when there is none.
 */
function editedElsewhere() {
  const lock = liveLock(session);
  if (!lock || lock.token === editor?.token) return '';
  return lock.summary ? SUMMARY_KEY : lock.sectionId;
}
/**
 * Draws the notes again now, changed or not: the Edit buttons or an editor came or went.
 *
 * @returns {Promise<void>}
 */
async function redrawNotes() {
  if (!session) return;
  await renderNotes();
  renderedFingerprint = notesSignature();
}
/**
 * Where a section sits in its source: a time, or a page or passage number for a PDF or text.
 *
 * @param {import('../shared/types.js').NoteSection} section A section of the open lesson.
 * @returns {string} The label.
 */
const sectionTime = section =>
  session.sourceKind && session.sourceKind !== 'video'
    ? session.sourceKind === 'pdf'
      ? t('Page {page}', { page: section.seconds })
      : t('Passage {number}', { number: section.seconds })
    : timestamp(section.seconds);
/**
 * Puts the drawn notes in the preview. An open editor for this lesson takes its part's place
 * (first, if the notes no longer have that part) and is never taken out of the page: everything
 * else is replaced around it.
 *
 * @param {HTMLElement} preview The notes' container.
 * @param {[string, Node][]} nodes Each drawn node with the key of its part, or '' for none.
 */
function placeNotes(preview, nodes) {
  const open = editor?.sessionId === session?.id ? editor : null,
    list = nodes.map(([, node]) => node);
  if (!open) {
    preview.replaceChildren(...list);
    return;
  }
  const at = nodes.findIndex(([key]) => key === open.key);
  if (at < 0) list.unshift(open.form);
  else list[at] = open.form;
  if (open.form.parentNode !== preview) {
    preview.replaceChildren(...list);
    return;
  }
  const i = list.indexOf(open.form);
  for (const child of [...preview.childNodes]) if (child !== open.form) child.remove();
  open.form.before(...list.slice(0, i));
  open.form.after(...list.slice(i + 1));
}
/**
 * Draws the open lesson: titles, counts, coverage, transcript, notes and screenshots. Notes and
 * screenshots are redrawn only when what they show changed.
 *
 * @param {boolean} [force=false] Redraw everything and refill the lesson form and Your thoughts.
 * @returns {Promise<void>}
 */
async function render(force = false) {
  if (!session) return;
  const changed = viewedId !== session.id;
  if (changed) {
    for (const url of objectUrls.values()) URL.revokeObjectURL(url);
    objectUrls.clear();
    viewedId = session.id;
    renderedFrameCount = -1;
    renderedFingerprint = '';
  }
  $('activeTitle').textContent = titleText(session.lesson);
  $('courseCrumb').textContent =
    `${platformName(session.platform) || session.platform} / ${session.course}`;
  $('lessonMeta').textContent = [session.module, lessonNumber(session.order)]
    .filter(Boolean)
    .join(' / ');
  $('localState').textContent = hasNotes(session)
    ? session.cleanedAt
      ? `${t('Notes saved on this device')} · ${CLEANUP_MARK}`
      : t('Notes saved on this device')
    : t('Evidence saved on this device');
  showVaultLine();
  $('evidenceCount').textContent = session.cues.length + session.frames.length;
  $('counts').textContent = [
    tn(
      session.cues.length,
      { one: '{n} evidence segments', other: '{n} evidence segments' },
      { n: session.cues.length }
    ),
    tn(
      session.frames.length,
      { one: '{n} images', other: '{n} images' },
      { n: session.frames.length }
    )
  ].join(' · ');
  $('time').textContent =
    session.sourceKind && session.sourceKind !== 'video'
      ? t('Source text')
      : timestamp(session.lastSeconds || 0);
  const coverage = coverageOf(session),
    video = !session.sourceKind || session.sourceKind === 'video',
    // How much of what was sent for notes the notes account for (core.js noteCoverageText).
    noteLine = noteCoverageText(session);
  const covered = { seconds: Math.round(coverage.seconds), percent: coverage.percent },
    passages = tn(
      session.cues.length,
      { one: '{n} source passages imported.', other: '{n} source passages imported.' },
      { n: session.cues.length }
    ),
    gaps = tn(
      coverage.events.length,
      { one: '{n} gap events.', other: '{n} gap events.' },
      { n: coverage.events.length }
    );
  $('coverage').textContent = !video
    ? `${noteLine}${passages} ${t('PDF extraction can omit diagrams, equations or text in images. Verify notes against the original source.')}`
    : `${noteLine}${
        coverage.percent === null
          ? t('Evidence covers {seconds} seconds.', covered)
          : t('Evidence covers {seconds} seconds (about {percent}% of the lesson).', covered)
      } ${screenshotCoverageText(session)}${t('Timing and coverage are approximate; this does not certify note accuracy.')} ${gaps}`;
  $('transcript').textContent =
    session.cues
      .map(
        c =>
          `[${timestamp(c.start)}–${timestamp(c.end)}] ${c.id || 'legacy'} · ${c.source}\n${c.text}`
      )
      .join('\n\n') ||
    t(
      'No source evidence collected. Enable captions, import a transcript, or enable audio transcription.'
    );
  if (changed || force) {
    $('course').value = session.course;
    $('lesson').value = session.lesson;
    $('module').value = session.module || '';
    $('order').value = session.order;
    await openLessonThoughts(session.id);
    const outline = await get(`outline:${session.platform}:${session.courseId}`);
    $('outlinePreview').textContent = outline
      ? `${outline.source === 'imported' ? t('Imported outline') : t('Detected outline (may be incomplete)')}\n${(outline.items || []).map(x => `${x.order || ''} ${x.title}`).join('\n')}`
      : t('No verified outline imported.');
  } else followThoughts();
  // The learner's screenshots and snips show in the notes as they are taken.
  const fingerprint =
    notesSignature() +
    noteScreenshots(session)
      .map(f => f.id)
      .join();
  if (force || fingerprint !== renderedFingerprint) {
    await renderNotes();
    renderedFingerprint = fingerprint;
  }
  if (session.frames.length !== renderedFrameCount || force) {
    // Drawn aside and placed at once: another lesson opened while the images are read gets its own.
    const draw = ++frameDraws,
      owner = session,
      figures = [];
    for (const f of owner.frames) {
      const figure = await imageFigure(
          f,
          f.excluded ? t('Excluded image') : REASONS[f.reason] || f.reason
        ),
        actions = document.createElement('div'),
        downloadButton = document.createElement('button'),
        exclude = document.createElement('button');
      downloadButton.textContent = t('Download');
      downloadButton.addEventListener(
        'click',
        attempt(async () => download(await imageBlob(f), f.id + '.jpg'))
      );
      exclude.textContent = f.excluded ? t('Include candidate') : t('Exclude candidate');
      exclude.addEventListener(
        'click',
        attempt(async () => {
          await pause(owner.id);
          await saveSession(owner, { update: current => toggleFrame(current, f.id) });
          if (session?.id === owner.id) {
            await reread();
            await render(true);
          }
          if (owner.result && settings.autoSave) await saveVault(owner.id);
        })
      );
      actions.className = 'actions';
      // Nothing to download when the image is gone; it can still be left out of the notes.
      if (!('missing' in figure.dataset)) actions.append(downloadButton);
      actions.append(exclude);
      figure.append(actions);
      figures.push(figure);
    }
    if (draw === frameDraws && session?.id === owner.id) {
      $('frames').replaceChildren(...figures);
      renderedFrameCount = owner.frames.length;
    }
  }
}
// The lecture's cost on the line under the lesson controls, and when it was last worked out: again
// when the lecture's tasks change, else at most every SPEND_EVERY_MS milliseconds.
const SPEND_EVERY_MS = 15000;
let spend = { key: '', at: 0, line: null };
/**
 * Writes the line under the lesson controls: what the open lecture's notes are doing ("Writing…",
 * or when the next update comes) and what the lecture has cost so far (notes-status.js). The cost
 * reads the usage record when the lecture's tasks change, else at most every SPEND_EVERY_MS.
 *
 * @param {import('../shared/types.js').Job[]} pending All tasks in the queue.
 * @returns {Promise<void>}
 */
async function showLiveLine(pending) {
  if (!session) {
    $('liveLine').hidden = true;
    return;
  }
  const line = nextUpdate({
      session,
      jobs: pending,
      settings: lessonSettings(session),
      recording: running && recordingId === session.id
    }),
    key = [
      session.id,
      ...pending.filter(j => j.sessionId === session.id).map(j => j.id + j.state)
    ].join('|');
  if (key !== spend.key || Date.now() - spend.at > SPEND_EVERY_MS)
    spend = {
      key,
      at: Date.now(),
      line: lectureSpend({ rows: await ledgerRows(), session, settings })
    };
  $('nextUpdate').textContent = line?.text || '';
  $('nextUpdate').title = line?.help || '';
  $('nextUpdate').dataset.state = line?.key || '';
  $('lectureCost').textContent = spend.line?.text || '';
  $('lectureCost').title = spend.line?.help || '';
  $('liveLine').hidden = !line && !spend.line;
}
// The task the banner on Notes is about, for its Review button.
let bannerJob = null;
/**
 * Shows a failed or held task of the open lecture as a banner on Notes, with its action
 * (`jobBanner`). Activity still lists every task.
 *
 * @param {import('../shared/types.js').Job[]} pending All tasks in the queue.
 */
function showTaskBanner(pending) {
  const banner = session ? jobBanner(pending, session.id) : null;
  bannerJob = banner?.job || null;
  $('taskBanner').hidden = !banner;
  if (!banner) return;
  $('taskBanner').dataset.kind = banner.kind;
  if ($('taskBannerTitle').textContent !== banner.title)
    $('taskBannerTitle').textContent = banner.title;
  if ($('taskBannerText').textContent !== banner.text)
    $('taskBannerText').textContent = banner.text;
  $('taskRetry').hidden = !banner.actions.includes('retry');
  $('taskReview').hidden = !banner.actions.includes('review');
}
/** Opens the Activity list, scrolls to it and focuses its heading. */
function openActivity() {
  $('processingPanel').open = true;
  $('processingPanel').scrollIntoView({ block: 'start' });
  $('processingPanel').querySelector('summary').focus();
}
let drawnTasks = null;
/**
 * Brings the page up to date with the engine's state, the task queue and the vault. It runs on a
 * timer and when the engine reports a change, and is skipped while an earlier run or a button's
 * action is still going.
 *
 * @returns {Promise<void>} Errors go to the status line.
 */
async function poll() {
  if (polling || actionsActive) return;
  polling = true;
  try {
    const record = unstoredState || (await get('engine-state'));
    if (record) {
      showRecorderLine(record);
      running = !!record.running;
      sawRecording ||= running;
      recordingId = record.running ? record.sessionId || '' : '';
      transcription = record.transcription || null;
      needsCapture = !!(record.running && record.needsCapture);
      if (!tabId && record.tabId) tabId = record.tabId;
      // While a part of a lesson is being edited, the window stays on that lesson, even when
      // recording moves on to the next lecture.
      const shown = session,
        id =
          record.sessionId &&
          (running || (!session && !awaitingNewLesson)) &&
          (!editor || editor.sessionId === record.sessionId)
            ? record.sessionId
            : session?.id;
      const stored = id ? await get('session:' + id, false) : null;
      // A lesson opened while this was read stays open.
      if (id && session === shown) session = stored;
      buttons();
      await render();
    }
    const pending = await jobs(),
      // The list is drawn again only when it changes, so its buttons keep the keyboard's focus.
      tasks = JSON.stringify(
        pending.map(j => [j.id, j.state, j.error, j.attempts, !!j.output, jobLabel(j)])
      ),
      drawTasks = tasks !== drawnTasks;
    drawnTasks = tasks;
    if (drawTasks) $('jobList').replaceChildren();
    $('jobCount').textContent = pending.length
      ? `${tn(pending.length, { one: '{n} task', other: '{n} tasks' }, { n: pending.length })}${pending.some(needsAttention) ? ` · ${t('Needs attention')}` : ''}`
      : t('All caught up');
    $('retryJobs').hidden = !pending.some(j => j.state === 'blocked' && needsAttention(j));
    showTaskBanner(pending);
    await showLiveLine(pending);
    // A draft in progress is named before an update waiting for review: drafts carry on
    // while one waits.
    const lessonNotes = pending.filter(
        j =>
          j.sessionId === session?.id &&
          !j.payload?.redraft &&
          ['generate', 'rewrite', 'cleanup'].includes(j.kind)
      ),
      currentJob = lessonNotes.find(j => ['running', 'queued'].includes(j.state)) || lessonNotes[0];
    if (currentJob)
      $('localState').textContent =
        currentJob.state === 'running'
          ? t('Writing the next update…')
          : currentJob.state === 'queued'
            ? t('New evidence queued for notes')
            : t('Note update needs attention');
    for (const job of drawTasks ? pending : []) {
      const p = document.createElement('p');
      p.textContent = jobLabel(job);
      if (job.error) {
        const small = document.createElement('small');
        small.textContent = shownError(job.error);
        p.append(small);
      }
      if (job.state === 'review') {
        const b = document.createElement('button');
        b.textContent = t('Review saved response');
        b.addEventListener(
          'click',
          attempt(async () => {
            await reviewResponse(job);
          })
        );
        p.append(b);
      }
      if (job.kind !== 'save' || job.state !== 'running') {
        const cancel = document.createElement('button');
        cancel.textContent = t('Cancel task');
        cancel.addEventListener(
          'click',
          attempt(async () => {
            await engine('cancel', { jobId: job.id });
            status(
              job.payload?.redraft
                ? t('Redraft canceled. The lecture’s notes were not changed.')
                : job.kind === 'generate'
                  ? t(
                      'Note task canceled. Evidence is retained. Choose Update notes now to restart automatic updates.'
                    )
                  : t('Task canceled. Captured evidence is retained.')
            );
          })
        );
        p.append(cancel);
      }
      $('jobList').append(p);
    }
    if (drawTasks && !pending.length) $('jobList').textContent = t('No pending jobs.');
    await checkPendingSave(pending);
    await refreshVault();
    await listSessions();
    await hub?.refresh();
    await uploadsPanel?.refresh();
    await guidance?.refresh();
  } catch (error) {
    status(error.message, true);
  } finally {
    polling = false;
  }
}
// The save asked for here that poll() still has to report, if any.
let pendingSave = null;
/**
 * Saves a lesson to the vault through the engine's save queue, without pausing or stopping a
 * recording. Only the engine writes notes: it holds a lesson's latest copy and gives each lesson its
 * turn, so a save never puts older captions, notes or bookkeeping back over what arrived meanwhile.
 * `poll` reports how it ended (`checkPendingSave`).
 *
 * @param {string} [id] The lesson's id; the open lesson when left out. A caller that waited for
 * something names it, as another lesson may be open by now.
 * @returns {Promise<void>} Resolves once the save is queued.
 * @throws {Error} When no lesson is open, it has no notes, or the vault can't be written.
 */
async function saveVault(id = requireSession().id) {
  const lesson = await get('session:' + id, false);
  if (!hasNotes(lesson))
    throw Error(t('Write personal notes or generate study notes before saving.'));
  try {
    await ensurePermission(vault);
  } catch (error) {
    await refreshVault();
    throw error;
  }
  const recording = running;
  pendingSave = {
    jobId: await queueSave(id),
    sessionId: id,
    recording,
    started: Date.now(),
    before: lesson.savedMarkdown || ''
  };
  await engine('recover');
  status(
    recording
      ? t('Saving what has been captured so far. Recording continues.')
      : t('Saving to your vault…')
  );
}
/**
 * Reports the outcome of a queued save: saved, blocked, still waiting after a minute, or not done.
 *
 * @param {import('../shared/types.js').Job[]} pending All tasks in the queue.
 * @returns {Promise<void>}
 */
async function checkPendingSave(pending) {
  const wait = pendingSave;
  if (!wait) return;
  const job = pending.find(j => j.id === wait.jobId);
  if (job?.state === 'blocked') {
    pendingSave = null;
    await refreshVault();
    status(shownError(job.error) || t('Saving to the vault needs attention. See Activity.'), true);
    return;
  }
  if (job) {
    if (Date.now() - wait.started > 60000) {
      pendingSave = null;
      status(
        wait.recording
          ? t('The save is still waiting and will finish in the background. Recording continues.')
          : t('The save is still waiting and will finish in the background.')
      );
    }
    return;
  }
  pendingSave = null;
  const saved = await get('session:' + wait.sessionId, false);
  if (!saved) return;
  if (session?.id === saved.id) {
    session = saved;
    await render();
  }
  // The job is gone: it finished, or it was cancelled or dropped. Say "saved" only when the vault
  // copy changed, or already matches the lesson as it stands.
  if (
    saved.savedMarkdown &&
    (saved.savedMarkdown !== wait.before ||
      saved.savedMarkdown === renderLesson(saved, lessonSettings(saved)))
  )
    status(
      [
        !wait.recording
          ? t('Saved in {path}', {
              path: [vault?.name, savedFile(saved)].filter(Boolean).join('/')
            }) + (saved.lostImages?.length ? '.' : '')
          : vault?.name
            ? t('Saved in {path}. Recording continues.', {
                path: `${vault.name}/${savedFile(saved)}`
              })
            : t('Saved in your vault/{file}. Recording continues.', { file: savedFile(saved) }),
        lostImagesLine(saved.lostImages?.length)
      ]
        .filter(Boolean)
        .join(' ')
    );
  else status(t('The save did not finish. Choose Save to vault to try again.'), true);
}

/**
 * Opens the dialog that shows the changes a saved answer would make, read against the notes as they
 * are now: what it adds to a section, a section it corrects, and new sections. Merging checks them
 * again (engine.js mergeReview). A job without `review` holds a whole set of notes in `result`.
 *
 * @param {import('../shared/types.js').Job & { review?: object, result?: object }} job A task in
 * the `review` state.
 * @returns {Promise<void>}
 * @throws {Error} When the lesson is gone or the answer no longer fits its notes.
 */
async function reviewResponse(job) {
  const owner = await get('session:' + job.sessionId, false);
  if (!owner || owner.deletedAt) throw Error(t('This lesson is unavailable.'));
  let preview;
  if (job.review) {
    try {
      // As the merge will see the notes: a part open for editing counts as edited.
      preview = validateGenerated(job.review, job.payload.input, aiView(owner));
    } catch (error) {
      throw Error(
        t(
          'This update no longer fits the notes: {message} Cancel the task in Activity; its evidence goes into a later update.',
          { message: error.message }
        ),
        { cause: error }
      );
    }
  } else preview = validateResult(job.result, owner);
  reviewedResponse = {
    jobId: job.id,
    sessionId: owner.id,
    result: job.result,
    stored: !!job.review,
    revision: owner.resultRevision || 0
  };
  const sections = new Map((owner.result?.sections || []).map(x => [x.id, x]));
  $('responsePreview').replaceChildren(
    renderMarkdown(preview.summary || owner.result?.summary || '')
  );
  for (const section of preview.sections) {
    const title = document.createElement('h3'),
      seconds = section.seconds ?? sections.get(section.id)?.seconds ?? 0,
      heading = section.heading || sections.get(section.id)?.heading || '',
      label = {
        add: t('Added to: {heading}', { heading }),
        fix: t('Corrected: {heading}', { heading })
      }[section.action];
    title.append(renderLine(`${timestamp(seconds)} · ${label || heading}`));
    $('responsePreview').append(title, renderMarkdown(section.body));
  }
  for (const selected of preview.screenshots) {
    const frame = owner.frames.find(f => f.id === selected.id),
      blob = frame && (await getAsset(frame.assetKey));
    if (!blob) continue;
    const img = document.createElement('img');
    img.src = URL.createObjectURL(blob);
    img.alt = selected.caption;
    img.style.maxWidth = '100%';
    $('responsePreview').append(img);
  }
  for (const text of preview.uncertainties) {
    const p = document.createElement('p');
    p.textContent = text;
    $('responsePreview').append(p);
  }
  $('responseStatus').textContent = owner.lesson;
  $('responseDialog').showModal();
}
$('responseDialog').addEventListener('close', () => {
  for (const img of $('responsePreview').querySelectorAll('img')) URL.revokeObjectURL(img.src);
  reviewedResponse = null;
});
$('mergeResponse').addEventListener(
  'click',
  attempt(async () => {
    if (!reviewedResponse) return;
    const review = reviewedResponse;
    if (!(await jobs()).some(j => j.id === review.jobId && j.state === 'review'))
      throw Error(t('This update was already handled. Close this review.'));
    if (review.stored)
      // Merged into the notes as they are at this moment, with the usual checks.
      await engine('merge-review', { jobId: review.jobId, sessionId: review.sessionId });
    else {
      await updateSessionResult(review.sessionId, current => {
        if ((current.resultRevision || 0) !== review.revision)
          throw Error(t('Notes changed again. Close and reopen this review before merging.'));
        return validateResult(
          mergeGenerated(current.result, review.result, aiView(current)),
          current
        );
      });
      await deleteJob(review.jobId);
      await engine('changed', { sessionId: review.sessionId });
    }
    $('responseDialog').close();
    if (session?.id === review.sessionId) {
      await reread();
      await render(true);
    }
    status(t('Reviewed update merged and saved locally. Your corrections are preserved.'));
  })
);

/**
 * One save for the whole dialog: the main form and the AI notes section. Either form's submit (the
 * Save preferences button, or Enter in a field) comes here. Only what changed is saved, on top of
 * the settings as stored now, so another window's changes are kept.
 *
 * @param {Event} [e] The submit event.
 * @returns {Promise<void>}
 */
const savePreferences = attempt(async e => {
  e?.preventDefault();
  const changes = changesBetween(baseline, currentValues());
  let next;
  try {
    next = await saveChanges(changes, (current, candidate) => {
      if (running && candidate.audio !== current.audio)
        throw Error(t('Pause recording before changing audio capture.'));
    });
  } catch (error) {
    if (error.section === 'ai') ai.setStatus(error.message, true);
    throw Error(t('Nothing was saved. {message}', { message: error.message }), { cause: error });
  }
  settings = next;
  loadForm();
  const provider = settings.provider === 'openai' ? 'OpenAI' : 'Claude',
    budget = settings.budgets[settings.provider];
  ai.setStatus(
    !Object.keys(changes.ai).length
      ? ''
      : budget.credit <= 0
        ? t('AI settings saved. Enter your {provider} credit to start AI notes.', { provider })
        : t('AI settings saved.')
  );
  const parts = [
    hasChanges(changes) ? t('Preferences saved.') : t('Preferences saved. Nothing had changed.'),
    aiNotesOn(settings)
      ? t('{mode} notes are on and use {provider}.', {
          mode:
            { hybrid: t('Hybrid'), interval: t('Interval') }[settings.noteMode] || t('Real-time'),
          provider
        })
      : t('Note mode is Off, so no AI notes are written.')
  ];
  if (aiNotesOn(settings)) {
    const keys = await keyStatus().catch(() => null);
    if (keys && !keys[settings.provider])
      parts.push(
        t('No {provider} key is saved yet. Add one under AI notes, or no notes are written.', {
          provider
        })
      );
    else if (budget.credit <= 0)
      parts.push(t('Enter your {provider} credit under AI notes to start AI notes.', { provider }));
  }
  if ('audio' in changes.form)
    parts.push(t('The audio setting applies when recording next starts.'));
  status(parts.join(' '));
});
$('settings').addEventListener('submit', savePreferences);
$('aiForm').addEventListener('submit', savePreferences);
/**
 * Reloads settings that another window saved. A form with edits keeps those edits and is refilled
 * with the new values everywhere else, so what it shows is what a save will keep.
 *
 * @returns {Promise<void>}
 */
const settingsSaved = async () => {
  try {
    settings = await readSettings();
    if ($('preferencesDialog').open && unsavedChanges()) {
      const edits = changesBetween(baseline, currentValues());
      fillForm();
      ai.load();
      baseline = currentValues();
      for (const [key, value] of Object.entries(edits.form)) {
        if (key === 'platforms')
          for (const c of document.querySelectorAll('[name=platform]'))
            c.checked = value.includes(c.value);
        else {
          const control = $('settings').elements.namedItem(key);
          if (control?.type === 'checkbox') control.checked = value;
          else if (control) control.value = value;
        }
      }
      ai.setValues(edits.ai);
      showNoteMode($('settings').elements.namedItem('noteMode').value);
      notebook.load();
      showSettings();
      $('preferencesStatus').textContent = t(
        'Another Lectrail window changed preferences. Your edits here are kept, and the rest now shows the new values.'
      );
    } else loadForm();
  } catch (error) {
    status(t('Preferences could not be reloaded: {message}', { message: error.message }), true);
  }
};
onSettingsChanged(settingsSaved);
$('chooseVault').addEventListener(
  'click',
  attempt(async () => {
    status(`${t('Choose your vault folder.')} ${PERMISSION_TIP}`);
    let chosen;
    try {
      chosen = await window.showDirectoryPicker({ mode: 'readwrite', id: 'lectrail-vault' });
    } catch (error) {
      status(pickerMessage(error), error.name !== 'AbortError');
      return;
    }
    try {
      await ensurePermission(chosen, true);
    } catch {
      status(PERMISSION_NOT_GIVEN, true);
      return;
    }
    if (!vault || !(await chosen.isSameEntry(vault))) {
      vaultId = crypto.randomUUID();
      await put('vault-id', vaultId);
    }
    vault = chosen;
    await put('vault', vault);
    vaultWasLost = false;
    showSettings();
    const waiting = await requeueBlockedSaves();
    await refreshVault();
    status(
      [
        t('Connected {name}.', { name: vault.name }),
        waiting ? waitingSaves(waiting) : '',
        PERMISSION_TIP
      ]
        .filter(Boolean)
        .join(' ')
    );
  })
);
/**
 * How many held-back notes are being saved now.
 *
 * @param {number} count Saves queued again.
 * @returns {string} The sentence.
 */
const waitingSaves = count =>
  tn(
    count,
    { one: '{n} waiting note is being saved.', other: '{n} waiting notes are being saved.' },
    { n: count }
  );
// The vault folder is connected but the browser no longer lets Lectrail write to it (it asks
// again after a browser restart unless "Allow on every visit" was chosen). Saving runs in the
// offscreen document, which cannot show the browser's prompt, so the study window shows one
// banner with a button: its click is the user gesture that lets Lectrail ask.
let reconnectRefused = false,
  vaultWasLost = false,
  vaultRefresh = Promise.resolve();
/**
 * Whether a task is a vault save that only waits for the vault: none was chosen yet, or write
 * permission was lost.
 *
 * @param {import('../shared/types.js').Job} job A queued task.
 * @returns {boolean} True for such a save.
 */
const vaultBlocked = job =>
  job.kind === 'save' &&
  job.state === 'blocked' &&
  (isPermissionFailure(job.error) || isVaultMissing(job.error));
/**
 * Puts the saves that only wait for the vault back in the queue. Saves blocked for any other reason
 * stay blocked: they need their own fix.
 *
 * @returns {Promise<number>} How many went back.
 */
async function requeueBlockedSaves() {
  let count = 0;
  for (const job of (await jobs()).filter(vaultBlocked))
    await updateJob(job.id, current =>
      current && vaultBlocked(current)
        ? (count++, { ...requeuedJob(current, ''), attempts: 0 })
        : undefined
    );
  if (count) await engine('recover');
  return count;
}
/**
 * Follows the stored vault folder, which another window may have changed.
 *
 * @returns {Promise<void>}
 */
async function syncVault() {
  const stored = (await get('vault')) || null;
  vaultId = (await get('vault-id')) || vaultId;
  if (!stored) {
    if (vault) {
      vault = null;
      showSettings();
    }
    return;
  }
  if (vault && (await stored.isSameEntry(vault).catch(() => false))) return;
  vault = stored;
  vaultWasLost = false;
  reconnectRefused = false;
  showSettings();
}
/**
 * Updates the vault banner. Calls run one at a time.
 *
 * @returns {Promise<void>}
 */
function refreshVault() {
  vaultRefresh = vaultRefresh.catch(() => {}).then(updateVaultBanner);
  return vaultRefresh;
}
/**
 * Shows or hides the Reconnect vault banner. Waiting saves are queued again only when access comes
 * back after the banner was showing, never on every poll.
 *
 * @returns {Promise<void>}
 */
async function updateVaultBanner() {
  await syncVault();
  const state = await permissionState(vault),
    lost = !!vault && state !== 'granted',
    waiting = (await jobs()).filter(vaultBlocked).length;
  if (!lost) reconnectRefused = false;
  if ($('vaultBanner').hidden === lost) $('vaultBanner').hidden = !lost;
  if (lost) {
    vaultWasLost = true;
    const banner = reconnectBanner({ name: vault.name, state, waiting, refused: reconnectRefused });
    if ($('vaultBannerTitle').textContent !== banner.title)
      $('vaultBannerTitle').textContent = banner.title;
    if ($('vaultBannerText').textContent !== banner.text)
      $('vaultBannerText').textContent = banner.text;
  } else if (vaultWasLost) {
    // Access came back some other way (another window, or the browser's site settings).
    vaultWasLost = false;
    await requeueBlockedSaves();
  }
}
$('reconnectVault').addEventListener(
  'click',
  attempt(async () => {
    await syncVault();
    if (!vault) throw Error(t('Choose an Obsidian vault folder first.'));
    const queuedBefore = (await jobs()).filter(vaultBlocked).length;
    let answer;
    try {
      answer = await vault.requestPermission({ mode: 'readwrite' });
    } catch (error) {
      throw Error(reconnectErrorMessage(error), { cause: error });
    }
    reconnectRefused = answer !== 'granted';
    if (reconnectRefused) {
      await refreshVault();
      throw Error(
        t(
          'Your browser did not allow Lectrail to write to the vault folder. Choose Reconnect vault again and allow access, or use Change vault to choose the folder again.'
        )
      );
    }
    vaultWasLost = false;
    const waiting = Math.max(queuedBefore, await requeueBlockedSaves());
    await refreshVault();
    status(
      `${t('Vault reconnected.')} ${waiting ? waitingSaves(waiting) : t('New notes will be saved to Obsidian.')} ${PERMISSION_TIP}`
    );
  })
);
/**
 * Stops a recording from starting with AI notes on and no key for their provider. A missing budget
 * does not stop it: the runner pauses AI and the toolbar badge says why. AI calls run in the
 * service worker with the selected provider's saved key.
 *
 * @param {import('../shared/types.js').Settings} own The settings of the lecture about to start:
 * its course may turn AI notes on or off for itself.
 * @returns {Promise<void>}
 * @throws {Error} When no key is saved; Preferences is open by then.
 */
async function checkAutomaticReady(own) {
  if (!aiNotesOn(own)) return;
  try {
    if (!(await keyStatus())[own.provider])
      throw Error(
        t(
          'No {provider} key is saved. Add one in Preferences under AI notes to start real-time notes.',
          {
            provider: own.provider === 'openai' ? 'OpenAI' : 'Claude'
          }
        )
      );
  } catch (error) {
    openPreferences();
    throw error;
  }
}
$('detect').addEventListener('click', attempt(detect));
$('start').addEventListener('click', attempt(start));
$('pause').addEventListener(
  'click',
  attempt(async () => {
    requireSession();
    if (running) {
      await pause();
      status(t('Collection paused. Evidence is retained.'));
    } else {
      if (!sameLesson(session, await sample()))
        throw Error(
          t(
            'Connect this lesson’s player before resuming, or use Detect lesson again to start the newly opened lesson.'
          )
        );
      await start();
    }
  })
);
$('manual').addEventListener(
  'click',
  attempt(async () => {
    await engine('capture');
    await poll();
    status(t('Screenshot candidate captured.'));
  })
);
// A region snip: the overlay opens on the lesson page; the engine says when it is saved. A
// second click cancels it.
$('snip').addEventListener(
  'click',
  attempt(async () => {
    const reply = await engine('snip');
    status(reply?.canceled ? SNIP_TEXT.canceled : SNIP_TEXT.drawing);
  })
);
$('generate').addEventListener(
  'click',
  attempt(async () => {
    requireSession();
    if (!aiNotesOn(effectiveSettings(settings, session, (await get('profiles')) || {})))
      throw Error(
        t(
          'Note mode is Off for this course. Choose a note mode in Preferences, or in the course profile, to write AI notes.'
        )
      );
    if (notesCurrent(await get('session:' + session.id, false))) {
      status(t('Nothing new to write: the notes cover everything captured so far.'));
      return;
    }
    await engine('generate');
    status(t('Note generation queued. Recording can continue.'));
  })
);
// The banner of a recording resumed from captions alone (resume.js holds the words).
$('captureBannerTitle').textContent = RESUME_TEXT.bannerTitle;
$('captureBannerText').textContent = RESUME_TEXT.banner;
// Transcribes this lecture's audio only; the `audio` preference stays as it is.
$('transcribeLecture').title = TRANSCRIBE_TEXT.offerTitle;
$('transcribing').title = TRANSCRIBE_TEXT.activeTitle;
$('transcribing').textContent = TRANSCRIBE_TEXT.active;
$('transcribeLecture').addEventListener(
  'click',
  attempt(async () => {
    requireSession();
    const reply = await engine('transcribe');
    await poll();
    status(reply?.message || TRANSCRIBE_TEXT.button);
  })
);
/**
 * The file just chosen. The input is cleared at once, so choosing the same file again after an
 * error is a change again.
 *
 * @param {HTMLInputElement} input The file input.
 * @returns {File|undefined} The first file, or undefined when the choice was canceled.
 */
function takeFile(input) {
  const file = input.files[0];
  input.value = '';
  return file;
}
// The lesson that Import captions was pressed for.
let captionsFor = '';
$('captions').addEventListener(
  'change',
  attempt(async e => {
    const file = takeFile(e.target);
    if (!file) return;
    const owner = requireSession(),
      cues = parseVtt(await file.text());
    // Recording may have moved on to the next lesson while the file was being chosen.
    if ((captionsFor && owner.id !== captionsFor) || session?.id !== owner.id)
      throw Error(
        t(
          'Another lesson opened while you chose the file, so nothing was imported. Open the lesson it belongs to, and import it there.'
        )
      );
    if (owner.duration && cues.some(c => c.start > owner.duration + 5))
      throw Error(t('The transcript extends beyond this lesson.'));
    await pause(owner.id);
    await saveSession(owner, {
      update: current => ({ cues: mergeCaptions(current.cues, cues) })
    });
    await reread();
    await render(true);
    status(
      t(
        'Timed transcript added. Existing evidence and notes were kept. Verify that it belongs to this lesson.'
      )
    );
  })
);
$('saveVault').addEventListener(
  'click',
  attempt(async () => {
    requireSession();
    // Ask Chrome first: the permission prompt needs this click, and later steps take time.
    try {
      await ensurePermission(vault, true);
    } catch (error) {
      await refreshVault();
      throw error;
    }
    await commitPersonal();
    await saveVault();
  })
);
$('downloadNote').addEventListener(
  'click',
  attempt(async () => {
    requireSession();
    await commitPersonal();
    download(
      renderLesson(session, lessonSettings(session)),
      session.lesson + '.md',
      'text/markdown'
    );
  })
);
$('stampNote').addEventListener(
  'click',
  attempt(async () => {
    requireSession();
    const input = $('personalNotes');
    const text = `[${timestamp(session.lastSeconds || 0)}](${markdownUrl(playerLink(session.url, session.lastSeconds || 0))}) `;
    input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
    showView('notes');
    input.focus();
    await commitPersonal();
  })
);
$('savePersonal').addEventListener(
  'click',
  attempt(async () => {
    requireSession();
    await commitPersonal({ replace: true });
    await render(true);
    status(t('Your thoughts are saved. Recording continues.'));
  })
);
$('retryJobs').addEventListener(
  'click',
  attempt(async () => {
    await engine('retry');
    status(t('Blocked jobs queued for another attempt.'));
  })
);
$('taskRetry').addEventListener(
  'click',
  attempt(async () => {
    const current = requireSession();
    await engine('retry', { lectureId: current.id });
    status(t('This lecture’s failed tasks are queued again.'));
  })
);
$('taskReview').addEventListener(
  'click',
  attempt(async () => {
    if (bannerJob?.state !== 'review')
      throw Error(t('This update is no longer waiting for review.'));
    await reviewResponse(bannerJob);
  })
);
$('taskActivity').addEventListener('click', openActivity);
// Activity's Redraft button opens the same dialog as the one beside the note actions.
$('activityRedraft').addEventListener('click', () => $('redraftNotes').click());
// Redraft notes: the notes written again from saved evidence, after the estimate is shown.
redraft = setupRedraft({
  $,
  session: () => session,
  recording: () => !!session && recordingId === session.id,
  engine,
  status
});
/**
 * Makes a button copy a capture report as JSON: this lesson's, or the whole course's
 * (capture-report.js).
 *
 * @param {string} id The button's id.
 * @param {(current: import('../shared/types.js').Lesson, common: object) => unknown} build Builds
 * the report from the open lesson and the shared inputs; it may be async.
 * @param {string} done The status text after copying.
 * @returns {void}
 */
const copyReport = (id, build, done) =>
  $(id).addEventListener(
    'click',
    attempt(async () => {
      const current = requireSession(),
        outline = await get(`outline:${current.platform}:${current.courseId}`, false),
        structure = await get(structureKey(current.platform, current.courseId), false),
        common = {
          settings: await readSettings(),
          ledgerRows: await ledgerRows(),
          outlineCount: outline?.items?.length || 0,
          structure,
          version: globalThis.chrome?.runtime?.getManifest?.().version
        },
        report = await build(current, common);
      try {
        await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      } catch (error) {
        throw Error(t('Could not copy the capture report: {message}', { message: error.message }), {
          cause: error
        });
      }
      status(done);
    })
  );
copyReport(
  'copyCaptureReport',
  (current, common) => captureReport({ session: current, ...common }),
  t('Capture report copied.')
);
copyReport(
  'copyCourseReport',
  async (current, common) => {
    // The lesson on screen is newer than its stored copy while it records.
    const stored = await courseSessions(current, false);
    return courseCaptureReport({
      sessions: [...stored.filter(s => s.id !== current.id), current],
      ...common
    });
  },
  t('Course report copied.')
);
// Anki flashcards from the course's key terms and review questions (flashcards.js), built here
// with no AI call: a tab-separated file for Anki's File, Import.
$('exportAnki').addEventListener(
  'click',
  attempt(async () => {
    const lesson = requireSession();
    await commitPersonal();
    const items = await courseSessions(lesson),
      profiles = (await get('profiles')) || {},
      sections = courseSections(items, await courseOutline(lesson)).map(section => ({
        section,
        groups: sectionCards(section, s => effectiveSettings(settings, s, profiles))
      })),
      text = ankiFile(courseFacts(lesson), sections),
      count = text ? text.split('\n').filter(l => l && !l.startsWith('#')).length : 0;
    if (!text) {
      $('ankiStatus').textContent = t(
        'No flashcards yet: they come from key terms and review questions in the saved notes.'
      );
      return;
    }
    // English only: the file's name.
    const file = `${lesson.course} - Anki flashcards.txt`;
    download(text, file);
    $('ankiStatus').textContent = tn(
      count,
      {
        one: '{n} card downloaded. In Anki choose File, Import.',
        other: '{n} cards downloaded. In Anki choose File, Import.'
      },
      { n: count }
    );
  })
);
$('exportCourse').addEventListener(
  'click',
  attempt(async () => {
    const lesson = requireSession();
    await commitPersonal();
    const items = await courseSessions(lesson),
      outline = await get(`outline:${lesson.platform}:${lesson.courseId}`),
      groups = splitCourse(items, settings.exportWords);
    if (!groups.length)
      throw Error(
        t('Save personal notes or generate study notes for at least one lesson before export.')
      );
    const report = courseReport(items, outline?.items || []);
    const draftCount = (
      await Promise.all(
        items.map(async item => {
          const draft = await get('draft:' + item.id);
          return draft && draft.text !== (item.personalNotes || '') ? 1 : 0;
        })
      )
    ).reduce((a, b) => a + b, 0);
    exportBundle = { groups, outline, report, course: lesson.course };
    const files = tn(
      groups.length,
      { one: '{n} source file', other: '{n} source files' },
      { n: groups.length }
    );
    $('exportSummary').textContent = tn(
      report.lessons,
      {
        one: '{course}: {n} saved lesson in {files}.',
        other: '{course}: {n} saved lessons in {files}.'
      },
      { n: report.lessons, course: lesson.course, files }
    );
    $('exportLessons').replaceChildren();
    for (const item of groups.flat()) {
      const p = document.createElement('p');
      p.textContent = `${item.order}. ${item.lesson}${item.result ? '' : ` ${t('(personal notes)')}`}`;
      $('exportLessons').append(p);
    }
    $('exportWarnings').textContent = [
      report.missing.length
        ? t('Missing from saved notes: {titles}.', {
            titles: report.missing.map(x => x.title).join(', ')
          })
        : report.completeness,
      draftCount
        ? tn(
            draftCount,
            {
              one: '{n} lesson(s) have personal drafts that are not included. Save those drafts to their lessons before exporting.',
              other:
                '{n} lesson(s) have personal drafts that are not included. Save those drafts to their lessons before exporting.'
            },
            { n: draftCount }
          )
        : '',
      t('Captured evidence may cover only part of each lesson.')
    ]
      .filter(Boolean)
      .join(' ');
    $('exportChoice').value = settings.exportFormat;
    updateExportHelp();
    $('exportDialog').showModal();
  })
);
/** Explains the export format chosen in the export dialog. */
function updateExportHelp() {
  $('exportHelp').textContent =
    $('exportChoice').value === 'html'
      ? t(
          'Includes actual images. Open the downloaded HTML in a browser, print to PDF, then add the PDF as a source in Gemini Notebook.'
        )
      : t(
          'Ready to upload as a Markdown source. Screenshots become text descriptions with timestamp links; image pixels are not included.'
        );
}
$('confirmExport').addEventListener(
  'click',
  attempt(async () => {
    if (!exportBundle) return;
    const { groups, outline, report, course } = exportBundle,
      format = $('exportChoice').value;
    download(
      JSON.stringify(
        { course, outlineSource: outline?.source || 'unknown', ...report, parts: groups.length },
        null,
        2
      ),
      course + '-manifest.json',
      'application/json'
    );
    for (let i = 0; i < groups.length; i++) {
      const name = `${course}${groups.length > 1 ? '-part-' + (i + 1) : ''}`;
      if (format === 'html')
        download(
          await courseHtml(
            groups[i],
            course,
            outline?.items || [],
            settings,
            (await get('profiles')) || {}
          ),
          name + '.html',
          'text/html'
        );
      else
        download(
          courseMarkdown(
            groups[i],
            course,
            outline?.items || [],
            settings,
            (await get('profiles')) || {}
          ),
          name + '.md',
          'text/markdown'
        );
    }
    $('exportDialog').close();
    const exported = tn(
      report.lessons,
      {
        one: 'Exported {n} lessons in {parts} part(s), plus a coverage manifest.',
        other: 'Exported {n} lessons in {parts} part(s), plus a coverage manifest.'
      },
      { n: report.lessons, parts: groups.length }
    );
    status(
      [
        exported,
        format === 'html' ? unprintedImagesLine(groups.flat()) : '',
        format === 'html'
          ? t('Print the HTML to PDF to import images.')
          : t('Upload the Markdown to Gemini Notebook.')
      ]
        .filter(Boolean)
        .join(' ')
    );
  })
);
$('importOutline').addEventListener(
  'change',
  attempt(async e => {
    const file = takeFile(e.target);
    if (!file) return;
    requireSession();
    const items = importedOutline(await file.text(), session.platform);
    await put(`outline:${session.platform}:${session.courseId}`, { source: 'imported', items });
    await render(true);
    status(t('Course outline imported for completeness checks.'));
  })
);
$('exportSettings').addEventListener('click', () =>
  download(JSON.stringify(settings, null, 2), 'lectrail-settings.json', 'application/json')
);
$('importSettings').addEventListener(
  'change',
  attempt(async e => {
    const file = takeFile(e.target);
    if (!file) return;
    // Read and checked first: a file that isn't preferences changes nothing and pauses nothing.
    const next = importedSettings(await file.text());
    await pause();
    settings = await replaceSettings(next);
    loadForm();
    status(
      t(
        'Preferences imported. Reconnect your vault. Add your API key again under AI notes if you want AI notes.'
      )
    );
  })
);
$('allowEmbedded').addEventListener(
  'click',
  attempt(async () => {
    const u = new URL($('embeddedHost').value);
    if (u.protocol !== 'https:') throw Error(t('Use the embedded player’s HTTPS domain.'));
    const granted = await chrome.permissions.request({ origins: [u.origin + '/*'] });
    if (!granted) throw Error(t('The embedded player domain was not allowed.'));
    status(t('Player domain allowed. Reconnect the lesson to detect its embedded video.'));
  })
);
/**
 * Wires the controls that move around the page: More in the docked panel, the dialogs, the view
 * tabs with their arrow keys, search, Your thoughts and the Alt+Shift shortcuts.
 */
function initializeNavigation() {
  // More, in the docked panel's row: the rest of the lesson controls, shown and hidden in place.
  // In the window they are always shown and More is hidden.
  const setMore = open => {
    $('moreControls').setAttribute('aria-expanded', String(open));
    $('moreMenu').classList.toggle('open', open);
  };
  $('moreControls').addEventListener('click', () =>
    setMore($('moreControls').getAttribute('aria-expanded') !== 'true')
  );
  $('moreMenu').addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !docked || e.target.closest?.('dialog')) return;
    e.preventDefault();
    setMore(false);
    $('moreControls').focus();
  });
  $('openSettings').addEventListener('click', openPreferences);
  $('setupPreferences').addEventListener('click', openPreferences);
  $('setupChooseVault').addEventListener('click', () => $('chooseVault').click());
  $('showShortcuts').addEventListener('click', () => $('shortcutsDialog').showModal());
  for (const button of document.querySelectorAll('[data-close]'))
    button.addEventListener('click', () =>
      button.dataset.close === 'preferencesDialog'
        ? requestClosePreferences()
        : $(button.dataset.close).close()
    );
  $('keepEditing').addEventListener('click', () => {
    $('unsavedWarning').hidden = true;
  });
  $('discardPreferences').addEventListener('click', leavePreferences);
  $('settings')
    .elements.namedItem('noteMode')
    .addEventListener('change', e => showNoteMode(e.target.value));
  // Every choice moves the cost line: while a value is typed too, and after a click, since Reset to
  // defaults changes the models.
  for (const type of ['input', 'change', 'click'])
    $('preferencesDialog').addEventListener(type, showNoteCost);
  // Saving or removing a key changes what the tutor and search can use.
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === 'local' && Object.keys(changes).some(k => k.startsWith('apiKey:')))
      void refreshAiAvailability().catch(() => {});
  });
  $('focusMode').addEventListener('click', () => {
    const focused = document.body.classList.toggle('focus-mode');
    $('focusMode').setAttribute('aria-pressed', String(focused));
    $('focusMode').textContent = focused ? t('Show library') : t('Focus');
  });
  $('librarySearch').addEventListener('input', () => void listSessions());
  $('personalNotes').addEventListener('input', () => {
    void persistDraft().catch(() => {});
    clearTimeout(personalTimer);
    personalTimer = setTimeout(
      () => void commitPersonal().catch(error => status(error.message, true)),
      600
    );
  });
  $('personalNotes').addEventListener('blur', () => {
    void commitPersonal().catch(error => status(error.message, true));
  });
  $('exportChoice').addEventListener('change', updateExportHelp);
  $('importCaptions').addEventListener('click', () => {
    captionsFor = session?.id || '';
    $('captions').click();
  });
  $('chooseOutline').addEventListener('click', () => $('importOutline').click());
  $('chooseSettings').addEventListener('click', () => $('importSettings').click());
  const tabs = [...document.querySelectorAll('[data-view]')];
  for (const tab of tabs) {
    tab.addEventListener('click', () => showView(tab.dataset.view));
    tab.addEventListener('keydown', e => {
      const index = tabs.indexOf(tab);
      // The tabs run right to left in an Arabic page, so the arrows swap.
      const rtl = document.documentElement.dir === 'rtl';
      const next =
        e.key === (rtl ? 'ArrowLeft' : 'ArrowRight')
          ? (index + 1) % tabs.length
          : e.key === (rtl ? 'ArrowRight' : 'ArrowLeft')
            ? (index + tabs.length - 1) % tabs.length
            : e.key === 'Home'
              ? 0
              : e.key === 'End'
                ? tabs.length - 1
                : null;
      if (next !== null) {
        e.preventDefault();
        showView(tabs[next].dataset.view, true);
      }
    });
  }
  document.addEventListener('keydown', e => {
    if (
      !e.altKey ||
      !e.shiftKey ||
      e.ctrlKey ||
      e.metaKey ||
      e.repeat ||
      document.querySelector('dialog[open]')
    )
      return;
    const key = e.code;
    if (key === 'KeyF') {
      e.preventDefault();
      if (document.body.classList.contains('focus-mode')) $('focusMode').click();
      $('librarySearch').focus();
    }
    if (key === 'KeyS' && !$('manual').disabled) {
      e.preventDefault();
      $('manual').click();
    }
    if (key === 'KeyT' && session) {
      e.preventDefault();
      $('stampNote').click();
    }
  });
}

/* ----------------------------- Editing one part at a time ----------------------------- */
// Edit notes shows an Edit button on the summary and on each section. One part is edited at a
// time, inline, in the window or the docked panel, and recording never pauses. The engine locks
// the part on the lesson (study.js editSection), so drafts give it no new notes and new material
// goes to a new section. The editor renews the lock every LOCK_RULES.renewMs while it is open; a
// save or Cancel releases it, closing the page tries to, and a lock left behind lapses after
// LOCK_RULES.staleMs.
/**
 * The part of the notes a key stands for, as the engine's edit requests name it.
 *
 * @param {string} key The summary's key or a `sectionKey`.
 * @returns {{ summary: true }|{ sectionId: string }} The target.
 */
const editTarget = key => (key === SUMMARY_KEY ? { summary: true } : { sectionId: key });
/**
 * Asks the engine to lock, save or cancel the part an editor has open.
 *
 * @param {{ sessionId: string, key: string, token: string }} open The editor.
 * @param {'lock'|'save'|'cancel'} op What to do.
 * @param {object} [extra] Fields the operation needs.
 * @returns {Promise<unknown>} The engine's answer.
 */
const editRequest = (open, op, extra = {}) =>
  engine('edit-section', {
    sessionId: open.sessionId,
    edit: { op, token: open.token, ...editTarget(open.key), ...extra }
  });
/**
 * What the editor's fields hold.
 *
 * @param {{ heading: HTMLInputElement|null, body: HTMLTextAreaElement }} open The editor.
 * @returns {{ heading: string, body: string }} The heading is '' for the summary.
 */
const editorValues = open => ({
  heading: open.heading ? open.heading.value : '',
  body: open.body.value
});
/**
 * Whether the editor's text differs from what it opened with.
 *
 * @param {object} open The editor.
 * @returns {boolean} True when something was changed.
 */
const editorChanged = open => {
  const now = editorValues(open);
  return now.body !== open.before.body || now.heading !== open.before.heading;
};
/**
 * Guards an action that would lose the open editor.
 *
 * @throws {Error} When a part of the notes is being edited.
 */
const finishEditing = () => {
  if (editor) throw Error(t('Save or cancel the part of the notes you are editing first.'));
};
/**
 * Asks before the page closes with changed text in the open editor.
 *
 * @param {BeforeUnloadEvent} e The close being asked about.
 */
const warnBeforeLeavingEditor = e => {
  if (editor && editorChanged(editor)) e.preventDefault();
};
/**
 * The label of a part another window has open: no new notes reach it, and only that window can save
 * it.
 *
 * @returns {HTMLSpanElement} The label.
 */
function elsewhereLabel() {
  const label = document.createElement('span');
  label.className = 'edited-label';
  label.textContent = t('Open in another window');
  label.title = t(
    'Being edited in another Lectrail window. It gets no new notes until that window saves or cancels.'
  );
  return label;
}
/**
 * An Edit button, disabled while any editor is open here or another window edits this part.
 *
 * @param {string} key The summary's key or a `sectionKey`.
 * @param {string} text What the button says.
 * @param {string} label Its name for screen readers.
 * @param {string} title Its tooltip.
 * @returns {HTMLButtonElement} The button.
 */
function editButton(key, text, label, title) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'section-edit';
  button.textContent = text;
  button.title = title;
  button.setAttribute('aria-label', label);
  button.disabled = !!editor || editedElsewhere() === key;
  button.addEventListener(
    'click',
    attempt(() => openEditor(key))
  );
  return button;
}
/**
 * Builds the inline editor of one part. Ctrl+Enter (Cmd+Enter on a Mac) saves from either field.
 *
 * @param {string} key The summary's key or a `sectionKey`.
 * @param {{ heading: string, body: string }} part The text being edited.
 * @param {import('../shared/types.js').NoteSection|null} section The section, or null for the
 * summary.
 * @returns {object} The form, its heading field (null for the summary), body field, status line and
 * buttons.
 */
function editorForm(key, part, section) {
  const summary = key === SUMMARY_KEY,
    form = document.createElement('form'),
    note = document.createElement('p'),
    bodyLabel = document.createElement('label'),
    body = document.createElement('textarea'),
    line = document.createElement('p'),
    actions = document.createElement('div'),
    save = document.createElement('button'),
    cancel = document.createElement('button');
  form.className = 'section-editor';
  form.setAttribute('aria-label', summary ? t('Edit the lesson summary') : t('Edit section'));
  note.className = 'help';
  if (section) {
    const time = document.createElement('span');
    time.className = 'source-time';
    time.textContent = sectionTime(section);
    note.append(time, ' ');
  }
  note.append(
    summary
      ? t('Recording continues. Notes leave the summary as it is while you edit.')
      : t(
          'Recording continues. This section gets no new notes while you edit; new material goes to a new section. Its timestamp and sources stay.'
        )
  );
  form.append(note);
  let heading = null;
  if (!summary) {
    const label = document.createElement('label');
    heading = document.createElement('input');
    label.textContent = t('Section heading');
    heading.value = part.heading;
    heading.dir = 'auto';
    heading.required = true;
    label.append(heading);
    form.append(label);
  }
  bodyLabel.textContent = summary ? t('Lesson summary') : t('Explanation (Markdown supported)');
  body.value = part.body;
  body.dir = 'auto';
  body.rows = summary ? 4 : 8;
  body.required = !summary;
  bodyLabel.append(body);
  line.className = 'help editor-status';
  line.setAttribute('role', 'status');
  line.setAttribute('aria-live', 'polite');
  actions.className = 'actions';
  save.type = 'submit';
  save.className = 'primary';
  save.textContent = summary ? t('Save summary') : t('Save section');
  cancel.type = 'button';
  cancel.textContent = t('Cancel');
  actions.append(save, cancel);
  form.append(bodyLabel, line, actions);
  form.addEventListener('submit', e => {
    e.preventDefault();
    void attempt(saveEditor)();
  });
  // Ctrl+Enter (Cmd+Enter on a Mac) saves from either field.
  form.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  cancel.addEventListener('click', attempt(cancelEditor));
  return { form, heading, body, status: line, buttons: [save, cancel] };
}
let opening = false;
/**
 * Opens the editor of one part. Only one editor is open at a time.
 *
 * @param {string} key The summary's key or a `sectionKey`.
 * @returns {Promise<void>}
 * @throws {Error} When no lesson is open, another part is being edited, or the lock is refused.
 */
async function openEditor(key) {
  requireSession();
  finishEditing();
  // Two Edit buttons pressed in quick succession open one editor.
  if (opening) return;
  opening = true;
  try {
    await startEditor(key);
  } finally {
    opening = false;
  }
}
/**
 * Locks the part on the lesson and puts its editor in the notes.
 *
 * @param {string} key The summary's key or a `sectionKey`.
 * @returns {Promise<void>}
 * @throws {Error} When the part can't be edited now.
 */
async function startEditor(key) {
  const id = session.id,
    token = crypto.randomUUID();
  const reply = await engine('edit-section', {
    sessionId: id,
    edit: { op: 'lock', token, ...editTarget(key) }
  });
  // The part as it is now, locked: no draft changes it until the editor closes.
  const part = reply?.part;
  if (!part) throw Error(t('This part of the notes cannot be edited right now.'));
  const stored = await get('session:' + id, false);
  // Another lesson was opened while the lock was on its way: that one stays.
  if (session?.id !== id) {
    await editRequest({ sessionId: id, key, token }, 'cancel');
    return;
  }
  session = stored || session;
  const section =
    key === SUMMARY_KEY
      ? null
      : session.result?.sections.find((s, i) => sectionKey(s, i) === key) || null;
  editor = {
    sessionId: id,
    key,
    token,
    before: { heading: part.heading, body: part.body },
    busy: false,
    ...editorForm(key, part, section)
  };
  editor.timer = setInterval(() => void renewEditor(), LOCK_RULES.renewMs);
  window.addEventListener('beforeunload', warnBeforeLeavingEditor);
  await redrawNotes();
  editor.body.focus();
  status(
    key === SUMMARY_KEY
      ? t('Editing the summary. Recording continues.')
      : t('Editing one section. Recording continues; new notes go to a new section.')
  );
}
/**
 * Stops renewing an editor's lock and forgets it. The notes are not redrawn here.
 *
 * @param {object} open The editor.
 */
function closeEditor(open) {
  clearInterval(open.timer);
  if (editor === open) editor = null;
  window.removeEventListener('beforeunload', warnBeforeLeavingEditor);
}
/**
 * Reads the lesson again and redraws it once an editor closed.
 *
 * @param {{ sessionId: string }} open The editor that closed.
 * @returns {Promise<void>}
 */
async function afterEditor(open) {
  const stored = await get('session:' + open.sessionId, false);
  if (stored && session?.id === open.sessionId) session = stored;
  await redrawNotes();
  await render();
}
/**
 * Saves the open part. Only that part is checked (study.js editSection), so notes that arrived
 * while editing never block it. A failure keeps the text in the editor with the reason.
 *
 * @returns {Promise<void>}
 * @throws {Error} When the save is refused or, with auto save on, the vault save fails.
 */
async function saveEditor() {
  const open = editor;
  if (!open || open.busy) return;
  open.busy = true;
  for (const button of open.buttons) button.disabled = true;
  try {
    const reply = await editRequest(open, 'save', {
      before: open.before,
      ...editorValues(open)
    });
    closeEditor(open);
    await afterEditor(open);
    await listSessions();
    const summary = open.key === SUMMARY_KEY;
    status(
      reply?.saved
        ? summary
          ? t(
              'Summary saved. Your edits are protected from automatic rewrites. Recording continues.'
            )
          : t(
              'Section saved. Your edits are protected from automatic rewrites. Recording continues.'
            )
        : summary
          ? t('No changes to save. The summary takes new notes again.')
          : t('No changes to save. The section takes new notes again.')
    );
    if (reply?.saved && settings.autoSave && vault) await saveVault(open.sessionId);
  } catch (error) {
    if (editor === open) open.status.textContent = error.message;
    throw error;
  } finally {
    open.busy = false;
    for (const button of open.buttons) button.disabled = false;
  }
}
/**
 * Closes the editor without saving and releases its lock.
 *
 * @returns {Promise<void>}
 * @throws {Error} When the engine can't be told; the editor is closed anyway.
 */
async function cancelEditor() {
  const open = editor;
  if (!open || open.busy) return;
  closeEditor(open);
  try {
    await editRequest(open, 'cancel');
  } finally {
    await afterEditor(open);
  }
  status(t('Edit canceled. Nothing was changed.'));
}
/**
 * Keeps the lock while the editor is open. A renewal that fails (another window took the part after
 * this lock lapsed, or the part changed meanwhile) says so in the editor and keeps the typed text;
 * the next renewal tries again.
 *
 * @returns {Promise<void>}
 */
async function renewEditor() {
  const open = editor;
  if (!open || open.busy) return;
  try {
    await editRequest(open, 'lock', { before: open.before });
    // Saved or canceled while this renewal was on its way: let go of the lock it renewed.
    if (editor !== open) {
      await editRequest(open, 'cancel');
      return;
    }
    if (open.lapsed) {
      open.status.textContent = '';
      open.lapsed = false;
    }
  } catch (error) {
    if (editor !== open) return;
    open.status.textContent = error.message;
    open.lapsed = true;
  }
}
// A page closed mid-edit lets go of its lock at once when it can; otherwise the lock lapses.
window.addEventListener('pagehide', () => {
  if (!editor) return;
  void chrome.runtime
    .sendMessage({
      target: 'background',
      type: 'ENGINE',
      command: 'edit-section',
      sessionId: editor.sessionId,
      edit: { op: 'cancel', token: editor.token }
    })
    ?.catch?.(() => {});
});
$('editNotes').addEventListener(
  'click',
  attempt(async () => {
    requireSession();
    if (!session.result) throw Error(t('Generate or apply study notes first.'));
    if (editMode) finishEditing();
    editMode = !editMode;
    await redrawNotes();
    status(
      editMode
        ? t('Choose Edit on the summary or a section. Recording continues while you edit.')
        : t('Edit buttons hidden.')
    );
  })
);
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.target !== 'workbench' || !trustedSender(sender, message, lectrailSelf())) return;
  if (message.type === 'ENGINE_UPDATED') {
    // Storage is full: the engine's state could not be stored, so it came along (engine.js state).
    unstoredState = message.state || null;
    void poll();
    return;
  }
  if (message.type === 'BIND_PLAYER') {
    if (running && message.tabId !== tabId) {
      reply({
        error: t('Pause the existing lesson before connecting another player.'),
        code: 'pause-first'
      });
      return;
    }
    tabId = message.tabId;
    if (running) {
      reply({ ok: true });
      return;
    }
    detect().then(
      () => reply({ ok: true }),
      error => reply({ error: error.message, code: error.code })
    );
    return true;
  }
});
hub = setupHub({
  session: () => session,
  settings: () => settings,
  tabId: () => tabId,
  status,
  download,
  background,
  flush: commitPersonal,
  pause,
  finishEditing,
  list: async () => {
    listSignature = '';
    await listSessions();
  },
  open: openLesson,
  changed: id => engine('changed', { sessionId: id }),
  reload: async () => {
    await reread();
    await render(true);
    await listSessions();
    await hub.refresh();
  },
  clear: async () => {
    session = null;
    viewedId = '';
    awaitingNewLesson = true;
    showNoLesson();
    buttons();
    listSignature = '';
    await listSessions();
  }
});
// The fixture page may supply a fetch for the provider calls; the extension never does.
const fixtureContext = globalThis.__LECTRAIL_TEST__ === true && location.hostname === '127.0.0.1';
ai = setupProviderSettings({
  settings: () => settings,
  download,
  fetchImpl: () => (fixtureContext ? globalThis.__providerFetch : undefined)
});
notebook = setupNotebookSettings({
  settings: () => settings,
  background,
  setup: status => readSetup({ get, allUploads }, settings, status)
});
// The Courses view: a course opens its latest lecture at Course & export.
courses = setupCourses({
  settings: () => settings,
  vaultId: () => vaultId,
  vaultName: () => vault?.name || '',
  // A course whose lecture is open (perhaps recording) just shows its Course & export: opening
  // another lecture would pause the recording.
  open: async course => {
    try {
      const here = session && !session.deletedAt && courseKey(session) === course.key;
      if (!here) await openLesson(course.openId);
      courses.close();
      showView('course');
      $('tab-course').focus();
    } catch (error) {
      status(error.message, true);
    }
  },
  retry: async (course, section) => {
    try {
      await uploadsPanel.retry(
        { platform: course.platform, courseId: course.courseId, course: course.title },
        section.number,
        section.title
      );
    } catch (error) {
      status(error.message, true);
    }
  }
});
// The failed upload the banner on Notes is about, for its buttons.
let failedUpload = null;
uploadsPanel = setupNotebookPanel({
  session: () => session,
  settings: () => settings,
  background,
  engine,
  status,
  visible: () => !$('panel-course').hidden,
  preferences: () => {
    openPreferences();
    $('notebookSettings').scrollIntoView({ block: 'start' });
  },
  // A note update waiting for review: Activity is where it is reviewed.
  activity: openActivity,
  // Show the _notebook file looks in the vault folder.
  vault: () => vault,
  vaultId: () => vaultId,
  // The Notes header's line for the open lecture's section (notebook-panel.js notebookHeader).
  header: line => {
    const b = $('notebookStatus');
    b.hidden = !line;
    if (!line) return;
    b.textContent = line.text;
    b.title = line.help;
    b.dataset.state = line.key;
    b.dataset.section = line.number;
  },
  // A section of this course that did not reach Gemini Notebook (notebook-panel.js uploadBanner).
  banner: (banner, course) => {
    failedUpload = banner && { ...banner, course };
    $('uploadBanner').hidden = !banner;
    if (!banner) return;
    // It is read aloud when its words change, so only then are they set.
    if ($('uploadBannerTitle').textContent !== banner.title)
      $('uploadBannerTitle').textContent = banner.title;
    if ($('uploadBannerText').textContent !== banner.text)
      $('uploadBannerText').textContent = banner.text;
    $('uploadRetry').hidden = !banner.retry;
  }
});
/**
 * Opens Course & export at the Gemini Notebook part, at a section.
 *
 * @param {string} number The section's number.
 * @returns {Promise<void>} Resolves once it is shown.
 */
async function showSection(number) {
  showView('course');
  await uploadsPanel.refresh(true);
  const row = document.querySelector(`#uploadSections li[data-section="${number}"]`);
  (row || $('notebookUploads')).scrollIntoView({ block: 'start' });
  (row || $('uploadsHeading')).focus?.();
}
$('notebookStatus').addEventListener(
  'click',
  attempt(() => showSection($('notebookStatus').dataset.section))
);
$('uploadShow').addEventListener(
  'click',
  attempt(() => showSection(failedUpload.number))
);
$('uploadRetry').addEventListener(
  'click',
  attempt(async () => {
    const { course, number, section } = failedUpload;
    await uploadsPanel.retry(course, number, section);
  })
);
guidance = setupGuidance({
  $,
  settings: () => settings,
  effective: () => lessonSettings(session),
  session: () => session,
  running: () => running,
  vault: () => vault,
  vaultId: () => vaultId,
  sample,
  status,
  openPreferences,
  settingsSaved,
  redraw: () => render(true),
  open: openLesson,
  lessonDetails: () => {
    // Docked, they are behind More.
    if (docked && $('moreControls').getAttribute('aria-expanded') !== 'true')
      $('moreControls').click();
    $('lessonDetails').open = true;
    $('course').focus();
  },
  courseProfile: () => {
    showView('course');
    const group = $('profileNoteMode').closest('details');
    if (group) group.open = true;
    $('profileNoteMode').scrollIntoView({ block: 'center' });
    $('profileNoteMode').focus();
  }
});
initializeNavigation();
loadForm();
await guidance.start();
await listSessions();
await poll();
const requestedSession = new URL(location.href).searchParams.get('session');
if (requestedSession) await openLesson(requestedSession);
// Opened docked from the toolbar (Lectrail was last docked, so Chrome opened the panel itself):
// the panel connects the lesson tab beside it, as the toolbar click does for the window.
if (docked && !tabId && !requestedSession && globalThis.chrome?.tabs)
  try {
    const [beside] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!beside) throw Error(t('Open a lesson and click Lectrail’s toolbar icon to connect it.'));
    await background('CONNECT', { tabId: beside.id });
    tabId = beside.id;
    const url = new URL(location.href);
    url.searchParams.set('tab', String(tabId));
    history.replaceState(null, '', url);
  } catch (error) {
    // Chrome lets Lectrail read a site other than the course platforms only after a toolbar
    // click that opens the window, not one that opens this panel.
    status(
      `${error.message} ${t('On another site, choose Open in a window, then click Lectrail’s toolbar icon.')}`,
      true
    );
  }
if (tabId && !sawRecording && !requestedSession && !lessonOpens)
  try {
    await detect();
  } catch (error) {
    status(error.message, true);
  }
opened.resolve();
/**
 * The extension's version. The manifest is the one version source (docs/BRAND.md). A test page has
 * no extension runtime, so it reads the same manifest file over HTTP.
 *
 * @returns {Promise<string>} The version, or '' when neither way works.
 */
async function manifestVersion() {
  try {
    const version = globalThis.chrome?.runtime?.getManifest?.().version;
    if (version) return version;
  } catch {
    // Fall through to the file.
  }
  try {
    return (await (await fetch('manifest.json')).json()).version || '';
  } catch {
    return '';
  }
}
void manifestVersion().then(version => {
  if (version) $('appVersion').textContent = 'v' + version;
  showSupport($('supportLink'));
});
if (docked) {
  document.body.classList.add('docked');
  // The panel's one sticky row: short labels (the full one stays the name and the tooltip), and
  // the note actions in More.
  for (const [id, short] of [
    ['start', t('Start')],
    ['manual', t('Screenshot')],
    ['snip', t('Snip')]
  ]) {
    $(id).setAttribute('aria-label', $(id).textContent);
    $(id).textContent = short;
  }
  $('moreNotes').append($('noteActions'));
  buttons();
}
$('dockPanel').hidden = docked;
$('undockPanel').hidden = !docked;
await hub.refresh();
setInterval(() => void poll(), 1200);

/**
 * @file The service worker. It handles the toolbar click and the remembered layout (study window or
 * side panel), routes messages between the extension's pages, hands out tab-capture stream ids,
 * keeps the toolbar badge, and hosts the AI runner and the upload runner with their alarms.
 *
 * Chrome stops the worker when it is idle, so nothing here may rely on memory across events: the
 * queues and the recording live in storage, and every start resumes them.
 */
import { platformOf } from '../notes/core.js';
import * as db from '../library/db.js';
import { closeKeysToPages, getKey } from '../shared/keys.js';
import {
  KEEP_ALIVE_MS,
  applyReply,
  badgeFor,
  createRunner,
  runnerMessage,
  throttled
} from './ai-runner.js';
import { BADGE_ATTENTION, BADGE_ATTENTION_TEXT } from '../shared/brand.js';
import { createGoogleAuth } from '../notebook/google-auth.js';
import { createNotebookClient, sendTestSource } from '../notebook/notebook-api.js';
import { runNotebookTest } from '../notebook/notebook-setup.js';
import { createUploadRunner } from './upload-runner.js';
import { sectionFile } from '../notebook/section-file.js';
import { DEFAULTS, settingsFrom } from '../shared/settings.js';
import { onSettingsChanged } from '../shared/settings-store.js';
import { SNIP_TEXT, framePlayer } from '../capture/live.js';
import { findLessonTab, seekPlayer } from '../notes/note-links.js';
import { closeSnipOverlay, hostTokens, snipOverlay } from '../content/snip.js';
import { ENGINE_PORT, RESUME_KEY, resumeTab } from '../capture/resume.js';
import { readArticle } from '../content/article.js';
import { WHATS_NEW, updateRecord } from '../ui/whats-new.js';
import { t } from '../shared/i18n.js';
import { BETWEEN_PAGES, tabMessage } from '../shared/tab-errors.js';

void closeKeysToPages();

let creating;
/**
 * Opens the offscreen document that hosts the capture engine, if it isn't open. Calls made while it
 * opens share one creation.
 *
 * @returns {Promise<void>}
 */
async function ensureEngine() {
  if (await chrome.offscreen.hasDocument()) return;
  if (!creating)
    creating = chrome.offscreen
      .createDocument({
        url: 'offscreen.html',
        reasons: ['USER_MEDIA'],
        // English only: Chrome never shows the offscreen justification
        justification:
          'Capture the lesson tab and process durable note jobs while its study window is closed.'
      })
      .finally(() => {
        creating = null;
      });
  await creating;
}

/* ------------------------------ AI runner ------------------------------ */
// Every AI call runs here (ai-runner.js). The queue is the IndexedDB `jobs` store; the alarm
// wakes a stopped worker every 30 seconds while AI jobs wait, and each start resumes them.
const QUEUE_ALARM = 'lectrail-ai-queue';
// Streaming responses and lease renewals call this; an extension API call keeps the worker alive
// (throttled to KEEP_ALIVE_MS, ai-runner.js).
const keepAlive = throttled(() => chrome.runtime.getPlatformInfo().catch(() => {}), KEEP_ALIVE_MS);
/**
 * Keeps the AI queue's alarm set while jobs wait.
 *
 * @param {boolean} pending Whether any AI job is queued or running.
 * @returns {Promise<void>}
 */
async function scheduleQueue(pending) {
  if (!pending) {
    await chrome.alarms.clear(QUEUE_ALARM);
    return;
  }
  if (!(await chrome.alarms.get(QUEUE_ALARM)))
    await chrome.alarms.create(QUEUE_ALARM, { periodInMinutes: 0.5 });
}
/**
 * Shows one of the runner's status lines. They share the capture engine's status record, which the
 * interface shows. The engine writes them when it is open, so they never overwrite its recording
 * state.
 *
 * @param {string} text The line the learner reads.
 * @param {boolean} [error] Whether it reports a failure.
 * @returns {Promise<void>}
 */
async function aiStatus(text, error = false) {
  if (await chrome.offscreen.hasDocument()) {
    const reply = await chrome.runtime
      .sendMessage({ target: 'engine', type: 'ai-status', text, error })
      .catch(() => null);
    if (reply?.ok) return;
  }
  const current = (await db.get('engine-state')) || {};
  await db.put('engine-state', { ...current, message: text, error });
  chrome.runtime.sendMessage({ target: 'workbench', type: 'ENGINE_UPDATED' }).catch(() => {});
}
/**
 * Asks the offscreen document, which holds the lesson being recorded, to apply an AI answer saved
 * on a job. Only a validation failure rejects the answer; other failures retry with the saved
 * answer (`applyReply`).
 *
 * @param {object} options The runner's request.
 * @param {string} options.jobId The job that holds the answer.
 * @param {string} options.owner The lease owner the engine checks before applying.
 * @returns {Promise<{ ok?: boolean, error?: string, invalid?: boolean, retryable?: boolean }>}
 */
async function applyResult({ jobId, owner }) {
  try {
    await ensureEngine();
    const reply = await chrome.runtime.sendMessage({
      target: 'engine',
      type: 'apply',
      jobId,
      owner
    });
    return applyReply(reply);
  } catch (error) {
    return { error: error.message, retryable: true };
  }
}
/**
 * Tells the engine that a note task or transcription of a lecture ended without its answer: a chunk
 * failed on its own, or a task failed and waits for Retry, or was canceled. The engine then drafts
 * the lesson's later evidence (and any remembered end-of-lesson flush). A lecture that was left
 * gets no new evidence to start that pass, so the engine is opened if it has to be: the pass also
 * closes a Hybrid stretch whose rewrite ended and lets the lecture's notes become final.
 *
 * @param {object} options The runner's report.
 * @param {string} options.sessionId The lesson's id.
 * @returns {Promise<void>}
 */
async function noteStopped({ sessionId }) {
  await ensureEngine();
  await chrome.runtime.sendMessage({ target: 'engine', type: 'drafts', sessionId }).catch(() => {});
}
const runner = createRunner({
  store: db,
  getKey,
  applyResult,
  status: aiStatus,
  onPauses: () => refreshBadge(),
  schedule: scheduleQueue,
  keepAlive,
  onChunkFailed: noteStopped,
  onNoteStopped: noteStopped
});

/* --------------------------- Gemini Notebook --------------------------- */
// Google sign-in (google-auth.js) and the Gemini Notebook API (notebook-api.js) run here, where
// the host permissions free the calls from CORS. The access token stays in
// chrome.storage.session; Preferences only ever sees the connection state.
/**
 * The learner's Google OAuth client id from the stored settings.
 *
 * @returns {Promise<string>} An empty string when the settings can't be read.
 */
async function savedClientId() {
  try {
    return settingsFrom((await db.get('settings')) || DEFAULTS).googleClientId;
  } catch {
    return '';
  }
}
const google = createGoogleAuth({
  identity: chrome.identity,
  session: chrome.storage.session,
  local: chrome.storage.local,
  readClientId: savedClientId
});
/**
 * Runs a long action while keeping the worker alive. The sign-in window and a test source's
 * processing can take minutes with no extension event; an extension API call every few seconds
 * prevents Chrome from stopping the worker.
 *
 * @template T
 * @param {() => Promise<T>} action What to run.
 * @returns {Promise<T>} What it returns.
 */
async function staying(action) {
  const timer = setInterval(keepAlive, KEEP_ALIVE_MS);
  try {
    return await action();
  } finally {
    clearInterval(timer);
  }
}
/**
 * A Gemini Notebook API client that signs in through `google` and keeps the worker alive while it
 * waits between polls.
 *
 * @returns {ReturnType<typeof createNotebookClient>}
 */
const notebookClient = () =>
  createNotebookClient({
    getToken: options => google.token(options),
    sleep: ms =>
      new Promise(resolve => {
        keepAlive();
        setTimeout(resolve, ms);
      })
  });
/* ---------------------------- Upload runner ---------------------------- */
// Finished course sections go to Gemini Notebook here (upload-runner.js), in a lane of their own:
// the same queue and lease rules as AI jobs, with their own resume alarm, no AI budget, and
// whether AI notes are on or not. The capture engine and Course & export queue the jobs
// (uploads.js); the engine rewrites a course's _Course.md when its upload states change.
const UPLOAD_ALARM = 'lectrail-upload-queue';
/**
 * Keeps the upload queue's alarm set while sections wait.
 *
 * @param {boolean} pending Whether any upload is queued or running.
 * @returns {Promise<void>}
 */
async function scheduleUploads(pending) {
  if (!pending) {
    await chrome.alarms.clear(UPLOAD_ALARM);
    return;
  }
  if (!(await chrome.alarms.get(UPLOAD_ALARM)))
    await chrome.alarms.create(UPLOAD_ALARM, { periodInMinutes: 0.5 });
}
/**
 * Has the engine rewrite a course's `_Course.md` after its upload states changed, and tells the
 * study window.
 *
 * @param {object} course The course.
 * @param {string} course.platform The course's platform.
 * @param {string} course.courseId The platform's id of the course.
 * @param {object} [options] What happened.
 * @param {string} [options.ended] The number of a section whose upload is done: the engine then
 *   looks for notes of it that changed meanwhile.
 * @returns {Promise<void>}
 */
async function uploadsChanged({ platform, courseId }, { ended } = {}) {
  try {
    await ensureEngine();
    await chrome.runtime.sendMessage({
      target: 'engine',
      type: 'course-index',
      platform,
      courseId,
      ended
    });
  } catch {
    // No vault to write to now; the course's next save writes its _Course.md.
  }
  chrome.runtime.sendMessage({ target: 'workbench', type: 'ENGINE_UPDATED' }).catch(() => {});
}
const uploads = createUploadRunner({
  store: db,
  client: () => notebookClient(),
  // Its PDF is made in the offscreen page.
  pdf: async source => {
    await ensureEngine();
    return sectionFile(source);
  },
  googleStatus: () => google.status(),
  status: aiStatus,
  schedule: scheduleUploads,
  keepAlive,
  onChange: uploadsChanged,
  onPause: () => refreshBadge(),
  owner: runner.owner
});
// Turning upload on (or any settings save) lets waiting sections go.
onSettingsChanged(() => void uploads.pump().catch(() => {}));

/**
 * Answers the messages about the Google connection.
 *
 * @param {{ type: string }} m A runtime message for the worker.
 * @returns {Promise<object|undefined>} The reply, or undefined when the message isn't about Google.
 */
async function googleMessage(m) {
  switch (m.type) {
    case 'GOOGLE_STATUS':
      return google.status();
    case 'GOOGLE_CONNECT': {
      const connected = await staying(() => google.connect());
      // Uploads paused for an ended sign-in resume now.
      void uploads.resume().catch(() => {});
      return connected;
    }
    case 'GOOGLE_DISCONNECT':
      return google.disconnect();
    case 'GOOGLE_TEST':
      // Its result is kept, without the sign-in, for the setup checks (notebook-setup.js).
      return staying(async () =>
        runNotebookTest(db, (await db.get('settings'))?.googleClientId, () =>
          sendTestSource(notebookClient())
        )
      );
    default:
      return undefined;
  }
}

/* ---------------------- Resume after a crash or restart ---------------------- */
// The engine keeps a record of the lecture it records (resume.js RESUME_KEY) and resumes it when
// a new engine loads. Here the worker makes sure a new engine loads when the old one is gone: at
// once when its port drops (its document closed or crashed), at every worker start, at the
// browser's start (onStartup), and on an alarm while recording, in case both stopped together.
const RECORDING_ALARM = 'lectrail-recording';
/**
 * Makes sure an engine is running for the recording on record, so it resumes. Without a recording
 * it clears the recording alarm.
 *
 * @param {object} [options] How hard to check.
 * @param {boolean} [options.ping] Also check an existing offscreen document: one that hasn't ticked
 *   in 20 seconds and doesn't answer within 5 is closed and replaced.
 * @returns {Promise<void>}
 */
async function recoverRecording({ ping = false } = {}) {
  if (!(await db.get(RESUME_KEY))) {
    await chrome.alarms.clear(RECORDING_ALARM);
    return;
  }
  if (await chrome.offscreen.hasDocument()) {
    if (!ping) return;
    // An engine that ticked in the last 20 s is alive; one that doesn't answer either is gone
    // with a document Chrome kept, so it is replaced.
    const state = (await db.get('engine-state')) || {};
    if (state.running && Date.now() - (state.updated || 0) < 20000) return;
    const answer = await Promise.race([
      chrome.runtime.sendMessage({ target: 'engine', type: 'status' }).catch(() => null),
      new Promise(resolve => setTimeout(() => resolve(null), 5000))
    ]);
    if (answer) return;
    await chrome.offscreen.closeDocument().catch(() => {});
  }
  await ensureEngine();
}
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== ENGINE_PORT || port.sender?.id !== chrome.runtime.id) return;
  // Chrome may report the document a moment after the port drops.
  port.onDisconnect.addListener(() =>
    setTimeout(() => void recoverRecording().catch(() => {}), 500)
  );
});
/**
 * The tab of a recording to resume (`resumeTab`), with its content scripts, and a stream id when
 * Chrome still lets Lectrail capture it. After a browser restart that needs a toolbar click on the
 * tab first, and the engine records from captions until then.
 *
 * @param {object} record The engine's request, with what identifies the recorded tab and lesson.
 * @returns {Promise<{ tabId: number, streamId: string|null }|null>} Null while the tab isn't there
 *   or ready; the engine looks again.
 */
async function resumeTarget(record) {
  const tab = resumeTab(await chrome.tabs.query({}), record);
  if (!tab) return null;
  try {
    await inject(tab.id);
    const source = await samplePlayer(tab.id);
    if (!source?.video) return null;
    const streamId =
      source.platform === 'local'
        ? null
        : await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }).catch(() => null);
    return { tabId: tab.id, streamId };
  } catch {
    return null;
  }
}
/**
 * Gives a recording resumed from captions alone its screenshots back: a click on the toolbar icon
 * on the lesson tab lets Chrome capture it.
 *
 * @param {number} tabId The clicked tab.
 * @returns {Promise<void>}
 */
async function resumeScreenshots(tabId) {
  const state = await db.get('engine-state');
  if (!state?.running || !state.needsCapture || state.tabId !== tabId) return;
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  await chrome.runtime.sendMessage({ target: 'engine', type: 'attach', tabId, streamId });
}

/* -------------------------------- Badge -------------------------------- */
let recording = { running: false, lecture: '' };
const recordingRestored = chrome.storage.session
  .get('recording')
  .then(stored => {
    if (stored.recording) recording = stored.recording;
  })
  .catch(() => {});
/**
 * Sets the toolbar badge and tooltip from the recording state and the two queues' pauses.
 *
 * @returns {Promise<void>}
 */
async function refreshBadge() {
  await recordingRestored;
  const badge = badgeFor({
    recording: recording.running,
    lecture: recording.lecture,
    // Resumed after a restart from captions alone: the click that brings screenshots back.
    captionsOnly: recording.running && recording.screenshots === false,
    // A Google sign-in that ended pauses uploads: it needs the learner's attention too.
    pauses: { ...runner.pauses, ...(uploads.pause ? { google: uploads.pause } : {}) }
  });
  await chrome.action.setBadgeText({ text: badge.text });
  await chrome.action.setBadgeBackgroundColor({ color: badge.color });
  await chrome.action.setBadgeTextColor?.({ color: badge.textColor });
  await chrome.action.setTitle({ title: badge.title });
}

/**
 * Puts the content scripts into a lesson tab, in every frame Chrome allows and else in the top one.
 * A local video's page gets none.
 *
 * @param {number} tabId The lesson tab.
 * @returns {Promise<void>}
 * @throws {Error} When Chrome refuses the top frame too.
 */
async function inject(tabId) {
  const local = await chrome.runtime
    .sendMessage({ target: 'local-source', tabId })
    .catch(() => null);
  if (local?.platform === 'local') return;
  // The manifest's content scripts in its order: content.js reads the adapters (npm run check
  // keeps the lists the same).
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content/adapters.js', 'content/content.js']
    });
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content/adapters.js', 'content/content.js']
    });
  }
}
/**
 * One reading of a lesson tab: what the top frame says about the course and lecture, joined with
 * the largest video player in any frame.
 *
 * While it records, a page that isn't there yet counts as a page without a player, which the engine
 * waits for (engine.js `awaitPlayer`), and one that lacks Lectrail's page scripts (another site after a page load) gets them
 * again.
 *
 * @param {number} tabId The lesson tab.
 * @param {{ recording: string, language: string }|null} [captions] The engine's request for the
 *   caption cues of its recording; null when the sample only describes the page.
 * @returns {Promise<object>} The sample. `video` is false when there is no player.
 * @throws {Error} When the tab can't be read, such as one that needs a reload.
 */
async function samplePlayer(tabId, captions = null) {
  const local = await chrome.runtime
    .sendMessage({ target: 'local-source', tabId })
    .catch(() => null);
  if (local?.platform === 'local') return local;
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: captions => globalThis.__lectrailSample?.(captions) || null,
      args: [captions]
    });
  } catch {
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId },
        func: captions => globalThis.__lectrailSample?.(captions) || null,
        args: [captions]
      });
    } catch (error) {
      if (captions && BETWEEN_PAGES.test(error.message)) return { video: false };
      throw error;
    }
  }
  const root = results.find(x => x.frameId === 0)?.result;
  const players = results
    .filter(x => x.result?.video)
    .sort(
      (a, b) =>
        b.result.rect.width * b.result.rect.height - a.result.rect.width * a.result.rect.height
    );
  const player = players[0];
  if (!root && captions) {
    // The page may change once more meanwhile; the next reading tries again.
    await inject(tabId).catch(error => {
      if (!BETWEEN_PAGES.test(error.message)) throw error;
    });
    return { video: false };
  }
  if (!root) throw Error(t('Reload the lesson page, then reconnect Lectrail.'));
  if (!player) return { ...root, video: false };
  return {
    ...player.result,
    ...(player.frameId === 0 ? {} : framePlayer(root, player.result)),
    course: root.course,
    courseId: root.courseId,
    lesson: root.lesson,
    lessonProvisional: root.lessonProvisional,
    module: root.module,
    sectionNumber: root.sectionNumber,
    lectureNumber: root.lectureNumber,
    lectureInSection: root.lectureInSection,
    outline: root.outline,
    sections: root.sections,
    url: root.url,
    platform: root.platform,
    frameId: player.frameId
  };
}

/* ----------------------------- Region snips ----------------------------- */
// The overlay (snip.js) is drawn in the lesson page's top frame. The page has none of Lectrail's
// styles, so it gets the light color tokens read from tokens.css.
let overlayTokens;
/**
 * The light color tokens for the snip overlay, read once from `tokens.css`. The lesson page has
 * none of Lectrail's styles.
 *
 * @returns {Promise<string>} A `:host` rule, or an empty string when the file can't be read.
 */
async function overlayCss() {
  overlayTokens ??= await fetch(chrome.runtime.getURL('styles/tokens.css'))
    .then(r => r.text())
    .then(hostTokens)
    .catch(() => '');
  return overlayTokens;
}
const topFrame = tabId => ({ tabId, frameIds: [0] });
// The shortcut Alt+Shift+R, as the manifest's "commands" names it.
const SNIP_COMMAND = 'snip-region';
/**
 * Takes a region snip of the lecture being recorded, from any window of the browser. Why it can't
 * be taken goes to the status line and, when the active tab is a page Lectrail can reach (the
 * shortcut grants activeTab), onto that page.
 *
 * @param {chrome.tabs.Tab} [tab] The active tab.
 * @returns {Promise<void>}
 */
async function snipShortcut(tab) {
  const reply = (await chrome.offscreen.hasDocument())
    ? await chrome.runtime
        .sendMessage({ target: 'engine', type: 'snip' })
        .catch(error => ({ error: error.message }))
    : { error: SNIP_TEXT.notRecording };
  if (!reply?.error) return;
  await aiStatus(reply.error, true);
  if (tab?.id)
    await chrome.scripting
      .executeScript({
        target: topFrame(tab.id),
        func: snipOverlay,
        args: [{ notice: reply.error, css: await overlayCss() }]
      })
      .catch(() => {});
}
chrome.commands?.onCommand.addListener((command, tab) => {
  if (command === SNIP_COMMAND) void snipShortcut(tab).catch(() => {});
});

/* ------------------------------- Layout ------------------------------- */
// Lectrail opens where it was last used: in the study window, or docked in the side panel beside
// the lesson. The Dock and Open in a window buttons (hub.js) switch it and it is remembered.
// Chrome opens a side panel only straight from a click, before anything is awaited, and a
// waking worker can't read the stored layout that fast. So when docked, Chrome itself opens the
// panel on a toolbar click (the panel behavior, kept across restarts) and the panel connects the
// lesson beside it (workbench.js); action.onClicked doesn't fire then.
const LAYOUT_KEY = 'layout';
/**
 * Remembers where Lectrail opens and sets what a toolbar click does to match.
 *
 * @param {'docked'|'window'} layout The side panel or the study window.
 * @returns {Promise<void>}
 * @throws {Error} When `layout` is neither.
 */
async function applyLayout(layout) {
  if (layout !== 'docked' && layout !== 'window') throw Error(t('Unknown layout.'));
  await chrome.storage.local.set({ [LAYOUT_KEY]: layout });
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: layout === 'docked' });
}
/**
 * Applies the remembered layout; the study window when none is stored.
 *
 * @returns {Promise<void>}
 */
async function restoreLayout() {
  const stored = (await chrome.storage.local.get(LAYOUT_KEY))[LAYOUT_KEY];
  await applyLayout(stored === 'docked' ? 'docked' : 'window');
}
chrome.runtime.onInstalled.addListener(() => void restoreLayout().catch(() => {}));
// An update is noted for the study window's one line about it; a fresh install notes nothing.
chrome.runtime.onInstalled.addListener(details => {
  const record = updateRecord(details, chrome.runtime.getManifest().version);
  if (record) void db.put(WHATS_NEW, record).catch(() => {});
});

/**
 * Prepares a lesson tab Lectrail can record: its content scripts and its own docked panel.
 *
 * @param {chrome.tabs.Tab} tab The lesson tab.
 * @returns {Promise<void>}
 * @throws {Error} When the tab is not a page Lectrail can read.
 */
async function connectTab(tab) {
  if (!tab?.url)
    throw Error(t('Open a lesson on YouTube, Udemy, Coursera, or LinkedIn Learning first.'));
  platformOf(tab.url, true);
  await inject(tab.id);
  await chrome.sidePanel.setOptions({
    tabId: tab.id,
    path: `workbench.html?tab=${tab.id}&docked=1`,
    enabled: true
  });
}

/**
 * Shows the study window for a lesson tab: the open one is pointed at the tab and focused, or a new
 * one opens.
 *
 * @param {number} tabId The lesson tab.
 * @returns {Promise<number>} The study window's id.
 * @throws {Error} With `refused` true when the open window records another lesson.
 */
async function openStudyWindow(tabId) {
  const existing = (await chrome.storage.session.get('workbench')).workbench;
  if (existing) {
    try {
      const bench = await chrome.tabs.get(existing);
      const response = await chrome.runtime.sendMessage({
        target: 'workbench',
        type: 'BIND_PLAYER',
        tabId
      });
      // A refusal (the window records another lesson) is passed on: its `code` says so.
      if (response?.error)
        throw Object.assign(Error(response.error), { refused: response.code === 'pause-first' });
      if (!response?.ok) throw Error(t('Study window is not responding.'));
      await chrome.windows.update(bench.windowId, { focused: true });
      return bench.windowId;
    } catch (error) {
      if (error.refused) throw error;
    }
  }
  const win = await chrome.windows.create({
    url: chrome.runtime.getURL(`workbench.html?tab=${tabId}`),
    type: 'popup',
    width: 1280,
    height: 940,
    focused: true
  });
  await chrome.storage.session.set({ workbench: win.tabs[0].id });
  // In front, also when the click that asked for it came from another window or the side panel.
  await chrome.windows.update(win.id, { focused: true }).catch(() => {});
  await refreshBadge();
  return win.id;
}

/**
 * Closes the side panel beside the lesson: by its tab, or by its window for a panel open for the
 * whole window.
 *
 * @param {object} [panel] Which panel.
 * @param {number} [panel.tabId] Its tab.
 * @param {number} [panel.windowId] Its window.
 * @returns {Promise<boolean>} False when Chrome can't close it (before version 141); the panel then
 *   closes itself.
 */
async function closePanel({ tabId, windowId } = {}) {
  if (typeof chrome.sidePanel.close !== 'function') return false;
  for (const target of [tabId && { tabId }, windowId && { windowId }].filter(Boolean)) {
    try {
      await chrome.sidePanel.close(target);
      return true;
    } catch {
      // Not open for that tab: try its window.
    }
  }
  return false;
}

// Why a click on the icon could do nothing (a page without a lesson, or another lesson while one
// records) shows on the icon this long; then the badge says again what Lectrail is doing.
const CLICK_NOTE_MS = 10000;
let clickNote = null;
chrome.action.onClicked.addListener(async tab => {
  clearTimeout(clickNote);
  try {
    await connectTab(tab);
    void resumeScreenshots(tab.id).catch(() => {});
    await openStudyWindow(tab.id);
    await refreshBadge();
  } catch (error) {
    clickNote = setTimeout(() => void refreshBadge().catch(() => {}), CLICK_NOTE_MS);
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: BADGE_ATTENTION });
    await chrome.action.setBadgeTextColor?.({ color: BADGE_ATTENTION_TEXT });
    await chrome.action.setTitle({
      title: t('Lectrail: needs attention, {message}', { message: tabMessage(error.message) })
    });
  }
});

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return;
  if (m.target !== 'background') return;
  (async () => {
    // Retry in Activity wakes both queues.
    if (m.type === 'AI_KICK' || m.type === 'UPLOAD_KICK') void uploads.pump().catch(() => {});
    if (m.type === 'UPLOAD_KICK') return { ok: true };
    const forRunner = runnerMessage(runner, m);
    if (forRunner !== undefined) return forRunner;
    const forGoogle = await googleMessage(m);
    if (forGoogle !== undefined) return forGoogle;
    switch (m.type) {
      case 'ARTICLE': {
        if (!m.tabId)
          throw Error(t('Connect the article tab using Lectrail’s toolbar icon first.'));
        const result = await chrome.scripting.executeScript({
          target: { tabId: m.tabId },
          func: readArticle
        });
        return result[0].result;
      }
      case 'SAMPLE':
        return samplePlayer(m.tabId, m.captions || null);
      // The engine asks for the snip overlay over the player it measured, and to close it.
      case 'SNIP': {
        const [shown] = await chrome.scripting.executeScript({
          target: topFrame(m.tabId),
          func: snipOverlay,
          args: [
            {
              token: m.token,
              player: m.rect,
              visual: m.visual,
              css: await overlayCss(),
              hint: SNIP_TEXT.hint,
              keys: SNIP_TEXT.keys
            }
          ]
        });
        if (!shown?.result) throw Error(SNIP_TEXT.hidden);
        return { ok: true };
      }
      // A timestamp link in the notes (note-links.js): focus the lesson's own tab and seek it.
      case 'SEEK': {
        const tab = findLessonTab(await chrome.tabs.query({}), m.url, m.tabId);
        if (!tab) return { found: false };
        await chrome.tabs.update(tab.id, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        const seeked = await chrome.scripting
          .executeScript({
            target: { tabId: tab.id, allFrames: true },
            world: 'MAIN',
            func: seekPlayer,
            args: [m.seconds, m.length ?? null]
          })
          .then(results => results.some(r => r.result))
          .catch(() => false);
        // No player to seek, another video, or no access to the page: the tab itself goes to the
        // moment.
        if (!seeked && m.link) await chrome.tabs.update(tab.id, { url: m.link });
        return { found: true, seeked };
      }
      // The docked panel, opened by Chrome from the toolbar, connects the lesson beside it.
      case 'CONNECT':
        await connectTab(await chrome.tabs.get(m.tabId));
        void resumeScreenshots(m.tabId).catch(() => {});
        return { ok: true };
      // The engine looks for the tab of a recording it resumes (engine.js lookForTab).
      case 'RESUME_TAB':
        return resumeTarget(m);
      // Dock beside lesson or Open in a window: the layout to remember, and for the window,
      // the study window itself (the side panel opens itself, in its click).
      case 'LAYOUT': {
        await applyLayout(m.layout);
        if (m.layout !== 'window') return { ok: true };
        // Open in a window: the side panel closes before the window opens, since closing it
        // afterwards brings its browser window back in front of the study window.
        const closed = await closePanel(m.panel);
        const opened = m.tabId ? await openStudyWindow(m.tabId) : null;
        // Where the panel must close itself (before Chrome 141), the study window comes back to
        // the front once it has.
        if (!closed && opened)
          setTimeout(
            () => void chrome.windows.update(opened, { focused: true }).catch(() => {}),
            500
          );
        return { ok: true, closed };
      }
      case 'SNIP_CLOSE':
        await chrome.scripting
          .executeScript({ target: topFrame(m.tabId), func: closeSnipOverlay })
          .catch(() => {});
        return { ok: true };
      case 'ENGINE': {
        // What the recorder holds is gone with its document: nothing to open one for.
        if (m.command === 'save-held' && !(await chrome.offscreen.hasDocument()))
          return { ok: true };
        await ensureEngine();
        if (m.command === 'start') {
          await inject(m.tabId);
          const source = await samplePlayer(m.tabId);
          const local = source.platform === 'local';
          const streamId = local
            ? null
            : await chrome.tabCapture.getMediaStreamId({ targetTabId: m.tabId });
          return chrome.runtime.sendMessage({
            target: 'engine',
            type: 'start',
            streamId,
            tabId: m.tabId,
            sessionId: m.sessionId,
            jobId: m.jobId
          });
        }
        const reply = await chrome.runtime.sendMessage({
          target: 'engine',
          type: m.command,
          sessionId: m.sessionId,
          jobId: m.jobId,
          // A section edit (engine.js editLesson).
          edit: m.edit,
          // A Redraft's choice: { mode, provider, cleanup } (engine.js startRedraft).
          redraft: m.redraft,
          // Retry for one lecture's tasks only (Course & export → Gemini Notebook).
          lectureId: m.lectureId
        });
        // The engine pauses automatic notes and drops a waiting job; a running AI call is
        // aborted here, where it runs.
        if (m.command === 'cancel' && m.jobId) {
          await runner.cancel({ jobId: m.jobId });
          await uploads.cancel({ jobId: m.jobId });
        }
        return reply;
      }
      case 'RECORDING':
        await recordingRestored;
        recording = {
          running: !!m.running,
          lecture: m.running ? String(m.lecture || '') : '',
          screenshots: m.running ? m.screenshots !== false : true
        };
        await chrome.storage.session.set({ recording });
        // While recording, an alarm makes sure an engine that stopped with this worker resumes.
        if (recording.running && !(await chrome.alarms.get(RECORDING_ALARM)))
          await chrome.alarms.create(RECORDING_ALARM, { periodInMinutes: 0.5 });
        await refreshBadge();
        return { ok: true };
      default:
        throw Error(t('Unknown Lectrail command.'));
    }
  })().then(
    value => reply({ value }),
    error => reply({ error: tabMessage(error.message) })
  );
  return true;
});
// A tab closed with its window may be the browser quitting (engine.js leaveSoon).
chrome.tabs.onRemoved.addListener((tabId, info) => {
  chrome.runtime
    .sendMessage({
      target: 'engine',
      type: 'tab-closed',
      tabId,
      windowClosing: !!info?.isWindowClosing
    })
    .catch(() => {});
});
// The engine opens at the browser's start: it requeues saves left running and resumes a
// recording the browser closed in the middle of (resume.js).
chrome.runtime.onStartup.addListener(() => {
  void restoreLayout().catch(() => {});
  ensureEngine()
    .then(() => chrome.runtime.sendMessage({ target: 'engine', type: 'recover' }))
    .catch(() => {});
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === QUEUE_ALARM) void runner.pump().catch(() => {});
  if (alarm.name === UPLOAD_ALARM) void uploads.pump().catch(() => {});
  if (alarm.name === RECORDING_ALARM) void recoverRecording({ ping: true }).catch(() => {});
});
// Every worker start: a recording whose engine is gone gets a new one, which resumes it.
void recoverRecording().catch(() => {});
// Every worker start resumes the queues: jobs leased by a stopped worker are picked up again.
void runner
  .pump()
  .catch(() => {})
  .finally(() => refreshBadge().catch(() => {}));
void uploads
  .pump()
  .catch(() => {})
  .finally(() => refreshBadge().catch(() => {}));

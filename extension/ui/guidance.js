/**
 * @file The study window's help for someone new, and its quiet notices. Each part is a module of
 * its own with its rules as pure functions; this file reads what is stored, draws the parts and
 * listens to their buttons, so workbench.js only calls setupGuidance(), detected() and refresh().
 */
import { fill, guideLink, t } from '../shared/i18n.js';
import { SOURCE_URL } from '../shared/brand.js';
import { get, put, sessions } from '../library/db.js';
import { isObsidianVault } from '../library/vault.js';
import { FOLDER_NOTICE, folderNotice } from '../library/vault-connect.js';
import { keyStatus } from '../shared/keys.js';
import { aiNotesOn } from '../shared/settings.js';
import { saveChanges } from '../shared/settings-store.js';
import { costLine, estimateHourly } from '../ai/note-cost.js';
import { estimateText, lectureEstimate } from '../ai/lecture-estimate.js';
import { SAMPLE_RECORD } from '../notes/sample-lecture.js';
import { WELCOME_RECORD, setupWelcome } from './welcome.js';
import { MODEL_NOTICE, modelNotices, noticeText } from '../ai/model-check.js';
import { keepFocus, leaveRoom } from './focus-care.js';
import { RECHECK_MS, pageUnreadable } from './page-check.js';
import { setupDiagnostics } from './diagnostics-panel.js';
import { setupStoragePanel } from './storage-panel.js';
import { WHATS_NEW, WHATS_NEW_PAGE, whatsNewDue } from './whats-new.js';

/**
 * Wires the notices, the first-run steps, the empty notes, storage care, focus care and the sample
 * card.
 *
 * @param {object} api What the study window provides.
 * @param {(id: string) => HTMLElement} api.$ Element by id.
 * @param {() => import('../shared/types.js').Settings} api.settings The saved preferences.
 * @param {() => import('../shared/types.js').Settings} api.effective The open lesson's own
 *   settings.
 * @param {() => import('../shared/types.js').Lesson|null} api.session The open lesson.
 * @param {() => boolean} api.running Whether a lecture is being recorded.
 * @param {() => FileSystemDirectoryHandle|null} api.vault The connected vault folder.
 * @param {() => string} api.vaultId Its id, new for each folder chosen.
 * @param {() => Promise<object>} api.sample Reads the lesson page now.
 * @param {(text: string, error?: boolean) => void} api.status The status line.
 * @param {() => void} api.openPreferences Opens Preferences.
 * @param {() => Promise<void>} api.settingsSaved Makes the window read the stored settings again.
 * @param {() => Promise<void>} api.redraw Draws the open lesson again.
 * @param {(id: string) => Promise<void>} api.open Opens a saved lesson.
 * @param {() => void} api.lessonDetails Shows the lesson's names.
 * @param {() => void} api.courseProfile Shows the course's note settings.
 * @returns {object} `detected(sample, elsewhere)`, `refresh()`, `vaultImage(frame)`,
 *   `missingText(frame)` and `start()`.
 */
export function setupGuidance(api) {
  const { $ } = api;
  // The last page sample detection read, for the video's length.
  let page = null;

  /**
   * Opens Preferences at one of its controls, with the groups around it expanded.
   *
   * @param {string} id The control's element id.
   */
  function preferences(id) {
    api.openPreferences();
    const control = $(id);
    for (let d = control?.closest('details'); d; d = d.parentElement.closest('details'))
      d.open = true;
    control?.scrollIntoView({ block: 'center' });
    control?.focus();
  }

  /* ---------------------------------- Notices ---------------------------------- */
  /**
   * Draws, replaces or removes one quiet line under the banners. A line is drawn when it appears or
   * its `signature` changes, never on a refresh, so a screen reader says it once.
   *
   * @param {string} key Which notice; one line for each.
   * @param {string|number|false|null|undefined} signature What the line is about; falsy removes it.
   * @param {() => { text: string, elements?: Element[], buttons?: [string, Function][] }} build
   *   Makes the line's content, only when it is drawn.
   */
  function notice(key, signature, build) {
    const shown = $('notices').querySelector(`[data-notice="${key}"]`);
    if (!signature) {
      // Its own button had the focus: the status line takes it, instead of the page losing it.
      if (shown?.contains(document.activeElement)) {
        $('status').tabIndex = -1;
        $('status').focus();
      }
      return void shown?.remove();
    }
    if (shown?.dataset.signature === signature) return;
    const line = document.createElement('div');
    line.className = 'notice-line';
    line.dataset.notice = key;
    line.dataset.signature = signature;
    const { text, elements = [], buttons = [] } = build(),
      p = document.createElement('p');
    fill(p, text, elements);
    line.append(p);
    for (const [label, action] of buttons) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('click', async () => {
        try {
          await action();
        } catch (error) {
          api.status(error.message, true);
        }
      });
      line.append(b);
    }
    if (shown) shown.replaceWith(line);
    else $('notices').append(line);
  }
  /**
   * A link that opens in a new tab.
   *
   * @param {string} href The address.
   * @returns {HTMLAnchorElement} The element, still without words.
   */
  const link = href => {
    const a = document.createElement('a');
    Object.assign(a, { href, target: '_blank', rel: 'noopener' });
    return a;
  };
  /** Says once that Lectrail was updated, and records when it was first shown. */
  async function showWhatsNew() {
    const record = await get(WHATS_NEW),
      due = whatsNewDue(record);
    if (due && !record.shownAt) await put(WHATS_NEW, { ...record, shownAt: Date.now() });
    notice('whats-new', due && record.to, () => ({
      text: t('Lectrail was updated to version {version}. <0>What’s new</0>', {
        version: record.to
      }),
      elements: [link(guideLink(WHATS_NEW_PAGE))],
      buttons: [
        [
          t('Dismiss'),
          async () => {
            await put(WHATS_NEW, { ...(await get(WHATS_NEW)), dismissed: true });
            await showWhatsNew();
          }
        ]
      ]
    }));
  }

  /**
   * Says that the service no longer offers a chosen model, and what answers instead
   * (model-check.js), until another is chosen or the notice is a day old.
   */
  async function showModelNotice() {
    const [gone] = modelNotices(await get(MODEL_NOTICE), api.settings());
    notice('model', gone && `${gone.provider}:${gone.model}:${gone.using}`, () => ({
      text: noticeText(gone),
      buttons: [
        [
          t('Choose a model'),
          () => {
            const { models } = api.settings(),
              step = Object.keys(models[gone.provider]).find(
                key => models[gone.provider][key] === gone.model
              );
            preferences(`${gone.provider}-model-${step}`);
          }
        ]
      ]
    }));
  }
  // A course page Lectrail can't read (page-check.js): read once more a little later, then said,
  // until the page reads well again or it is dismissed. A course the learner already named needs no
  // notice.
  let recheck = 0,
    dismissedPage = '';
  /**
   * Draws or removes the notice about an unreadable course page.
   *
   * @param {boolean} changed Whether to show it.
   */
  const showPageNotice = changed =>
    notice('page', changed && 'changed', () => ({
      text: t(
        'This page changed. Captions still work. Lectrail could not read the course and lecture names, so check them in Lesson details.'
      ),
      buttons: [
        [t('Lesson details'), api.lessonDetails],
        [
          t('Dismiss'),
          () => {
            dismissedPage = page?.url || '';
            showPageNotice(false);
          }
        ]
      ]
    }));
  /**
   * Reads a page that looks unreadable once more before saying so.
   *
   * @param {object} sample The page as content.js read it.
   */
  function checkPage(sample) {
    clearTimeout(recheck);
    const named = $('course').value !== sample.course;
    if (named || sample.url === dismissedPage || !pageUnreadable(sample))
      return showPageNotice(false);
    recheck = setTimeout(async () => {
      const again = await api.sample().catch(() => null);
      if (again?.url === sample.url && page === sample) showPageNotice(pageUnreadable(again));
    }, RECHECK_MS);
  }

  /**
   * Offers the lesson that already holds the page's video in another course, while no lesson is
   * open, so nobody records it twice without meaning to.
   *
   * @param {{ id: string, lesson: string, course: string }|null} lesson Its library index entry, or
   *   null to remove the line.
   */
  const showElsewhere = lesson =>
    notice('elsewhere', lesson?.id, () => ({
      text: t(
        'You already have this video: “{lesson}”, in “{course}”. Open it to go on there, or choose Start learning to make a new lesson of it here.',
        { lesson: lesson.lesson, course: lesson.course }
      ),
      buttons: [[t('Open that lesson'), () => api.open(lesson.id)]]
    }));

  // The connected folder and whether it is an Obsidian vault, looked at once for each folder.
  let folder = { handle: null, isVault: null };
  /**
   * Says that the connected folder doesn't look like an Obsidian vault, until another is chosen, it
   * becomes one or the notice is dismissed. Notes are saved there all the same.
   */
  async function showFolderNotice() {
    const handle = api.vault(),
      id = api.vaultId();
    // Without an answer (Chrome asks for permission first) it is looked at again next time.
    if (folder.handle !== handle || folder.isVault === null)
      folder = { handle, isVault: handle ? await isObsidianVault(handle) : null };
    const due = folder.isVault === false && (await get(FOLDER_NOTICE))?.dismissed !== id;
    notice('folder', due && id, () => ({
      text: folderNotice(handle.name),
      buttons: [
        [t('Change vault'), () => $('chooseVault').click()],
        [
          t('Dismiss'),
          async () => {
            await put(FOLDER_NOTICE, { dismissed: id });
            await showFolderNotice();
          }
        ]
      ]
    }));
  }
  // Back from Obsidian, the folder may have been opened there as a vault.
  addEventListener('focus', () => {
    if (folder.isVault === false) folder = { handle: null, isVault: null };
  });

  /* ------------------------------ First-run setup ------------------------------ */
  const welcome = setupWelcome({
    $,
    status: api.status,
    async read() {
      const [record, stored, lessons, keys, sample] = await Promise.all([
        get(WELCOME_RECORD),
        get('settings'),
        sessions(true),
        keyStatus(),
        get(SAMPLE_RECORD)
      ]);
      return {
        record,
        settings: api.settings(),
        stored: !!stored,
        lessons: lessons.length,
        vault: api.vault()?.name || '',
        keys,
        key: keys.claude || keys.openai,
        sample: !!sample?.openedAt
      };
    },
    async keep(fields) {
      const record = (await get(WELCOME_RECORD)) || {};
      await put(WELCOME_RECORD, { state: 'started', ...record, ...fields(record) });
    },
    async save(changes) {
      await saveChanges(changes);
      // This page doesn't hear its own save (settings-store.js), so it is told.
      await api.settingsSaved();
      showEstimates();
    },
    hourly: settings => costLine({ estimate: estimateHourly(settings, { live: true }) }),
    chooseVault: () => $('chooseVault').click(),
    preferences
  });
  $('openWelcome').addEventListener('click', () => void welcome.show({ focus: true }));

  /* ------------------------------ The empty notes ------------------------------ */
  // Turn on AI notes stands in the empty notes, which workbench.js draws from a copy, so its click
  // is heard on the notes and its state is set wherever it is on the page now.
  $('preview').addEventListener('click', event => {
    if (!event.target.closest('[data-ai-on]')) return;
    // Off for this course only: the course's own setting is what turns them on.
    if (aiNotesOn(api.settings())) api.courseProfile();
    else void welcome.turnOnAi();
  });
  /** The video's length in seconds, from the page or the open lesson; 0 when unknown. */
  const length = () => page?.duration || api.session()?.duration || 0;
  /**
   * Shows Turn on AI notes and the expected cost, in the empty notes and before a lecture starts.
   */
  function showEstimates() {
    const settings = api.effective(),
      on = aiNotesOn(settings),
      offer = $('preview').querySelector('[data-ai-on]'),
      cost = $('preview').querySelector('[data-ai-cost]');
    if (offer) offer.hidden = on;
    if (cost) {
      const text = on
        ? ''
        : estimateText(lectureEstimate({ settings, mode: 'realtime', seconds: length() }));
      if (cost.textContent !== text) cost.textContent = text;
      cost.hidden = !text;
    }
    // Before a lecture starts, with AI notes on: what it is expected to cost.
    const line = $('lectureEstimate'),
      text =
        on && !api.running() && !api.session()?.result
          ? estimateText(lectureEstimate({ settings, seconds: length() }))
          : '';
    if (line.textContent !== text) line.textContent = text;
    line.hidden = !text;
  }

  const storage = setupStoragePanel(api);
  keepFocus(document);
  leaveRoom(document.querySelector('.lesson-control'), document.documentElement, 'block-start');
  leaveRoom($('preferencesFooter'), $('preferencesDialog'), 'block-end');
  setupDiagnostics(api);

  /* ----------------------------- The sample lecture ----------------------------- */
  /**
   * Shows the sample lecture's card while the library is empty, until it is removed. The sample is
   * never in the library itself.
   */
  async function showSampleCard() {
    const [lessons, record] = await Promise.all([sessions(true), get(SAMPLE_RECORD)]);
    $('sampleLibrary').hidden = lessons.length > 0 || !!record?.removed;
  }
  $('removeSample').addEventListener('click', async () => {
    await put(SAMPLE_RECORD, { ...(await get(SAMPLE_RECORD)), removed: true });
    await showSampleCard();
    $('openSample').focus();
    api.status(
      t('Sample removed. Open the sample lecture, at the bottom, shows it again whenever you want.')
    );
  });

  // The help links. The source code's shows once it has an address (brand.js).
  if (SOURCE_URL) $('sourceCode').href = SOURCE_URL;
  $('sourceCode').hidden = !SOURCE_URL;

  return {
    // The page the window connected to (workbench.js detect()).
    detected(sample, elsewhere = null) {
      page = sample;
      showElsewhere(elsewhere);
      showEstimates();
      checkPage(sample);
    },
    async refresh() {
      if (api.session()) showElsewhere(null);
      showEstimates();
      await Promise.all([
        welcome.refresh(),
        showSampleCard(),
        showWhatsNew(),
        showModelNotice(),
        showFolderNotice(),
        storage.refresh()
      ]);
    },
    vaultImage: storage.vaultImage,
    missingText: storage.missingText,
    start: () => welcome.start()
  };
}

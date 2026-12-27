/**
 * @file Copy diagnostics in Activity: reads what diagnostics.js needs and puts its report on the
 * clipboard. The errors this window showed are kept in memory only, the last ones, and go when it
 * closes.
 */
import { t, uiLanguage } from '../shared/i18n.js';
import { allUploads, get, jobs, ledgerRows, sessions, storageHealth } from '../library/db.js';
import { keyStatus } from '../shared/keys.js';
import { PAUSE_RECORD } from '../background/ai-runner.js';
import { settingsFrom } from '../shared/settings.js';
import { structureKey } from '../library/structure.js';
import { permissionState } from '../library/vault.js';
import { diagnosticsReport, sentenceBook, sentencesIn } from './diagnostics.js';

const shownErrors = [];
const KEEP = 20;
/**
 * The line of Lectrail's own code an error came from.
 *
 * @param {string} [stack] The error's stack.
 * @returns {string} Such as `workbench.js:120`, or empty.
 */
const placeOf = stack =>
  String(stack || '')
    .match(/\/([\w-]+\.js):(\d+)/)
    ?.slice(1)
    .join(':') || '';
/**
 * Keeps an error this window showed, for the report. A repeat of the last one is not kept again.
 *
 * @param {string} text What was shown; empty is ignored.
 * @param {string} [stack] The error's stack, for the place in the code.
 */
export function noteError(text, stack = '') {
  if (!text || shownErrors.at(-1)?.text === text) return;
  shownErrors.push({ at: Date.now(), text: String(text), place: placeOf(stack) });
  if (shownErrors.length > KEEP) shownErrors.shift();
}

// Lectrail's own sentences, from the modules and pages this window and the two background parts
// load: read once, when a report is first made.
let book = null;
/**
 * Reads Lectrail's own sentences from the modules and pages this window and the two background
 * parts load, following their imports.
 *
 * @returns {Promise<object[]>} sentenceBook() of them.
 */
async function readBook() {
  const seen = new Set(),
    texts = [];
  /**
   * Reads one module and the Lectrail modules it imports, each once.
   *
   * @param {string} name The module's path.
   * @param {string} from The address the path is relative to.
   */
  async function read(name, from) {
    const { href } = new URL(name, from);
    if (seen.has(href)) return;
    seen.add(href);
    const source = await (await fetch(href)).text();
    texts.push(...sentencesIn(source));
    // Lectrail's own modules: './live.js' beside this one, or '../notes/core.js'.
    const next = [
      ...source.matchAll(/(?:from|import)\s*\(?\s*'(\.\/[\w-]+\.js|\.\.\/[\w-]+\/[\w-]+\.js)'/g)
    ];
    await Promise.all(next.map(([, module]) => read(module, href)));
  }
  await Promise.all(
    ['workbench.js', '../capture/engine.js', '../background/background.js'].map(name =>
      read(name, import.meta.url)
    )
  );
  return sentenceBook(texts);
}

/**
 * The browser's name, version, system and language, as the report takes them.
 *
 * @returns {{ name?: string, version?: string, system?: string, language: string }} Facts that
 *   diagnosticsReport checks against its own lists.
 */
function browserFacts() {
  const data = navigator.userAgentData,
    brand = data?.brands?.find(b => !/Not|Chromium/.test(b.brand)) || data?.brands?.[0],
    agent = navigator.userAgent;
  return {
    name: brand?.brand.replace(/^(?:Google|Microsoft) /, ''),
    version: agent.match(/Chrome\/([\d.]+)/)?.[1] || brand?.version,
    system: data?.platform,
    language: navigator.language
  };
}

/**
 * Collects the window's uncaught errors and wires Copy diagnostics.
 *
 * @param {object} api What the study window provides.
 * @param {(id: string) => HTMLElement} api.$ Element by id.
 * @param {(text: string, error?: boolean) => void} api.status The status line.
 * @param {() => import('../shared/types.js').Lesson|null} api.session The open lesson.
 * @param {() => FileSystemDirectoryHandle|null} api.vault The connected vault folder.
 */
export function setupDiagnostics(api) {
  addEventListener('error', event => noteError(event.message, event.error?.stack));
  addEventListener('unhandledrejection', event =>
    noteError(event.reason?.message || event.reason, event.reason?.stack)
  );
  const matches = query => matchMedia(query).matches;
  /**
   * Reads the stores and builds the report. The book of sentences is read on the first call.
   *
   * @returns {Promise<object>} diagnosticsReport().
   */
  async function report() {
    const session = api.session(),
      outlineKey = session && `outline:${session.platform}:${session.courseId}`;
    book ??= await readBook();
    const vault = api.vault();
    return diagnosticsReport({
      book,
      version: chrome.runtime.getManifest?.().version,
      browser: browserFacts(),
      view: {
        language: uiLanguage(),
        docked: document.body.classList.contains('docked'),
        width: innerWidth,
        height: innerHeight,
        scale: devicePixelRatio,
        dark: matches('(prefers-color-scheme: dark)'),
        reducedMotion: matches('(prefers-reduced-motion: reduce)')
      },
      settings: settingsFrom(await get('settings')),
      keys: await keyStatus(),
      vault: vault ? await permissionState(vault) : 'none',
      lessons: await sessions(true),
      jobs: await jobs(),
      uploads: await allUploads(),
      ledger: await ledgerRows(),
      usage: await get('usage'),
      storage: await storageHealth(),
      engine: await get('engine-state'),
      pauses: await get(PAUSE_RECORD),
      lastBackup: await get('last-backup'),
      shownErrors,
      lecture: {
        session,
        outlineCount: outlineKey ? (await get(outlineKey))?.items?.length : 0,
        structure: session && (await get(structureKey(session.platform, session.courseId)))
      }
    });
  }
  api.$('copyDiagnostics').addEventListener('click', async () => {
    const button = api.$('copyDiagnostics');
    button.disabled = true;
    try {
      await navigator.clipboard.writeText(JSON.stringify(await report(), null, 2));
      api.status(
        t(
          'Diagnostics copied. Paste them into your bug report. They hold no notes, captions, names, addresses or keys.'
        )
      );
    } catch (error) {
      api.status(t('Could not copy the diagnostics: {message}', { message: error.message }), true);
    } finally {
      button.disabled = false;
      button.focus();
    }
  });
}

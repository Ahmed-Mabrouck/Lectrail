/**
 * @file The Gemini Notebook part of Preferences: the upload switch, the learner's OAuth client id,
 * the redirect URI to register, Connect Google account / Disconnect with the connection state, Send
 * a test source, and Updates after upload.
 *
 * The three settings (notebookUpload, googleClientId, uploadUpdates) are fields of the main
 * Preferences form (form="settings"), so the dialog's one Save covers them (settings-save.js).
 * Connecting and the test run in the service worker (background.js, google-auth.js and
 * notebook-api.js); this page never sees the access token, only the connection state. What the part
 * shows for a state is notebookView(), a pure function with unit tests.
 */

import { drawSteps } from '../notebook/notebook-setup.js';
import { locale, t } from '../shared/i18n.js';

const $ = id => document.getElementById(id);
/**
 * A time of day in the interface's language.
 *
 * @param {number} at Epoch milliseconds.
 * @returns {string} Hours and minutes.
 */
const clock = at =>
  new Date(at).toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' });

/** Every sentence the part shows; `connected` is made with the time the sign-in lasts until. */
export const NOTEBOOK_UI_TEXT = Object.freeze({
  noClientId: t(
    'Not connected. Paste your OAuth client id above, save preferences, then choose Connect Google account.'
  ),
  unsavedClientId: t(
    'Save preferences first, so Connect Google account uses the client id you typed.'
  ),
  clearedClientId: t('Save preferences to remove the client id.'),
  notConnected: t('Not connected. Choose Connect Google account to sign in with Google.'),
  clientChanged: t(
    'You connected with another client id. Choose Connect Google account to sign in with this one.'
  ),
  renewable: t(
    'Connected. Lectrail renews the sign-in when it next needs it, while you stay signed in to Google.'
  ),
  ended: t(
    'Your Google sign-in has ended and could not be renewed. Choose Connect Google account to sign in again.'
  ),
  connected: until =>
    t(
      'Connected. This sign-in lasts until {until} and renews by itself while you stay signed in to Google.',
      { until }
    ),
  connecting: t('Finish signing in in the Google window. Lectrail waits for it.'),
  testing: t('Sending a test source. Gemini Notebook can take up to 2 minutes to process it.'),
  disconnecting: t('Disconnecting.'),
  connectedNow: t('Connected to Google. Choose Send a test source to check that upload works.'),
  revoked: t('Disconnected. Google no longer accepts Lectrail’s sign-in.'),
  forgotten: t(
    'Disconnected. Lectrail forgot the sign-in. To remove its access in Google too, open your Google Account’s security settings, then third-party connections.'
  ),
  copied: t('Redirect URI copied. Paste it under Authorized redirect URIs in Google Cloud.'),
  copyFailed: t('Select the redirect URI and copy it.')
});

/**
 * What the part shows. Connect uses the saved client id, so an unsaved one disables it until it is
 * saved.
 *
 * @param {object} options The state to show.
 * @param {object} options.status The service worker's connection state (google-auth.js status()).
 * @param {string} [options.savedClientId] The client id in the saved settings.
 * @param {string} [options.typedClientId] The field as it stands.
 * @param {'connect'|'disconnect'|'test'|''} [options.busy] The action running.
 * @param {(at: number) => string} [options.time] Writes the expiry time.
 * @returns {{ badge: string, state: string, connect: boolean, disconnect: boolean, test: boolean }}
 *   The badge, its sentence and which buttons work.
 */
export function notebookView({
  status,
  savedClientId = '',
  typedClientId = '',
  busy = '',
  time = clock
}) {
  const s = status && typeof status === 'object' ? status : {};
  const saved = String(savedClientId || ''),
    typed = String(typedClientId || '').trim();
  const ended = !!saved && s.ended === true && s.connected !== true;
  const signedIn = !!saved && (s.connected === true || (s.renewable === true && !ended));
  const badge = signedIn ? t('Connected') : t('Not connected');
  let state;
  if (busy === 'connect') state = NOTEBOOK_UI_TEXT.connecting;
  else if (busy === 'disconnect') state = NOTEBOOK_UI_TEXT.disconnecting;
  else if (!saved && !typed) state = NOTEBOOK_UI_TEXT.noClientId;
  else if (s.connected === true && saved && Number.isFinite(s.expiresAt))
    state = NOTEBOOK_UI_TEXT.connected(time(s.expiresAt));
  else if (ended) state = NOTEBOOK_UI_TEXT.ended;
  else if (s.renewable === true && saved) state = NOTEBOOK_UI_TEXT.renewable;
  else if (s.clientChanged === true) state = NOTEBOOK_UI_TEXT.clientChanged;
  else if (saved) state = NOTEBOOK_UI_TEXT.notConnected;
  else state = NOTEBOOK_UI_TEXT.noClientId;
  // The field differs from what is saved: say so after the state.
  const hint =
    typed === saved
      ? ''
      : typed
        ? NOTEBOOK_UI_TEXT.unsavedClientId
        : NOTEBOOK_UI_TEXT.clearedClientId;
  const idle = !busy;
  return {
    badge,
    state: !busy && hint ? `${state} ${hint}` : state,
    connect: idle && !!saved && typed === saved,
    disconnect: idle && (signedIn || ended || s.clientChanged === true),
    test: idle && signedIn
  };
}

/**
 * The redirect URI Google must know: chrome.identity's, which for Lectrail's pinned id is
 * https://ajinmmbiomoebmholhnbgpeeijffjnpb.chromiumapp.org/.
 *
 * @param {object} [chromeApi] The `chrome` object; a stand-in for tests.
 * @returns {string} The address, or empty outside an extension.
 */
export function redirectUri(chromeApi = globalThis.chrome) {
  try {
    const uri = chromeApi?.identity?.getRedirectURL?.();
    if (uri) return uri;
  } catch {
    // Without the identity API, the address is built from the extension id, as Chrome does.
  }
  const id = chromeApi?.runtime?.id;
  return id ? `https://${id}.chromiumapp.org/` : '';
}

/**
 * Wires the Gemini Notebook part of Preferences.
 *
 * @param {object} api What the study window provides.
 * @param {() => import('../shared/types.js').Settings} api.settings The saved preferences.
 * @param {(type: string) => Promise<object>} api.background Sends a message to the service worker
 *   and throws its error.
 * @param {(status: object) => Promise<object>} api.setup The setup steps (notebook-setup.js).
 * @returns {{ load: () => void, refresh: () => Promise<void> }} `load` after the saved settings
 *   changed, `refresh` when Preferences opens.
 */
export function setupNotebookSettings(api) {
  const field = () => $('settings').elements.namedItem('googleClientId');
  const uri = redirectUri();
  let status = {},
    busy = '';
  $('googleRedirect').textContent = uri;

  /**
   * Shows the outcome of the last action, or hides the line.
   *
   * @param {string} text The sentence; empty hides it.
   * @param {boolean} [error] Mark it as a problem.
   */
  function result(text, error = false) {
    const line = $('googleResult');
    line.textContent = text;
    line.hidden = !text;
    line.classList.toggle('notice', !!text && error);
  }

  /** Draws the badge, the state sentence and the buttons. */
  function show() {
    const view = notebookView({
      status,
      savedClientId: api.settings().googleClientId,
      typedClientId: field().value,
      busy
    });
    $('googleBadge').textContent = view.badge;
    $('googleBadge').title = view.state;
    $('googleState').textContent = view.state;
    $('googleConnect').disabled = !view.connect;
    $('googleDisconnect').disabled = !view.disconnect;
    $('googleTest').disabled = !view.test;
  }
  /** Draws the setup steps, each with its check (notebook-setup.js), for the saved settings. */
  async function steps() {
    const setup = await api.setup(status);
    $('setupCount').textContent = setup.summary;
    drawSteps($('setupSteps'), setup);
  }

  /** Reads the connection state from the service worker and draws the part. */
  async function refresh() {
    try {
      status = (await api.background('GOOGLE_STATUS')) || {};
    } catch {
      status = {};
    }
    show();
    await steps().catch(() => {});
  }

  /**
   * Runs one action at a time; the buttons wait while it runs.
   *
   * @param {'connect'|'disconnect'|'test'} kind Which action.
   * @param {() => Promise<void>} action The work; its error is shown in the result line.
   */
  async function run(kind, action) {
    if (busy) return;
    busy = kind;
    show();
    try {
      await action();
    } catch (error) {
      result(error.message, true);
    } finally {
      busy = '';
      await refresh();
    }
  }

  field().addEventListener('input', show);
  $('googleConnect').addEventListener('click', () =>
    run('connect', async () => {
      result('');
      status = (await api.background('GOOGLE_CONNECT')) || {};
      result(NOTEBOOK_UI_TEXT.connectedNow);
    })
  );
  $('googleDisconnect').addEventListener('click', () =>
    run('disconnect', async () => {
      result('');
      const after = (await api.background('GOOGLE_DISCONNECT')) || {};
      status = after;
      result(after.revoked ? NOTEBOOK_UI_TEXT.revoked : NOTEBOOK_UI_TEXT.forgotten);
    })
  );
  $('googleTest').addEventListener('click', () =>
    run('test', async () => {
      result(NOTEBOOK_UI_TEXT.testing);
      const outcome = (await api.background('GOOGLE_TEST')) || {};
      result(
        outcome.message || t('The test did not finish. Try again.'),
        outcome.ok !== true && outcome.state !== 'PROCESSING'
      );
    })
  );
  $('copyGoogleRedirect').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(uri);
      result(NOTEBOOK_UI_TEXT.copied);
    } catch {
      getSelection()?.selectAllChildren($('googleRedirect'));
      result(NOTEBOOK_UI_TEXT.copyFailed);
    }
  });

  // load(): the saved settings changed (a save, or another window); refresh(): Preferences
  // opened, so an earlier action's result is cleared. Both ask the service worker for the
  // connection state.
  return {
    load: () => {
      show();
      void refresh();
    },
    refresh: () => {
      if (!busy) result('');
      return refresh();
    }
  };
}

/**
 * @file The steps of Gemini Notebook's setup, each with a check, so the learner sees which one is
 * missing. Uploading by itself is optional: Copy section source and the `_notebook` files work with
 * no Google setup. When Lectrail is to upload, the steps are: the OAuth client id saved, signed in
 * to Google, a test source Active (or a section already Active), and upload turned on. The rules
 * are pure functions with unit tests; Preferences → Gemini Notebook and Course & export draw them
 * (`drawSteps`).
 */

import { googleReady } from './uploads.js';
import { t } from '../shared/i18n.js';

/**
 * The record (in `records`) of the last Send a test source: `{ at, clientId, state, ok, message }`.
 * The service worker writes it (background.js); it holds no token.
 */
export const NOTEBOOK_TEST_KEY = 'notebook-test';

/** The words of the setup steps. */
export const SETUP_TEXT = Object.freeze({
  intro: t(
    'Optional. Lectrail uploads each finished section by itself once these steps are done. Copy section source and the _notebook files work without them.'
  ),
  client: {
    label: t('OAuth client id saved'),
    done: t('Saved in Preferences → Gemini Notebook.'),
    todo: t(
      'Create an OAuth client in your Google Cloud project (see Export to Gemini Notebook in the usage guide), paste its id under Preferences → Gemini Notebook, and save.'
    )
  },
  signedIn: {
    label: t('Signed in to Google'),
    done: t('Lectrail can sign in to Gemini Notebook with your Google account.'),
    todo: t('Choose Connect Google account under Preferences → Gemini Notebook.'),
    blocked: t('Save the OAuth client id first.')
  },
  test: {
    label: t('Test source Active'),
    done: t('A test source became Active in Gemini Notebook with this client.'),
    doneSection: t('A section of a course is Active in Gemini Notebook.'),
    failed: message =>
      message
        ? t(
            'The last test didn’t become Active: {message} Choose Send a test source under Preferences → Gemini Notebook again.',
            { message }
          )
        : t(
            'The last test didn’t become Active. Choose Send a test source under Preferences → Gemini Notebook again.'
          ),
    todo: t(
      'Choose Send a test source under Preferences → Gemini Notebook, and wait until it says Active.'
    ),
    blocked: t('Sign in to Google first.')
  },
  upload: {
    label: t('Upload turned on'),
    done: t('Upload each finished section to Gemini Notebook is on.'),
    todo: t(
      'Turn on Upload each finished section to Gemini Notebook under Preferences → Gemini Notebook. It is off by default.'
    )
  },
  count: (done, all) => t('{done} of {all} steps done', { done, all }),
  ready: t('Upload is set up and on.')
});

/**
 * The steps and where the learner is.
 *
 * @param {object} [facts] What is known.
 * @param {object} [facts.settings] The saved settings.
 * @param {object|null} [facts.google] The service worker's connection state (google-auth.js
 *   `status`).
 * @param {object|null} [facts.test] The `NOTEBOOK_TEST_KEY` record.
 * @param {boolean} [facts.active] Whether any course section is Active in Gemini Notebook (the
 *   uploads ledger).
 * @returns {object} `steps` (each `{ key, label, done, help }`), `next` (the first step not done,
 *   or null), `ready` and `summary`.
 */
export function setupSteps({ settings = {}, google = null, test = null, active = false } = {}) {
  const clientId = String(settings.googleClientId || '').trim(),
    client = !!clientId,
    signedIn = client && googleReady(google),
    tested = !!test && test.clientId === clientId && test.state === 'ACTIVE',
    testFailed = !!test && test.clientId === clientId && !tested,
    proved = tested || !!active,
    on = !!settings.notebookUpload;
  const steps = [
    {
      key: 'client',
      label: SETUP_TEXT.client.label,
      done: client,
      help: client ? SETUP_TEXT.client.done : SETUP_TEXT.client.todo
    },
    {
      key: 'signedIn',
      label: SETUP_TEXT.signedIn.label,
      done: signedIn,
      help: signedIn
        ? SETUP_TEXT.signedIn.done
        : client
          ? SETUP_TEXT.signedIn.todo
          : SETUP_TEXT.signedIn.blocked
    },
    {
      key: 'test',
      label: SETUP_TEXT.test.label,
      done: proved,
      help: tested
        ? SETUP_TEXT.test.done
        : active
          ? SETUP_TEXT.test.doneSection
          : !signedIn
            ? SETUP_TEXT.test.blocked
            : testFailed
              ? SETUP_TEXT.test.failed(test.message)
              : SETUP_TEXT.test.todo
    },
    {
      key: 'upload',
      label: SETUP_TEXT.upload.label,
      done: on,
      help: on ? SETUP_TEXT.upload.done : SETUP_TEXT.upload.todo
    }
  ];
  const done = steps.filter(x => x.done).length;
  return {
    steps,
    next: steps.find(x => !x.done) || null,
    ready: done === steps.length,
    summary: done === steps.length ? SETUP_TEXT.ready : SETUP_TEXT.count(done, steps.length)
  };
}

/**
 * Runs Send a test source and keeps its result for the setup checks: what it answered, or its
 * error, with the client id it used. Never the sign-in. An error is thrown again.
 *
 * @param {object} db The library (db.js).
 * @param {string} clientId The OAuth client id used.
 * @param {() => Promise<object>} send Sends the test.
 * @param {number} [now] Epoch milliseconds.
 * @returns {Promise<object>} What `send` answered.
 * @throws {Error} What `send` threw.
 */
export async function runNotebookTest(db, clientId, send, now = Date.now()) {
  const keep = fields =>
    db.put(NOTEBOOK_TEST_KEY, { at: now, clientId: String(clientId || '').trim(), ...fields });
  try {
    const result = await send();
    await keep({ state: result.state, ok: result.ok, message: result.message });
    return result;
  } catch (error) {
    await keep({ state: 'ERROR', ok: false, message: error.message }).catch(() => {});
    throw error;
  }
}

/**
 * Where the steps stand now, read from the store: the last test and the uploads ledger.
 *
 * @param {object} db The library (db.js).
 * @param {object} settings The saved settings.
 * @param {object|null} google The connection state.
 * @returns {Promise<object>} As `setupSteps` returns it.
 */
export async function readSetup(db, settings, google) {
  const [test, records] = await Promise.all([db.get(NOTEBOOK_TEST_KEY), db.allUploads()]);
  return setupSteps({ settings, google, test, active: anyActive(records) });
}

/**
 * Whether any section of any course is Active in Gemini Notebook.
 *
 * @param {import('../shared/types.js').UploadRecord[]} [records] From db.js `allUploads`.
 * @returns {boolean} True when one is, or has been uploaded.
 */
export const anyActive = records =>
  (records || []).some(r =>
    Object.values(r?.sections || {}).some(x => x?.state === 'active' || !!x?.uploadedAt)
  );

/**
 * Draws the steps into a list: each a line with its check, label and sentence. The check is a word
 * for screen readers ("Done", "To do") and a mark on screen.
 *
 * @param {HTMLOListElement} list The list to fill; what it held is replaced.
 * @param {object} view From `setupSteps`.
 */
export function drawSteps(list, view) {
  const items = view.steps.map(step => {
    const item = document.createElement('li'),
      mark = document.createElement('span'),
      label = document.createElement('strong'),
      help = document.createElement('span');
    item.className = 'check-step';
    item.dataset.step = step.key;
    item.dataset.done = String(step.done);
    if (view.next?.key === step.key) item.setAttribute('aria-current', 'step');
    mark.className = 'check-mark';
    mark.setAttribute('aria-hidden', 'true');
    mark.textContent = step.done ? '✓' : '';
    label.textContent = step.label;
    help.className = 'help';
    help.textContent = step.help;
    const state = document.createElement('span');
    state.className = 'sr-only';
    state.textContent = `${step.done ? t('Done:') : t('To do:')} `;
    item.append(mark, state, label, ' ', help);
    return item;
  });
  list.replaceChildren(...items);
}

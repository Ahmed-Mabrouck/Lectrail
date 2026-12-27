/**
 * @file A small client for the Gemini Notebook API (NotebookLM), over fetch. It runs in the service
 * worker. The host permission for notebook.googleapis.com is there for the file upload: when that
 * address refuses, its answer has no CORS header, and an expired sign-in would look like no answer
 * at all. Every call carries a bearer token from google-auth.js; a 401 renews it once, silently.
 *
 * Google's errors become plain sentences with a `code` the caller can act on: `workspace` (a
 * Workspace account, refused during the preview), `no-account` (the account never opened
 * notebook.google.com), `renew` (the sign-in ended, Connect again), `rate-limit` (too many calls;
 * `retryAfterMs` says how long to wait), `api-disabled` (the API is not turned on in the Google
 * Cloud project), `scope` (the sign-in lacks the Gemini Notebook scope), `invalid` (refused as
 * invalid, 400), `not-found` (no such notebook or source), `denied` (another 403), `unavailable`
 * (Google's side failed, 5xx; try later), `unreachable` (no answer: offline, or timed out) and
 * `too-large` (a source over Google's size limits, refused before sending).
 *
 * The API can't update or delete a source, or delete a notebook; there are no calls for that.
 */

import { t } from '../shared/i18n.js';
import { SOURCE_LIMITS } from './notebook-source.js';

/** The API's base address. */
export const NOTEBOOK_API = 'https://notebook.googleapis.com/v1';
/** Where files go. */
const NOTEBOOK_UPLOADS = 'https://notebook.googleapis.com/upload/v1';

/** The largest file one source may be: 200 MiB. */
const FILE_LIMIT = 200 * 1024 * 1024;

/**
 * Polling a new source: 2 s, growing ×1.5 to 10 s, for up to 2 minutes. The fields are in
 * milliseconds except `factor`.
 */
export const POLL = Object.freeze({ first: 2000, factor: 1.5, max: 10_000, timeout: 120_000 });

/** Items asked for per page of a list. */
const PAGE_SIZE = 100;

/** A stop for a list that never ends. */
const MAX_PAGES = 1000;

/** The longest one request may take, in milliseconds. */
const REQUEST_TIMEOUT_MS = 30_000;
/** A file gets more time for its size, as on a slow line: 50 KB a second. */
const UPLOAD_BYTES_PER_MS = 50;

/** The wait, in milliseconds, when Google says to slow down but not for how long. */
const DEFAULT_RETRY_MS = 60_000;

/** The messages that don't quote Google. */
const NOTEBOOK_TEXT = Object.freeze({
  workspace: t(
    'Gemini Notebook accepts only personal Google accounts during its preview, and this is a Workspace account. Disconnect, then connect with a personal Google account.'
  ),
  noAccount: t(
    'This Google account has not used Gemini Notebook yet. Open notebook.google.com once with it, then try again.'
  ),
  renew: t(
    'Your Google sign-in has ended. Choose Connect Google account under Preferences → Gemini Notebook to sign in again.'
  ),
  apiDisabled: t(
    'The Gemini Notebook API is not turned on in your Google Cloud project. Enable it there, wait a few minutes, then try again.'
  ),
  scope: t(
    'Your Google sign-in does not include Gemini Notebook. Disconnect, then connect again and allow Gemini Notebook access.'
  ),
  notFound: t(
    'Gemini Notebook could not find that notebook or source. It may have been deleted in Gemini Notebook.'
  ),
  unreachable: t(
    'Lectrail could not reach Gemini Notebook. Check your internet connection, then try again.'
  ),
  unreadable: t('Gemini Notebook sent an answer Lectrail could not read. Try again later.'),
  tooLarge: t(
    'This source is too large for Gemini Notebook, which takes at most 1,000,000 bytes and 500,000 words per source.'
  ),
  fileTooLarge: t(
    'This section’s PDF is too large for Gemini Notebook, which takes at most 200 MB per file. To send its notes alone, turn off Upload the notes’ screenshots too under Preferences → Gemini Notebook, then choose Retry.'
  ),
  badId: t('Lectrail has no valid Gemini Notebook id for this request.')
});

/**
 * A failed call, with a `code` (see the top of the file), the HTTP `status` (0 when there was no
 * answer), `retryable` and, for a rate limit, `retryAfterMs`.
 */
export class NotebookError extends Error {
  constructor(message, { code, status = 0, retryAfterMs, retryable = false } = {}) {
    super(message);
    this.name = 'NotebookError';
    this.code = code;
    this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
    this.retryable = retryable;
  }
}

/**
 * Milliseconds as whole seconds, at least 1.
 *
 * @param {number} ms The wait.
 * @returns {number} Seconds.
 */
const seconds = ms => Math.max(1, Math.ceil(ms / 1000));

/**
 * One line of at most 200 characters, to quote Google in a message.
 *
 * @param {*} text Google's words.
 * @returns {string} The line.
 */
const short = text => {
  const one = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  return one.length > 200 ? one.slice(0, 199) + '…' : one;
};

/**
 * Removes the token from a message, in case anything ever echoes it back.
 *
 * @param {string} text The message.
 * @param {string} [token] The bearer token.
 * @returns {string} The message without it.
 */
const scrub = (text, token) => (token ? String(text).split(token).join('[token hidden]') : text);

/**
 * How long Google asks to wait: RetryInfo's `retryDelay` (`30s`, `1.5s`) in the error body, else
 * the `Retry-After` header (seconds or a date), else a minute.
 *
 * @param {object|null} body The parsed error answer.
 * @param {Headers} [headers] The answer's headers.
 * @param {number} [now] Epoch milliseconds, for a date in the header.
 * @returns {number} Milliseconds.
 */
export function retryDelayMs(body, headers, now = Date.now()) {
  const details = body?.error?.details;
  for (const detail of Array.isArray(details) ? details : []) {
    const match = /^(\d+(?:\.\d+)?)s$/.exec(String(detail?.retryDelay ?? ''));
    if (match) return Math.ceil(Number(match[1]) * 1000);
  }
  const header = headers?.get?.('retry-after');
  if (header) {
    if (/^\d+$/.test(header.trim())) return Number(header) * 1000;
    const at = Date.parse(header);
    if (Number.isFinite(at)) return Math.max(0, at - now);
  }
  return DEFAULT_RETRY_MS;
}

/**
 * The error for a failed answer.
 *
 * @param {number} status The HTTP status.
 * @param {object|null} body The parsed JSON, or null.
 * @param {Headers} [headers] The answer's headers.
 * @param {string} [token] The bearer token, removed from anything quoted.
 * @returns {NotebookError} With the message and `code`.
 */
export function notebookError(status, body, headers, token) {
  const error = body?.error && typeof body.error === 'object' ? body.error : {};
  const message = typeof error.message === 'string' ? scrub(error.message, token) : '';
  const reasons = (Array.isArray(error.details) ? error.details : [])
    .map(detail => detail?.reason)
    .filter(Boolean);
  const said = text =>
    [error.status, message, ...reasons].some(v => String(v ?? '').includes(text));
  const make = (text, code, extra = {}) => new NotebookError(text, { code, status, ...extra });
  // Google's own words, for the messages that quote them: one line, without its final stop.
  const detail = message ? short(message).replace(/[.\s]+$/, '') : '';
  const values = { detail };
  if (status === 403 && said('WORKSPACE_ACCOUNT_NOT_SUPPORTED'))
    return make(NOTEBOOK_TEXT.workspace, 'workspace');
  if (status === 404 && /account not found/i.test(message))
    return make(NOTEBOOK_TEXT.noAccount, 'no-account');
  if (status === 401) return make(NOTEBOOK_TEXT.renew, 'renew');
  if (status === 429 || error.status === 'RESOURCE_EXHAUSTED') {
    const retryAfterMs = retryDelayMs(body, headers);
    return make(
      t('Gemini Notebook asked Lectrail to slow down. Try again in {seconds} s.', {
        seconds: seconds(retryAfterMs)
      }),
      'rate-limit',
      { retryAfterMs, retryable: true }
    );
  }
  if (
    status === 403 &&
    (said('SERVICE_DISABLED') ||
      said('ACCESS_NOT_CONFIGURED') ||
      /has not been used in project|is disabled/i.test(message))
  )
    return make(NOTEBOOK_TEXT.apiDisabled, 'api-disabled');
  if (
    status === 403 &&
    (said('ACCESS_TOKEN_SCOPE_INSUFFICIENT') || /insufficient.*scope/i.test(message))
  )
    return make(NOTEBOOK_TEXT.scope, 'scope');
  if (status === 400)
    return make(
      message
        ? t('Gemini Notebook refused the request as invalid: {detail}.', values)
        : t('Gemini Notebook refused the request as invalid.'),
      'invalid'
    );
  if (status === 404) return make(NOTEBOOK_TEXT.notFound, 'not-found');
  if (status === 403)
    return make(
      message
        ? t(
            'Google refused access to Gemini Notebook: {detail}. Check that your Google account is a test user of your Google Cloud app.',
            values
          )
        : t(
            'Google refused access to Gemini Notebook. Check that your Google account is a test user of your Google Cloud app.'
          ),
      'denied'
    );
  if (status >= 500)
    return make(
      t(
        'Gemini Notebook is not answering right now (error {status}). Try again in a few minutes.',
        {
          status
        }
      ),
      'unavailable',
      { retryable: true }
    );
  return make(
    message
      ? t('Gemini Notebook answered with error {status}: {detail}.', { status, detail })
      : t('Gemini Notebook answered with error {status}.', { status }),
    'failed'
  );
}

/** What a notebook's or source's id may hold, so nothing else can reach a request path. */
const ID = /^[A-Za-z0-9_-]+$/;

/**
 * A notebook's resource name, `notebooks/<id>`.
 *
 * @param {string|{ name: string }} notebook An id, a resource name or a notebook object.
 * @returns {string} The path.
 * @throws {NotebookError} When the id isn't valid.
 */
export function notebookPath(notebook) {
  const id = String(notebook?.name ?? notebook ?? '').replace(/^notebooks\//, '');
  if (!ID.test(id)) throw new NotebookError(NOTEBOOK_TEXT.badId, { code: 'invalid' });
  return `notebooks/${id}`;
}

/**
 * A source's resource name, `notebooks/<id>/sources/<sid>`.
 *
 * @param {string|{ name: string }} notebook The source's notebook.
 * @param {string|{ name: string }} source A source id or name, or a source object.
 * @returns {string} The path.
 * @throws {NotebookError} When an id isn't valid.
 */
export function sourcePath(notebook, source) {
  const name = String(source?.name ?? source ?? '');
  if (/^notebooks\/[A-Za-z0-9_-]+\/sources\/[A-Za-z0-9_-]+$/.test(name)) return name;
  if (!ID.test(name)) throw new NotebookError(NOTEBOOK_TEXT.badId, { code: 'invalid' });
  return `${notebookPath(notebook)}/sources/${name}`;
}

/**
 * A notebook's or source's name as shown, in either spelling the API uses.
 *
 * @param {object} [item] A notebook or source.
 * @returns {string} Empty when it has none.
 */
export const displayName = item => item?.displayName ?? item?.display_name ?? '';

/**
 * A source's state as `ACTIVE`, `FAILED` or `PROCESSING` (or what Google said, if it is something
 * else).
 *
 * @param {object} [source] The source.
 * @returns {string} The state.
 */
export function sourceState(source) {
  const state = String(source?.state ?? '').toUpperCase();
  if (/(^|_)ACTIVE$/.test(state)) return 'ACTIVE';
  if (/(^|_)FAILED$/.test(state)) return 'FAILED';
  if (!state || /(^|_)PROCESSING$/.test(state) || /UNSPECIFIED$/.test(state)) return 'PROCESSING';
  return state;
}

/**
 * Whether Google has finished with a source.
 *
 * @param {object} source The source.
 * @returns {boolean} True once Active or Failed.
 */
const sourceSettled = source => ['ACTIVE', 'FAILED'].includes(sourceState(source));

/**
 * A failed source's reason, as one line.
 *
 * @param {object} [source] The source.
 * @returns {string} Empty when Google gave none.
 */
export const sourceErrorText = source =>
  short(
    typeof source?.error === 'string'
      ? source.error
      : source?.error?.message || source?.error?.status || ''
  );

/**
 * Checks a Markdown source against Google's limits before it is sent.
 *
 * @param {string} content The Markdown.
 * @returns {{ bytes: number, words: number }} Its size.
 * @throws {NotebookError} With `code` `too-large`.
 */
function checkSourceSize(content) {
  const bytes = new TextEncoder().encode(content).length;
  const words = (content.match(/\S+/g) || []).length;
  if (bytes > SOURCE_LIMITS.bytes || words > SOURCE_LIMITS.words)
    throw new NotebookError(NOTEBOOK_TEXT.tooLarge, { code: 'too-large' });
  return { bytes, words };
}

/**
 * A pause.
 *
 * @param {number} ms Milliseconds.
 * @returns {Promise<void>} Resolves after it.
 */
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * The calls Lectrail makes. Every method is async, so a bad id or an oversized source rejects like
 * an API error.
 *
 * @param {object} options What to run on.
 * @param {(options: { renew: boolean }) => Promise<string>} options.getToken A bearer token
 *   (google-auth.js `token`).
 * @param {typeof fetch} [options.fetchImpl] Injected in tests.
 * @param {(ms: number) => Promise<void>} [options.sleep] Injected in tests; also where the service
 *   worker keeps itself awake.
 * @param {() => number} [options.now] Epoch milliseconds.
 * @param {number} [options.timeoutMs] The longest one request may take.
 * @returns {object} `createNotebook`, `listNotebooks`, `getNotebook`, `createSource`,
 *   `uploadSource`, `getSource`, `listSources` and `waitForSource`.
 */
export function createNotebookClient({
  getToken,
  fetchImpl = (...args) => fetch(...args),
  sleep = wait,
  now = () => Date.now(),
  timeoutMs = REQUEST_TIMEOUT_MS
}) {
  /**
   * One request.
   *
   * @param {string} method The HTTP method.
   * @param {string} path The path below the API's base.
   * @param {object} [options] `body` (sent as JSON), `query`, and `file` (`type` and `content`, a
   *   Blob, sent to the upload address instead).
   * @param {boolean} [renewed] The token was already renewed for this request.
   * @returns {Promise<object>} The answer.
   * @throws {NotebookError} For every failure.
   */
  async function call(method, path, { body, query, file } = {}, renewed = false) {
    const token = await getToken({ renew: renewed });
    const url = new URL(`${file ? NOTEBOOK_UPLOADS : NOTEBOOK_API}/${path}`);
    for (const [key, value] of Object.entries(query || {}))
      if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
    let response;
    try {
      response = await fetchImpl(url.href, {
        method,
        headers: {
          // English only: a request header
          Authorization: `Bearer ${token}`,
          ...(file
            ? { 'Content-Type': file.type }
            : body
              ? { 'Content-Type': 'application/json; charset=utf-8' }
              : {})
        },
        body: file ? file.content : body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(
          timeoutMs + Math.ceil((file?.content.size || 0) / UPLOAD_BYTES_PER_MS)
        )
      });
    } catch {
      throw new NotebookError(NOTEBOOK_TEXT.unreachable, { code: 'unreachable', retryable: true });
    }
    // The answer as JSON: {} when empty, null when it can't be read.
    let data;
    try {
      const text = await response.text();
      data = text ? JSON.parse(text) : {};
    } catch {
      data = null;
    }
    if (response.ok) {
      if (!data || typeof data !== 'object')
        throw new NotebookError(NOTEBOOK_TEXT.unreadable, {
          code: 'unreadable',
          status: response.status,
          retryable: true
        });
      return data;
    }
    // An expired token: renew once, silently, and try again. A 401 means nothing was done.
    if (response.status === 401 && !renewed) return call(method, path, { body, query, file }, true);
    throw notebookError(response.status, data, response.headers, token);
  }

  /**
   * Every item of a paged list.
   *
   * @param {string} path The list's path.
   * @param {string} field The answer's field that holds the items.
   * @returns {Promise<object[]>} The items.
   */
  async function allPages(path, field) {
    const items = [],
      seen = new Set();
    let pageToken;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await call('GET', path, { query: { pageSize: PAGE_SIZE, pageToken } });
      items.push(...(Array.isArray(data[field]) ? data[field] : []));
      pageToken = data.nextPageToken;
      if (!pageToken || seen.has(pageToken)) break;
      seen.add(pageToken);
    }
    return items;
  }

  // Every method is async, so a bad id or an oversized source rejects like an API error.
  const createNotebook = async name =>
    call('POST', 'notebooks', { body: { display_name: String(name) } });
  const listNotebooks = async () => allPages('notebooks', 'notebooks');
  const getNotebook = async notebook => call('GET', notebookPath(notebook));

  /**
   * Adds a Markdown source to a notebook: UTF-8, within `SOURCE_LIMITS`.
   *
   * @param {string|{ name: string }} notebook The notebook.
   * @param {{ displayName: string, content: string }} source Its name and Markdown.
   * @returns {Promise<object>} The source as Google made it.
   * @throws {NotebookError} When it is too large or refused.
   */
  async function createSource(notebook, { displayName: name, content }) {
    const path = `${notebookPath(notebook)}/sources`;
    checkSourceSize(String(content));
    return call('POST', path, {
      body: {
        display_name: String(name),
        mime_type: 'text/markdown',
        text_content: { content: String(content) }
      }
    });
  }
  /**
   * Adds a file to a notebook as a source, in one request with its name.
   *
   * @param {string|{ name: string }} notebook The notebook.
   * @param {{ displayName: string, blob: Blob }} source Its name and the file, with its type.
   * @returns {Promise<object>} The source as Google made it.
   * @throws {NotebookError} When it is too large or refused.
   */
  async function uploadSource(notebook, { displayName: name, blob }) {
    const path = `${notebookPath(notebook)}/sources:upload`;
    if (blob.size > FILE_LIMIT)
      throw new NotebookError(NOTEBOOK_TEXT.fileTooLarge, { code: 'too-large' });
    // English only: the request's own form
    const edge = `lectrail-${crypto.randomUUID()}`,
      head = `--${edge}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ source: { displayName: String(name) } })}\r\n--${edge}\r\nContent-Type: ${blob.type}\r\n\r\n`,
      answer = await call('POST', path, {
        query: { uploadType: 'multipart' },
        file: {
          type: `multipart/related; boundary=${edge}`,
          content: new Blob([head, blob, `\r\n--${edge}--\r\n`])
        }
      });
    if (!answer.source?.name)
      throw new NotebookError(NOTEBOOK_TEXT.unreadable, { code: 'unreadable', retryable: true });
    return answer.source;
  }
  const getSource = async (notebook, source) => call('GET', sourcePath(notebook, source));
  const listSources = async notebook => allPages(`${notebookPath(notebook)}/sources`, 'sources');

  /**
   * Polls a new source until it is Active or Failed, waiting `first` ms, then ×`factor` up to
   * `max`, for at most `timeout` ms. A caller that gets a source still processing checks again
   * later.
   *
   * @param {string|{ name: string }} notebook The notebook.
   * @param {string|{ name: string }} source The source.
   * @param {Partial<typeof POLL>} [options] Other waits.
   * @returns {Promise<object>} The source as last seen.
   */
  async function waitForSource(notebook, source, options = {}) {
    const { first, factor, max, timeout } = { ...POLL, ...options };
    const started = now();
    let delay = first,
      last = null;
    for (;;) {
      const remaining = timeout - (now() - started);
      if (remaining <= 0) return last ?? getSource(notebook, source);
      await sleep(Math.min(delay, remaining));
      last = await getSource(notebook, source);
      if (sourceSettled(last)) return last;
      delay = Math.min(max, delay * factor);
    }
  }

  return {
    createNotebook,
    listNotebooks,
    getNotebook,
    createSource,
    uploadSource,
    getSource,
    listSources,
    waitForSource
  };
}

/* --------------------------- Send a test source --------------------------- */

/**
 * Preferences → Gemini Notebook → Send a test source proves that sign-in and upload work with
 * the learner's account before any course is uploaded. Each test adds one small source to the
 * notebook with this name, which can be deleted in Gemini Notebook.
 */
// English only: the test notebook’s name, looked up again by it
export const TEST_NOTEBOOK = 'Lectrail test';

/** The name of the test source. */
// English only: the test source’s name in Gemini Notebook
export const TEST_SOURCE = 'Lectrail sign-in test';

/**
 * The content of the test source.
 *
 * @param {Date} date When it is sent.
 * @returns {string} Markdown.
 */
// English only: the test source sent to Gemini Notebook
export function testSourceMarkdown(date) {
  const when = date.toISOString().slice(0, 16).replace('T', ' ');
  return [
    `# ${TEST_SOURCE}`,
    '',
    `Sent by Lectrail on ${when} UTC, to check that it can add sources to Gemini Notebook with this Google account.`,
    '',
    'You can delete this source, or the whole "Lectrail test" notebook, at any time.',
    ''
  ].join('\n');
}

/**
 * Finds or creates the test notebook, adds the test source and waits for it to settle.
 *
 * @param {object} client From `createNotebookClient`.
 * @param {object} [options] `date`, when it is sent.
 * @returns {Promise<object>} `ok`, `state`, `notebook`, `notebookCreated`, `source` and `message`.
 * @throws {NotebookError} For an API error.
 */
export async function sendTestSource(client, { date = new Date() } = {}) {
  let notebook = (await client.listNotebooks()).find(n => displayName(n) === TEST_NOTEBOOK);
  const notebookCreated = !notebook;
  notebook ??= await client.createNotebook(TEST_NOTEBOOK);
  const added = await client.createSource(notebook, {
    displayName: TEST_SOURCE,
    content: testSourceMarkdown(date)
  });
  const source = sourceSettled(added) ? added : await client.waitForSource(notebook, added);
  const state = sourceState(source);
  const values = { source: TEST_SOURCE, notebook: TEST_NOTEBOOK };
  const reason = sourceErrorText(source);
  const message =
    state === 'ACTIVE'
      ? t(
          'Test passed. The source “{source}” is in the notebook “{notebook}” and ready in Gemini Notebook.',
          values
        )
      : state === 'FAILED'
        ? reason
          ? t('Test failed. Gemini Notebook could not process the test source: {reason}.', {
              reason
            })
          : t('Test failed. Gemini Notebook could not process the test source.')
        : t(
            'The test source is in the notebook “{notebook}” but still processing after 2 minutes. Check it in Gemini Notebook in a little while.',
            values
          );
  return {
    ok: state === 'ACTIVE',
    state,
    notebook: notebook.name,
    notebookCreated,
    source: source?.name ?? added?.name ?? '',
    message
  };
}

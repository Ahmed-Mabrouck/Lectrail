/**
 * @file Google sign-in for Gemini Notebook upload. It runs in the service worker (background.js),
 * through `chrome.identity.launchWebAuthFlow`, which works in any Chromium browser (never
 * `getAuthToken`). The flow is OAuth's implicit flow for a Web application client: the learner's
 * own client id (`settings.googleClientId`), a random `state` that must come back unchanged, and
 * the Gemini Notebook scope.
 *
 * Where things live: the access token and its expiry are only in `chrome.storage.session`, which
 * the browser clears when it closes and which content scripts can't read. They never go into
 * `chrome.storage.local`, IndexedDB, settings, exports, backups or logs. `chrome.storage.local`
 * holds only that the learner connected, and with which client id, so a later sign-in can be
 * renewed silently while the Google session lasts (`prompt=none`). Disconnect forgets both and asks
 * Google to revoke the token.
 *
 * The rules (the sign-in address, reading Google's answer, when a token is due for renewal) are
 * pure functions with unit tests; `createGoogleAuth` wires them to the browser.
 */

import { GOOGLE_CLIENT_ID } from '../shared/settings.js';
import { t } from '../shared/i18n.js';

/** The one OAuth scope asked for. */
export const NOTEBOOK_SCOPE = 'https://www.googleapis.com/auth/notebook';

/** Where the sign-in window starts. */
export const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';

/** Where Disconnect sends the token to be revoked. */
export const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';

/**
 * The key in `chrome.storage.session`: `{ accessToken, expiresAt, scope, clientId }`, or
 * `{ clientId, ended }` once a silent renewal failed.
 */
export const TOKEN_KEY = 'googleToken';

/** The key in `chrome.storage.local`: `{ clientId, connectedAt }`. Never a token. */
export const CONNECTION_KEY = 'googleConnection';

/**
 * A token is renewed this many milliseconds before Google says it ends, so no call starts with one
 * about to lapse. Google's tokens last about an hour (`expires_in` 3599).
 */
export const EXPIRY_MARGIN_MS = 60_000;

/** Seconds a token is taken to last when Google doesn't say. */
const DEFAULT_LIFETIME_S = 3600;

/**
 * A silent renewal waits this long for Google's redirect, in milliseconds, before it counts as
 * failed.
 */
const SILENT_TIMEOUT_MS = 15_000;

/** The longest Disconnect waits for Google to revoke, in milliseconds. */
const REVOKE_TIMEOUT_MS = 10_000;

/** The message for each way a sign-in fails. */
const AUTH_TEXT = Object.freeze({
  noClientId: t(
    'Paste your OAuth client id under Preferences → Gemini Notebook and save preferences, then choose Connect Google account.'
  ),
  notConnected: t(
    'Lectrail is not connected to a Google account. Choose Connect Google account under Preferences → Gemini Notebook.'
  ),
  renew: t(
    'Your Google sign-in has ended. Choose Connect Google account under Preferences → Gemini Notebook to sign in again.'
  ),
  cancelled: t(
    'The Google sign-in window closed before it finished. If Google showed an error there, check the redirect URI and your test user in Google Cloud, then choose Connect Google account again.'
  ),
  unreachable: t(
    'Google’s sign-in page did not load. Check your internet connection, then choose Connect Google account again.'
  ),
  denied: t(
    'You declined access in Google’s sign-in, so Lectrail can’t add sources to Gemini Notebook.'
  ),
  state: t(
    'Google’s answer did not belong to this sign-in, so Lectrail ignored it. Choose Connect Google account again.'
  ),
  scope: t(
    'Google did not grant access to Gemini Notebook. Choose Connect Google account again and leave Gemini Notebook access checked.'
  ),
  unreadable: t('Google’s sign-in answer had no access token. Choose Connect Google account again.')
});

/** A failed sign-in, with a `code` the caller can act on, such as `renew` or `cancelled`. */
export class GoogleAuthError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'GoogleAuthError';
    this.code = code;
  }
}

/**
 * Whether a client id has the form Google issues.
 *
 * @param {*} clientId The value from settings.
 * @returns {boolean} True when it can be used.
 */
const validClientId = clientId => typeof clientId === 'string' && GOOGLE_CLIENT_ID.test(clientId);

/**
 * 128 random bits as hex: the `state` that ties Google's answer to this sign-in.
 *
 * @param {Crypto} [cryptoImpl] Injected in tests.
 * @returns {string} 32 hexadecimal characters.
 */
export function randomState(cryptoImpl = globalThis.crypto) {
  const bytes = cryptoImpl.getRandomValues(new Uint8Array(16));
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The address the sign-in window opens. Connect lets the learner pick the account (Gemini Notebook
 * refuses Workspace accounts during its preview, so the choice matters); a silent renewal asks
 * Google not to show anything (`prompt=none`).
 *
 * @param {object} options The sign-in.
 * @param {string} options.clientId The learner's OAuth client id.
 * @param {string} options.redirectUri The extension's redirect address.
 * @param {string} options.state From `randomState`.
 * @param {boolean} [options.interactive] False for a silent renewal.
 * @returns {string} The address.
 * @throws {GoogleAuthError} When the client id isn't valid (`no-client`).
 */
export function authUrl({ clientId, redirectUri, state, interactive = true }) {
  if (!validClientId(clientId)) throw new GoogleAuthError(AUTH_TEXT.noClientId, 'no-client');
  // English only: a programmer error
  if (!redirectUri || !state) throw Error('A sign-in needs a redirect URI and a state.');
  const url = new URL(AUTH_ENDPOINT);
  url.search = new URLSearchParams({
    client_id: clientId,
    response_type: 'token',
    redirect_uri: redirectUri,
    scope: NOTEBOOK_SCOPE,
    include_granted_scopes: 'true',
    state,
    prompt: interactive ? 'select_account' : 'none'
  }).toString();
  return url.href;
}

/** Errors that mean a silent renewal needs the learner: sign in again with Connect. */
const NEEDS_YOU = new Set([
  'interaction_required',
  'login_required',
  'consent_required',
  'account_selection_required'
]);

/**
 * Reads Google's redirect. The answer is in the address's fragment (`access_token`, `expires_in`
 * and `state`), or it is an error. A token is accepted only with the state this sign-in sent.
 *
 * @param {string} redirectUrl The address Google redirected to.
 * @param {string} expectedState The state this sign-in sent.
 * @param {number} [now] Epoch milliseconds.
 * @returns {{ accessToken: string, expiresAt: number, scope: string }} `expiresAt` in epoch
 *   milliseconds.
 * @throws {GoogleAuthError} With a `code`, for anything else.
 */
export function parseRedirect(redirectUrl, expectedState, now = Date.now()) {
  let url;
  try {
    url = new URL(redirectUrl);
  } catch {
    throw new GoogleAuthError(AUTH_TEXT.unreadable, 'unreadable');
  }
  // Google answers in the fragment; an error may come in the query instead.
  const params = url.hash.length > 1 ? new URLSearchParams(url.hash.slice(1)) : url.searchParams;
  const state = params.get('state');
  const error = params.get('error');
  if (error) {
    // An error is reported as Google gave it, unless it carries another sign-in's state.
    if (state !== null && state !== expectedState)
      throw new GoogleAuthError(AUTH_TEXT.state, 'state');
    if (error === 'access_denied') throw new GoogleAuthError(AUTH_TEXT.denied, 'denied');
    if (NEEDS_YOU.has(error)) throw new GoogleAuthError(AUTH_TEXT.renew, 'renew');
    if (error === 'invalid_scope') throw new GoogleAuthError(AUTH_TEXT.scope, 'scope');
    const detail = (params.get('error_description') || '').slice(0, 200);
    throw new GoogleAuthError(
      detail
        ? t('Google sign-in failed ({error}): {detail}. Choose Connect Google account again.', {
            error: error.slice(0, 60),
            detail
          })
        : t('Google sign-in failed ({error}). Choose Connect Google account again.', {
            error: error.slice(0, 60)
          }),
      'failed'
    );
  }
  if (!expectedState || state !== expectedState)
    throw new GoogleAuthError(AUTH_TEXT.state, 'state');
  const accessToken = params.get('access_token');
  if (!accessToken) throw new GoogleAuthError(AUTH_TEXT.unreadable, 'unreadable');
  // With granular consent the learner can untick Gemini Notebook and still finish: that sign-in is
  // useless here. Google lists the granted scopes, space-separated.
  const scope = params.get('scope');
  if (scope !== null && !scope.split(/\s+/).includes(NOTEBOOK_SCOPE))
    throw new GoogleAuthError(AUTH_TEXT.scope, 'scope');
  const seconds = Number(params.get('expires_in'));
  const lifetime = Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_LIFETIME_S;
  return { accessToken, expiresAt: now + lifetime * 1000, scope: scope ?? NOTEBOOK_SCOPE };
}

/**
 * Whether a stored token can be used now: it was issued for the client id saved in settings and has
 * more than the margin left.
 *
 * @param {object} [record] The `TOKEN_KEY` record.
 * @param {object} options What to check against.
 * @param {string} options.clientId The saved client id.
 * @param {number} [options.now] Epoch milliseconds.
 * @param {number} [options.margin] Milliseconds that must be left.
 * @returns {boolean} True when it can be used.
 */
export function tokenUsable(record, { clientId, now = Date.now(), margin = EXPIRY_MARGIN_MS }) {
  return (
    !!record?.accessToken &&
    !!clientId &&
    record.clientId === clientId &&
    Number.isFinite(record.expiresAt) &&
    record.expiresAt - margin > now
  );
}

/**
 * What Preferences shows, from what is stored. `connected`: a usable token now. `renewable`: the
 * learner connected with this client id, so Lectrail can renew silently while the Google session
 * lasts. `ended`: the last silent renewal failed, so Connect is needed (a later renewal may still
 * work if the learner signs in to Google again). `clientChanged`: connected with another client id,
 * so Connect is needed again.
 *
 * @param {object} stored What is stored.
 * @param {object} [stored.record] The `TOKEN_KEY` record.
 * @param {object} [stored.connection] The `CONNECTION_KEY` record.
 * @param {string} [stored.clientId] The saved client id.
 * @param {number} [stored.now] Epoch milliseconds.
 * @returns {object} `clientId` (whether one is saved), `connected`, `expiresAt`, `renewable`,
 *   `ended` and `clientChanged`. It never holds the token.
 */
export function connectionState({ record, connection, clientId, now = Date.now() }) {
  const connected = tokenUsable(record, { clientId, now });
  const sameClient = !!connection && !!clientId && connection.clientId === clientId;
  return {
    clientId: !!clientId,
    connected,
    expiresAt: connected ? record.expiresAt : null,
    renewable: sameClient,
    ended: sameClient && !connected && record?.ended === true && record.clientId === clientId,
    clientChanged: !!connection && !sameClient
  };
}

/**
 * The browser side of sign-in. Every function it returns is async and never logs or returns the
 * token, except `token`, which hands it to notebook-api.js.
 *
 * @param {object} options What to run on.
 * @param {object} options.identity `chrome.identity`.
 * @param {object} options.session The `chrome.storage.session` area.
 * @param {object} options.local The `chrome.storage.local` area.
 * @param {() => Promise<string>} options.readClientId The saved settings' `googleClientId`.
 * @param {typeof fetch} [options.fetchImpl] Injected in tests.
 * @param {() => number} [options.now] Epoch milliseconds.
 * @returns {{ connect: Function, disconnect: Function, status: Function, token: Function }} The
 *   calls.
 */
export function createGoogleAuth({
  identity,
  session,
  local,
  readClientId,
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now()
}) {
  // The one silent renewal under way, which callers share.
  let renewing = null;
  const stored = async (area, key) => (await area.get(key))?.[key];
  const redirectUri = () => identity.getRedirectURL();

  /**
   * Opens Google's sign-in and keeps the token it answers with.
   *
   * @param {string} clientId The OAuth client id.
   * @param {boolean} interactive Show the window; false renews silently.
   * @returns {Promise<object>} The stored token record.
   * @throws {GoogleAuthError} When the sign-in fails.
   */
  async function flow(clientId, interactive) {
    const state = randomState();
    const url = authUrl({ clientId, redirectUri: redirectUri(), state, interactive });
    let redirect;
    try {
      redirect = await identity.launchWebAuthFlow(
        interactive
          ? { url, interactive: true }
          : // Google may answer a silent sign-in through a page that redirects by script, so
            // the window is allowed to load before it counts as failed.
            {
              url,
              interactive: false,
              abortOnLoadForNonInteractive: false,
              timeoutMsForNonInteractive: SILENT_TIMEOUT_MS
            }
      );
    } catch (error) {
      if (!interactive) throw new GoogleAuthError(AUTH_TEXT.renew, 'renew');
      if (/could not be loaded/i.test(String(error?.message)))
        throw new GoogleAuthError(AUTH_TEXT.unreachable, 'unreachable');
      throw new GoogleAuthError(AUTH_TEXT.cancelled, 'cancelled');
    }
    if (!redirect)
      throw interactive
        ? new GoogleAuthError(AUTH_TEXT.cancelled, 'cancelled')
        : new GoogleAuthError(AUTH_TEXT.renew, 'renew');
    const token = parseRedirect(redirect, state, now());
    const record = { ...token, clientId };
    await session.set({ [TOKEN_KEY]: record });
    return record;
  }

  /**
   * The connection as Preferences shows it.
   *
   * @returns {Promise<object>} `connectionState`, with the `redirectUri` to register with Google.
   */
  async function status() {
    const clientId = await readClientId();
    return {
      ...connectionState({
        record: await stored(session, TOKEN_KEY),
        connection: await stored(local, CONNECTION_KEY),
        clientId,
        now: now()
      }),
      redirectUri: redirectUri()
    };
  }

  /**
   * Connect Google account: the sign-in window, where the learner chooses the account and allows
   * access.
   *
   * @returns {Promise<object>} The new status.
   * @throws {GoogleAuthError} When there is no client id or the sign-in fails.
   */
  async function connect() {
    const clientId = await readClientId();
    if (!validClientId(clientId)) throw new GoogleAuthError(AUTH_TEXT.noClientId, 'no-client');
    await flow(clientId, true);
    await local.set({ [CONNECTION_KEY]: { clientId, connectedAt: now() } });
    return status();
  }

  /**
   * A usable access token: the stored one, or a silent renewal. Renewals running at once share one
   * sign-in window.
   *
   * @param {object} [options] How to get it.
   * @param {boolean} [options.renew] Force a renewal, after the API answered 401.
   * @returns {Promise<string>} The token.
   * @throws {GoogleAuthError} When there is no connection or the renewal fails.
   */
  async function token({ renew = false } = {}) {
    const clientId = await readClientId();
    if (!validClientId(clientId)) throw new GoogleAuthError(AUTH_TEXT.noClientId, 'no-client');
    const record = await stored(session, TOKEN_KEY);
    if (!renew && tokenUsable(record, { clientId, now: now() })) return record.accessToken;
    const connection = await stored(local, CONNECTION_KEY);
    if (connection?.clientId !== clientId)
      throw new GoogleAuthError(AUTH_TEXT.notConnected, 'not-connected');
    renewing ??= flow(clientId, false)
      .catch(async error => {
        // The old token is no use: forget it, and remember that the sign-in has ended, so
        // Preferences asks the learner to connect again.
        await session.set({ [TOKEN_KEY]: { clientId, ended: true } }).catch(() => {});
        throw error;
      })
      .finally(() => {
        renewing = null;
      });
    return (await renewing).accessToken;
  }

  /**
   * Disconnect: forgets the token and the connection, then asks Google to revoke the token. The
   * token goes in the request body, never in an address. A failed revoke is ignored, since Lectrail
   * has forgotten the token either way.
   *
   * @returns {Promise<object>} The new status with `revoked`.
   */
  async function disconnect() {
    const record = await stored(session, TOKEN_KEY);
    await session.remove(TOKEN_KEY);
    await local.remove(CONNECTION_KEY);
    let revoked = false;
    if (record?.accessToken)
      try {
        const response = await fetchImpl(REVOKE_ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: record.accessToken }).toString(),
          signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS)
        });
        revoked = !!response?.ok;
      } catch {
        // Offline, or Google refused: nothing more to do.
      }
    return { ...(await status()), revoked };
  }

  return { connect, disconnect, status, token };
}

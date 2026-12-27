/**
 * @file Google sign-in for Gemini Notebook (google-auth.js): the sign-in address,
 * reading Google's redirect (state, errors, expiry), and where the token is kept. No network:
 * chrome.identity and chrome.storage are fakes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTH_ENDPOINT,
  CONNECTION_KEY,
  EXPIRY_MARGIN_MS,
  NOTEBOOK_SCOPE,
  REVOKE_ENDPOINT,
  TOKEN_KEY,
  authUrl,
  connectionState,
  createGoogleAuth,
  parseRedirect,
  randomState,
  tokenUsable
} from '../../extension/notebook/google-auth.js';

const CLIENT = '123456789012-abc123def456.apps.googleusercontent.com';
const OTHER_CLIENT = '987654321098-zyx987.apps.googleusercontent.com';
const REDIRECT = 'https://ajinmmbiomoebmholhnbgpeeijffjnpb.chromiumapp.org/';
const TOKEN = 'fixture-access-token-NOT-REAL';

const answer = params => `${REDIRECT}#${new URLSearchParams(params)}`;

test('the sign-in address asks for the notebook scope with a token and a state', () => {
  const url = new URL(authUrl({ clientId: CLIENT, redirectUri: REDIRECT, state: 'abc' }));
  assert.equal(url.origin + url.pathname, AUTH_ENDPOINT);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: CLIENT,
    response_type: 'token',
    redirect_uri: REDIRECT,
    scope: NOTEBOOK_SCOPE,
    include_granted_scopes: 'true',
    state: 'abc',
    prompt: 'select_account'
  });
  const silent = new URL(
    authUrl({ clientId: CLIENT, redirectUri: REDIRECT, state: 'abc', interactive: false })
  );
  assert.equal(silent.searchParams.get('prompt'), 'none');
  assert.equal(NOTEBOOK_SCOPE, 'https://www.googleapis.com/auth/notebook');
});

test('a sign-in needs a valid client id', () => {
  for (const clientId of ['', 'not-an-id', undefined, `${CLIENT}.evil`])
    assert.throws(
      () => authUrl({ clientId, redirectUri: REDIRECT, state: 'abc' }),
      error => error.code === 'no-client' && /OAuth client id/.test(error.message)
    );
});

test('each sign-in gets its own random state', () => {
  const a = randomState(),
    b = randomState();
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, b);
});

test('a redirect with the right state gives the token and when it ends', () => {
  const now = 1_000_000;
  const token = parseRedirect(
    answer({
      access_token: TOKEN,
      token_type: 'Bearer',
      expires_in: '3599',
      scope: `${NOTEBOOK_SCOPE} https://www.googleapis.com/auth/userinfo.email`,
      state: 's1'
    }),
    's1',
    now
  );
  assert.equal(token.accessToken, TOKEN);
  assert.equal(token.expiresAt, now + 3599 * 1000);
  // No expires_in: Google's usual hour.
  assert.equal(
    parseRedirect(answer({ access_token: TOKEN, state: 's1' }), 's1', now).expiresAt,
    now + 3600 * 1000
  );
});

test('a redirect with another state is refused, token or error', () => {
  for (const params of [
    { access_token: TOKEN, expires_in: '3599', state: 'someone-else' },
    { access_token: TOKEN, expires_in: '3599' },
    { error: 'access_denied', state: 'someone-else' }
  ])
    assert.throws(
      () => parseRedirect(answer(params), 's1'),
      error => error.code === 'state' && !error.message.includes(TOKEN)
    );
  assert.throws(
    () => parseRedirect(answer({ access_token: TOKEN, state: '' }), ''),
    error => error.code === 'state'
  );
});

test('Google errors become plain sentences with a code', () => {
  const cases = [
    ['access_denied', 'denied', /declined access/],
    ['interaction_required', 'renew', /sign-in has ended/],
    ['login_required', 'renew', /sign-in has ended/],
    ['consent_required', 'renew', /sign-in has ended/],
    ['invalid_scope', 'scope', /did not grant access/],
    ['server_error', 'failed', /Google sign-in failed \(server_error\)/]
  ];
  for (const [error, code, message] of cases)
    assert.throws(
      () => parseRedirect(answer({ error, state: 's1' }), 's1'),
      thrown => thrown.code === code && message.test(thrown.message),
      error
    );
  // An error in the query, not the fragment, is read too.
  assert.throws(
    () => parseRedirect(`${REDIRECT}?error=access_denied&state=s1`, 's1'),
    thrown => thrown.code === 'denied'
  );
  assert.throws(
    () => parseRedirect(answer({ state: 's1' }), 's1'),
    thrown => thrown.code === 'unreadable'
  );
  assert.throws(
    () => parseRedirect('not a url', 's1'),
    thrown => thrown.code === 'unreadable'
  );
});

test('a sign-in without the notebook scope is refused', () => {
  assert.throws(
    () =>
      parseRedirect(
        answer({ access_token: TOKEN, scope: 'https://www.googleapis.com/auth/drive', state: 's' }),
        's'
      ),
    error => error.code === 'scope'
  );
});

test('a token is renewed a minute before it ends, and only for its own client id', () => {
  const record = { accessToken: TOKEN, expiresAt: 10_000_000, clientId: CLIENT };
  assert.equal(
    tokenUsable(record, { clientId: CLIENT, now: 10_000_000 - EXPIRY_MARGIN_MS - 1 }),
    true
  );
  assert.equal(
    tokenUsable(record, { clientId: CLIENT, now: 10_000_000 - EXPIRY_MARGIN_MS }),
    false
  );
  assert.equal(tokenUsable(record, { clientId: CLIENT, now: 10_000_001 }), false);
  assert.equal(tokenUsable(record, { clientId: OTHER_CLIENT, now: 0 }), false);
  assert.equal(tokenUsable(null, { clientId: CLIENT, now: 0 }), false);
  assert.equal(
    tokenUsable({ ...record, expiresAt: undefined }, { clientId: CLIENT, now: 0 }),
    false
  );
});

test('the connection state says connected, renewable or changed client', () => {
  const record = { accessToken: TOKEN, expiresAt: 5_000_000, clientId: CLIENT };
  const connection = { clientId: CLIENT, connectedAt: 1 };
  assert.deepEqual(connectionState({ record, connection, clientId: CLIENT, now: 0 }), {
    clientId: true,
    connected: true,
    expiresAt: 5_000_000,
    renewable: true,
    ended: false,
    clientChanged: false
  });
  // After a browser restart the session token is gone, but the connection can be renewed.
  assert.deepEqual(connectionState({ connection, clientId: CLIENT, now: 0 }), {
    clientId: true,
    connected: false,
    expiresAt: null,
    renewable: true,
    ended: false,
    clientChanged: false
  });
  assert.deepEqual(connectionState({ record, connection, clientId: OTHER_CLIENT, now: 0 }), {
    clientId: true,
    connected: false,
    expiresAt: null,
    renewable: false,
    ended: false,
    clientChanged: true
  });
  assert.deepEqual(connectionState({ clientId: '', now: 0 }), {
    clientId: false,
    connected: false,
    expiresAt: null,
    renewable: false,
    ended: false,
    clientChanged: false
  });
  // A failed silent renewal: still renewable, but the learner is asked to connect again.
  const ended = connectionState({
    record: { clientId: CLIENT, ended: true },
    connection,
    clientId: CLIENT,
    now: 0
  });
  assert.equal(ended.ended, true);
  assert.equal(ended.connected, false);
});

/* ------------------------------ The browser side ------------------------------ */

function area() {
  const data = {};
  return {
    data,
    async get(key) {
      return key in data ? { [key]: structuredClone(data[key]) } : {};
    },
    async set(items) {
      Object.assign(data, structuredClone(items));
    },
    async remove(key) {
      delete data[key];
    }
  };
}

// A fake chrome.identity: each launch is recorded, and `reply(url, details)` answers it.
function identity(reply) {
  const launches = [];
  return {
    launches,
    getRedirectURL: () => REDIRECT,
    async launchWebAuthFlow(details) {
      launches.push(details);
      return reply(new URL(details.url), details);
    }
  };
}
// Google's answer for a launch: a token for the state it was sent.
const grant =
  (token = TOKEN, expires = '3599') =>
  url =>
    answer({
      access_token: token,
      expires_in: expires,
      scope: NOTEBOOK_SCOPE,
      state: url.searchParams.get('state')
    });

function setup({ reply = grant(), clientId = CLIENT, fetchImpl } = {}) {
  let now = 1_000_000;
  const session = area(),
    local = area(),
    id = identity(reply),
    calls = [];
  const settings = { googleClientId: clientId };
  const auth = createGoogleAuth({
    identity: id,
    session,
    local,
    readClientId: async () => settings.googleClientId,
    fetchImpl:
      fetchImpl ??
      (async (url, init) => {
        calls.push({ url, init });
        return new Response('{}', { status: 200 });
      }),
    now: () => now
  });
  return {
    auth,
    session,
    local,
    id,
    calls,
    settings,
    advance: ms => {
      now += ms;
    },
    now: () => now
  };
}

test('Connect signs in interactively and keeps the token only in session storage', async () => {
  const t = setup();
  const status = await t.auth.connect();
  assert.equal(t.id.launches.length, 1);
  assert.equal(t.id.launches[0].interactive, true);
  assert.equal(new URL(t.id.launches[0].url).searchParams.get('client_id'), CLIENT);
  assert.equal(status.connected, true);
  assert.equal(status.expiresAt, t.now() + 3599 * 1000);
  assert.equal(status.redirectUri, REDIRECT);
  assert.equal(JSON.stringify(status).includes(TOKEN), false, 'The status never carries the token');
  assert.equal(t.session.data[TOKEN_KEY].accessToken, TOKEN);
  assert.equal(t.session.data[TOKEN_KEY].clientId, CLIENT);
  // Local storage knows only that the learner connected, and with which client id.
  assert.deepEqual(Object.keys(t.local.data), [CONNECTION_KEY]);
  assert.deepEqual(t.local.data[CONNECTION_KEY], { clientId: CLIENT, connectedAt: t.now() });
  assert.equal(JSON.stringify(t.local.data).includes(TOKEN), false);
  assert.equal(await t.auth.token(), TOKEN);
  assert.equal(t.id.launches.length, 1, 'A usable token is not renewed');
});

test('Connect needs a saved client id', async () => {
  const t = setup({ clientId: '' });
  await assert.rejects(t.auth.connect(), error => error.code === 'no-client');
  await assert.rejects(t.auth.token(), error => error.code === 'no-client');
  assert.equal(t.id.launches.length, 0);
});

test('a closed sign-in window, or a forged answer, connects nothing', async () => {
  const closed = setup({
    reply: () => {
      throw Error('The user did not approve access.');
    }
  });
  await assert.rejects(
    closed.auth.connect(),
    error => error.code === 'cancelled' && /redirect URI/.test(error.message)
  );
  assert.deepEqual(closed.session.data, {});
  assert.deepEqual(closed.local.data, {});
  const offline = setup({
    reply: () => {
      throw Error('Authorization page could not be loaded.');
    }
  });
  await assert.rejects(offline.auth.connect(), error => error.code === 'unreachable');
  const forged = setup({
    reply: () => answer({ access_token: TOKEN, expires_in: '3599', state: 'not-ours' })
  });
  await assert.rejects(forged.auth.connect(), error => error.code === 'state');
  assert.deepEqual(forged.session.data, {});
  assert.deepEqual(forged.local.data, {});
});

test('an expired token is renewed silently, once for calls at the same moment', async () => {
  let issued = 0;
  const t = setup({ reply: url => grant(`${TOKEN}-${++issued}`)(url) });
  await t.auth.connect();
  t.advance(3599 * 1000 - EXPIRY_MARGIN_MS);
  const [a, b] = await Promise.all([t.auth.token(), t.auth.token()]);
  assert.equal(a, `${TOKEN}-2`);
  assert.equal(b, a);
  assert.equal(t.id.launches.length, 2, 'One silent renewal for both calls');
  const silent = t.id.launches[1];
  assert.equal(silent.interactive, false);
  assert.equal(silent.abortOnLoadForNonInteractive, false);
  assert.ok(silent.timeoutMsForNonInteractive > 0);
  assert.equal(new URL(silent.url).searchParams.get('prompt'), 'none');
  // A forced renewal (the API answered 401) signs in again even with a fresh token.
  assert.equal(await t.auth.token({ renew: true }), `${TOKEN}-3`);
});

test('after a browser restart the connection renews without a window', async () => {
  const t = setup();
  await t.auth.connect();
  // chrome.storage.session is cleared when the browser closes.
  await t.session.remove(TOKEN_KEY);
  assert.equal((await t.auth.status()).renewable, true);
  assert.equal(await t.auth.token(), TOKEN);
  assert.equal(t.id.launches.at(-1).interactive, false);
});

test('a renewal Google refuses ends the sign-in', async () => {
  let interactive = true;
  const t = setup({
    reply: (url, details) =>
      details.interactive || interactive
        ? grant()(url)
        : answer({ error: 'interaction_required', state: url.searchParams.get('state') })
  });
  await t.auth.connect();
  interactive = false;
  t.advance(3600 * 1000);
  await assert.rejects(t.auth.token(), error => error.code === 'renew');
  assert.deepEqual(
    t.session.data[TOKEN_KEY],
    { clientId: CLIENT, ended: true },
    'The expired token is forgotten, and the sign-in marked as ended'
  );
  const status = await t.auth.status();
  assert.equal(status.connected, false);
  assert.equal(status.ended, true);
  // Connect again clears it.
  interactive = true;
  assert.equal((await t.auth.connect()).ended, false);
  // The browser refusing the silent window (no Google session) reads the same.
  const refused = setup({
    reply: (url, details) => {
      if (!details.interactive) throw Error('User interaction required.');
      return grant()(url);
    }
  });
  await refused.auth.connect();
  refused.advance(3600 * 1000);
  await assert.rejects(refused.auth.token(), error => error.code === 'renew');
});

test('without Connect, or with another client id, there is no token', async () => {
  const t = setup();
  await assert.rejects(t.auth.token(), error => error.code === 'not-connected');
  assert.equal(t.id.launches.length, 0, 'No sign-in window opens by itself');
  await t.auth.connect();
  t.settings.googleClientId = OTHER_CLIENT;
  await assert.rejects(t.auth.token(), error => error.code === 'not-connected');
  const status = await t.auth.status();
  assert.equal(status.connected, false);
  assert.equal(status.clientChanged, true);
});

test('Disconnect forgets the token and revokes it in the request body', async () => {
  const t = setup();
  await t.auth.connect();
  const status = await t.auth.disconnect();
  assert.deepEqual(t.session.data, {});
  assert.deepEqual(t.local.data, {});
  assert.equal(status.connected, false);
  assert.equal(status.renewable, false);
  assert.equal(status.revoked, true);
  assert.equal(t.calls.length, 1);
  const [{ url, init }] = t.calls;
  assert.equal(url, REVOKE_ENDPOINT, 'The token is never in the address');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(new URLSearchParams(init.body).get('token'), TOKEN);
});

test('a failed revoke is ignored: the token is forgotten anyway', async () => {
  const t = setup({
    fetchImpl: async () => {
      throw TypeError('Failed to fetch');
    }
  });
  await t.auth.connect();
  const status = await t.auth.disconnect();
  assert.equal(status.revoked, false);
  assert.deepEqual(t.session.data, {});
  assert.deepEqual(t.local.data, {});
  // With no token in this browser session there is nothing to revoke.
  const idle = setup();
  assert.equal((await idle.auth.disconnect()).revoked, false);
  assert.equal(idle.calls.length, 0);
});

test('the token is never logged', async () => {
  const logged = [];
  const names = ['log', 'info', 'warn', 'error', 'debug'];
  const saved = Object.fromEntries(names.map(n => [n, console[n]]));
  for (const n of names) console[n] = (...args) => logged.push(args.join(' '));
  try {
    const t = setup();
    await t.auth.connect();
    await t.auth.token();
    t.advance(3600 * 1000);
    await t.auth.token();
    await t.auth.disconnect();
  } finally {
    Object.assign(console, saved);
  }
  assert.equal(logged.join('\n').includes(TOKEN), false);
});

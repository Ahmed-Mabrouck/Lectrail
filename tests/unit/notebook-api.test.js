/**
 * @file The Gemini Notebook API client (notebook-api.js) against a fixture fetch:
 * request shapes, paging, polling a new source, and every error mapping. No network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NOTEBOOK_API,
  POLL,
  TEST_NOTEBOOK,
  TEST_SOURCE,
  createNotebookClient,
  notebookError,
  notebookPath,
  retryDelayMs,
  sendTestSource,
  sourcePath,
  sourceState,
  testSourceMarkdown
} from '../../extension/notebook/notebook-api.js';
import { SOURCE_LIMITS } from '../../extension/notebook/notebook-source.js';

const TOKEN = 'fixture-token-NOT-REAL';
const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
const googleError = (code, status, message, details = []) => ({
  error: { code, status, message, details }
});

// A fixture API: `routes(method, path, url, body)` answers each request; every request is
// recorded with its parsed body. The clock moves only when the client sleeps.
function fixture(routes, { tokens = [TOKEN] } = {}) {
  const requests = [],
    sleeps = [],
    tokenCalls = [];
  let clock = 0;
  const issued = [...tokens];
  const client = createNotebookClient({
    getToken: async options => {
      tokenCalls.push(options);
      return issued.length > 1 ? issued.shift() : issued[0];
    },
    fetchImpl: async (href, init) => {
      const url = new URL(href);
      const body = init.body ? JSON.parse(init.body) : undefined;
      requests.push({ method: init.method, url, body, headers: init.headers });
      assert.equal(url.origin, 'https://notebook.googleapis.com');
      const path = url.pathname.replace(/^\/v1\//, '');
      return routes(init.method, path, url, body, init.headers);
    },
    sleep: async ms => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock
  });
  return { client, requests, sleeps, tokenCalls };
}

test('create notebook posts its display name with the bearer token', async () => {
  const f = fixture(() =>
    json(200, { name: 'notebooks/nb1', displayName: 'Course', createTime: '2026-12-12T00:00:00Z' })
  );
  const notebook = await f.client.createNotebook('Course');
  assert.equal(notebook.name, 'notebooks/nb1');
  const [request] = f.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.url.href, `${NOTEBOOK_API}/notebooks`);
  assert.deepEqual(request.body, { display_name: 'Course' });
  assert.equal(request.headers.Authorization, `Bearer ${TOKEN}`);
  assert.match(request.headers['Content-Type'], /^application\/json/);
});

test('create source sends Markdown as text content', async () => {
  const f = fixture(() =>
    json(200, { name: 'notebooks/nb1/sources/s1', displayName: '01 Intro', state: 'PROCESSING' })
  );
  const content = '# 01 Intro\n\nTimestamps stay as text: [07:40].\n';
  const source = await f.client.createSource('notebooks/nb1', {
    displayName: '01 Intro',
    content
  });
  assert.equal(source.name, 'notebooks/nb1/sources/s1');
  const [request] = f.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.url.href, `${NOTEBOOK_API}/notebooks/nb1/sources`);
  assert.deepEqual(request.body, {
    display_name: '01 Intro',
    mime_type: 'text/markdown',
    text_content: { content }
  });
  // A bare id or the notebook object work too.
  await f.client.createSource('nb1', { displayName: 'x', content: 'x' });
  await f.client.createSource({ name: 'notebooks/nb1' }, { displayName: 'x', content: 'x' });
  assert.deepEqual(
    f.requests.map(r => r.url.pathname),
    ['/v1/notebooks/nb1/sources', '/v1/notebooks/nb1/sources', '/v1/notebooks/nb1/sources']
  );
});

test('a source over Google’s limits is refused before it is sent', async () => {
  const f = fixture(() => json(200, {}));
  await assert.rejects(
    f.client.createSource('nb1', { displayName: 'big', content: 'é'.repeat(SOURCE_LIMITS.bytes) }),
    error => error.code === 'too-large'
  );
  await assert.rejects(
    f.client.createSource('nb1', {
      displayName: 'wordy',
      content: 'a '.repeat(SOURCE_LIMITS.words + 1)
    }),
    error => error.code === 'too-large'
  );
  assert.equal(f.requests.length, 0);
});

test('ids are checked, so nothing else reaches the request path', () => {
  assert.equal(notebookPath('nb-1_A'), 'notebooks/nb-1_A');
  assert.equal(notebookPath({ name: 'notebooks/nb1' }), 'notebooks/nb1');
  assert.equal(sourcePath('nb1', 's1'), 'notebooks/nb1/sources/s1');
  assert.equal(sourcePath('ignored', 'notebooks/nb1/sources/s1'), 'notebooks/nb1/sources/s1');
  for (const bad of ['', '../x', 'nb1/sources', 'nb1?x=1', 'a b'])
    assert.throws(
      () => notebookPath(bad),
      error => error.code === 'invalid'
    );
  assert.throws(
    () => sourcePath('nb1', '../s1'),
    error => error.code === 'invalid'
  );
});

test('list notebooks and list sources follow every page', async () => {
  const pages = {
    notebooks: [
      { notebooks: [{ name: 'notebooks/a' }, { name: 'notebooks/b' }], nextPageToken: 'p2' },
      { notebooks: [{ name: 'notebooks/c' }], nextPageToken: 'p3' },
      {}
    ],
    'notebooks/a/sources': [
      { sources: [{ name: 'notebooks/a/sources/1' }], nextPageToken: 'q2' },
      { sources: [{ name: 'notebooks/a/sources/2' }] }
    ]
  };
  const f = fixture((method, path, url) => {
    const token = url.searchParams.get('pageToken');
    const index = token ? Number(token.slice(1)) - 1 : 0;
    return json(200, pages[path][index]);
  });
  assert.deepEqual(
    (await f.client.listNotebooks()).map(n => n.name),
    ['notebooks/a', 'notebooks/b', 'notebooks/c']
  );
  assert.deepEqual(
    (await f.client.listSources('a')).map(s => s.name),
    ['notebooks/a/sources/1', 'notebooks/a/sources/2']
  );
  const queries = f.requests.map(r => [
    r.method,
    r.url.pathname,
    r.url.searchParams.get('pageSize'),
    r.url.searchParams.get('pageToken')
  ]);
  assert.deepEqual(queries, [
    ['GET', '/v1/notebooks', '100', null],
    ['GET', '/v1/notebooks', '100', 'p2'],
    ['GET', '/v1/notebooks', '100', 'p3'],
    ['GET', '/v1/notebooks/a/sources', '100', null],
    ['GET', '/v1/notebooks/a/sources', '100', 'q2']
  ]);
});

test('a page token Google repeats does not loop forever', async () => {
  const f = fixture(() =>
    json(200, { notebooks: [{ name: 'notebooks/a' }], nextPageToken: 'same' })
  );
  const all = await f.client.listNotebooks();
  assert.equal(all.length, 2);
  assert.equal(f.requests.length, 2);
});

test('get notebook and get source use their resource names', async () => {
  const f = fixture((method, path) => json(200, { name: path }));
  assert.equal((await f.client.getNotebook('nb1')).name, 'notebooks/nb1');
  assert.equal(
    (await f.client.getSource('nb1', 'notebooks/nb1/sources/s9')).name,
    'notebooks/nb1/sources/s9'
  );
  assert.deepEqual(
    f.requests.map(r => r.method),
    ['GET', 'GET']
  );
});

test('a new source is polled at 2 s, growing ×1.5 to 10 s, until it is Active', async () => {
  const states = ['PROCESSING', 'PROCESSING', 'PROCESSING', 'PROCESSING', 'PROCESSING', 'ACTIVE'];
  const f = fixture(() => json(200, { name: 'notebooks/nb1/sources/s1', state: states.shift() }));
  const source = await f.client.waitForSource('nb1', 's1');
  assert.equal(sourceState(source), 'ACTIVE');
  assert.deepEqual(f.sleeps, [2000, 3000, 4500, 6750, 10000, 10000]);
  assert.equal(f.requests.length, 6);
});

test('polling stops at Failed and reports the source', async () => {
  const states = ['PROCESSING', 'FAILED'];
  const f = fixture(() =>
    json(200, {
      name: 'notebooks/nb1/sources/s1',
      state: states.shift(),
      error: { code: 3, message: 'The file could not be parsed.' }
    })
  );
  const source = await f.client.waitForSource('nb1', 's1');
  assert.equal(sourceState(source), 'FAILED');
  assert.equal(source.error.message, 'The file could not be parsed.');
  assert.deepEqual(f.sleeps, [2000, 3000]);
});

test('polling gives up after 2 minutes and returns the source still processing', async () => {
  const f = fixture(() => json(200, { name: 'notebooks/nb1/sources/s1', state: 'PROCESSING' }));
  const source = await f.client.waitForSource('nb1', 's1');
  assert.equal(sourceState(source), 'PROCESSING');
  const total = f.sleeps.reduce((a, b) => a + b, 0);
  assert.equal(total, POLL.timeout, 'The last wait ends exactly at the time limit');
  assert.ok(f.sleeps.every(ms => ms <= POLL.max));
});

test('the source state reads Google’s names', () => {
  assert.equal(sourceState({ state: 'ACTIVE' }), 'ACTIVE');
  assert.equal(sourceState({ state: 'SOURCE_STATE_ACTIVE' }), 'ACTIVE');
  assert.equal(sourceState({ state: 'FAILED' }), 'FAILED');
  assert.equal(sourceState({ state: 'PROCESSING' }), 'PROCESSING');
  assert.equal(sourceState({}), 'PROCESSING');
  assert.equal(sourceState({ state: 'INACTIVE' }), 'INACTIVE');
});

/* ------------------------------- Errors ------------------------------- */

const failWith = response => fixture(() => response);
async function errorOf(response) {
  const f = failWith(response);
  try {
    await f.client.listNotebooks();
  } catch (error) {
    return { error, f };
  }
  throw Error('The call did not fail.');
}

test('a Workspace account gets its own message', async () => {
  const { error } = await errorOf(
    json(
      403,
      googleError(403, 'PERMISSION_DENIED', 'Workspace accounts are not supported.', [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'WORKSPACE_ACCOUNT_NOT_SUPPORTED',
          domain: 'notebook.googleapis.com'
        }
      ])
    )
  );
  assert.equal(error.code, 'workspace');
  assert.match(error.message, /personal Google account/);
  assert.equal(error.status, 403);
});

test('an account that never opened Gemini Notebook is told to open it once', async () => {
  const { error } = await errorOf(json(404, googleError(404, 'NOT_FOUND', 'Account not found.')));
  assert.equal(error.code, 'no-account');
  assert.match(error.message, /notebook\.google\.com/);
  // Any other 404 is a missing notebook or source.
  const other = await errorOf(json(404, googleError(404, 'NOT_FOUND', 'Notebook not found.')));
  assert.equal(other.error.code, 'not-found');
});

test('a 401 renews the token once, silently, then retries', async () => {
  let calls = 0;
  const f = fixture(
    (method, path, url, body, headers) => {
      calls++;
      return headers.Authorization === `Bearer ${TOKEN}-fresh`
        ? json(200, { notebooks: [] })
        : json(401, googleError(401, 'UNAUTHENTICATED', 'Request had invalid credentials.'));
    },
    { tokens: [`${TOKEN}-old`, `${TOKEN}-fresh`] }
  );
  assert.deepEqual(await f.client.listNotebooks(), []);
  assert.equal(calls, 2);
  assert.deepEqual(f.tokenCalls, [{ renew: false }, { renew: true }]);
});

test('a second 401 means the sign-in ended: code renew', async () => {
  const { error, f } = await errorOf(
    json(401, googleError(401, 'UNAUTHENTICATED', 'Request had invalid credentials.'))
  );
  assert.equal(error.code, 'renew');
  assert.match(error.message, /Connect Google account/);
  assert.equal(f.requests.length, 2, 'One retry, not more');
});

test('a renewal that fails passes its own error on', async () => {
  const client = createNotebookClient({
    getToken: async ({ renew }) => {
      if (renew) throw Object.assign(Error('Your Google sign-in has ended.'), { code: 'renew' });
      return TOKEN;
    },
    fetchImpl: async () => json(401, googleError(401, 'UNAUTHENTICATED', 'expired'))
  });
  await assert.rejects(client.listNotebooks(), error => error.code === 'renew');
});

test('a rate limit carries Google’s retry delay', async () => {
  const { error, f } = await errorOf(
    json(
      429,
      googleError(429, 'RESOURCE_EXHAUSTED', 'Quota exceeded.', [
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '30s' }
      ])
    )
  );
  assert.equal(error.code, 'rate-limit');
  assert.equal(error.retryAfterMs, 30_000);
  assert.equal(error.retryable, true);
  assert.match(error.message, /Try again in 30 s/);
  assert.equal(f.requests.length, 1, 'The client does not retry a rate limit by itself');
  // Fractional seconds, the Retry-After header, and the default.
  assert.equal(
    retryDelayMs({ error: { details: [{ retryDelay: '1.500s' }] } }, new Headers()),
    1500
  );
  assert.equal(retryDelayMs({}, new Headers({ 'retry-after': '12' })), 12_000);
  assert.equal(
    retryDelayMs(
      {},
      new Headers({ 'retry-after': 'Sat, 12 Dec 2026 10:00:30 GMT' }),
      Date.parse('Sat, 12 Dec 2026 10:00:00 GMT')
    ),
    30_000
  );
  assert.equal(retryDelayMs({ error: { details: 'odd' } }, new Headers()), 60_000);
  const header = await errorOf(
    json(429, googleError(429, 'RESOURCE_EXHAUSTED', 'Slow down.'), { 'retry-after': '7' })
  );
  assert.equal(header.error.retryAfterMs, 7000);
});

test('an invalid request says what Google refused', async () => {
  const { error } = await errorOf(
    json(400, googleError(400, 'INVALID_ARGUMENT', 'display_name must not be empty.'))
  );
  assert.equal(error.code, 'invalid');
  assert.equal(
    error.message,
    'Gemini Notebook refused the request as invalid: display_name must not be empty.'
  );
});

test('setup mistakes in Google Cloud get plain messages', async () => {
  const disabled = await errorOf(
    json(
      403,
      googleError(
        403,
        'PERMISSION_DENIED',
        'Gemini Notebook API has not been used in project 123 before or it is disabled.',
        [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED' }]
      )
    )
  );
  assert.equal(disabled.error.code, 'api-disabled');
  assert.match(disabled.error.message, /not turned on in your Google Cloud project/);
  const scope = await errorOf(
    json(
      403,
      googleError(403, 'PERMISSION_DENIED', 'Request had insufficient authentication scopes.', [
        { reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }
      ])
    )
  );
  assert.equal(scope.error.code, 'scope');
  const denied = await errorOf(json(403, googleError(403, 'PERMISSION_DENIED', 'Nope.')));
  assert.equal(denied.error.code, 'denied');
  assert.match(denied.error.message, /test user/);
});

test('Google’s own failures and no answer at all are retryable', async () => {
  const down = await errorOf(json(503, googleError(503, 'UNAVAILABLE', 'Backend error.')));
  assert.equal(down.error.code, 'unavailable');
  assert.equal(down.error.retryable, true);
  assert.match(down.error.message, /error 503/);
  const client = createNotebookClient({
    getToken: async () => TOKEN,
    fetchImpl: async () => {
      throw TypeError('Failed to fetch');
    }
  });
  await assert.rejects(client.listNotebooks(), error => {
    assert.equal(error.code, 'unreachable');
    assert.equal(error.retryable, true);
    assert.match(error.message, /could not reach Gemini Notebook/);
    return true;
  });
  const garbled = await errorOf(new Response('<html>oops</html>', { status: 502 }));
  assert.equal(garbled.error.code, 'unavailable');
  const unreadable = fixture(() => new Response('not json', { status: 200 }));
  await assert.rejects(unreadable.client.listNotebooks(), error => error.code === 'unreadable');
});

test('no error message carries the token', async () => {
  const echoed = notebookError(
    400,
    googleError(400, 'INVALID_ARGUMENT', `Bad header Bearer ${TOKEN}`),
    new Headers(),
    TOKEN
  );
  assert.equal(echoed.message.includes(TOKEN), false);
  assert.match(echoed.message, /\[token hidden\]/);
});

/* --------------------------- Send a test source --------------------------- */

function testApi({ existing = false, states = ['PROCESSING', 'ACTIVE'], error } = {}) {
  const made = [];
  return fixture((method, path, url, body) => {
    made.push([method, path, body]);
    if (method === 'GET' && path === 'notebooks')
      return json(200, {
        notebooks: [
          { name: 'notebooks/other', displayName: 'My course' },
          ...(existing ? [{ name: 'notebooks/test1', displayName: TEST_NOTEBOOK }] : [])
        ]
      });
    if (method === 'POST' && path === 'notebooks')
      return json(200, { name: 'notebooks/new1', displayName: body.display_name });
    if (method === 'POST' && path.endsWith('/sources'))
      return json(200, {
        name: `${path}/src1`,
        displayName: body.display_name,
        state: 'PROCESSING'
      });
    if (method === 'GET' && path.includes('/sources/'))
      return json(200, { name: path, state: states.shift(), ...(error ? { error } : {}) });
    return json(404, googleError(404, 'NOT_FOUND', 'No fixture.'));
  });
}

test('Send a test source creates the test notebook once and waits for Active', async () => {
  const f = testApi();
  const date = new Date('2026-12-12T09:30:00Z');
  const outcome = await sendTestSource(f.client, { date });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.state, 'ACTIVE');
  assert.equal(outcome.notebookCreated, true);
  assert.equal(outcome.notebook, 'notebooks/new1');
  assert.equal(outcome.source, 'notebooks/new1/sources/src1');
  assert.match(outcome.message, /^Test passed\./);
  const post = f.requests.find(r => r.method === 'POST' && r.url.pathname.endsWith('/sources'));
  assert.equal(post.body.display_name, TEST_SOURCE);
  assert.equal(post.body.mime_type, 'text/markdown');
  assert.equal(post.body.text_content.content, testSourceMarkdown(date));
  assert.match(post.body.text_content.content, /2026-12-12 09:30 UTC/);
  const created = f.requests.filter(r => r.method === 'POST' && r.url.pathname === '/v1/notebooks');
  assert.deepEqual(
    created.map(r => r.body),
    [{ display_name: TEST_NOTEBOOK }]
  );
});

test('Send a test source reuses the notebook named Lectrail test', async () => {
  const f = testApi({ existing: true, states: ['ACTIVE'] });
  const outcome = await sendTestSource(f.client);
  assert.equal(outcome.notebookCreated, false);
  assert.equal(outcome.notebook, 'notebooks/test1');
  assert.equal(
    f.requests.some(r => r.method === 'POST' && r.url.pathname === '/v1/notebooks'),
    false
  );
});

test('Send a test source reports a failed source with Google’s reason', async () => {
  const f = testApi({
    states: ['FAILED'],
    error: { code: 3, message: 'Unsupported content.' }
  });
  const outcome = await sendTestSource(f.client);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.state, 'FAILED');
  assert.match(outcome.message, /^Test failed\. .*Unsupported content\./);
});

test('Send a test source still processing after 2 minutes says so', async () => {
  const f = testApi({ states: Array(100).fill('PROCESSING') });
  const outcome = await sendTestSource(f.client);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.state, 'PROCESSING');
  assert.match(outcome.message, /still processing/);
});

test('Send a test source passes API errors on', async () => {
  const f = fixture(() =>
    json(
      403,
      googleError(403, 'PERMISSION_DENIED', 'x', [{ reason: 'WORKSPACE_ACCOUNT_NOT_SUPPORTED' }])
    )
  );
  await assert.rejects(sendTestSource(f.client), error => error.code === 'workspace');
});

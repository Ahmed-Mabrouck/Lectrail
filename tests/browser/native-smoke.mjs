/**
 * @file The native smoke test, `npm run test:native`: loads the extension itself into an empty
 * Chrome profile and drives it over the DevTools protocol, with a real service worker, offscreen
 * document, tab capture and side panel. It records fixture lessons, writes to a vault, uploads to a
 * fixture Notebook API, and restarts the worker, the engine and Chrome. No accounts or paid API
 * calls: requests to the AI services, the Notebook API and the course sites are answered by the
 * script, and a request to a provider host that the script did not answer fails the test.
 *
 * Environment variables:
 * - `LECTRAIL_BROWSER`: the browser to run instead of Chrome (browser-path.mjs);
 * - `LECTRAIL_UI_LANGUAGE=ar`: runs only the Arabic check (native-arabic.mjs), on a Mac;
 * - `LECTRAIL_ONLY=notebook`: runs only the check of a section's screenshots (native-notebook.mjs).
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile, cp, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { browserPath } from './browser-path.mjs';
import { claudeStream, noteResult, requestEvidence, rewriteResult } from './provider-fixtures.mjs';
import {
  PERMISSION_LOST,
  PICKER_BLOCKED,
  PICKER_CANCELLED,
  folderNotice,
  reconnectBanner
} from '../../extension/library/vault-connect.js';
import {
  BADGE_ATTENTION,
  BADGE_ATTENTION_TEXT,
  BADGE_CAP,
  BADGE_REC,
  BADGE_TEXT
} from '../../extension/shared/brand.js';
// A short check of its own: Chrome in Arabic.
if (process.env.LECTRAIL_UI_LANGUAGE === 'ar') {
  await (await import('./native-arabic.mjs')).nativeArabic();
  process.exit();
}
// Another: a section's screenshots, from the browser's library to the fixture Notebook API.
await (await import('./native-notebook.mjs')).nativeNotebook();
if (process.env.LECTRAIL_ONLY === 'notebook') process.exit();
const profile = await mkdtemp(join(tmpdir(), 'lectrail-native-'));
// Keep the Mac awake while the smoke runs: system sleep freezes Chrome and this script mid-test,
// which looks like a silent hang. -s also holds off system sleep on AC power, which an
// idle-sleep assertion alone doesn't. macOS only; the assertions end with this process.
if (process.platform === 'darwin')
  spawn('caffeinate', ['-i', '-s', '-w', String(process.pid)], { stdio: 'ignore' }).unref();
let chrome, socket, probeDir;
let counter = 0;
const pending = new Map(),
  handlers = [];
/**
 * Starts Chrome on the test's profile and connects to it: every later call goes to the browser
 * started last (the restart check at the end starts a second one).
 *
 * @param {...string} flags Extra command-line flags.
 * @returns {Promise<string>} Its DevTools address.
 */
async function launch(...flags) {
  chrome = spawn(
    browserPath(),
    [
      '--headless=new',
      '--mute-audio',
      '--enable-unsafe-extension-debugging',
      '--autoplay-policy=no-user-gesture-required',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profile,
      ...flags,
      'about:blank'
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  // Chrome's updater can inherit this output and outlive Chrome. Let go of it, or Node waits.
  chrome.once('exit', () => chrome.stderr.destroy());
  const endpoint = await new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(Error('Chrome startup timed out')), 15000);
    chrome.on('error', reject);
    chrome.on('exit', code => reject(Error('Chrome exited ' + code + ' ' + log.slice(-1000))));
    chrome.stderr.on('data', c => {
      log += c;
      const match = log.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
  });
  socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  socket.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.reject(Error(m.error.message)) : p.resolve(m.result);
    } else for (const h of handlers) h(m);
  };
  return endpoint;
}
try {
  const endpoint = await launch();
  const call = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++counter;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  // Answers a request a test page made. One that comes as the test closes the page (its icon, say)
  // has no page left to answer, which is no failure; anything else still is.
  const answerPage = (method, params, sessionId) =>
    call(method, params, sessionId).catch(error => {
      if (error.message !== 'Session with given id not found.') throw error;
    });
  // Anything a page of Lectrail's loads that its content security policy refuses.
  const refusedByCsp = [];
  handlers.push(m => {
    const entry = m.method === 'Log.entryAdded' && m.params.entry;
    if (entry && /Content Security Policy/i.test(entry.text)) refusedByCsp.push(entry.text);
  });
  const evaluate = async (s, expression) => {
    const r = await call(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      s
    );
    if (r.exceptionDetails)
      throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const until = async fn => {
    for (let i = 0; i < 200; i++) {
      const value = await fn();
      if (value) return value;
      await new Promise(r => setTimeout(r, 100));
    }
    throw Error('Native extension check timed out.');
  };
  // The toolbar badge as the browser holds it (docs/BRAND.md, "Badge states"): text, fill and
  // text colors, read from any extension page. Colors come back as [r, g, b, a].
  const rgba = hex => {
    const n = parseInt(hex.slice(1), 16);
    return [n >> 16, (n >> 8) & 255, n & 255, 255];
  };
  const badgeIn = session =>
    evaluate(
      session,
      `(async()=>({text:await chrome.action.getBadgeText({}),color:await chrome.action.getBadgeBackgroundColor({}),textColor:await chrome.action.getBadgeTextColor({}),title:await chrome.action.getTitle({})}))()`
    );
  // Lectrail sets the four one after the other, so a badge counts once two readings agree.
  const badgeWhen = (session, text) => {
    let before = '';
    return until(async () => {
      const badge = await badgeIn(session),
        now = JSON.stringify(badge),
        settled = now === before;
      before = now;
      return badge.text === text && settled ? badge : null;
    });
  };
  const assertBadge = (badge, state, fill, textColor) => {
    assert.deepEqual(badge.color, rgba(fill), `${state} badge fill`);
    assert.deepEqual(badge.textColor, rgba(textColor), `${state} badge text color`);
  };
  const protocol = await (
    await fetch('http://' + new URL(endpoint).host + '/json/protocol')
  ).json();
  // Every request to the provider hosts, from extension pages and the service worker, is
  // answered here, so nothing leaves the machine. Interception is enabled for the whole browser
  // before the extension loads: it covers only workers started after it.
  const providerRequests = [];
  const fixture = {
    holdNote: false,
    heldNote: null,
    // A note answer kept back until the test sends it (delayed()): a draft still being written.
    delayNote: false,
    delayed: null,
    summary: 'Grounded native fixture notes.'
  };
  // A fixture Gemini Notebook API (notebook.googleapis.com/v1): notebooks and Markdown sources
  // kept here. A new source is Processing, then Active on the next get. With `holdSource`, the
  // next source is made but its answer never sent: the service worker is stopped while it waits.
  const notebookApi = {
    notebooks: [],
    sources: new Map(),
    requests: [],
    holdSource: false,
    heldSource: null,
    ids: 0
  };
  const notebookAnswer = (requestId, request, json) => {
    const url = new URL(request.url),
      path = url.pathname.replace(/^\/v1\//, ''),
      raw =
        request.postData ??
        (request.postDataEntries || [])
          .map(entry => Buffer.from(entry.bytes || '', 'base64').toString())
          .join(''),
      body = raw ? JSON.parse(raw) : undefined;
    notebookApi.requests.push({
      method: request.method,
      path,
      body,
      auth: request.headers.Authorization || request.headers.authorization || ''
    });
    const now = new Date().toISOString();
    if (request.method === 'GET' && path === 'notebooks')
      return void json(200, { notebooks: notebookApi.notebooks });
    if (request.method === 'POST' && path === 'notebooks') {
      const notebook = {
        name: `notebooks/native${++notebookApi.ids}`,
        displayName: body.display_name,
        createTime: now
      };
      notebookApi.notebooks.push(notebook);
      notebookApi.sources.set(notebook.name, []);
      return void json(200, notebook);
    }
    const match = /^(notebooks\/[\w-]+)\/sources(?:\/([\w-]+))?$/.exec(path),
      list = match && notebookApi.sources.get(match[1]);
    if (!list)
      return void json(404, {
        error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.' }
      });
    if (request.method === 'GET' && !match[2]) return void json(200, { sources: list });
    if (request.method === 'POST' && !match[2]) {
      const source = {
        name: `${match[1]}/sources/s${++notebookApi.ids}`,
        displayName: body.display_name,
        mimeType: body.mime_type,
        content: body.text_content?.content,
        state: 'PROCESSING',
        createTime: now
      };
      list.push(source);
      if (notebookApi.holdSource) {
        notebookApi.holdSource = false;
        notebookApi.heldSource = requestId;
        return;
      }
      return void json(200, source);
    }
    const source = list.find(x => x.name === path);
    if (!source)
      return void json(404, {
        error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.' }
      });
    source.state = 'ACTIVE';
    return void json(200, source);
  };
  const providerHandler = m => {
    if (m.sessionId || m.method !== 'Fetch.requestPaused') return;
    const { requestId, request } = m.params;
    if (m.params.networkId) answered.add(m.params.networkId);
    const header = name =>
      Object.entries(request.headers).find(([k]) => k.toLowerCase() === name)?.[1] || '';
    const key = header('x-api-key') || header('authorization').replace(/^Bearer /, '');
    providerRequests.push(request.method + ' ' + request.url);
    const reply = (code, type, body) =>
      call('Fetch.fulfillRequest', {
        requestId,
        responseCode: code,
        responseHeaders: [
          { name: 'Content-Type', value: type },
          { name: 'Access-Control-Allow-Origin', value: '*' },
          { name: 'Access-Control-Allow-Headers', value: '*' }
        ],
        body: Buffer.from(body).toString('base64')
      }).catch(() => {});
    const json = (code, body) => reply(code, 'application/json', JSON.stringify(body));
    if (request.method === 'OPTIONS') return void json(200, {});
    if (request.url.startsWith('https://notebook.googleapis.com/'))
      return void notebookAnswer(requestId, request, json);
    if (key.includes('BAD'))
      return void json(401, {
        error: { type: 'authentication_error', message: 'invalid key ' + key }
      });
    if (request.method === 'GET' && request.url.startsWith('https://api.anthropic.com/'))
      return void json(200, {
        data: [
          {
            type: 'model',
            id: 'claude-sonnet-5-5',
            display_name: 'Claude Sonnet 5.5',
            created_at: '2026-10-01T00:00:00Z'
          },
          {
            type: 'model',
            id: 'claude-haiku-5-5',
            display_name: 'Claude Haiku 5.5',
            created_at: '2026-09-01T00:00:00Z'
          },
          {
            type: 'model',
            id: 'claude-opus-5-5',
            display_name: 'Claude Opus 5.5',
            created_at: '2026-08-01T00:00:00Z'
          }
        ],
        has_more: false,
        first_id: 'claude-sonnet-5-5',
        last_id: 'claude-opus-5-5'
      });
    if (request.method === 'GET')
      return void json(200, {
        object: 'list',
        data: [
          { id: 'gpt-6-sol', created: 1790000000 },
          { id: 'gpt-6-luna', created: 1790000000 }
        ]
      });
    if (request.url.startsWith('https://api.anthropic.com/v1/messages')) {
      const raw =
        request.postData ??
        (request.postDataEntries || [])
          .map(entry => Buffer.from(entry.bytes || '', 'base64').toString())
          .join('');
      const body = JSON.parse(raw);
      // A course's subject and path (organize.js), asked once per course.
      if ('existingSubjects' in requestEvidence(true, body)) {
        fixture.organized = (fixture.organized || 0) + 1;
        return void reply(
          200,
          'text/event-stream',
          claudeStream(
            JSON.stringify({ subject: 'Fixture subject', learningPath: 'Fixture path' }),
            body.model
          )
        );
      }
      // A Hybrid rewrite (hybrid.js): refused with a 400, a failure no retry fixes, while
      // `failRewrite` is set; else regrouped by reference.
      const asked = requestEvidence(true, body);
      if ('questionsWanted' in asked && 'summary' in asked) {
        fixture.rewrites = (fixture.rewrites || 0) + 1;
        if (fixture.failRewrite)
          return void json(400, {
            type: 'error',
            error: { type: 'invalid_request_error', message: 'Fixture: this rewrite is refused.' }
          });
        return void reply(
          200,
          'text/event-stream',
          claudeStream(JSON.stringify(rewriteResult(asked)), body.model)
        );
      }
      if (fixture.holdNote) {
        // Never answered: the service worker is stopped while it waits.
        fixture.holdNote = false;
        fixture.heldNote = requestId;
        return;
      }
      const result = noteResult(requestEvidence(true, body), {
        summary: fixture.summary,
        heading: 'Gradient descent',
        body: 'A fixture explanation linked to its source cue.',
        caption: 'Native tab-captured diagram'
      });
      const send = () =>
        reply(200, 'text/event-stream', claudeStream(JSON.stringify(result), body.model));
      if (fixture.delayNote) {
        fixture.delayNote = false;
        fixture.delayed = send;
        return;
      }
      return void send();
    }
    void json(404, { error: { type: 'not_found_error', message: 'No fixture for this request.' } });
  };
  handlers.push(providerHandler);
  await call('Fetch.enable', {
    patterns: [
      { urlPattern: 'https://api.anthropic.com/*', requestStage: 'Request' },
      { urlPattern: 'https://api.openai.com/*', requestStage: 'Request' },
      { urlPattern: 'https://notebook.googleapis.com/*', requestStage: 'Request' }
    ]
  });
  // Guard: every page and worker is held at start until its network log is on, and every
  // request it sends to a provider host must be one the fixture above answered. A request that
  // slipped past interception would reach the real provider, so it fails the test.
  const answered = new Set(),
    providerTraffic = new Map(),
    workerSessions = new Set();
  // A stopped worker restarts under its existing session, held for the debugger again: turn its
  // network log back on and let it run.
  const within = (promise, ms = 2000) =>
    Promise.race([promise, new Promise(resolve => setTimeout(() => resolve('timeout'), ms))]);
  const releaseWorkers = () =>
    Promise.all(
      [...workerSessions].map(async sessionId => {
        // Either call can time out on a restarted worker; neither result changes what follows.
        await within(call('Network.enable', {}, sessionId).catch(() => {}));
        await within(call('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {}));
      })
    );
  const providerHost = url => /^https:\/\/api\.(anthropic|openai)\.com\//.test(url);
  handlers.push(m => {
    if (m.method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo, waitingForDebugger } = m.params;
      if (targetInfo.type === 'service_worker') workerSessions.add(sessionId);
      void (async () => {
        if (
          ['page', 'service_worker', 'worker', 'shared_worker', 'other', 'iframe'].includes(
            targetInfo.type
          )
        )
          await call('Network.enable', {}, sessionId).catch(() => {});
        if (waitingForDebugger)
          await call('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
      })();
    } else if (
      m.method === 'Network.requestWillBeSent' &&
      providerHost(m.params.request.url) &&
      m.params.request.method !== 'OPTIONS'
    )
      providerTraffic.set(m.params.requestId, m.params.request.method + ' ' + m.params.request.url);
  });
  await call('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true
  });
  const extensionDomain = protocol.domains.find(x => x.domain === 'Extensions');
  if (!extensionDomain?.commands.some(x => x.name === 'loadUnpacked'))
    throw Error('This Chrome does not expose extension loading for tests.');
  const loaded = await call('Extensions.loadUnpacked', {
    path: new URL('../../extension/', import.meta.url).pathname
  });
  const extensionId = loaded.id;
  // The manifest key pins the id, so it must not depend on the folder path.
  const manifestKey = JSON.parse(
    await readFile(new URL('../../extension/manifest.json', import.meta.url), 'utf8')
  ).key;
  const pinnedId = [
    ...createHash('sha256').update(Buffer.from(manifestKey, 'base64')).digest('hex').slice(0, 32)
  ]
    .map(c => String.fromCharCode(97 + parseInt(c, 16)))
    .join('');
  assert.equal(
    extensionId,
    pinnedId,
    'The loaded extension id must match the id pinned by manifest.key.'
  );
  const worker = await until(async () =>
    (await call('Target.getTargets')).targetInfos.find(
      t => t.type === 'service_worker' && t.url.includes(extensionId)
    )
  );
  const workerSession = (
    await call('Target.attachToTarget', { targetId: worker.targetId, flatten: true })
  ).sessionId;
  // Provider calls run in the service worker. A service worker can't use import() (HTML spec),
  // so a probe extension with the real CSP and host permissions loads providers.js and the
  // vendored Anthropic SDK through a static import in a module service worker, as background.js
  // will, and builds a client. The client is never used, so nothing is sent.
  const manifest = JSON.parse(
    await readFile(new URL('../../extension/manifest.json', import.meta.url), 'utf8')
  );
  probeDir = await mkdtemp(join(tmpdir(), 'lectrail-provider-probe-'));
  // Everything but the texts, which Chrome takes only with the real manifest's default_locale.
  await cp(new URL('../../extension/', import.meta.url), probeDir, {
    recursive: true,
    filter: path => !path.endsWith('_locales')
  });
  await writeFile(
    join(probeDir, 'probe.js'),
    `import * as providers from './ai/providers.js';
globalThis.__lectrailProbe = () => {
  const client = providers.anthropicClient({ apiKey: 'native-probe-key', fetchImpl: async () => { throw Error('offline'); } });
  return { providers: providers.PROVIDERS, maxRetries: client.maxRetries, baseURL: client.baseURL };
};
`
  );
  await writeFile(
    join(probeDir, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'Lectrail provider probe',
      version: '0.0.0',
      host_permissions: manifest.host_permissions,
      content_security_policy: manifest.content_security_policy,
      background: { service_worker: 'probe.js', type: 'module' }
    })
  );
  const probeId = (await call('Extensions.loadUnpacked', { path: probeDir })).id;
  const probeWorker = await until(async () =>
    (await call('Target.getTargets')).targetInfos.find(
      t => t.type === 'service_worker' && t.url.includes(probeId)
    )
  );
  const probeSession = (
    await call('Target.attachToTarget', { targetId: probeWorker.targetId, flatten: true })
  ).sessionId;
  // The worker target appears before its ~300 modules finish evaluating.
  await until(() => evaluate(probeSession, `typeof globalThis.__lectrailProbe === 'function'`));
  assert.deepEqual(await evaluate(probeSession, 'globalThis.__lectrailProbe()'), {
    providers: ['claude', 'openai'],
    maxRetries: 1,
    baseURL: 'https://api.anthropic.com'
  });
  const player = (await call('Target.createTarget', { url: 'about:blank' })).targetId;
  const pageSession = (await call('Target.attachToTarget', { targetId: player, flatten: true }))
    .sessionId;
  const html = `<!doctype html><html><meta charset="utf-8"><title>Native capture fixture</title><style>body{margin:0;background:#eef3ef}video{display:block;width:640px;height:360px}h1{font:24px sans-serif}</style><h1 class="ytd-watch-metadata">Native fixture lesson</h1><video autoplay muted playsinline></video><script>
  const canvas=document.createElement('canvas');canvas.width=800;canvas.height=450;const ctx=canvas.getContext('2d');
  let i=0;setInterval(()=>{ctx.fillStyle='#9fb9a4';ctx.fillRect(0,0,800,450);ctx.fillStyle='#173d34';ctx.fillRect(100+(i++%2),100,280,160);ctx.font='28px sans-serif';ctx.fillText('Lectrail capture fixture',90,340);},100);
  const video=document.querySelector('video');video.srcObject=canvas.captureStream(10);video.play();
  const track=video.addTextTrack('captions','English','en');track.mode='showing';track.addCue(new VTTCue(0,120,'Gradient descent updates the parameters against the gradient.'));
  </script></html>`;
  await call(
    'Fetch.enable',
    { patterns: [{ urlPattern: '*', requestStage: 'Request' }] },
    pageSession
  );
  handlers.push(m => {
    if (m.sessionId !== pageSession || m.method !== 'Fetch.requestPaused') return;
    const p = m.params;
    if (p.request.url.startsWith('https://www.youtube.com/watch?'))
      void answerPage(
        'Fetch.fulfillRequest',
        {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
          body: Buffer.from(html).toString('base64')
        },
        pageSession
      );
    else
      void answerPage(
        'Fetch.failRequest',
        { requestId: p.requestId, errorReason: 'BlockedByClient' },
        pageSession
      );
  });
  await call(
    'Page.navigate',
    { url: 'https://www.youtube.com/watch?v=native-fixture&list=native-course' },
    pageSession
  );
  await until(() => evaluate(pageSession, `!!document.querySelector('video')?.videoWidth`));
  const trigger = extensionDomain.commands.find(x => x.name === 'triggerAction');
  if (!trigger) throw Error('This Chrome cannot trigger extension actions for tests.');
  const tabTarget = await until(async () =>
    (
      await call('Target.getTargets', { filter: [{ type: 'tab', exclude: false }] })
    ).targetInfos.find(t => t.url.includes('native-fixture'))
  );
  await call('Extensions.triggerAction', { id: extensionId, targetId: tabTarget.targetId });
  const bench = await until(async () =>
    (await call('Target.getTargets')).targetInfos.find(t =>
      t.url.startsWith('chrome-extension://' + extensionId + '/workbench.html')
    )
  );
  const benchSession = (
    await call('Target.attachToTarget', { targetId: bench.targetId, flatten: true })
  ).sessionId;
  await until(() =>
    evaluate(benchSession, `document.getElementById('course')?.value === 'native-course'`)
  );
  // The real extension serves the same module and SDK files.
  assert.equal(
    await evaluate(
      benchSession,
      `(async()=>(await import('./ai/providers.js')).anthropicClient({apiKey:'native-probe-key'}).maxRetries)()`
    ),
    1
  );
  // Provider settings in the real extension: the page may reach the provider
  // hosts (host_permissions and CSP), and a saved key lives only in chrome.storage.local.
  // Requests to those hosts are answered here, so nothing leaves the machine.
  const nativeKeys = {
    claude: 'test-claude-key-NATIVE-0006',
    openai: 'test-openai-key-NATIVE-0007'
  };
  const ui = expression => evaluate(benchSession, expression);
  await ui(`document.getElementById('openSettings').click()`);
  const typeKey = (id, value) =>
    ui(
      `(()=>{const i=document.getElementById(${JSON.stringify(id)});i.value=${JSON.stringify(value)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`
    );
  // Test key reports a failure for a rejected key and a pass for a good one, per provider.
  for (const provider of ['claude', 'openai']) {
    await typeKey(provider + '-key', 'test-' + provider + '-key-BAD-0008');
    await ui(`document.getElementById('${provider}-test-key').click()`);
    await until(() =>
      ui(`document.getElementById('${provider}-key-status').textContent.includes('Test failed')`)
    );
    const failure = await ui(`document.getElementById('${provider}-key-status').textContent`);
    assert.match(failure, /returned HTTP 401/);
    assert.equal(failure.includes('BAD-0008'), false, 'The failure message must not echo the key');
    await typeKey(provider + '-key', nativeKeys[provider]);
    await ui(`document.getElementById('${provider}-save-key').click()`);
    await until(() =>
      ui(`/models? loaded/.test(document.getElementById('${provider}-models-status').textContent)`)
    );
    assert.equal(await ui(`document.getElementById('${provider}-key').value`), '');
    await ui(`document.getElementById('${provider}-test-key').click()`);
    await until(() =>
      ui(`document.getElementById('${provider}-key-status').textContent.includes('Test passed')`)
    );
  }
  assert.ok(providerRequests.some(r => r.startsWith('GET https://api.anthropic.com/v1/models')));
  assert.ok(providerRequests.some(r => r.startsWith('GET https://api.openai.com/v1/models')));
  assert.ok(
    await ui(
      `Array.from(document.getElementById('claude-model-draft').options).some(o=>o.value==='claude-opus-5-5')`
    ),
    'The dropdown lists the provider’s models'
  );
  assert.deepEqual(await ui(`chrome.storage.local.get(['apiKey:claude','apiKey:openai'])`), {
    'apiKey:claude': nativeKeys.claude,
    'apiKey:openai': nativeKeys.openai
  });
  const nativeLeaks = await ui(
    `(async()=>{const keys=${JSON.stringify(Object.values(nativeKeys))},hits=[];const scan=(w,t)=>{for(const k of keys)if(String(t).includes(k))hits.push(w);};
      scan('outerHTML',document.documentElement.outerHTML);
      for(const i of document.querySelectorAll('input,textarea,select'))scan('value '+(i.id||i.name),(i.value||'')+(i.getAttribute('value')||''));
      const db=await new Promise((res,rej)=>{const r=indexedDB.open('course-notes-companion');r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);});
      for(const name of Array.from(db.objectStoreNames)){const all=await new Promise((res,rej)=>{const r=db.transaction(name).objectStore(name).getAll();r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);});for(const v of all)scan('indexedDB '+name,v instanceof Blob?await v.text():JSON.stringify(v));}
      db.close();
      const blob=await (await import('./library/backup.js')).createBackup();scan('backup',await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text());
      return hits;})()`
  );
  assert.deepEqual(nativeLeaks, [], 'A saved API key must not appear outside chrome.storage.local');
  for (const provider of ['claude', 'openai'])
    await ui(`document.getElementById('${provider}-remove-key').click()`);
  await until(
    async () =>
      Object.keys(await ui(`chrome.storage.local.get(['apiKey:claude','apiKey:openai'])`))
        .length === 0
  );
  // The page clears the field and turns its buttons on again a moment after the keys are gone.
  await until(() =>
    ui(
      `['claude','openai'].every(p=>document.getElementById(p+'-key-status').textContent.startsWith('No key saved.')&&!document.getElementById(p+'-save-key').disabled)`
    )
  );
  await ui(`document.querySelector('[data-close=preferencesDialog]').click()`);
  console.log(
    'Provider settings smoke passed in the real extension: key tests (fail and pass per provider), model lists through the provider hosts, and no key outside chrome.storage.local.'
  );
  // AI notes run in the service worker with a saved key and a budget (no local server).
  for (const provider of ['claude', 'openai']) {
    await typeKey(provider + '-key', nativeKeys[provider]);
    await ui(`document.getElementById('${provider}-save-key').click()`);
    await until(() =>
      ui(`/models? loaded/.test(document.getElementById('${provider}-models-status').textContent)`)
    );
    await ui(`document.getElementById('${provider}-credit').value='20'`);
  }
  await ui(
    `document.querySelector('input[name=aiProvider][value=claude]').checked=true;document.getElementById('aiForm').requestSubmit()`
  );
  const aiSettings = await until(() =>
    ui(
      `(async()=>{const s=await(await import('./library/db.js')).get('settings');return s?.budgets?.claude?.credit===20?s:null;})()`
    )
  );
  assert.equal(aiSettings.provider, 'claude');
  assert.equal(aiSettings.models.claude.draft, 'claude-haiku-5-5');
  // Lectrail works without a vault: a lecture's save waits quietly, and choosing one writes it.
  await ui(
    `(async()=>{const db=await import('./library/db.js');
    await db.saveSession({id:'no-vault-yet',identity:'https://www.youtube.com/watch?v=no-vault-yet',lessonId:'no-vault-yet',courseId:'no-vault-course',course:'No vault course',lesson:'Lecture before a vault',module:'',order:1,platform:'youtube',url:'https://www.youtube.com/watch?v=no-vault-yet',duration:60,cues:[],frames:[],events:[],result:null,personalNotes:'Written before a vault was chosen.',created:new Date().toISOString()});
    await db.queueSave('no-vault-yet');await chrome.runtime.sendMessage({target:'background',type:'ENGINE',command:'recover'});})()`
  );
  const waitingSave = `(await db.jobs()).find(j=>j.id==='save:no-vault-yet')`;
  await until(() =>
    ui(
      `(async()=>{const db=await import('./library/db.js');return ${waitingSave}?.state==='blocked';})()`
    )
  );
  await until(() =>
    ui(
      `(b=>{b?.click();return !!b;})([...document.querySelectorAll('#sessionList button')].find(b=>b.textContent.includes('Lecture before a vault')))`
    )
  );
  await until(() =>
    ui(
      `document.getElementById('activeTitle').textContent==='Lecture before a vault'&&document.getElementById('jobList').textContent.includes('Choose an Obsidian vault folder first.')`
    )
  );
  assert.deepEqual(
    await ui(
      `(async()=>{const db=await import('./library/db.js'),e=await db.get('engine-state');return {banner:document.getElementById('taskBanner').hidden,retry:document.getElementById('retryJobs').hidden,count:document.getElementById('jobCount').textContent,task:document.querySelector('#jobList p').textContent,error:!!e?.error,line:document.getElementById('vaultState').textContent};})()`
    ),
    {
      banner: true,
      retry: true,
      count: '1 task',
      task: 'Saving to vault — WaitingChoose an Obsidian vault folder first.Cancel task',
      error: false,
      line: 'Connect a vault to save to Obsidian'
    }
  );
  await evaluate(
    benchSession,
    `(async()=>{
    window.__card=['setupVault','setupVaultText','setupChooseVault'].map(id=>document.getElementById(id).textContent);
    window.showDirectoryPicker=async()=> (await navigator.storage.getDirectory()).getDirectoryHandle('Lectrail-test-vault',{create:true});
    document.getElementById('chooseVault').click();
  })()`
  );
  await until(() =>
    evaluate(
      benchSession,
      `document.getElementById('vaultName').textContent === 'Lectrail-test-vault'`
    )
  );
  await until(() =>
    ui(
      `(async()=>{const db=await import('./library/db.js'),s=await db.get('session:no-vault-yet',false);return !${waitingSave}&&!!s.savedPath&&s.savedMarkdown.includes('Written before a vault was chosen.');})()`
    )
  );
  // Get ready to learn stops asking for a vault once there is one.
  const [title, words, button] = await ui('window.__card');
  assert.deepEqual([title, button], ['Keep your notes', 'Connect Obsidian']);
  assert.match(words, /Connect a vault to save into Obsidian too/);
  assert.deepEqual(
    await ui(
      `['setupVault','setupVaultText','setupChooseVault'].map(id=>document.getElementById(id).textContent)`
    ),
    [
      'Connected: Lectrail-test-vault',
      'Your notes stay on this device, and their files go to this folder.',
      'Change vault'
    ]
  );
  // The open lesson's line under Study notes follows the choice.
  await until(() =>
    ui(`document.getElementById('vaultState').textContent==='Saved in Lectrail-test-vault'`)
  );
  // The folder holds no Obsidian settings, so a line says so. It outlives the status line, which goes
  // on to say that the note was saved, and goes by itself once Obsidian has opened the folder.
  const folderLine = `document.querySelector('[data-notice="folder"]')`;
  await until(() => ui(`!!${folderLine}`));
  assert.equal(
    await ui(`${folderLine}.querySelector('p').textContent`),
    folderNotice('Lectrail-test-vault')
  );
  assert.deepEqual(
    await ui(`[...${folderLine}.querySelectorAll('button')].map(b=>b.textContent)`),
    ['Change vault', 'Dismiss']
  );
  await ui(
    `(async()=>{const vault=await(await import('./library/db.js')).get('vault');await vault.getDirectoryHandle('.obsidian',{create:true});dispatchEvent(new Event('focus'));})()`
  );
  await until(() => ui(`!${folderLine}`));
  await ui(
    `(async()=>{const db=await import('./library/db.js');await db.patchSession('no-vault-yet',{deletedAt:new Date().toISOString()});await db.deleteLessonsForever(['no-vault-yet']);})()`
  );
  console.log(
    'No vault passed: a lecture’s save waits without a warning, and choosing a folder writes it. A folder that is no Obsidian vault is said to be none, until it is one.'
  );
  await evaluate(
    benchSession,
    `document.querySelector('[name=noteMode]').value='realtime';document.getElementById('settings').requestSubmit();`
  );
  await until(() =>
    evaluate(
      benchSession,
      `document.getElementById('status').textContent.includes('Preferences saved')`
    )
  );
  await evaluate(benchSession, `document.getElementById('start').click()`);
  try {
    await until(() =>
      evaluate(
        benchSession,
        `(async()=> !!(await (await import('./library/db.js')).get('engine-state'))?.running)()`
      )
    );
  } catch (error) {
    // eslint-disable-next-line preserve-caught-error -- keeps the existing error message; attaching a cause would change error output
    throw Error(
      error.message +
        ' ' +
        (await evaluate(benchSession, `document.getElementById('status').textContent`))
    );
  }
  try {
    await until(() =>
      evaluate(
        benchSession,
        `(async()=>{const db=await import('./library/db.js');const state=await db.get('engine-state');return (await db.get('session:'+state.sessionId,false)).frames.length>0;})()`
      )
    );
  } catch (error) {
    // eslint-disable-next-line preserve-caught-error -- keeps the existing error message; attaching a cause would change error output
    throw Error(
      error.message +
        ' ' +
        (await evaluate(
          benchSession,
          `(async()=>JSON.stringify(await(await import('./library/db.js')).get('engine-state')))()`
        ))
    );
  }
  // Continuous mode must generate notes from incoming evidence without a button click.
  await until(() =>
    evaluate(
      benchSession,
      `(async()=>{const db=await import('./library/db.js');const state=await db.get('engine-state');const note=await db.get('session:'+state.sessionId,false);return !!note.result;})()`
    )
  );
  // A screenshot joins the next draft instead of starting one of its own (live.js draftDue).
  // The fixture's one long caption never starts another, so Update notes now drafts it.
  await evaluate(
    benchSession,
    `(async()=>{const state=await (await import('./library/db.js')).get('engine-state');return chrome.runtime.sendMessage({target:'engine',type:'generate',sessionId:state.sessionId});})()`
  );
  await until(() =>
    evaluate(
      benchSession,
      `(async()=>{const db=await import('./library/db.js');const state=await db.get('engine-state');const note=await db.get('session:'+state.sessionId,false);return !!note.savedNoteName && note.result?.screenshots.length>0;})()`
    )
  );
  // Read once the latest save is written: the note embeds its screenshot, and every image it
  // embeds is in the course's _attachments. A save that lands while it is read makes it look again.
  const vaultEvidence = await until(() =>
    evaluate(
      benchSession,
      `(async()=>{
    const db=await import('./library/db.js'), state=await db.get('engine-state'), s=await db.get('session:'+state.sessionId,false), vault=await db.get('vault');
    const folder=async path=>{let dir=vault;for(const part of path.split('/'))dir=await dir.getDirectoryHandle(part);return dir;};
    const parts=s.savedPath.split('/'), name=parts.pop();
    const note=await(await(await folder(parts.join('/'))).getFileHandle(name)).getFile();
    const course=await folder(s.savedRoot), attachments=await course.getDirectoryHandle('_attachments');
    const images=[];for await(const [file] of attachments.entries())images.push(file);
    const index=await(await(await course.getFileHandle('_Course.md')).getFile()).text();
    const text=await note.text(), embedded=[...text.matchAll(/!\\[\\[([^|\\]]+)/g)].map(m=>m[1]);
    if(!embedded.length||!embedded.every(file=>images.includes(file)))return null;
    const place=(await import('./notes/core.js')).lecturePlace(s);
    // The section's source is written after the note and the index: wait for this save's, which
    // has the screenshot, not an earlier save's.
    const sources=[];try{for await(const [file,handle] of (await course.getDirectoryHandle('_notebook')).entries())sources.push({file,text:await(await handle.getFile()).text()});}catch{return null;}
    if(!sources.some(x=>x.text.includes('\\n## '+place.lectureName)&&x.text.includes('\\n[Image at ')))return null;
    return {path:s.savedPath,root:s.savedRoot,text,index,images,embedded,selectedImages:s.result.screenshots.length,sources,place,course:s.course,courseId:s.platform+':'+s.courseId};
  })().catch(e=>{if(e.name==='NotReadableError')return null;throw e;})`
    )
  );
  assert.match(vaultEvidence.text, /Grounded native fixture notes/);
  assert.equal(vaultEvidence.selectedImages, 1);
  // The vault's layout: Courses/<Category>/<Course>/<NN Section>/<NN Lecture>.md
  // with no ids in names, the images and transcript in _attachments, and _Course.md linking it.
  assert.match(vaultEvidence.path, /^Courses\/[^/]+\/[^/]+\/\d{2} [^/]+\/\d{2} [^/]+\.md$/);
  assert.equal(vaultEvidence.path.split('/').slice(0, 3).join('/'), vaultEvidence.root);
  assert.doesNotMatch(vaultEvidence.path, /--/);
  assert.ok(vaultEvidence.images.some(file => file.endsWith('.vtt')));
  assert.ok(
    vaultEvidence.index.includes(
      encodeURI(vaultEvidence.path.slice(vaultEvidence.root.length + 1)).replace(/[()]/g, c =>
        c === '(' ? '%28' : '%29'
      )
    )
  );
  assert.match(vaultEvidence.text, /^status: "(draft|final)"$/m);
  assert.match(vaultEvidence.text, /^tags: \["course\/[^"]+"/m);
  // The section's Gemini Notebook source: the _notebook file holding the
  // lecture under its numbered heading, with a header naming the course and the section, in plain
  // Markdown with the screenshot described in words.
  const nativeSource = vaultEvidence.sources.find(x =>
    x.text.includes(`\n## ${vaultEvidence.place.lectureName}`)
  );
  assert.ok(nativeSource, JSON.stringify(vaultEvidence.sources.map(x => x.file)));
  const nativeSection = nativeSource.file.replace(/\.md$/, '');
  assert.ok(
    nativeSource.text.startsWith(`# ${vaultEvidence.course} — ${nativeSection}\n`),
    nativeSource.text
  );
  assert.match(nativeSource.text, /^\[Image at [\d:]+: /m);
  assert.doesNotMatch(nativeSource.text, /^---$|!\[\[|\]\(https?:/m);
  // _Course.md: the course's id and progress, then that section with its progress and
  // the lecture linked with its status.
  assert.ok(
    vaultEvidence.index.includes(`\ncourse_id: ${JSON.stringify(vaultEvidence.courseId)}\n`),
    vaultEvidence.index
  );
  assert.match(vaultEvidence.index, /^- \*\*Progress:\*\* \d+ of \d+ lectures? noted/m);
  const nativeAt = vaultEvidence.index.indexOf(`\n## ${nativeSection}\n\n`);
  assert.ok(nativeAt >= 0, vaultEvidence.index);
  assert.match(vaultEvidence.index.slice(nativeAt), /^\n## .+\n\n\d+ of \d+ lectures? noted/);
  assert.match(vaultEvidence.index, /\.md\) · (draft|final)$/m);
  // A region snip in the real extension. The engine asks the service worker
  // for the overlay, which runs in the lesson page's top frame; a drag there sends the rectangle
  // from the page to the engine, and the snip is cut from the tab-capture frame of the moment it
  // was asked for, then the overlay is gone.
  assert.deepEqual(
    await evaluate(benchSession, `chrome.runtime.sendMessage({target:'engine',type:'snip'})`),
    { ok: true, waiting: true }
  );
  await until(() => evaluate(pageSession, `!!document.querySelector('lectrail-snip')`));
  const playerBox = await evaluate(
    pageSession,
    `(()=>{const r=document.querySelector('video').getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};})()`
  );
  // The fixture's dark block is at canvas pixels 100–380 × 100–260 of 800×450.
  const onCanvas = (u, v) => [
    playerBox.x + (u * playerBox.width) / 800,
    playerBox.y + (v * playerBox.height) / 450
  ];
  const drag = (type, [x, y]) =>
    call(
      'Input.dispatchMouseEvent',
      { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 },
      pageSession
    );
  await drag('mousePressed', onCanvas(120, 115));
  await drag('mouseMoved', onCanvas(250, 180));
  await drag('mouseMoved', onCanvas(360, 245));
  await drag('mouseReleased', onCanvas(360, 245));
  const nativeSnip = await until(() =>
    evaluate(
      benchSession,
      `(async()=>{const db=await import('./library/db.js');const state=await db.get('engine-state');const s=await db.get('session:'+state.sessionId,false);const f=s.frames.findLast(f=>f.reason==='Region snip');if(!f)return null;const img=await createImageBitmap(await db.getAsset(f.assetKey));const c=new OffscreenCanvas(img.width,img.height),x=c.getContext('2d');x.drawImage(img,0,0);const d=x.getImageData(Math.floor(img.width/2),Math.floor(img.height/2),1,1).data;return {width:img.width,height:img.height,center:[d[0],d[1],d[2]]};})()`
    )
  );
  // 240×130 canvas pixels of the dark block, at the player's shape on the page.
  assert.ok(
    Math.abs(nativeSnip.width / nativeSnip.height - 240 / 130) < 0.08,
    JSON.stringify(nativeSnip)
  );
  assert.ok(nativeSnip.center[0] < 70 && nativeSnip.center[1] < 110, JSON.stringify(nativeSnip));
  await until(() => evaluate(pageSession, `!document.querySelector('lectrail-snip')`));
  console.log(
    `Region snip passed in the real extension: overlay on the lesson page, a drag, and a ${nativeSnip.width}×${nativeSnip.height} snip of the code block from tab capture.`
  );
  // Badge state: Recording. White on the recording fill, with the lecture in the tooltip.
  const recBadge = await badgeWhen(benchSession, 'REC');
  assertBadge(recBadge, 'REC', BADGE_REC, BADGE_TEXT);
  assert.match(recBadge.title, /^Lectrail: recording /);
  // A click on the icon that can't be used while a lecture records: on a page without a lesson,
  // and on another lesson. The icon says why, the one study
  // window and the recording stay as they are, and REC is back a few seconds later.
  {
    const otherLesson = 'https://www.youtube.com/watch?v=native-other&list=native-course',
      target = async url => {
        const targetId = (await call('Target.createTarget', { url: 'about:blank' })).targetId,
          { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
        if (url === otherLesson) {
          await call(
            'Fetch.enable',
            { patterns: [{ urlPattern: '*', requestStage: 'Request' }] },
            sessionId
          );
          handlers.push(m => {
            if (m.sessionId !== sessionId || m.method !== 'Fetch.requestPaused') return;
            void answerPage(
              'Fetch.fulfillRequest',
              {
                requestId: m.params.requestId,
                responseCode: 200,
                responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
                body: Buffer.from(html).toString('base64')
              },
              sessionId
            );
          });
        }
        await call('Page.navigate', { url }, sessionId);
        const tab = await until(async () =>
          (
            await call('Target.getTargets', { filter: [{ type: 'tab', exclude: false }] })
          ).targetInfos.find(t => t.url.startsWith(url))
        );
        if (url === otherLesson)
          await until(() => evaluate(sessionId, `!!document.querySelector('video')?.videoWidth`));
        return { targetId, tab };
      },
      recordingNow = () =>
        evaluate(
          benchSession,
          `(async()=>{const e=await (await import('./library/db.js')).get('engine-state');return {running:e.running,sessionId:e.sessionId,tabId:e.tabId,updated:e.updated};})()`
        ),
      studyWindows = async () =>
        (await call('Target.getTargets')).targetInfos
          .filter(t => t.url.startsWith(`chrome-extension://${extensionId}/workbench.html`))
          .map(t => t.targetId);
    const recordingBefore = await recordingNow();
    for (const [url, reason] of [
      [
        'chrome://version/',
        'Lectrail: needs attention, Open a lesson on YouTube, Udemy, Coursera, or LinkedIn Learning first.'
      ],
      [
        otherLesson,
        'Lectrail: needs attention, Pause the existing lesson before connecting another player.'
      ]
    ]) {
      const page = await target(url);
      await call('Extensions.triggerAction', { id: extensionId, targetId: page.tab.targetId });
      const refused = await badgeWhen(benchSession, '!');
      assert.equal(refused.title, reason);
      const back = await badgeWhen(benchSession, 'REC');
      assertBadge(back, 'REC', BADGE_REC, BADGE_TEXT);
      assert.equal(back.title, recBadge.title, 'The tooltip names the lecture again');
      assert.deepEqual(await studyWindows(), [bench.targetId], 'One study window');
      await call('Target.closeTarget', { targetId: page.targetId });
    }
    const recordingAfter = await recordingNow();
    assert.deepEqual(
      [recordingAfter.running, recordingAfter.sessionId, recordingAfter.tabId],
      [true, recordingBefore.sessionId, recordingBefore.tabId],
      'The same lecture records in the same tab'
    );
    assert.ok(recordingAfter.updated > recordingBefore.updated + 5000, 'It never stopped');
    assert.equal(
      await evaluate(benchSession, `document.getElementById('pause').textContent`),
      'Pause recording',
      'The study window stays on the lecture'
    );
    console.log(
      'Refused clicks passed: on a page without a lesson and on another lesson the icon said why, then REC again; one study window and the recording untouched.'
    );
  }
  // Personal writing commits while the real tab capture remains active.
  await evaluate(
    benchSession,
    `document.getElementById('personalNotes').value='Remember the sign of the gradient.';document.getElementById('personalNotes').dispatchEvent(new Event('input',{bubbles:true}));`
  );
  await until(() =>
    evaluate(
      benchSession,
      `(async()=>{const db=await import('./library/db.js'),state=await db.get('engine-state');return state.running&&(await db.get('session:'+state.sessionId,false)).personalNotes==='Remember the sign of the gradient.';})()`
    )
  );
  // Save to vault never pauses or stops the recording: it saves what has been captured so far
  // and the capture carries on.
  const recordingBeforeSave = await evaluate(
    benchSession,
    `(async()=>(await (await import('./library/db.js')).get('engine-state')).updated)()`
  );
  await evaluate(benchSession, `document.getElementById('saveVault').click()`);
  await until(() =>
    evaluate(
      benchSession,
      `/^Saved in .*Recording continues\\.$/.test(document.getElementById('status').textContent)`
    )
  );
  assert.equal(
    await evaluate(
      benchSession,
      `(async()=>!!(await (await import('./library/db.js')).get('engine-state')).running&&document.getElementById('pause').textContent==='Pause recording')()`
    ),
    true,
    'Save to vault leaves the recording running'
  );
  await until(() =>
    evaluate(
      benchSession,
      `(async()=>{const state=await (await import('./library/db.js')).get('engine-state');return state.running&&state.updated>${recordingBeforeSave}+1000;})()`
    )
  );
  console.log('Save to vault passed while recording: the recording kept running.');
  // Editing never pauses recording. The docked side panel, at its 360 px
  // design width, edits a section while the lecture records and saves it while a draft is being
  // written; the draft then lands, waits for review, and merges through merge-review.
  const benchTab = await evaluate(benchSession, `new URL(location.href).searchParams.get('tab')`);
  const panel = (
      await call('Target.createTarget', {
        url: `chrome-extension://${extensionId}/workbench.html?tab=${benchTab}&docked=1`
      })
    ).targetId,
    panelSession = (await call('Target.attachToTarget', { targetId: panel, flatten: true }))
      .sessionId;
  await call(
    'Emulation.setDeviceMetricsOverride',
    { width: 360, height: 800, deviceScaleFactor: 1, mobile: false },
    panelSession
  );
  const inPanel = expression => evaluate(panelSession, expression);
  const recordingState = () =>
    evaluate(
      benchSession,
      `(async()=>(await (await import('./library/db.js')).get('engine-state')))()`
    );
  await until(() =>
    inPanel(
      `!!document.body?.classList.contains('docked')&&document.getElementById('editNotes')?.disabled===false`
    )
  );
  await inPanel(`document.getElementById('editNotes').click()`);
  await until(() => inPanel(`!!document.querySelector('#preview .note-section .section-edit')`));
  await inPanel(`document.querySelector('#preview .note-section .section-edit').click()`);
  await until(() => inPanel(`!!document.querySelector('#preview form.section-editor textarea')`));
  const editing = await inPanel(
    `({width:innerWidth,scroll:document.documentElement.scrollWidth,body:document.body.scrollWidth,editor:document.querySelector('#preview form.section-editor').getBoundingClientRect().right})`
  );
  assert.equal(editing.width, 360);
  assert.ok(
    editing.scroll <= 360 && editing.body <= 360 && editing.editor <= 360,
    `No horizontal scroll at 360 px with the editor open (${JSON.stringify(editing)})`
  );
  const locked = await evaluate(
    benchSession,
    `(async()=>{const db=await import('./library/db.js'),state=await db.get('engine-state'),s=await db.get('session:'+state.sessionId,false);return {running:state.running,lock:s.editLock,first:s.result.sections[0].id};})()`
  );
  assert.equal(locked.running, true, 'Opening the editor leaves the recording running');
  assert.equal(locked.lock?.sectionId, locked.first, 'The open section is locked on the lesson');
  // A draft is being written (its answer kept back) when the learner saves. Update notes now
  // is asked again until a request is under way: one asked for while another draft runs waits
  // for it.
  fixture.delayNote = true;
  await until(async () => {
    if (!fixture.delayed)
      await evaluate(
        benchSession,
        `(async()=>{const state=await (await import('./library/db.js')).get('engine-state');return chrome.runtime.sendMessage({target:'engine',type:'generate',sessionId:state.sessionId});})()`
      );
    for (let i = 0; i < 10 && !fixture.delayed; i++) await new Promise(r => setTimeout(r, 100));
    return !!fixture.delayed;
  });
  await inPanel(
    `(()=>{const f=document.querySelector('#preview form.section-editor');f.querySelector('textarea').value+='\\n\\n- My own check: subtract the gradient to go downhill.';f.requestSubmit();})()`
  );
  // The editor closes once the save is stored (a refusal would keep it open with the reason).
  try {
    await until(() => inPanel(`!document.querySelector('#preview form.section-editor')`));
  } catch (error) {
    // eslint-disable-next-line preserve-caught-error -- the editor's own line says why
    throw Error(
      error.message +
        ' ' +
        (await inPanel(
          `document.querySelector('#preview .editor-status')?.textContent+' | '+document.getElementById('status').textContent`
        ))
    );
  }
  const savedAt = (await recordingState()).updated;
  fixture.delayed();
  fixture.delayed = null;
  // The draft lands after the save: it waits for review, and the recording carries on.
  await until(() =>
    evaluate(
      benchSession,
      `(async()=>(await (await import('./library/db.js')).jobs()).some(j=>j.kind==='generate'&&j.state==='review'))()`
    )
  );
  await until(async () => {
    const state = await recordingState();
    return state.running && state.updated > savedAt + 1000;
  });
  const edited = await evaluate(
    benchSession,
    `(async()=>{const db=await import('./library/db.js'),state=await db.get('engine-state'),s=await db.get('session:'+state.sessionId,false),section=s.result.sections.find(x=>x.id===${JSON.stringify(locked.first)});return {lock:s.editLock,body:section.body,protected:s.userEditedSectionIds.includes(section.id)};})()`
  );
  assert.equal(edited.lock, null, 'The save released the lock');
  assert.ok(edited.protected, 'The saved section is protected from automatic rewrites');
  assert.match(edited.body, /My own check: subtract the gradient to go downhill\.$/);
  // The held answer merges later, into the notes as they are then; the edit stays as saved.
  await evaluate(
    benchSession,
    `(async()=>{const job=(await (await import('./library/db.js')).jobs()).find(j=>j.state==='review');return chrome.runtime.sendMessage({target:'engine',type:'merge-review',jobId:job.id,sessionId:job.sessionId});})()`
  );
  await until(() =>
    evaluate(
      benchSession,
      `(async()=>!(await (await import('./library/db.js')).jobs()).some(j=>j.state==='review'))()`
    )
  );
  assert.equal(
    await evaluate(
      benchSession,
      `(async()=>{const db=await import('./library/db.js'),state=await db.get('engine-state'),s=await db.get('session:'+state.sessionId,false);return state.running&&s.result.sections.find(x=>x.id===${JSON.stringify(locked.first)}).body;})()`
    ),
    edited.body,
    'Merging the held answer leaves the edited section and the recording as they were'
  );
  // Timestamp links seek the lecture's own player. The fixture's player is a
  // live stream, which cannot seek, so its currentTime setter records the request.
  await evaluate(
    pageSession,
    `(()=>{const v=document.querySelector('video');window.__seeks=[];Object.defineProperty(v,'currentTime',{configurable:true,get:()=>0,set:t=>window.__seeks.push([t,Date.now()])});})()`
  );
  const tabCount = async () =>
    (await call('Target.getTargets', { filter: [{ type: 'tab', exclude: false }] })).targetInfos
      .length;
  const tabsBefore = await tabCount();
  const wanted = await inPanel(
    `(()=>{const a=document.querySelector('#preview .note-section a.source-time[data-seek]');window.__clickedAt=Date.now();a.click();return Number(a.dataset.seek);})()`
  );
  await until(() => evaluate(pageSession, `window.__seeks.length>0`));
  const [seekedTo, seekedAt] = await evaluate(pageSession, `window.__seeks[0]`);
  assert.equal(seekedTo, wanted, 'The click seeks the lesson player to the section time');
  assert.ok(
    seekedAt - (await inPanel(`window.__clickedAt`)) < 1000,
    'The seek lands within 1 s of the click'
  );
  assert.equal(await tabCount(), tabsBefore, 'A timestamp click opens no tab');
  await evaluate(pageSession, `delete document.querySelector('video').currentTime`);
  // With the lesson's tab closed the link opens one, at that moment. The same panel code is
  // asked for a lesson no tab shows.
  const closedUrl = 'https://www.youtube.com/watch?v=closed-lesson';
  await inPanel(
    `(async()=>{const n=await import('./notes/note-links.js'),k=await import('./library/knowledge.js');const link=k.sourceLink({url:${JSON.stringify(closedUrl)}},75);await n.openMoment(n.seekRequest({url:${JSON.stringify(closedUrl)}},75,99999,link),{ask:(type,data)=>chrome.runtime.sendMessage({target:'background',type,...data}).then(r=>r.value),open:url=>chrome.tabs.create({url})});})()`
  );
  const openedTab = await until(async () =>
    (
      await call('Target.getTargets', { filter: [{ type: 'tab', exclude: false }] })
    ).targetInfos.find(t => t.url.startsWith(closedUrl))
  );
  assert.match(openedTab.url, /[?&]t=75s/, 'With no lesson tab the link opens one at that moment');
  await call('Target.closeTarget', { targetId: openedTab.targetId });
  await call('Target.closeTarget', { targetId: panel });
  console.log(
    'Editing in the side panel passed while recording: no horizontal scroll at 360 px, the section locked while open, saved while a draft was being written, that draft held for review and merged, and the recording kept running.'
  );
  // Dock beside lesson moves Lectrail into the side panel and closes the study window, and the
  // toolbar opens it docked from then on (background.js Layout). Recording carries on.
  const checkpointBefore = await evaluate(
    benchSession,
    `(async()=> (await (await import('./library/db.js')).get('engine-state')).updated)()`
  );
  const layoutState = tabId =>
    evaluate(
      workerSession,
      `(async()=>({options:await chrome.sidePanel.getOptions({tabId:${tabId}}),behavior:await chrome.sidePanel.getPanelBehavior(),layout:(await chrome.storage.local.get('layout')).layout}))()`
    );
  assert.equal(
    (await layoutState(benchTab)).layout,
    'window',
    'Lectrail opens in a window at first'
  );
  await evaluate(benchSession, `document.getElementById('dockPanel').click()`).catch(() => {});
  await until(
    async () =>
      !(await call('Target.getTargets')).targetInfos.some(t => t.targetId === bench.targetId)
  );
  const docking = await layoutState(benchTab);
  assert.equal(docking.options.enabled, true);
  assert.match(docking.options.path, /docked=1/);
  assert.deepEqual(docking.behavior, { openPanelOnActionClick: true });
  assert.equal(docking.layout, 'docked');
  await evaluate(
    workerSession,
    `globalThis.__lectrailRead=async(key,store='records')=>{const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('course-notes-companion');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});return new Promise((resolve,reject)=>{const r=db.transaction(store).objectStore(store).get(key);r.onsuccess=()=>{const value=r.result;db.close();resolve(value);};r.onerror=()=>reject(r.error);});};`
  );
  const readState = `__lectrailRead('engine-state')`;
  await until(async () => {
    const state = await evaluate(workerSession, readState);
    return state.running && state.updated > checkpointBefore + 2000;
  });
  const paused = await evaluate(
    workerSession,
    `chrome.runtime.sendMessage({target:'engine',type:'pause'})`
  );
  assert.equal(paused.ok, true);
  const state = await evaluate(workerSession, readState);
  assert.equal(state.running, false);
  const mainSessionId = state.sessionId;
  const record = await evaluate(
    workerSession,
    `(async()=>{const state=await __lectrailRead('engine-state');const s=await __lectrailRead('session:'+state.sessionId);const blob=await __lectrailRead(s.frames[0].assetKey,'assets');return {cues:s.cues.length,frames:s.frames.length,imageBytes:blob.size};})()`
  );
  assert.ok(record.cues > 0);
  assert.ok(record.imageBytes > 0);
  // The course had no subject or path, so the AI suggested them, once (organize.js), and the
  // lecture took them.
  await until(() =>
    evaluate(
      workerSession,
      `(async()=>{const s=await __lectrailRead('session:'+${JSON.stringify(mainSessionId)});const c=(await __lectrailRead('profiles'))?.courses?.[s.platform+':'+s.courseId];return s.subject==='Fixture subject'&&s.learningPath==='Fixture path'&&c?.subject==='Fixture subject'&&!!c.organizeAsked&&c.suggested?.learningPath==='Fixture path';})()`
    )
  );
  assert.equal(fixture.organized, 1, 'One suggestion for the course');
  // Docked, the toolbar icon toggles the panel beside the lesson (Chrome opens it), and Open in a
  // window moves Lectrail back into the study window and remembers that.
  const panels = async () =>
    (await call('Target.getTargets')).targetInfos.filter(t =>
      t.url.startsWith(`chrome-extension://${extensionId}/workbench.html`)
    );
  const dockedPanel = async () =>
    (await panels()).find(t => t.url.includes('docked=1') && t.url.includes(`tab=${benchTab}`));
  if (await dockedPanel()) {
    await call('Extensions.triggerAction', { id: extensionId, targetId: tabTarget.targetId });
    await until(async () => !(await dockedPanel()));
  }
  await call('Extensions.triggerAction', { id: extensionId, targetId: tabTarget.targetId });
  const reopened = await until(dockedPanel),
    reopenedSession = (
      await call('Target.attachToTarget', { targetId: reopened.targetId, flatten: true })
    ).sessionId;
  await until(() =>
    evaluate(
      reopenedSession,
      `document.getElementById('dockPanel')?.hidden===true&&document.getElementById('undockPanel')?.hidden===false`
    )
  );
  await evaluate(reopenedSession, `document.getElementById('undockPanel').click()`).catch(() => {});
  const undocked = await until(async () =>
    (await panels()).find(t => !t.url.includes('docked=1') && t.url.includes(`tab=${benchTab}`))
  );
  await until(async () => !(await dockedPanel()));
  const windowLayout = await layoutState(benchTab);
  assert.deepEqual(windowLayout.behavior, { openPanelOnActionClick: false });
  assert.equal(windowLayout.layout, 'window');
  await call('Target.closeTarget', { targetId: undocked.targetId });
  console.log(
    'Layout passed: Dock closes the window and is remembered, the toolbar toggles the docked panel, and Open in a window moves back and is remembered.'
  );
  // Import a real WebM and capture its extension-owned local player.
  const videoBase64 = await evaluate(
    pageSession,
    `(async()=>{const chunks=[],recorder=new MediaRecorder(document.querySelector('video').srcObject,{mimeType:'video/webm'});recorder.ondataavailable=e=>chunks.push(e.data);const stopped=new Promise(r=>recorder.onstop=r);recorder.start();await new Promise(r=>setTimeout(r,1200));recorder.stop();await stopped;return await new Promise(r=>{const f=new FileReader();f.onload=()=>r(f.result.split(',')[1]);f.readAsDataURL(new Blob(chunks,{type:'video/webm'}));});})()`
  );
  const importTarget = (
      await call('Target.createTarget', {
        url: 'chrome-extension://' + extensionId + '/workbench.html'
      })
    ).targetId,
    importSession = (await call('Target.attachToTarget', { targetId: importTarget, flatten: true }))
      .sessionId;
  await until(() =>
    evaluate(
      importSession,
      `document.getElementById('status')&&!document.getElementById('status').textContent.includes('initialize')`
    )
  );
  const local = await evaluate(
    importSession,
    `(async()=>{const {importSource}=await import('./library/imports.js');const bytes=Uint8Array.from(atob(${JSON.stringify(videoBase64)}),c=>c.charCodeAt(0));const s=await importSource(new File([bytes],'native-video.webm',{type:'video/webm'}),{course:'Local video fixtures',subject:'Design'});return {id:s.id,url:s.url};})()`
  );
  const localTarget = (await call('Target.createTarget', { url: local.url })).targetId,
    localSession = (await call('Target.attachToTarget', { targetId: localTarget, flatten: true }))
      .sessionId;
  await until(() => evaluate(localSession, `document.getElementById('localVideo')?.videoWidth>0`));
  await evaluate(
    localSession,
    `document.getElementById('localVideo').loop=true;document.getElementById('localVideo').play();document.getElementById('studySource').click()`
  );
  const localBench = await until(async () =>
    (await call('Target.getTargets')).targetInfos.find(t => t.url.includes('session=' + local.id))
  );
  const localBenchSession = (
    await call('Target.attachToTarget', { targetId: localBench.targetId, flatten: true })
  ).sessionId;
  await until(() =>
    evaluate(
      localBenchSession,
      `document.getElementById('activeTitle')?.textContent==='native-video'`
    )
  );
  await evaluate(localBenchSession, `document.getElementById('pause').click()`);
  try {
    await until(() =>
      evaluate(
        localBenchSession,
        `(async()=>{const db=await import('./library/db.js');const s=await db.get('session:'+${JSON.stringify(local.id)},false);return !!s.result&&s.frames.length>0;})()`
      )
    );
  } catch (error) {
    // eslint-disable-next-line preserve-caught-error -- keeps the existing error message; attaching a cause would change error output
    throw Error(
      'Local video: ' +
        error.message +
        ' ' +
        (await evaluate(localBenchSession, `document.getElementById('status').textContent`))
    );
  }
  await evaluate(localBenchSession, `document.getElementById('pause').click()`);
  await until(() =>
    evaluate(
      localBenchSession,
      `(async()=>!(await(await import('./library/db.js')).get('engine-state')).running)()`
    )
  );
  await call('Target.closeTarget', { targetId: localTarget });
  await call('Target.closeTarget', { targetId: localBench.targetId });
  await call('Target.closeTarget', { targetId: importTarget });
  // Exercise actual content-script adapters on owned Udemy/Coursera-shaped pages.
  for (const [platform, url, titleMarkup] of [
    [
      'udemy',
      'https://www.udemy.com/course/native-course/learn/lecture/42',
      '<h1 data-purpose="lecture-title">Udemy fixture lesson</h1><div data-purpose="course-header-title">Udemy fixture course</div>'
    ],
    [
      'coursera',
      'https://www.coursera.org/learn/native-course/lecture/abc',
      '<h1>Coursera fixture lesson</h1><div data-e2e="course-name">Coursera fixture course</div>'
    ],
    ['web', 'https://learning.example.org/tutorial', '<h1>Generic HTML5 fixture</h1>']
  ]) {
    const target = (await call('Target.createTarget', { url: 'about:blank' })).targetId,
      sid = (await call('Target.attachToTarget', { targetId: target, flatten: true })).sessionId;
    await call('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sid);
    const pageHtml = html.replace(
      '<h1 class="ytd-watch-metadata">Native fixture lesson</h1>',
      titleMarkup
    );
    handlers.push(m => {
      if (m.sessionId !== sid || m.method !== 'Fetch.requestPaused') return;
      void answerPage(
        'Fetch.fulfillRequest',
        {
          requestId: m.params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
          body: Buffer.from(pageHtml).toString('base64')
        },
        sid
      );
    });
    await call('Page.navigate', { url }, sid);
    await until(() => evaluate(sid, `!!document.querySelector('video')?.videoWidth`));
    const tab = await until(async () =>
      (
        await call('Target.getTargets', { filter: [{ type: 'tab', exclude: false }] })
      ).targetInfos.find(t => t.url === url)
    );
    await call('Extensions.triggerAction', { id: extensionId, targetId: tab.targetId });
    // Asked as the engine asks while it records: other samples carry no cues (content.js).
    const sample = await until(() =>
      evaluate(
        workerSession,
        `(async()=>{try { const tab=(await chrome.tabs.query({})).find(t=>t.url===${JSON.stringify(url)});if(!tab)return null;const sample=(await chrome.scripting.executeScript({target:{tabId:tab.id},func:captions=>globalThis.__lectrailSample?.(captions),args:[{recording:'native-adapters',language:'English'}]}))[0]?.result;return sample?.video&&sample.cues.length?sample:null;}catch{return null;}})()`
      )
    );
    assert.equal(sample.platform, platform);
    assert.equal(sample.video, true);
    assert.ok(sample.lesson.includes('fixture'));
    assert.ok(sample.cues.length);
    await call('Target.closeTarget', { targetId: target });
  }
  // Chrome stops the service worker in the middle of an AI call. The job keeps its place in the
  // IndexedDB queue; the alarm wakes a new worker, which resumes the job and completes it.
  const reader = (
      await call('Target.createTarget', {
        url: 'chrome-extension://' + extensionId + '/guide.html'
      })
    ).targetId,
    readerSession = (await call('Target.attachToTarget', { targetId: reader, flatten: true }))
      .sessionId;
  // The new tab's empty first page is complete too: wait for the guide itself.
  await until(() =>
    evaluate(
      readerSession,
      `location.protocol==='chrome-extension:'&&document.readyState==='complete'`
    ).catch(() => false)
  );
  // The pages load everything they need under the content security policy, a PDF source's frame
  // included, and the storage area with the API keys is closed to content scripts.
  const pdfSource = 'native-pdf-source';
  await evaluate(
    readerSession,
    `(async()=>{const db=await import('./library/db.js');await db.putAsset('native-pdf',new Blob(['%PDF-1.4\\n%%EOF'],{type:'application/pdf'}));await db.saveSession({id:'${pdfSource}',identity:'source:native-pdf',platform:'local',courseId:'native-pdf',lessonId:'native-pdf',course:'PDF fixture',lesson:'PDF fixture source',order:1,url:location.origin+'/resource.html?id=${pdfSource}',sourceKind:'pdf',resourceKey:'native-pdf',cues:[],frames:[],events:[],personalNotes:'',result:null});})()`
  );
  for (const path of [
    'workbench.html',
    'guide.html',
    'guide.ar.html',
    'privacy.html',
    'sample.html',
    `resource.html?id=${pdfSource}`
  ]) {
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' }),
      { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    await call('Log.enable', {}, sessionId);
    await call('Page.navigate', { url: `chrome-extension://${extensionId}/${path}` }, sessionId);
    await until(() =>
      evaluate(
        sessionId,
        `location.protocol==='chrome-extension:'&&document.readyState==='complete'&&(!document.getElementById('pdfReader')||document.getElementById('pdfReader').src.startsWith('blob:'))`
      )
    );
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.deepEqual(refusedByCsp, [], `${path} loads nothing its own policy refuses`);
    // Chrome's own style for extension pages would shrink the body's text to 75%.
    const type = await evaluate(
      sessionId,
      `[document.documentElement,document.body].map(e=>{const s=getComputedStyle(e);return s.fontSize+' '+s.fontFamily;})`
    );
    assert.equal(type[1], type[0], `${path} keeps its own type size and family`);
    // An image from the web is refused, and the refusal is seen here: the check above can fail.
    await evaluate(sessionId, `void (new Image().src='https://lectrail.invalid/refused.png')`);
    await until(() => refusedByCsp.length);
    refusedByCsp.length = 0;
    await call('Target.closeTarget', { targetId });
  }
  await evaluate(
    readerSession,
    `(async()=>{const db=await import('./library/db.js');await db.patchSession('${pdfSource}',{deletedAt:new Date().toISOString()});})()`
  );
  assert.equal(
    await evaluate(
      workerSession,
      `(async()=>{const tab=(await chrome.tabs.query({})).find(t=>t.url?.startsWith('https://www.youtube.com/watch?'));return (await chrome.scripting.executeScript({target:{tabId:tab.id},func:async()=>{try{await chrome.storage.local.get(null);return 'open';}catch{return 'closed';}}}))[0].result;})()`
    ),
    'closed',
    'A content script cannot read the storage area that holds the API keys'
  );
  // Reads IndexedDB from an extension page, which never wakes the worker.
  const readDb = body =>
    evaluate(
      readerSession,
      `(async()=>{const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('course-notes-companion');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
      const read=(store,key)=>new Promise((resolve,reject)=>{const os=db.transaction(store).objectStore(store),r=key===undefined?os.getAll():os.get(key);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
      try{${body}}finally{db.close();}})()`
    );
  const resumedSummary = 'Notes resumed after the service worker stopped.';
  fixture.holdNote = true;
  fixture.summary = resumedSummary;
  await evaluate(
    workerSession,
    `chrome.runtime.sendMessage({target:'engine',type:'generate',sessionId:${JSON.stringify(mainSessionId)}})`
  );
  const leased = await until(async () =>
    fixture.heldNote
      ? readDb(
          `return (await read('jobs')).find(j=>j.kind==='generate'&&j.state==='running')||null;`
        )
      : null
  );
  assert.match(leased.lease.owner, /^sw:/, 'The service worker leases the running job');
  assert.equal(
    await evaluate(workerSession, `chrome.alarms.get('lectrail-ai-queue').then(a=>!!a)`),
    true,
    'The resume alarm is armed before the call starts'
  );
  await call('ServiceWorker.enable', {}, pageSession);
  const stoppedAt = Date.now();
  await call('ServiceWorker.stopAllWorkers', {}, pageSession);
  await call('Fetch.failRequest', { requestId: fixture.heldNote, errorReason: 'Aborted' }).catch(
    () => {}
  );
  let resumed = false;
  while (!resumed && Date.now() - stoppedAt < 90000) {
    await new Promise(r => setTimeout(r, 1000));
    await releaseWorkers();
    resumed = await readDb(
      `const s=await read('records','session:'+${JSON.stringify(mainSessionId)});return !(await read('jobs')).some(j=>j.kind==='generate')&&s.result?.summary===${JSON.stringify(resumedSummary)};`
    );
  }
  const resumeSeconds = Math.round((Date.now() - stoppedAt) / 1000);
  assert.ok(resumed, 'The queued job resumed and completed after the worker stopped');
  assert.ok(resumeSeconds <= 75, `Resumed within about a minute (${resumeSeconds} s)`);
  const draftRows = await readDb(
    `return (await read('ledger')).filter(r=>r.step==='draft'&&r.provider==='claude').length;`
  );
  assert.ok(draftRows >= 2, 'Every completed call has a ledger row');
  const unanswered = [...providerTraffic].filter(([id]) => !answered.has(id)).map(([, r]) => r);
  assert.deepEqual(unanswered, [], 'Every provider request was answered by a fixture');
  assert.ok(
    [...providerTraffic.values()].some(r =>
      r.startsWith('POST https://api.anthropic.com/v1/messages')
    ),
    'The guard saw the service worker’s note calls'
  );
  console.log(
    `Service worker stop passed: the leased job resumed and completed ${resumeSeconds} s after the worker stopped. ${providerTraffic.size} provider requests, all answered by fixtures.`
  );
  // Badge states AI paused and Needs attention. The runner flags a provider only when AI work is
  // queued for it, so queue one task for Claude and read the real badge after each change.
  const savedSettings = await evaluate(
    readerSession,
    `(async()=>{const db=await import('./library/db.js');return db.get('settings');})()`
  );
  const setClaudeCredit = credit =>
    evaluate(
      readerSession,
      `(async()=>{const db=await import('./library/db.js');const s=await db.get('settings');s.budgets.claude.credit=${credit};await db.put('settings',s);})()`
    );
  const kick = () =>
    evaluate(readerSession, `chrome.runtime.sendMessage({target:'background',type:'AI_KICK'})`);
  await evaluate(
    readerSession,
    `(async()=>{const db=await import('./library/db.js');await db.saveJob({id:'badge-probe',kind:'generate',sessionId:${JSON.stringify(mainSessionId)},payload:{},state:'queued',attempts:0,nextAt:0,created:Date.now()});})()`
  );
  try {
    // Needs attention: no budget entered. Graphite on the attention fill.
    await setClaudeCredit(0);
    await kick();
    const noBudget = await badgeWhen(readerSession, '!');
    assertBadge(noBudget, '! (no budget)', BADGE_ATTENTION, BADGE_ATTENTION_TEXT);
    assert.match(noBudget.title, /^Lectrail: needs attention, No budget is set for Claude/);
    // AI paused: the cap is reached. White on the paused fill, and capture continues.
    await setClaudeCredit(0.00001);
    await kick();
    const capped = await badgeWhen(readerSession, 'CAP');
    assertBadge(capped, 'CAP', BADGE_CAP, BADGE_TEXT);
    assert.equal(capped.title, 'Lectrail: AI notes paused, Claude cap reached. Capture continues.');
    // Needs attention: no key saved. It outranks the paused state.
    await evaluate(readerSession, `chrome.storage.local.remove('apiKey:claude')`);
    await kick();
    const noKey = await badgeWhen(readerSession, '!');
    assertBadge(noKey, '! (no key)', BADGE_ATTENTION, BADGE_ATTENTION_TEXT);
    assert.match(noKey.title, /^Lectrail: needs attention, /);
  } finally {
    // Put the key, budget and queue back; the badge clears when nothing needs attention.
    await evaluate(
      readerSession,
      `chrome.storage.local.set({'apiKey:claude':${JSON.stringify(nativeKeys.claude)}})`
    );
    await evaluate(
      readerSession,
      `(async()=>{const db=await import('./library/db.js');await db.put('settings',${JSON.stringify(savedSettings)});await db.deleteJob('badge-probe');})()`
    );
  }
  await kick();
  await badgeWhen(readerSession, '');
  console.log(
    'Badge states passed in the real extension: REC while recording, ! for a missing budget or key, and CAP at the cap, with the colors from brand.js.'
  );
  // Resume after a crash (resume.js). The engine's document closes in the middle
  // of a lecture. The service worker opens a new engine, which carries on with the same note:
  // the same lecture, its play clock going on from where it was, no caption or screenshot twice,
  // a status line that says so, and AI notes into that note. The tab keeps the toolbar click's
  // permission, so screenshots resume too. Then Chrome stops the service worker while the
  // engine records, and recording goes on.
  {
    const lecture = JSON.stringify(mainSessionId),
      lessonTab = Number(benchTab);
    const engineDocs = async () =>
      (await call('Target.getTargets')).targetInfos.filter(
        t => t.url === `chrome-extension://${extensionId}/offscreen.html`
      );
    // The lecture as stored: its clock, its screenshots and any caption held twice.
    const lectureNow = `const e=await read('records','engine-state'),r=await read('records','recording'),s=await read('records','session:'+${lecture});
      const twice=s.cues.filter((c,i)=>s.cues.some((d,j)=>j<i&&d.text===c.text&&Math.abs(d.start-c.start)<0.4)).length;
      const now={running:!!e?.running,sessionId:e?.sessionId,message:e?.message,needsCapture:!!e?.needsCapture,updated:e?.updated||0,record:r?.sessionId||null,tracker:!!r?.visuals?.retained?.length,playClock:s.playClock||0,frames:s.frames.length,cues:s.cues.length,twice,left:!!s.left,summary:s.result?.summary||''};`;
    const started = await evaluate(
      readerSession,
      `chrome.runtime.sendMessage({target:'background',type:'ENGINE',command:'start',tabId:${lessonTab},sessionId:${lecture}})`
    );
    assert.ok(!started?.error && !started?.value?.error, JSON.stringify(started));
    // Recording, the screen on show kept, and the tracker's state written for a resume.
    const kept = await until(() =>
      readDb(
        `${lectureNow}return now.running&&now.sessionId===${lecture}&&now.record===${lecture}&&now.tracker?now:null;`
      )
    );
    await new Promise(resolve => setTimeout(resolve, 2500));
    const before = await readDb(`${lectureNow}return now;`);
    assert.ok(before.running, 'Still recording before the engine closes');
    assert.equal(before.frames, kept.frames, 'The still screen is kept once');
    assert.ok(before.playClock > kept.playClock, 'The play clock runs');
    const [oldEngine] = await engineDocs();
    assert.ok(oldEngine, 'The engine document is open');
    const closedAt = Date.now();
    await call('Target.closeTarget', { targetId: oldEngine.targetId });
    let resumedLine = '';
    const resumed = await until(async () => {
      const docs = await engineDocs();
      if (!docs.some(t => t.targetId !== oldEngine.targetId)) return null;
      const now = await readDb(`${lectureNow}return now;`);
      if (/^Resumed “/.test(now.message || '')) resumedLine = now.message;
      return now.running && now.sessionId === mainSessionId && now.updated > closedAt ? now : null;
    });
    const resumeSeconds = Math.round((Date.now() - closedAt) / 1000);
    assert.ok(resumeSeconds <= 15, `Resumed within seconds (${resumeSeconds} s)`);
    assert.equal(resumed.needsCapture, false, 'The tab can still be captured: screenshots too');
    assert.equal(resumed.left, false, 'The resumed lecture is not left');
    await until(async () => {
      const now = await readDb(`${lectureNow}return now;`);
      if (/^Resumed “/.test(now.message || '')) resumedLine = now.message;
      return resumedLine;
    });
    assert.match(
      resumedLine,
      /^Resumed “.+” after an interruption\. Recording continues in the same note\.$/
    );
    // A few seconds on: the same note, the clock going on from where it was, nothing twice.
    const after = await until(() =>
      readDb(`${lectureNow}return now.running&&now.playClock>${before.playClock}+2500?now:null;`)
    );
    assert.equal(after.sessionId, mainSessionId, 'The same lecture records');
    assert.ok(
      after.playClock - before.playClock < Date.now() - kept.updated + 5000,
      'The clock goes on from where it was, not from 0 and not counting the gap twice'
    );
    assert.equal(after.frames, before.frames, 'The screen kept before is not kept again');
    assert.equal(after.twice, 0, 'No caption is held twice');
    assert.ok(after.cues >= before.cues, 'Captions are kept');
    assert.equal(after.record, mainSessionId, 'The resume record names the lecture');
    assert.equal((await badgeIn(readerSession)).text, 'REC');
    // AI notes go on into the same note.
    const resumedNotes = 'Notes after the engine was replaced.';
    fixture.summary = resumedNotes;
    await evaluate(
      readerSession,
      `chrome.runtime.sendMessage({target:'engine',type:'generate',sessionId:${lecture}})`
    );
    await until(() => readDb(`${lectureNow}return now.summary===${JSON.stringify(resumedNotes)};`));
    // Chrome stops the service worker while the engine records: a tick in flight loses its
    // answer, and recording goes on rather than pausing.
    const workerStopped = Date.now();
    for (let i = 0; i < 3; i++) {
      await call('ServiceWorker.stopAllWorkers', {}, pageSession);
      await new Promise(resolve => setTimeout(resolve, 700));
      await releaseWorkers();
    }
    const goingOn = await until(async () => {
      await releaseWorkers();
      return readDb(
        `${lectureNow}return now.updated>${workerStopped}+3000||!now.running?now:null;`
      );
    });
    assert.ok(goingOn.running, `Recording goes on when the worker stops: ${goingOn.message}`);
    assert.equal(goingOn.sessionId, mainSessionId);
    // Pause: the record goes, so nothing is resumed after it.
    await evaluate(
      readerSession,
      `chrome.runtime.sendMessage({target:'background',type:'ENGINE',command:'pause'})`
    );
    await until(() =>
      readDb(`${lectureNow}return !now.running&&now.record===null&&!now.left?now:null;`)
    );
    fixture.summary = resumedSummary;
    console.log(
      `Resume passed: the engine's document closed mid-lecture and a new one carried on with the same note ${resumeSeconds} s later (play clock ${Math.round(before.playClock / 1000)} s → ${Math.round(after.playClock / 1000)} s, ${after.cues} captions with none twice, ${after.frames} screenshots with the kept screen not taken again, screenshots resumed, AI notes into the same note), recording went on through service worker stops, and Pause removed the resume record.`
    );
  }
  // Preferences, vault and trash in the real extension. Two Lectrail windows are open at once,
  // the study window and the docked side panel, as they are for a learner.
  const openStudy = async suffix => {
    const targetId = (
      await call('Target.createTarget', {
        url: 'chrome-extension://' + extensionId + '/workbench.html' + suffix
      })
    ).targetId;
    const sid = (await call('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    await until(() => evaluate(sid, `!!document.getElementById('appVersion')?.textContent`));
    return { targetId, sid };
  };
  const studyA = await openStudy(''),
    studyB = await openStudy('?docked=1');
  const A = studyA.sid,
    B = studyB.sid;
  const field = (sid, selector, value) =>
    evaluate(
      sid,
      `(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));})()`
    );
  const stored = sid =>
    evaluate(
      sid,
      `(async()=>{const s=await (await import('./library/db.js')).get('settings');return {noteMode:s.noteMode,language:s.language,realtimeSeconds:s.realtimeSeconds,screenshotGap:s.screenshotGap,screenshotCap:s.screenshotCap,provider:s.provider,claudeCredit:s.budgets.claude.credit,openaiCredit:s.budgets.openai.credit};})()`
    );
  const text = (sid, id) =>
    evaluate(sid, `document.getElementById(${JSON.stringify(id)}).textContent`);
  const click = (sid, id) =>
    evaluate(sid, `document.getElementById(${JSON.stringify(id)}).click()`);

  // One Save for the whole dialog: Note mode and the AI settings go in together, and the label
  // under Study notes follows at once.
  assert.equal(
    await evaluate(
      A,
      `[...document.querySelectorAll('#preferencesDialog button')].filter(b=>b.form&&b.type==='submit').length`
    ),
    1,
    'Preferences has a single Save button'
  );
  await click(A, 'openSettings');
  await field(A, '[name=noteMode]', 'off');
  await field(A, '#claude-credit', '33');
  await field(A, '[name=screenshotGap]', '0');
  await field(A, '[name=screenshotCap]', '12');
  await click(A, 'aiProviderOpenai');
  await click(A, 'savePreferences');
  await until(async () => (await stored(A)).provider === 'openai');
  const savedTogether = await stored(A);
  assert.equal(savedTogether.noteMode, 'off', 'Note mode saved with the AI settings');
  assert.equal(savedTogether.claudeCredit, 33, 'The credit saved with Note mode');
  assert.equal(savedTogether.screenshotGap, 0, 'A screenshot gap of 0 is kept, not reset to 8');
  assert.equal(savedTogether.screenshotCap, 12, 'The screenshot cap is saved');
  await field(A, '[name=screenshotGap]', '8');
  await field(A, '[name=screenshotCap]', '6');
  await click(A, 'savePreferences');
  await until(async () => (await stored(A)).screenshotCap === 6);
  assert.equal(await evaluate(A, `document.querySelector('[name=screenshotGap]').value`), '8');
  assert.equal(await text(A, 'engineLabel'), 'Capture only · AI notes off');
  await field(A, '[name=noteMode]', 'realtime');
  await click(A, 'aiProviderClaude');
  await click(A, 'savePreferences');
  await until(async () => (await stored(A)).noteMode === 'realtime');
  assert.equal((await stored(A)).provider, 'claude');
  assert.equal(await text(A, 'engineLabel'), 'Real-time AI notes with Claude');
  assert.match(
    await text(A, 'status'),
    /^Preferences saved\. Real-time notes are on and use Claude\./
  );
  // Another window hears about it: the side panel's form and label follow.
  await until(async () => (await text(B, 'engineLabel')) === 'Real-time AI notes with Claude');
  // The label and the saved message name the mode in use, not always Real-time.
  await field(A, '[name=noteMode]', 'hybrid');
  await click(A, 'savePreferences');
  await until(async () => (await stored(A)).noteMode === 'hybrid');
  assert.equal(await text(A, 'engineLabel'), 'Hybrid AI notes with Claude');
  assert.match(await text(A, 'status'), /Hybrid notes are on and use Claude\./);
  await field(A, '[name=noteMode]', 'realtime');
  await click(A, 'savePreferences');
  await until(async () => (await stored(A)).noteMode === 'realtime');
  assert.equal(await text(A, 'engineLabel'), 'Real-time AI notes with Claude');
  await evaluate(A, `document.querySelector('[data-close=preferencesDialog]').click()`);

  // A save in one window does not undo a change saved in the other. The side panel holds an
  // edit it has not saved; the study window saves a different change; the panel then saves.
  await click(B, 'openSettings');
  await field(B, '[name=realtimeSeconds]', '90');
  await click(A, 'openSettings');
  await field(A, '[name=language]', 'Deutsch');
  await click(A, 'savePreferences');
  await until(async () => (await stored(A)).language === 'Deutsch');
  await until(async () =>
    (await text(B, 'preferencesStatus')).includes('Another Lectrail window changed preferences')
  );
  assert.equal(
    await evaluate(B, `document.querySelector('[name=realtimeSeconds]').value`),
    '90',
    'The panel keeps its unsaved edit'
  );
  assert.equal(
    await evaluate(B, `document.querySelector('[name=language]').value`),
    'Deutsch',
    'The fields the panel did not edit show the study window’s new value'
  );
  await click(B, 'savePreferences');
  await until(async () => (await stored(B)).realtimeSeconds === 90);
  assert.equal(
    (await stored(B)).language,
    'Deutsch',
    'The panel’s save kept the study window’s change'
  );
  await until(
    async () =>
      (await evaluate(A, `document.querySelector('[name=realtimeSeconds]').value`)) === '90'
  );
  assert.equal(await evaluate(B, `document.querySelector('[name=language]').value`), 'Deutsch');
  await evaluate(A, `document.querySelector('[data-close=preferencesDialog]').click()`);
  await evaluate(B, `document.querySelector('[data-close=preferencesDialog]').click()`);

  // Closing Preferences with unsaved changes warns first; a second press leaves without saving.
  await click(A, 'openSettings');
  await field(A, '[name=language]', 'Español');
  await evaluate(A, `document.querySelector('[data-close=preferencesDialog]').click()`);
  assert.equal(await evaluate(A, `document.getElementById('preferencesDialog').open`), true);
  assert.equal(await evaluate(A, `document.getElementById('unsavedWarning').hidden`), false);
  assert.match(await text(A, 'unsavedText'), /changes that are not saved yet/);
  await click(A, 'keepEditing');
  assert.equal(await evaluate(A, `document.getElementById('unsavedWarning').hidden`), true);
  await evaluate(A, `document.querySelector('[data-close=preferencesDialog]').click()`);
  assert.equal(await evaluate(A, `document.getElementById('unsavedWarning').hidden`), false);
  await evaluate(A, `document.querySelector('[data-close=preferencesDialog]').click()`);
  assert.equal(
    await evaluate(A, `document.getElementById('preferencesDialog').open`),
    false,
    'A second press of Close leaves without saving'
  );
  await until(
    async () => (await evaluate(A, `document.querySelector('[name=language]').value`)) === 'Deutsch'
  );
  assert.equal((await stored(A)).language, 'Deutsch');
  await click(A, 'openSettings');
  await field(A, '[name=language]', 'Español');
  await evaluate(A, `document.querySelector('[data-close=preferencesDialog]').click()`);
  await click(A, 'discardPreferences');
  assert.equal(await evaluate(A, `document.getElementById('preferencesDialog').open`), false);
  await until(
    async () => (await evaluate(A, `document.querySelector('[name=language]').value`)) === 'Deutsch'
  );
  // After a successful Save the unsaved-changes warning goes away.
  await click(A, 'openSettings');
  await field(A, '[name=language]', 'Español');
  await evaluate(A, `document.querySelector('[data-close=preferencesDialog]').click()`);
  assert.equal(await evaluate(A, `document.getElementById('unsavedWarning').hidden`), false);
  await click(A, 'savePreferences');
  await until(async () => (await stored(A)).language === 'Español');
  assert.equal(await evaluate(A, `document.getElementById('unsavedWarning').hidden`), true);
  await field(A, '[name=language]', 'Deutsch');
  await click(A, 'savePreferences');
  await until(async () => (await stored(A)).language === 'Deutsch');
  await evaluate(A, `document.querySelector('[data-close=preferencesDialog]').click()`);

  // Gemini Notebook: the identity permission and the notebook host are granted, the services that
  // accept calls from a browser are not asked for, and Preferences → Gemini Notebook shows the redirect URI, refuses a client id that
  // isn't Google's and saves one that is with the one Save. Nothing here calls Google: any
  // request to its sign-in or API hosts fails the test.
  const googleTraffic = [];
  const googleHost =
    /^https:\/\/(notebook\.googleapis\.com|oauth2\.googleapis\.com|accounts\.google\.com)\//;
  handlers.push(m => {
    if (m.method === 'Network.requestWillBeSent' && googleHost.test(m.params.request.url))
      googleTraffic.push(m.params.request.method + ' ' + m.params.request.url);
  });
  const redirect = `https://${extensionId}.chromiumapp.org/`;
  assert.deepEqual(
    await evaluate(
      A,
      `(async()=>({identity:typeof chrome.identity?.launchWebAuthFlow==='function',granted:await chrome.permissions.contains({permissions:['identity'],origins:['https://notebook.googleapis.com/*']}),unneeded:(await Promise.all(['https://api.anthropic.com/*','https://api.openai.com/*','https://oauth2.googleapis.com/*'].map(async o=>await chrome.permissions.contains({origins:[o]})&&o))).filter(Boolean),redirect:chrome.identity.getRedirectURL()}))()`
    ),
    { identity: true, granted: true, unneeded: [], redirect },
    'The identity permission and the notebook host are granted, and no other service'
  );
  const storedGoogle = sid =>
    evaluate(
      sid,
      `(async()=>{const s=await (await import('./library/db.js')).get('settings');return {notebookUpload:s.notebookUpload,googleClientId:s.googleClientId,uploadUpdates:s.uploadUpdates};})()`
    );
  const googleClient = '123456789012-nativefixture.apps.googleusercontent.com';
  await click(A, 'openSettings');
  assert.match(await text(A, 'notebookTitle'), /^Gemini Notebook/);
  assert.equal(await text(A, 'googleRedirect'), redirect, 'The redirect URI to register is shown');
  await until(async () => (await text(A, 'googleState')).startsWith('Not connected.'));
  assert.equal(await text(A, 'googleBadge'), 'Not connected');
  assert.deepEqual(
    await evaluate(
      A,
      `['googleConnect','googleDisconnect','googleTest'].map(id=>document.getElementById(id).disabled)`
    ),
    [true, true, true],
    'Without a saved client id nothing can be started'
  );
  assert.deepEqual(await storedGoogle(A), {
    notebookUpload: false,
    googleClientId: '',
    uploadUpdates: 'ask'
  });
  assert.deepEqual(
    await evaluate(
      A,
      `['notebookUpload','notebookPictures'].map(name=>document.querySelector('[name='+name+']').checked)`
    ),
    [false, true],
    'Upload starts off; once it is on, the screenshots go too'
  );
  await field(A, '[name=googleClientId]', 'not-a-client-id');
  await click(A, 'savePreferences');
  await until(async () =>
    /OAuth client id from Google Cloud/.test(await text(A, 'preferencesStatus'))
  );
  assert.equal((await storedGoogle(A)).googleClientId, '', 'A client id that is not Google’s');
  await field(A, '[name=googleClientId]', googleClient);
  assert.match(await text(A, 'googleState'), /Save preferences first/);
  await evaluate(
    A,
    `document.querySelector('[name=notebookUpload]').click();document.querySelector('[name=uploadUpdates][value=auto]').click()`
  );
  await click(A, 'savePreferences');
  await until(async () => (await storedGoogle(A)).googleClientId === googleClient);
  assert.deepEqual(await storedGoogle(A), {
    notebookUpload: true,
    googleClientId: googleClient,
    uploadUpdates: 'auto'
  });
  await until(() => evaluate(A, `!document.getElementById('googleConnect').disabled`));
  assert.match(await text(A, 'googleState'), /^Not connected\. Choose Connect Google account/);
  // The service worker answers for the connection: no token anywhere yet.
  const googleStatus = await evaluate(
    A,
    `chrome.runtime.sendMessage({target:'background',type:'GOOGLE_STATUS'})`
  );
  assert.deepEqual(googleStatus.value, {
    clientId: true,
    connected: false,
    expiresAt: null,
    renewable: false,
    ended: false,
    clientChanged: false,
    redirectUri: redirect
  });
  assert.deepEqual(
    await evaluate(A, `chrome.storage.session.get('googleToken')`),
    {},
    'No token without Connect'
  );
  // The other window shows the saved values.
  await until(
    async () =>
      (await evaluate(B, `document.querySelector('[name=googleClientId]').value`)) === googleClient
  );
  // Back to the defaults for the rest of the run.
  await evaluate(
    A,
    `document.querySelector('[name=notebookUpload]').click();document.querySelector('[name=uploadUpdates][value=ask]').click()`
  );
  await click(A, 'savePreferences');
  await until(async () => (await storedGoogle(A)).notebookUpload === false);
  assert.equal((await storedGoogle(A)).uploadUpdates, 'ask');
  await evaluate(A, `document.querySelector('[data-close=preferencesDialog]').click()`);
  assert.deepEqual(googleTraffic, [], 'No request went to Google');
  console.log(
    'Gemini Notebook preferences passed in the real extension: identity permission and Google hosts granted, the redirect URI shown, the client id refused when invalid and saved with one Save, and no request to Google.'
  );

  // Any other open Lectrail window would reconnect the stubbed folder below for us (a window
  // that sees access return queues the waiting saves again), so only this one stays open.
  for (const t of (await call('Target.getTargets')).targetInfos)
    if (t.url.includes('/workbench.html') && t.targetId !== studyA.targetId)
      await call('Target.closeTarget', { targetId: t.targetId });

  // So does a window whose lesson tab is gone, as after a restart, or shows a page Lectrail may not
  // read.
  for (const [closed, said] of [
    [true, /^The connected tab is closed\. Open its page again/],
    [false, /^Lectrail cannot read the page in that tab\./]
  ]) {
    const lessonTab = await evaluate(
      A,
      `(async()=>{const {id}=await chrome.tabs.create({url:'chrome://version',active:false});if(${closed})await chrome.tabs.remove(id);return id;})()`
    );
    const { targetId } = await call('Target.createTarget', {
      url: `chrome-extension://${extensionId}/workbench.html?tab=${lessonTab}`
    });
    const { sessionId: lost } = await call('Target.attachToTarget', { targetId, flatten: true });
    // The page may still be loading.
    await until(async () =>
      said.test(await evaluate(lost, `document.getElementById('status')?.textContent || ''`))
    );
    await call('Target.closeTarget', { targetId });
    if (!closed) await evaluate(A, `chrome.tabs.remove(${lessonTab})`);
  }

  // The folder picker explains itself in plain words, never in Chrome's own.
  const pick = async (thrown, wanted) => {
    await evaluate(
      A,
      `window.showDirectoryPicker=async()=>{throw ${thrown};};document.getElementById('chooseVault').click();`
    );
    await until(async () => wanted.test(await text(A, 'status')));
    const shown = await text(A, 'status');
    assert.equal(/Failed to execute|showDirectoryPicker/.test(shown), false, shown);
    return shown;
  };
  assert.equal(
    await pick(`new DOMException('The user aborted a request.','AbortError')`, /^No folder chosen/),
    PICKER_CANCELLED
  );
  assert.equal(
    await pick(`new DOMException('Access denied','SecurityError')`, /Documents or iCloud Drive/),
    PICKER_BLOCKED
  );
  await pick(`new Error('The disk is not ready')`, /The disk is not ready\. Your vault connection/);
  assert.equal(
    await text(A, 'vaultName'),
    'Lectrail-test-vault',
    'A failed pick leaves the vault connected'
  );

  // Lost folder permission: one persistent banner with a button. Chrome's own prompt can't be
  // driven here, so the folder's permission is stubbed in the page; everything else is real.
  const vaultName = 'Lectrail-test-vault';
  await evaluate(
    A,
    `(()=>{window.__perm='prompt';const p=FileSystemDirectoryHandle.prototype;window.__origQuery=p.queryPermission;p.queryPermission=async()=>window.__perm;p.requestPermission=async()=>{if(window.__throw)throw new DOMException('A requested file or directory could not be found at the time an operation was processed.','NotFoundError');window.__asked=(window.__asked||0)+1;window.__perm=window.__allow?'granted':'prompt';return window.__perm;};})()`
  );
  await evaluate(
    A,
    `(async()=>{await (await import('./library/db.js')).saveJob({id:'save:reconnect-probe',kind:'save',sessionId:${JSON.stringify(mainSessionId)},payload:{},state:'blocked',attempts:1,nextAt:0,created:Date.now(),error:${JSON.stringify(PERMISSION_LOST + ' Choose Reconnect vault in the Lectrail study window.')}});})()`
  );
  await until(() => evaluate(A, `!document.getElementById('vaultBanner').hidden`));
  const bannerText = reconnectBanner({ name: vaultName, state: 'prompt', waiting: 1 }).text;
  await until(async () => (await text(A, 'vaultBannerText')) === bannerText);
  assert.match(await text(A, 'vaultBannerText'), /Allow on every visit/);
  // A save blocked for some other reason is not a permission problem and is never requeued.
  await evaluate(
    A,
    `(async()=>{await (await import('./library/db.js')).saveJob({id:'save:other-probe',kind:'save',sessionId:${JSON.stringify(mainSessionId)},payload:{},state:'blocked',attempts:1,nextAt:0,created:Date.now(),error:'The disk is full.'});})()`
  );
  // A folder that was moved gives a plain sentence, not the browser's own error.
  await evaluate(A, `window.__throw=true`);
  await click(A, 'reconnectVault');
  await until(async () => (await text(A, 'status')).includes('could not find the vault folder'));
  assert.equal(/requested file or directory|NotFoundError/.test(await text(A, 'status')), false);
  await evaluate(A, `window.__throw=false`);
  await click(A, 'reconnectVault');
  await until(async () => (await text(A, 'status')).includes('did not allow Lectrail'));
  assert.equal(await evaluate(A, `document.getElementById('vaultBanner').hidden`), false);
  assert.equal(
    await evaluate(A, `window.__asked`),
    1,
    'The button asks the browser for permission'
  );
  // The waiting save starts at once, and "Notes saved…" takes this line's place when it is done:
  // sooner than a look every 100 ms can catch. So every line the status shows is kept, with its
  // time.
  await evaluate(
    A,
    `(()=>{window.__allow=true;window.__said=[];const line=document.getElementById('status');new MutationObserver(()=>window.__said.push([Math.round(performance.now()),line.textContent])).observe(line,{childList:true,characterData:true,subtree:true});})()`
  );
  await click(A, 'reconnectVault');
  const said = () => evaluate(A, `window.__said`);
  await until(async () =>
    (await said()).some(([, line]) => line.startsWith('Vault reconnected.'))
  ).catch(async error => {
    throw Error(`Vault reconnected was never said: ${JSON.stringify(await said())}`, {
      cause: error
    });
  });
  assert.match(
    (await said()).find(([, line]) => line.startsWith('Vault reconnected.'))[1],
    /^Vault reconnected\. 1 waiting note is being saved/
  );
  await until(() => evaluate(A, `document.getElementById('vaultBanner').hidden`));
  // The blocked save was queued again and the save lane wrote it.
  await until(() =>
    evaluate(
      A,
      `(async()=>!(await (await import('./library/db.js')).jobs()).some(j=>j.id==='save:reconnect-probe'))()`
    )
  );
  assert.equal(
    await evaluate(
      A,
      `(async()=>(await (await import('./library/db.js')).jobs()).find(j=>j.id==='save:other-probe')?.state)()`
    ),
    'blocked',
    'A save blocked for another reason stays blocked'
  );
  console.log(`Reconnect vault said: ${JSON.stringify(await said()).slice(0, 600)}`);
  await evaluate(
    A,
    `(async()=>{await (await import('./library/db.js')).deleteJob('save:other-probe');FileSystemDirectoryHandle.prototype.queryPermission=window.__origQuery;})()`
  );
  console.log(
    'Preferences smoke passed: one Save for Note mode and AI settings, a save in one window kept the other’s change, the unsaved-changes warning, plain folder-picker messages, and the Reconnect vault banner.'
  );

  // Trash works for one lesson after another, and permanent delete removes everything a lesson
  // owns except its usage history.
  const seedLesson = (id, title) =>
    evaluate(
      A,
      `(async()=>{const db=await import('./library/db.js'),ledger=await import('./ai/ledger.js');
      await db.saveSession({id:${JSON.stringify(id)},identity:'https://www.youtube.com/watch?v='+${JSON.stringify(id)},lessonId:${JSON.stringify(id)},courseId:'trash-course',course:'Trash course',lesson:${JSON.stringify(title)},module:'',order:1,platform:'youtube',url:'https://www.youtube.com/watch?v='+${JSON.stringify(id)},duration:60,cues:[{id:'c1',start:0,end:5,text:'Seeded evidence for '+${JSON.stringify(title)},source:'captions'}],frames:[{id:'f1',seconds:1,reason:'seed',blob:new Blob(['frame-'+${JSON.stringify(id)}],{type:'image/jpeg'})}],events:[],result:null,personalNotes:'My own note for '+${JSON.stringify(title)},created:new Date().toISOString()});
      await db.put('draft:'+${JSON.stringify(id)},{text:'draft',updated:new Date().toISOString()});
      await db.put('revision:'+${JSON.stringify(id)}+':0',{revision:0,personalNotes:'earlier'});
      await db.put('review:'+${JSON.stringify(id)}+':custom',[{id:'card'}]);
      await db.put('chat:'+${JSON.stringify(id)}+':lesson:x',[{role:'user',text:'hi'}]);
      await db.putAsset('audio-'+${JSON.stringify(id)},new Blob(['audio']));
      await db.saveJob({id:'job-'+${JSON.stringify(id)},kind:'transcribe',sessionId:${JSON.stringify(id)},payload:{assetKey:'audio-'+${JSON.stringify(id)}},state:'blocked',attempts:1,nextAt:0,created:Date.now()});
      const prices=(await db.get('settings')).prices;
      await db.appendLedger(ledger.ledgerRow({at:Date.now(),provider:'claude',model:'claude-sonnet-5-5',step:'cleanup',course:'Trash course',courseId:'trash-course',lecture:${JSON.stringify(title)},lectureId:${JSON.stringify(id)},usage:{input:1000,output:100,cacheRead:0,cacheWrite:0}},prices));})()`
    );
  await seedLesson('trash-one', 'Trash lesson one');
  await seedLesson('trash-two', 'Trash lesson two');
  const owned = id =>
    evaluate(
      A,
      `(async()=>{const db=await import('./library/db.js');const id=${JSON.stringify(id)};
      const records=(await db.allRecords('records')).map(([k])=>k).filter(k=>db.lessonOwnsKey(id,k));
      const assets=(await db.allRecords('assets')).map(([k])=>k).filter(k=>k.startsWith(id+':')||k==='audio-'+id);
      const jobs=(await db.jobs()).filter(j=>j.sessionId===id).length;
      const inIndex=((await db.get('session-index'))||[]).some(e=>e.id===id);
      const ledger=(await db.ledgerRows()).filter(r=>r.lectureId===id).length;
      return {records:records.length,assets:assets.length,jobs,inIndex,ledger};})()`
    );
  const before = await owned('trash-one');
  assert.ok(before.records >= 6 && before.assets === 2 && before.jobs === 1 && before.inIndex);
  assert.equal(before.ledger, 1);
  const trashOne = async title => {
    await evaluate(
      A,
      `[...document.querySelectorAll('#sessionList button')].find(b=>b.textContent.includes(${JSON.stringify(title)})).click()`
    );
    await until(async () => (await text(A, 'activeTitle')) === title);
    await click(A, 'trashLesson');
    await until(() =>
      evaluate(
        A,
        `(async()=>(await (await import('./library/db.js')).sessions(true)).some(s=>s.lesson===${JSON.stringify(title)}&&s.deletedAt))()`
      )
    );
  };
  await until(() =>
    evaluate(
      A,
      `[...document.querySelectorAll('#sessionList button')].some(b=>b.textContent.includes('Trash lesson two'))`
    )
  );
  await trashOne('Trash lesson one');
  assert.equal(
    await evaluate(A, `document.getElementById('trashLesson').disabled`),
    false,
    'The Trash button works again after a lesson was trashed'
  );
  await until(() =>
    evaluate(
      A,
      `[...document.querySelectorAll('#sessionList button')].some(b=>b.textContent.includes('Trash lesson two'))`
    )
  );
  await trashOne('Trash lesson two');
  const trashedBoth = await evaluate(
    A,
    `(async()=>(await (await import('./library/db.js')).sessions(true)).filter(s=>s.deletedAt&&s.id.startsWith('trash-')).map(s=>s.id).sort())()`
  );
  assert.deepEqual(trashedBoth, ['trash-one', 'trash-two'], 'Two lessons trashed in a row');

  // Permanent delete: it asks first, names what goes, and keeps the usage rows.
  await click(A, 'openJourney');
  await click(A, 'openRecovery');
  await until(() =>
    evaluate(A, `document.querySelectorAll('#trashList .journey-row').length >= 2`)
  );
  const rowButton = (sid, lesson, label) =>
    evaluate(
      sid,
      `[...document.querySelectorAll('#trashList .journey-row')].find(r=>r.textContent.includes(${JSON.stringify(lesson)})).querySelector('button:nth-of-type(${label})').click()`
    );
  const beforeConfirm = await owned('trash-one');
  await rowButton(A, 'Trash lesson one', 2);
  await until(() => evaluate(A, `!document.getElementById('trashConfirm').hidden`));
  const confirmText = await text(A, 'trashConfirmText');
  assert.match(confirmText, /Trash lesson one/);
  assert.match(confirmText, /cannot be undone/);
  assert.match(confirmText, /Obsidian are not touched/);
  await click(A, 'trashConfirmNo');
  const kept = await owned('trash-one');
  assert.deepEqual(
    [kept.records, kept.assets, kept.inIndex, kept.ledger],
    [beforeConfirm.records, beforeConfirm.assets, beforeConfirm.inIndex, beforeConfirm.ledger],
    'Keeping it deletes nothing'
  );
  await rowButton(A, 'Trash lesson one', 2);
  await click(A, 'trashConfirmYes');
  await until(async () => (await owned('trash-one')).records === 0);
  assert.deepEqual(
    await owned('trash-one'),
    { records: 0, assets: 0, jobs: 0, inIndex: false, ledger: 1 },
    'Only the usage ledger row remains'
  );
  assert.equal((await owned('trash-two')).inIndex, true, 'The other trashed lesson is untouched');
  await click(A, 'emptyTrash');
  await until(() => evaluate(A, `!document.getElementById('trashConfirm').hidden`));
  assert.match(await text(A, 'trashConfirmText'), /Trash lesson two/);
  await click(A, 'trashConfirmYes');
  await until(async () => (await owned('trash-two')).records === 0);
  assert.deepEqual(await owned('trash-two'), {
    records: 0,
    assets: 0,
    jobs: 0,
    inIndex: false,
    ledger: 1
  });
  await until(async () => (await text(A, 'trashList')).includes('Trash is empty.'));
  assert.equal(await evaluate(A, `document.getElementById('emptyTrash').hidden`), true);
  console.log(
    'Trash smoke passed: two lessons trashed in a row, then deleted permanently with their usage history kept.'
  );
  await call('Target.closeTarget', { targetId: studyA.targetId });

  // Gemini Notebook upload, end to end in the real extension against the
  // fixture Notebook API above: nothing reaches Google. A Google sign-in is stored the way
  // google-auth.js stores one, upload is turned on, a lecture of section 1 is recorded on a
  // Udemy-shaped page, and the course player moves on to a lecture of section 2. Section 1 is
  // finished once its notes are final: the engine queues it and the service worker uploads it.
  // The lecture is in Hybrid mode with a stretch committed
  // to a rewrite, and that rewrite fails after the lecture was left (the fixture refuses it with a
  // 400): its stretch closes, its notes become final, and the section still goes up by itself.
  // The worker is stopped after the source was made but before its answer arrived; the next
  // worker adopts that source instead of sending a second one. Then the ledger says Active, and so
  // do the Notes header, Course & export (at 360 px, light and dark) and _Course.md.
  const uploadCourse = 'https://www.udemy.com/course/upload-course/learn/lecture/';
  // Guard: every request to the Notebook API that any page or worker sends is one the fixture
  // answered.
  const notebookTraffic = new Map();
  handlers.push(m => {
    if (
      m.method === 'Network.requestWillBeSent' &&
      m.params.request.url.startsWith('https://notebook.googleapis.com/') &&
      m.params.request.method !== 'OPTIONS'
    )
      notebookTraffic.set(m.params.requestId, m.params.request.method + ' ' + m.params.request.url);
  });
  const udemyHtml = html
    .replace(
      '<title>Native capture fixture</title>',
      '<title>Upload fixture course | Udemy</title>'
    )
    .replace(
      '<h1 class="ytd-watch-metadata">Native fixture lesson</h1>',
      `<header><a href="/course/upload-course/"><h1 class="header--course-title--x1">Upload fixture course</h1></a></header>
      <div data-purpose="sidebar">
        <div data-purpose="section-panel-0"><div data-purpose="section-heading"><span class="section--section-title--x2">Section 1: Getting started</span><span>1 / 1 | 3min</span></div>
          <ul><li id="lecture-101" aria-current="false"><div data-purpose="curriculum-item-0-0"><span data-purpose="item-title">1. Welcome</span></div></li></ul></div>
        <div data-purpose="section-panel-1"><div data-purpose="section-heading"><span class="section--section-title--x2">Section 2: Going further</span><span>1 / 1 | 3min</span></div>
          <ul><li id="lecture-201" aria-current="false"><div data-purpose="curriculum-item-1-0"><span data-purpose="item-title">2. Next steps</span></div></li></ul></div>
      </div>`
    )
    .replace(
      '</script></html>',
      `const show=()=>{const id=location.pathname.split('/').pop();for(const li of document.querySelectorAll('li[id^=lecture-]'))li.setAttribute('aria-current',li.id==='lecture-'+id?'true':'false');};
      window.__go=id=>{history.pushState({},'','/course/upload-course/learn/lecture/'+id);show();};show();
      </script></html>`
    );
  const uploadTab = (await call('Target.createTarget', { url: 'about:blank' })).targetId,
    uploadPage = (await call('Target.attachToTarget', { targetId: uploadTab, flatten: true }))
      .sessionId;
  await call(
    'Fetch.enable',
    { patterns: [{ urlPattern: '*', requestStage: 'Request' }] },
    uploadPage
  );
  handlers.push(m => {
    if (m.sessionId !== uploadPage || m.method !== 'Fetch.requestPaused') return;
    void answerPage(
      'Fetch.fulfillRequest',
      {
        requestId: m.params.requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
        body: Buffer.from(udemyHtml).toString('base64')
      },
      uploadPage
    );
  });
  await call('Page.navigate', { url: uploadCourse + '101' }, uploadPage);
  await until(() => evaluate(uploadPage, `!!document.querySelector('video')?.videoWidth`));
  // Clicking Lectrail's toolbar icon on the tab lets it capture the tab.
  const uploadTarget = await until(async () =>
    (
      await call('Target.getTargets', { filter: [{ type: 'tab', exclude: false }] })
    ).targetInfos.find(t => t.url === uploadCourse + '101')
  );
  await call('Extensions.triggerAction', { id: extensionId, targetId: uploadTarget.targetId });
  const nativeToken = 'native-fixture-google-token-NOT-REAL';
  const uploadSetup = await evaluate(
    readerSession,
    `(async()=>{const db=await import('./library/db.js'),core=await import('./notes/core.js'),auth=await import('./notebook/google-auth.js');
    const s=core.settingsFrom(await db.get('settings'));
    await db.put('settings',core.settingsFrom({...s,language:'English',noteMode:'realtime',provider:'claude',cleanupPass:false,autoSave:true,autoAdvance:true,notebookUpload:true,googleClientId:${JSON.stringify(googleClient)},uploadUpdates:'ask',budgets:{...s.budgets,claude:{...s.budgets.claude,credit:20}}}));
    await chrome.storage.session.set({[auth.TOKEN_KEY]:{accessToken:${JSON.stringify(nativeToken)},expiresAt:Date.now()+3600000,scope:auth.NOTEBOOK_SCOPE,clientId:${JSON.stringify(googleClient)}}});
    await chrome.storage.local.set({[auth.CONNECTION_KEY]:{clientId:${JSON.stringify(googleClient)},connectedAt:Date.now()}});
    const tab=(await chrome.tabs.query({})).find(t=>t.url===${JSON.stringify(uploadCourse + '101')});
    const identity=core.lessonIdentity(tab.url);
    const lessonId=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(identity)))].map(b=>b.toString(16).padStart(2,'0')).join('').slice(0,12);
    const id=crypto.randomUUID();
    await db.saveSession({id,identity,lessonId,courseId:'upload-course',course:'Upload fixture course',lesson:'Welcome',module:'Getting started',sectionNumber:1,lectureInSection:1,lectureNumber:1,order:1,platform:'udemy',url:tab.url,duration:0,cues:[],frames:[],events:[],result:null,personalNotes:'',created:new Date().toISOString()});
    return {tabId:tab.id,sessionId:id,status:(await chrome.runtime.sendMessage({target:'background',type:'GOOGLE_STATUS'})).value};})()`
  );
  assert.equal(uploadSetup.status.connected, true, 'The stored sign-in counts as connected');
  const firstLecture = uploadSetup.sessionId;
  await evaluate(
    readerSession,
    `chrome.runtime.sendMessage({target:'background',type:'ENGINE',command:'pause'})`
  );
  const engineReply = await evaluate(
    readerSession,
    `chrome.runtime.sendMessage({target:'background',type:'ENGINE',command:'start',tabId:${uploadSetup.tabId},sessionId:${JSON.stringify(firstLecture)}})`
  );
  assert.ok(!engineReply?.error && !engineReply?.value?.error, JSON.stringify(engineReply));
  await until(() =>
    readDb(
      `return (await read('records','engine-state'))?.running&&(await read('records','engine-state')).sessionId===${JSON.stringify(firstLecture)};`
    )
  );
  // Notes for the first lecture now, rather than after 45 s of speech.
  await evaluate(
    readerSession,
    `chrome.runtime.sendMessage({target:'engine',type:'generate',sessionId:${JSON.stringify(firstLecture)}})`
  );
  await until(() =>
    readDb(
      `const s=await read('records','session:'+${JSON.stringify(firstLecture)});return !!s?.result&&!!s.savedPath;`
    )
  );
  assert.equal(
    notebookApi.requests.length,
    0,
    'Nothing is uploaded while the section is still being recorded'
  );
  // Hybrid, with the lecture's stretch committed to a rewrite (the record a stretch whose lean
  // drafts pay for their rewrite leaves): it is paused, given that stretch and resumed, so the
  // engine records with it. The fixture refuses the rewrite.
  await evaluate(
    readerSession,
    `chrome.runtime.sendMessage({target:'background',type:'ENGINE',command:'pause'})`
  );
  await until(() =>
    readDb(
      `return !(await read('records','engine-state'))?.running&&!(await read('jobs')).some(j=>j.sessionId===${JSON.stringify(firstLecture)}&&['generate','rewrite','save'].includes(j.kind));`
    )
  );
  await evaluate(
    readerSession,
    `(async()=>{const db=await import('./library/db.js'),core=await import('./notes/core.js');
    await db.put('settings',core.settingsFrom({...await db.get('settings'),noteMode:'hybrid'}));
    const s=await db.get('session:'+${JSON.stringify(firstLecture)},false);
    s.hybrid={from:0,committed:true,sectionIds:s.result.sections.map(x=>x.id),savedUsd:1,lean:1,catchUp:false,rewriting:null,drafts:1,firstAt:0};
    await db.saveSession(s);})()`
  );
  fixture.failRewrite = true;
  fixture.rewrites = 0;
  const resumedUpload = await evaluate(
    readerSession,
    `chrome.runtime.sendMessage({target:'background',type:'ENGINE',command:'start',tabId:${uploadSetup.tabId},sessionId:${JSON.stringify(firstLecture)}})`
  );
  assert.ok(!resumedUpload?.error && !resumedUpload?.value?.error, JSON.stringify(resumedUpload));
  await until(() =>
    readDb(
      `const e=await read('records','engine-state');return e?.running&&e.sessionId===${JSON.stringify(firstLecture)};`
    )
  );
  // The course player moves on to the next lecture, in section 2, without a page load. The
  // lecture's closing draft is lean, then its rewrite is asked for and refused.
  notebookApi.holdSource = true;
  await evaluate(uploadPage, `window.__go('201')`);
  // The section is finished once the first lecture's last draft is in: then it is queued and
  // the service worker starts uploading it.
  let heldUpload = null;
  for (const started = Date.now(); !heldUpload && Date.now() - started < 90000;) {
    await new Promise(r => setTimeout(r, 250));
    if (notebookApi.heldSource)
      heldUpload = await readDb(
        `return (await read('jobs')).find(j=>j.kind==='upload'&&j.state==='running')||null;`
      );
  }
  assert.ok(
    heldUpload,
    'The section was uploaded after the player moved on: ' +
      JSON.stringify({
        requests: notebookApi.requests.map(r => r.method + ' ' + r.path),
        jobs: await readDb(`return (await read('jobs')).map(j=>[j.id,j.kind,j.state,j.error]);`),
        ledger: await readDb(`return (await read('uploads','udemy:upload-course'))||null;`),
        lecture: await readDb(
          `const s=await read('records','session:'+${JSON.stringify(firstLecture)});return {left:s.left,hybrid:s.hybrid};`
        ),
        rewrites: fixture.rewrites
      })
  );
  // It went up although its rewrite failed: the rewrite waits in Activity for Retry, and the
  // lecture's stretch closed, so its notes are final.
  assert.ok(fixture.rewrites >= 1, 'The lecture’s rewrite was asked for');
  const failedRewrite = await readDb(
    `const s=await read('records','session:'+${JSON.stringify(firstLecture)});return {left:s.left,rewriting:s.hybrid?.rewriting??null,committed:!!s.hybrid?.committed,jobs:(await read('jobs')).filter(j=>j.sessionId===s.id&&['generate','rewrite','cleanup','transcribe'].includes(j.kind)).map(j=>[j.kind,j.state,!!j.chunkFailed])};`
  );
  assert.deepEqual(failedRewrite, {
    left: true,
    rewriting: null,
    committed: false,
    jobs: [['rewrite', 'blocked', false]]
  });
  assert.equal(heldUpload.id, 'upload:udemy:upload-course:01');
  assert.match(heldUpload.lease.owner, /^sw:/, 'The service worker runs the upload');
  assert.deepEqual(heldUpload.payload.section, {
    number: '01',
    name: 'Getting started',
    title: '01 Getting started'
  });
  assert.equal(
    await evaluate(readerSession, `chrome.alarms.get('lectrail-upload-queue').then(a=>!!a)`),
    true,
    'The upload alarm is armed before the calls'
  );
  const pendingPart = await readDb(
    `return (await read('uploads','udemy:upload-course')).sections['01'].sources[0];`
  );
  assert.equal(pendingPart.state, 'uploading');
  assert.equal(pendingPart.name, '', 'The source was asked for; its id is not known yet');
  const uploadStopped = Date.now();
  await call('ServiceWorker.stopAllWorkers', {}, pageSession);
  await call('Fetch.failRequest', {
    requestId: notebookApi.heldSource,
    errorReason: 'Aborted'
  }).catch(() => {});
  let uploaded = null;
  while (!uploaded && Date.now() - uploadStopped < 90000) {
    await new Promise(r => setTimeout(r, 1000));
    await releaseWorkers();
    uploaded = await readDb(
      `const r=await read('uploads','udemy:upload-course');return r?.sections?.['01']?.state==='active'&&!(await read('jobs')).some(j=>j.kind==='upload')?r:null;`
    );
  }
  const uploadResumed = Math.round((Date.now() - uploadStopped) / 1000);
  assert.ok(uploaded, 'The upload resumed after the worker stopped and the source became Active');
  const notebookPosts = notebookApi.requests.filter(r => r.method === 'POST');
  assert.deepEqual(
    notebookPosts.map(r => r.path),
    ['notebooks', 'notebooks/native1/sources'],
    'One notebook and one source: the resumed worker did not send the source again'
  );
  assert.equal(notebookApi.notebooks.length, 1);
  assert.equal(notebookApi.notebooks[0].displayName, 'Upload fixture course');
  assert.ok(notebookTraffic.size > 0, 'The guard saw the service worker’s Notebook API calls');
  assert.deepEqual(
    [...notebookTraffic].filter(([id]) => !answered.has(id)).map(([, r]) => r),
    [],
    'Every Notebook API request was answered by the fixture'
  );
  const [nativeUploaded] = notebookApi.sources.get('notebooks/native1');
  assert.equal(notebookApi.sources.get('notebooks/native1').length, 1);
  assert.equal(nativeUploaded.displayName, '01 Getting started · Upload fixture course');
  assert.equal(nativeUploaded.mimeType, 'text/markdown');
  assert.equal(nativeUploaded.state, 'ACTIVE');
  assert.ok(
    notebookApi.requests.every(r => r.auth === `Bearer ${nativeToken}`),
    'Every call carries the stored sign-in'
  );
  assert.deepEqual(
    uploaded.sections['01'].sources.map(x => [x.name, x.state, x.displayName]),
    [[nativeUploaded.name, 'active', nativeUploaded.displayName]]
  );
  assert.equal(uploaded.notebook.name, 'notebooks/native1');
  assert.ok(
    uploaded.log.some(x => x.action === 'adopted'),
    'The resumed job adopted the source'
  );
  // What went up is the section's _notebook file, with the lecture's final notes.
  const uploadVault = await until(() =>
    evaluate(
      readerSession,
      `(async()=>{const db=await import('./library/db.js');if((await db.jobs()).some(j=>j.kind==='save'))return null;
      const s=await db.get('session:'+${JSON.stringify(firstLecture)},false),vault=await db.get('vault');
      const folder=async path=>{let dir=vault;for(const part of path.split('/'))dir=await dir.getDirectoryHandle(part);return dir;};
      const course=await folder(s.savedRoot);
      const index=await(await(await course.getFileHandle('_Course.md')).getFile()).text();
      if(!index.includes('Gemini Notebook: active'))return null;
      const source=await(await(await (await course.getDirectoryHandle('_notebook')).getFileHandle('01 Getting started.md')).getFile()).text();
      return {index,source,status:s.savedMarkdown.match(/^status: "(\\w+)"$/m)?.[1]};})()`
    )
  );
  assert.equal(uploadVault.status, 'final');
  assert.equal(
    nativeUploaded.content,
    uploadVault.source,
    'The uploaded source is the _notebook file'
  );
  assert.doesNotMatch(nativeUploaded.content, /\(draft\)/);
  // _Course.md shows the section's Gemini Notebook state.
  assert.match(uploadVault.index, /^- \*\*Gemini Notebook:\*\* 1 section active$/m);
  assert.match(
    uploadVault.index,
    /\n## 01 Getting started\n\n1 of 1 lecture noted · Gemini Notebook: active\n/
  );
  // Recording stops, so the panel stays on the first lecture rather than following the one
  // recording.
  await evaluate(
    readerSession,
    `chrome.runtime.sendMessage({target:'background',type:'ENGINE',command:'pause'})`
  );
  await until(() => readDb(`return !(await read('records','engine-state'))?.running;`));
  // The Notes header in the docked side panel at 360 px names the lecture's section and says
  // Active, in light and dark, without scrolling sideways; it opens Course & export at the
  // section. Then Course & export: the section, its lecture, Active.
  const uploadPanel = (
      await call('Target.createTarget', {
        url: `chrome-extension://${extensionId}/workbench.html?docked=1&session=${encodeURIComponent(firstLecture)}`
      })
    ).targetId,
    uploadPanelSession = (
      await call('Target.attachToTarget', { targetId: uploadPanel, flatten: true })
    ).sessionId;
  await call(
    'Emulation.setDeviceMetricsOverride',
    { width: 360, height: 800, deviceScaleFactor: 1, mobile: false },
    uploadPanelSession
  );
  await until(() =>
    evaluate(
      uploadPanelSession,
      `!!document.getElementById('activeTitle')?.textContent.includes('Welcome')`
    )
  );
  const headerLine = scheme =>
    until(async () => {
      await call(
        'Emulation.setEmulatedMedia',
        { features: [{ name: 'prefers-color-scheme', value: scheme }] },
        uploadPanelSession
      );
      return evaluate(
        uploadPanelSession,
        `(()=>{const b=document.getElementById('notebookStatus');if(!b||b.hidden||!document.getElementById('activeTitle').textContent.includes('Welcome')||b.dataset.section!=='01')return null;const r=b.getBoundingClientRect(),c=getComputedStyle(b);
        return {text:b.textContent,help:b.title,state:b.dataset.state,right:r.right,height:r.height,color:c.color,background:c.backgroundColor,dark:matchMedia('(prefers-color-scheme: dark)').matches,width:innerWidth,scroll:document.documentElement.scrollWidth,body:document.body.scrollWidth};})()`
      );
    });
  const lightHeader = await headerLine('light'),
    darkHeader = await headerLine('dark');
  for (const [scheme, line] of [
    ['light', lightHeader],
    ['dark', darkHeader]
  ]) {
    assert.equal(line.text, 'Gemini Notebook: 01 Getting started · Active', scheme);
    assert.equal(line.state, 'active');
    assert.match(line.help, /^This section is in the course’s notebook.*Course & export/);
    assert.equal(line.dark, scheme === 'dark');
    assert.notEqual(line.color, line.background, `${scheme}: the line's text shows`);
    assert.ok(
      line.width === 360 && line.right <= 360 && line.scroll <= 360 && line.body <= 360,
      `${scheme}: the Notes header's line fits 360 px (${JSON.stringify(line)})`
    );
  }
  assert.notEqual(lightHeader.background, darkHeader.background, 'It follows the theme');
  // The lecture's failed rewrite is a banner on Notes with Retry, in light and
  // dark, within 360 px.
  for (const scheme of ['light', 'dark']) {
    await call(
      'Emulation.setEmulatedMedia',
      { features: [{ name: 'prefers-color-scheme', value: scheme }] },
      uploadPanelSession
    );
    const taskBanner = await until(() =>
      evaluate(
        uploadPanelSession,
        `(()=>{const b=document.getElementById('taskBanner');if(b.hidden)return null;const r=b.getBoundingClientRect(),c=getComputedStyle(b);return {title:document.getElementById('taskBannerTitle').textContent,text:document.getElementById('taskBannerText').textContent,retry:!document.getElementById('taskRetry').hidden&&document.getElementById('taskRetry').textContent,review:!document.getElementById('taskReview').hidden,color:c.color,background:c.backgroundColor,right:r.right,width:innerWidth,scroll:document.documentElement.scrollWidth};})()`
      )
    );
    assert.equal(taskBanner.title, 'Notes need attention.', scheme);
    assert.match(
      taskBanner.text,
      /^A rewrite of the notes failed: .*Choose Retry to run it again\.$/
    );
    assert.equal(taskBanner.retry, 'Retry');
    assert.equal(taskBanner.review, false);
    assert.notEqual(taskBanner.color, taskBanner.background, `${scheme}: the banner's text shows`);
    assert.ok(
      taskBanner.right <= 360 && taskBanner.scroll <= 360,
      `${scheme}: the banner fits 360 px (${JSON.stringify(taskBanner)})`
    );
  }
  await call(
    'Emulation.setEmulatedMedia',
    { features: [{ name: 'prefers-color-scheme', value: 'light' }] },
    uploadPanelSession
  );
  await evaluate(uploadPanelSession, `document.getElementById('notebookStatus').click()`);
  const opened = await until(() =>
    evaluate(
      uploadPanelSession,
      `(()=>{const li=document.querySelector('#uploadSections li[data-section="01"]');if(document.getElementById('panel-course').hidden||!li)return null;const r=li.getBoundingClientRect();return {top:r.top,bottom:r.bottom,focused:document.activeElement===li};})()`
    )
  );
  assert.ok(
    opened.top >= -1 && opened.top < 800,
    `The line opens Course & export at the section (${JSON.stringify(opened)})`
  );
  await evaluate(uploadPanelSession, `document.getElementById('tab-course').click()`);
  const shownUpload = await until(() =>
    evaluate(
      uploadPanelSession,
      `(()=>{const li=document.querySelector('#uploadSections li[data-section="01"]');if(!li||li.dataset.state!=='active')return null;
      return {title:li.querySelector('h3').textContent,label:li.querySelector('.upload-state').textContent,help:li.querySelector('.upload-state').title,lectures:[...li.querySelectorAll('.upload-lectures li')].map(x=>x.textContent),buttons:[...li.querySelectorAll('button')].map(b=>b.textContent),links:[...li.querySelectorAll('a')].map(a=>[a.textContent,a.href]),notice:document.getElementById('uploadNotice').hidden,summary:document.getElementById('uploadSummary').textContent,link:document.getElementById('openNotebook').href,width:innerWidth,scroll:document.documentElement.scrollWidth,body:document.body.scrollWidth};})()`
    )
  );
  assert.equal(shownUpload.title, '01 Getting started');
  assert.equal(shownUpload.label, 'Active');
  assert.match(shownUpload.help, /^This section is in the course’s notebook in Gemini Notebook/);
  assert.equal(shownUpload.lectures.length, 1);
  assert.match(shownUpload.lectures[0], /^01 .*Welcome · Final$/);
  assert.deepEqual(
    shownUpload.buttons,
    ['Copy section source', 'Show the _notebook file', 'Upload again'],
    'An active section offers what needs no upload, and to send it once more'
  );
  assert.deepEqual(shownUpload.links, [
    ['Open in Gemini Notebook', 'https://notebook.google.com/']
  ]);
  assert.equal(shownUpload.notice, true, 'No notice while upload is on and Google connected');
  assert.match(shownUpload.summary, /notebook “Upload fixture course”/);
  assert.equal(shownUpload.link, 'https://notebook.google.com/');
  assert.ok(
    shownUpload.width === 360 && shownUpload.scroll <= 360 && shownUpload.body <= 360,
    `No horizontal scroll at 360 px in Course & export (${JSON.stringify(shownUpload)})`
  );
  // What needs no Google setup: Show the _notebook file says where it is, or why
  // there is none, and the setup steps show which is missing. Within 360 px.
  await evaluate(
    uploadPanelSession,
    `[...document.querySelectorAll('#uploadSections li[data-section="01"] button')].find(b=>b.textContent==='Show the _notebook file').click()`
  );
  const shownFile = await until(() =>
    evaluate(
      uploadPanelSession,
      `(()=>{const f=document.getElementById('uploadFile-01');if(!f||f.hidden||!f.textContent)return null;const b=document.querySelector('[aria-controls="uploadFile-01"]');return {text:f.textContent,expanded:b.getAttribute('aria-expanded'),intro:!document.getElementById('uploadIntro').hidden,setup:document.getElementById('uploadSetup').hidden,steps:[...document.querySelectorAll('#uploadSteps .check-step')].map(x=>[x.dataset.step,x.dataset.done]),scroll:document.documentElement.scrollWidth};})()`
    )
  );
  assert.match(shownFile.text, /vault/i);
  assert.equal(shownFile.expanded, 'true');
  assert.equal(shownFile.intro, true, 'The part leads with what needs no setup');
  assert.deepEqual(
    shownFile.steps,
    ['client', 'signedIn', 'test', 'upload'].map(x => [x, 'true']),
    'Every setup step is done here'
  );
  assert.equal(shownFile.setup, true, 'Done, the steps are out of the way');
  assert.ok(shownFile.scroll <= 360, `The file fits 360 px (${JSON.stringify(shownFile)})`);
  await call('Target.closeTarget', { targetId: uploadPanel });
  // Done: close the course tab, cancel the failed rewrite, and put the note mode, upload and the
  // sign-in back.
  await call('Target.closeTarget', { targetId: uploadTab });
  fixture.failRewrite = false;
  const rewriteId = await readDb(
    `return (await read('jobs')).find(j=>j.kind==='rewrite'&&j.sessionId===${JSON.stringify(firstLecture)})?.id||'';`
  );
  await evaluate(
    readerSession,
    `chrome.runtime.sendMessage({target:'background',type:'ENGINE',command:'cancel',jobId:${JSON.stringify(rewriteId)}})`
  );
  await until(() => readDb(`return !(await read('jobs')).some(j=>j.kind==='rewrite');`));
  await evaluate(
    readerSession,
    `(async()=>{const db=await import('./library/db.js'),core=await import('./notes/core.js'),auth=await import('./notebook/google-auth.js');await db.put('settings',core.settingsFrom({...await db.get('settings'),noteMode:'realtime',notebookUpload:false}));await chrome.storage.session.remove(auth.TOKEN_KEY);await chrome.storage.local.remove(auth.CONNECTION_KEY);})()`
  );
  assert.equal(
    (
      await readDb(
        `return JSON.stringify([await read('uploads'),await read('jobs'),await read('records')]);`
      )
    ).includes(nativeToken),
    false,
    'The Google token is in no store'
  );
  console.log(
    `Gemini Notebook upload passed in the real extension: section 1 went up when the player moved on to section 2, as one notebook and one source, although its Hybrid lecture's rewrite failed after it was left (the stretch closed and the notes went up final); the worker stopped mid-upload and the next one adopted the source ${uploadResumed} s later instead of sending it twice; the ledger, the Notes header (light and dark), Course & export at 360 px and _Course.md say Active; ${notebookApi.requests.length} Notebook API requests, all to the fixture.`
  );
  // A Hybrid section its rewrite hasn't covered shows "Draft"; at 360 px, with the editor open,
  // nothing scrolls sideways. The lesson is paused by now, so its stored
  // record can carry the Hybrid state a committed stretch would.
  const stateWriter = await openStudy('?docked=1');
  await evaluate(
    stateWriter.sid,
    `(async()=>{const db=await import('./library/db.js'),s=await db.get('session:'+${JSON.stringify(mainSessionId)},false);await db.put('session:'+${JSON.stringify(mainSessionId)},{...s,userEditedSectionIds:[],hybrid:{from:0,committed:true,sectionIds:s.result.sections.map(x=>x.id),savedUsd:0,lean:1,catchUp:false,rewriting:null,drafts:1,firstAt:0}});})()`
  );
  await call('Target.closeTarget', { targetId: stateWriter.targetId });
  const draftPanel = (
      await call('Target.createTarget', {
        url: `chrome-extension://${extensionId}/workbench.html?docked=1&session=${encodeURIComponent(mainSessionId)}`
      })
    ).targetId,
    draftSession = (await call('Target.attachToTarget', { targetId: draftPanel, flatten: true }))
      .sessionId;
  await call(
    'Emulation.setDeviceMetricsOverride',
    { width: 360, height: 800, deviceScaleFactor: 1, mobile: false },
    draftSession
  );
  await until(() => evaluate(draftSession, `!!document.querySelector('#preview .draft-label')`));
  await evaluate(draftSession, `document.getElementById('editNotes').click()`);
  await until(() =>
    evaluate(draftSession, `!!document.querySelector('.note-section .section-edit')`)
  );
  await evaluate(draftSession, `document.querySelector('.note-section .section-edit').click()`);
  await until(() => evaluate(draftSession, `!!document.querySelector('form.section-editor')`));
  const drafted = await evaluate(
    draftSession,
    `({label:document.querySelector('.draft-label').textContent,width:innerWidth,scroll:document.documentElement.scrollWidth,body:document.body.scrollWidth})`
  );
  assert.equal(drafted.label, 'Draft');
  assert.ok(
    drafted.width === 360 && drafted.scroll <= 360 && drafted.body <= 360,
    `No horizontal scroll at 360 px with the editor open and a Draft label (${JSON.stringify(drafted)})`
  );
  await call('Target.closeTarget', { targetId: draftPanel });
  console.log('Draft label passed at 360 px with the editor open: no horizontal scroll.');
  // The docked side panel at its design width: a compact header and no horizontal scroll.
  const docked = (
      await call('Target.createTarget', {
        url: 'chrome-extension://' + extensionId + '/workbench.html?docked=1'
      })
    ).targetId,
    dockedSession = (await call('Target.attachToTarget', { targetId: docked, flatten: true }))
      .sessionId;
  await call(
    'Emulation.setDeviceMetricsOverride',
    { width: 360, height: 800, deviceScaleFactor: 1, mobile: false },
    dockedSession
  );
  await until(() =>
    evaluate(
      dockedSession,
      `!!document.body?.classList.contains('docked')&&!!document.getElementById('appVersion')?.textContent`
    )
  );
  const layout = await evaluate(
    dockedSession,
    `(()=>{const h=document.querySelector('.app-header').getBoundingClientRect();return {width:innerWidth,scroll:document.documentElement.scrollWidth,body:document.body.scrollWidth,header:h.height,headerRight:h.right,version:document.getElementById('appVersion').textContent};})()`
  );
  assert.equal(layout.width, 360, 'The side panel is checked at 360 px');
  assert.ok(
    layout.scroll <= 360 && layout.body <= 360,
    `No horizontal scroll at 360 px (${JSON.stringify(layout)})`
  );
  assert.ok(layout.headerRight <= 360, 'The header fits the panel width');
  assert.ok(layout.header <= 100, `The docked header is compact (${layout.header} px)`);
  // One row of lesson controls: start (or pause, while a
  // lesson records), screenshot, snip, the time and More, on
  // one line inside the panel, with the other controls in More.
  const controls = await evaluate(
    dockedSession,
    `(()=>{const main=document.getElementById('start').hidden?'pause':'start',ids=[main,'manual','snip','time','moreControls'],rects=ids.map(id=>document.getElementById(id).getBoundingClientRect());return {shown:ids.map(id=>document.getElementById(id).getClientRects().length>0),centers:rects.map(r=>Math.round(r.top+r.height/2)),right:Math.max(...rects.map(r=>r.right)),main:[document.getElementById('start').hidden!==document.getElementById('pause').hidden,document.getElementById(main).textContent,document.getElementById(main).getAttribute('aria-label')],more:['generate','editNotes','redraftNotes','lessonDetails'].every(id=>document.getElementById('moreMenu').contains(document.getElementById(id))),sticky:getComputedStyle(document.querySelector('.lesson-control')).position};})()`
  );
  assert.deepEqual(controls.shown, [true, true, true, true, true]);
  assert.ok(
    Math.max(...controls.centers) - Math.min(...controls.centers) <= 4 && controls.right <= 360,
    `The lesson controls are one row inside 360 px (${JSON.stringify(controls)})`
  );
  assert.ok(
    [
      [true, 'Start', 'Start learning'],
      [true, 'Pause', 'Pause recording'],
      [true, 'Resume', 'Resume recording']
    ].some(x => JSON.stringify(x) === JSON.stringify(controls.main)),
    `One of Start, Pause and Resume, named in full (${JSON.stringify(controls.main)})`
  );
  assert.equal(controls.more, true, 'More holds the other lesson controls');
  assert.equal(controls.sticky, 'sticky');
  assert.equal(layout.version, 'v' + manifest.version, 'The panel shows the manifest version');
  await call('Target.closeTarget', { targetId: docked });
  console.log(
    `Docked side panel passed at 360 px: no horizontal scroll, header ${Math.round(layout.header)} px tall, ${layout.version} from the manifest.`
  );
  // A site of its own, whose lessons are separate pages: every page load drops Lectrail's page
  // scripts, and a page without a video stands between two lessons. Recording waits there, saying
  // so, gets its scripts into the new page and goes on in the next lesson.
  {
    const site = 'https://learning.example.org/',
      target = (await call('Target.createTarget', { url: 'about:blank' })).targetId,
      sid = (await call('Target.attachToTarget', { targetId: target, flatten: true })).sessionId;
    await call('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sid);
    handlers.push(m => {
      if (m.sessionId !== sid || m.method !== 'Fetch.requestPaused') return;
      const { pathname } = new URL(m.params.request.url),
        body =
          pathname === '/reading'
            ? '<!doctype html><title>A reading</title><h1>A reading</h1><p>No video here.</p>'
            : html.replace(
                '<h1 class="ytd-watch-metadata">Native fixture lesson</h1>',
                `<h1>Separate page ${pathname.slice(1)}</h1>`
              );
      void answerPage(
        'Fetch.fulfillRequest',
        {
          requestId: m.params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
          body: Buffer.from(body).toString('base64')
        },
        sid
      );
    });
    await call('Page.navigate', { url: site + 'one' }, sid);
    await until(() => evaluate(sid, `!!document.querySelector('video')?.videoWidth`));
    const shown = await until(async () =>
      (
        await call('Target.getTargets', { filter: [{ type: 'tab', exclude: false }] })
      ).targetInfos.find(t => t.url === site + 'one')
    );
    await call('Extensions.triggerAction', { id: extensionId, targetId: shown.targetId });
    const first = await evaluate(
      readerSession,
      `(async()=>{const db=await import('./library/db.js'),core=await import('./notes/core.js');await chrome.runtime.sendMessage({target:'background',type:'ENGINE',command:'pause'});
      await db.put('settings',core.settingsFrom({...await db.get('settings'),noteMode:'off',autoSave:false,autoAdvance:true}));for(const j of await db.jobs())await db.deleteJob(j.id);
      const url=${JSON.stringify(site + 'one')},tab=(await chrome.tabs.query({})).find(t=>t.url===url),id=crypto.randomUUID();
      await db.saveSession({id,identity:core.lessonIdentity(url),lessonId:'separate-one',courseId:'learning.example.org',course:'Separate pages',lesson:'Separate page one',module:'',order:1,platform:'web',url,duration:0,cues:[],frames:[],events:[],result:null,personalNotes:'',created:new Date().toISOString()});
      const reply=await chrome.runtime.sendMessage({target:'background',type:'ENGINE',command:'start',tabId:tab.id,sessionId:id});return {id,error:reply?.error||reply?.value?.error||''};})()`
    );
    assert.equal(first.error, '');
    const now = `const e=await read('records','engine-state'),s=e?.sessionId?await read('records','session:'+e.sessionId):null;return {running:!!e?.running,message:e?.message||'',id:s?.id,url:s?.url,cues:s?.cues?.length||0,frames:s?.frames?.length||0};`;
    await until(async () => {
      const state = await readDb(now);
      return state.running && state.id === first.id && state.cues > 0;
    });
    await call('Page.navigate', { url: site + 'reading' }, sid);
    const waiting = await until(async () => {
      const state = await readDb(now);
      return state.message.startsWith('This page has no video right now.') ? state : null;
    });
    assert.deepEqual([waiting.running, waiting.id], [true, first.id], 'It waits, still recording');
    await call('Page.navigate', { url: site + 'two?utm_source=mail' }, sid);
    const second = await until(async () => {
      const state = await readDb(now);
      return state.running && state.id !== first.id && state.cues > 0 && state.frames > 0
        ? state
        : null;
    });
    assert.equal(second.url, site + 'two?utm_source=mail');
    // The same page without the tag in its address, loaded again: still the same lesson.
    await call('Page.navigate', { url: site + 'two' }, sid);
    await new Promise(resolve => setTimeout(resolve, 5000));
    const same = await readDb(now);
    assert.deepEqual([same.running, same.id], [true, second.id], JSON.stringify(same));
    await evaluate(
      readerSession,
      `chrome.runtime.sendMessage({target:'background',type:'ENGINE',command:'pause'})`
    );
    await until(async () => !(await readDb(now)).running);
    await call('Target.closeTarget', { targetId: target });
    console.log(
      'Separate pages passed: recording waited on a page without a video, went on in the next lesson after a full page load, and kept one lesson for one page with and without a campaign tag.'
    );
  }
  // Chrome quits in the middle of a lecture and starts again on the same profile. With the lesson
  // open again, the lecture carries on by itself in the same note from captions, says so and shows
  // it on the icon; a click on the icon brings screenshots back. AI notes are off for this, and the
  // second browser can't reach any server.
  {
    const lecture = JSON.stringify(mainSessionId),
      lessonUrl = 'https://www.youtube.com/watch?v=native-fixture&list=native-course';
    await evaluate(
      readerSession,
      `(async()=>{const db=await import('./library/db.js'),core=await import('./notes/core.js');await db.put('settings',core.settingsFrom({...await db.get('settings'),noteMode:'off',autoSave:false,screenshots:'changes'}));for(const j of await db.jobs())await db.deleteJob(j.id);})()`
    );
    const started = await evaluate(
      readerSession,
      `chrome.runtime.sendMessage({target:'background',type:'ENGINE',command:'start',tabId:${Number(benchTab)},sessionId:${lecture}})`
    );
    assert.ok(!started?.error && !started?.value?.error, JSON.stringify(started));
    const lectureState = `const e=await read('records','engine-state'),r=await read('records','recording'),s=await read('records','session:'+${lecture});return {running:!!e?.running,sessionId:e?.sessionId,message:e?.message,needsCapture:!!e?.needsCapture,record:r?.sessionId||null,playClock:s.playClock||0,frames:s.frames.length,left:!!s.left};`;
    const atStart = await until(async () => {
      const now = await readDb(lectureState);
      return now.running && now.sessionId === mainSessionId && now.record === mainSessionId
        ? now
        : null;
    });
    const beforeQuit = await until(async () => {
      const now = await readDb(lectureState);
      return now.playClock > atStart.playClock + 3000 ? now : null;
    });
    const quit = new Promise(resolve => chrome.once('exit', resolve));
    void call('Browser.close').catch(() => {});
    await quit;
    handlers.length = 0;
    await launch('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1');
    const again = await call('Extensions.loadUnpacked', {
      path: new URL('../../extension/', import.meta.url).pathname
    });
    assert.equal(again.id, extensionId);
    const openPage = async url => {
      const targetId = (await call('Target.createTarget', { url: 'about:blank' })).targetId,
        { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
      if (url === lessonUrl) {
        await call(
          'Fetch.enable',
          { patterns: [{ urlPattern: '*', requestStage: 'Request' }] },
          sessionId
        );
        handlers.push(m => {
          if (m.sessionId !== sessionId || m.method !== 'Fetch.requestPaused') return;
          void answerPage(
            'Fetch.fulfillRequest',
            {
              requestId: m.params.requestId,
              responseCode: 200,
              responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
              body: Buffer.from(html).toString('base64')
            },
            sessionId
          );
        });
      }
      await call('Page.navigate', { url }, sessionId);
      return sessionId;
    };
    const guide = await openPage(`chrome-extension://${extensionId}/guide.html`);
    await until(() =>
      evaluate(
        guide,
        `location.protocol==='chrome-extension:'&&document.readyState==='complete'`
      ).catch(() => false)
    );
    const lectureNow = () =>
      evaluate(
        guide,
        `(async()=>{const db=await import('./library/db.js');const read=(store,key)=>db.get(key,false);${lectureState}})()`
      );
    // Before the lesson is open again, the engine waits for it and says so.
    const waited = await until(async () => {
      const now = await lectureNow();
      return !now.running && /^Lectrail stopped while recording “/.test(now.message || '')
        ? now
        : null;
    });
    assert.deepEqual([waited.record, waited.left], [mainSessionId, false], 'It may still resume');
    await openPage(lessonUrl);
    const captionsOnly = await until(async () => {
      const now = await lectureNow();
      return now.running ? now : null;
    });
    assert.deepEqual(
      [captionsOnly.sessionId, captionsOnly.needsCapture],
      [mainSessionId, true],
      'The same lecture, from captions until a click'
    );
    assert.match(captionsOnly.message, /^Resumed “.+” after a restart, in the same note\./);
    assert.match(
      (await badgeWhen(guide, 'REC')).title,
      /from captions\. Click to resume screenshots/
    );
    const clockOn = await until(async () => {
      const now = await lectureNow();
      return now.playClock > beforeQuit.playClock + 2000 ? now : null;
    });
    assert.equal(clockOn.frames, beforeQuit.frames, 'No screenshot before the click');
    const lessonTab = await until(async () =>
      (
        await call('Target.getTargets', { filter: [{ type: 'tab', exclude: false }] })
      ).targetInfos.find(t => t.url === lessonUrl)
    );
    await call('Extensions.triggerAction', { id: extensionId, targetId: lessonTab.targetId });
    await until(async () => {
      const now = await lectureNow();
      return now.running && !now.needsCapture && now.sessionId === mainSessionId;
    });
    assert.doesNotMatch((await badgeWhen(guide, 'REC')).title, /from captions/);
    await evaluate(
      guide,
      `chrome.runtime.sendMessage({target:'background',type:'ENGINE',command:'pause'})`
    );
    await until(async () => !(await lectureNow()).running);
    console.log(
      `Browser restart passed: Chrome quit mid-lecture and, started again with the lesson open, went on with the same note from captions (play clock ${Math.round(beforeQuit.playClock / 1000)} s → ${Math.round(clockOn.playClock / 1000)} s); a click on the icon brought screenshots back.`
    );
  }
  console.log(
    'Native extension passed: provider module and vendored Anthropic SDK in a module service worker, real action, content script, tabCapture/offscreen recording, screenshot asset, AI runner in the service worker with fixture Claude answers through the provider host, a worker stopped mid-call and its job resumed by the alarm, automatic grounded notes without clicking Generate, native filesystem writes to an OPFS test vault, recording after study-window close, live personal-note saving, docked side panel, imported WebM playback with visual-only notes, three platform adapters plus generic HTML5 fixtures, and pause. ' +
      JSON.stringify(record)
  );
} finally {
  socket?.close();
  chrome?.kill();
  await new Promise(resolve =>
    !chrome || chrome.exitCode !== null || chrome.signalCode !== null
      ? resolve()
      : chrome.once('exit', resolve)
  );
  await rm(profile, { recursive: true, force: true });
  if (probeDir) await rm(probeDir, { recursive: true, force: true });
}

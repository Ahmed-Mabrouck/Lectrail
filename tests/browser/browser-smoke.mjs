/**
 * @file The browser smoke test, `npm run test:browser`. It serves extension/ from a local server,
 * opens the study window and the offscreen page in headless Chrome with a throwaway profile, and
 * stands in for `chrome.*` with a stub, so the real modules run: capture, the AI runner, the vault
 * writer (in the page's own storage), course discovery on fixture pages, and the dialogs. It then
 * runs the cost, release and Arabic sections (cost-smoke.mjs, release-smoke.mjs, arabic-smoke.mjs).
 * It never connects to the user's Chrome profile or courses. Provider requests go to this server
 * and requests to the course sites are answered by the script, so nothing leaves the machine.
 * Pictures go to artifacts/.
 *
 * Environment variables:
 * - `LECTRAIL_BROWSER`: the browser to run instead of Chrome (browser-path.mjs);
 * - `LECTRAIL_LONG`: minutes of the first lecture; runs only the long session (`npm run
 *   test:long`);
 * - `LECTRAIL_PICTURES`: takes only the store and README pictures (`npm run pictures`);
 * - `LECTRAIL_RECORD_SAMPLES=1`: records the fixture page samples again.
 */
import { createServer } from 'node:http';
import { readFile, readdir, writeFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import assert from 'node:assert/strict';
import { arabicSmoke } from './arabic-smoke.mjs';
import { costSmoke } from './cost-smoke.mjs';
import { releaseSmoke } from './release-smoke.mjs';
import { longNote, longSession } from './long-session.mjs';
import { storePictures } from '../../scripts/store-pictures.mjs';
import { browserPath } from './browser-path.mjs';
import { RESUME_RULES, RESUME_TEXT } from '../../extension/capture/resume.js';
import {
  claudeStream,
  noteResult,
  openaiStream,
  requestEvidence,
  rewriteResult,
  cleanupResult
} from './provider-fixtures.mjs';

const root = new URL('../../extension/', import.meta.url);

// Fixture AI. The page's runner sends requests meant for api.anthropic.com and api.openai.com
// to /fixture-provider/<host>/… on this server (same origin, so nothing leaves the machine), and
// these handlers answer them like the providers do: streamed Messages and Responses events.
const providerRequests = [];
let holdNextResponse = false,
  releaseHeldResponse,
  malformNextNotes = 0;
const noteBodies = [],
  longRequests = [];
let intervalSmokeDone, cleanupSmokeDone, redraftUiDone, redraftSmokeDone;
/**
 * Answers a request to a stand-in provider the way the service would, choosing the answer by the
 * evidence sent. `holdNextResponse` and `malformNextNotes` let a scenario delay or spoil a note.
 *
 * @param {import('node:http').IncomingMessage} req The request.
 * @param {import('node:http').ServerResponse} res The response.
 * @param {string} path The URL path, under /fixture-provider/.
 * @returns {Promise<void>} Resolves once the answer is sent.
 */
async function providerFixture(req, res, path) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const send = (status, type, body) => {
    try {
      res.writeHead(status, { 'Content-Type': type });
      res.end(body);
    } catch {
      // The runner canceled this request; nothing is listening.
    }
  };
  if (path.endsWith('/audio/transcriptions')) {
    providerRequests.push('transcribe');
    return send(
      200,
      'application/json',
      JSON.stringify({ text: 'The audio segment explains the gradient update.' })
    );
  }
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (path.endsWith('/embeddings')) {
    providerRequests.push('embed');
    return send(
      200,
      'application/json',
      JSON.stringify({
        data: body.input.map((_, index) => ({ index, embedding: [1, 0, 0.2] })),
        model: body.model,
        usage: { prompt_tokens: 8 }
      })
    );
  }
  const claude = path.startsWith('/fixture-provider/anthropic/');
  const answer = (result, sent) => {
    const text = JSON.stringify(result);
    if (sent) longRequests.push(sent);
    send(
      200,
      'text/event-stream',
      claude ? claudeStream(text, body.model) : openaiStream(text, body.model)
    );
  };
  const evidence = requestEvidence(claude, body);
  let result;
  if ('existingSubjects' in evidence) {
    // A course's subject and path (organize.js), asked once per course.
    providerRequests.push('organize');
    result = { subject: 'Fixture subject', learningPath: 'Fixture path' };
  } else if (evidence.question) {
    providerRequests.push('tutor');
    result = {
      answer: 'The gradient determines the update direction [S1].',
      citationIds: ['S1'],
      insufficient: false,
      practice: 'Explain why the sign matters.',
      practiceAnswer: 'Subtract the gradient to descend.'
    };
  } else if (evidence.excerpts) {
    providerRequests.push('rerank');
    result = { ids: evidence.excerpts.map(e => e.id).reverse() };
  } else if ('questionsWanted' in evidence && !('summary' in evidence)) {
    // The lecture cleanup (cleanup.js) sends no summary; a Hybrid rewrite does.
    providerRequests.push('cleanup');
    result = cleanupResult(evidence);
  } else if ('questionsWanted' in evidence) {
    providerRequests.push('rewrite');
    result = rewriteResult(evidence);
  } else {
    providerRequests.push('note');
    noteBodies.push(JSON.stringify(body));
    if (process.env.LECTRAIL_LONG)
      return answer(longNote(evidence), {
        kind: 'note',
        bytes: JSON.stringify(evidence).length
      });
    if (holdNextResponse) {
      holdNextResponse = false;
      await new Promise(resolve => {
        releaseHeldResponse = resolve;
      });
    }
    result = {
      ...noteResult(evidence, {
        summary: 'Fixture-generated lesson notes.',
        heading: 'Gradient update',
        body: 'A grounded fixture explanation.',
        caption: 'An inspected fixture diagram',
        uncertainty: 'Fixture provider: factual quality is not evaluated.'
      }),
      questions: ['What does the gradient indicate?']
    };
    if (malformNextNotes > 0) {
      // A malformed answer: the sections cite evidence that was never supplied.
      malformNextNotes--;
      result.sections = result.sections.map(s => ({ ...s, evidenceIds: ['no-such-evidence'] }));
    }
  }
  answer(result);
}

// Paths answered with a text made here instead of the extension's file (the Arabic section).
const servedTexts = new Map();
const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'POST' && path.startsWith('/fixture-provider/')) {
      await providerFixture(req, res, path);
      return;
    }
    if (path === '/seed.html') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><title>Legacy data fixture</title>');
      return;
    }
    if (!/^\/[a-zA-Z0-9_./-]+$/.test(path) || path.includes('..')) {
      res.writeHead(404).end();
      return;
    }
    let bytes = servedTexts.get(path) ?? (await readFile(new URL(path.slice(1), root)));
    // Chrome puts this rule before an extension page's own styles, but not before a page on
    // localhost. Every page reads tokens.css first.
    if (path === '/styles/tokens.css')
      bytes = 'body{font-family:system-ui,sans-serif;font-size:75%}\n' + bytes;
    if (servedTexts.has(path)) res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Type',
      {
        '.html': 'text/html',
        '.js': 'text/javascript',
        '.mjs': 'text/javascript',
        '.wasm': 'application/wasm',
        '.woff2': 'font/woff2',
        '.css': 'text/css',
        '.svg': 'image/svg+xml'
      }[extname(path)] || 'text/plain'
    );
    res.end(bytes);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const profile = await mkdtemp(join(tmpdir(), 'lectrail-smoke-'));
// Keep the Mac awake while the smoke runs: system sleep freezes Chrome and this script mid-test,
// which looks like a silent hang. -s also holds off system sleep on AC power, which an
// idle-sleep assertion alone doesn't. macOS only; the assertions end with this process.
if (process.platform === 'darwin')
  spawn('caffeinate', ['-i', '-s', '-w', String(process.pid)], { stdio: 'ignore' }).unref();
const chrome = spawn(
  browserPath(),
  [
    '--headless=new',
    '--mute-audio',
    // A fake audio output: the fixtures' audio clock runs even when the Mac's audio device isn't
    // processing. A stalled device leaves an AudioContext "running" with its clock barely moving,
    // so the fixture tab audio is silent and the transcription fallback drops it.
    '--disable-audio-output',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-gpu',
    // A throwaway profile has nothing to encrypt, and Chrome loads no page while the Mac's keychain
    // doesn't answer.
    '--use-mock-keychain',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    'about:blank'
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] }
);
// Chrome's updater can inherit this output and outlive Chrome. Let go of it, or Node waits.
chrome.once('exit', () => chrome.stderr.destroy());
let socket;
try {
  const endpoint = await new Promise((resolve, reject) => {
    let stderr = '';
    const timeout = setTimeout(
      () => reject(Error('Chrome did not start within 15 seconds.')),
      15000
    );
    chrome.once('error', error => {
      clearTimeout(timeout);
      reject(error);
    });
    chrome.once('exit', code => {
      clearTimeout(timeout);
      reject(Error('Chrome exited: ' + code + ' ' + stderr.slice(-1200)));
    });
    chrome.stderr.on('data', chunk => {
      stderr += chunk;
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timeout);
        resolve(m[1]);
      }
    });
  });
  // Chrome's own start-up can stall too, with Chrome alive and idle, so the target list and the
  // socket are bounded.
  const url = new URL(endpoint),
    targets = await (
      await fetch(`http://${url.host}/json`, { signal: AbortSignal.timeout(15000) })
    ).json();
  socket = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(Error('Timed out after 15 s: start / opening the DevTools socket')),
      15000
    );
    socket.onopen = () => (clearTimeout(timer), resolve());
    socket.onerror = error => (clearTimeout(timer), reject(error));
  });
  let seq = 0;
  const pending = new Map(),
    exceptions = [],
    consoleLines = [];
  // Answers intercepted page requests (Fetch domain) while platform fixtures are served.
  let fulfil = null;
  socket.onmessage = e => {
    const data = JSON.parse(e.data);
    if (data.method === 'Fetch.requestPaused') void fulfil?.(data.params);
    if (data.method === 'Runtime.consoleAPICalled')
      consoleLines.push(
        data.params.args.map(a => String(a.value ?? a.description ?? '')).join(' ')
      );
    if (data.method === 'Runtime.exceptionThrown')
      exceptions.push(
        data.params.exceptionDetails.text +
          ' ' +
          (data.params.exceptionDetails.exception?.description || '')
      );
    if (!data.id) return;
    const p = pending.get(data.id);
    pending.delete(data.id);
    if (data.error) p.reject(Error(data.error.message));
    else p.resolve(data.result);
  };
  // Nothing here may wait forever. Every
  // browser call is bounded, and a timeout names the last scenario that passed and the call.
  let stage = 'start';
  const printLine = console.log;
  console.log = (...lines) => {
    stage = 'after: ' + String(lines[0]).slice(0, 40);
    printLine(...lines);
  };
  const short = text => String(text).replace(/\s+/g, ' ').slice(0, 110);
  /**
   * Sends a DevTools command and waits for its answer. No call waits forever.
   *
   * @param {string} method The command.
   * @param {object} [params] Its parameters.
   * @param {number} [ms] Milliseconds before it fails.
   * @returns {Promise<object>} The result.
   */
  function cdp(method, params = {}, ms = 60000) {
    return new Promise((resolve, reject) => {
      const id = ++seq,
        timer = setTimeout(() => {
          pending.delete(id);
          reject(
            Error(
              `Timed out after ${ms / 1000} s: ${stage} / ${method} ${short(params.expression ?? params.url ?? '')}`
            )
          );
        }, ms);
      pending.set(id, {
        resolve: value => (clearTimeout(timer), resolve(value)),
        reject: error => (clearTimeout(timer), reject(error))
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  // A closed connection fails what is waiting at once instead of leaving it to the timers.
  socket.onclose = () => {
    for (const p of pending.values()) p.reject(Error(`Chrome closed the connection: ${stage}`));
    pending.clear();
  };
  /**
   * Runs an expression in the page, awaiting a promise, as a user gesture.
   *
   * @param {string} expression JavaScript.
   * @param {number} [ms] Milliseconds before it fails.
   * @returns {Promise<*>} Its value.
   * @throws {Error} When the expression throws.
   */
  async function evaluate(expression, ms) {
    const result = await cdp(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      ms
    );
    if (result.exceptionDetails)
      throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
  /**
   * Loads the page again and waits for the new one: what is asked next never reaches the old page,
   * which answers until it is gone.
   *
   * @returns {Promise<void>} Resolves once the new page has loaded.
   * @throws {Error} When it hasn't after 20 seconds.
   */
  async function reload() {
    await evaluate(`window.__leaving=true`);
    await cdp('Page.reload');
    for (let i = 0; i < 400; i++) {
      const loaded = `!window.__leaving&&document.readyState==='complete'`;
      if (await evaluate(loaded, 20000).catch(() => false)) return;
      await new Promise(done => setTimeout(done, 50));
    }
    throw Error(`The page did not load again: ${stage}`);
  }
  /**
   * Clicks a lesson in the library, once the list shows it: after a reload the list is drawn a
   * moment after the preferences.
   *
   * @param {string} title Part of the lesson's title.
   * @returns {Promise<void>} Resolves once clicked.
   */
  async function openLesson(title) {
    await until(
      `(b=>{b?.click();return !!b;})([...document.querySelectorAll('#sessionList button')].find(b=>b.textContent.includes(${JSON.stringify(title)})))`
    );
  }
  /**
   * Waits up to 20 seconds for an expression in the page to be truthy.
   *
   * @param {string} expression JavaScript.
   * @returns {Promise<void>} Resolves when it is.
   * @throws {Error} When it never is, with the engine's state and the last provider calls.
   */
  async function until(expression) {
    for (let i = 0; i < 400; i++) {
      if (await evaluate(expression, 20000)) return;
      await new Promise(r => setTimeout(r, 50));
    }
    // What the page's engine was doing, when it has one: its status, transcription state and the
    // jobs still queued, so a stuck step says why.
    const state = await evaluate(
      `(async()=>{try{const db=await import('./library/db.js'),e=await db.get('engine-state');return JSON.stringify({message:e?.message,error:e?.error,transcription:e?.transcription,jobs:(await db.jobs()).map(j=>[j.kind,j.state,j.error||''].join(':'))})}catch{return ''}})()`,
      5000
    ).catch(() => '');
    throw Error(
      `Timed out after 20 s: ${stage} / waiting for ${short(expression)}${state ? ` / engine: ${state}` : ''} / provider calls: ${providerRequests.slice(-12).join(', ')}`
    );
  }
  /**
   * A step that can never wait longer than `ms`: it fails naming what it was doing.
   *
   * @param {string} what The step, for the message.
   * @param {Promise<*>} work The step.
   * @param {number} [ms] Milliseconds allowed.
   * @returns {Promise<*>} What `work` resolves to.
   */
  function within(what, work, ms = 30000) {
    let timer;
    return Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(`Timed out after ${ms / 1000} s: ${what}`)), ms);
      })
    ]).finally(() => clearTimeout(timer));
  }
  const brief = short;
  // evaluate() and until() bounded by `within`, for the YouTube and ad scenarios.
  const ev = expression => within('page: ' + brief(expression), evaluate(expression));
  const wait = expression => within('waiting for: ' + brief(expression), until(expression));
  const dbWithin = (...args) => within('engine database: ' + brief(args[0]), engineDb(...args));
  await cdp('Runtime.enable');
  await cdp('Page.enable');
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 1240,
    height: 1100,
    deviceScaleFactor: 1,
    mobile: false
  });
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `
    window.__LECTRAIL_TEST__ = true;
    const fixtureSample = window.__fixtureSample = {video:true,platform:'youtube',url:'https://www.youtube.com/watch?v=test&list=course',courseId:'course',course:'Machine Learning Foundations',lesson:'Gradient descent',seconds:15,duration:180,paused:true,rate:1,cues:[{id:'cue-fixture',start:10,end:25,text:'Gradient descent updates parameters in the direction of the negative gradient.',source:'player captions'}]};
    // The service worker's AI runner, run in the page. Provider requests go to this test's
    // server instead of the provider hosts.
    window.__providerRoute = (url, init) => fetch(String(url?.url ?? url).replace('https://api.anthropic.com', location.origin + '/fixture-provider/anthropic').replace('https://api.openai.com', location.origin + '/fixture-provider/openai'), init);
    window.__aiRunner = (applyResult, status) => window.__aiRunnerReady ||= (async () => {
      const [{ createRunner }, db, keys] = await Promise.all([import('./background/ai-runner.js'), import('./library/db.js'), import('./shared/keys.js')]);
      return createRunner({ store: db, getKey: keys.getKey, fetchImpl: window.__providerRoute, applyResult, status });
    })();
    window.__aiMessage = async m => {
      const { runnerMessage } = await import('./background/ai-runner.js');
      try { return { value: await runnerMessage(await window.__aiRunner(), m) }; } catch (error) { return { error: error.message }; }
    };
    window.chrome = { runtime: { id:'fixture-extension', getURL:path=>new URL(path,location.origin+'/').href, onMessage:{addListener(fn){(window.__pageListeners||=[]).push(fn);}}, sendMessage:async m=>{
      const db = await import('./library/db.js');
      if(String(m.type).startsWith('AI_')) return window.__aiMessage(m);
      // With "slow" in the address, the tab answers when the test says so.
      if(m.type==='SAMPLE'&&new URL(location.href).searchParams.has('slow')) await new Promise(answer=>{window.__answerSample=answer;});
      if(m.type==='SAMPLE') return {value:Date.now()<window.__playerGoneUntil?{...fixtureSample,video:false}:fixtureSample};
      if(m.type==='ENGINE') {
        (window.__engineLog ||= []).push({command:m.command,redraft:m.redraft,sessionId:m.sessionId});
        // The recorder holds a copy of this lesson that a full storage refuses (engine.js saveHeld).
        if(m.command==='save-held'&&m.sessionId&&window.__heldLesson===m.sessionId) return {value:{error:'Storage is full. Fixture.'}};
        if(m.command==='start') await db.put('engine-state',{running:true,sessionId:m.sessionId,tabId:1,message:'Fixture recording'});
        if(m.command==='pause') await db.put('engine-state',{...(await db.get('engine-state')),running:false,message:'Fixture paused'});
        // Queued saves, as the engine writes them (engine.js writeOwner).
        if(m.command==='recover') for(const job of (await db.jobs()).filter(j=>j.kind==='save'&&j.state==='queued')) {
          (window.__saves||=[]).push(job.sessionId);
          const [{saveToVault},{settingsFrom},{takeVaultThoughts}]=await Promise.all([import('./library/vault.js'),import('./shared/settings.js'),import('./notes/thoughts.js')]);
          const s=await db.get('session:'+job.sessionId),thoughts=s.personalNotes;
          await saveToVault(await db.get('vault'),settingsFrom(await db.get('settings')),s,await db.courseSessions(s,false),await db.get('vault-id'),{library:await db.sessions()});
          await takeVaultThoughts(s.id,thoughts,s.personalNotes);
          await db.saveSession(s);
          await db.updateJob(job.id,()=>null);
        }
        if(m.command==='edit-section'&&window.__holdEdit) await window.__holdEdit;
        // A section edit, as the engine runs it (engine.js editLesson), on the stored lesson.
        if(m.command==='edit-section') {
          const {editSection,editablePart}=await import('./library/study.js'), s=await db.get('session:'+m.sessionId,false);
          try { const fields=editSection(s,m.edit,Date.now()); if(Object.keys(fields).length){Object.assign(s,fields);await db.saveSession(s,{lock:true});} return {value:{saved:'result' in fields,part:editablePart(s,m.edit)}}; }
          catch(error) { return {value:{error:error.message}}; }
        }
        return {value:{ok:true}};
      }
      return {value:{ok:true}};
    } }, storage:{session:{get:async()=>window.__tokenStore||{},set:async v=>{window.__tokenStore={...window.__tokenStore,...v};}},local:{get:async keys=>{const all=JSON.parse(localStorage.getItem('__chromeLocal')||'{}');const list=typeof keys==='string'?[keys]:Array.isArray(keys)?keys:Object.keys(all);return Object.fromEntries(list.filter(k=>k in all).map(k=>[k,all[k]]));},set:async items=>{localStorage.setItem('__chromeLocal',JSON.stringify({...JSON.parse(localStorage.getItem('__chromeLocal')||'{}'),...items}));},remove:async key=>{const all=JSON.parse(localStorage.getItem('__chromeLocal')||'{}');delete all[key];localStorage.setItem('__chromeLocal',JSON.stringify(all));}}}, tabs:{create:async()=>({id:1}),getCurrent:async()=>({id:1})}, sidePanel:{open:async()=>{},setOptions:async()=>{}}, permissions:{request:async()=>true} };
    // With "eager" in the address, the first screenshot's button is pressed the moment it is drawn.
    if(new URL(location.href).searchParams.has('eager')) new MutationObserver((changes,observer)=>{const button=document.querySelector('#frames figure button');if(button){observer.disconnect();button.click();}}).observe(document,{childList:true,subtree:true});
    window.__testDownloads = [];
    window.__providerCalls = [];
    window.__providerFetch = async (url, init = {}) => {
      const headers = new Headers(init.headers), key = headers.get('x-api-key') || (headers.get('authorization') || '').replace(/^Bearer /, '');
      const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      window.__providerCalls.push(String(url));
      if (key.includes('BAD')) return json(401, { error: { type: 'authentication_error', message: 'invalid api key ' + key } });
      if (String(url).startsWith('https://api.anthropic.com/')) return json(200, { data: [{ type: 'model', id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', created_at: '2026-10-01T00:00:00Z' }, { type: 'model', id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5', created_at: '2026-09-01T00:00:00Z' }, { type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-08-01T00:00:00Z' }], has_more: false, first_id: 'claude-sonnet-5-5', last_id: 'claude-opus-5-5' });
      return json(200, { object: 'list', data: [{ id: 'gpt-6-sol', created: 1790000000 }, { id: 'gpt-6-luna', created: 1790000000 }, { id: 'gpt-6-terra', created: 1780000000 }, { id: 'text-embedding-3-small', created: 1700000000 }, { id: 'gpt-4o-mini-transcribe', created: 1742000000 }] });
    };
    HTMLAnchorElement.prototype.click = function() { window.__testDownloads.push(this.download); };
  `
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  // npm run test:long: only the long session (long-session.mjs), with this page set up as here.
  if (process.env.LECTRAIL_LONG) {
    await longSession({ cdp, evaluate, until, base, requests: longRequests });
    await close();
    process.exit(0);
  }
  // npm run pictures: only the store and README pictures (store-pictures.mjs).
  if (process.env.LECTRAIL_PICTURES) {
    const serve = (path, body) =>
      body === null ? servedTexts.delete(path) : servedTexts.set(path, body);
    await storePictures({ cdp, evaluate, until, base, serve });
    await close();
    process.exit(0);
  }
  await cdp('Page.navigate', { url: base + '/seed.html' });
  await until(`document.title === 'Legacy data fixture'`);
  await evaluate(
    `new Promise((resolve,reject)=>{const r=indexedDB.open('course-notes-companion',1);r.onupgradeneeded=()=>r.result.createObjectStore('records');r.onsuccess=()=>{const db=r.result,tx=db.transaction('records','readwrite'),store=tx.objectStore('records');store.put({id:'legacy',course:'Legacy course',courseId:'legacy-course',lesson:'Legacy lesson',lessonId:'legacy-lesson',platform:'youtube',url:'https://youtube.com/watch?v=legacy',order:1,cues:[{start:0,end:10,text:'Legacy evidence',source:'caption'}],frames:[{id:'legacy-frame',seconds:2,blob:new Blob(['legacy-image'])}],events:[],result:null},'session:legacy');store.put([{id:'legacy',course:'Legacy course',lesson:'Legacy lesson',updated:'2026-01-01',result:false}],'session-index');tx.oncomplete=()=>{db.close();resolve(true);};tx.onerror=()=>reject(tx.error);};})`
  );
  await cdp('Page.navigate', { url: `${base}/workbench.html?tab=1` });
  await until(`document.getElementById('course')?.value === 'Machine Learning Foundations'`);
  assert.equal(
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');const found=await db.findLesson('youtube','legacy-course','legacy-lesson');const s=await db.get('session:'+found.id);await db.saveSession(s);const raw=await db.get('session:legacy',false);return !raw.frames[0].blob && (await db.getAsset(raw.frames[0].assetKey)).size>0 && !!raw.cues[0].id;})()`
    ),
    true
  );

  await evaluate(
    `document.querySelector('[name=noteMode]').value = 'off'; document.querySelector('[name=screenshots]').value = 'off'; document.querySelector('[name=language]').value = 'Arabic'; document.getElementById('settings').requestSubmit()`
  );
  await until(`document.getElementById('status').textContent.includes('Preferences saved')`);
  await evaluate(`document.getElementById('start').click()`);
  await until(`document.getElementById('counts').textContent.startsWith('1 evidence segments')`);
  assert.equal(
    await evaluate(
      `document.querySelectorAll('#handoff,#copyPrompt,#downloadEvidence,#prompt,#result,#apply').length`
    ),
    0
  );
  assert.equal(
    await evaluate(
      `document.getElementById('generate').hidden && !document.getElementById('testBridge') && !document.getElementById('bridgeToken') && document.getElementById('askTutor').disabled && document.getElementById('semanticSearch').disabled`
    ),
    true
  );
  // Note mode Off: a screenshot the learner took is in the note, listed by its time, and
  // makes a note to save. Snip region sits beside Capture screenshot and follows its state.
  assert.equal(
    await evaluate(
      `document.getElementById('manual').nextElementSibling.id==='snip'&&document.getElementById('snip').disabled===document.getElementById('manual').disabled`
    ),
    true
  );
  await evaluate(
    `(async()=>{const db=await import('./library/db.js'),s=await db.get('session:'+(await db.get('engine-state')).sessionId);s.frames.push({id:'frame-mine',seconds:12,capturedAt:0,reason:'Manual capture',blob:new Blob(['mine'],{type:'image/jpeg'})});await db.saveSession(s);})()`
  );
  // Its caption is a fixed part of the note, so it follows Note language, set to Arabic above.
  await until(
    `[...document.querySelectorAll('#preview figcaption')].some(c=>c.textContent==='0:12 · لقطتي')&&!document.getElementById('saveVault').disabled`
  );
  // A retained provider response uses a normal review dialog, with no raw JSON UI.
  await evaluate(`(async()=>{const db=await import('./library/db.js'); const id=(await db.sessions())[0].id;
    await db.saveJob({id:'review-fixture',sessionId:id,kind:'generate',state:'review',created:Date.now(),attempts:1,result:{sessionId:id,summary:'An iterative optimization method.',sections:[{id:'update-rule',seconds:15,heading:'The update rule',body:'Move against the gradient. **Learning rate** controls the step size.\\n\\n- Start with the current parameters.\\n- Take a step against the gradient.\\n\\n\`\`\`python\\nweights = weights - learning_rate * gradient\\n\`\`\`',evidenceIds:['cue-fixture']}],screenshots:[],questions:['What controls the step size?'],uncertainties:['Only captured captions were inspected.']}});})()`);
  await until(
    `[...document.querySelectorAll('#jobList button')].some(b=>b.textContent==='Review saved response')`
  );
  await evaluate(
    `[...document.querySelectorAll('#jobList button')].find(b=>b.textContent==='Review saved response').click()`
  );
  await until(`document.getElementById('responseDialog').open`);
  await evaluate(
    `(async()=>{const db=await import('./library/db.js'), id=(await db.sessions())[0].id, s=await db.get('session:'+id,false);s.cues.push({id:'cue-during-review',start:26,end:30,text:'Evidence arriving while the update is reviewed.',source:'fixture captions'});await db.saveSession(s);})()`
  );
  await evaluate(`document.getElementById('mergeResponse').click()`);
  await until(
    `document.getElementById('preview').textContent.includes('Move against the gradient')`
  );
  assert.equal(
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');return (await db.sessions())[0].result && (await db.get('engine-state')).running;})()`
    ),
    true,
    'Review keeps recording active'
  );
  assert.equal(
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');return (await db.get('session:'+(await db.sessions())[0].id,false)).cues.some(c=>c.id==='cue-during-review');})()`
    ),
    true,
    'Applying notes preserves evidence captured during review'
  );
  // The transcription fallback in the panel (transcription.js): Transcribe this lecture while it
  // is offered, then "Transcribing audio", each explained in full on hover.
  const setFallback = value =>
    evaluate(
      `(async()=>{const db=await import('./library/db.js');const state=await db.get('engine-state');await db.put('engine-state',{...state,transcription:${value}&&{sessionId:state.sessionId,...${value}}});})()`
    );
  await setFallback(`{due:true,offer:true,active:false,trigger:null}`);
  await until(
    `!document.getElementById('transcribeLecture').hidden && document.getElementById('transcribing').hidden && document.getElementById('captureHint').textContent.startsWith('No captions for 30 seconds')`
  );
  assert.match(
    await evaluate(`document.getElementById('transcribeLecture').title`),
    /^Sends this lecture’s audio to OpenAI/
  );
  await evaluate(`document.getElementById('transcribeLecture').click()`);
  await until(
    `document.getElementById('status').textContent.startsWith('Transcribing this lecture’s audio')`
  );
  await setFallback(`{due:true,offer:false,active:true,trigger:'button'}`);
  await until(
    `document.getElementById('transcribeLecture').hidden && !document.getElementById('transcribing').hidden && document.getElementById('transcribing').textContent === 'Transcribing audio'`
  );
  await setFallback('null');
  await until(`document.getElementById('transcribing').hidden`);
  // The capture reports: one lesson's, with its notes block, and the course's.
  // The clipboard is replaced by a list so the smoke test reads what would be pasted.
  await evaluate(
    `window.__copied=[];Object.defineProperty(navigator,'clipboard',{value:{writeText:async t=>{window.__copied.push(t)}},configurable:true})`
  );
  await evaluate(`document.getElementById('copyCaptureReport').click()`);
  await until(`window.__copied.length === 1`);
  const lessonReport = JSON.parse(await evaluate(`window.__copied[0]`));
  assert.equal(lessonReport.report, 'lectrail-capture');
  assert.equal(typeof lessonReport.notes.sections, 'number', 'The report has a notes block');
  await evaluate(`document.getElementById('copyCourseReport').click()`);
  await until(`window.__copied.length === 2`);
  const courseReport = JSON.parse(await evaluate(`window.__copied[1]`));
  assert.equal(courseReport.report, 'lectrail-capture-course');
  assert.ok(courseReport.lessons.length >= 1);
  assert.equal(courseReport.totals.lessons, courseReport.lessons.length);
  assert.ok(courseReport.lessons.some(l => l.lessonId === lessonReport.lessonId));
  assert.ok(!/data:image/.test(await evaluate(`window.__copied[1]`)), 'No screenshot data');
  // Redraft notes: offered for a recorded lecture that is not recording. The
  // dialog shows the estimated cost and nothing is sent until it is confirmed; a missing key is
  // said first.
  let redraftUiAt = 'starting';
  try {
    const savedState = await evaluate(
      `(async()=>{const db=await import('./library/db.js');const state=await db.get('engine-state');await db.put('engine-state',{...state,running:false});return state;})()`
    );
    redraftUiAt = 'waiting for the button';
    await until(`!document.getElementById('redraftNotes').disabled`);
    await evaluate(
      `(async()=>{const db=await import('./library/db.js'),core=await import('./notes/core.js');window.__beforeRedraftSettings=await db.get('settings');await db.put('settings',core.settingsFrom({...window.__beforeRedraftSettings,provider:'claude',cleanupPass:false,budgets:{claude:{credit:5,capPercent:95,resetDay:1},openai:{credit:5,capPercent:95,resetDay:1}}}));window.__beforeRedraftKeys=localStorage.getItem('__chromeLocal');localStorage.removeItem('__chromeLocal');window.__engineLog=[];})()`
    );
    redraftUiAt = 'opening the dialog without a key';
    await evaluate(`document.getElementById('redraftNotes').click()`);
    await until(
      `document.getElementById('redraftDialog').open&&/Add a Claude API key/.test(document.getElementById('redraftBlocked').textContent)`
    );
    assert.equal(await evaluate(`document.getElementById('redraftStart').disabled`), true);
    await evaluate(`document.querySelector('#redraftDialog [data-close]').click()`);
    redraftUiAt = 'opening the dialog with a key';
    await evaluate(`chrome.storage.local.set({'apiKey:claude':'sk-ant-fixture-key'})`);
    await evaluate(`document.getElementById('redraftNotes').click()`);
    await until(
      `document.getElementById('redraftDialog').open&&/^Estimated cost: .* for about \\d+ AI calls? on Claude/.test(document.getElementById('redraftEstimate').textContent)`
    );
    assert.equal(await evaluate(`document.getElementById('redraftBlocked').textContent`), '');
    assert.match(
      await evaluate(`document.getElementById('redraftStart').textContent`),
      /^Redraft notes for (about \$\d|less than \$0\.01$)/
    );
    const defaults = await evaluate(
      `({mode:document.getElementById('redraftMode').value,provider:document.getElementById('redraftProvider').value,cleanup:document.getElementById('redraftCleanup').checked,models:document.getElementById('redraftModels').textContent})`
    );
    assert.deepEqual(
      [defaults.mode, defaults.provider, defaults.cleanup],
      ['hybrid', 'claude', false],
      'Notes are Off here, so Hybrid is offered; the service and the cleanup setting are the current ones'
    );
    assert.match(defaults.models, /claude-haiku-5-5/);
    const plain = await evaluate(`document.getElementById('redraftEstimate').textContent`);
    redraftUiAt = 'choosing the cleanup pass and OpenAI';
    await evaluate(
      `(()=>{const c=document.getElementById('redraftCleanup');c.checked=true;c.dispatchEvent(new Event('change',{bubbles:true}));})()`
    );
    await until(
      `document.getElementById('redraftModels').textContent.includes('cleanup claude-sonnet-5-5')`
    );
    assert.notEqual(
      await evaluate(`document.getElementById('redraftEstimate').textContent`),
      plain
    );
    await evaluate(
      `(()=>{const p=document.getElementById('redraftProvider');p.value='openai';p.dispatchEvent(new Event('change',{bubbles:true}));})()`
    );
    await until(
      `/Add a OpenAI API key/.test(document.getElementById('redraftBlocked').textContent)`
    );
    assert.equal(await evaluate(`document.getElementById('redraftStart').disabled`), true);
    await evaluate(
      `(()=>{const p=document.getElementById('redraftProvider');p.value='claude';p.dispatchEvent(new Event('change',{bubbles:true}));})()`
    );
    await until(`document.getElementById('redraftBlocked').textContent===''`);
    redraftUiAt = 'checking that nothing was sent, then confirming';
    assert.equal(
      await evaluate(`window.__engineLog.some(m=>m.command==='redraft')`),
      false,
      'Nothing is started before the confirm'
    );
    await evaluate(`document.getElementById('redraftStart').click()`);
    await until(`window.__engineLog.some(m=>m.command==='redraft')`);
    assert.deepEqual(await evaluate(`window.__engineLog.find(m=>m.command==='redraft').redraft`), {
      mode: 'hybrid',
      provider: 'claude',
      cleanup: true
    });
    await until(
      `!document.getElementById('redraftDialog').open&&document.getElementById('status').textContent.startsWith('Redrafting in Hybrid with Claude')`
    );
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');await db.put('settings',window.__beforeRedraftSettings);if(window.__beforeRedraftKeys===null)localStorage.removeItem('__chromeLocal');else localStorage.setItem('__chromeLocal',window.__beforeRedraftKeys);})()`
    );
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');await db.put('engine-state',${JSON.stringify(savedState)});})()`
    );
    console.log(
      'Redraft dialog smoke passed: offered for a recorded lecture, a missing key said first, the estimate shown, nothing sent until confirmed.'
    );
    redraftUiDone = true;
  } catch (error) {
    throw Error(`Redraft dialog smoke failed at step "${redraftUiAt}": ${error.message}`, {
      cause: error
    });
  }
  await evaluate(`document.getElementById('exportCourse').click()`);
  await until(`document.getElementById('exportDialog').open`);
  assert.equal(
    await evaluate(`window.__testDownloads.length`),
    0,
    'Export must be reviewable before files download'
  );
  await evaluate(`document.getElementById('confirmExport').click()`);
  await until(`window.__testDownloads.length === 2`);
  assert.match(await evaluate(`window.__testDownloads[1]`), /Machine Learning Foundations.md/);
  // A learner corrects one section inline, without editing JSON or losing its source, while
  // recording carries on.
  await evaluate(`document.getElementById('editNotes').click()`);
  await until(`!!document.querySelector('#preview .note-section .section-edit')`);
  assert.equal(
    await evaluate(`document.getElementById('editNotes').getAttribute('aria-pressed')`),
    'true'
  );
  await evaluate(`document.querySelector('#preview .note-section .section-edit').click()`);
  await until(`!!document.querySelector('#preview form.section-editor textarea')`);
  assert.equal(
    await evaluate(
      `document.activeElement===document.querySelector('#preview form.section-editor textarea')&&[...document.querySelectorAll('#preview .section-edit')].every(b=>b.disabled)`
    ),
    true,
    'The editor takes focus, and one part is edited at a time'
  );
  await evaluate(
    `(()=>{window.__editor=document.querySelector('#preview form.section-editor');const t=__editor.querySelector('textarea');t.value+='\\n\\nThe gradient points uphill; subtracting it moves toward a local minimum.';t.focus();})()`
  );
  // A draft lands while the section is open: the notes are drawn around the editor, which
  // keeps its text and focus.
  await evaluate(
    `(async()=>{const db=await import('./library/db.js'),id=(await db.sessions())[0].id;await db.updateSessionResult(id,current=>({...current.result,questions:[...current.result.questions,'Arrived while you were editing: why subtract the gradient?']}));})()`
  );
  await until(
    `document.getElementById('preview').textContent.includes('Arrived while you were editing')`
  );
  assert.equal(
    await evaluate(
      `document.querySelector('#preview form.section-editor')===__editor&&document.activeElement===__editor.querySelector('textarea')&&__editor.querySelector('textarea').value.includes('uphill')`
    ),
    true,
    'Notes arriving meanwhile leave the editor as it is'
  );
  // The save checks only that section, so the note that arrived does not block it.
  await evaluate(`__editor.requestSubmit()`);
  await until(
    `!document.querySelector('#preview form.section-editor')&&document.getElementById('status').textContent.startsWith('Section saved')`
  );
  assert.match(await evaluate(`document.getElementById('preview').textContent`), /Edited by you/);
  assert.match(
    await evaluate(`document.getElementById('preview').textContent`),
    /Arrived while you were editing/
  );
  assert.equal(
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');const s=await db.get('session:'+(await db.sessions())[0].id,false);return (await db.get('engine-state')).running&&s.editLock===null&&s.result.sections[0].body.includes('uphill');})()`
    ),
    true,
    'Editing keeps recording active and releases its lock'
  );
  await evaluate(`document.getElementById('editNotes').click()`);
  await until(`!document.querySelector('#preview .section-edit')`);
  assert.equal(await evaluate(`document.querySelectorAll('#preview pre.code-block').length`), 1);
  // Untrusted Markdown cannot execute HTML or create javascript links.
  assert.equal(
    await evaluate(
      `(async()=>{const {renderMarkdown}=await import('./notes/markdown.js');const box=document.createElement('div');box.append(renderMarkdown('<img src=x onerror=alert(1)> [bad](javascript:alert) [good](https://example.com)'));return box.querySelectorAll('img,script,a[href^="javascript:"]').length===0 && box.querySelectorAll('a').length===1;})()`
    ),
    true
  );
  await evaluate(
    `document.getElementById('personalNotes').value='My question: how should I choose the learning rate?';document.getElementById('personalNotes').dispatchEvent(new Event('input',{bubbles:true}))`
  );
  await until(`document.getElementById('draftState').textContent.includes('Draft saved locally')`);
  await reload();
  await until(`document.querySelector('[name=language]')?.value === 'Arabic'`);
  await openLesson('Gradient descent');
  await until(
    `document.getElementById('preview').textContent.includes('Move against the gradient')`
  );
  assert.equal(
    await evaluate(`document.getElementById('personalNotes').value`),
    'My question: how should I choose the learning rate?'
  );
  await evaluate(
    `document.getElementById('librarySearch').value='xyzzynonexistent';document.getElementById('librarySearch').dispatchEvent(new Event('input'))`
  );
  await until(`document.getElementById('sessionList').textContent.includes('No matching lessons')`);
  await evaluate(
    `document.getElementById('librarySearch').value='';document.getElementById('librarySearch').dispatchEvent(new Event('input'))`
  );
  await until(`document.querySelectorAll('.course-group').length === 2`);
  // A tab picked while a lesson is still loading stays.
  await until(
    `(lesson=>{if(!lesson)return false;lesson.click();document.getElementById('status').textContent='';document.getElementById('tab-notes').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));return true;})([...document.querySelectorAll('#sessionList button')].find(b=>b.textContent.includes('Gradient descent')))`
  );
  await until(`document.getElementById('status').textContent.startsWith('Lesson opened')`);
  assert.equal(
    await evaluate(`document.getElementById('tab-evidence').getAttribute('aria-selected')`),
    'true'
  );
  await evaluate(
    `(()=>{const input=document.getElementById('captions'),transfer=new DataTransfer();transfer.items.add(new File(['WEBVTT\\n\\n00:00:40.000 --> 00:00:50.000\\nA second source concept.'],'new.vtt',{type:'text/vtt'}));input.files=transfer.files;input.dispatchEvent(new Event('change'));})()`
  );
  await until(
    `document.getElementById('status').textContent.includes('Existing evidence and notes were kept')`
  );
  assert.match(await evaluate(`document.getElementById('preview').textContent`), /Edited by you/);
  await evaluate(
    `document.getElementById('tab-notes').click();document.getElementById('savePersonal').click()`
  );
  await until(`document.getElementById('draftState').textContent === 'Saved to lesson'`);
  await evaluate(`document.getElementById('focusMode').click()`);
  assert.equal(
    await evaluate(`getComputedStyle(document.getElementById('library')).display`),
    'none'
  );
  await evaluate(
    `document.getElementById('focusMode').click();document.getElementById('openSettings').click()`
  );
  assert.equal(await evaluate(`document.getElementById('preferencesDialog').open`), true);
  assert.equal(
    await evaluate(
      `document.querySelectorAll('[name=interval],[name=cooldown],[name=generationInterval],[name=threshold]').length`
    ),
    0
  );
  // AI provider settings: keys, budgets, models, prices and usage (10, 11).
  const claudeKey = 'test-claude-key-UI-ONLY-0003',
    openaiKey = 'test-openai-key-UI-ONLY-0004',
    badKey = 'test-openai-key-BAD-0005';
  const byId = id => `document.getElementById(${JSON.stringify(id)})`;
  const typeInto = (id, value) =>
    evaluate(
      `(()=>{const i=${byId(id)};i.value=${JSON.stringify(value)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`
    );
  const click = id => evaluate(`${byId(id)}.click()`);
  const textOf = id => evaluate(`${byId(id)}.textContent`);
  const optionValues = id => evaluate(`Array.from(${byId(id)}.options).map(o=>o.value)`);
  assert.deepEqual(
    await evaluate(
      `['claude-key','openai-key'].map(id=>{const i=document.getElementById(id);return [i.type,i.autocomplete,i.hasAttribute('name'),!!document.querySelector('label[for='+id+']'),document.getElementById('settings').contains(i)];})`
    ),
    [
      ['password', 'off', false, true, false],
      ['password', 'off', false, true, false]
    ],
    'Key fields are masked, labelled, nameless and outside the preferences form'
  );
  await until(
    `document.getElementById('claude-key-status').textContent.startsWith('No key saved')`
  );
  assert.match(
    await textOf('claude-meter-text'),
    /No budget\. Enter your Claude credit to start AI notes/
  );
  assert.match(
    await textOf('openai-meter-text'),
    /Captions, screenshots and your notes keep working/
  );
  assert.equal(await evaluate(`${byId('claude-meter')}.hidden`), true);
  assert.match(await textOf('claude-models-status'), /Save your Claude key to pick/);
  // Claude's transcription step has no dropdown of its own.
  assert.equal(await evaluate(`!!document.getElementById('claude-model-transcription')`), false);
  assert.match(
    await evaluate(`document.querySelector('[data-provider=claude] .models').textContent`),
    /Transcription fallback\s*Claude cannot transcribe audio/
  );
  assert.equal(await evaluate(`!!document.getElementById('openai-model-transcription')`), true);
  // Test key reports a failure for a key the provider rejects, and does not save it.
  await typeInto('openai-key', badKey);
  await click('openai-test-key');
  await until(`document.getElementById('openai-key-status').textContent.includes('Test failed')`);
  const failure = await textOf('openai-key-status');
  assert.match(failure, /No key saved\. Test failed\. OpenAI returned HTTP 401/);
  assert.equal(failure.includes(badKey), false, 'A provider message must not echo the key');
  assert.equal(await evaluate(`${byId('openai-key-status')}.classList.contains('notice')`), true);
  assert.deepEqual(await evaluate(`chrome.storage.local.get(['apiKey:openai'])`), {});
  await typeInto('openai-key', '');
  // Save key: the field clears and the page shows only "Key saved".
  await typeInto('claude-key', claudeKey);
  await click('claude-save-key');
  await until(
    `document.getElementById('claude-models-status').textContent.includes('3 models loaded')`
  );
  assert.equal(await evaluate(`${byId('claude-key')}.value`), '');
  const savedStatus = await textOf('claude-key-status');
  assert.match(savedStatus, /^Key saved\. Enter your credit below/);
  assert.equal(savedStatus.includes(claudeKey), false);
  assert.equal(
    await evaluate(`document.activeElement === ${byId('claude-credit')}`),
    true,
    'Saving a key moves to the credit field when no budget is set'
  );
  assert.equal(
    (await evaluate(`chrome.storage.local.get(['apiKey:claude'])`))['apiKey:claude'],
    claudeKey
  );
  assert.deepEqual(await optionValues('claude-model-cleanup'), [
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
    'claude-opus-5-5',
    '__other__'
  ]);
  await click('claude-test-key');
  await until(`document.getElementById('claude-key-status').textContent.includes('Test passed')`);
  assert.match(await textOf('claude-key-status'), /Claude accepted the key\. 3 models available/);
  await typeInto('openai-key', openaiKey);
  await click('openai-save-key');
  await until(
    `document.getElementById('openai-models-status').textContent.includes('5 models loaded')`
  );
  assert.equal(await evaluate(`${byId('openai-key')}.value`), '');
  // Embedding and audio models only appear for the steps that use them.
  assert.deepEqual(await optionValues('openai-model-draft'), [
    'gpt-6-luna',
    'gpt-6-sol',
    'gpt-6-terra',
    '__other__'
  ]);
  assert.deepEqual(await optionValues('openai-model-search'), [
    'text-embedding-3-small',
    '__other__'
  ]);
  assert.deepEqual(await optionValues('openai-model-transcription'), [
    'gpt-4o-mini-transcribe',
    '__other__'
  ]);
  assert.equal(
    (await evaluate(`window.__providerCalls`)).some(u =>
      u.startsWith('https://api.openai.com/v1/models')
    ) &&
      (await evaluate(`window.__providerCalls`)).some(u =>
        u.startsWith('https://api.anthropic.com/v1/models')
      ),
    true
  );
  // A typed budget needs valid values; nothing is clamped silently.
  await typeInto('claude-credit', '10');
  await typeInto('claude-reset', '30');
  await evaluate(`${byId('aiForm')}.requestSubmit()`);
  await until(`document.getElementById('aiStatus').textContent.includes('reset day')`);
  assert.match(await textOf('aiStatus'), /Claude reset day must be a whole number from 1 to 28/);
  await typeInto('claude-reset', '5');
  // A model id that is not in the list uses the free-text fallback and warns until priced.
  await evaluate(
    `(()=>{const s=${byId('claude-model-draft')};s.value='__other__';s.dispatchEvent(new Event('change',{bubbles:true}));})()`
  );
  assert.equal(await evaluate(`${byId('claude-model-draft-other')}.hidden`), false);
  await typeInto('claude-model-draft-other', 'claude-custom-9');
  assert.equal(await evaluate(`${byId('priceWarning')}.hidden`), false);
  assert.match(
    await textOf('priceWarning'),
    /No price set for claude-custom-9\. Calls to this model are not counted against your budget/
  );
  assert.equal(
    await evaluate(
      `!!document.querySelector('#priceTable input[data-model="claude-custom-9"][data-field=input]')`
    ),
    true
  );
  await evaluate(
    `(()=>{const i=document.querySelector('#priceTable input[data-model="claude-custom-9"][data-field=input]');i.value='1.5';i.dispatchEvent(new Event('input',{bubbles:true}));})()`
  );
  assert.equal(await evaluate(`${byId('priceWarning')}.hidden`), true);
  await click('aiProviderOpenai');
  await evaluate(`${byId('aiForm')}.requestSubmit()`);
  await until(`document.getElementById('aiStatus').textContent.startsWith('AI settings saved')`);
  assert.match(
    await textOf('aiStatus'),
    /AI settings saved\. Enter your OpenAI credit to start AI notes\./
  );
  const storedAi = await evaluate(
    `(async()=>{const s=await (await import('./library/db.js')).get('settings');return {provider:s.provider,draft:s.models.claude.draft,cleanup:s.models.claude.cleanup,openaiDraft:s.models.openai.draft,credit:s.budgets.claude.credit,resetDay:s.budgets.claude.resetDay,cap:s.budgets.claude.capPercent,price:s.prices['claude-custom-9'],openaiCredit:s.budgets.openai.credit};})()`
  );
  assert.deepEqual(storedAi, {
    provider: 'openai',
    draft: 'claude-custom-9',
    cleanup: 'claude-sonnet-5-5',
    openaiDraft: 'gpt-6-luna',
    credit: 10,
    resetDay: 5,
    cap: 95,
    price: { input: 1.5 },
    openaiCredit: 0
  });
  // The meter follows the saved budget (cap = 95% of 10) and the ledger.
  assert.match(await textOf('claude-meter-text'), /^OK\. \$0\.00 of \$9\.50 used \(0%\)\./);
  assert.equal(await evaluate(`${byId('claude-meter')}.hidden`), false);
  assert.equal(
    await evaluate(
      `${byId('aiProviderOpenai')}.checked && !${byId('openai-title')}.querySelector('.badge').hidden && ${byId('claude-title')}.querySelector('.badge').hidden`
    ),
    true
  );
  // Reset to defaults restores one provider's models and leaves the other alone.
  await click('claude-reset-models');
  assert.equal(await evaluate(`${byId('claude-model-draft')}.value`), 'claude-haiku-5-5');
  assert.equal(await evaluate(`${byId('claude-model-cleanup')}.value`), 'claude-sonnet-5-5');
  assert.equal(await evaluate(`${byId('openai-model-draft')}.value`), 'gpt-6-luna');
  assert.match(
    await textOf('aiStatus'),
    /Claude models are back to the defaults\. Save preferences to keep them\./
  );
  // Usage: seed ledger rows at 84% of the cap, then at 100%.
  const seed = (dollars, extra = {}) =>
    evaluate(
      `(async()=>{const db=await import('./library/db.js'),ledger=await import('./ai/ledger.js');const prices=(await db.get('settings')).prices;await db.appendLedger(ledger.ledgerRow({at:Date.now(),provider:'claude',model:'claude-sonnet-5-5',step:'cleanup',course:'Machine Learning Foundations',courseId:'course',lecture:'Gradient descent',lectureId:'gd',usage:{input:${dollars}*500000,output:0,cacheRead:0,cacheWrite:0},...${JSON.stringify(extra)}},prices));})()`
    );
  const reopen = async () => {
    await click('closePreferences');
    await click('openSettings');
  };
  await evaluate(`document.querySelector('[data-close=preferencesDialog]').id='closePreferences'`);
  await seed(4);
  await seed(4);
  await reopen();
  await until(`document.getElementById('claude-meter-text').textContent.includes('Near the cap')`);
  assert.match(
    await textOf('claude-meter-text'),
    /\$8\.00 of \$9\.50 used \(84%\)\. AI notes pause for Claude at 100%/
  );
  await seed(2, { model: 'mystery-model', step: 'draft' });
  await seed(2);
  await reopen();
  await until(`document.getElementById('claude-meter-text').textContent.startsWith('Paused')`);
  assert.match(
    await textOf('claude-meter-text'),
    /Paused until \d+ \w+ \d{4}\. .* AI notes are paused for Claude\. Captions, screenshots and your notes keep working\./
  );
  assert.equal(await evaluate(`${byId('claude-meter')}.value`), 100);
  const usageText = await textOf('usageBody');
  assert.match(usageText, /\$10\.00 spent, 4 calls\./);
  assert.match(usageText, /1 call has no price, so it is not in the cost/);
  assert.match(usageText, /Machine Learning Foundations/);
  assert.match(usageText, /Lecture cleanup/);
  assert.match(usageText, /No AI calls in this period yet\./);
  // A model row without a hint and a table that shows every row leave nothing in their place.
  assert.doesNotMatch(usageText, /undefined/);
  assert.doesNotMatch(await textOf('providerCards'), /undefined/);
  await click('exportUsage');
  // Export CSV downloads the usage ledger.
  await until(`window.__testDownloads.at(-1) === 'lectrail-usage.csv'`);
  // Nothing the user saved leaves chrome.storage.local: scan every place a key could land.
  const positive = await evaluate(`chrome.storage.local.get(['apiKey:claude','apiKey:openai'])`);
  assert.deepEqual(positive, { 'apiKey:claude': claudeKey, 'apiKey:openai': openaiKey });
  const leaks = await evaluate(
    `(async()=>{const keys=${JSON.stringify([claudeKey, openaiKey, badKey])},hits=[];const scan=(where,text)=>{for(const k of keys)if(String(text).includes(k))hits.push(where);};
      scan('outerHTML',document.documentElement.outerHTML);scan('textContent',document.documentElement.textContent);
      for(const i of document.querySelectorAll('input,textarea,select')){scan('value '+(i.id||i.name),i.value||'');scan('value attribute '+(i.id||i.name),i.getAttribute('value')||'');}
      const db=await new Promise((res,rej)=>{const r=indexedDB.open('course-notes-companion');r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);});
      for(const name of Array.from(db.objectStoreNames)){const all=await new Promise((res,rej)=>{const r=db.transaction(name).objectStore(name).getAll();r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);});for(const v of all)scan('indexedDB '+name,v instanceof Blob?await v.text():JSON.stringify(v));}
      db.close();
      const {get}=await import('./library/db.js'),backup=await import('./library/backup.js');
      scan('settings',JSON.stringify(await get('settings')));
      const blob=await backup.createBackup();scan('backup',await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text());
      return hits;})()`
  );
  assert.deepEqual(leaks, [], 'A saved API key must not appear outside chrome.storage.local');
  assert.equal(
    consoleLines.some(line => [claudeKey, openaiKey, badKey].some(key => line.includes(key))),
    false,
    'Console output must not contain a key'
  );
  assert.equal(
    (
      await evaluate(
        `${byId('claude-key-status')}.textContent + ${byId('openai-key-status')}.textContent`
      )
    ).includes(claudeKey),
    false
  );
  // Remove key clears the saved key and the cached model list.
  await click('claude-remove-key');
  await until(
    `document.getElementById('claude-key-status').textContent.startsWith('No key saved')`
  );
  assert.deepEqual(await evaluate(`chrome.storage.local.get(['apiKey:claude'])`), {});
  assert.deepEqual(await optionValues('claude-model-cleanup'), ['claude-sonnet-5-5', '__other__']);
  assert.match(await textOf('claude-models-status'), /Save your Claude key to pick/);
  await click('openai-remove-key');
  await until(
    `document.getElementById('openai-key-status').textContent.startsWith('No key saved')`
  );
  assert.deepEqual(await evaluate(`chrome.storage.local.get(['apiKey:openai'])`), {});
  // Clean up the seeded usage so later checks start from an empty ledger.
  await evaluate(
    `new Promise((res,rej)=>{const r=indexedDB.open('course-notes-companion');r.onsuccess=()=>{const db=r.result,tx=db.transaction('ledger','readwrite');tx.objectStore('ledger').clear();tx.oncomplete=()=>{db.close();res();};tx.onerror=()=>rej(tx.error);};})`
  );
  // The dialog stays inside a phone-width window, with the price table open.
  await evaluate(`${byId('priceGroup')}.open=true`);
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  });
  assert.equal(
    await evaluate(
      `(()=>{const d=${byId('preferencesDialog')};return d.scrollWidth<=d.clientWidth&&document.documentElement.scrollWidth<=innerWidth;})()`
    ),
    true,
    'Preferences with AI settings must not scroll sideways at 390px'
  );
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 1240,
    height: 3200,
    deviceScaleFactor: 1,
    mobile: false
  });
  await evaluate(`${byId('preferencesDialog')}.scrollTo(0,0)`);
  await mkdir(new URL('../../artifacts/', import.meta.url), { recursive: true });
  await writeFile(
    new URL('../../artifacts/lectrail-ai-settings-preview.png', import.meta.url),
    Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64')
  );
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 1240,
    height: 1100,
    deviceScaleFactor: 1,
    mobile: false
  });
  await evaluate(
    `document.querySelector('[data-close=preferencesDialog]').click();window.scrollTo(0,0)`
  );
  // Organization, scoped full-text retrieval and explicit watched/reviewed state.
  await evaluate(
    `document.getElementById('tab-course').click();document.getElementById('lessonSubject').value='Computer science';document.getElementById('lessonPath').value='Machine learning';document.getElementById('lessonTags').value='optimization, gradient descent';document.getElementById('lessonWatched').checked=true;document.getElementById('organization').requestSubmit()`
  );
  await until(`document.getElementById('status').textContent.includes('Organization saved')`);
  assert.equal(await evaluate(`document.getElementById('subjectFilter').options.length`), 2);
  await evaluate(
    `document.getElementById('profileTemplate').value='mathematics';document.getElementById('profileLanguage').value='Arabic';document.getElementById('profileForm').requestSubmit()`
  );
  await until(`document.getElementById('profileStatus').textContent.includes('Profile saved')`);
  // A profile's own note mode and interval are saved, then cleared so later checks use the global
  // ones.
  await evaluate(
    `document.getElementById('profileNoteMode').value='interval';document.getElementById('profileNoteInterval').value='10';document.getElementById('profileForm').requestSubmit()`
  );
  await until(
    `(async()=>{const p=(await (await import('./library/db.js')).get('profiles'))||{};return Object.values(p.subjects||{}).some(x=>x.noteMode==='interval'&&x.noteInterval===10)})()`
  );
  // Generate follows the open lesson's effective mode: a course profile turns it on under a
  // global Off and off under a global mode.
  await until(`!document.getElementById('generate').hidden`);
  await evaluate(
    `document.getElementById('profileNoteMode').value='off';document.getElementById('profileForm').requestSubmit()`
  );
  await until(`document.getElementById('generate').hidden`);
  await evaluate(
    `document.getElementById('profileNoteMode').value='';document.getElementById('profileNoteInterval').value='';document.getElementById('profileForm').requestSubmit()`
  );
  await until(
    `(async()=>{const p=(await (await import('./library/db.js')).get('profiles'))||{};return Object.values(p.subjects||{}).every(x=>!x.noteMode&&!x.noteInterval)})()`
  );
  await evaluate(
    `document.getElementById('searchKnowledge').click();document.getElementById('knowledgeQuery').value='negative gradient';document.getElementById('knowledgeSearchForm').requestSubmit()`
  );
  await until(
    `document.getElementById('knowledgeResults').textContent.includes('negative gradient')`
  );
  assert.match(
    await evaluate(`document.querySelector('#knowledgeResults article>a').href`),
    /t=10s/
  );
  await evaluate(
    `document.querySelector('[data-close=knowledgeDialog]').click();document.getElementById('tab-study').click();document.getElementById('enableReview').click()`
  );
  await until(
    `document.getElementById('reviewCard').textContent.includes('Explain The update rule')`
  );
  await evaluate(
    `document.querySelector('#reviewCard details').open=true;[...document.querySelectorAll('#reviewCard button')].find(b=>b.textContent==='Good').click()`
  );
  await until(`document.getElementById('reviewSummary').textContent.includes('0 due')`);
  // A stale capture snapshot cannot erase personal edits or resurrect deleted metadata.
  assert.equal(
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');const id=(await db.sessions()).find(s=>s.lesson==='Gradient descent').id;const old=await db.get('session:'+id,false);await db.patchSession(id,{personalNotes:'Concurrent learner edit',subject:'Computer science'});old.cues.push({id:'extra-cue',start:70,end:75,text:'Additional captured evidence.',source:'caption'});await db.saveSession(old);const fresh=await db.get('session:'+id,false);return fresh.personalNotes==='Concurrent learner edit'&&fresh.cues.some(c=>c.id==='extra-cue')&&fresh.subject==='Computer science';})()`
    ),
    true
  );
  // Full backup validates bytes, rejects tampering, restores missing records and preserves newer
  // lessons.
  assert.equal(
    await evaluate(
      `(async()=>{const db=await import('./library/db.js'), backup=await import('./library/backup.js');const blob=await backup.createBackup();window.__verifiedBackup=await backup.inspectBackup(blob);const envelope=JSON.parse(await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text());envelope.payload+=' ';const bad=await new Response(new Blob([JSON.stringify(envelope)]).stream().pipeThrough(new CompressionStream('gzip'))).blob();let rejected=false;try{await backup.inspectBackup(bad);}catch{rejected=true;}if(!rejected)return false;const index=await db.sessions(true);const legacy=index.find(s=>s.id==='legacy');await new Promise((resolve,reject)=>{const r=indexedDB.open('course-notes-companion');r.onsuccess=()=>{const database=r.result,tx=database.transaction('records','readwrite'),store=tx.objectStore('records');store.delete('session:legacy');store.put(index.filter(s=>s.id!=='legacy'),'session-index');tx.oncomplete=()=>{database.close();resolve();};tx.onerror=()=>reject(tx.error);};});const report=await backup.restoreBackup(window.__verifiedBackup);const restored=await db.get('session:legacy');return report.added===1&&report.skipped===1&&restored.frames[0].blob.size>0&&(await db.get('session:'+index.find(s=>s.id!=='legacy').id,false)).personalNotes==='Concurrent learner edit';})()`
    ),
    true
  );
  // Recoverable deletion updates both lists and scoped retrieval.
  assert.equal(
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');await db.patchSession('legacy',{deletedAt:new Date().toISOString()});const absent=!(await db.sessions()).some(s=>s.id==='legacy');await db.patchSession('legacy',{deletedAt:null});return absent&&(await db.sessions()).some(s=>s.id==='legacy');})()`
    ),
    true
  );
  assert.equal(
    await evaluate(
      `(async()=>{const {renderMarkdown}=await import('./notes/markdown.js');const node=document.createElement('div');node.append(renderMarkdown('$$x^2+y^2$$\\n\\n| A | B |\\n| --- | --- |\\n| 1 | 2 |'));return !!node.querySelector('math')&&!!node.querySelector('table');})()`
    ),
    true
  );
  await evaluate(`document.getElementById('openJourney').click()`);
  await until(
    `document.getElementById('journeySummary').textContent.includes('1 watched or read')`
  );
  await evaluate(`window.scrollTo(0,0)`);
  await mkdir(new URL('../../artifacts/', import.meta.url), { recursive: true });
  const journeyShot = await cdp('Page.captureScreenshot', { format: 'png' });
  await writeFile(
    new URL('../../artifacts/lectrail-journey-preview.png', import.meta.url),
    Buffer.from(journeyShot.data, 'base64')
  );
  await evaluate(
    `document.getElementById('closeJourney').click();document.getElementById('tab-notes').click();window.scrollTo(0,0)`
  );
  const screenshot = await cdp('Page.captureScreenshot', { format: 'png' });
  const previewPath = join(profile, 'workbench.png');
  await writeFile(previewPath, Buffer.from(screenshot.data, 'base64'));
  await writeFile(
    new URL('../../artifacts/lectrail-preview.png', import.meta.url),
    Buffer.from(screenshot.data, 'base64')
  );
  await evaluate(
    `document.getElementById('openSettings').click();document.querySelector('[name=noteMode]').value='realtime';document.querySelector('[name=noteMode]').dispatchEvent(new Event('change'))`
  );
  const settingsShot = await cdp('Page.captureScreenshot', { format: 'png' });
  await writeFile(
    new URL('../../artifacts/lectrail-settings-preview.png', import.meta.url),
    Buffer.from(settingsShot.data, 'base64')
  );
  // Every note mode is offered, with its own help line, the interval for Hybrid and Interval, and
  // the expected cost per hour; Off stays the default.
  for (const [mode, help, intervalShown] of [
    ['off', /Off: captions/, false],
    ['realtime', /Real-time: the AI drafts/, false],
    ['hybrid', /Hybrid: real-time drafts/, true],
    ['interval', /Interval: one set of notes/, true]
  ]) {
    await evaluate(
      `(()=>{const m=document.querySelector('[name=noteMode]');m.value=${JSON.stringify(mode)};m.dispatchEvent(new Event('change',{bubbles:true}))})()`
    );
    await until(
      // The line is rewritten asynchronously, so wait for this mode's own text, not the last one's.
      `${mode === 'off' ? '/no AI cost/' : '/per hour of video/'}.test(document.getElementById('noteCost').textContent)`
    );
    const shown = await evaluate(
      `({help:document.getElementById('noteModeHelp').textContent,interval:!document.getElementById('noteIntervalRow').hidden,cost:document.getElementById('noteCost').textContent})`
    );
    assert.match(shown.help, help, `Help line for ${mode}`);
    assert.equal(shown.interval, intervalShown, `Interval field for ${mode}`);
    if (mode !== 'off')
      assert.match(shown.cost, /^About \$|^less than|per hour/, `Cost for ${mode}`);
  }
  assert.deepEqual(
    await evaluate(`[...document.querySelector('[name=noteMode]').options].map(o=>o.value)`),
    ['off', 'realtime', 'hybrid', 'interval']
  );
  // A window that starts with a mode saved shows its cost as soon as Preferences opens, not that a
  // model has no price: the line must be written after the models are filled in.
  await evaluate(
    `(async()=>{document.getElementById('discardPreferences').click();const db=await import('./library/db.js'),s=await db.get('settings');await db.put('smoke-settings',s??null);await db.put('settings',(await import('./notes/core.js')).settingsFrom({...s,noteMode:'hybrid'}));})()`
  );
  await cdp('Page.navigate', { url: base + '/workbench.html?tab=1' });
  await until(
    `document.querySelector('[name=noteMode]')?.value==='hybrid'&&!!document.getElementById('noteCost').textContent`
  );
  await evaluate(`document.getElementById('openSettings').click()`);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.match(
    await evaluate(`document.getElementById('noteCost').textContent`),
    /^About \$.* per hour of video/,
    'The cost on the first opening'
  );
  await evaluate(
    `(async()=>{const db=await import('./library/db.js'),s=await db.get('smoke-settings');s?await db.put('settings',s):await db.remove('settings');await db.remove('smoke-settings');})()`
  );
  await cdp('Page.navigate', { url: base + '/workbench.html?tab=1' });
  await until(`/no AI cost/.test(document.getElementById('noteCost')?.textContent)`);
  await evaluate(`document.getElementById('openSettings').click()`);
  // The cleanup switch is off by default and changes the cost line when turned on.
  assert.equal(
    await evaluate(
      `(()=>{const c=document.querySelector('[name=cleanupPass]');return c.type+':'+c.checked})()`
    ),
    'checkbox:false'
  );
  await evaluate(
    `(()=>{const m=document.querySelector('[name=noteMode]');m.value='interval';m.dispatchEvent(new Event('change',{bubbles:true}))})()`
  );
  await until(`/per hour of video/.test(document.getElementById('noteCost').textContent)`);
  const costBefore = await evaluate(`document.getElementById('noteCost').textContent`);
  await evaluate(
    `(()=>{const c=document.querySelector('[name=cleanupPass]');c.checked=true;c.dispatchEvent(new Event('change',{bubbles:true}))})()`
  );
  await until(`document.getElementById('noteCost').textContent!==${JSON.stringify(costBefore)}`);
  await evaluate(
    `(()=>{const c=document.querySelector('[name=cleanupPass]');c.checked=false;c.dispatchEvent(new Event('change',{bubbles:true}))})()`
  );
  // Code escalation too: off by default, and on it adds the figure for an hour of coding. Only
  // requests with screenshots go to that model, so they are on meanwhile.
  assert.equal(await evaluate(`document.querySelector('[name=codeEscalation]').checked`), false);
  const chooseScreenshots = value =>
    evaluate(
      `(()=>{const c=document.querySelector('[name=screenshots]'),was=c.value;c.value=${JSON.stringify(value)};c.dispatchEvent(new Event('change',{bubbles:true}));return was;})()`
    );
  const screenshotsBefore = await chooseScreenshots('changes');
  for (const on of [true, false]) {
    await evaluate(
      `(()=>{const c=document.querySelector('[name=codeEscalation]');c.checked=${on};c.dispatchEvent(new Event('change',{bubbles:true}))})()`
    );
    await until(`/hour of coding/.test(document.getElementById('noteCost').textContent)===${on}`);
  }
  await chooseScreenshots(screenshotsBefore);
  assert.equal(
    await evaluate(
      `(()=>{const i=document.querySelector('[name=noteInterval]');return i.min+'-'+i.max+':'+i.value})()`
    ),
    '1-15:5'
  );
  await evaluate(
    `(()=>{const i=document.querySelector('[name=noteInterval]');i.value='3';i.dispatchEvent(new Event('change',{bubbles:true}))})()`
  );
  await evaluate(`document.querySelector('[data-close=preferencesDialog]').click()`);
  for (const width of [650, 390]) {
    await cdp('Emulation.setDeviceMetricsOverride', {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false
    });
    assert.equal(
      await evaluate(`document.documentElement.scrollWidth > window.innerWidth`),
      false,
      `Horizontal overflow at ${width}px`
    );
    if (width === 390) {
      const mobileShot = await cdp('Page.captureScreenshot', { format: 'png' });
      await writeFile(
        new URL('../../artifacts/lectrail-mobile-preview.png', import.meta.url),
        Buffer.from(mobileShot.data, 'base64')
      );
    }
    await evaluate(`document.getElementById('openSettings').click()`);
    assert.equal(
      await evaluate(
        `document.getElementById('preferencesDialog').scrollWidth > document.getElementById('preferencesDialog').clientWidth`
      ),
      false,
      `Settings overflow at ${width}px`
    );
    await evaluate(`document.querySelector('[data-close=preferencesDialog]').click()`);
  }
  // The Courses view fits the side panel's 360 px, lists the library's courses and changes nothing.
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  });
  await evaluate(`document.getElementById('openCourses').click()`);
  await until(
    `!document.getElementById('coursesPanel').hidden && /lecture/.test(document.getElementById('coursesSummary').textContent) && document.querySelectorAll('#courseList .course-card').length > 0`
  );
  assert.equal(
    await evaluate(`document.documentElement.scrollWidth > window.innerWidth`),
    false,
    'Horizontal overflow in the Courses view at 360px'
  );
  assert.equal(
    await evaluate(
      `[...document.querySelectorAll('#courseList .course-card')].every(c => c.querySelector('button')?.textContent === 'Course & export' && c.textContent.includes('Lectures noted'))`
    ),
    true
  );
  await evaluate(`document.getElementById('closeCourses').click()`);
  assert.equal(await evaluate(`document.getElementById('coursesPanel').hidden`), true);
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  });
  // A newly connected lesson must not be replaced by the previous paused engine state.
  await evaluate(
    `Object.assign(window.__fixtureSample,{url:'https://www.youtube.com/watch?v=next&list=course',lesson:'Learning rate'});document.getElementById('detect').click()`
  );
  await until(`document.getElementById('activeTitle').textContent === 'Learning rate'`);
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(await evaluate(`document.getElementById('start').hidden`), false);
  // The page takes its player away for a moment while it loads: Start waits for it.
  await evaluate(
    `window.__playerGoneUntil=Date.now()+1200;document.getElementById('start').click()`
  );
  await until(`document.getElementById('pause').textContent === 'Pause recording'`);
  await evaluate(`document.getElementById('pause').click()`);
  await until(`document.getElementById('pause').textContent === 'Resume recording'`);
  await evaluate(
    `document.getElementById('lesson').value='Choosing the learning rate';document.getElementById('pause').click()`
  );
  await until(
    `document.getElementById('activeTitle').textContent === 'Choosing the learning rate'`
  );
  await evaluate(`document.getElementById('pause').click()`);
  await until(`document.getElementById('pause').textContent === 'Resume recording'`);
  assert.deepEqual(exceptions, []);
  console.log(
    'UI smoke passed: grouped search, keyboard tabs, protected note editing, safe Markdown, persistent drafts, non-destructive caption import, export preview, preferences, removed copy/paste workflow, live result review, responsive layout.'
  );
  // AI on, with fake keys in (stubbed) chrome.storage.local and a budget for each provider.
  const smokeKeys = {
    'apiKey:claude': 'test-claude-key-SMOKE-0101',
    'apiKey:openai': 'test-openai-key-SMOKE-0102'
  };
  const saveKeys = keys =>
    evaluate(
      `localStorage.setItem('__chromeLocal',JSON.stringify({...JSON.parse(localStorage.getItem('__chromeLocal')||'{}'),...${JSON.stringify(keys)}}))`
    );
  await saveKeys(smokeKeys);
  await evaluate(
    `(async()=>{const db=await import('./library/db.js'),core=await import('./notes/core.js');await db.put('settings',core.settingsFrom({...await db.get('settings'),noteMode:'realtime',provider:'claude',budgets:{claude:{credit:20},openai:{credit:20}}}));})()`
  );
  await reload();
  await until(`document.getElementById('course')?.value === 'Machine Learning Foundations'`);
  await openLesson('Gradient descent');
  await until(`document.getElementById('status').textContent.startsWith('Lesson opened')`);
  assert.equal(await textOf('activeTitle'), 'Gradient descent');
  await evaluate(
    `document.getElementById('tab-study').click();document.getElementById('tutorQuestion').value='How does the gradient determine the update?';document.getElementById('tutorForm').requestSubmit()`
  );
  await until(
    `document.getElementById('tutorAnswers').textContent.includes('The gradient determines the update direction')`
  );
  // An earlier answer saved to the notes while the next one is on its way stays marked as saved.
  await evaluate(
    `(async()=>{const db=await import('./library/db.js'),send=window.fetch;
    // The answer takes a moment, so the change below lands between the question and the answer.
    window.fetch=async(...args)=>{if(String(args[0]?.url??args[0]).includes('/fixture-provider/')){window.__asked=true;await new Promise(r=>setTimeout(r,500));window.fetch=send;}return send(...args);};
    document.getElementById('tutorQuestion').value='How does the gradient determine the update, again?';document.getElementById('tutorForm').requestSubmit();
    while(!window.__asked)await new Promise(r=>setTimeout(r,10));
    const [key,chat]=(await db.allRecords('records','chat:')).find(([,items])=>items.length===1&&items[0].question==='How does the gradient determine the update?');chat[0].saved=true;await db.put(key,chat);window.__chatKey=key;})()`
  );
  await until(
    `(async()=>(await (await import('./library/db.js')).get(window.__chatKey)).length===2)()`
  );
  assert.equal(
    await evaluate(
      `(async()=>(await (await import('./library/db.js')).get(window.__chatKey))[0].saved)()`
    ),
    true
  );
  assert.equal(
    await evaluate(`document.querySelectorAll('#tutorAnswers details').length>=2`),
    true
  );
  await evaluate(
    `[...document.querySelectorAll('#tutorAnswers button')].find(b=>b.textContent==='Save explanation to notes').click()`
  );
  await until(
    `document.getElementById('personalNotes').value.includes('The gradient determines the update direction')`
  );
  await evaluate(
    `document.getElementById('searchKnowledge').click();document.getElementById('knowledgeQuery').value='update direction';document.getElementById('semanticSearch').checked=true;document.getElementById('knowledgeSearchForm').requestSubmit()`
  );
  await until(`document.getElementById('searchStatus').textContent.includes('matching excerpts')`);
  assert.ok((await evaluate(`document.querySelectorAll('#knowledgeResults article').length`)) > 0);
  // A note's passage is drawn as the note is: its bullets and headings, not their Markdown marks.
  assert.deepEqual(
    await evaluate(
      `['#knowledgeResults','#tutorAnswers'].map(id=>{const list=document.querySelector(id);return [!!list.querySelector('article>div li,article>div h4,blockquote li'),/^(- |#+ )/m.test(list.innerText)]})`
    ),
    [
      [true, false],
      [true, false]
    ]
  );
  assert.ok(providerRequests.includes('embed'), 'With an OpenAI key, search uses embeddings');
  assert.equal(providerRequests.includes('rerank'), false);
  // Claude only: the keyword shortlist is re-ranked by Haiku instead.
  await evaluate(
    `(()=>{const all=JSON.parse(localStorage.getItem('__chromeLocal')||'{}');delete all['apiKey:openai'];localStorage.setItem('__chromeLocal',JSON.stringify(all));document.getElementById('searchStatus').textContent='';document.getElementById('knowledgeSearchForm').requestSubmit();})()`
  );
  await until(`document.getElementById('searchStatus').textContent.includes('matching excerpts')`);
  assert.ok((await evaluate(`document.querySelectorAll('#knowledgeResults article').length`)) > 0);
  assert.ok(providerRequests.includes('rerank'), 'With only Claude, Haiku re-ranks the matches');
  const searchSteps = await evaluate(
    `(async()=>(await (await import('./library/db.js')).ledgerRows()).filter(r=>r.step==='search').map(r=>r.provider+':'+r.model))()`
  );
  assert.ok(searchSteps.includes('openai:text-embedding-3-small'));
  assert.ok(searchSteps.includes('claude:claude-haiku-5-5'));
  const tutorRow = await evaluate(
    `(async()=>(await (await import('./library/db.js')).ledgerRows()).find(r=>r.step==='tutor'))()`
  );
  assert.equal(tutorRow.provider, 'claude');
  assert.equal(tutorRow.lecture, 'Gradient descent');
  await saveKeys(smokeKeys);
  await evaluate(`document.querySelector('[data-close=knowledgeDialog]').click()`);
  // Import a real single-page PDF with a local PDF.js worker and retain page citations.
  const pdfObjects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  const pdfText = 'BT /F1 12 Tf 72 720 Td (Gradient descent follows the negative gradient.) Tj ET';
  pdfObjects.push(`<< /Length ${pdfText.length} >>\nstream\n${pdfText}\nendstream`);
  let pdf = '%PDF-1.4\n',
    offsets = [0];
  for (let i = 0; i < pdfObjects.length; i++) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${pdfObjects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf +=
    `xref\n0 ${pdfObjects.length + 1}\n0000000000 65535 f \n` +
    offsets
      .slice(1)
      .map(n => String(n).padStart(10, '0') + ' 00000 n \n')
      .join('') +
    `trailer\n<< /Size ${pdfObjects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  assert.equal(
    await evaluate(
      `(async()=>{const {importSource}=await import('./library/imports.js');const s=await importSource(new File([${JSON.stringify(pdf)}],'gradient.pdf',{type:'application/pdf'}),{course:'PDF fixtures',subject:'Computer science'});window.__pdfId=s.id;return s.sourceKind==='pdf'&&s.cues[0].page===1&&s.cues[0].text.includes('negative gradient');})()`
    ),
    true
  );
  assert.equal(
    await evaluate(
      `(async()=>{const {importSource}=await import('./library/imports.js');const s=await importSource(new File(['<html><title>Article fixture</title><script>alert(1)</script><article><h1>Vectors</h1><p>A vector has magnitude and direction.</p></article></html>'],'vectors.html',{type:'text/html'}),{course:'Reading',subject:'Mathematics'});return s.cues.some(c=>c.text.includes('magnitude'))&&!s.cues.some(c=>c.text.includes('alert'));})()`
    ),
    true
  );
  // Every multipart archive restores into an empty database, including source files and review
  // history.
  assert.equal(
    await evaluate(
      `(async()=>{const db=await import('./library/db.js'),backup=await import('./library/backup.js');const before=await db.sessions(true),archives=[];for await(const part of backup.createBackupParts(1))archives.push(await backup.inspectBackup(part.blob));if(archives.length<2)return false;await new Promise((resolve,reject)=>{const r=indexedDB.open('course-notes-companion');r.onsuccess=()=>{const database=r.result,tx=database.transaction(['records','assets','jobs'],'readwrite');for(const name of ['records','assets','jobs'])tx.objectStore(name).clear();tx.oncomplete=()=>{database.close();resolve();};tx.onerror=()=>reject(tx.error);};});for(const archive of archives)await backup.restoreBackup(archive);const after=await db.sessions(true),pdf=await db.get('session:'+window.__pdfId,false);return before.length===after.length&&(await db.getAsset(pdf.resourceKey)).size>0&&(await db.allRecords()).some(([key])=>key.startsWith('review:'));})()`
    ),
    true
  );
  assert.equal(
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');for(let i=0;i<120;i++)await db.patchSession('legacy',{personalNotes:'Learner revision '+i});let staleRejected=false;try{await db.patchSession('legacy',{personalNotes:'stale overwrite'},{personalNotes:'older text'});}catch{staleRejected=true;}for(let i=0;i<40;i++){const s=await db.get('session:legacy',false);s.result={sessionId:s.id,summary:'Generated revision '+i,sections:[{id:'section',seconds:2,heading:'Concept',body:'Evidence-backed body '+i,evidenceIds:[s.cues[0].id]}],screenshots:[],questions:[],uncertainties:[]};await db.saveSession(s,{reason:'generated'});}const history=await db.allRecords('records','revision:legacy:');return staleRejected&&(await db.get('session:legacy',false)).personalNotes==='Learner revision 119'&&history.filter(([,v])=>v.reason==='generated').length===30&&history.filter(([,v])=>!v.reason||v.reason==='edited').length===100;})()`
    ),
    true
  );
  console.log(
    'Journey smoke passed: profiles, source-content search, review scheduling, concurrent edits, backup integrity and restore, recoverable deletion, math/tables, grounded tutor, semantic retrieval (OpenAI embeddings and the Claude-only re-rank), PDF worker extraction, and sanitized article import.'
  );
  // The library's own buttons, pressed as a learner presses them, on lessons of their own: backup,
  // verify and restore; Trash; Restore this version; imports that are refused; exports; review
  // questions; preferences files, patterns, the start check and a file chosen again. Everything
  // they change is put back at the end.
  {
    const page = body =>
        evaluate(`(async()=>{const db=await import('./library/db.js');${body}})()`),
      textIn = id => `document.getElementById('${id}').textContent`,
      press = id => evaluate(`document.getElementById('${id}').click()`),
      // Chooses a file in a file input. The input must be empty again afterwards, or choosing the
      // same file once more would change nothing.
      choose = (id, name, content) =>
        evaluate(
          `(()=>{const input=document.getElementById(${JSON.stringify(id)}),files=new DataTransfer();files.items.add(new File([${content}],${JSON.stringify(name)}));input.files=files.files;input.dispatchEvent(new Event('change'));})()`
        ),
      emptied = id => until(`document.getElementById('${id}').value===''`),
      failure = words =>
        until(
          `document.getElementById('status').classList.contains('error')&&${textIn('status')}.includes(${JSON.stringify(words)})`
        ),
      load = async () => {
        await cdp('Page.navigate', { url: `${base}/workbench.html?tab=1` });
        // The version is shown once the window has started; its first messages come before that.
        await until(
          `document.querySelectorAll('.lesson-item').length>0&&!!document.getElementById('appVersion').textContent`
        );
        await evaluate(
          `(()=>{window.__blobs=[];const make=URL.createObjectURL;URL.createObjectURL=blob=>{window.__blobs.push(blob);return make.call(URL,blob);};})()`
        );
      },
      open = async title => {
        await evaluate(
          `[...document.querySelectorAll('.lesson-item')].find(b=>b.textContent.includes(${JSON.stringify(title)})).click()`
        );
        await until(`${textIn('status')}.startsWith('Lesson opened')`);
        await until(`${textIn('activeTitle')}===${JSON.stringify(title)}`);
      };
    await page(
      `const kept={};for(const key of ['settings','profiles','journey','course-labels','engine-state'])kept[key]=await db.get(key);await db.put('smoke-kept',{records:kept,local:localStorage.getItem('__chromeLocal'),ids:(await db.sessions(true)).map(s=>s.id)});
      const c=document.createElement('canvas');c.width=16;c.height=9;const jpeg=await new Promise(r=>c.toBlob(r,'image/jpeg'));
      const lesson=(id,title,over)=>({id,identity:'youtube:'+id,lessonId:id,courseId:'smoke-library',course:'Smoke library course',lesson:title,module:'',order:1,platform:'youtube',url:'https://www.youtube.com/watch?v='+id,duration:600,lastSeconds:30,cues:[{id:'q1',start:300,end:310,text:'The idea explained.',source:'fixture captions'}],processedCueIds:['q1'],frames:[],events:[],personalNotes:'',subject:'Smoke library',created:new Date().toISOString(),result:null,...over}),
        notes=(id,summary,over)=>({sessionId:id,summary,sections:[{id:'s1',seconds:300,heading:'The idea',body:'- A point.',evidenceIds:['q1']}],screenshots:[],questions:['Why does it hold?'],uncertainties:[],terms:[{term:'Idea',definition:'What the lesson is about.'}],...over});
      await db.saveSession(lesson('lib-a','Library lecture one',{duration:120,frames:[{id:'frame-lib',seconds:305,capturedAt:0,reason:'Visual change candidate',blob:jpeg}],result:notes('lib-a','The first lecture.',{screenshots:[{id:'frame-lib',caption:'A slide',sectionId:'s1'}]})}));
      await db.saveSession(lesson('lib-b','Library lecture two',{order:2,personalNotes:'First thoughts',userEditedSectionIds:['s1'],userEditedSummary:true,result:notes('lib-b','The earlier version.')}));
      await db.saveSession(lesson('lib-c','Library lecture three',{order:3,subject:'Smoke review',personalNotes:'Only thoughts'}));
      const job=(id,kind,payload)=>db.saveJob({id,kind,sessionId:'lib-a',payload,state:'queued',attempts:0,nextAt:Date.now()+9e8,created:Date.now()});
      await job('save:lib-a','save',{});await job('organize:youtube:smoke-library','organize',{courseKey:'youtube:smoke-library'});await job('redraft:run:1','generate',{input:{},redraft:{run:'run',call:1}});`
    );
    await load();
    // Backup, Verify and Restore. The first lesson's section starts after its stored length, and
    // three tasks wait on it.
    const total = await page(`return (await db.sessions(true)).length;`);
    await press('openJourney');
    await press('openRecovery');
    await until(`document.getElementById('recoveryDialog').open`);
    await press('backupLibrary');
    await until(`${textIn('backupStatus')}.startsWith('Backup verified and downloaded')`);
    assert.match(
      await evaluate(textIn('backupStatus')),
      new RegExp(`downloaded: ${total} lessons in 1 part\\(s\\)\\..*when ready\\.$`),
      'Every lesson is in the backup, and none is damaged'
    );
    assert.match(
      await evaluate(`window.__testDownloads.at(-1)`),
      /^lectrail-\d{4}-\d\d-\d\d-part-1\.lectrail$/
    );
    // A wrong file first, then the backup under the same name.
    await choose('backupFile', 'library.lectrail', `'not a backup'`);
    await until(`${textIn('backupStatus')}==='Unsupported Lectrail backup.'`);
    assert.equal(await evaluate(`document.getElementById('restoreBackup').hidden`), true);
    await emptied('backupFile');
    await choose('backupFile', 'library.lectrail', `window.__blobs.at(-1)`);
    await until(`${textIn('backupStatus')}.startsWith('Verified backup from')`);
    assert.ok((await evaluate(textIn('backupStatus'))).includes(`: ${total} lessons.`));
    await emptied('backupFile');
    await page(
      `await db.patchSession('lib-a',{deletedAt:new Date().toISOString()});await db.deleteLessonsForever(['lib-a']);`
    );
    assert.equal(await page(`return (await db.jobs()).some(j=>j.sessionId==='lib-a');`), false);
    await press('restoreBackup');
    await until(
      `${textIn('backupStatus')}.startsWith('1 lessons restored; ${total - 1} existing lessons preserved')`
    );
    assert.deepEqual(
      await page(
        `const s=await db.get('session:lib-a');return {sections:s.result.sections.length,duration:s.duration,image:s.frames[0].blob.size>0,jobs:(await db.jobs()).filter(j=>j.sessionId==='lib-a').map(j=>[j.kind,j.state]).sort(),listed:document.getElementById('sessionList').textContent.includes('Library lecture one')};`
      ),
      {
        sections: 1,
        duration: 120,
        image: true,
        jobs: [
          ['organize', 'blocked'],
          ['save', 'blocked']
        ],
        listed: true
      },
      'The deleted lesson is back whole; its tasks wait for Retry, without the Redraft’s'
    );
    assert.equal(await evaluate(`document.getElementById('restoreBackup').hidden`), true);
    await evaluate(`document.querySelector('[data-close=recoveryDialog]').click()`);
    // Trash: the button that moves a lesson there, and Restore lesson.
    await open('Library lecture three');
    const shown = `({count:${textIn('evidenceCount')},local:${textIn('localState')},transcript:${textIn('transcript')},coverage:${textIn('coverage')}})`;
    assert.match((await evaluate(shown)).transcript, /The idea explained/);
    await press('trashLesson');
    await until(`${textIn('status')}.startsWith('Lesson moved to Trash')`);
    assert.deepEqual(
      await evaluate(shown),
      {
        count: '0',
        local: 'No lesson saved yet',
        transcript: 'Caption or audio evidence will appear here.',
        coverage: 'Coverage has not been measured yet.'
      },
      'Nothing of the lesson in the Trash is left on the page'
    );
    assert.doesNotMatch(await evaluate(textIn('vaultState')), /Saved|saved to/);
    const findable = `const found=(await db.searchIndex()).some(c=>c.sessionId==='lib-c');return {found,listed:document.getElementById('sessionList').textContent.includes('Library lecture three')};`;
    assert.deepEqual(await page(findable), { found: false, listed: false });
    await press('openRecovery');
    await until(`${textIn('trashList')}.includes('Library lecture three')`);
    await evaluate(
      `[...document.querySelectorAll('#trashList .journey-row')].find(r=>r.textContent.includes('Library lecture three')).querySelector('button').click()`
    );
    await until(`!${textIn('trashList')}.includes('Library lecture three')`);
    await until(`${textIn('sessionList')}.includes('Library lecture three')`);
    assert.deepEqual(await page(findable), { found: true, listed: true });
    await evaluate(`document.querySelector('[data-close=recoveryDialog]').click()`);
    // Restore this version, in History: the notes, your thoughts and the edited marks come back
    // together, and the version they replace is kept.
    await page(
      `const s=await db.get('session:lib-b',false);s.result={...s.result,summary:'The later version.'};s.userEditedSectionIds=[];s.userEditedSummary=false;await db.saveSession(s);await db.patchSession('lib-b',{personalNotes:'Second thoughts'});`
    );
    await open('Library lecture two');
    assert.equal(
      await evaluate(`document.getElementById('personalNotes').value`),
      'Second thoughts'
    );
    await press('openHistory');
    await until(`document.getElementById('historyDialog').open`);
    await evaluate(
      `(()=>{const row=[...document.querySelectorAll('#historyList details')].find(d=>d.textContent.includes('The earlier version.'));row.open=true;row.querySelector('button').click();})()`
    );
    await until(`${textIn('status')}.startsWith('Earlier notes restored')`);
    assert.deepEqual(
      await page(
        `const s=await db.get('session:lib-b',false),kept=(await db.allRecords('records','revision:lib-b:')).map(([,v])=>[v.result?.summary,v.personalNotes]);return {summary:s.result.summary,thoughts:s.personalNotes,edited:s.userEditedSectionIds,editedSummary:s.userEditedSummary,box:document.getElementById('personalNotes').value,shown:document.getElementById('preview').textContent.includes('The earlier version.'),undo:kept.some(([a,b])=>a==='The later version.'&&b==='Second thoughts'),open:document.getElementById('historyDialog').open};`
      ),
      {
        summary: 'The earlier version.',
        thoughts: 'First thoughts',
        edited: ['s1'],
        editedSummary: true,
        box: 'First thoughts',
        shown: true,
        undo: true,
        open: false
      }
    );
    console.log(
      'Library buttons passed: a full backup downloaded, verified and restored (a deleted lesson back with its image, waiting tasks blocked, no Redraft task), a wrong file refused in plain words, a lesson out of Trash, and an earlier version restored from History with the replaced one kept.'
    );
    // Sources that can't be imported: each says why, and leaves no lesson and no file behind.
    const emptyPdf = pdf.replace(/\(Gradient[^)]*\) Tj/, m => ' '.repeat(m.length));
    assert.notEqual(emptyPdf, pdf);
    const refused = await page(
      `const {importSource}=await import('./library/imports.js'),count=async()=>[(await db.sessions(true)).length,(await db.allRecords('assets')).length],before=await count(),
        sized=(file,size)=>Object.defineProperty(file,'size',{value:size}),MB=1024*1024,
        table={none:null,empty:new File([],'a.txt'),blank:new File([' \\n\\n '],'a.md'),large:sized(new File(['x'],'a.mp4',{type:'video/mp4'}),150*MB+1),longText:sized(new File(['x'],'a.txt'),10*MB+1),longPage:sized(new File(['x'],'a.html'),10*MB+1),noText:new File([${JSON.stringify(emptyPdf)}],'scan.pdf',{type:'application/pdf'}),unknown:new File(['x'],'a.zip',{type:'application/zip'})},out={};
      for(const [name,file] of Object.entries(table)){try{await importSource(file,{course:'Refused',subject:''});out[name]='accepted';}catch(error){out[name]=error.message;}}
      try{await importSource(new File(['x'],'a.txt'),{course:'Refused',subject:'',url:'file:///etc/hosts'});out.address='accepted';}catch(error){out.address=error.message;}
      const after=await count();return {out,left:after.map((n,i)=>n-before[i])};`
    );
    assert.deepEqual(refused, {
      out: {
        none: 'Choose a source file with content.',
        empty: 'Choose a source file with content.',
        blank: 'No readable text was found in this source.',
        large:
          'Choose a file smaller than 150 MB. Larger videos can be played on a supported website.',
        longText: 'Text and HTML sources must be under 10 MB.',
        longPage: 'Text and HTML sources must be under 10 MB.',
        noText:
          'This PDF has no extractable text. Use OCR on the file, then import the text-enabled PDF.',
        unknown: 'Choose a PDF, text, Markdown, HTML, or supported video file.',
        address: 'Use an HTTP or HTTPS source URL.'
      },
      left: [0, 0]
    });
    // Markdown and plain text become passages of their own.
    const accepted = await page(
      `const {importSource}=await import('./library/imports.js'),out=[];for(const name of ['a.md','a.txt']){const s=await importSource(new File(['# One\\n\\nFirst passage.\\n\\nSecond passage.'],name),{course:'Accepted',subject:''});out.push([s.sourceKind,s.cues.map(c=>c.text)]);}return out;`
    );
    const passages = ['# One', 'First passage.', 'Second passage.'];
    assert.deepEqual(accepted, [
      ['text', passages],
      ['text', passages]
    ]);
    console.log('Import limits passed: nine sources refused, each with its reason, nothing left.');
    // Exports from the page: a subject twice (the second lists what changed), Anki, and a course
    // as a printable page with its image.
    await load();
    const downloads = () => evaluate(`window.__testDownloads.splice(0)`),
      blobText = at => evaluate(`window.__blobs.at(${at}).text()`);
    await press('openJourney');
    await press('openPack');
    await until(`document.getElementById('packDialog').open`);
    const exportSubject = async (format, words) => {
      await evaluate(
        `document.getElementById('packSubject').value='Smoke library';document.getElementById('packFormat').value=${JSON.stringify(format)};document.getElementById('exportSubject').click()`
      );
      await until(`${textIn('packSummary')}.includes(${JSON.stringify(words)})`);
    };
    await exportSubject('markdown', 'Exported 2 lessons. 2 added, 0 changed, 0 removed');
    assert.deepEqual(await downloads(), [
      'Smoke library-part-1.md',
      'Smoke library-revisions.json'
    ]);
    assert.match(await blobText(-2), /The first lecture\.[\s\S]*The earlier version\./);
    await page(`await db.patchSession('lib-b',{personalNotes:'Third thoughts'});`);
    await exportSubject('html', 'Exported 2 lessons. 0 added, 1 changed, 0 removed');
    assert.deepEqual(await downloads(), [
      'Smoke library-part-1.html',
      'Smoke library-revisions.json'
    ]);
    assert.match(await blobText(-2), /Third thoughts/);
    assert.deepEqual(
      JSON.parse(await blobText(-1)).changed,
      ['lib-b'],
      'The manifest names the lesson that changed'
    );
    await evaluate(`document.querySelector('[data-close=packDialog]').click()`);
    await open('Library lecture one');
    await press('exportAnki');
    await until(`${textIn('ankiStatus')}.includes('cards downloaded')`);
    assert.deepEqual(await downloads(), ['Smoke library course - Anki flashcards.txt']);
    assert.match(await blobText(-1), /What the lesson is about\./);
    await press('exportCourse');
    await until(`document.getElementById('exportDialog').open`);
    await evaluate(
      `document.getElementById('exportChoice').value='html';document.getElementById('confirmExport').click()`
    );
    await until(`${textIn('status')}.startsWith('Exported 3 lessons in 1 part(s)')`);
    assert.deepEqual(await downloads(), [
      'Smoke library course-manifest.json',
      'Smoke library course.html'
    ]);
    assert.match(await blobText(-1), /<img src="data:image\/jpeg;base64,/);
    // A review question of the learner's own: Again brings it back in ten minutes, Easy in four
    // days, and its time outlives a reload.
    const reviewOnly = async () => {
      await evaluate(
        `(()=>{const s=document.getElementById('subjectFilter');s.value='Smoke review';s.dispatchEvent(new Event('change'));})()`
      );
      await until(`${textIn('libraryCount')}==='1 lesson'`);
    };
    await page(`await db.put('journey',{...(await db.get('journey')),reviewEnabled:true});`);
    await open('Library lecture three');
    await reviewOnly();
    await press('tab-study');
    await evaluate(
      `document.getElementById('reviewQuestion').value='What did I conclude?';document.getElementById('reviewAnswer').value='That it holds.';document.getElementById('customReview').requestSubmit()`
    );
    const asked = `document.querySelector('#reviewCard h3')?.textContent==='What did I conclude?'`,
      rate = label =>
        evaluate(
          `[...document.querySelectorAll('#reviewCard button')].find(b=>b.textContent===${JSON.stringify(label)}).click()`
        ),
      card = () => page(`return (await db.get('review:lib-c:custom'))[0];`);
    await until(asked);
    await rate('Again');
    await until(`${textIn('reviewSummary')}.startsWith('0 due of 1 cards')`);
    const again = await card();
    assert.deepEqual([again.grade, again.interval], ['again', 0]);
    assert.equal(again.due - again.reviewed, 600000, 'Again: ten minutes');
    // Ten minutes later.
    await page(
      `const key='review:lib-c:custom',items=await db.get(key);items[0].due-=600001;await db.put(key,items);`
    );
    await press('tab-study');
    await until(asked);
    await rate('Easy');
    await until(`${textIn('reviewSummary')}.startsWith('0 due of 1 cards')`);
    const easy = await card();
    assert.deepEqual([easy.grade, easy.interval, easy.repetitions], ['easy', 4, 2]);
    await load();
    await reviewOnly();
    await press('tab-study');
    await until(`${textIn('reviewSummary')}.startsWith('0 due of 1 cards')`);
    assert.equal(
      (await card()).due,
      easy.reviewed + 4 * 86400000,
      'Easy: four days, also reloaded'
    );
    console.log(
      'Exports and review passed: a subject pack twice with its changes, Anki cards, a printable course with its image, and a review question of your own rated Again and Easy.'
    );
    // Preferences files. While a lesson records, a file that isn't preferences is refused in plain
    // words, changes nothing and pauses nothing; the same file name then works.
    await page(
      `const {settingsFrom}=await import('./notes/core.js');await db.put('settings',settingsFrom({...(await db.get('settings')),language:'Arabic'}));await db.put('engine-state',{running:true,sessionId:'lib-b',tabId:1,message:'Fixture recording'});`
    );
    await load();
    await until(`${textIn('pause')}==='Pause recording'`);
    const settingsNow = () => page(`return db.get('settings');`),
      mine = await settingsNow(),
      paused = () => evaluate(`(window.__engineLog||[]).some(m=>m.command==='pause')`);
    for (const content of ['{"course":"C","lessons":3}', '[]', '5', 'no JSON']) {
      await evaluate(`document.getElementById('status').textContent=''`);
      await choose('importSettings', 'settings.json', JSON.stringify(content));
      await failure('This file does not hold Lectrail preferences, so nothing was changed.');
      await emptied('importSettings');
      assert.deepEqual(await settingsNow(), mine, content);
    }
    assert.equal(await paused(), false, 'A refused file never pauses the recording');
    assert.equal(await page(`return (await db.get('engine-state')).running;`), true);
    // A pattern with a field that doesn't exist: refused from a file and in the form.
    const wrongPattern = { ...mine, folderPattern: '{category}/{title}' };
    await choose('importSettings', 'settings.json', JSON.stringify(JSON.stringify(wrongPattern)));
    await failure('patterns have no field {title}. Use only these: {category}, {course},');
    await press('openSettings');
    await evaluate(
      `document.querySelector('[name=folderPattern]').value='{category}/{title}';document.getElementById('settings').requestSubmit()`
    );
    await failure('Nothing was saved. Folder and file name patterns have no field {title}.');
    assert.deepEqual(await settingsNow(), mine);
    await evaluate(
      `document.querySelector('[name=folderPattern]').value=${JSON.stringify(mine.folderPattern)};document.querySelector('[data-close=preferencesDialog]').click()`
    );
    // A real export, with the pause it needs.
    await choose(
      'importSettings',
      'settings.json',
      JSON.stringify(JSON.stringify({ ...mine, language: 'French' }))
    );
    await until(`${textIn('status')}.startsWith('Preferences imported')`);
    assert.equal(await paused(), true);
    assert.deepEqual(await settingsNow(), { ...mine, language: 'French' });
    // One stored before that check reads as the default, and the window still opens.
    await page(`await db.put('settings',${JSON.stringify(wrongPattern)});`);
    await load();
    assert.equal(
      await evaluate(`document.querySelector('[name=folderPattern]').value`),
      '{category}/{course}'
    );
    // An outline and a transcript refused, then corrected under the same name.
    await open('Library lecture two');
    await choose('importOutline', 'outline.json', `'[null]'`);
    await failure('Use a JSON list of lesson entries from this platform.');
    await emptied('importOutline');
    await choose(
      'importOutline',
      'outline.json',
      JSON.stringify('[{"title":"One","url":"https://www.youtube.com/watch?v=lib-a"}]')
    );
    await until(`${textIn('status')}.startsWith('Course outline imported')`);
    await choose('captions', 'lecture.vtt', `'WEBVTT'`);
    await failure('No timed captions found.');
    await emptied('captions');
    const corrected = JSON.stringify(
        'WEBVTT\n\n00:01:00.000 --> 00:01:05.000\nA corrected caption.\n'
      ),
      captions = () =>
        page(`return (await db.get('session:lib-b',false)).cues.map(cue=>cue.text);`),
      before = await captions();
    // Nothing is imported while the recorder holds a copy that would undo it later.
    await evaluate(`window.__heldLesson='lib-b'`);
    await choose('captions', 'lecture.vtt', corrected);
    await failure('Storage is full. Fixture.');
    assert.deepEqual(await captions(), before);
    await evaluate(`window.__heldLesson=''`);
    await emptied('captions');
    // Imported while recording: that pauses it, and the recorder's own line, read with the next
    // refresh (every 1.2 s), doesn't take the place of what was done.
    await page(
      `await db.put('engine-state',{running:true,sessionId:'lib-b',tabId:1,message:'Fixture recording'});`
    );
    await until(`${textIn('pause')}==='Pause recording'`);
    await choose('captions', 'lecture.vtt', corrected);
    await until(`${textIn('status')}.startsWith('Timed transcript added')`);
    await new Promise(resolve => setTimeout(resolve, 1400));
    assert.match(await evaluate(textIn('status')), /^Timed transcript added/);
    assert.equal(await page(`return (await db.get('engine-state')).running;`), false);
    assert.deepEqual((await captions()).sort(), [...before, 'A corrected caption.'].sort());
    // Use inherited preferences forgets the course's preferences, and keeps its names and that the
    // AI was already asked for them (a second suggestion would be paid for again).
    await page(
      `const p=(await db.get('profiles'))||{};await db.put('profiles',{...p,courses:{...p.courses,'youtube:smoke-library':{subject:'Smoke library',learningPath:'',organizeAsked:7,template:'programming',noteMode:'off'}}});`
    );
    await open('Library lecture one');
    await evaluate(
      `(()=>{document.getElementById('tab-course').click();const scope=document.getElementById('profileScope');scope.value='course';scope.dispatchEvent(new Event('change'));})()`
    );
    await until(`document.getElementById('profileTemplate').value==='programming'`);
    await press('resetProfile');
    await until(`document.getElementById('profileTemplate').value===''`);
    assert.deepEqual(
      await page(`return (await db.get('profiles')).courses['youtube:smoke-library'];`),
      { subject: 'Smoke library', learningPath: '', organizeAsked: 7 }
    );
    // Start needs a key only when the course writes AI notes. No key is saved here.
    const startIn = async (noteMode, courseMode) => {
      await page(
        `const {settingsFrom}=await import('./notes/core.js'),p=(await db.get('profiles'))||{};localStorage.setItem('__chromeLocal','{}');await db.put('settings',settingsFrom({...(await db.get('settings')),provider:'claude',noteMode:${JSON.stringify(noteMode)}}));await db.put('profiles',{...p,courses:{...p.courses,'youtube:lib-start':{noteMode:${JSON.stringify(courseMode)}}}});await db.put('engine-state',{running:false,message:''});`
      );
      await load();
      await evaluate(
        `Object.assign(window.__fixtureSample,{url:'https://www.youtube.com/watch?v=lib-start&list=lib-start',courseId:'lib-start',course:'Start check course',lesson:'Start check lecture'});document.getElementById('detect').click()`
      );
      await until(`${textIn('activeTitle')}==='Start check lecture'`);
      await until(`!document.getElementById('start').disabled`);
      await press('start');
    };
    await startIn('off', 'realtime');
    await failure('No Claude key is saved.');
    assert.equal(await evaluate(`document.getElementById('preferencesDialog').open`), true);
    assert.equal(await page(`return (await db.get('engine-state')).running;`), false);
    await startIn('realtime', 'off');
    await until(`${textIn('status')}.startsWith('Lesson recording started')`);
    assert.equal(await page(`return (await db.get('engine-state')).running;`), true);
    // A video recorded in a playlist and opened on its own: the lesson already there goes on, and a
    // second one is made only by choosing Start.
    const recordingIs = on =>
        until(
          `(async()=>(await (await import('./library/db.js')).get('engine-state'))?.running===${on})()`
        ),
      pauseNow = async () => {
        await until(`document.getElementById('pause').textContent==='Pause recording'`);
        await press('pause');
        await recordingIs(false);
        await until(`document.getElementById('pause').textContent==='Resume recording'`);
      },
      inList = {
        url: 'https://www.youtube.com/watch?v=both&list=both-list&index=7',
        courseId: 'both-list',
        course: 'Both playlist',
        lesson: 'Both video',
        sectionNumber: 1,
        lectureNumber: 7,
        lectureInSection: 7
      },
      alone = {
        url: 'https://www.youtube.com/watch?v=both',
        courseId: 'both',
        course: 'Both video',
        lesson: 'Both video',
        sectionNumber: 1,
        lectureNumber: 1,
        lectureInSection: 1
      },
      show = value =>
        evaluate(
          `Object.assign(window.__fixtureSample,${JSON.stringify(value)});document.getElementById('detect').click()`
        ),
      saved = (courses = ['both-list', 'both']) =>
        page(
          `const all=(await db.sessions()).filter(s=>${JSON.stringify(courses)}.includes(s.courseId));return Promise.all(all.map(async s=>{const l=await db.get('session:'+s.id,false);return [l.courseId,l.course,l.order,l.sectionNumber??null];}));`
        ),
      offer = `document.querySelector('[data-notice="elsewhere"]')`;
    await recordingIs(true);
    await pauseNow();
    await page(
      `const {settingsFrom}=await import('./notes/core.js');await db.put('settings',settingsFrom({...(await db.get('settings')),noteMode:'off'}));await db.put('engine-state',{running:false,message:''});`
    );
    await load();
    await show(inList);
    await until(
      `${textIn('activeTitle')}==='Both video'&&!document.getElementById('start').disabled`
    );
    assert.equal(await evaluate(`!!${offer}`), false);
    await press('start');
    await recordingIs(true);
    await pauseNow();
    const [first] = await saved();
    assert.deepEqual(first.slice(0, 3), ['both-list', 'Both playlist', 7]);
    // Still open when the page changes to the video on its own.
    await show(alone);
    await until(`${textIn('status')}.startsWith('Lesson connected')`);
    assert.deepEqual(
      await evaluate(
        `[document.getElementById('course').value,document.getElementById('order').value,document.getElementById('pause').textContent,!!${offer}]`
      ),
      ['Both playlist', '7', 'Resume recording', false]
    );
    await press('pause');
    await recordingIs(true);
    await pauseNow();
    assert.deepEqual(await saved(), [first], 'the same lesson, in its own course');
    assert.equal(await page(`return (await db.get('course-labels'))['youtube:both']??null;`), null);
    // Nothing open: the lesson is offered, and opened it goes on.
    await page(`await db.put('engine-state',{running:false,message:''});`);
    await load();
    await show(alone);
    await until(`!!${offer}`);
    assert.equal(
      await evaluate(`${offer}.querySelector('p').textContent`),
      'You already have this video: “Both video”, in “Both playlist”. Open it to go on there, or choose Start learning to make a new lesson of it here.'
    );
    await evaluate(`${offer}.querySelector('button').click()`);
    await until(`document.getElementById('pause').textContent==='Resume recording'&&!${offer}`);
    await press('pause');
    await recordingIs(true);
    await pauseNow();
    assert.deepEqual(await saved(), [first]);
    // Start instead: a second lesson, and the offer goes.
    await page(`await db.put('engine-state',{running:false,message:''});`);
    await load();
    await show(alone);
    await until(`!!${offer}`);
    await press('start');
    await recordingIs(true);
    await until(`!${offer}`);
    await pauseNow();
    assert.deepEqual((await saved()).map(l => l[0]).sort(), ['both', 'both-list']);
    // Another site: a lesson saved with a time in its address goes on at the plain one.
    await page(
      `await db.saveSession({id:'web-old',identity:'web:https://academy.test/watch?lesson=7&t=90',lessonId:'web-old-hash',courseId:'academy.test',course:'Academy',lesson:'Lesson seven',module:'',order:2,platform:'web',url:'https://academy.test/watch?lesson=7&t=90',duration:600,cues:[],frames:[],events:[],result:null,personalNotes:'',created:new Date().toISOString()});await db.put('engine-state',{running:false,message:''});`
    );
    await load();
    await show({
      ...alone,
      platform: 'web',
      url: 'https://academy.test/watch?lesson=7&t=300&utm_source=mail',
      courseId: 'academy.test',
      course: 'Academy',
      lesson: 'Lesson seven',
      duration: 600
    });
    await until(`document.getElementById('order').value==='2'`);
    await press('start');
    await recordingIs(true);
    await pauseNow();
    assert.equal((await saved(['academy.test'])).length, 1, 'no second lesson');
    await evaluate(`Object.assign(window.__fixtureSample,{platform:'youtube',duration:180})`);
    // Everything back as it was.
    await page(
      `const {records,local,ids}=await db.get('smoke-kept'),added=(await db.sessions(true)).map(s=>s.id).filter(id=>!ids.includes(id));
      await db.put('engine-state',{running:false});for(const id of added)await db.patchSession(id,{deletedAt:new Date().toISOString()});await db.deleteLessonsForever(added);
      for(const [key,value] of Object.entries(records))if(value===undefined)await db.remove(key);else await db.put(key,value);
      for(const key of ['smoke-kept','last-backup','pack:Smoke library','outline:youtube:smoke-library',...added.map(id=>db.DELETED_PREFIX+id)])await db.remove(key);
      if(local===null)localStorage.removeItem('__chromeLocal');else localStorage.setItem('__chromeLocal',local);`
    );
    await cdp('Page.navigate', { url: `${base}/workbench.html?tab=1` });
    await until(`document.querySelectorAll('.lesson-item').length>0`);
    console.log(
      'Preferences files and start passed: files that are not preferences and unknown pattern fields refused with recording on, a real export imported, a stored bad pattern read as the default, files chosen again after an error, a reset profile still asked, Start checking the key for the course’s own note mode, a video already saved in a playlist offered and gone on with when opened on its own, and a lesson saved with a time in its address found again.'
    );
  }
  // The docked side panel at its 360 px design width: one sticky row (pause,
  // screenshot, snip, the time, More) with the notes right under it; More holds the other lesson
  // controls and closes with Escape; the next update's line; a failed task as a banner on Notes
  // with Retry, a held one with Review; Copy on a section; Code only; Jump to latest.
  {
    const beforeDocked = await evaluate('location.href'),
      dockedState = await evaluate(
        `(async()=>(await (await import('./library/db.js')).get('engine-state')))()`
      ),
      lessonId = 'docked-fixture-lesson',
      L = JSON.stringify(lessonId);
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');const body=i=>'- Point one of part '+i+'.\\n- Point two.\\n\\n\`\`\`python\\nw = w - lr * grad  # '+i+'\\n\`\`\`';const section=i=>({id:'part'+i,seconds:i*30,heading:'Part '+i,body:body(i),evidenceIds:['d1']});
      await db.saveSession({id:${L},identity:'youtube:docked-fixture',lessonId:'docked-lesson',courseId:'docked-course',course:'Docked fixture course',lesson:'Docked fixture lecture',module:'',order:1,platform:'youtube',url:'https://www.youtube.com/watch?v=docked&list=docked-course',duration:600,lastSeconds:150,playClock:150000,cues:[{id:'d1',start:10,end:25,text:'Gradient descent moves against the gradient.',source:'fixture captions'},{id:'d2',start:130,end:145,text:'The learning rate sets the step.',source:'fixture captions'}],processedCueIds:['d1'],frames:[],events:[],personalNotes:'',created:new Date().toISOString(),result:{sessionId:${L},summary:'A docked fixture summary.',sections:[1,2,3,4].map(section),terms:[],questions:[],uncertainties:[],screenshots:[]}});
      await db.put('engine-state',{...(await db.get('engine-state')),running:true,sessionId:${L},tabId:1});})()`
    );
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: 360,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false
    });
    await cdp('Page.navigate', { url: `${base}/workbench.html?tab=1&docked=1` });
    await until(
      `document.body?.classList.contains('docked') && document.querySelectorAll('#preview .note-section').length === 4`
    );
    const row = await evaluate(
      `(()=>{const ids=['pause','manual','snip','time','moreControls'],rects=ids.map(id=>document.getElementById(id).getBoundingClientRect());return {shown:ids.map(id=>document.getElementById(id).getClientRects().length>0),centers:rects.map(r=>Math.round(r.top+r.height/2)),right:Math.max(...rects.map(r=>r.right)),labels:['pause','manual','snip'].map(id=>[document.getElementById(id).textContent,document.getElementById(id).getAttribute('aria-label')]),notes:Math.round(document.getElementById('preview').getBoundingClientRect().top),width:innerWidth,scroll:document.documentElement.scrollWidth,tabs:(t=>t.scrollWidth-t.clientWidth)(document.querySelector('.view-tabs'))}})()`
    );
    assert.ok(row.tabs <= 0, `All four tabs show whole (${row.tabs} px over)`);
    assert.deepEqual(row.shown, [true, true, true, true, true], 'Every control of the row shows');
    assert.ok(
      Math.max(...row.centers) - Math.min(...row.centers) <= 4,
      `Pause, screenshot, snip, the time and More share one row (${JSON.stringify(row)})`
    );
    assert.ok(row.right <= row.width && row.scroll <= row.width, `The row fits 360 px`);
    assert.deepEqual(row.labels, [
      ['Pause', 'Pause recording'],
      ['Screenshot', 'Capture screenshot'],
      ['Snip', 'Snip region']
    ]);
    assert.ok(row.notes < 600, `The notes start near the top (${row.notes} px)`);
    await evaluate(`scrollTo(0, 900)`);
    const stuck = await evaluate(
      `(()=>{const c=document.querySelector('.lesson-control').getBoundingClientRect(),p=document.getElementById('pause').getBoundingClientRect();return {top:Math.round(c.top),pause:Math.round(p.top),y:scrollY};})()`
    );
    assert.ok(
      stuck.y > 300 && stuck.top === 0 && stuck.pause >= 0 && stuck.pause < 60,
      `The row stays at the top while the notes scroll (${JSON.stringify(stuck)})`
    );
    await evaluate(`scrollTo(0, 0)`);
    // More: the other lesson controls, in place; Escape closes it and returns to More.
    const moreState = () =>
      evaluate(
        `({expanded:document.getElementById('moreControls').getAttribute('aria-expanded'),shown:getComputedStyle(document.getElementById('moreMenu')).display!=='none',inside:['generate','editNotes','downloadNote','saveVault','redraftNotes','lessonDetails','captureHint','detect'].every(id=>document.getElementById('moreMenu').contains(document.getElementById(id))),focus:document.activeElement?.id})`
      );
    assert.deepEqual(
      { ...(await moreState()), focus: '' },
      { expanded: 'false', shown: false, inside: true, focus: '' }
    );
    await evaluate(`document.getElementById('moreControls').click()`);
    assert.equal((await moreState()).shown, true);
    assert.equal((await moreState()).expanded, 'true');
    await evaluate(
      `document.getElementById('editNotes').focus();document.getElementById('editNotes').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`
    );
    assert.deepEqual(await moreState(), {
      expanded: 'false',
      shown: false,
      inside: true,
      focus: 'moreControls'
    });
    // Signs of life: 15 s of new speech of the 45 the Real-time trigger needs.
    await until(
      `document.getElementById('nextUpdate').textContent === 'Next update after about 30 s of speech' && !document.getElementById('liveLine').hidden`
    );
    // A failed task becomes a banner with Retry; a held one with Review.
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');await db.saveJob({id:'docked-failed',sessionId:${L},kind:'generate',state:'blocked',error:'Claude stopped the answer at the output limit',attempts:2,created:Date.now(),nextAt:0,payload:{input:{lesson:'Docked fixture lecture'}}});})()`
    );
    await until(
      `!document.getElementById('taskBanner').hidden && !document.getElementById('taskRetry').hidden && document.getElementById('taskReview').hidden`
    );
    const banner = await evaluate(
      `(()=>{const b=document.getElementById('taskBanner').getBoundingClientRect();return {title:document.getElementById('taskBannerTitle').textContent,text:document.getElementById('taskBannerText').textContent,right:b.right,scroll:document.documentElement.scrollWidth,width:innerWidth};})()`
    );
    assert.equal(banner.title, 'Notes need attention.');
    assert.equal(
      banner.text,
      'A note update failed: Claude stopped the answer at the output limit. Choose Retry to run it again.'
    );
    assert.ok(banner.right <= banner.width && banner.scroll <= banner.width, 'The banner fits');
    await evaluate(`window.__engineLog=[];document.getElementById('taskRetry').click()`);
    await until(`(window.__engineLog||[]).some(e=>e.command==='retry')`);
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');await db.updateJob('docked-failed',j=>({...j,state:'review'}));})()`
    );
    await until(
      `document.getElementById('taskBannerTitle').textContent === 'A note update waits for your review.' && !document.getElementById('taskReview').hidden && document.getElementById('taskRetry').hidden`
    );
    await evaluate(
      `(async()=>{await (await import('./library/db.js')).deleteJob('docked-failed');})()`
    );
    await until(`document.getElementById('taskBanner').hidden`);
    // Copy on a section: plain Markdown.
    await evaluate(
      `window.__copied=[];Object.defineProperty(navigator,'clipboard',{value:{writeText:async t=>{window.__copied.push(t)}},configurable:true});document.querySelector('#preview .note-section .section-copy').click()`
    );
    await until(`window.__copied.length === 1`);
    assert.equal(
      await evaluate(`window.__copied[0]`),
      '### Part 1 [0:30]\n\n- Point one of part 1.\n- Point two.\n\n```python\nw = w - lr * grad  # 1\n```\n'
    );
    assert.equal(
      await evaluate(
        `document.querySelector('#preview .note-section .section-copy').getAttribute('aria-label')`
      ),
      'Copy section: Part 1'
    );
    // Code only: the code of each section with its heading, then everything again.
    await evaluate(`document.getElementById('codeOnly').click()`);
    assert.deepEqual(
      await evaluate(
        `(()=>{const shown=e=>!!e&&e.getClientRects().length>0;return {pressed:document.getElementById('codeOnly').getAttribute('aria-pressed'),summary:shown(document.querySelector('#preview .note-summary')),code:shown(document.querySelector('#preview pre')),bullet:shown(document.querySelector('#preview .note-section li')),heading:shown(document.querySelector('#preview .note-section h3'))};})()`
      ),
      { pressed: 'true', summary: false, code: true, bullet: false, heading: true }
    );
    await evaluate(`document.getElementById('codeOnly').click()`);
    assert.equal(
      await evaluate(`!!document.querySelector('#preview .note-summary').getClientRects().length`),
      true
    );
    // Jump to latest: a newer section arrives while the learner reads the top; it doesn't move the
    // page.
    await evaluate(`scrollTo(0, 0)`);
    await evaluate(
      `(async()=>{const db=await import('./library/db.js'),s=await db.get('session:'+${L},false);s.result.sections.push({id:'part5',seconds:300,heading:'Part 5',body:'- The newest part.',evidenceIds:['d2']});await db.saveSession(s);})()`
    );
    await until(
      `document.querySelectorAll('#preview .note-section').length === 5 && !document.getElementById('jumpLatest').hidden`
    );
    assert.equal(await evaluate(`scrollY`), 0, 'A new section never moves the page you read');
    await evaluate(`document.getElementById('jumpLatest').click()`);
    await until(
      `(()=>{const last=[...document.querySelectorAll('#preview .note-section')].at(-1),r=last.getBoundingClientRect();return document.getElementById('jumpLatest').hidden&&document.activeElement===last&&r.top<innerHeight&&r.bottom>0;})()`
    );
    // The longest labels fit the row: Resume, and an hour on the clock.
    const longest = await evaluate(
      `(()=>{const p=document.getElementById('pause'),s=document.getElementById('start'),t=document.getElementById('time'),was=[p.textContent,p.hidden,s.hidden,t.textContent];p.textContent='Resume';p.hidden=false;s.hidden=true;t.textContent='1:02:03';const r=id=>document.getElementById(id).getBoundingClientRect(),out={gap:r('rowDot').left-r('snip').right,right:r('moreControls').right,width:innerWidth};[p.textContent,p.hidden,s.hidden,t.textContent]=was;return out;})()`
    );
    assert.ok(
      longest.gap >= 0 && longest.right <= 360,
      `The docked row fits: ${JSON.stringify(longest)}`
    );
    // Gemini Notebook without setup, upload off: Copy section source, where the
    // section's _notebook file is, and the optional steps, none done. The vault is a folder in this
    // page's own storage.
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');await db.put('vault-before',(await db.get('vault'))||null);await db.put('vault-id-before',await db.get('vault-id'));
      const vault=await(await navigator.storage.getDirectory()).getDirectoryHandle('docked-vault',{create:true});await db.put('vault',vault);await db.put('vault-id','docked-vault');
      const s=await db.get('session:'+${L},false);for(const x of s.result.sections){x.seconds=130;x.evidenceIds=['d2'];}await db.saveSession(Object.assign(s,{savedVaultId:'docked-vault',savedRoot:'Docked',savedPath:'Docked/01/01 Docked.md',savedNoteName:'01 Docked.md'}));})()`
    );
    await reload();
    await until(
      `document.body?.classList.contains('docked') && document.querySelectorAll('#preview .note-section').length === 5`
    );
    await evaluate(`document.getElementById('tab-course').click()`);
    const sourceButton = name =>
      `[...document.querySelectorAll('#uploadSections button')].find(b=>b.textContent===${JSON.stringify(name)})`;
    await until(`!!${sourceButton('Copy section source')}`);
    await evaluate(
      `window.__copied=[];Object.defineProperty(navigator,'clipboard',{value:{writeText:async t=>{window.__copied.push(t)}},configurable:true});${sourceButton('Copy section source')}.click()`
    );
    await until(`window.__copied.length === 1`);
    const copiedSource = await evaluate(`window.__copied[0]`);
    assert.match(copiedSource, /Docked fixture course/);
    assert.match(copiedSource, /Point one of part 1\./);
    await until(
      `/is copied\\. In Gemini Notebook/.test(document.getElementById('uploadStatus').textContent)`
    );
    const fileBox = `document.querySelector('#uploadSections .upload-file')`;
    await evaluate(`${sourceButton('Show the _notebook file')}.click()`);
    await until(`/Not in your vault yet/.test(${fileBox}.textContent)`);
    const filePath = await evaluate(`${fileBox}.querySelector('code').textContent`);
    assert.match(filePath, /^Docked\/_notebook\/\d\d .+\.md$/);
    // Written, it opens in Obsidian.
    await evaluate(
      `(async()=>{const root=await(await navigator.storage.getDirectory()).getDirectoryHandle('docked-vault');const dir=await(await root.getDirectoryHandle('Docked',{create:true})).getDirectoryHandle('_notebook',{create:true});const f=await dir.getFileHandle(${JSON.stringify(filePath.split('/').at(-1))},{create:true}),w=await f.createWritable();await w.write('x');await w.close();})()`
    );
    await evaluate(`${sourceButton('Show the _notebook file')}.click()`);
    await until(`${fileBox}.hidden`);
    await evaluate(`${sourceButton('Show the _notebook file')}.click()`);
    await until(`!${fileBox}.hidden && !!${fileBox}.querySelector('a')`);
    const noSetup = await evaluate(
      `(()=>({link:${fileBox}.querySelector('a').href,expanded:${sourceButton('Show the _notebook file')}.getAttribute('aria-expanded'),intro:document.getElementById('uploadIntro').hidden,notice:document.getElementById('uploadNotice').hidden,count:document.getElementById('uploadSetupCount').textContent,open:document.getElementById('uploadSetup').open,steps:[...document.querySelectorAll('#uploadSteps .check-step')].map(x=>x.dataset.done),upload:!!${sourceButton('Upload now')},scroll:document.documentElement.scrollWidth}))()`
    );
    assert.match(noSetup.link, /^obsidian:\/\/open\?vault=docked-vault&file=Docked%2F_notebook%2F/);
    assert.ok(noSetup.scroll <= 360, `The part fits 360 px (${noSetup.scroll})`);
    delete noSetup.link;
    delete noSetup.scroll;
    assert.deepEqual(noSetup, {
      expanded: 'true',
      intro: false,
      notice: true,
      count: '0 of 4 steps done',
      open: false,
      steps: ['false', 'false', 'false', 'false'],
      upload: false
    });
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');await db.put('vault',await db.get('vault-before'));await db.put('vault-id',await db.get('vault-id-before'));await db.put('vault-before',null);await db.put('vault-id-before',null);await(await navigator.storage.getDirectory()).removeEntry('docked-vault',{recursive:true});})()`
    );
    // Put the lesson, the recording state and the page back.
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');await db.put('engine-state',${JSON.stringify(dockedState)});await db.patchSession(${L},{deletedAt:new Date().toISOString()});await db.deleteLessonsForever([${L}]);})()`
    );
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false
    });
    await cdp('Page.navigate', { url: beforeDocked });
    await until(`!!document.getElementById('course')`);
    console.log(
      `Docked panel passed at 360 px: one sticky row (notes start at ${row.notes} px), More with Escape, the next update's line, the task banner with Retry and Review, Copy, Code only and Jump to latest; Copy section source and the _notebook file without Google setup.`
    );
  }
  // A lesson with one screenshot whose image is gone from local storage still opens whole: the
  // other image shows, the lost one says so with no Download, and the note buttons work.
  {
    const back = await evaluate('location.href'),
      L = JSON.stringify('missing-image-lesson');
    await evaluate(
      `(async()=>{const db=await import('./library/db.js'),state=await db.get('engine-state');const c=document.createElement('canvas');c.width=16;c.height=9;const jpeg=await new Promise(r=>c.toBlob(r,'image/jpeg'));const frame=(id,seconds)=>({id,seconds,capturedAt:0,reason:'Visual change',blob:jpeg});
      await db.saveSession({id:${L},identity:'youtube:missing-image',lessonId:'missing-image',courseId:'missing-image-course',course:'Missing image course',lesson:'Missing image lecture',module:'',order:1,platform:'youtube',url:'https://www.youtube.com/watch?v=missing',duration:600,lastSeconds:90,cues:[{id:'m1',start:10,end:25,text:'A slide with a chart.',source:'fixture captions'}],processedCueIds:['m1'],frames:[frame('frame-lost',12),frame('frame-kept',20)],events:[],personalNotes:'',created:new Date().toISOString(),result:{sessionId:${L},summary:'A lesson with a lost image.',sections:[{id:'s1',seconds:10,heading:'The chart',body:'- A chart.',evidenceIds:['m1']}],terms:[],questions:[],uncertainties:[],screenshots:[{id:'frame-lost',caption:'The lost chart',sectionId:'s1'},{id:'frame-kept',caption:'The kept chart',sectionId:'s1'}]}});
      const saved=await db.get('session:'+${L},false);await db.deleteAsset(saved.frames.find(f=>f.id==='frame-lost').assetKey);
      await db.put('engine-state-before-missing',state||null);await db.put('engine-state',{...state,running:true,sessionId:${L},tabId:1});})()`
    );
    await cdp('Page.navigate', { url: `${base}/workbench.html?tab=1` });
    await until(`document.querySelectorAll('#frames figure').length === 2`);
    await until(`!document.getElementById('saveVault').disabled`);
    assert.deepEqual(
      await evaluate(
        `(()=>{const cards=[...document.querySelectorAll('#frames figure')].map(f=>({image:!!f.querySelector('img'),text:f.querySelector('.image-missing')?.textContent||'',buttons:[...f.querySelectorAll('button')].map(b=>b.textContent),link:!!f.querySelector('figcaption a')}));return {cards,notes:[...document.querySelectorAll('#preview figure')].map(f=>f.querySelector('img')?'image':f.querySelector('.image-missing')?.textContent),disabled:['editNotes','downloadNote','saveVault'].filter(id=>document.getElementById(id).disabled),error:document.getElementById('status').classList.contains('error')};})()`
      ),
      {
        cards: [
          {
            image: false,
            text: 'Image unavailable.',
            buttons: ['Exclude candidate'],
            link: true
          },
          { image: true, text: '', buttons: ['Download', 'Exclude candidate'], link: true }
        ],
        notes: ['Image unavailable.', 'image'],
        disabled: [],
        error: false
      },
      'A lesson with one missing screenshot opens whole'
    );
    // Excluding the lost screenshot takes it out of the note, after the recorder saved its copy.
    await evaluate(`window.__engineLog=[];document.querySelector('#frames figure button').click()`);
    await until(
      `document.querySelector('#frames figure button')?.textContent==='Include candidate'&&document.querySelectorAll('#preview figure').length===1`
    );
    assert.ok(
      await evaluate(`window.__engineLog.some(m=>m.command==='save-held'&&m.sessionId===${L})`)
    );
    // Taken back in the moment the window opens during the recording, which pauses it: the lesson
    // stays open, though the tab beside the window plays another one.
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');await db.put('engine-state',{...(await db.get('engine-state')),running:true,sessionId:${L},tabId:1});})()`
    );
    await cdp('Page.navigate', { url: `${base}/workbench.html?tab=1&eager=1` });
    await until(
      `document.querySelector('#frames figure button')?.textContent==='Exclude candidate'&&document.querySelectorAll('#frames figure').length===2&&!document.querySelector('[data-busy]')`
    );
    // The window has finished opening once it refreshes by itself.
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');await db.put('engine-state',{...(await db.get('engine-state')),message:'Fixture settled'});})()`
    );
    await until(`document.getElementById('status').textContent==='Fixture settled'`);
    assert.equal(await textOf('activeTitle'), 'Missing image lecture');
    assert.equal(await evaluate(`document.querySelectorAll('#frames figure').length`), 2);
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');await db.put('engine-state',await db.get('engine-state-before-missing'));await db.put('engine-state-before-missing',null);await db.patchSession(${L},{deletedAt:new Date().toISOString()});await db.deleteLessonsForever([${L}]);})()`
    );
    await cdp('Page.navigate', { url: back });
    await until(`!!document.getElementById('course')`);
    console.log(
      'A lesson with a missing screenshot passed: it opens whole, and says which is gone.'
    );
  }
  // Your thoughts (thoughts.js) in the real window: an edit made in Obsidian is never overwritten
  // by what the box showed before, a conflict stops nothing and loses neither text, and what is
  // typed while recording moves on to the next lecture stays with the lecture it was typed for.
  {
    const back = await evaluate('location.href'),
      settle = `new Promise(r=>setTimeout(r,900))`,
      box = `document.getElementById('personalNotes').value`,
      line = `document.getElementById('draftState').textContent`,
      stored = id =>
        `(async()=>(await (await import('./library/db.js')).get('session:${id}',false)).personalNotes)()`,
      type = text =>
        `(()=>{const b=document.getElementById('personalNotes');b.focus();b.value=${JSON.stringify(text)};b.dispatchEvent(new Event('input',{bubbles:true}));})()`,
      patch = (id, text) =>
        `(async()=>{await (await import('./library/db.js')).patchSession('${id}',{personalNotes:${JSON.stringify(text)}});})()`,
      // Opens a lesson from the library, as a click does.
      open = async (name, text) => {
        await openLesson(name);
        await until(
          `document.getElementById('activeTitle').textContent===${JSON.stringify(name)}&&${box}===${JSON.stringify(text)}`
        );
      };
    await evaluate(
      `(async()=>{const db=await import('./library/db.js'),core=await import('./notes/core.js');
      const make=(id,lesson,order)=>db.saveSession({id,identity:'youtube:'+id,lessonId:id,courseId:'thoughts-course',course:'Thoughts course',lesson,module:'',order,platform:'youtube',url:'https://www.youtube.com/watch?v='+id,duration:60,cues:[{id:id+'-1',start:1,end:3,text:'A spoken line.',source:'player'}],frames:[],result:{sessionId:id,summary:'Study notes of '+lesson+'.',sections:[{id:'s1',seconds:1,heading:'A line',body:'- A spoken line.',evidenceIds:[id+'-1']}],screenshots:[],glossary:[],questions:[],uncertainties:[],tags:[]},personalNotes:id==='thoughts-a'?'MINE':'',created:new Date().toISOString()});
      await make('thoughts-a','Thoughts lecture one',1);await make('thoughts-b','Thoughts lecture two',2);
      // A stored draft of a text the lesson has since moved on from.
      await db.put('draft:thoughts-b',{text:'',updated:new Date().toISOString()});
      const vault=await(await navigator.storage.getDirectory()).getDirectoryHandle('thoughts-vault',{create:true});
      for(const key of ['engine-state','vault','vault-id','settings'])await db.put(key+'-before-thoughts',await db.get(key)??null);
      await db.put('vault',vault);await db.put('vault-id','thoughts');
      await db.put('settings',core.settingsFrom({...await db.get('settings'),noteMode:'off',notebookUpload:false}));
      await db.put('engine-state',{running:false,sessionId:'',tabId:1,message:''});})()`
    );
    // The window is still asking the connected tab for its lesson: a lesson opened meanwhile stays.
    await cdp('Page.navigate', { url: `${base}/workbench.html?tab=1&slow=1` });
    await until(`!!window.__answerSample`);
    await open('Thoughts lecture one', 'MINE');
    await evaluate(`window.__answerSample()`);
    await evaluate(settle);
    assert.deepEqual(
      await evaluate(
        `[document.getElementById('activeTitle').textContent,${box},document.getElementById('lesson').value]`
      ),
      ['Thoughts lecture one', 'MINE', 'Thoughts lecture one'],
      'A lesson opened while the window connects stays open'
    );
    // The same while the regular refresh is reading the lesson that was open before.
    await evaluate(`(()=>{
      const read=IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get=function(key){
        const request=read.call(this,key);
        if(key!=='session:thoughts-a') return request;
        IDBObjectStore.prototype.get=read;
        return {get result(){return request.result;},get error(){return request.error;},
          set onerror(fn){request.onerror=fn;},
          set onsuccess(fn){request.onsuccess=event=>{window.__finishRead=()=>fn.call(request,event);};}};
      };
    })()`);
    await until(`!!window.__finishRead`);
    await open('Thoughts lecture two', '');
    await evaluate(`window.__finishRead()`);
    await evaluate(settle);
    assert.equal(
      await evaluate(`document.getElementById('activeTitle').textContent`),
      'Thoughts lecture two',
      'A lesson opened during a refresh stays open'
    );
    await cdp('Page.navigate', { url: `${base}/workbench.html?tab=1` });
    await until(
      `[...document.querySelectorAll('#sessionList button')].some(b=>b.textContent.includes('Thoughts lecture one'))`
    );
    await open('Thoughts lecture one', 'MINE');
    // Save to vault, add a page in Obsidian, save again: the lesson and the box have the page, and
    // opening another lesson and coming back keeps it.
    const save = async () => {
      await until(`!document.getElementById('saveVault').disabled`);
      await evaluate(
        `document.getElementById('status').textContent='';document.getElementById('saveVault').click()`
      );
      await until(`document.getElementById('status').textContent.startsWith('Saved in ')`);
    };
    await save();
    await evaluate(
      `(async()=>{const db=await import('./library/db.js'),s=await db.get('session:thoughts-a',false);let dir=await db.get('vault');const parts=s.savedPath.split('/'),name=parts.pop();for(const part of parts)dir=await dir.getDirectoryHandle(part);const file=await dir.getFileHandle(name),text=await(await file.getFile()).text();if(!text.includes('MINE'))throw Error('No My notes in the file');const w=await file.createWritable();await w.write(text.replace('MINE','MINE and a page from Obsidian'));await w.close();})()`
    );
    await save();
    await until(`${box}==='MINE and a page from Obsidian'`);
    await open('Thoughts lecture two', '');
    await open('Thoughts lecture one', 'MINE and a page from Obsidian');
    await open('Thoughts lecture two', '');
    assert.equal(await evaluate(stored('thoughts-a')), 'MINE and a page from Obsidian');
    // The engine's automatic save changes the lesson only, with this window on another one, then
    // with the lesson open and the box untouched.
    await evaluate(patch('thoughts-a', 'TAKEN BY THE ENGINE'));
    await open('Thoughts lecture one', 'TAKEN BY THE ENGINE');
    await evaluate(patch('thoughts-a', 'TAKEN AGAIN'));
    await until(`${box}==='TAKEN AGAIN'`);
    // Typed here while the lesson changed: nothing is lost, and nothing is stopped.
    await evaluate(`${type('TYPED HERE')};${patch('thoughts-a', 'FROM OBSIDIAN')}`);
    await until(`${line}.startsWith('This text also changed in Obsidian')`);
    assert.equal(await evaluate(stored('thoughts-a')), 'FROM OBSIDIAN');
    assert.equal(await evaluate(box), 'TYPED HERE');
    await open('Thoughts lecture two', '');
    await open('Thoughts lecture one', 'FROM OBSIDIAN');
    await until(`${line}.startsWith('This text changed in Obsidian')`);
    // The typed text is in History as a retained draft; restoring it leaves the study notes.
    await evaluate(`document.getElementById('openHistory').click()`);
    await until(`document.getElementById('historyList').textContent.includes('TYPED HERE')`);
    await evaluate(
      `[...document.querySelectorAll('#historyList details')].find(d=>d.textContent.includes('TYPED HERE')&&d.textContent.includes('Retained draft')).querySelector('button').click()`
    );
    await until(`${box}==='TYPED HERE'&&!document.getElementById('historyDialog').open`);
    assert.deepEqual(
      await evaluate(
        `(async()=>{const db=await import('./library/db.js'),s=await db.get('session:thoughts-a',false);return {own:s.personalNotes,summary:s.result.summary,draft:await db.get('draft:thoughts-a')??null,old:(await db.allRecords('records','revision:thoughts-a:')).some(([,r])=>r.personalNotes==='FROM OBSIDIAN')};})()`
      ),
      {
        own: 'TYPED HERE',
        summary: 'Study notes of Thoughts lecture one.',
        draft: null,
        old: true
      }
    );
    // Save to lesson uses the typed text over the other one, which goes to History.
    await evaluate(`${type('MY FINAL WORDS')};${patch('thoughts-a', 'OBSIDIAN AGAIN')}`);
    await until(`${line}.startsWith('This text also changed in Obsidian')`);
    await evaluate(`document.getElementById('savePersonal').click()`);
    await until(`${line}==='Saved to lesson'`);
    assert.equal(await evaluate(stored('thoughts-a')), 'MY FINAL WORDS');
    assert.equal(
      await evaluate(
        `(async()=>(await (await import('./library/db.js')).allRecords('records','revision:thoughts-a:')).some(([,r])=>r.personalNotes==='OBSIDIAN AGAIN'))()`
      ),
      true
    );
    // Recording moves on to the second lecture while the learner types, a word every 20 ms: every
    // word is in the first lecture, and none in the second.
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');await db.put('engine-state',{running:true,sessionId:'thoughts-a',tabId:1,message:''});})()`
    );
    await until(`document.getElementById('status')&&!document.getElementById('pause').hidden`);
    const typed = await evaluate(
      `(async()=>{const db=await import('./library/db.js'),b=document.getElementById('personalNotes');let text=b.value,words=0;b.focus();
      for(;;){if(b.value!==text)return {text,words};text+=' w'+(++words);b.value=text;b.dispatchEvent(new Event('input',{bubbles:true}));
      if(words===20)await db.put('engine-state',{running:true,sessionId:'thoughts-b',tabId:1,message:''});
      if(words>600)throw Error('The window never moved on');await new Promise(r=>setTimeout(r,20));}})()`
    );
    assert.ok(typed.words > 20, 'typed on after the lecture changed');
    await evaluate(settle);
    assert.equal(await evaluate(stored('thoughts-a')), typed.text);
    assert.deepEqual(
      await evaluate(
        `(async()=>{const db=await import('./library/db.js');return {own:(await db.get('session:thoughts-b',false)).personalNotes,box:${box},drafts:[await db.get('draft:thoughts-a')??null,await db.get('draft:thoughts-b')??null]};})()`
      ),
      { own: '', box: '', drafts: [null, null] }
    );
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');for(const key of ['engine-state','vault','vault-id','settings']){await db.put(key,await db.get(key+'-before-thoughts'));await db.remove(key+'-before-thoughts');}for(const id of ['thoughts-a','thoughts-b'])await db.patchSession(id,{deletedAt:new Date().toISOString()});await db.deleteLessonsForever(['thoughts-a','thoughts-b']);})()`
    );
    await cdp('Page.navigate', { url: back });
    await until(`!!document.getElementById('course')`);
    console.log(
      `Your thoughts passed: Obsidian's edits stay, a conflict stops nothing and keeps both texts, and ${typed.words} words typed across a lecture change are all in their own lecture.`
    );
  }
  // Two things at once in the window: what was asked for one lesson never lands on another, and
  // what is typed and not saved yet survives a change of lesson.
  {
    const back = await evaluate('location.href'),
      db = body => evaluate(`(async()=>{const db=await import('./library/db.js');${body}})()`),
      title = `document.getElementById('activeTitle').textContent`,
      value = id => `document.getElementById('${id}').value`,
      status = `document.getElementById('status').textContent`,
      settle = `new Promise(r=>setTimeout(r,1500))`,
      click = id => evaluate(`document.getElementById('${id}').click()`),
      type = (id, text) =>
        evaluate(
          `(()=>{const e=document.getElementById('${id}');e.value=${JSON.stringify(text)};e.dispatchEvent(new Event('input',{bubbles:true}));})()`
        ),
      // Shows the Edit buttons of the open lesson's sections.
      edit = async () => {
        await evaluate(
          `(()=>{const b=document.getElementById('editNotes');if(b.getAttribute('aria-pressed')!=='true')b.click();})()`
        );
        await until(
          `!!document.querySelector('#preview .note-section .section-edit:not(:disabled)')`
        );
      },
      open = async name => {
        await evaluate(`document.getElementById('status').textContent=''`);
        await openLesson(name);
        await until(`${title}===${JSON.stringify(name)}&&${status}.startsWith('Lesson opened')`);
      },
      load = async (query = 'tab=1') => {
        await cdp('Page.navigate', { url: `${base}/workbench.html?${query}` });
        await until(
          `[...document.querySelectorAll('#sessionList button')].some(b=>b.textContent.includes('Order lecture one'))`
        );
      };
    await db(
      `const core=await import('./notes/core.js');
      const make=(id,lesson,order,frames)=>db.saveSession({id,identity:'youtube:'+id,lessonId:id,courseId:'order-course',course:'Order course',lesson,module:'',order,subject:'',platform:'youtube',url:'https://www.youtube.com/watch?v='+id,duration:60,cues:[{id:id+'-1',start:1,end:3,text:'A spoken line.',source:'player'}],frames:Array.from({length:frames},(_,i)=>({id:id+'-f'+i,time:i,reason:'slide',width:8,height:8,assetKey:id+':f'+i,blob:new Blob([id+i],{type:'image/jpeg'})})),result:{sessionId:id,summary:'Study notes of '+lesson+'.',sections:[{id:'s1',seconds:1,heading:'A line',body:'- A spoken line.',evidenceIds:[id+'-1']}],screenshots:[],glossary:[],questions:[],uncertainties:[],tags:[]},personalNotes:'',created:new Date().toISOString()});
      await make('order-a','Order lecture one',1,30);await make('order-b','Order lecture two',2,2);
      const vault=await(await navigator.storage.getDirectory()).getDirectoryHandle('order-vault',{create:true});
      for(const key of ['engine-state','vault','vault-id','settings'])await db.put(key+'-before-order',await db.get(key)??null);
      await db.put('vault',vault);await db.put('vault-id','order');
      await db.put('settings',core.settingsFrom({...await db.get('settings'),noteMode:'off',autoSave:true,notebookUpload:false}));
      await db.put('engine-state',{running:false,sessionId:'',tabId:1,message:''});`
    );
    // Start, pressed while the tab is still being read: the lesson keeps its section and number.
    await db(
      `const {lessonIdentity}=await import('./notes/core.js'),page=window.__fixtureSample,identity=lessonIdentity(page.url),digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(identity)));
      await db.saveSession({id:'order-known',identity,lessonId:[...digest].map(b=>b.toString(16).padStart(2,'0')).join('').slice(0,12),courseId:page.courseId,course:page.course,lesson:page.lesson,module:'Hooks',order:7,platform:page.platform,url:page.url,duration:page.duration,cues:[],frames:[],events:[],result:null,personalNotes:'',created:new Date().toISOString()});`
    );
    await load('tab=1&slow=1');
    await until(`!!window.__answerSample`);
    await evaluate(
      `(()=>{const first=window.__answerSample;window.__answerSample=null;window.__first=first;})()`
    );
    await click('start');
    await evaluate(`new Promise(r=>setTimeout(r,200))`);
    // Were Start to ask the tab at once, it would get its answer first.
    await evaluate(
      `(async()=>{const early=window.__answerSample;if(early){early();await new Promise(r=>setTimeout(r,600));}window.__first();})()`
    );
    await evaluate(
      `(async()=>{for(let i=0;i<40&&document.getElementById('pause').hidden;i++){window.__answerSample?.();await new Promise(r=>setTimeout(r,100));}})()`
    );
    await until(`!document.getElementById('pause').hidden`);
    assert.deepEqual(
      await db(
        `const s=await db.get('session:order-known',false);return [s.module,s.order,(await db.get('engine-state')).sessionId];`
      ),
      ['Hooks', 7, 'order-known'],
      'Start waits for the lesson to connect'
    );
    await db(
      `await db.put('engine-state',{running:false,sessionId:'',tabId:1,message:''});await db.patchSession('order-known',{deletedAt:new Date().toISOString()});await db.deleteLessonsForever(['order-known']);`
    );
    await load();
    // Another lesson's screenshots never join this one's: lesson one's images are slow to read.
    await evaluate(`(()=>{const read=IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get=function(key){const request=read.call(this,key);
        if(!String(key).startsWith('order-a:f'))return request;
        return {get result(){return request.result;},get error(){return request.error;},set onerror(fn){request.onerror=fn;},
          set onsuccess(fn){request.onsuccess=event=>setTimeout(()=>fn.call(request,event),25);}};};
      window.__quickRead=()=>{IDBObjectStore.prototype.get=read;};})()`);
    await openLesson('Order lecture one');
    await until(`${title}==='Order lecture one'`);
    await openLesson('Order lecture two');
    await until(`${title}==='Order lecture two'`);
    await evaluate(settle);
    await evaluate(`window.__quickRead()`);
    assert.equal(await evaluate(`document.querySelectorAll('#frames figure').length`), 2);
    // Update notes now, with everything already in the notes: it says so and asks for no draft.
    const noteMode = async mode => {
      await evaluate(
        `document.querySelector('[name=noteMode]').value='${mode}';document.getElementById('settings').requestSubmit()`
      );
      await until(`document.getElementById('generate').hidden===${mode === 'off'}`);
    };
    await noteMode('realtime');
    await db(
      `const s=await db.get('session:order-b',false);await db.saveSession({...s,processedCueIds:s.cues.map(c=>c.id),processedFrameIds:s.frames.map(f=>f.id)});`
    );
    await click('generate');
    await until(`${status}.startsWith('Nothing new to write')`);
    assert.equal(
      await db(
        `return (await db.jobs()).filter(j=>j.sessionId==='order-b'&&j.kind==='generate').length;`
      ),
      0
    );
    await noteMode('off');
    // Edit, then another lesson before the lock is granted: that lesson stays, and the lock goes.
    await open('Order lecture one');
    await edit();
    await evaluate(
      `(()=>{window.__holdEdit=new Promise(r=>{window.__grantEdit=r;});document.querySelector('#preview .note-section .section-edit').click();})()`
    );
    await open('Order lecture two');
    await evaluate(`(()=>{window.__holdEdit=null;window.__grantEdit();})()`);
    await evaluate(settle);
    assert.deepEqual(await evaluate(`[${title},!!document.querySelector('.section-editor')]`), [
      'Order lecture two',
      false
    ]);
    assert.equal(await db(`return !!(await db.get('session:order-a',false)).editLock;`), false);
    // Save section, then another lesson while the edited one is still being read again: the edited
    // lesson is the one saved, and the other one stays on screen.
    await open('Order lecture one');
    await edit();
    await evaluate(`document.querySelector('#preview .note-section .section-edit').click()`);
    await until(`!!document.querySelector('.section-editor textarea')`);
    await evaluate(
      `(()=>{window.__saves=[];const form=document.querySelector('.section-editor'),text=form.querySelector('textarea'),read=IDBObjectStore.prototype.get,forget=window.removeEventListener;
      text.value='- An edited line.';text.dispatchEvent(new Event('input',{bubbles:true}));
      // The editor closes when it stops guarding the page: the next read of its lesson takes 600 ms,
      // and the other lesson is opened meanwhile.
      window.removeEventListener=function(type,...rest){
        if(type==='beforeunload'){
          window.removeEventListener=forget;
          IDBObjectStore.prototype.get=function(key){const request=read.call(this,key);
            if(key!=='session:order-a')return request;
            IDBObjectStore.prototype.get=read;
            return {get result(){return request.result;},get error(){return request.error;},set onerror(fn){request.onerror=fn;},
              set onsuccess(fn){request.onsuccess=event=>setTimeout(()=>fn.call(request,event),600);}};};
          setTimeout(()=>[...document.querySelectorAll('#sessionList button')].find(b=>b.textContent.includes('Order lecture two')).click(),50);
        }
        return forget.call(window,type,...rest);};
      [...form.querySelectorAll('button')].find(b=>/^Save/.test(b.textContent)).click();})()`
    );
    await until(`window.__saves.length>0`);
    await evaluate(settle);
    assert.deepEqual(await evaluate(`[window.__saves,${title}]`), [
      ['order-a'],
      'Order lecture two'
    ]);
    // A lesson that went to Trash meanwhile isn't opened: the open one stays.
    await open('Order lecture one');
    await db(
      `const button=[...document.querySelectorAll('#sessionList button')].find(b=>b.textContent.includes('Order lecture two'));await db.patchSession('order-b',{deletedAt:new Date().toISOString()});button.click();`
    );
    await until(`${status}.includes('Restore it from Trash')`);
    await evaluate(settle);
    assert.equal(await evaluate(title), 'Order lecture one');
    await db(`await db.patchSession('order-b',{deletedAt:null});`);
    await load();
    // A transcript chosen for one lesson, with another open by the time the file is read.
    await open('Order lecture one');
    await click('importCaptions');
    await open('Order lecture two');
    await evaluate(
      `(()=>{const input=document.getElementById('captions'),transfer=new DataTransfer();transfer.items.add(new File(['WEBVTT\\n\\n00:00:40.000 --> 00:00:50.000\\nA line of lecture one.'],'one.vtt',{type:'text/vtt'}));input.files=transfer.files;input.dispatchEvent(new Event('change'));})()`
    );
    await until(`${status}.startsWith('Another lesson opened while you chose the file')`);
    assert.equal(await db(`return (await db.get('session:order-b',false)).cues.length;`), 1);
    // Tags and guidance typed while recording: a subject that arrives fills its own field, and the
    // move to the next lecture leaves both texts, saved to the lecture they were typed for.
    await open('Order lecture one');
    await type('lessonTags', 'typed tag');
    await evaluate(
      `(()=>{const s=document.getElementById('profileScope');s.value='course';s.dispatchEvent(new Event('change'));})()`
    );
    await evaluate(`new Promise(r=>setTimeout(r,200))`);
    await type('profileInstructions', 'Typed guidance');
    await db(`await db.patchSession('order-a',{subject:'Arrived subject'});`);
    await until(`${value('lessonSubject')}==='Arrived subject'`);
    assert.deepEqual(await evaluate(`[${value('lessonTags')},${value('profileInstructions')}]`), [
      'typed tag',
      'Typed guidance'
    ]);
    await db(`await db.put('engine-state',{running:true,sessionId:'order-b',tabId:1,message:''});`);
    await until(
      `${title}==='Order lecture two'&&!document.getElementById('organizationDraft').hidden`
    );
    assert.match(
      await evaluate(`document.getElementById('organizationDraft').textContent`),
      /“Order lecture one”/
    );
    await evaluate(`document.getElementById('organization').requestSubmit()`);
    await until(`document.getElementById('organizationDraft').hidden&&${value('lessonTags')}===''`);
    assert.deepEqual(
      await db(
        `const at=async id=>{const s=await db.get('session:'+id,false);return [s.subject,s.tags||[]];};return [await at('order-a'),await at('order-b')];`
      ),
      [
        ['Arrived subject', ['typed tag']],
        ['', []]
      ]
    );
    assert.equal(await evaluate(value('profileInstructions')), 'Typed guidance');
    await db(
      `for(const key of ['engine-state','vault','vault-id','settings']){await db.put(key,await db.get(key+'-before-order'));await db.remove(key+'-before-order');}for(const id of ['order-a','order-b'])await db.patchSession(id,{deletedAt:new Date().toISOString()});await db.deleteLessonsForever(['order-a','order-b']);const p=await db.get('profiles');if(p?.courses)delete p.courses['youtube:order-course'];await db.put('profiles',p);`
    );
    await cdp('Page.navigate', { url: back });
    await until(`!!document.getElementById('course')`);
    console.log(
      'Two things at once passed: Start waits for the lesson, images, edits, saves and imports stay with their own lesson, and typed forms survive a change of lecture.'
    );
  }
  // The article in the connected tab, and the window's keyboard shortcuts.
  {
    const back = await evaluate('location.href');
    await cdp('Page.navigate', { url: `${base}/seed.html` });
    await until(`document.readyState==='complete'`);
    const article = await evaluate(
      `(async()=>{document.title='Reading: joins / keys';document.body.innerHTML='<header>Site menu</header><nav><p>Home</p></nav><main><h1>Joins</h1><p>A join combines two tables.</p><aside><p>Related courses</p></aside><ul><li><p>Inner join</p></li><li>Left join<ul><li>keeps the left rows</li></ul></li></ul><blockquote><p>Match on the key.</p></blockquote><pre>SELECT 1;</pre><form><p>Your email</p></form><script>const secret="not text";</script></main><footer><p>Contact</p></footer>';return (await import('./content/article.js')).readArticle();})()`
    );
    assert.deepEqual(article, {
      title: 'Reading: joins / keys',
      url: `${base}/seed.html`,
      text: 'Joins\n\nA join combines two tables.\n\nInner join\n\nLeft joinkeeps the left rows\n\nMatch on the key.\n\nSELECT 1;'
    });
    // Screenshots are off since the first scenario; Alt+Shift+S needs them.
    await evaluate(
      `(async()=>{const db=await import('./library/db.js'),{settingsFrom}=await import('./notes/core.js'),s=settingsFrom(await db.get('settings'));await db.put('settings',{...s,screenshots:'manual'});sessionStorage.setItem('screenshots-before',s.screenshots);})()`
    );
    await cdp('Page.navigate', { url: `${base}/workbench.html?tab=1` });
    await until(`!!document.getElementById('appVersion')?.textContent`);
    await evaluate(
      `(()=>{const send=chrome.runtime.sendMessage;window.__article=${JSON.stringify({ ...article, url: 'https://example.com/reading' })};chrome.runtime.sendMessage=async m=>m.type==='ARTICLE'?{value:window.__article}:send(m);document.getElementById('importCourse').value='Reading course';document.getElementById('importArticle').click();})()`
    );
    await until(`document.getElementById('activeTitle').textContent==='Reading: joins / keys'`);
    const imported = await evaluate(
      `(async()=>{const db=await import('./library/db.js'),entry=(await db.sessions()).find(s=>s.course==='Reading course'),s=await db.get('session:'+entry.id,false);return {id:s.id,url:s.originalUrl,kind:s.sourceKind,text:s.cues.map(c=>c.text).join('\\n\\n')};})()`
    );
    assert.equal(imported.text, article.text);
    assert.equal(imported.url, 'https://example.com/reading');
    // The import is over, so its button takes a click again.
    await until(
      `document.getElementById('status').textContent.startsWith('Source imported')&&!document.getElementById('importArticle').disabled`
    );
    // A page with no text is refused, and nothing is added.
    await evaluate(
      `window.__article={...window.__article,text:' '};document.getElementById('importArticle').click()`
    );
    await until(
      `document.getElementById('importStatus').textContent.startsWith('No article text')`
    );
    // Alt+Shift+T, S and F: a timestamp in Your thoughts, a screenshot, and the library search.
    const press = (code, extra = {}) =>
      evaluate(
        `document.dispatchEvent(new KeyboardEvent('keydown',${JSON.stringify({ code, altKey: true, shiftKey: true, bubbles: true, cancelable: true, ...extra })}))`
      );
    await press('KeyT');
    await until(`document.getElementById('personalNotes').value.startsWith('[0:00](')`);
    await press('KeyT', { ctrlKey: true });
    await press('KeyF');
    await until(`document.activeElement.id==='librarySearch'`);
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');window.__state=await db.get('engine-state');await db.put('engine-state',{running:true,sessionId:${JSON.stringify(imported.id)},tabId:1,message:''});window.__engineLog=[];})()`
    );
    await until(`!document.getElementById('manual').disabled`);
    await press('KeyS');
    await until(`window.__engineLog.some(m=>m.command==='capture')`);
    // Not while a dialog is open.
    await evaluate(`window.__engineLog=[];document.getElementById('showShortcuts').click()`);
    await until(`!!document.querySelector('dialog[open]')`);
    await press('KeyS');
    await press('KeyT');
    assert.deepEqual(
      await evaluate(
        `(()=>{const found=[window.__engineLog.some(m=>m.command==='capture'),document.getElementById('personalNotes').value.match(/\\[0:00\\]/g).length];document.querySelector('dialog[open]').close();return found;})()`
      ),
      [false, 1]
    );
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');await db.put('engine-state',window.__state??null);await db.put('settings',{...await db.get('settings'),screenshots:sessionStorage.getItem('screenshots-before')});await db.patchSession(${JSON.stringify(imported.id)},{deletedAt:new Date().toISOString()});await db.deleteLessonsForever([${JSON.stringify(imported.id)}]);})()`
    );
    await cdp('Page.navigate', { url: back });
    await until(`!!document.getElementById('course')`);
    console.log(
      'The connected article passed (its text once, no menus or forms), and Alt+Shift+T, S and F.'
    );
  }
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  });
  // Course discovery on fixture pages served at the platforms' own addresses. Every request to
  // those hosts is answered here (a fixture page or a 404), so nothing leaves the machine.
  const pages = {
    'https://www.udemy.com/course/gemini-notebook/learn/lecture/5': 'udemy-lecture.html',
    'https://www.udemy.com/course/gemini-notebook/learn/lecture/6': 'udemy-docked.html',
    'https://www.udemy.com/course/home-energy-audits/learn/lecture/52000001': 'udemy-late.html',
    'https://www.udemy.com/course/home-energy-audits/learn/lecture/52000002': 'udemy-captions.html',
    'https://www.coursera.org/learn/machine-learning/lecture/abc/welcome': 'coursera-lecture.html',
    'https://www.coursera.org/learn/window-box-herbs/lecture/d3E4f/which-window-has-the-light':
      'coursera-lecture-2026.html',
    'https://www.youtube.com/watch?v=abc&list=PL1&index=3': 'youtube-playlist.html',
    'https://www.youtube.com/watch?v=abc&list=PL1': 'youtube-playlist.html',
    'https://www.youtube.com/watch?v=abc&list=PL9&index=4': 'youtube-playlist-2026.html',
    'https://www.youtube.com/watch?v=solo1': 'youtube-standalone.html',
    'https://www.youtube.com/watch?v=talk1': 'youtube-transcript.html',
    'https://www.youtube.com/watch?v=adv1': 'youtube-ad.html',
    'https://www.linkedin.com/learning/sample-spreadsheet-skills/reading-the-data?autoplay=true&resume=false':
      'linkedin-learning.html',
    'https://www.linkedin.com/learning/small-garden-basics/welcome-to-the-garden':
      'linkedin-guest.html',
    'https://www.linkedin.com/learning/small-pond-basics/choosing-the-place?autoSkip=true&resume=false':
      'linkedin-signed-in.html'
  };
  fulfil = async ({ requestId, request }) => {
    const name = pages[request.url.split('#')[0]],
      body = name
        ? await readFile(new URL('../fixtures/pages/' + name, import.meta.url))
        : Buffer.from('');
    await cdp('Fetch.fulfillRequest', {
      requestId,
      responseCode: name ? 200 : 404,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
      body: body.toString('base64')
    }).catch(() => {});
  };
  await cdp('Fetch.enable', {
    patterns: ['udemy.com', 'coursera.org', 'youtube.com', 'linkedin.com'].flatMap(host => [
      { urlPattern: `https://${host}/*` },
      { urlPattern: `https://*.${host}/*` }
    ])
  });
  // The content scripts the manifest injects, in its order.
  const manifest = JSON.parse(await readFile(new URL('manifest.json', root), 'utf8'));
  const contentScripts = await Promise.all(
    manifest.content_scripts[0].js.map(file => readFile(new URL(file, root), 'utf8'))
  );
  const returnTo = await evaluate('location.href');
  // Every sample is kept whole in tests/fixtures/pages/samples.json, so a change to the
  // page-reading rules (adapters.js) can't alter what a fixture page yields unnoticed. After a
  // deliberate change, LECTRAIL_RECORD_SAMPLES=1 records them again; review the diff.
  const samples = {};
  // The playback clock and cue ids differ on every run.
  const stable = sample => {
    const copy = structuredClone(sample);
    if ('seconds' in copy) copy.seconds = typeof copy.seconds;
    if (copy.cues) copy.cues = copy.cues.map(cue => ({ ...cue, id: typeof cue.id }));
    return copy;
  };
  async function sampleFixture(url, ready = 'true', name = pages[url.split('#')[0]]) {
    await cdp('Page.navigate', { url });
    await until(`document.readyState === 'complete' && location.href === ${JSON.stringify(url)}`);
    await until(ready);
    // Twice, as a second toolbar click injects them again into the same page.
    for (const script of [...contentScripts, ...contentScripts]) await evaluate(script);
    const sample = await evaluate(`globalThis.__lectrailSample()`);
    samples[name] = stable(sample);
    return sample;
  }
  const udemy = await sampleFixture(
    'https://www.udemy.com/course/gemini-notebook/learn/lecture/5#overview',
    `document.querySelector('video').videoWidth > 0`
  );
  assert.equal(udemy.platform, 'udemy');
  assert.equal(udemy.courseId, 'gemini-notebook');
  assert.equal(udemy.course, 'Gemini Notebook: The Ultimate in AI NoteTaking (2026)');
  assert.equal(udemy.lesson, 'Adding sources', 'Udemy lecture title, not the course title');
  assert.equal(udemy.module, 'Notebook basics');
  assert.deepEqual(
    [udemy.sectionNumber, udemy.lectureNumber, udemy.lectureInSection],
    [2, 5, 2],
    JSON.stringify(udemy)
  );
  // Sections: the open sections list their lectures with the course-wide
  // numbers; the collapsed one keeps only its heading and its "x / y" count.
  assert.deepEqual(
    udemy.sections.map(s => [s.number, s.title, s.count, s.lectures.length]),
    [
      [1, 'Introduction', 3, 2],
      [2, 'Notebook basics', 4, 2],
      [3, 'Notes in Obsidian', 5, 0]
    ],
    JSON.stringify(udemy.sections)
  );
  assert.deepEqual(
    udemy.sections[1].lectures.map(l => [l.title, l.number, l.lectureNumber, l.current]),
    [
      ['Creating a notebook', 1, 4, false],
      ['Adding sources', 2, 5, true]
    ]
  );
  // The 1280×720 picture letterboxed in its 960×700 element: only the picture is the player.
  assert.deepEqual(udemy.rect, { x: 0, y: 136, width: 960, height: 540 });
  // DRM: a player with an EME session (video.mediaKeys) is protected.
  assert.equal(udemy.protected, false);
  await evaluate(
    `Object.defineProperty(document.querySelector('video'),'mediaKeys',{get:()=>({}),configurable:true})`
  );
  assert.equal((await evaluate(`globalThis.__lectrailSample()`)).protected, true);
  const docked = await sampleFixture(
    'https://www.udemy.com/course/gemini-notebook/learn/lecture/6'
  );
  assert.equal(docked.course, 'Gemini Notebook: The Ultimate in AI NoteTaking (2026)');
  assert.equal(docked.lesson, 'Adding sources', 'without the sidebar, from the document title');
  assert.deepEqual(
    [udemy.lessonProvisional, docked.lessonProvisional],
    [false, true],
    'a document title only stands in for the lecture title'
  );
  // Right after a page load the sidebar marks the lecture a moment late: the first sample names
  // only the course and says its title is a stand-in; the next one names the lecture.
  const lateEarly = await sampleFixture(
    'https://www.udemy.com/course/home-energy-audits/learn/lecture/52000001#overview'
  );
  assert.deepEqual(
    [lateEarly.course, lateEarly.lesson, lateEarly.lessonProvisional],
    ['Home Energy Audits', 'Home Energy Audits', true]
  );
  await until(`!!document.querySelector('[aria-current="true"] [data-purpose="item-title"]')`);
  const lateNamed = await evaluate(`globalThis.__lectrailSample()`);
  samples['udemy-late.html, sidebar marked'] = stable(lateNamed);
  assert.deepEqual(
    [lateNamed.lesson, lateNamed.lessonProvisional, lateNamed.lectureNumber, lateNamed.module],
    ['Welcome to the course', false, 1, 'Getting started']
  );
  const coursera = await sampleFixture(
    'https://www.coursera.org/learn/machine-learning/lecture/abc/welcome'
  );
  assert.deepEqual(
    [coursera.platform, coursera.course, coursera.lesson, coursera.module, coursera.sectionNumber],
    [
      'coursera',
      'Machine Learning Specialization',
      'Welcome to the course',
      'Introduction to machine learning',
      1
    ]
  );
  assert.equal(coursera.lectureNumber, null);
  assert.deepEqual(
    coursera.sections.map(s => [
      s.number,
      s.title,
      s.lectures.map(l => [l.title, l.number, l.current])
    ]),
    [
      [
        1,
        'Introduction to machine learning',
        [
          ['Welcome to the course', 1, true],
          ['What is machine learning?', 2, false]
        ]
      ],
      [2, 'Supervised learning', [['Linear regression', 1, false]]]
    ],
    JSON.stringify(coursera.sections)
  );
  assert.deepEqual([coursera.lectureInSection, coursera.outline.length], [1, 3]);
  // The site's own markup, on the second lecture, the outline in the page twice: the course by its
  // name, the module and place from the outline, every lecture once and nothing but lectures.
  const herbs = await sampleFixture(
    'https://www.coursera.org/learn/window-box-herbs/lecture/d3E4f/which-window-has-the-light'
  );
  assert.deepEqual(
    [herbs.course, herbs.lesson, herbs.sectionNumber, herbs.module, herbs.lectureInSection],
    ['Window Box Herbs', 'Which window has the light?', 1, 'Choose your herbs', 2]
  );
  assert.deepEqual(
    herbs.sections.map(s => [s.number, s.title, s.lectures.map(l => l.title)]),
    [
      [
        1,
        'Choose your herbs',
        ['Choosing your herbs', 'Which window has the light?', 'Nadia, what do you grow at home?']
      ],
      [2, 'Fill the box', ['Soil, stones and drainage']],
      [3, 'Keep it going', []]
    ]
  );
  assert.deepEqual(
    herbs.outline.map(l => l.order),
    [1, 2, 3, 4]
  );
  // Full caption tracks, with captions off, at 2× and with a seek each way:
  // every cue up to the furthest position reached is collected once, with the track's exact
  // times, and none before playback reaches it. The track is loaded hidden, never shown.
  const captionsUrl = 'https://www.udemy.com/course/home-energy-audits/learn/lecture/52000002';
  const captionsPage = await sampleFixture(
    captionsUrl,
    `document.querySelector('video').readyState >= 1`
  );
  assert.deepEqual(
    [captionsPage.lesson, captionsPage.duration, captionsPage.cues],
    ['How heat pumps work', 40, []],
    'a sample that names no recording carries no cues'
  );
  const vtt = await evaluate(`document.getElementById('captions-en').textContent`);
  const clock = value => value.split(':').reduce((n, part) => n * 60 + Number(part), 0);
  const transcript = [...vtt.matchAll(/(\S+) --> (\S+)\n(.+)/g)].map(m => ({
    start: clock(m[1]),
    end: clock(m[2]),
    text: m[3]
  }));
  assert.equal(transcript.length, 32);
  const trackModes = `[...document.querySelector('video').textTracks].map(t => t.mode)`;
  assert.deepEqual(await evaluate(trackModes), ['disabled', 'disabled'], 'captions off');
  // One sample as the engine takes it while recording, and how far playback has got.
  const recordingSample = recording =>
    evaluate(`(() => {
      const v = document.querySelector('video'),
        s = globalThis.__lectrailSample({ recording: ${JSON.stringify(recording)}, language: 'English' });
      let reached = 0;
      for (let i = 0; i < v.played.length; i++) reached = Math.max(reached, v.played.end(i));
      return { cues: s.cues, seconds: s.seconds, reached, modes: ${trackModes} };
    })()`);
  const collected = [];
  let furthest = 0;
  const poll = async () => {
    const taken = await recordingSample('smoke-recording');
    assert.deepEqual(taken.modes, ['hidden', 'disabled'], 'English loads hidden; French is left');
    furthest = Math.max(furthest, taken.seconds, taken.reached);
    for (const cue of taken.cues)
      assert.ok(cue.start <= furthest + 0.01, `${cue.text} came before playback reached it`);
    collected.push(...taken.cues);
    return taken.seconds;
  };
  const playTo = async to => {
    for (let i = 0; (await poll()) < to; i++) {
      if (i > 60) throw Error(`The caption fixture did not play to ${to} s.`);
      await new Promise(r => setTimeout(r, 500));
    }
  };
  await poll();
  await evaluate(
    `(() => { const v = document.querySelector('video'); v.playbackRate = 2; void v.play(); })()`
  );
  await playTo(12);
  await evaluate(`document.querySelector('video').currentTime = 22`);
  await playTo(28);
  await evaluate(`document.querySelector('video').currentTime = 6`);
  await playTo(10);
  await evaluate(`document.querySelector('video').pause()`);
  await poll();
  const same = (a, b) =>
    a.text === b.text && Math.abs(a.start - b.start) < 1e-3 && Math.abs(a.end - b.end) < 1e-3;
  assert.ok(
    collected.every(cue => cue.source === 'player captions'),
    'the captions the player draws on screen are not collected again'
  );
  assert.ok(
    collected.every(cue => transcript.some(line => same(line, cue))),
    'exact cue times'
  );
  assert.equal(
    new Set(collected.map(cue => cue.start + '|' + cue.text)).size,
    collected.length,
    'no duplicates'
  );
  const due = transcript.filter(line => line.start <= furthest),
    covered = due.filter(line => collected.some(cue => same(line, cue))).length;
  assert.ok(furthest >= 28, `played to ${furthest}`);
  assert.ok(covered / due.length >= 0.95, `${covered} of ${due.length} cues up to ${furthest} s`);
  // A track the learner shows is read and stays shown; the other track is left alone.
  await evaluate(`window.__previousPage = true`);
  await cdp('Page.navigate', { url: captionsUrl });
  await until(
    `!window.__previousPage && document.readyState === 'complete' && document.querySelector('video')?.readyState >= 1`
  );
  for (const script of contentScripts) await evaluate(script);
  await evaluate(`document.querySelector('video').textTracks[1].mode = 'showing'`);
  await until(`document.querySelector('video').textTracks[1].cues.length === 2`);
  const shownFirst = await recordingSample('smoke-shown');
  await evaluate(`void document.querySelector('video').play()`);
  await until(`document.querySelector('video').currentTime >= 2.6`);
  await evaluate(`document.querySelector('video').pause()`);
  const shownNext = await recordingSample('smoke-shown');
  assert.deepEqual(
    [...shownFirst.cues, ...shownNext.cues].map(cue => [cue.text, cue.source]),
    [
      ['Une pompe à chaleur déplace la chaleur.', 'player captions'],
      ['L’unité extérieure capte la chaleur de l’air.', 'player captions']
    ]
  );
  assert.deepEqual(shownNext.modes, ['disabled', 'showing']);
  const youtube = await sampleFixture('https://www.youtube.com/watch?v=abc&list=PL1&index=3');
  assert.deepEqual(
    [youtube.platform, youtube.courseId, youtube.course, youtube.lesson],
    ['youtube', 'PL1', 'Deep Learning Course', 'Lecture 3: Gradients']
  );
  assert.deepEqual([youtube.sectionNumber, youtube.lectureNumber], [1, 3]);
  assert.equal(youtube.outline.length, 3);
  assert.deepEqual(
    youtube.sections.map(s => [s.number, s.lectures.map(l => [l.title, l.number, l.current])]),
    [
      [
        1,
        [
          ['Lecture 1: Overview', 1, false],
          ['Lecture 2: Losses', 2, false],
          ['Lecture 3: Gradients', 3, true]
        ]
      ]
    ],
    JSON.stringify(youtube.sections)
  );
  // A playlist address without an index: the panel marks the video being watched.
  const noIndex = await sampleFixture(
    'https://www.youtube.com/watch?v=abc&list=PL1',
    'true',
    'youtube-playlist-no-index'
  );
  assert.deepEqual(
    [noIndex.course, noIndex.sectionNumber, noIndex.lectureNumber, noIndex.lectureInSection],
    ['Deep Learning Course', 1, 3, 3]
  );
  // YouTube's page as it is now: the playlist's name in a heading, titles beside lengths in the
  // links, the panel's own numbers where the address counts a hidden video too, and new
  // transcript rows.
  const now = await sampleFixture('https://www.youtube.com/watch?v=abc&list=PL9&index=4');
  assert.deepEqual(
    [now.course, now.lesson, now.lectureNumber, now.lectureInSection],
    ['Cooking on a small budget', 'Beans, five ways', 3, 3]
  );
  assert.deepEqual(
    now.sections.map(s => s.lectures.map(l => [l.title, l.number, l.current])),
    [
      [
        ['Soup from almost nothing', 1, false],
        ['Bread without a mixer', 2, false],
        ['Beans, five ways', 3, true]
      ]
    ],
    JSON.stringify(now.sections)
  );
  assert.deepEqual(
    now.outline.map(x => x.title),
    ['Soup from almost nothing', 'Bread without a mixer', 'Beans, five ways']
  );
  assert.deepEqual(await evaluate(`__lectrailAdapters.adapters.youtube.transcript()`), [
    { start: 4, text: 'Soak the beans the night before.' },
    { start: 69, text: 'Then salt the water, not the beans.' }
  ]);
  // A video on its own: named after its title, 01/01, its id the course id.
  const standalone = await sampleFixture('https://www.youtube.com/watch?v=solo1');
  assert.deepEqual(
    [standalone.courseId, standalone.course, standalone.lesson, standalone.lessonProvisional],
    ['solo1', 'A Short Talk on Gradients', 'A Short Talk on Gradients', false]
  );
  assert.deepEqual(
    [standalone.sectionNumber, standalone.lectureNumber, standalone.lectureInSection],
    [1, 1, 1]
  );
  assert.equal(standalone.ad, false);
  assert.deepEqual(
    standalone.sections.map(s => [s.number, s.lectures.map(l => [l.number, l.current])]),
    [[1, [[1, true]]]]
  );
  // YouTube captions. One sample as the engine takes it while recording, with the page's player
  // position and how far it has been played.
  const youtubeSample = recording =>
    ev(`(() => {
      const v = document.querySelector('video'),
        s = globalThis.__lectrailSample({ recording: ${JSON.stringify(recording)}, language: 'English' });
      let reached = 0;
      for (let i = 0; i < v.played.length; i++) reached = Math.max(reached, v.played.end(i));
      return { cues: s.cues, seconds: s.seconds, reached, ad: s.ad };
    })()`);
  const playUntil = (recording, to, got, rate = 2) =>
    within(
      `play the YouTube fixture to ${to} s (${recording})`,
      (async () => {
        await ev(
          `(() => { const v = document.querySelector('video'); v.playbackRate = ${rate}; void v.play(); })()`
        );
        for (;;) {
          const taken = await youtubeSample(recording);
          got.push(...taken.cues);
          if (taken.seconds >= to) return taken;
          await new Promise(r => setTimeout(r, 400));
        }
      })(),
      // Media plays in real time, so this is the one step that stretches with machine load (a
      // 12 s clip can take over 30 s while other browsers run). Still bounded.
      120000
    );
  // Pauses, takes the last cues and gives the furthest position reached.
  const finish = async (recording, got) => {
    await ev(`document.querySelector('video').pause()`);
    const last = await youtubeSample(recording);
    got.push(...last.cues);
    return last.seconds;
  };
  const talkUrl = 'https://www.youtube.com/watch?v=talk1',
    pageReady = `document.querySelector('video').readyState >= 1`,
    wordsOf = list =>
      list
        .join(' ')
        .toLowerCase()
        .match(/[\p{L}\p{N}']+/gu) || [],
    // How much of `spoken`, in order, the collected words hold.
    coverage = (spoken, collected) => {
      let at = 0,
        found = 0;
      for (const word of spoken) {
        const next = collected.indexOf(word, at);
        if (next >= 0) {
          found++;
          at = next + 1;
        }
      }
      return found / spoken.length;
    };
  const transcriptPage = await sampleFixture(talkUrl, pageReady);
  assert.deepEqual(
    [transcriptPage.course, transcriptPage.lesson, transcriptPage.cues, transcriptPage.ad],
    ['Cleaning a Messy Export', 'Cleaning a Messy Export', [], false]
  );
  const script = await ev('lines');
  // The transcript panel is open: its rows are the cues, with their exact times, released as
  // playback reaches them; a forward seek keeps the part skipped.
  const fromPanel = [];
  await playUntil('yt-panel', 9, fromPanel);
  await ev(`document.querySelector('video').currentTime = 25`);
  await playUntil('yt-panel', 27, fromPanel);
  const reachedPanel = await finish('yt-panel', fromPanel);
  assert.ok(
    fromPanel.every(cue => cue.source === 'transcript panel'),
    JSON.stringify(fromPanel.map(cue => cue.source))
  );
  const rowsDue = script
    .map((text, i) => ({ start: 2 * i, text }))
    .filter(r => r.start <= reachedPanel);
  assert.deepEqual(
    fromPanel.map(cue => [cue.start, cue.text]),
    rowsDue.map(row => [row.start, row.text]),
    'every row up to the furthest position, once, at its time'
  );
  assert.ok(
    fromPanel.every(cue => cue.start <= reachedPanel) && rowsDue.length >= 13,
    `read up to ${reachedPanel} s`
  );
  // The panel is closed: the rolling captions on screen are merged into whole lines, each word
  // once.
  await ev(`window.closePanel(); document.querySelector('video').currentTime = 0`);
  const rolled = [];
  await playUntil('yt-rolling', 24, rolled, 2);
  const rolledEnd = await finish('yt-rolling', rolled);
  assert.ok(
    rolled.every(cue => cue.source === 'visible captions (merged lines)'),
    JSON.stringify(rolled.map(cue => cue.source))
  );
  const said = script.filter((_, i) => 2 * i <= rolledEnd),
    spoken = wordsOf(said.slice(0, -1)),
    heard = wordsOf(rolled.map(cue => cue.text));
  assert.ok(
    heard.length <= wordsOf(said).length,
    `no repeated words: ${heard.length} heard of ${wordsOf(said).length} said`
  );
  assert.ok(coverage(spoken, heard) >= 0.95, `coverage ${coverage(spoken, heard)}`);
  assert.ok(rolled.length >= 8, `${rolled.length} lines`);
  // The panel opened part-way: its rows replace what the screen gave for the same stretch, so no
  // line comes twice.
  await ev(`document.querySelector('video').currentTime = 0`);
  const mixed = [];
  await playUntil('yt-mixed', 11, mixed, 2);
  await ev(`window.openPanel()`);
  await playUntil('yt-mixed', 20, mixed, 2);
  const mixedEnd = await finish('yt-mixed', mixed);
  const mixedSaid = script.filter((_, i) => 2 * i <= mixedEnd);
  assert.ok(
    wordsOf(mixed.map(cue => cue.text)).length <= wordsOf(mixedSaid).length,
    `no repeated words: ${mixed.map(cue => cue.text).join(' | ')}`
  );
  assert.ok(
    coverage(wordsOf(mixedSaid.slice(0, -1)), wordsOf(mixed.map(cue => cue.text))) >= 0.95,
    `mixed coverage: ${mixed.map(cue => cue.text).join(' | ')}`
  );
  // Ads: nothing is collected while one plays, its clock is not the lecture's, and the lecture's
  // own cues come on after it, none lost.
  const adUrl = 'https://www.youtube.com/watch?v=adv1';
  const adPage = await sampleFixture(adUrl, pageReady);
  assert.equal(adPage.ad, false);
  const adRows = script.filter((_, i) => i % 2 === 0).map((text, i) => ({ start: 4 * i, text }));
  const beforeAd = [];
  await playUntil('yt-ad', 5.5, beforeAd);
  const lectureAt = await finish('yt-ad', beforeAd);
  assert.ok(lectureAt < 8, `played to ${lectureAt} s`);
  assert.deepEqual(
    beforeAd.map(cue => cue.text),
    adRows.filter(row => row.start <= lectureAt).map(r => r.text)
  );
  await ev(`window.startAd()`);
  await ev(`document.querySelector('video').playbackRate = 4`);
  const duringAd = [];
  for (let i = 0; ; i++) {
    const taken = await youtubeSample('yt-ad');
    assert.equal(taken.ad, true, 'the ad is reported');
    duringAd.push(...taken.cues);
    if (taken.seconds >= 13) break;
    if (i > 60) throw Error('The ad did not play.');
    await new Promise(r => setTimeout(r, 300));
  }
  assert.deepEqual(duringAd, [], 'no cue from an ad, though its clock passed rows at 8 and 12');
  await ev(`window.endAd()`);
  const afterAd = [];
  await wait(`!globalThis.__lectrailSample().ad`);
  await playUntil('yt-ad', 10, afterAd, 1);
  const lectureBack = await finish('yt-ad', afterAd);
  assert.deepEqual(
    [...beforeAd, ...afterAd].map(cue => [cue.start, cue.text]),
    adRows.filter(row => row.start <= lectureBack).map(r => [r.start, r.text]),
    'every row of the lecture, once, none from the ad'
  );
  assert.ok(
    afterAd.some(cue => cue.start === 8),
    'the lecture went on after the ad'
  );
  // LinkedIn Learning, on an address with a query string. Last, so the
  // timestamp links below seek this page's player.
  const linkedinUrl =
    'https://www.linkedin.com/learning/sample-spreadsheet-skills/reading-the-data?autoplay=true&resume=false';
  const linkedin = await sampleFixture(linkedinUrl);
  assert.deepEqual(
    [linkedin.platform, linkedin.courseId, linkedin.course, linkedin.lesson, linkedin.module],
    [
      'linkedin',
      'sample-spreadsheet-skills',
      'Sample Spreadsheet Skills',
      'Reading the data',
      'Working with data'
    ]
  );
  assert.deepEqual(
    [linkedin.sectionNumber, linkedin.lectureNumber, linkedin.lectureInSection],
    [2, null, 2],
    JSON.stringify(linkedin)
  );
  assert.equal(linkedin.lessonProvisional, false);
  // The unnumbered Introduction chapter is section 0, its video lecture 1.
  assert.deepEqual(
    linkedin.sections.map(s => [
      s.number,
      s.title,
      s.lectures.map(l => [l.title, l.number, l.current])
    ]),
    [
      [0, 'Introduction', [['Welcome', 1, false]]],
      [1, 'Getting started', [['Set up your workbook', 1, false]]],
      [
        2,
        'Working with data',
        [
          ['Importing the data', 1, false],
          ['Reading the data', 2, true],
          ['Cleaning the data', 3, false]
        ]
      ]
    ],
    JSON.stringify(linkedin.sections)
  );
  assert.deepEqual(
    linkedin.outline.map(item => item.title),
    [
      'Welcome',
      'Set up your workbook',
      'Importing the data',
      'Reading the data',
      'Cleaning the data'
    ]
  );
  // The unnumbered intro chapter is chapter 0; its one video is lecture 1 of it.
  await evaluate(
    `(()=>{document.querySelector('[aria-current]').removeAttribute('aria-current');document.querySelector('a[href*="/welcome"]').setAttribute('aria-current','true');document.querySelector('.classroom-body__video-title').textContent='Welcome';})()`
  );
  const intro = await evaluate(`globalThis.__lectrailSample()`);
  assert.deepEqual(
    [intro.module, intro.sectionNumber, intro.lectureInSection, intro.lesson],
    ['Introduction', 0, 1, 'Welcome']
  );
  // The page of a signed-in learner: the lecture's title and not "Contents", titles without what
  // only a screen reader says, and neither articles nor quizzes among the lectures. The captions
  // are drawn over the picture; with those off, the transcript's marked line gives them in view.
  const signedIn = await sampleFixture(
    'https://www.linkedin.com/learning/small-pond-basics/choosing-the-place?autoSkip=true&resume=false'
  );
  assert.deepEqual(
    [signedIn.course, signedIn.lesson, signedIn.lessonProvisional, signedIn.module],
    ['Small Pond Basics', 'Choosing the place', false, 'Introduction']
  );
  assert.deepEqual([signedIn.sectionNumber, signedIn.lectureInSection], [0, 2]);
  assert.deepEqual(
    signedIn.sections.map(s => [
      s.number,
      s.title,
      s.lectures.map(l => [l.title, l.number, l.current])
    ]),
    [
      [
        0,
        'Introduction',
        [
          ['Why a small pond', 1, false],
          ['Choosing the place', 2, true]
        ]
      ],
      [
        1,
        'Digging',
        [
          ['Marking the edge', 1, false],
          ['Your first pond video', 2, false]
        ]
      ]
    ]
  );
  assert.deepEqual(
    signedIn.outline.map(item => [item.order, item.title]),
    [
      [1, 'Why a small pond'],
      [2, 'Choosing the place'],
      [3, 'Marking the edge'],
      [4, 'Your first pond video']
    ]
  );
  const lineShown = () =>
    evaluate(`globalThis.__lectrailAdapters.adapterFor('www.linkedin.com').captionText()`);
  assert.equal(await lineShown(), 'A pond wants some shade.');
  // A pause in the speech has no caption, whatever the transcript still marks.
  await evaluate(`document.querySelector('.vjs-text-track-display').textContent=''`);
  assert.equal(await lineShown(), '');
  await evaluate(
    `(()=>{document.querySelector('.vjs-captions-active').classList.remove('vjs-captions-active');const [,on,next]=document.querySelectorAll('.content-transcript-line');on.classList.remove('content-transcript-line--active');next.classList.add('content-transcript-line--active');})()`
  );
  assert.equal(await lineShown(), 'Trees drop leaves into it.');
  // Behind another tab it keeps the line it had, however the page hides it.
  const select = (tab, shown) =>
    evaluate(
      `(()=>{for(const t of document.querySelectorAll('[role=tab]'))t.setAttribute('aria-selected',String(t.textContent==='${tab}'));document.querySelector('[role=tabpanel]').style.display='${shown}';})()`
    );
  await select('Overview', '');
  assert.equal(await lineShown(), '', 'its tab is not the selected one');
  await select('Transcript', 'none');
  assert.equal(await lineShown(), '', 'it is not shown');
  await select('Transcript', '');
  assert.equal(await lineShown(), 'Trees drop leaves into it.');
  // The second lecture of a chapter that begins with an article is its first video.
  await evaluate(
    `(()=>{const mark='classroom-toc-item--selected',old=document.querySelector('.'+mark),now=document.querySelector('a[href*="/marking-the-edge"]').closest('li');old.classList.remove(mark);old.removeAttribute('aria-current');now.classList.add(mark);now.setAttribute('aria-current','true');document.querySelector('.classroom-nav__subtitle').remove();})()`
  );
  const digging = await evaluate(`globalThis.__lectrailSample()`);
  assert.deepEqual(
    [digging.lesson, digging.module, digging.sectionNumber, digging.lectureInSection],
    ['Marking the edge', 'Digging', 1, 1]
  );
  // Without a marked video either, the page's own title names it, never a heading of the tabs.
  await evaluate(
    `(()=>{const li=document.querySelector('.classroom-toc-item--selected');li.classList.remove('classroom-toc-item--selected');li.removeAttribute('aria-current');document.title='Marking the edge | LinkedIn Learning';})()`
  );
  assert.equal((await evaluate(`globalThis.__lectrailSample()`)).lesson, 'Marking the edge');
  // The page a guest sees: the course's name in a link, only the contents list's chapters, and
  // titles without "(Locked)".
  const guest = await sampleFixture(
    'https://www.linkedin.com/learning/small-garden-basics/welcome-to-the-garden'
  );
  assert.deepEqual(
    [guest.course, guest.lesson, guest.module, guest.sectionNumber, guest.lectureInSection],
    ['Small Garden Basics', 'Welcome to the garden', 'Introduction', 0, 1]
  );
  assert.deepEqual(
    guest.sections.map(s => [s.number, s.title, s.lectures.map(l => [l.title, l.current])]),
    [
      [
        0,
        'Introduction',
        [
          ['Welcome to the garden', true],
          ['What you need', false]
        ]
      ],
      [
        1,
        'Soil',
        [
          ['What soil is made of', false],
          ['Testing your soil', false]
        ]
      ],
      [2, 'Glossaries', []],
      [3, 'Conclusion', [['Next steps', false]]]
    ],
    JSON.stringify(guest.sections)
  );
  assert.deepEqual(
    guest.outline.map(x => x.title),
    [
      'Welcome to the garden',
      'What you need',
      'What soil is made of',
      'Testing your soil',
      'Next steps'
    ]
  );
  assert.equal(
    await evaluate(`__lectrailAdapters.adapters.linkedin.captionText()`),
    'Every garden begins with its soil.'
  );
  // Where the caption covers the picture: the background painted behind its line, not the
  // player-sized box around it. A caption beside the picture covers nothing, nor does a hidden one.
  const picture = `(r=>({x:r.x,y:r.y,width:r.width,height:r.height}))(document.querySelector('video').getBoundingClientRect())`,
    boxes = () => evaluate(`__lectrailAdapters.adapters.linkedin.captionBoxes(${picture})`),
    found = await boxes(),
    painted = await evaluate(
      `(p=>{const r=document.querySelector('.vjs-text-track-cue>div').getBoundingClientRect();return {x:(r.x-p.x)/p.width,y:(r.y-p.y)/p.height,width:r.width/p.width,height:r.height/p.height}})(${picture})`
    );
  assert.equal(found.length, 2, JSON.stringify(found));
  assert.deepEqual(found[1], painted);
  assert.ok(found[0].x > painted.x && found[0].width < painted.width, 'the text inside it');
  assert.ok(painted.width < 0.7 && painted.y > 0.7, JSON.stringify(painted));
  assert.equal(
    (
      await evaluate(
        `__lectrailAdapters.adapters.linkedin.captionBoxes({x:0,y:2000,width:854,height:480})`
      )
    ).length,
    0
  );
  await evaluate(`document.querySelector('.vjs-text-track-display').style.opacity='0'`);
  assert.deepEqual(await boxes(), []);
  await evaluate(`document.querySelector('.vjs-text-track-display').style.opacity=''`);
  // Only a sample taken while recording says so.
  assert.equal('captionBoxes' in guest, false);
  assert.equal(
    (await evaluate(`__lectrailSample({recording:'smoke-boxes',language:'en'})`)).captionBoxes
      .length,
    2
  );
  const pagesDir = new URL('../fixtures/pages/', import.meta.url),
    samplesFile = new URL('samples.json', pagesDir);
  assert.deepEqual(
    (await readdir(pagesDir)).filter(file => file.endsWith('.html')).sort(),
    [...new Set(Object.values(pages))].sort(),
    'every fixture page is sampled'
  );
  if (process.env.LECTRAIL_RECORD_SAMPLES === '1') {
    const prettier = await import('prettier');
    await writeFile(
      samplesFile,
      await prettier.format(JSON.stringify(samples), {
        ...(await prettier.resolveConfig(samplesFile)),
        filepath: samplesFile.pathname
      })
    );
    console.log('Recorded the fixture page samples in tests/fixtures/pages/samples.json.');
  } else {
    const recorded = JSON.parse(await readFile(samplesFile, 'utf8'));
    assert.deepEqual(Object.keys(samples).sort(), Object.keys(recorded).sort());
    for (const [name, sample] of Object.entries(recorded))
      assert.deepEqual(samples[name], sample, `${name}: the sample differs from samples.json`);
  }
  // A link opened from Obsidian is a fresh tab: the lecture address with `lt=90`. The player must
  // start at 90 s and be seeked once, whether it has its metadata at once or only seconds after
  // the content script ran, and a seek of the learner's afterwards must stay.
  const linkPlayer = `(()=>{const n=8000*120,b=new ArrayBuffer(44+n),d=new DataView(b),w=(o,t)=>[...t].forEach((c,i)=>d.setUint8(o+i,c.charCodeAt(0)));w(0,'RIFF');d.setUint32(4,36+n,true);w(8,'WAVEfmt ');d.setUint32(16,16,true);d.setUint16(20,1,true);d.setUint16(22,1,true);d.setUint32(24,8000,true);d.setUint32(28,8000,true);d.setUint16(32,1,true);d.setUint16(34,8,true);w(36,'data');d.setUint32(40,n,true);new Uint8Array(b,44).fill(128);return URL.createObjectURL(new Blob([b],{type:'audio/wav'}));})()`;
  for (const [platform, base] of [
    ['Udemy', 'https://www.udemy.com/course/gemini-notebook/learn/lecture/5'],
    ['Coursera', 'https://www.coursera.org/learn/machine-learning/lecture/abc/welcome'],
    ['LinkedIn Learning', linkedinUrl]
  ])
    for (const late of [false, true]) {
      const what = `${platform} link seek, player ${late ? 'late' : 'at once'}`,
        at = (base.includes('#') ? base : base + '#overview') + '?lt=90';
      stage = what + ': opening';
      // A fresh tab each time: the same address again would only be a fragment navigation.
      await cdp('Page.navigate', { url: 'about:blank' });
      await until(`location.href === 'about:blank'`);
      await cdp('Page.navigate', { url: at });
      await until(`document.readyState === 'complete' && location.href === ${JSON.stringify(at)}`);
      for (const script of contentScripts) await evaluate(script);
      await evaluate(
        `(()=>{window.__seeks=0;document.addEventListener('seeking',()=>window.__seeks++,true);window.__load=()=>{const v=document.querySelector('video');v.srcObject=null;v.src=${linkPlayer};v.play().catch(()=>{});};})()`
      );
      // The content script has run and found no metadata; a late player arrives after two ticks.
      if (late) await new Promise(r => setTimeout(r, 2500));
      await evaluate(`window.__load()`);
      stage = what + ': waiting for 90 s';
      await until(
        `(()=>{const v=document.querySelector('video');return window.__seeks===1&&v.currentTime>=89&&v.currentTime<=92;})()`
      ).catch(async error => {
        const state = await evaluate(
          `(()=>{const v=document.querySelector('video');return JSON.stringify({seeks:window.__seeks,t:v.currentTime,d:v.duration,rs:v.readyState,err:v.error&&v.error.message,href:location.href,ready:!!globalThis.__lectrailLinkSeek});})()`
        );
        throw Error(error.message + ' STATE ' + state);
      });
      // Two more ticks and a late metadata event: still the one seek.
      await evaluate(`document.querySelector('video').dispatchEvent(new Event('loadedmetadata'))`);
      await new Promise(r => setTimeout(r, 2200));
      assert.equal(await evaluate('window.__seeks'), 1, `${what}: seeked more than once`);
      await evaluate(`document.querySelector('video').currentTime = 20`);
      stage = what + ': learner seek';
      await until(`window.__seeks===2`);
      await evaluate(`document.querySelector('video').dispatchEvent(new Event('loadedmetadata'))`);
      await new Promise(r => setTimeout(r, 2200));
      const [seeks, now] = await evaluate(
        `[window.__seeks, document.querySelector('video').currentTime]`
      );
      assert.ok(
        seeks === 2 && now >= 19.5 && now < 26,
        `${what}: the learner's seek was undone (${seeks} seeks, at ${now})`
      );
    }
  // Timestamp links: lt=, and hn-t= as some saved links have it, both seek the player.
  await evaluate(
    `(()=>{const v=document.querySelector('video');let t=0;Object.defineProperty(v,'duration',{get:()=>100});Object.defineProperty(v,'currentTime',{get:()=>t,set:x=>{t=x;}});location.hash='#lt=42';})()`
  );
  await until(`document.querySelector('video').currentTime === 42`);
  await evaluate(`location.hash='#overview?hn-t=17'`);
  await until(`document.querySelector('video').currentTime === 17`);
  await cdp('Fetch.disable');
  fulfil = null;
  await cdp('Page.navigate', { url: returnTo });
  await until(
    `document.readyState === 'complete' && location.href === ${JSON.stringify(returnTo)}`
  );
  console.log(
    `Course discovery passed on Udemy, Coursera, YouTube and LinkedIn Learning fixtures: lecture titles, sections, numbers, the player picture, lt/hn-t timestamp links, and full caption tracks (captions off, 2×, seeks, a shown track left shown: ${covered} of ${due.length} cues up to ${furthest.toFixed(1)} s, ${collected.length} collected).`
  );
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `
    if(location.pathname.endsWith('/offscreen.html')) {
      window.__engineListeners=[];
      window.__fixtureEpoch=Date.now();
      // A reload of this page stands for a new engine after a restart (the resume check): the
      // lesson page and the service worker answer as they would then.
      window.__fixtureSampleOverride=JSON.parse(sessionStorage.getItem('lectrail-fixture-sample')||'null');
      const local = window.chrome.storage.local;
      // The runner hands answers to this engine and writes status lines through it, as background.js does.
      window.__aiRunner(async ({jobId, owner}) => (await import('./background/ai-runner.js')).applyReply(await window.__engineCommand('apply', {jobId, owner})), async (text, error) => { await window.__engineCommand('ai-status', {text, error}); });
      window.chrome={storage:{local},runtime:{id:'fixture-extension',onMessage:{addListener(fn){window.__engineListeners.push(fn);}},sendMessage:async m=>{
        if(m.target==='workbench'){window.__statusLog?.push(m.message);return {ok:true};}
        if(String(m.type).startsWith('AI_')) return window.__aiMessage(m);
        if(m.type==='RECORDING'){(window.__recordingLog||=[]).push(m);return {value:{ok:true}};}
        // The lesson tab of a recording to resume, as background.js finds it: after a restart,
        // with no stream id until a toolbar click.
        if(m.type==='RESUME_TAB') return {value:JSON.parse(sessionStorage.getItem('lectrail-resume-tab')||'null')};
        // Google's connection as the service worker reports it, and the upload runner's wake-up.
        if(m.type==='GOOGLE_STATUS') return {value:window.__googleStatus||{connected:false}};
        if(m.type==='UPLOAD_KICK'){(window.__uploadKicks||=[]).push(Date.now());return {value:{ok:true}};}
        // The snip overlay is drawn by background.js; here the test answers for it.
        if(m.type==='SNIP'){(window.__snipRequests||=[]).push(m);return {value:{ok:true}};}
        if(m.type==='SNIP_CLOSE'){(window.__snipCloses||=[]).push(m);return {value:{ok:true}};}
        if(m.type==='SAMPLE') return {value:{video:true,platform:'youtube',url:'https://youtube.com/watch?v=engine&list=engine-course',courseId:'engine-course',course:'Engine fixture course',lesson:'Engine fixture lesson',seconds:(Date.now()-window.__fixtureEpoch)/1000,duration:180,paused:false,rate:1,cues:[{id:'engine-cue',start:0,end:60,text:'Gradient descent moves against the gradient.',source:'fixture captions'}],...(window.__fixtureGeometry||{rect:{x:0,y:0,width:800,height:450},viewport:{width:800,height:450}}),outline:[],...(window.__fixtureSampleOverride||{})}};
        return {value:{ok:true}};
      }}};
      navigator.mediaDevices.getUserMedia=async()=>{
        const canvas=document.createElement('canvas');canvas.width=800;canvas.height=450;
        const ctx=canvas.getContext('2d');ctx.fillStyle='#85af9a';ctx.fillRect(0,0,800,450);ctx.fillStyle='#173d34';ctx.fillRect(100,100,300,120);
        const media=canvas.captureStream(10);
        const audio=new AudioContext(), oscillator=audio.createOscillator(), destination=audio.createMediaStreamDestination();oscillator.connect(destination);oscillator.start();await Promise.race([audio.resume(),new Promise(r=>setTimeout(r,3000))]);
        destination.stream.getAudioTracks().forEach(t=>media.addTrack(t));
        window.__fixtureCanvas=canvas;window.__fixtureAudio=audio;
        return media;
      };
      window.__engineCommand=(type,extra={})=>new Promise(resolve=>window.__engineListeners.find(fn=>fn)({target:'engine',type,...extra},{id:'fixture-extension'},resolve));
    }
  `
  });
  await evaluate(`(async()=>{
    const db=await import('./library/db.js'),core=await import('./notes/core.js');
    await db.put('settings',core.settingsFrom({...core.DEFAULTS,noteMode:'realtime',audio:true,autoSave:false,budgets:{claude:{credit:20},openai:{credit:20}}}));
    await db.saveSession({id:'engine-session',identity:core.lessonIdentity('https://youtube.com/watch?v=engine&list=engine-course'),lessonId:'engine-lesson',courseId:'engine-course',course:'Engine fixture course',lesson:'Engine fixture lesson',platform:'youtube',url:'https://youtube.com/watch?v=engine&list=engine-course',order:1,duration:180,cues:[],frames:[],events:[],result:null,personalNotes:''});
  })()`);
  await cdp('Page.navigate', { url: base + '/offscreen.html' });
  await until(`window.__engineListeners?.length > 0`);
  const started = await evaluate(
    `window.__engineCommand('start',{sessionId:'engine-session',tabId:1,streamId:'fixture-stream'})`
  );
  assert.equal(started.ok, true, JSON.stringify(started));
  await until(
    `(async()=> (await (await import('./library/db.js')).get('session:engine-session',false)).frames.length > 0)()`
  );
  // No Generate click: new evidence must automatically produce notes.
  await until(
    `(async()=> !!(await (await import('./library/db.js')).get('session:engine-session',false)).result)()`
  );
  const imageStored = await evaluate(
    `(async()=>{const db=await import('./library/db.js');const s=await db.get('session:engine-session',false);return (await db.getAsset(s.frames[0].assetKey)).size>0;})()`
  );
  assert.equal(imageStored, true);
  const beforeFrames = await evaluate(
    `(async()=> (await (await import('./library/db.js')).get('session:engine-session',false)).frames.length)()`
  );
  await evaluate(
    `(()=>{const ctx=window.__fixtureCanvas.getContext('2d');ctx.fillStyle='#f3d18b';ctx.fillRect(0,0,800,450);})()`
  );
  await until(
    `(async()=> (await (await import('./library/db.js')).get('session:engine-session',false)).frames.length > ${beforeFrames})()`
  );
  const frameTime = await evaluate(
    `(async()=> (await (await import('./library/db.js')).get('session:engine-session',false)).frames.at(-1).seconds)()`
  );
  assert.ok(frameTime < 12, 'A changed slide should not wait for the old screenshot cooldown');
  const frameCount = () =>
    evaluate(
      `(async()=> (await (await import('./library/db.js')).get('session:engine-session',false)).frames.length)()`
    );
  // A talking head: a room, then a speaker whose head, shoulders and mouth keep moving. The cut
  // to the room is one screenshot; ten seconds of talking add at most one more.
  await evaluate(`(()=>{
    window.__drawRoom = t => {
      const c = window.__fixtureCanvas, ctx = c.getContext('2d');
      ctx.fillStyle = '#9a8f7d'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.fillStyle = '#5c4a3a'; ctx.fillRect(40, 60, 150, 260);
      const x = 400 + Math.sin(t * 1.7) * 30 + Math.sin(t * 0.6) * 12, y = 190 + Math.sin(t * 2.3) * 6;
      ctx.fillStyle = '#2b3440'; ctx.beginPath(); ctx.ellipse(x, 430, 170, 110, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#d9b38c'; ctx.beginPath(); ctx.ellipse(x, y, 70, 90, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#5a2e2e'; ctx.fillRect(x - 25, y + 40, 50, 6 + Math.abs(Math.sin(t * 9)) * 14);
    };
    window.__drawRoom(0);
  })()`);
  const beforeRoom = await frameCount();
  await until(
    `(async()=> (await (await import('./library/db.js')).get('session:engine-session',false)).frames.length > ${beforeRoom})()`
  );
  const roomFrames = await frameCount();
  await evaluate(
    `window.__talking = setInterval(() => window.__drawRoom(performance.now() / 1000), 100)`
  );
  await new Promise(resolve => setTimeout(resolve, 10000));
  await evaluate(`clearInterval(window.__talking)`);
  const talkingFrames = (await frameCount()) - roomFrames;
  assert.ok(talkingFrames <= 1, `A talking head made ${talkingFrames} screenshots in 10 s`);
  // The side panel docked: the tab is 600×800 CSS px, and tab capture letterboxes it in its
  // 800×450 frame (scale 0.5625, black bars 231.25 px wide). A slide in the 16:9 player must come
  // out as the player alone, at the player's shape, within a few seconds.
  const slideAt = Date.now();
  await evaluate(`(()=>{
    window.__fixtureGeometry = { rect: { x: 0, y: 100, width: 600, height: 337.5 }, viewport: { width: 600, height: 800 } };
    const ctx = window.__fixtureCanvas.getContext('2d'), s = 0.5625, left = (800 - 600 * s) / 2;
    window.__drawDocked = () => {
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 800, 450);
      ctx.fillStyle = '#dddddd'; ctx.fillRect(left, 0, 600 * s, 450);
      ctx.fillStyle = '#1f4fd1'; ctx.fillRect(left, 100 * s, 300 * s, 337.5 * s);
      ctx.fillStyle = '#d12f1f'; ctx.fillRect(left + 300 * s, 100 * s, 300 * s, 337.5 * s);
    };
    window.__drawDocked();
    window.__docked = setInterval(window.__drawDocked, 200);
  })()`);
  let shot;
  for (let i = 0; i < 100 && Date.now() - slideAt < 8000; i++) {
    shot = await evaluate(`(async()=>{
      const db = await import('./library/db.js'), s = await db.get('session:engine-session', false), f = s.frames.at(-1);
      const blob = f && await db.getAsset(f.assetKey);
      if (!blob) return null;
      const img = await createImageBitmap(blob), c = new OffscreenCanvas(img.width, img.height), x = c.getContext('2d');
      x.drawImage(img, 0, 0);
      const px = (u, v) => [...x.getImageData(Math.floor(u * (img.width - 1)), Math.floor(v * (img.height - 1)), 1, 1).data.slice(0, 3)];
      return { width: img.width, height: img.height, left: px(0.02, 0.5), right: px(0.98, 0.5), top: px(0.25, 0.02), bottom: px(0.75, 0.98), corner: px(0.02, 0.02) };
    })()`);
    const blue = p => p[2] > 150 && p[0] < 100,
      red = p => p[0] > 150 && p[2] < 100;
    if (shot && blue(shot.left) && blue(shot.corner) && red(shot.right)) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const slideDelay = Date.now() - slideAt;
  await evaluate(`clearInterval(window.__docked)`);
  assert.ok(slideDelay < 5000, `The slide took ${slideDelay} ms: ${JSON.stringify(shot)}`);
  assert.ok(
    Math.abs(shot.width / shot.height - 600 / 337.5) < 0.02,
    `The screenshot keeps the player's shape: ${shot.width}×${shot.height}`
  );
  assert.ok(shot.width <= 1280 && shot.height <= 720);
  assert.ok(shot.width >= 330, `Full resolution of the player area: ${shot.width}`);
  // Edges are the slide's colours: no black bars, page or sidebar.
  assert.ok(shot.top[2] > 150 && shot.bottom[0] > 150, JSON.stringify(shot));
  // A region snip of the code area, with the side panel still docked. The engine
  // takes the frame when asked and asks for the overlay (snip.js, run on a page below) over the
  // player it measured; the overlay answers with the rectangle in page pixels, and the snip is cut
  // from that frame at the code area's crop, by cropArea's math through the letterbox.
  // The canvas stream delivers a frame some time after a paint (longer on a loaded machine), and
  // the engine cuts whatever its video shows when asked. So the code area is repainted until the
  // engine's own video shows it at its centre; a fixed wait let a snip cut the previous slide.
  await evaluate(`(()=>{
    const ctx = window.__fixtureCanvas.getContext('2d'), s = 0.5625, left = (800 - 600 * s) / 2;
    window.__drawCode = () => {
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 800, 450);
      ctx.fillStyle = '#dddddd'; ctx.fillRect(left, 0, 600 * s, 450);
      ctx.fillStyle = '#1f4fd1'; ctx.fillRect(left, 100 * s, 600 * s, 337.5 * s);
      // The code area: page pixels x 120–360, y 200–320, inside the player.
      ctx.fillStyle = '#12a150'; ctx.fillRect(left + 120 * s, 200 * s, 240 * s, 120 * s);
    };
    window.__drawCode();
    window.__codePainting = setInterval(window.__drawCode, 200);
  })()`);
  const codeShown = () =>
    evaluate(`(()=>{
      const v = document.getElementById('capture'), c = document.createElement('canvas');
      c.width = v.videoWidth; c.height = v.videoHeight;
      const x = c.getContext('2d'); x.drawImage(v, 0, 0);
      const s = 0.5625, left = (800 - 600 * s) / 2, k = v.videoWidth / 800;
      const p = [...x.getImageData(Math.round((left + 240 * s) * k), Math.round(260 * s * k), 1, 1).data];
      return p[1] > 120 && p[0] < 80 && p[2] < 120;
    })()`);
  for (let i = 0; !(await codeShown()); i++) {
    assert.ok(i < 100, 'The engine video shows the code area within 10 s');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await evaluate(`clearInterval(window.__codePainting)`);
  const snipLog = () => evaluate(`window.__statusLog`);
  await evaluate(`window.__statusLog=[]`);
  // Asking twice cancels the first snip and closes its overlay.
  assert.deepEqual(await evaluate(`window.__engineCommand('snip')`), { ok: true, waiting: true });
  assert.deepEqual(await evaluate(`window.__engineCommand('snip')`), { ok: true, canceled: true });
  assert.equal(await evaluate(`window.__snipCloses.length`), 1);
  assert.ok((await snipLog()).includes('Snip canceled.'));
  assert.deepEqual(await evaluate(`window.__engineCommand('snip')`), { ok: true, waiting: true });
  const snipRequest = await evaluate(`window.__snipRequests.at(-1)`);
  assert.deepEqual(snipRequest.rect, { x: 0, y: 100, width: 600, height: 337.5 });
  assert.equal(snipRequest.visual, true);
  const framesBeforeSnip = await frameCount();
  // The screen changes while the learner draws: the snip keeps the moment it was asked for, and no
  // automatic screenshot is taken while the overlay is on the page.
  await evaluate(
    `(()=>{const ctx=window.__fixtureCanvas.getContext('2d');ctx.fillStyle='#d12f1f';ctx.fillRect(0,0,800,450);})()`
  );
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(await frameCount(), framesBeforeSnip, 'no automatic screenshot while drawing');
  const answerSnip = (tab, rect) =>
    evaluate(
      `new Promise(resolve=>window.__engineListeners.find(fn=>fn)({target:'engine',type:'snipped',token:${JSON.stringify(snipRequest.token)},rect:${JSON.stringify(rect)}},{id:'fixture-extension',tab:{id:${tab}}},resolve))`
    );
  // An answer from another tab is not the overlay's.
  await answerSnip(2, { x: 0, y: 100, width: 600, height: 337.5 });
  assert.equal(await frameCount(), framesBeforeSnip);
  const answeredAt = await evaluate(`(Date.now()-window.__fixtureEpoch)/1000`);
  await answerSnip(1, { x: 120, y: 200, width: 240, height: 120 });
  const snipped = await evaluate(`(async()=>{
    const db = await import('./library/db.js'), s = await db.get('session:engine-session', false), f = s.frames.at(-1);
    const img = await createImageBitmap(await db.getAsset(f.assetKey)), c = new OffscreenCanvas(img.width, img.height), x = c.getContext('2d');
    x.drawImage(img, 0, 0);
    const px = (u, v) => [...x.getImageData(Math.round(u * (img.width - 1)), Math.round(v * (img.height - 1)), 1, 1).data.slice(0, 3)];
    return { reason: f.reason, seconds: f.seconds, count: s.frames.length, width: img.width, height: img.height,
      samples: [px(0.03, 0.05), px(0.97, 0.05), px(0.5, 0.5), px(0.03, 0.95), px(0.97, 0.95)] };
  })()`);
  assert.equal(snipped.reason, 'Region snip');
  assert.equal(snipped.count, framesBeforeSnip + 1);
  // 240×120 page pixels at the docked scale of 0.5625: 135×67.5 frame pixels, kept at full detail.
  assert.deepEqual([snipped.width, snipped.height], [135, 68]);
  const green = p => p[1] > 120 && p[0] < 80 && p[2] < 120;
  assert.ok(snipped.samples.every(green), 'only the code area: ' + JSON.stringify(snipped));
  assert.ok(snipped.seconds <= answeredAt - 2, 'taken at the moment it was asked for');
  assert.ok((await snipLog()).some(m => /^Snip saved at \d+:\d\d\.$/.test(m)));
  // Too small to be meant: nothing is kept.
  await evaluate(`window.__engineCommand('snip')`);
  const tinyRequest = await evaluate(`window.__snipRequests.at(-1).token`);
  await evaluate(
    `new Promise(resolve=>window.__engineListeners.find(fn=>fn)({target:'engine',type:'snipped',token:${JSON.stringify(tinyRequest)},rect:{x:120,y:200,width:8,height:8}},{id:'fixture-extension',tab:{id:1}},resolve))`
  );
  assert.equal(await frameCount(), framesBeforeSnip + 1);
  assert.ok((await snipLog()).includes('Snip skipped: drag a larger area over the player.'));
  // Captions first (transcription.js): the fixture's one caption arrived at the start, so after
  // 30 s of playback without another the fallback starts on its own (`audio` is on), and sends
  // the tab audio kept since that caption.
  const fallbackState = () =>
    evaluate(
      `(async()=> (await (await import('./library/db.js')).get('engine-state')).transcription)()`
    );
  for (let i = 0; !(await fallbackState())?.active; i++) {
    assert.ok(i < 450, 'The fallback starts within 45 s: ' + JSON.stringify(await fallbackState()));
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal((await fallbackState()).trigger, 'automatic');
  assert.equal(
    providerRequests.filter(kind => kind === 'transcribe').length,
    0,
    'Nothing is sent while captions are recent'
  );
  // Captions are back (shown on screen, from now on): the fallback stops, and the audio since
  // the last segment, which those captions do not cover, is sent once.
  await evaluate(
    `window.__fixtureSampleOverride={cues:[{id:'late-caption',start:(Date.now()-window.__fixtureEpoch)/1000,end:(Date.now()-window.__fixtureEpoch)/1000+3,text:'Captions are back.',source:'fixture captions'}]}`
  );
  await until(
    `(async()=> (await (await import('./library/db.js')).get('engine-state')).transcription?.active===false)()`
  );
  await until(
    `(async()=> (await (await import('./library/db.js')).get('session:engine-session',false)).cues.some(c=>c.source.startsWith('transcribed tab audio')))()`
  );
  const transcribeCalls = providerRequests.filter(kind => kind === 'transcribe').length;
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(
    providerRequests.filter(kind => kind === 'transcribe').length,
    transcribeCalls,
    'No transcription after captions arrive'
  );
  const fallbackRecord = await evaluate(
    `(async()=> (await (await import('./library/db.js')).get('session:engine-session',false)).transcription)()`
  );
  assert.equal(fallbackRecord.trigger, 'automatic');
  assert.equal(fallbackRecord.starts, 1);
  assert.ok(Number.isFinite(fallbackRecord.stoppedAt), JSON.stringify(fallbackRecord));
  // Audio kept after the captions came back stays local when recording pauses.
  await evaluate(`window.__engineCommand('pause')`);
  // The last audio segment is transcribed after the captions' draft. It is still drafted,
  // though it is far shorter than the real-time trigger's 45 s of speech.
  await until(
    `(async()=>{const db=await import('./library/db.js');const s=await db.get('session:engine-session',false);const audio=s.cues.filter(c=>c.source.startsWith('transcribed tab audio'));return (await db.jobs()).length===0&&audio.length>0&&audio.every(c=>(s.processedCueIds||[]).includes(c.id));})()`
  );
  assert.ok(providerRequests.includes('note'));
  assert.ok(providerRequests.includes('organize'), 'A course with no subject gets one suggested');
  assert.equal(
    providerRequests.filter(kind => kind === 'transcribe').length,
    transcribeCalls,
    'Nothing more is transcribed on pause'
  );
  // A suggested subject reaches a lesson whose subject was stored empty, as in a course that
  // already has a profile. The answer is on the job, so nothing is asked.
  await evaluate(
    `(async()=>{const db=await import('./library/db.js');
    await db.updateProfiles(p=>{p.courses['youtube:subject-course']={noteMode:'realtime',organizeAsked:1};});
    await db.saveSession({id:'subject-lesson',identity:'youtube:subject-lesson',lessonId:'subject-lesson',courseId:'subject-course',course:'Subject course',lesson:'Subject lesson',module:'',order:1,subject:'',learningPath:'',platform:'youtube',url:'https://www.youtube.com/watch?v=subject-lesson',duration:60,cues:[],frames:[],events:[],result:null,personalNotes:'',created:new Date().toISOString()});
    await db.saveJob({id:'organize:youtube:subject-course',kind:'organize',sessionId:'subject-lesson',payload:{courseKey:'youtube:subject-course',platform:'youtube',courseId:'subject-course',input:{}},state:'queued',attempts:0,nextAt:0,created:Date.now(),output:{result:{subject:'Algorithms',learningPath:'Computer science'}}});
    await window.__engineCommand('recover');})()`
  );
  await until(
    `(async()=>!(await (await import('./library/db.js')).jobs()).some(j=>j.kind==='organize'))()`
  );
  assert.deepEqual(
    await evaluate(
      `(async()=>{const db=await import('./library/db.js'),s=await db.get('session:subject-lesson',false),seen=[s.subject,s.learningPath];await db.patchSession(s.id,{deletedAt:new Date().toISOString()});await db.deleteLessonsForever([s.id]);await db.updateProfiles(p=>{delete p.courses['youtube:subject-course'];});return seen;})()`
    ),
    ['Algorithms', 'Computer science'],
    'A suggested subject is stored on the lesson'
  );
  const engineSteps = await evaluate(
    `(async()=>[...new Set((await (await import('./library/db.js')).ledgerRows()).filter(r=>r.courseId==='engine-course').map(r=>r.provider+':'+r.step+':'+r.model))].sort())()`
  );
  // The course's subject and path were suggested once, on the live-draft model (organize.js).
  assert.deepEqual(engineSteps, [
    'claude:draft:claude-haiku-5-5',
    'claude:organize:claude-haiku-5-5',
    'openai:transcription:gpt-4o-mini-transcribe'
  ]);
  assert.equal(
    await evaluate(
      `(async()=> (await (await import('./library/db.js')).get('engine-state')).running)()`
    ),
    false
  );
  await until(`(async()=> (await (await import('./library/db.js')).jobs()).length === 0)()`);
  const beforeExcluded = providerRequests.filter(kind => kind === 'note').length;
  await evaluate(
    `(async()=>{const db=await import('./library/db.js');const s=await db.get('session:engine-session',false);s.frames.forEach(f=>f.excluded=true);s.processedFrameIds=[];await db.saveSession(s);await Promise.all([1,2,3].map(()=>window.__engineCommand('generate',{sessionId:s.id})));})()`
  );
  await until(`(async()=> (await (await import('./library/db.js')).jobs()).length === 0)()`);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(
    providerRequests.filter(kind => kind === 'note').length,
    beforeExcluded + 1,
    'Concurrent generation requests coalesce; excluded frames do not cause a generation loop'
  );
  // A waiting screenshot whose image is gone from local storage is skipped and said so, instead of
  // triggering a paid draft on every pass. The lesson is long quiet, so the screenshot is due.
  const beforeMissing = providerRequests.filter(kind => kind === 'note').length;
  await evaluate(
    `(async()=>{const db=await import('./library/db.js');const s=await db.get('session:engine-session',false);const frame=s.frames[0];window.__keptImage=await db.getAsset(frame.assetKey);frame.excluded=false;frame.capturedAt=0;s.lastCueAt=0;s.playClock=1e6;s.processedFrameIds=(s.processedFrameIds||[]).filter(id=>id!==frame.id);await db.saveSession(s);await db.deleteAsset(frame.assetKey);await window.__engineCommand('drafts',{sessionId:s.id});})()`
  );
  await until(
    `(async()=>{const db=await import('./library/db.js');const s=await db.get('session:engine-session',false);return (s.processedFrameIds||[]).includes(s.frames[0].id)&&/could not be read/.test((await db.get('engine-state')).message);})()`
  );
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(
    providerRequests.filter(kind => kind === 'note').length,
    beforeMissing,
    'A missing screenshot does not start a draft'
  );
  // Put the image and its exclusion back for the vault save below.
  await evaluate(
    `(async()=>{const db=await import('./library/db.js');const s=await db.get('session:engine-session',false);await db.putAsset(s.frames[0].assetKey,window.__keptImage);s.frames[0].excluded=true;await db.saveSession(s);await window.__engineCommand('changed',{sessionId:s.id});})()`
  );
  // One malformed answer is retried once with a corrective message, and the valid second answer
  // is applied; the lecture is not stopped.
  const beforeMalformed = noteBodies.length,
    ledgerBefore = await evaluate(
      `(async()=> (await (await import('./library/db.js')).ledgerRows()).filter(r=>r.courseId==='engine-course').length)()`
    );
  malformNextNotes = 1;
  await evaluate(`window.__engineCommand('generate',{sessionId:'engine-session'})`);
  await until(`(async()=> (await (await import('./library/db.js')).jobs()).length === 0)()`);
  assert.equal(
    noteBodies.length - beforeMalformed,
    2,
    'A malformed answer is retried exactly once'
  );
  assert.doesNotMatch(noteBodies[beforeMalformed], /correction\\*":/);
  assert.match(noteBodies.at(-1), /correction[^a-z]{1,6}Your previous answer/);
  assert.match(noteBodies.at(-1), /cites missing evidence/);
  assert.equal(
    await evaluate(
      `(async()=> (await (await import('./library/db.js')).ledgerRows()).filter(r=>r.courseId==='engine-course').length)()`
    ),
    ledgerBefore + 2,
    'Both attempts are in the ledger'
  );
  // A deliberately stalled provider must not hold up filesystem saving.
  holdNextResponse = true;
  releaseHeldResponse = null;
  await evaluate(`window.__engineCommand('generate',{sessionId:'engine-session'})`);
  for (let i = 0; i < 200 && !releaseHeldResponse; i++) await new Promise(r => setTimeout(r, 25));
  assert.ok(releaseHeldResponse, 'Provider request entered the held state');
  await evaluate(
    // The course's detected outline: the lecture's own section with
    // the lecture, one not noted yet and a platform count of 3, for _Course.md to list.
    `(async()=>{const db=await import('./library/db.js');const core=await import('./notes/core.js');const s=await db.get('session:engine-session',false);const p=core.lecturePlace(s);await db.put('structure:'+s.platform+':'+s.courseId,{source:'detected',sections:[{number:Number(p.sectionNumber),title:p.section,count:3,lectures:[{title:s.lesson,number:Number(p.lectureInSection),lectureNumber:null,url:''},{title:'Fixture lecture not noted yet',number:Number(p.lectureInSection)+1,lectureNumber:null,url:''}]}],updatedAt:Date.now()});const vault=await(await navigator.storage.getDirectory()).getDirectoryHandle('lane-test-vault',{create:true});await db.put('vault',vault);await db.put('vault-id','lane-test');await db.saveJob({id:'lane-save',kind:'save',sessionId:'engine-session',payload:{},state:'queued',attempts:0,nextAt:0,created:Date.now()});})()`
  );
  await until(
    `(async()=>{const db=await import('./library/db.js');return !!(await db.get('session:engine-session',false)).savedNoteName&&(await db.jobs()).some(j=>j.kind==='generate'&&j.state==='running');})()`
  );
  // The vault's layout: the note in its section's folder, named without ids,
  // the images it shows in the course's _attachments and the course's _Course.md linking it.
  // _Course.md lists the outline and progress; _notebook holds the section's
  // Gemini Notebook source.
  const laneNote = await evaluate(
    `(async()=>{const db=await import('./library/db.js');const core=await import('./notes/core.js');const s=await db.get('session:engine-session',false);const p=core.lecturePlace(s);const root=await(await navigator.storage.getDirectory()).getDirectoryHandle('lane-test-vault');const folder=async path=>{let dir=root;for(const part of path.split('/'))dir=await dir.getDirectoryHandle(part);return dir;};const parts=s.savedPath.split('/'),name=parts.pop();const text=await(await(await(await folder(parts.join('/'))).getFileHandle(name)).getFile()).text();const course=await folder(s.savedRoot);const index=await(await(await course.getFileHandle('_Course.md')).getFile()).text();const images=[];for await(const [file] of (await course.getDirectoryHandle('_attachments',{create:true})).entries())images.push(file);const link=s.savedPath.slice(s.savedRoot.length+1).split('/').map(p=>encodeURIComponent(p).replace(/[()]/g,c=>c==='('?'%28':'%29')).join('/');const source=await(await(await course.getDirectoryHandle('_notebook')).getFileHandle(p.sectionName+'.md')).getFile().then(f=>f.text());return {path:s.savedPath,root:s.savedRoot,category:s.subject||'Unsorted',heading:text.includes('# Engine fixture lesson'),linked:index.includes('('+link+')'),images:(s.result?.screenshots||[]).every(f=>images.includes(f.id+'.jpg')),index,source,place:p};})()`
  );
  assert.match(
    laneNote.path,
    /^Courses\/[^/]+\/Engine fixture course\/\d{2} [^/]+\/\d{2} Engine fixture lesson\.md$/
  );
  assert.equal(laneNote.root, `Courses/${laneNote.category}/Engine fixture course`);
  assert.deepEqual(
    [laneNote.heading, laneNote.linked, laneNote.images],
    [true, true, true],
    'The note, its _Course.md link and its images are in place'
  );
  // _Course.md: the course's id, its progress, and the section with the lecture linked and its
  // status, the one not noted yet named, and the one the platform counts but didn't list.
  const lanePlace = laneNote.place;
  assert.match(laneNote.index, /^course_id: "youtube:engine-course"$/m);
  assert.match(laneNote.index, /^- \*\*Progress:\*\* 1 of 3 lectures noted/m);
  assert.ok(
    laneNote.index.includes(`## ${lanePlace.sectionName}\n\n1 of 3 lectures noted\n\n- [`),
    laneNote.index
  );
  assert.match(laneNote.index, /\.md\) · (draft|final)\n/);
  assert.ok(
    laneNote.index.includes(
      `- ${String(Number(lanePlace.lectureInSection) + 1).padStart(2, '0')} Fixture lecture not noted yet\n- _1 more not listed yet_\n`
    ),
    laneNote.index
  );
  // The section's source: its header, the lecture under its numbered heading, plain Markdown.
  assert.ok(
    laneNote.source.startsWith(`# Engine fixture course — ${lanePlace.sectionName}\n`),
    laneNote.source
  );
  assert.match(laneNote.source, /^- \*\*Platform:\*\* YouTube$/m);
  assert.ok(laneNote.source.includes(`\n## ${lanePlace.lectureName}`), laneNote.source);
  assert.doesNotMatch(laneNote.source, /^---$|!\[\[|\]\(https?:/m);
  releaseHeldResponse();
  await until(`(async()=> (await (await import('./library/db.js')).jobs()).length===0)()`);
  // Canceling generation retains evidence and suppresses immediate automatic requeue.
  holdNextResponse = true;
  releaseHeldResponse = null;
  await evaluate(`window.__engineCommand('generate',{sessionId:'engine-session'})`);
  for (let i = 0; i < 200 && !releaseHeldResponse; i++) await new Promise(r => setTimeout(r, 25));
  assert.ok(releaseHeldResponse);
  await evaluate(
    `(async()=>{const db=await import('./library/db.js');const job=(await db.jobs()).find(j=>j.kind==='generate');await window.__engineCommand('cancel',{jobId:job.id});await (await window.__aiRunner()).cancel({jobId:job.id});})()`
  );
  await until(
    `(async()=>{const db=await import('./library/db.js');return (await db.jobs()).length===0&&(await db.get('session:engine-session',false)).generationPaused;})()`
  );
  releaseHeldResponse();
  console.log(
    'Reliability smoke passed: vault saving while generation is stalled, cancellation with retained evidence, and no immediate requeue.'
  );
  // Hybrid (hybrid.js): a stretch committed to a rewrite whose interval is up gets its rewrite once
  // no draft is due. It runs on the interval step, regroups the notes by reference and closes the
  // stretch; the engine's notes keep every section's evidence. It runs twice: with Hybrid in
  // Preferences, and with Note mode Off there and Hybrid as the course's own mode.
  const engineDb = body =>
    evaluate(`(async()=>{const db=await import('./library/db.js');${body}})()`);
  // Gives the engine's course a note mode of its own (null: it follows Preferences again), and
  // Preferences the other one.
  const setModes = (global, own) =>
    engineDb(`const core=await import('./notes/core.js');
    await db.put('settings',core.settingsFrom({...await db.get('settings'),noteMode:'${global}',noteInterval:1}));
    const profiles=(await db.get('profiles'))||{};profiles.courses={...profiles.courses};
    if(${JSON.stringify(own)}) profiles.courses['youtube:engine-course']={...profiles.courses['youtube:engine-course'],noteMode:${JSON.stringify(own)}};
    else if(profiles.courses['youtube:engine-course']) delete profiles.courses['youtube:engine-course'].noteMode;
    await db.put('profiles',profiles);`);
  for (const [global, own] of [
    ['hybrid', null],
    ['off', 'hybrid']
  ]) {
    const rewritesBefore = providerRequests.filter(kind => kind === 'rewrite').length;
    const citedBefore = await engineDb(
      `const s=await db.get('session:engine-session',false);return [...new Set(s.result.sections.flatMap(x=>x.evidenceIds))].sort();`
    );
    await setModes(global, own);
    await engineDb(`
    const s=await db.get('session:engine-session',false);
    s.generationPaused=false;
    s.playClock=Math.max(s.playClock||0,120000);
    s.hybrid={from:0,committed:true,sectionIds:s.result.sections.map(x=>x.id),savedUsd:1,lean:1,catchUp:false,rewriting:null,drafts:3,firstAt:0};
    await db.saveSession(s);
    await window.__engineCommand('drafts',{sessionId:s.id});`);
    await until(
      `(async()=>{const db=await import('./library/db.js');const s=await db.get('session:engine-session',false);return (await db.jobs()).length===0&&s.hybrid?.from===null;})()`
    );
    assert.equal(providerRequests.filter(kind => kind === 'rewrite').length, rewritesBefore + 1);
    const rewritten = await engineDb(
      `const s=await db.get('session:engine-session',false);const rows=(await db.ledgerRows()).filter(r=>r.courseId==='engine-course');return {cited:[...new Set(s.result.sections.flatMap(x=>x.evidenceIds))].sort(),summary:s.result.summary,step:rows.at(-1).step};`
    );
    assert.deepEqual(rewritten, {
      cited: citedBefore,
      summary: 'Fixture rewrite summary.',
      step: 'interval'
    });
  }
  await setModes('realtime', null);
  console.log(
    "Hybrid smoke passed: a due rewrite runs on the interval step and keeps every citation, in Preferences' mode and in the course's own."
  );
  // Interval (interval.js): new evidence opens a window and makes no call; a minute of play time
  // later (noteInterval 1) it is sent as one call on the interval step, which closes the window.
  // Run as one named scenario: a failure names its step, and the end of the script checks that it
  // completed, so a run can't pass without it.
  let intervalAt = 'starting';
  const at = name => (intervalAt = name);
  try {
    const notesBefore = providerRequests.filter(kind => kind === 'note').length;
    at('queueing a caption in Interval mode');
    await engineDb(`const core=await import('./notes/core.js');
    await db.put('settings',core.settingsFrom({...await db.get('settings'),noteMode:'interval',noteInterval:1}));
    const s=await db.get('session:engine-session',false);
    s.generationPaused=false;
    s.intervalFrom=null;
    await db.put('flush-pending:engine-session',false);
    s.playClock=600000;
    s.cues.push({id:'interval-cue-1',start:2,end:3,text:'Interval mode sends the captions of a whole interval in one call.',source:'player captions'});
    await db.saveSession(s);
    await window.__engineCommand('drafts',{sessionId:s.id});`);
    at('waiting for the window to open');
    await until(
      `(async()=>{const db=await import('./library/db.js');return (await db.get('session:engine-session',false)).intervalFrom===600000;})()`
    );
    assert.equal(
      providerRequests.filter(kind => kind === 'note').length,
      notesBefore,
      'No call until the interval has played'
    );
    at('playing a minute and waiting for the call');
    await engineDb(`const s=await db.get('session:engine-session',false);
    s.playClock=660000;
    await db.saveSession(s);
    await window.__engineCommand('drafts',{sessionId:s.id});`);
    await until(
      `(async()=>{const db=await import('./library/db.js');const s=await db.get('session:engine-session',false);return (await db.jobs()).length===0&&s.intervalFrom===null&&s.processedCueIds.includes('interval-cue-1');})()`
    );
    at('checking the call and its ledger step');
    assert.equal(providerRequests.filter(kind => kind === 'note').length, notesBefore + 1);
    assert.equal(
      await engineDb(
        `return (await db.ledgerRows()).filter(r=>r.courseId==='engine-course').at(-1).step;`
      ),
      'interval'
    );
    await engineDb(`const core=await import('./notes/core.js');
    await db.put('settings',core.settingsFrom({...await db.get('settings'),noteMode:'realtime'}));`);
    console.log(
      'Interval smoke passed: new evidence opened a window without a call, and a minute of play time later one call ran on the interval step.'
    );
    intervalSmokeDone = true;
  } catch (error) {
    throw Error(`Interval smoke failed at step "${intervalAt}": ${error.message}`, {
      cause: error
    });
  }
  // The lecture cleanup (cleanup.js): with the pass on, a lecture that was left gets one call on
  // the cleanup step once no draft is due. It regroups the notes by reference, adds the summary
  // and key terms, keeps every citation, and isn't asked for again for the same evidence. Note mode
  // is Off in Preferences and Real-time for this course, whose own mode decides.
  let cleanupAt = 'starting';
  try {
    const cleanupsBefore = providerRequests.filter(kind => kind === 'cleanup').length;
    const citedNow = await engineDb(
      `const s=await db.get('session:engine-session',false);return [...new Set(s.result.sections.flatMap(x=>x.evidenceIds))].sort();`
    );
    cleanupAt = 'leaving the lecture with the cleanup pass on';
    await setModes('off', 'realtime');
    await engineDb(`const core=await import('./notes/core.js');
    await db.put('settings',core.settingsFrom({...await db.get('settings'),cleanupPass:true}));
    const s=await db.get('session:engine-session',false);
    s.generationPaused=false;
    s.left=true;
    delete s.cleanupFor;
    await db.put('flush-pending:engine-session',false);
    await db.saveSession(s);
    await window.__engineCommand('drafts',{sessionId:s.id});`);
    cleanupAt = 'waiting for the cleanup to be applied';
    await until(
      `(async()=>{const db=await import('./library/db.js');const s=await db.get('session:engine-session',false);return (await db.jobs()).filter(j=>j.kind!=='save').length===0&&!!s.cleanupFor&&s.result.terms?.length>0;})()`
    );
    cleanupAt = 'checking the call, its ledger step and the notes';
    assert.equal(providerRequests.filter(kind => kind === 'cleanup').length, cleanupsBefore + 1);
    const cleaned = await engineDb(
      `const s=await db.get('session:engine-session',false),st=await db.get('settings');const row=(await db.ledgerRows()).filter(r=>r.courseId==='engine-course'&&r.step==='cleanup').at(-1);return {cited:[...new Set(s.result.sections.flatMap(x=>x.evidenceIds))].sort(),summary:s.result.summary,tags:s.result.tags,model:row?.model===st.models[st.provider].cleanup};`
    );
    assert.deepEqual(cleaned, {
      cited: citedNow,
      summary: 'Fixture cleanup summary.',
      tags: ['fixture-cleanup'],
      model: true
    });
    cleanupAt = 'asking again with nothing new';
    await engineDb(`await window.__engineCommand('drafts',{sessionId:'engine-session'});`);
    await until(
      `(async()=> (await (await import('./library/db.js')).jobs()).filter(j=>j.kind!=='save').length===0)()`
    );
    assert.equal(providerRequests.filter(kind => kind === 'cleanup').length, cleanupsBefore + 1);
    await engineDb(`const core=await import('./notes/core.js');
    await db.put('settings',core.settingsFrom({...await db.get('settings'),cleanupPass:false}));
    const s=await db.get('session:engine-session',false);
    s.left=false;
    await db.saveSession(s);`);
    await setModes('realtime', null);
    console.log(
      'Cleanup smoke passed: a lecture that was left got one cleanup on the cleanup step, which kept every citation and added the summary and key terms.'
    );
    cleanupSmokeDone = true;
  } catch (error) {
    throw Error(`Cleanup smoke failed at step "${cleanupAt}": ${error.message}`, {
      cause: error
    });
  }
  // Redraft from saved evidence, on a copy of the engine lecture: its saved
  // captions and screenshots replay through Real-time with the cleanup pass on OpenAI (the
  // Preferences' service is Claude, and notes are Off), every call on its real step and model. The
  // result is a new revision, the notes it replaced are kept in History, a section the learner
  // edited and My notes are exactly as they were, and a canceled redraft changes nothing.
  let redraftAt = 'starting';
  try {
    redraftAt = 'copying the lecture';
    await engineDb(`const core=await import('./notes/core.js');
    const s=await db.get('session:engine-session',false),id='redraft-session';
    const frames=[];
    for(const f of s.frames){const assetKey=id+':'+f.id;await db.putAsset(assetKey,await db.getAsset(f.assetKey));frames.push({...f,assetKey});}
    const sections=structuredClone(s.result.sections);
    sections[0].body='Edited by the learner, word for word.';
    await db.saveSession({...structuredClone(s),id,identity:core.lessonIdentity('https://youtube.com/watch?v=redraft&list=redraft-course'),lessonId:'redraft-lesson',courseId:'redraft-course',course:'Redraft fixture course',lesson:'Redraft fixture lesson',url:'https://youtube.com/watch?v=redraft&list=redraft-course',frames,left:true,result:{...s.result,sections},userEditedSectionIds:[sections[0].id],personalNotes:'My notes stay exactly as they are.',generationPaused:false});
    await db.put('settings',core.settingsFrom({...await db.get('settings'),noteMode:'off',cleanupPass:false,provider:'claude'}));`);
    const oldNotes = await engineDb(
      `const s=await db.get('session:redraft-session',false);return {result:s.result,revision:s.noteRevision,section:s.result.sections[0],notes:s.personalNotes,cues:s.cues.length,frames:s.frames.length};`
    );
    assert.ok(oldNotes.cues > 0 && oldNotes.frames > 0);
    const requestsBefore = providerRequests.length;
    redraftAt = 'replaying the saved evidence';
    assert.deepEqual(
      await evaluate(
        `window.__engineCommand('redraft',{sessionId:'redraft-session',redraft:{mode:'realtime',provider:'openai',cleanup:true}})`
      ),
      { ok: true }
    );
    await until(
      `(async()=>{const db=await import('./library/db.js');const s=await db.get('session:redraft-session',false);return (await db.jobs()).filter(j=>j.kind!=='save').length===0&&s.noteRevision>${oldNotes.revision};})()`
    );
    redraftAt = 'checking the calls, the ledger and the notes';
    const calls = providerRequests.slice(requestsBefore);
    assert.ok(calls.includes('note') && calls.at(-1) === 'cleanup', calls.join());
    const redrafted = await engineDb(
      `const s=await db.get('session:redraft-session',false),rows=(await db.ledgerRows()).filter(r=>r.courseId==='redraft-course');const revisions=(await db.allRecords('records','revision:redraft-session:')).map(([,v])=>v);return {rows:rows.map(r=>[r.provider,r.model,r.step,r.course,r.lecture,r.lectureId].join('|')),section:s.result.sections.find(x=>x.id===${JSON.stringify(oldNotes.section.id)}),notes:s.personalNotes,edited:s.userEditedSectionIds,summary:s.result.summary,revision:s.noteRevision,kept:revisions.filter(r=>r.reason==='redraft').map(r=>r.result),mode:s.noteMode,generationPaused:s.generationPaused};`
    );
    assert.equal(redrafted.rows.length, calls.length, 'Every call is in the ledger');
    assert.deepEqual(
      [...new Set(redrafted.rows)].sort(),
      [
        'openai|gpt-6-luna|draft|Redraft fixture course|Redraft fixture lesson|redraft-lesson',
        'openai|gpt-6-sol|cleanup|Redraft fixture course|Redraft fixture lesson|redraft-lesson'
      ].sort(),
      'Each call is on its own step and the chosen service’s model, for this lecture and course'
    );
    assert.deepEqual(redrafted.section, oldNotes.section, 'The edited section is untouched');
    assert.equal(redrafted.notes, oldNotes.notes);
    assert.deepEqual(redrafted.edited, [oldNotes.section.id]);
    assert.equal(redrafted.summary, 'Fixture cleanup summary.');
    assert.equal(redrafted.revision, oldNotes.revision + 1);
    assert.deepEqual(redrafted.kept, [oldNotes.result], 'History keeps the notes it replaced');
    assert.equal(redrafted.mode, '');
    assert.equal(redrafted.generationPaused, false);
    // A redraft that is canceled while a call is running leaves the notes as they are.
    redraftAt = 'canceling a redraft';
    holdNextResponse = true;
    releaseHeldResponse = null;
    await evaluate(
      `window.__engineCommand('redraft',{sessionId:'redraft-session',redraft:{mode:'interval',provider:'claude',cleanup:false}})`
    );
    for (let i = 0; i < 400 && !releaseHeldResponse; i++) await new Promise(r => setTimeout(r, 25));
    assert.ok(releaseHeldResponse, 'The redraft’s call reached the provider');
    assert.match(
      (
        await evaluate(
          `window.__engineCommand('redraft',{sessionId:'redraft-session',redraft:{mode:'realtime',provider:'claude',cleanup:false}})`
        )
      ).error,
      /already being redrafted/,
      'A second redraft of the same lecture is refused'
    );
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');const job=(await db.jobs()).find(j=>j.payload?.redraft);await window.__engineCommand('cancel',{jobId:job.id});await (await window.__aiRunner()).cancel({jobId:job.id});})()`
    );
    await until(`(async()=> (await (await import('./library/db.js')).jobs()).length===0)()`);
    releaseHeldResponse();
    await new Promise(resolve => setTimeout(resolve, 500));
    const afterCancel = await engineDb(
      `const s=await db.get('session:redraft-session',false);return {revision:s.noteRevision,jobs:(await db.jobs()).length,paused:s.generationPaused};`
    );
    assert.deepEqual(afterCancel, {
      revision: redrafted.revision,
      jobs: 0,
      paused: false
    });
    await engineDb(`const core=await import('./notes/core.js');
    await db.put('settings',core.settingsFrom({...await db.get('settings'),noteMode:'realtime'}));`);
    console.log(
      'Redraft smoke passed: saved evidence replayed through Real-time with the cleanup on OpenAI, every call ledgered on its own step and model, a new revision with the old notes in History, an edited section and My notes untouched, and a canceled redraft changed nothing.'
    );
    redraftSmokeDone = true;
  } catch (error) {
    throw Error(`Redraft smoke failed at step "${redraftAt}": ${error.message}`, {
      cause: error
    });
  }
  // Auto-advance in a course player that changes lectures without a page load: the address
  // changes first while the page still names the previous lecture. The engine switches at once
  // with a provisional title, then takes the new title and numbers when the page shows them.
  await evaluate(
    `window.__fixtureSampleOverride={sectionNumber:1,lectureNumber:1,lectureInSection:1}`
  );
  const restarted = await evaluate(
    `window.__engineCommand('start',{sessionId:'engine-session',tabId:1,streamId:'fixture-stream'})`
  );
  assert.equal(restarted.ok, true, JSON.stringify(restarted));
  await until(
    `(async()=> (await (await import('./library/db.js')).get('session:engine-session',false)).lectureNumber===1)()`
  );
  await evaluate(
    `window.__fixtureSampleOverride={url:'https://youtube.com/watch?v=engine-2&list=engine-course',sectionNumber:1,lectureNumber:1,lectureInSection:1}`
  );
  await until(
    `(async()=>{const db=await import('./library/db.js');const id=(await db.get('engine-state')).sessionId;return id!=='engine-session'&&!!(await db.get('session:'+id,false))?.pendingTitle;})()`
  );
  const provisional = await engineDb(
    `const s=await db.get('session:'+(await db.get('engine-state')).sessionId,false);return {lesson:s.lesson,number:s.lectureNumber??null};`
  );
  assert.deepEqual(provisional, { lesson: 'Engine fixture lesson', number: null });
  await evaluate(
    `window.__fixtureSampleOverride={url:'https://youtube.com/watch?v=engine-2&list=engine-course',lesson:'Second fixture lesson',sectionNumber:1,lectureNumber:2,lectureInSection:2}`
  );
  await until(
    `(async()=>{const db=await import('./library/db.js');const s=await db.get('session:'+(await db.get('engine-state')).sessionId,false);return s.lesson==='Second fixture lesson'&&s.lectureNumber===2&&!s.pendingTitle;})()`
  );
  assert.equal(
    await engineDb(`return (await db.get('session:engine-session',false)).lesson;`),
    'Engine fixture lesson',
    'The previous lecture keeps its own title'
  );
  await evaluate(`window.__engineCommand('pause')`);
  // Recording starts on the late page above: the lecture is saved under the course title as a
  // provisional title (core.js startingTitle, as the study window does), keeps it while the page
  // names only the course, and takes the lecture's own title once the sidebar shows it.
  const asSample = s => ({
    course: s.course,
    lesson: s.lesson,
    lessonProvisional: s.lessonProvisional,
    module: s.module,
    sectionNumber: s.sectionNumber,
    lectureNumber: s.lectureNumber,
    lectureInSection: s.lectureInSection
  });
  const titleUrl = 'https://youtube.com/watch?v=engine-title&list=engine-course';
  await evaluate(
    `window.__fixtureSampleOverride=${JSON.stringify({ url: titleUrl, ...asSample(lateEarly) })}`
  );
  await engineDb(
    `const core=await import('./notes/core.js');const sample=window.__fixtureSampleOverride;const named=core.startingTitle({typed:sample.lesson,detected:sample.lesson,sample});await db.saveSession({id:'title-session',identity:core.lessonIdentity(${JSON.stringify(titleUrl)}),lessonId:'title-lesson',courseId:'engine-course',course:sample.course,lesson:named.lesson,pendingTitle:named.pendingTitle,platform:'youtube',url:${JSON.stringify(titleUrl)},order:3,duration:180,cues:[],frames:[],events:[],result:null,personalNotes:''});`
  );
  const titled = await evaluate(
    `window.__engineCommand('start',{sessionId:'title-session',tabId:1,streamId:'fixture-stream'})`
  );
  assert.equal(titled.ok, true, JSON.stringify(titled));
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.deepEqual(
    await engineDb(
      `const s=await db.get('session:title-session',false);return [s.lesson,!!s.pendingTitle];`
    ),
    ['Home Energy Audits', true],
    'The course title stays provisional while the page names only the course'
  );
  await evaluate(
    `window.__fixtureSampleOverride=${JSON.stringify({ url: titleUrl, ...asSample(lateNamed) })}`
  );
  await until(
    `(async()=>{const db=await import('./library/db.js');const s=await db.get('session:title-session',false);return s.lesson==='Welcome to the course'&&!s.pendingTitle&&s.lectureNumber===1&&s.module==='Getting started';})()`
  );
  await evaluate(`window.__engineCommand('pause')`);
  // Gemini Notebook upload: with upload on and Google connected, moving
  // on to a lecture in a later section finishes the section before it once its notes are final,
  // and the engine queues that section's upload for the service worker, with the same Markdown
  // the vault's _notebook file gets.
  stage = 'Section finished: upload queued';
  const uploadUrl = n => `https://youtube.com/watch?v=upload-${n}&list=upload-course`;
  // The course has its subject and path already, so no suggestion changes its notes meanwhile.
  await engineDb(
    `const core=await import('./notes/core.js');await db.put('settings',core.settingsFrom({...await db.get('settings'),notebookUpload:true,uploadUpdates:'ask'}));const profiles=(await db.get('profiles'))||{};profiles.courses={...profiles.courses,'youtube:upload-course':{subject:'Fixture subject',learningPath:'Fixture path'}};await db.put('profiles',profiles);await db.saveSession({id:'upload-session',identity:core.lessonIdentity(${JSON.stringify(uploadUrl(1))}),lessonId:'upload-lesson',courseId:'upload-course',course:'Upload fixture course',lesson:'Upload fixture lesson',platform:'youtube',url:${JSON.stringify(uploadUrl(1))},module:'Basics',subject:'Fixture subject',learningPath:'Fixture path',sectionNumber:1,lectureNumber:1,lectureInSection:1,order:1,duration:180,cues:[],frames:[],events:[],result:null,personalNotes:''});`
  );
  await evaluate(
    `window.__googleStatus={connected:true};window.__uploadKicks=[];window.__fixtureSampleOverride={url:${JSON.stringify(uploadUrl(1))},courseId:'upload-course',course:'Upload fixture course',lesson:'Upload fixture lesson',module:'Basics',sectionNumber:1,lectureNumber:1,lectureInSection:1}`
  );
  const uploadStarted = await evaluate(
    `window.__engineCommand('start',{sessionId:'upload-session',tabId:1,streamId:'fixture-stream'})`
  );
  assert.equal(uploadStarted.ok, true, JSON.stringify(uploadStarted));
  await until(
    `(async()=>!!(await (await import('./library/db.js')).get('session:upload-session',false))?.result)()`
  );
  // Only this course counts: earlier steps left lectures in other courses, whose finished
  // sections may rightly be queued once upload is on.
  assert.deepEqual(
    await engineDb(
      `return (await db.jobs()).filter(j=>j.kind==='upload'&&j.id.startsWith('upload:youtube:upload-course')).map(j=>j.id);`
    ),
    [],
    'A section you haven’t moved past is not uploaded'
  );
  await evaluate(
    `window.__fixtureSampleOverride={url:${JSON.stringify(uploadUrl(2))},courseId:'upload-course',course:'Upload fixture course',lesson:'Second section lesson',module:'Going further',sectionNumber:2,lectureNumber:2,lectureInSection:1}`
  );
  await until(
    `(async()=>(await (await import('./library/db.js')).jobs()).some(j=>j.id==='upload:youtube:upload-course:01'))()`
  );
  const queuedUpload =
    await engineDb(`const core=await import('./notes/core.js'),source=await import('./notebook/notebook-source.js'),knowledge=await import('./library/knowledge.js');
    const job=(await db.jobs()).find(j=>j.id==='upload:youtube:upload-course:01');
    const lectures=await db.courseSessions({platform:'youtube',courseId:'upload-course'},false);
    const settings=core.settingsFrom(await db.get('settings')),profiles=(await db.get('profiles'))||{};
    const [expected]=await source.sectionSources(lectures,1,{...(await db.courseOutline({platform:'youtube',courseId:'upload-course'})),settingsFor:s=>knowledge.effectiveSettings(settings,s,profiles),course:lectures.find(s=>s.id==='upload-session')});
    const ledger=await db.getUploads('youtube:upload-course');
    const first=await db.get('session:upload-session',false);
    return {state:job.state,kind:job.kind,section:job.payload.section,parts:job.payload.sources.length,markdown:job.payload.sources[0].markdown,hash:job.payload.sources[0].hash,expected:expected?.hash,ledger:ledger.sections['01'].state,course:ledger.course,left:first.left,status:core.noteStatus(first,core.settingsFrom(await db.get('settings'))),kicks:window.__uploadKicks.length,second:(await db.jobs()).some(j=>j.id==='upload:youtube:upload-course:02')};`);
  assert.deepEqual(
    {
      state: queuedUpload.state,
      kind: queuedUpload.kind,
      section: queuedUpload.section,
      parts: queuedUpload.parts,
      ledger: queuedUpload.ledger,
      course: queuedUpload.course,
      left: queuedUpload.left,
      status: queuedUpload.status,
      second: queuedUpload.second
    },
    {
      state: 'queued',
      kind: 'upload',
      section: { number: '01', name: 'Basics', title: '01 Basics' },
      parts: 1,
      ledger: 'queued',
      course: 'Upload fixture course',
      left: true,
      status: 'final',
      second: false
    }
  );
  assert.ok(queuedUpload.markdown.startsWith('# Upload fixture course — 01 Basics\n'));
  assert.match(queuedUpload.markdown, /\n## 01 Upload fixture lesson\n/);
  assert.doesNotMatch(queuedUpload.markdown, /\(draft\)/);
  assert.equal(queuedUpload.hash, queuedUpload.expected, 'the same bytes as the _notebook file');
  assert.ok(queuedUpload.kicks >= 1, 'the service worker is woken to upload it');
  await evaluate(`window.__engineCommand('pause')`);
  await engineDb(
    `const core=await import('./notes/core.js');await db.put('settings',core.settingsFrom({...await db.get('settings'),notebookUpload:false}));for(const j of await db.jobs())if(j.kind==='upload')await db.deleteJob(j.id);`
  );
  await evaluate(`window.__googleStatus=null`);
  console.log(
    'Section upload passed in the engine: moving on to a lecture in section 2 queued section 1 once its notes were final, with the Markdown of its _notebook file, and woke the upload runner.'
  );
  // Black pictures. On an unprotected player a dark stretch is said once and
  // never blocks. On a protected one (the sample's `protected`, read from mediaKeys as above),
  // 5 s of black playback mark the lesson blocked: one notice, not one a second, while notes
  // continue from captions. The screenshot button explains, and capture looks again only after
  // 30 s of playback, then resumes once the picture is back.
  const drmUrl = 'https://youtube.com/watch?v=engine-drm&list=engine-course',
    drmSession = `(await db.get('session:drm-session',false))`,
    blockedLine = 'This player blocks screenshots. Notes continue from captions.',
    blackLine = 'The picture is black, so screenshots are skipped until it changes.',
    backLine = 'The picture is back. Screenshots continue.',
    statusLog = () => evaluate(`window.__statusLog`),
    lines = (log, line) => log.filter(m => m === line).length;
  await engineDb(
    `const core=await import('./notes/core.js');await db.saveSession({id:'drm-session',identity:core.lessonIdentity(${JSON.stringify(drmUrl)}),lessonId:'drm-lesson',courseId:'engine-course',course:'Engine fixture course',lesson:'Protected fixture lesson',platform:'youtube',url:${JSON.stringify(drmUrl)},order:4,duration:180,cues:[],frames:[],events:[],result:null,personalNotes:''});`
  );
  await evaluate(
    `window.__fixtureGeometry=null;window.__fixtureSampleOverride={url:${JSON.stringify(drmUrl)},protected:false};window.__statusLog=[]`
  );
  const drmStarted = await evaluate(
    `window.__engineCommand('start',{sessionId:'drm-session',tabId:1,streamId:'fixture-stream'})`
  );
  assert.equal(drmStarted.ok, true, JSON.stringify(drmStarted));
  // The canvas, painted every 200 ms: black, or a slide of the given colour.
  await evaluate(`(()=>{
    const ctx = window.__fixtureCanvas.getContext('2d');
    window.__paint = colour => {
      clearInterval(window.__painting);
      const draw = () => {
        ctx.fillStyle = colour; ctx.fillRect(0, 0, 800, 450);
        if (colour !== '#000') { ctx.fillStyle = '#1f4fd1'; ctx.fillRect(120, 90, 360, 200); }
      };
      draw();
      window.__painting = setInterval(draw, 200);
    };
    window.__paint('#000');
  })()`);
  await until(`window.__statusLog.includes(${JSON.stringify(blackLine)})`);
  await new Promise(resolve => setTimeout(resolve, 2500));
  let log = await statusLog();
  assert.equal(lines(log, blackLine), 1, 'An unprotected dark stretch is said once: ' + log);
  assert.ok(!log.some(m => /^Capture continues/.test(m)), log.join('\n'));
  assert.equal(await engineDb(`return ${drmSession}.screenshotsBlocked ?? null;`), null);
  await evaluate(`window.__paint('#d12f1f')`);
  await until(`window.__statusLog.includes(${JSON.stringify(backLine)})`);
  await until(
    `(async()=>{const db=await import('./library/db.js');return ${drmSession}.frames.length>0;})()`
  );
  // The same lesson, now on a protected player.
  await evaluate(
    `window.__fixtureSampleOverride={url:${JSON.stringify(drmUrl)},protected:true};window.__statusLog=[];window.__paint('#000')`
  );
  const blackAt = Date.now();
  await until(
    `(async()=>{const db=await import('./library/db.js');const b=${drmSession}.screenshotsBlocked;return !!b&&b.until==null;})()`
  );
  const blockedAt = Date.now();
  assert.ok(blockedAt - blackAt >= 4500, `Blocked after ${blockedAt - blackAt} ms of black`);
  // Notes continue from captions while screenshots are blocked: new speech is drafted at once,
  // without waiting for a screenshot. (The slide taken before the block rides with it.)
  const drmNotes = noteBodies.length,
    drmFrames = await engineDb(`return ${drmSession}.frames.length;`),
    drmCue = 'The protected player keeps its captions.';
  await evaluate(
    `window.__fixtureSampleOverride={...window.__fixtureSampleOverride,cues:[{id:'drm-cue',start:60,end:120,text:${JSON.stringify(drmCue)},source:'fixture captions'}]}`
  );
  await until(
    `(async()=>{const db=await import('./library/db.js');return (${drmSession}.processedCueIds||[]).includes('drm-cue');})()`
  );
  const blockedDraft = noteBodies.slice(drmNotes).find(body => body.includes(drmCue));
  assert.ok(blockedDraft, 'The captions were drafted while screenshots were blocked');
  assert.deepEqual(
    await engineDb(
      `const s=${drmSession};return [s.frames.length,s.screenshotsBlocked.until??null];`
    ),
    [drmFrames, null],
    'No screenshot was taken and the lesson is still blocked'
  );
  const manualShot = await evaluate(`window.__engineCommand('capture')`);
  assert.equal(
    manualShot.error,
    'This player blocks screenshots, so none can be taken. Notes continue from captions.'
  );
  // A snip explains why it can't work, and no overlay is drawn.
  const overlaysBefore = await evaluate(`window.__snipRequests.length`);
  assert.equal(
    (await evaluate(`window.__engineCommand('snip')`)).error,
    'This player blocks screenshots, so no region can be snipped. Notes continue from captions.'
  );
  assert.equal(await evaluate(`window.__snipRequests.length`), overlaysBefore);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, blockedAt + 6000 - Date.now())));
  log = await statusLog();
  assert.equal(lines(log, blockedLine), 1, 'One notice, not one per second: ' + log);
  assert.ok(!log.some(m => m === blackLine || /^Capture continues/.test(m)), log.join('\n'));
  assert.equal(await engineDb(`return (await db.get('engine-state')).running;`), true);
  // The picture comes back; capture finds it at its next look, 30 s of playback after the block.
  const blockedFrames = await engineDb(`return ${drmSession}.frames.length;`);
  await evaluate(`window.__paint('#f3d18b')`);
  for (let i = 0; i < 400; i++) {
    const back = await engineDb(
      `const s=${drmSession};return s.screenshotsBlocked.until!=null&&s.frames.length>${blockedFrames};`
    );
    if (back) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const resumedAfter = Date.now() - blockedAt;
  assert.ok(
    resumedAfter >= 28000 && resumedAfter < 40000,
    `Capture resumed ${resumedAfter} ms after the block`
  );
  log = await statusLog();
  assert.deepEqual(
    [lines(log, blockedLine), lines(log, backLine)],
    [1, 1],
    'Blocked once, then back once: ' + log
  );
  assert.equal(
    await engineDb(`return ${drmSession}.playerProtected;`),
    true,
    'The lesson records a protected player for the capture report'
  );
  await evaluate(`clearInterval(window.__painting)`);
  await evaluate(`window.__engineCommand('pause')`);
  // Ads: while the sample says an ad is playing, the engine takes no
  // screenshot, adds no cue and does not move the play clock, and says so once; when the ad is
  // over, capture goes on with what the lecture shows and its cues.
  const engineAdUrl = 'https://youtube.com/watch?v=engine-ad&list=engine-course',
    adSession = `(await db.get('session:ad-session',false))`,
    adOverStatus = 'Recording lesson evidence. The ad is over.',
    adStatus = 'An ad is playing. Capture continues when the lecture returns.';
  await dbWithin(
    `const core=await import('./notes/core.js');await db.saveSession({id:'ad-session',identity:core.lessonIdentity(${JSON.stringify(engineAdUrl)}),lessonId:'ad-lesson',courseId:'engine-course',course:'Engine fixture course',lesson:'Ad fixture lesson',platform:'youtube',url:${JSON.stringify(engineAdUrl)},order:5,duration:180,cues:[],frames:[],events:[],result:null,personalNotes:''});`
  );
  await ev(
    `window.__fixtureSampleOverride={url:${JSON.stringify(engineAdUrl)},ad:false};window.__statusLog=[]`
  );
  const adStarted = await ev(
    `window.__engineCommand('start',{sessionId:'ad-session',tabId:1,streamId:'fixture-stream'})`
  );
  assert.equal(adStarted.ok, true, JSON.stringify(adStarted));
  await ev(`window.__paint('#f3d18b')`);
  await wait(
    `(async()=>{const db=await import('./library/db.js');return ${adSession}.frames.length>0;})()`
  );
  const adBefore = await dbWithin(
    `const s=${adSession};return [s.frames.length,s.playClock||0,s.cues.length];`
  );
  const adCue = 'This sentence belongs to the lecture, said as the ad ends.';
  await ev(
    `window.__fixtureSampleOverride={url:${JSON.stringify(engineAdUrl)},ad:true,cues:[{id:'ad-cue',start:70,end:80,text:${JSON.stringify(adCue)},source:'fixture captions'}]};(()=>{clearInterval(window.__painting);const ctx=window.__fixtureCanvas.getContext('2d'),draw=()=>{ctx.fillStyle='#1f9d55';ctx.fillRect(0,0,800,450);ctx.fillStyle='#ffffff';ctx.fillRect(420,220,330,180);};draw();window.__painting=setInterval(draw,200);})()`
  );
  await wait(`window.__statusLog.includes(${JSON.stringify(adStatus)})`);
  await new Promise(resolve => setTimeout(resolve, 4000));
  assert.deepEqual(
    await dbWithin(`const s=${adSession};return [s.frames.length,s.playClock||0,s.cues.length];`),
    adBefore,
    'during an ad: no screenshot, no cue, the play clock still'
  );
  log = await statusLog();
  assert.equal(lines(log, adStatus), 1, 'The ad is said once: ' + log);
  assert.equal(await dbWithin(`return (await db.get('engine-state')).running;`), true);
  assert.equal(
    (await ev(`window.__engineCommand('capture')`)).error,
    'Screenshot skipped: an ad is playing.'
  );
  assert.equal(
    (await ev(`window.__engineCommand('snip')`)).error,
    'Snip skipped: an ad is playing.'
  );
  await ev(`window.__fixtureSampleOverride={...window.__fixtureSampleOverride,ad:false}`);
  await wait(
    `(async()=>{const db=await import('./library/db.js');const s=${adSession};return s.cues.some(c=>c.text===${JSON.stringify(adCue)});})()`
  );
  await wait(
    `(async()=>{const db=await import('./library/db.js');return ${adSession}.frames.length>${adBefore[0]};})()`
  );
  log = await statusLog();
  assert.equal(lines(log, adOverStatus), 1, 'The end of the ad is said once: ' + log);
  await ev(`clearInterval(window.__painting)`);
  await ev(`window.__engineCommand('pause')`);
  // Resume after a restart (resume.js). The lecture records again; then this
  // page loads anew, as a new engine does after a browser restart, and Chrome gives no stream id
  // until a click on the toolbar icon. The lecture carries on in the same note from captions, and
  // says so; the click ('attach') brings screenshots back, and the screen kept before the restart
  // is not kept again.
  const resumeSlide = `(()=>{const ctx=window.__fixtureCanvas.getContext('2d'),draw=()=>{ctx.fillStyle='#f3d18b';ctx.fillRect(0,0,800,450);ctx.fillStyle='#1f4fd1';ctx.fillRect(120,90,360,200);};clearInterval(window.__painting);draw();window.__painting=setInterval(draw,200);})()`;
  const framesBefore = await dbWithin(`return ${adSession}.frames.length;`);
  const adAgain = await ev(
    `window.__engineCommand('start',{sessionId:'ad-session',tabId:1,streamId:'fixture-stream'})`
  );
  assert.equal(adAgain.ok, true, JSON.stringify(adAgain));
  await ev(resumeSlide);
  // The slide is kept, and the tracker's state written for a resume: nothing new for 3 s.
  let keptBefore = -1;
  for (let steady = 0, started = Date.now(); steady < 3;) {
    if (Date.now() - started > 20000) throw Error('Timed out waiting for the slide to be kept');
    await new Promise(resolve => setTimeout(resolve, 1000));
    const now = await dbWithin(
      `const r=await db.get('recording');return r?.sessionId==='ad-session'&&r.visuals?.retained?.length?${adSession}.frames.length:-1;`
    );
    steady = now > framesBefore && now === keptBefore ? steady + 1 : 0;
    keptBefore = now;
  }
  const beforeRestart = await dbWithin(`return {playClock:${adSession}.playClock||0};`);
  await ev(
    `sessionStorage.setItem('lectrail-fixture-sample',JSON.stringify({url:${JSON.stringify(engineAdUrl)},ad:false}));sessionStorage.setItem('lectrail-resume-tab',JSON.stringify({tabId:1,streamId:null}))`
  );
  await reload();
  await wait(`window.__engineListeners?.length > 0`);
  const captionsOnlyLine = RESUME_TEXT.captionsOnly('Ad fixture lesson');
  await wait(
    `(async()=>{const e=await (await import('./library/db.js')).get('engine-state');return e?.running&&e.sessionId==='ad-session'&&e.needsCapture&&e.message===${JSON.stringify(captionsOnlyLine)};})()`
  );
  assert.deepEqual(
    await ev(`window.__recordingLog.at(-1)`),
    {
      target: 'background',
      type: 'RECORDING',
      running: true,
      lecture: 'Ad fixture lesson',
      screenshots: false
    },
    'The badge says recording from captions'
  );
  await new Promise(resolve => setTimeout(resolve, 3000));
  const captionsOnly = await dbWithin(
    `const s=${adSession};return {frames:s.frames.length,playClock:s.playClock||0,left:!!s.left};`
  );
  assert.equal(captionsOnly.frames, keptBefore, 'No screenshot without the tab');
  assert.ok(captionsOnly.playClock > beforeRestart.playClock, 'The play clock goes on');
  assert.equal(captionsOnly.left, false);
  assert.equal(
    (await ev(`window.__engineCommand('capture')`)).error,
    RESUME_TEXT.needsClick,
    'Capture screenshot says what to click'
  );
  // The toolbar click: the tab's stream again. The same slide is on screen.
  await ev(
    `(()=>{const original=navigator.mediaDevices.getUserMedia;navigator.mediaDevices.getUserMedia=async(...a)=>{const media=await original(...a);${resumeSlide};return media;};})()`
  );
  const attached = await ev(`window.__engineCommand('attach',{tabId:1,streamId:'fixture-stream'})`);
  assert.deepEqual(attached, { ok: true, attached: true });
  await wait(
    `(async()=>{const e=await (await import('./library/db.js')).get('engine-state');return e?.running&&!e.needsCapture&&e.message===${JSON.stringify(RESUME_TEXT.screenshots)};})()`
  );
  await new Promise(resolve => setTimeout(resolve, 4000));
  assert.equal(
    await dbWithin(`return ${adSession}.frames.length;`),
    keptBefore,
    'The slide kept before the restart is not kept again'
  );
  await ev(`${resumeSlide.replace('#f3d18b', '#9fd3c7')}`);
  await wait(
    `(async()=>{const db=await import('./library/db.js');return ${adSession}.frames.length>${keptBefore};})()`
  );
  await ev(`clearInterval(window.__painting)`);
  await ev(`window.__engineCommand('pause')`);
  assert.equal(await dbWithin(`return (await db.get('recording')) ?? null;`), null);
  await ev(
    `sessionStorage.removeItem('lectrail-fixture-sample');sessionStorage.removeItem('lectrail-resume-tab')`
  );
  console.log(
    'Resume smoke passed: a new engine carried on with the recording lecture in the same note from captions, said so, kept no screenshot until the toolbar click, then took screenshots again without keeping the earlier slide twice.'
  );
  // Recording that ends, moves on or is refused. The blocks below
  // share these helpers. Their course has its subject and path, so no suggestion is asked.
  const endUrl = (id, course = 'end-course') => `https://youtube.com/watch?v=${id}&list=${course}`,
    endDb = body => dbWithin(body),
    engineState = () => endDb(`return (await db.get('engine-state')) ?? null;`),
    storedLesson = id => endDb(`return (await db.get('session:${id}',false)) ?? null;`),
    resumeRecordId = () => endDb(`return (await db.get('recording'))?.sessionId ?? null;`),
    second = (n = 1) => new Promise(resolve => setTimeout(resolve, n * 1000));
  await endDb(
    `const profiles=(await db.get('profiles'))||{};const own={subject:'Fixture subject',learningPath:'Fixture path'};profiles.courses={...profiles.courses,'youtube:end-course':own,'youtube:other-course':own};await db.put('profiles',profiles);`
  );
  await ev(`(()=>{
    // What the engine asks for and says, with the lesson page's answer replaced when a test needs it.
    window.__statusLog=[];window.__recordingLog=[];window.__updates=[];
    const send=chrome.runtime.sendMessage;
    chrome.runtime.sendMessage=async m=>{
      if(m.target==='workbench')window.__updates.push(m);
      if(m.type==='SAMPLE'&&window.__sampleReply){const answer=window.__sampleReply(m);if(answer)return answer;}
      return send(m);
    };
    // The stream the engine records, to end its capture as Chrome does.
    const media=navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia=async(...a)=>(window.__fixtureMedia=await media(...a));
    // A new slide on the lesson page.
    window.__slide=colour=>{clearInterval(window.__painting);const ctx=window.__fixtureCanvas.getContext('2d'),draw=()=>{ctx.fillStyle=colour;ctx.fillRect(0,0,800,450);ctx.fillStyle='#173d34';ctx.fillRect(100,100,300,120);};draw();window.__painting=setInterval(draw,200);};
    // Every task as it is stored, by kind, whether or not it is done by the time a test looks.
    window.__jobKinds=[];
    const put=IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put=function(value,...rest){
      if(this.name==='jobs')window.__jobKinds.push(value.kind);
      const request=put.call(this,value,...rest);
      // Storage full, as Chrome 159 answers it: the transaction is undone when it would commit,
      // with an error that has no message of its own.
      if(window.__storageFull?.(this.name,rest[0]))queueMicrotask(()=>{const tx=this.transaction;
        try{Object.defineProperty(tx,'error',{value:new DOMException('','QuotaExceededError')});tx.abort();}catch{}});
      return request;
    };
  })()`);
  // A lesson stored under the id the engine makes from its address (engine.js hash), so moving on
  // to that address finds it.
  const storeLesson = (id, extra = {}, course = 'end-course') =>
    endDb(
      `const core=await import('./notes/core.js');const url=${JSON.stringify(endUrl(id, course))},identity=core.lessonIdentity(url);const lessonId=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(identity)))].map(b=>b.toString(16).padStart(2,'0')).join('').slice(0,12);await db.saveSession({id:'${id}',identity,lessonId,courseId:'${course}',course:'Ending course',lesson:'Lesson ${id}',platform:'youtube',url,subject:'Fixture subject',learningPath:'Fixture path',order:1,duration:180,cues:[],frames:[],events:[],result:null,personalNotes:'',...${JSON.stringify(extra)}});`
    );
  const showLesson = (id, extra = {}, course = 'end-course') =>
    ev(
      `window.__fixtureSampleOverride=${JSON.stringify({ url: endUrl(id, course), courseId: course, course: 'Ending course', lesson: `Lesson ${id}`, cues: [], ...extra })}`
    );
  const startLesson = async (id, extra = {}) => {
    await showLesson(id, extra);
    const reply = await ev(
      `window.__engineCommand('start',{sessionId:'${id}',tabId:1,streamId:'fixture-stream'})`
    );
    assert.equal(reply.ok, true, JSON.stringify(reply));
  };
  const speech = (id, start, end, text) => ({ id, start, end, text, source: 'fixture captions' });
  // What a full storage says (db.js writeError).
  const fullLine =
    'Storage is full, so recording stops and nothing new is saved. Everything saved so far is kept. Back up your library, free device storage, then try again.';
  const setSettings = change =>
    endDb(
      `const core=await import('./notes/core.js');await db.put('settings',core.settingsFrom({...await db.get('settings'),...${JSON.stringify(change)}}));`
    );
  const stopped = () =>
    wait(
      `(async()=>!(await (await import('./library/db.js')).get('engine-state'))?.running&&window.__recordingLog.at(-1)?.running===false)()`
    );

  // A lesson recorded in a playlist, resumed while its video plays on its own page: it keeps its
  // course, place, sections and outline. A lesson of another site saved with a time in its address
  // goes on at the address without it.
  stage = 'A lesson outside its course';
  {
    await storeLesson('outside', { orderProvisional: true, order: 4 });
    await endDb(
      `await db.put('outline:youtube:end-course',{source:'detected',items:[{title:'Kept'}]});`
    );
    const before = await endDb(`return (await db.get('structure:youtube:end-course'))??null;`),
      page = {
        url: 'https://youtube.com/watch?v=outside',
        courseId: 'outside',
        course: 'Lesson outside',
        lesson: 'Lesson outside',
        sectionNumber: 1,
        lectureNumber: 1,
        lectureInSection: 1,
        sections: [{ number: 1, name: 'Lesson outside', lectures: [{ title: 'Lesson outside' }] }],
        outline: [{ title: 'Another list' }]
      };
    await startLesson('outside', {
      ...page,
      cues: [speech('outside-1', 0, 4, 'Said on its own.')]
    });
    await wait(
      `(async()=>(await (await import('./library/db.js')).get('session:outside',false)).cues.length===1)()`
    );
    const lesson = await storedLesson('outside');
    assert.deepEqual(
      [lesson.courseId, lesson.course, lesson.order, lesson.lectureNumber ?? null],
      ['end-course', 'Ending course', 4, null]
    );
    assert.deepEqual(
      await endDb(
        `return [(await db.get('structure:youtube:end-course'))??null,(await db.get('outline:youtube:end-course')).items];`
      ),
      [before, [{ title: 'Kept' }]]
    );
    await ev(`window.__engineCommand('pause')`);
    await endDb(`await db.remove('outline:youtube:end-course');`);
    await storeLesson('web-timed', {
      platform: 'web',
      identity: 'web:https://academy.test/watch?lesson=7&t=90',
      url: 'https://academy.test/watch?lesson=7&t=90',
      courseId: 'academy.test'
    });
    await startLesson('web-timed', {
      platform: 'web',
      url: 'https://academy.test/watch?lesson=7&t=300',
      courseId: 'academy.test',
      cues: [speech('web-1', 0, 4, 'Said on another site.')]
    });
    await wait(
      `(async()=>(await (await import('./library/db.js')).get('session:web-timed',false)).cues.length===1)()`
    );
    assert.equal((await engineState()).sessionId, 'web-timed');
    await ev(`window.__engineCommand('pause')`);
    console.log(
      'A lesson outside its course passed: its place, sections and outline kept while its video played on its own page, and a lesson saved with a time in its address resumed without it.'
    );
  }

  // The page stops showing a player: recording waits for the next one, saying so, and pauses after
  // a minute without a video. A moment without one is nothing.
  stage = 'A page without a player';
  {
    const waits =
        'This page has no video right now. Recording waits up to a minute for the next one, then it pauses.',
      back = 'Recording lesson evidence. The video is back.',
      said = text => ev(`window.__statusLog.filter(m=>m===${JSON.stringify(text)}).length`),
      // A finished note task may write its own line right after.
      saying = text => wait(`window.__statusLog.includes(${JSON.stringify(text)})`),
      gone = () => ev(`window.__fixtureSampleOverride={video:false,rect:null}`);
    await storeLesson('gone-1');
    await startLesson('gone-1', { seconds: 20, cues: [speech('gone-1a', 15, 20, 'Before.')] });
    await wait(
      `(async()=>(await (await import('./library/db.js')).get('session:gone-1',false)).lastSeconds===20)()`
    );
    // A moment without a player, as while the page changes a part of itself.
    await ev(`window.__statusLog=[]`);
    await gone();
    await second(1.5);
    await showLesson('gone-1', { seconds: 21.5 });
    await second(1.5);
    assert.deepEqual([await said(waits), await said(back)], [0, 0]);
    assert.deepEqual((await storedLesson('gone-1')).events, []);
    // Gone for longer, and back further on: the part between is marked as missing.
    await gone();
    await saying(waits);
    assert.equal((await engineState()).running, true);
    const refused = await ev(`window.__engineCommand('capture')`);
    assert.equal(refused.error, 'No accessible video player.');
    const snipRefused = await ev(`window.__engineCommand('snip')`);
    assert.equal(snipRefused.error, 'No accessible video player.');
    await showLesson('gone-1', { seconds: 80, cues: [speech('gone-1b', 78, 80, 'After.')] });
    await wait(
      `(async()=>(await (await import('./library/db.js')).get('session:gone-1',false)).cues.length===2)()`
    );
    assert.equal(await said(back), 1);
    assert.deepEqual((await storedLesson('gone-1')).events, [
      'Seek near 80.0 seconds: intervening content may be missing.'
    ]);
    // The next video is another lecture: recording moves on to it.
    await gone();
    await wait(`window.__statusLog.filter(m=>m===${JSON.stringify(waits)}).length===2`);
    await showLesson('gone-2', { seconds: 3 });
    await saying('Moved to the next lesson. Its own notes and evidence are active.');
    const next = await engineState();
    assert.notEqual(next.sessionId, 'gone-1');
    assert.equal(next.running, true);
    assert.equal((await storedLesson('gone-1')).left, true);
    // No video for a minute: it pauses and says why. The clock is moved instead of waiting.
    await gone();
    await wait(`window.__statusLog.filter(m=>m===${JSON.stringify(waits)}).length===3`);
    await ev(
      `(()=>{const now=Date.now.bind(Date);window.__realNow=Date.now;Date.now=()=>now()+60000;})()`
    );
    await stopped();
    await wait(
      `(async()=>(await (await import('./library/db.js')).get('engine-state')).message==='The video player is unavailable. Capture was paused with its checkpoint retained.')()`
    );
    await ev(`Date.now=window.__realNow`);
    assert.equal(await resumeRecordId(), null);
    // Starting again starts a wait of its own.
    await startLesson('gone-1', { seconds: 81 });
    await gone();
    await second(1.5);
    assert.equal((await engineState()).running, true);
    await ev(`window.__engineCommand('pause')`);
    console.log(
      'A page without a player passed: a moment without one is nothing, then recording says it waits, goes on with a gap or in the next lecture, refuses a screenshot in plain words, and pauses after a minute.'
    );
  }

  // A course player changes its address first and its video a moment later: until then the page
  // still shows the recorded lecture's video, with its length and its captions.
  stage = 'A new address before its video';
  {
    const old = [speech('read-1a', 2, 6, 'Old one.'), speech('read-1b', 170, 178, 'Old two.')],
      again = tag => old.map(cue => ({ ...cue, id: cue.id + tag })),
      moved = 'Moved to the next lesson. Its own notes and evidence are active.',
      saidMoved = () => ev(`window.__statusLog.filter(m=>m===${JSON.stringify(moved)}).length`),
      current = async () => storedLesson((await engineState()).sessionId),
      movedTo = title =>
        wait(
          `(async()=>{const db=await import('./library/db.js');return (await db.get('session:'+(await db.get('engine-state')).sessionId,false))?.lesson===${JSON.stringify(title)}})()`
        ),
      titles = () => endDb(`return (await db.sessions()).map(s=>s.lesson);`);
    // The course was started before its page showed its name: the id stood in for it.
    await storeLesson('read-1', { course: 'end-course' });
    await startLesson('read-1', { seconds: 180, duration: 180, paused: true, cues: old });
    await wait(
      `(async()=>(await (await import('./library/db.js')).get('session:read-1',false)).cues.length===2)()`
    );
    assert.equal((await storedLesson('read-1')).course, 'Ending course');
    await ev(`window.__statusLog=[]`);
    // A reading follows: its address, the ended video for two ticks, then no video.
    await showLesson('reading', { seconds: 180, duration: 180, paused: true, cues: again('r') });
    await second(2.5);
    assert.equal((await engineState()).sessionId, 'read-1');
    await ev(`window.__fixtureSampleOverride={video:false,rect:null}`);
    await wait(`window.__statusLog.some(m=>m.startsWith('This page has no video right now.'))`);
    assert.equal((await engineState()).sessionId, 'read-1');
    assert.equal(await saidMoved(), 0);
    assert.equal((await storedLesson('read-1')).cues.length, 2);
    // The next lecture's own video: a lesson of its own, with only its own captions.
    await showLesson('read-2', {
      seconds: 2,
      duration: 90,
      cues: [speech('read-2a', 0, 2, 'New.')]
    });
    await movedTo('Lesson read-2');
    await wait(
      `(async()=>{const db=await import('./library/db.js');return (await db.get('session:'+(await db.get('engine-state')).sessionId,false)).lastSeconds===2})()`
    );
    // Left while it plays: the video plays on under the next address for a moment.
    await showLesson('read-3', { seconds: 3, duration: 90, cues: again('s') });
    await second(2.5);
    assert.equal((await current()).lesson, 'Lesson read-2');
    await showLesson('read-3', {
      seconds: 1,
      duration: 60,
      cues: [speech('read-3a', 0, 1, 'Newer.')]
    });
    await movedTo('Lesson read-3');
    await wait(
      `(async()=>{const db=await import('./library/db.js');return (await db.get('session:'+(await db.get('engine-state')).sessionId,false)).cues.length===1})()`
    );
    assert.equal((await current()).cues[0].text, 'Newer.');
    // A site that goes on playing one video under another address: a new lesson, once the wait is
    // over, and the page hands over the video's captions again.
    await ev(
      `window.__asked=[];window.__sampleReply=m=>{if(m.captions)window.__asked.push(m.captions.recording);}`
    );
    await showLesson('read-4', { seconds: 2, duration: 60 });
    await second(2.5);
    assert.equal((await current()).lesson, 'Lesson read-3');
    await ev(
      `(()=>{const now=Date.now.bind(Date);window.__realNow=Date.now;Date.now=()=>now()+10000;})()`
    );
    await movedTo('Lesson read-4');
    await second(1.5);
    await ev(`Date.now=window.__realNow;window.__sampleReply=null`);
    assert.equal(await ev(`new Set(window.__asked).size`), 2);
    assert.equal((await titles()).includes('Lesson reading'), false);
    await ev(`window.__engineCommand('pause')`);
    console.log(
      "A new address before its video passed: a reading makes no lesson, the next lecture gets none of the last one's captions, a video that plays on is a new lesson after ten seconds, and the course's name replaces its id."
    );
  }

  // Storage full. Chrome refuses the lesson's save: recording ends, and every place that
  // shows it says so. The badge's message says it stopped, the state isn't recording, and the
  // status line says what to do; what was stored before stays, and with room again it carries on.
  // Two cases: only the lesson no longer fits, and nothing at all does, so not even the state
  // record can be written. Then the old record, which says recording, is removed, the state goes
  // to the open windows with the message, and it is stored once there is room.
  stage = 'Storage full';
  await storeLesson('full-1', { personalNotes: 'My own words.' });
  for (const [what, full] of [
    ['the lesson no longer fits', `(store,key)=>String(key).startsWith('session:')`],
    ['nothing fits', `()=>true`]
  ]) {
    await startLesson('full-1', {
      cues: [speech('full-cue', 0, 5, 'Said before storage ran out.')]
    });
    await wait(
      `(async()=>(await (await import('./library/db.js')).get('session:full-1',false)).cues.length===1)()`
    );
    await ev(`window.__updates=[];window.__recordingLog=[];window.__storageFull=${full}`);
    await stopped();
    await second(1.5);
    const full1 = await storedLesson('full-1');
    assert.deepEqual(
      [full1.cues.length, full1.personalNotes],
      [1, 'My own words.'],
      `${what}: what was stored is kept`
    );
    assert.equal(await resumeRecordId(), null, `${what}: nothing resumes by itself`);
    const told = await ev(`window.__updates.at(-1)`),
      state = await engineState();
    assert.equal(told.message, fullLine, `${what}: the last line written says so`);
    if (what === 'nothing fits') {
      assert.equal(state, null, 'The record that said recording is gone');
      assert.deepEqual(
        [told.state?.running, told.state?.error, told.state?.message],
        [false, true, fullLine],
        'The open windows get the state with the message'
      );
    } else
      assert.deepEqual(
        [state.running, state.error, state.message, told.state],
        [false, true, fullLine, undefined]
      );
    // Pause says the same while storage is full, and fails no one.
    assert.deepEqual(await ev(`window.__engineCommand('pause')`), { ok: true });
    assert.equal(await ev(`window.__updates.at(-1).message`), fullLine);
    await ev(`window.__storageFull=null`);
    await wait(
      `(async()=>{const e=await (await import('./library/db.js')).get('engine-state');return e?.running===false&&e.error===true&&e.message===${JSON.stringify(fullLine)};})()`
    );
  }
  await startLesson('full-1', { cues: [speech('full-cue-2', 8, 12, 'Said with room again.')] });
  await wait(
    `(async()=>(await (await import('./library/db.js')).get('session:full-1',false)).cues.length===2)()`
  );
  await ev(`window.__engineCommand('pause')`);
  assert.equal((await engineState()).error, false);
  console.log(
    'Storage full passed: a refused save ended the recording with the badge, the state and the status line saying so, also when not even the state could be stored; nothing stored was lost and recording went on with room again.'
  );

  // Moving on into a lecture whose notes were canceled. Canceling a note task stops a
  // lecture's automatic notes until Update notes now or a new start; moving on into it is a start.
  stage = 'Moving on into a canceled lecture';
  await storeLesson('move-1');
  await storeLesson('move-2', { generationPaused: true, left: true, order: 2 });
  await startLesson('move-1');
  await showLesson('move-2', {
    cues: [speech('move-cue', 0, 60, 'The next lecture explains the momentum term.')]
  });
  await wait(
    `(async()=>{const e=await (await import('./library/db.js')).get('engine-state');return e.running&&e.sessionId==='move-2';})()`
  );
  await wait(
    `(async()=>{const s=await (await import('./library/db.js')).get('session:move-2',false);return (s.processedCueIds||[]).includes('move-cue')&&!!s.result;})()`
  );
  const moved = await storedLesson('move-2');
  assert.deepEqual([moved.generationPaused, moved.left], [false, false]);
  assert.equal((await storedLesson('move-1')).left, true, 'The lecture before it is left');
  await ev(`window.__engineCommand('pause')`);
  console.log(
    'Moving on passed: a lecture whose notes were canceled gets notes again when recording moves on into it.'
  );

  // A second start while one lecture records is refused and changes nothing.
  stage = 'A refused start';
  await storeLesson('first-1');
  await storeLesson('second-1', { order: 2 });
  await startLesson('first-1');
  await second(2);
  await ev(`window.__recordingLog=[];window.__statusLog=[]`);
  const runningClock = (await storedLesson('first-1')).playClock;
  for (const id of ['second-1', 'first-1'])
    assert.equal(
      (
        await ev(
          `window.__engineCommand('start',{sessionId:'${id}',tabId:2,streamId:'fixture-stream'})`
        )
      ).error,
      'Pause the existing recording before starting another.'
    );
  await second(3);
  const stillOn = await engineState();
  assert.deepEqual([stillOn.running, stillOn.sessionId, stillOn.tabId], [true, 'first-1', 1]);
  assert.equal(await resumeRecordId(), 'first-1', 'It would still resume after a restart');
  assert.deepEqual(await ev(`window.__recordingLog`), [], 'The badge keeps saying REC');
  assert.deepEqual(await statusLog(), [], 'Its status line stays');
  assert.ok((await storedLesson('first-1')).playClock >= runningClock + 2000, 'It keeps recording');
  await ev(`window.__engineCommand('pause')`);
  console.log('A refused start passed: the recording that runs goes on, whichever lesson asked.');

  // The lesson's tab closes, its window closes, its capture ends. The closed tab leaves
  // the lecture: its last words are drafted, however few, and nothing resumes it. A closed window
  // may be the browser quitting, so the resume record stays for closeGraceMs first.
  stage = 'The lesson tab closes';
  const closing = async (id, close) => {
    await storeLesson(id);
    await startLesson(id, { cues: [speech(`${id}-cue`, 2, 8, `The last words of ${id}.`)] });
    await wait(
      `(async()=>(await (await import('./library/db.js')).get('session:${id}',false)).cues.length===1)()`
    );
    await close();
    await stopped();
  };
  const leftNow = async id => {
    await wait(
      `(async()=>{const db=await import('./library/db.js'),s=await db.get('session:${id}',false);return s.left===true&&(s.processedCueIds||[]).includes('${id}-cue')&&!(await db.get('recording'));})()`
    );
    await second(1.2);
    assert.equal((await storedLesson(id)).left, true, `${id} stays left`);
    assert.equal((await engineState()).running, false);
  };
  const closeTab = windowClosing =>
    `window.__engineCommand('tab-closed',{tabId:1,windowClosing:${windowClosing}})`;
  await closing('tab-1', () => ev(closeTab(false)));
  await leftNow('tab-1');
  // In the middle of a tick: its save waits (the library's lock is held here) while the tab
  // closes, and its older sample must not say the lecture goes on.
  await closing('tab-2', () =>
    ev(
      `navigator.locks.request('lectrail-library-write',async()=>{await new Promise(r=>setTimeout(r,1600));${closeTab(false)};await new Promise(r=>setTimeout(r,300));})`
    )
  );
  await leftNow('tab-2');
  // The tab is gone before its close is reported: the tick's request fails first.
  const goneFirst = windowClosing =>
    ev(
      `window.__sampleReply=()=>{window.__sampleReply=null;setTimeout(()=>${closeTab(windowClosing)},60);return {error:'No tab with id: 1.'};}`
    );
  await closing('tab-3', () => goneFirst(false));
  await leftNow('tab-3');
  // The capture's end is seen first, then the tab's close: left at once, not after the wait.
  await closing('tab-4', () =>
    ev(`window.__fixtureMedia.getVideoTracks()[0].dispatchEvent(new Event('ended'))`)
  );
  assert.equal(await resumeRecordId(), 'tab-4', 'The browser may be quitting');
  assert.equal(!!(await storedLesson('tab-4')).left, false);
  await ev(closeTab(false));
  await leftNow('tab-4');
  // The window closes, with and without a tick's request failing first.
  for (const [id, close] of [
    ['tab-5', () => ev(closeTab(true))],
    ['tab-6', () => goneFirst(true)]
  ]) {
    await closing(id, close);
    const closedAt = Date.now();
    await second(2);
    assert.equal(await resumeRecordId(), id, `${id}: a quitting browser resumes it`);
    assert.equal(!!(await storedLesson(id)).left, false);
    await leftNow(id);
    const after = Date.now() - closedAt;
    assert.ok(after >= RESUME_RULES.closeGraceMs - 1500, `${id} was left after ${after} ms`);
  }
  console.log(
    'Closing passed: a closed tab, an ended capture and a closed window each left the lecture with its last words drafted; only the window kept the resume record first, and a tick under way changed none of it.'
  );

  // The video plays to its end: the lecture is left and its last words are drafted once;
  // going back to replay a part takes it up again.
  stage = 'The video ends';
  await storeLesson('ended-1');
  await startLesson('ended-1', {
    seconds: 100,
    cues: [speech('ended-early', 95, 99, 'Said well before the end.')]
  });
  await second(2.5);
  assert.equal(!!(await storedLesson('ended-1')).left, false);
  const lastWords = 'These are the last words of the lecture.';
  await showLesson('ended-1', { seconds: 179, cues: [speech('ended-last', 172, 179, lastWords)] });
  await wait(
    `(async()=>{const s=await (await import('./library/db.js')).get('session:ended-1',false);return s.left===true&&(s.processedCueIds||[]).includes('ended-last');})()`
  );
  await second(3);
  assert.equal(
    noteBodies.filter(body => body.includes(lastWords)).length,
    1,
    'The end of the video drafts what is left once'
  );
  assert.equal((await engineState()).running, true);
  await showLesson('ended-1', { seconds: 10 });
  await wait(
    `(async()=>(await (await import('./library/db.js')).get('session:ended-1',false)).left===false)()`
  );
  await ev(`window.__engineCommand('pause')`);
  console.log(
    'The end of the video passed: left, its last words drafted once, and taken up again.'
  );

  // Storage over 85%: screenshots wait and say so while captions and notes go on, and
  // they come back once there is room, with the warning gone.
  stage = 'Storage over 85%';
  const waitingLine =
    'Screenshots are waiting for free storage. Captions and notes continue. Back up your library and free device storage.';
  await ev(`navigator.storage.estimate=async()=>({usage:90,quota:100})`);
  await storeLesson('short-1');
  await startLesson('short-1');
  await wait(
    `(async()=>(await (await import('./library/db.js')).get('engine-state')).message===${JSON.stringify(waitingLine)})()`
  );
  const shortFrames = (await storedLesson('short-1')).frames.length;
  await ev(`window.__slide('#f3d18b')`);
  await showLesson('short-1', {
    cues: [speech('short-cue', 0, 60, 'Speech goes on while storage is short.')]
  });
  await wait(
    `(async()=>((await (await import('./library/db.js')).get('session:short-1',false)).processedCueIds||[]).includes('short-cue'))()`
  );
  await second(2);
  assert.equal((await storedLesson('short-1')).frames.length, shortFrames, 'No new screenshot');
  await ev(`navigator.storage.estimate=async()=>({usage:10,quota:100})`);
  await wait(
    `(async()=>(await (await import('./library/db.js')).get('session:short-1',false)).frames.length>${shortFrames})()`
  );
  const roomAgain = await engineState();
  assert.deepEqual([roomAgain.message, roomAgain.error], ['Screenshots resumed.', false]);
  await ev(`delete navigator.storage.estimate`);
  await ev(`window.__engineCommand('pause')`);
  console.log(
    'Storage over 85% passed: screenshots waited while captions and notes went on, and came back with room again.'
  );

  // What auto-advance doesn't follow: with it off, into another course, or on a platform
  // switched off meanwhile, recording pauses, says so and makes no lesson of the new page.
  stage = 'Auto-advance stops';
  const lessonsNow = () => endDb(`return (await db.sessions(true)).map(s=>s.id).sort();`);
  for (const [id, change, course] of [
    ['stay-1', { autoAdvance: false }, 'end-course'],
    ['stay-2', {}, 'other-course'],
    ['stay-3', { platforms: ['udemy', 'coursera', 'linkedin'] }, 'end-course']
  ]) {
    await storeLesson(id);
    await startLesson(id);
    await setSettings(change);
    await second(2);
    assert.equal((await engineState()).running, true, `${id}: the lecture itself goes on`);
    const known = await lessonsNow();
    await showLesson(`${id}-next`, {}, course);
    await stopped();
    await wait(
      `(async()=>{const e=await (await import('./library/db.js')).get('engine-state');return e.error===true&&e.message==='Lesson changed. Start or resume the next lesson in Lectrail.';})()`
    );
    // Its last draft lands after that, and doesn't take the reason's place.
    await wait(
      `(async()=>(await (await import('./library/db.js')).jobs()).every(j=>j.sessionId!=='${id}'||j.state==='blocked'))()`
    );
    await second(1);
    const stopLine = await engineState();
    assert.deepEqual(
      [stopLine.error, stopLine.message],
      [true, 'Lesson changed. Start or resume the next lesson in Lectrail.'],
      `${id}: it still says why`
    );
    assert.equal((await engineState()).sessionId, id);
    assert.deepEqual(await lessonsNow(), known, `${id}: no lesson for the new page`);
    await setSettings({
      autoAdvance: true,
      platforms: ['youtube', 'udemy', 'coursera', 'linkedin']
    });
  }
  console.log(
    'Auto-advance passed: switched off, into another course and on a platform switched off, it paused, said so and made no lesson.'
  );

  // What the learner turned off stays off: with automatic saving off no save is queued, for notes
  // or for the learner's own screenshot; with screenshots on Manual only those are taken, and with
  // Off none are.
  stage = 'Automatic saving and screenshots off';
  await setSettings({ autoSave: false, screenshots: 'manual' });
  await storeLesson('manual-1');
  await ev(`window.__jobKinds=[]`);
  await startLesson('manual-1', {
    cues: [speech('manual-cue', 0, 60, 'Notes are written, and saved only when you ask.')]
  });
  await ev(`window.__slide('#9fd3c7')`);
  await wait(
    `(async()=>!!(await (await import('./library/db.js')).get('session:manual-1',false)).result)()`
  );
  await ev(`window.__slide('#d98c5f')`);
  await second(4);
  assert.equal((await storedLesson('manual-1')).frames.length, 0, 'Manual: none by itself');
  assert.deepEqual(await ev(`window.__engineCommand('capture')`), { ok: true });
  assert.deepEqual(
    (await storedLesson('manual-1')).frames.map(f => f.reason),
    ['Manual capture']
  );
  await setSettings({ screenshots: 'off' });
  await second(1.5);
  await ev(`window.__slide('#5f7bd9')`);
  await second(3);
  assert.equal(
    (await ev(`window.__engineCommand('capture')`)).error,
    'Screenshot skipped: screenshots are Off in Preferences.'
  );
  assert.equal((await storedLesson('manual-1')).frames.length, 1, 'Off: none at all');
  await ev(`window.__engineCommand('pause')`);
  await second(1);
  const kinds = await ev(`window.__jobKinds`);
  assert.ok(kinds.includes('generate'), 'Notes were drafted');
  assert.equal(kinds.includes('save'), false, 'No save was queued');
  // The same lecture with automatic saving on queues one, so the check above sees them.
  await setSettings({ autoSave: true, screenshots: 'changes' });
  await ev(`window.__engineCommand('changed',{sessionId:'manual-1'})`);
  assert.ok((await ev(`window.__jobKinds`)).includes('save'));
  await setSettings({ autoSave: false });
  await wait(
    `(async()=>(await (await import('./library/db.js')).jobs()).every(j=>j.kind!=='save'||j.state==='blocked'))()`
  );
  await ev(`clearInterval(window.__painting)`);
  console.log(
    'Turned off stays off: no save with automatic saving off, only your own screenshots on Manual, none on Off.'
  );

  // Nothing to resume: the engine comes back after a restart, but the lesson never opens
  // again. It waits, says so, and after ten minutes (the clock is moved on) stops waiting and says
  // how to carry on.
  stage = 'Nothing to resume';
  await storeLesson('gone-1');
  await startLesson('gone-1');
  assert.equal(await resumeRecordId(), 'gone-1');
  await reload();
  await wait(`window.__engineListeners?.length > 0`);
  const engineSays = line =>
    wait(
      `(async()=>{const e=await (await import('./library/db.js')).get('engine-state');return e?.running===false&&e.message===${JSON.stringify(line)};})()`
    );
  await engineSays(RESUME_TEXT.waiting('Lesson gone-1'));
  await second(2);
  assert.equal(await resumeRecordId(), 'gone-1', 'It still waits');
  await ev(`(()=>{const now=Date.now;Date.now=()=>now()+${RESUME_RULES.waitMs};})()`);
  await engineSays(RESUME_TEXT.gaveUp('Lesson gone-1'));
  assert.equal(await resumeRecordId(), null);
  console.log(
    'Nothing to resume passed: the engine waited for the lesson, then stopped and said so.'
  );

  // The study window when storage is too full to store the engine's state: the state comes
  // with the engine's message, so the window stops saying it records and shows what to do.
  stage = 'The study window with storage full';
  await endDb(
    `await db.put('engine-state',{running:true,sessionId:'full-1',tabId:1,message:'Fixture recording'});`
  );
  await cdp('Page.navigate', { url: `${base}/workbench.html?tab=1` });
  const windowNow = (label, line) =>
    `document.getElementById('pause')?.textContent==='${label}'&&document.getElementById('status').textContent===${JSON.stringify(line)}`;
  await wait(windowNow('Pause recording', 'Fixture recording'));
  await endDb(
    `await db.remove('engine-state');for(const fn of window.__pageListeners)fn({target:'workbench',type:'ENGINE_UPDATED',sessionId:'full-1',message:${JSON.stringify(fullLine)},state:{running:false,sessionId:'full-1',tabId:1,message:${JSON.stringify(fullLine)},error:true}},{id:'fixture-extension'},()=>{});`
  );
  await wait(windowNow('Resume recording', fullLine));
  await second(2);
  assert.equal(await ev(windowNow('Resume recording', fullLine)), true, 'It stays so');
  console.log('The study window with storage full passed: not recording, and what to do.');
  await cdp('Page.navigate', { url: base + '/offscreen.html' });
  await until(`window.__engineListeners?.length > 0`);

  await evaluate(`window.__fixtureSampleOverride=null`);
  assert.deepEqual(exceptions, []);
  console.log(
    'Engine smoke passed: real canvas media stream, screenshot asset, durable jobs run by the AI runner with fixture provider answers, automatic notes without a Generate click, immediate settled-slide capture, no screenshots for a talking head, auto-advance with a provisional title, a lecture started before its page names it, a letterboxed docked-tab crop at the player shape, a protected black player said once and looked at again after 30 s, MediaRecorder audio transcribed only after 30 s without captions and stopped when captions arrive, and pause checkpoint. Native tabCapture and course accounts still require live testing.'
  );
  // The snip overlay (snip.js) on a page with a player: a light layer the
  // learner drags a rectangle on. It answers in page pixels, clipped to the player. Escape, a
  // click without a drag, a scroll or a second overlay cancel. The page sees none of its clicks
  // or keys, and nothing of it is left afterwards.
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 1240,
    height: 1100,
    deviceScaleFactor: 1,
    mobile: false
  });
  await cdp('Page.navigate', { url: base + '/seed.html' });
  await until(`document.title === 'Legacy data fixture'`);
  await evaluate(`(async()=>{
    document.body.style.cssText = 'margin:0;height:3000px';
    const player = document.createElement('div');
    player.style.cssText = 'position:absolute;left:100px;top:80px;width:640px;height:360px;background:#123';
    document.body.append(player);
    window.__playerClicks = 0;
    player.addEventListener('click', () => window.__playerClicks++);
    window.__pageEvents = 0;
    for (const type of ['click', 'pointerdown', 'mousedown', 'mouseup', 'keydown'])
      document.addEventListener(type, () => window.__pageEvents++);
    // What reached the window first, for a failure's message.
    window.__inputLog = [];
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click'])
      addEventListener(type, e => window.__inputLog.push([type, e.target.localName, e.clientX, e.clientY, e.button]), true);
    window.__snipMessages = [];
    const send = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = async m => m.type === 'snipped' ? (window.__snipMessages.push(m), {}) : send(m);
    const { snipOverlay, hostTokens } = await import('./content/snip.js');
    window.__css = hostTokens(await (await fetch('styles/tokens.css')).text());
    window.__snip = (extra = {}) => snipOverlay({ token: 't' + window.__snipMessages.length, player: { x: 100, y: 80, width: 640, height: 360 }, visual: true, css: window.__css, hint: 'Drag over the player to snip a region. Esc cancels.', ...extra });
    window.__pageBefore = document.documentElement.outerHTML;
    // The page's own layout settles (its scrollbar appears) before the overlay opens.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return true;
  })()`);
  assert.match(await evaluate(`window.__css`), /^:host \{[^}]*--primary: #16181d;/);
  // `buttons`: the left button is held from a press to its release.
  const mouse = (type, x, y, buttons = type === 'mouseReleased' ? 0 : 1) =>
    cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
  const escape = async () => {
    for (const type of ['keyDown', 'keyUp'])
      await cdp('Input.dispatchKeyEvent', {
        type,
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27
      });
  };
  const overlayGone = async count => {
    try {
      await until(
        `window.__snipMessages.length === ${count} && !document.querySelector('lectrail-snip')`
      );
    } catch (error) {
      throw Error(
        error.message +
          ' ' +
          JSON.stringify(
            await evaluate(
              `({ messages: window.__snipMessages, hosts: document.querySelectorAll('lectrail-snip').length, at: document.elementFromPoint(400, 300)?.localName, input: window.__inputLog.slice(-12) })`
            )
          ),
        { cause: error }
      );
    }
  };
  // Each overlay opens in the top layer before the learner reaches for the mouse.
  const openOverlay = async (extra = '') => {
    assert.equal(await evaluate(`window.__snip(${extra})`), true);
    assert.equal(
      await evaluate(
        `[...document.querySelectorAll('lectrail-snip')].at(-1).matches(':popover-open')`
      ),
      true
    );
  };
  // In the top layer, above a full-screen player too.
  await openOverlay();
  await mouse('mousePressed', 150, 120);
  await mouse('mouseMoved', 300, 200);
  // Past the player's corner: the rectangle stops at the player.
  await mouse('mouseMoved', 900, 600);
  await mouse('mouseReleased', 900, 600);
  await overlayGone(1);
  assert.deepEqual(await evaluate(`window.__snipMessages[0]`), {
    target: 'engine',
    type: 'snipped',
    token: 't0',
    rect: { x: 150, y: 120, width: 590, height: 320 }
  });
  // Right after a snip the page works as before: its next click reaches the player.
  await mouse('mouseMoved', 400, 300, 0);
  await mouse('mousePressed', 400, 300);
  await mouse('mouseReleased', 400, 300);
  await until(`window.__playerClicks === 1`);
  await evaluate(`window.__pageEvents = 0`);
  await openOverlay();
  await escape();
  await overlayGone(2);
  await openOverlay();
  await mouse('mousePressed', 400, 300);
  await mouse('mouseReleased', 402, 301);
  await overlayGone(3);
  await openOverlay();
  await evaluate(`scrollTo(0, 40)`);
  await overlayGone(4);
  await evaluate(`scrollTo(0, 0)`);
  // A second overlay replaces the first without a word from the first.
  await openOverlay(`{ token: 'first' }`);
  await openOverlay(`{ token: 'second' }`);
  await until(`document.querySelectorAll('lectrail-snip').length === 1`);
  await escape();
  await overlayGone(5);
  assert.deepEqual(
    await evaluate(`window.__snipMessages.slice(1).map(m => [m.token, m.canceled])`),
    [
      ['t1', 'canceled'],
      ['t2', 'canceled'],
      ['t3', 'moved'],
      ['second', 'canceled']
    ]
  );
  assert.equal(await evaluate(`window.__pageEvents`), 0, 'the page saw no click or key');
  assert.equal(
    await evaluate(`document.documentElement.outerHTML === window.__pageBefore`),
    true,
    'nothing is left on the page'
  );
  // Why a snip can't be taken is shown on the page for a few seconds, without catching clicks.
  await evaluate(
    `(async()=>(await import('./content/snip.js')).snipOverlay({ notice: 'This player blocks screenshots, so no region can be snipped. Notes continue from captions.', css: window.__css }))()`
  );
  assert.equal(await evaluate(`!!document.querySelector('lectrail-snip')`), true);
  await mouse('mousePressed', 400, 300);
  await mouse('mouseReleased', 400, 300);
  await until(`window.__pageEvents >= 3`);
  await until(`!document.querySelector('lectrail-snip')`);
  assert.equal(await evaluate(`window.__snipMessages.length`), 5);
  // By keyboard alone: a frame in the middle of the player, moved, resized and taken. The page's
  // own player hears none of it, and what had the focus gets it back.
  const press = async (key, modifiers = 0) => {
    const windowsVirtualKeyCode = { Enter: 13, ArrowRight: 39, ArrowDown: 40, ArrowLeft: 37 }[key];
    for (const type of ['rawKeyDown', 'keyUp'])
      await cdp('Input.dispatchKeyEvent', {
        type,
        key,
        code: key,
        modifiers,
        windowsVirtualKeyCode
      });
  };
  await evaluate(
    `(()=>{const b=document.createElement('button');b.id='pageButton';b.textContent='Play';document.body.append(b);b.focus({preventScroll:true});window.__pageEvents=0;window.__pageKeys=0;document.addEventListener('keyup',()=>window.__pageKeys++);})()`
  );
  await openOverlay(`{ keys: 'Or use the arrow keys.' }`);
  await press('ArrowRight');
  await press('ArrowRight');
  await press('ArrowDown', 8);
  await press('Enter');
  await overlayGone(6);
  assert.deepEqual(await evaluate(`window.__snipMessages.at(-1).rect`), {
    x: 270,
    y: 170,
    width: 320,
    height: 190
  });
  assert.deepEqual(
    await evaluate(`[window.__pageEvents, window.__pageKeys, document.activeElement.id]`),
    [0, 0, 'pageButton']
  );
  // It stays inside the player however long a key is held.
  await openOverlay();
  for (let i = 0; i < 25; i++) await press('ArrowLeft');
  await press('Enter');
  await overlayGone(7);
  assert.equal(await evaluate(`window.__snipMessages.at(-1).rect.x`), 100);
  console.log(
    'Region snip passed: the engine cuts the code area from the frame taken when asked, through the docked letterbox at full detail, waits on automatic screenshots while drawing, refuses on a blocked player and during an ad; the overlay answers in page pixels clipped to the player, cancels on Escape, a click, a scroll or a second overlay, works from the keyboard, keeps the page from seeing its clicks and keys, and leaves nothing behind.'
  );
  await cdp('Page.navigate', { url: base + '/guide.html' });
  await until(`document.title==='Lectrail usage guide'`);
  assert.equal(await evaluate(`document.querySelectorAll('nav a').length`), 17);
  for (const width of [1240, 390]) {
    await cdp('Emulation.setDeviceMetricsOverride', {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false
    });
    assert.equal(
      await evaluate(`document.documentElement.scrollWidth>innerWidth`),
      false,
      'Usage guide overflow at ' + width
    );
  }
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 1240,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false
  });
  const guideShot = await cdp('Page.captureScreenshot', { format: 'png' });
  await writeFile(
    new URL('../../artifacts/lectrail-guide-preview.png', import.meta.url),
    Buffer.from(guideShot.data, 'base64')
  );
  console.log('Offline usage guide passed: 17 navigation sections and desktop/mobile layout.');
  const savePicture = async name => {
    const picture = await cdp('Page.captureScreenshot', { format: 'png' });
    await writeFile(
      new URL(`../../artifacts/${name}.png`, import.meta.url),
      Buffer.from(picture.data, 'base64')
    );
  };
  await costSmoke({ cdp, evaluate, until, base, shot: savePicture });
  await releaseSmoke({ cdp, evaluate, until, base, shot: savePicture });
  await arabicSmoke({
    cdp,
    evaluate,
    until,
    base,
    serve: (path, body) => (body === null ? servedTexts.delete(path) : servedTexts.set(path, body)),
    shot: savePicture
  });
  assert.equal(intervalSmokeDone, true, 'Interval smoke did not complete');
  assert.equal(cleanupSmokeDone, true, 'Cleanup smoke did not complete');
  assert.equal(redraftUiDone, true, 'Redraft dialog smoke did not complete');
  assert.equal(redraftSmokeDone, true, 'Redraft smoke did not complete');
} finally {
  await close();
}
/**
 * Closes the socket, stops Chrome and the server, and removes the profile.
 *
 * @returns {Promise<void>} Resolves once Chrome has exited.
 */
async function close() {
  socket?.close();
  chrome.kill();
  server.close();
  await new Promise(resolve =>
    chrome.exitCode !== null || chrome.signalCode !== null
      ? resolve()
      : chrome.once('exit', resolve)
  );
  await rm(profile, { recursive: true, force: true });
}

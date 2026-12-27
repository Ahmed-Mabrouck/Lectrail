/**
 * @file The service worker's Gemini Notebook upload runner (upload-runner.js) against a
 * fixture Notebook API and an in-memory store: the notebook made once, each source named,
 * recorded and polled to Active, a second section in the same notebook, nothing sent twice, an
 * update with the old source to delete, a stop between the request and the ledger, 429, a sign-in
 * that ended, blocking errors, a full notebook and AI notes off. No network, no AI call.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createUploadRunner } from '../../extension/background/upload-runner.js';
import { MAX_ATTEMPTS, ownerId, retriedJob } from '../../extension/shared/jobs.js';
import { settingsFrom, DEFAULTS } from '../../extension/shared/settings.js';
import {
  PROCESSING_WAIT_MS,
  PLAN_SOURCES,
  SOURCE_LIMIT,
  UPDATE_QUIET_MS,
  UPLOAD_PAUSE,
  UPLOAD_TEXT,
  queueUpload,
  uploadAction,
  uploadJobId
} from '../../extension/notebook/uploads.js';
import { googleError, memoryStore, notebookFixture, TOKEN } from '../support/notebook-fixture.mjs';

const COURSE = { platform: 'udemy', courseId: 'node-guide', course: 'Node.js: The Complete Guide' };
const KEY = 'udemy:node-guide';
const SECTION_1 = { number: '01', name: 'Introduction', title: '01 Introduction' };
const SECTION_2 = { number: '02', name: 'Middleware', title: '02 Middleware' };
const source = (text, part = 1) => ({
  part,
  fileName: `part ${part}.md`,
  markdown: `# Node.js — ${text}\n\nNotes.\n`,
  hash: `hash-${text}-${part}`,
  bytes: 30,
  words: 5
});
// AI notes stay Off (the default): uploads don't depend on them.
const settings = (fields = {}) => settingsFrom({ ...DEFAULTS, notebookUpload: true, ...fields });

function setup({ fields, states, google = { connected: true } } = {}) {
  const api = notebookFixture({ states }),
    store = memoryStore({ settings: settings(fields) }),
    events = { status: [], changes: [], ended: [], pauses: [], schedules: [] };
  const runner = (owner = ownerId('sw', 'one')) =>
    createUploadRunner({
      store,
      client: api.client,
      googleStatus: async () => google,
      status: async (text, error) => void events.status.push({ text, error: !!error }),
      schedule: async pending => void events.schedules.push(pending),
      onChange: async (course, { ended } = {}) => {
        events.changes.push(course.courseId);
        // What the engine's check would find: the section's job, if it is still there.
        if (ended) events.ended.push([course.courseId, ended, store.jobsMap.size]);
      },
      onPause: async pause => void events.pauses.push(pause),
      now: () => api.clock.now,
      owner
    });
  const queue = (section, sources, options) =>
    queueUpload(store, COURSE, section, sources, { now: api.clock.now, ...options });
  return { api, store, events, runner, queue, google };
}
const ledger = store => store.uploads.get(KEY);

test('a first upload makes the notebook once, names the source, and polls it to Active', async () => {
  const { api, store, events, runner, queue } = setup();
  assert.equal(settings().noteMode, 'off', 'AI notes are off');
  await queue(SECTION_1, [source('intro')]);
  await runner().pump();
  assert.deepEqual(
    api.requests.map(r => `${r.method} ${r.path}`),
    [
      'POST notebooks',
      'GET notebooks/nb1/sources',
      'POST notebooks/nb1/sources',
      'GET notebooks/nb1/sources/s2',
      'GET notebooks/nb1/sources/s2'
    ],
    'polled until Active: Processing, then Active'
  );
  assert.ok(api.requests.every(r => r.auth === `Bearer ${TOKEN}`));
  assert.deepEqual(api.posts('notebooks')[0].body, { display_name: COURSE.course });
  const sent = api.posts('/sources')[0].body;
  assert.equal(sent.display_name, '01 Introduction · Node.js: The Complete Guide');
  assert.equal(sent.mime_type, 'text/markdown');
  assert.equal(sent.text_content.content, source('intro').markdown);
  const record = ledger(store);
  assert.equal(record.notebook.name, 'notebooks/nb1');
  assert.equal(record.notebook.displayName, COURSE.course);
  assert.equal(record.notebookPending, null);
  const section = record.sections['01'];
  assert.equal(section.state, 'active');
  assert.ok(section.uploadedAt);
  assert.deepEqual(
    section.sources.map(x => [x.part, x.name, x.state, x.hash, x.displayName]),
    [[1, 'notebooks/nb1/sources/s2', 'active', 'hash-intro-1', sent.display_name]]
  );
  assert.deepEqual(section.old, []);
  // Its own log: what was sent, when, and the result.
  assert.deepEqual(
    record.log.map(x => x.action),
    ['notebook', 'sent', 'created', 'active', 'done']
  );
  assert.ok(record.log.every(x => Number.isFinite(x.at)));
  assert.equal(record.log.find(x => x.action === 'sent').bytes, 30);
  assert.equal(store.jobsMap.size, 0, 'the job is done');
  assert.ok(events.changes.length >= 2, '_Course.md is told about the states');
  assert.equal(events.status.at(-1).text, '01 Introduction is in Gemini Notebook.');
  assert.equal(events.schedules[0], true, 'the resume alarm is armed before the calls');
  assert.equal(events.schedules.at(-1), false);
  // Nothing in the store or the log carries the token.
  assert.equal(JSON.stringify([...store.uploads.values()]).includes(TOKEN), false);
});

test('a second section goes into the same notebook; the same notes are never sent twice', async () => {
  const { api, store, runner, queue } = setup({ states: ['ACTIVE'] });
  await queue(SECTION_1, [source('intro')]);
  await runner().pump();
  await queue(SECTION_2, [source('middleware')]);
  await runner().pump();
  assert.equal(api.posts('notebooks').length, 1, 'one notebook');
  assert.equal(api.notebooks.length, 1);
  assert.deepEqual(
    api.all().map(x => x.displayName),
    ['01 Introduction · Node.js: The Complete Guide', '02 Middleware · Node.js: The Complete Guide']
  );
  assert.equal(ledger(store).sections['02'].state, 'active');
  // The same section with the same notes: nothing goes to Gemini Notebook.
  const before = api.requests.length;
  await queue(SECTION_1, [source('intro')]);
  await runner().pump();
  assert.equal(
    api.requests.filter((r, i) => i >= before && r.method === 'POST').length,
    0,
    'no source and no notebook made'
  );
  assert.equal(ledger(store).sections['01'].state, 'active');
});

test('an update adds a new source named with the date and lists the old one to delete', async () => {
  const { api, store, runner, queue } = setup({ states: ['ACTIVE'] });
  await queue(SECTION_1, [source('intro')]);
  await runner().pump();
  const first = ledger(store).sections['01'].sources[0];
  api.clock.now += 86_400_000;
  await queue(SECTION_1, [source('intro edited')]);
  await runner().pump();
  const section = ledger(store).sections['01'];
  const date = new Date(api.clock.now);
  const day = `${date.getDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getMonth()]} ${date.getFullYear()}`;
  assert.equal(
    section.sources[0].displayName,
    `01 Introduction · Node.js: The Complete Guide (updated ${day})`
  );
  assert.equal(section.sources[0].state, 'active');
  assert.equal(section.sources[0].replaces, null);
  assert.deepEqual(
    section.old.map(x => [x.name, x.displayName, x.reason]),
    [[first.name, first.displayName, 'replaced']]
  );
  assert.equal(api.all().length, 2, 'the API can’t delete: both sources are in the notebook');
  // Fewer parts than before: the extra part goes on the list too.
  await queue(SECTION_2, [source('mw', 1), source('mw', 2)]);
  await runner().pump();
  await queue(SECTION_2, [source('mw small', 1)]);
  await runner().pump();
  const two = ledger(store).sections['02'];
  assert.deepEqual(two.old.map(x => x.reason).sort(), ['removed', 'replaced']);
  assert.equal(two.sources.length, 1);
  assert.match(two.sources[0].displayName, /^02 Middleware · .* \(updated /);
});

test('a worker stopped after the source was made, before its id was recorded, adopts it', async () => {
  const { api, store, runner, queue } = setup({ states: ['PROCESSING', 'ACTIVE'] });
  await queue(SECTION_1, [source('intro')]);
  // The answer to the source's request never arrives: the worker stops while it waits.
  api.hang = (method, path) => method === 'POST' && path.endsWith('/sources');
  void runner(ownerId('sw', 'stopped')).pump();
  for (let i = 0; i < 50 && !api.posts('/sources').length; i++)
    await new Promise(r => setImmediate(r));
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
  assert.equal(api.all().length, 1, 'Google made the source');
  const pending = ledger(store).sections['01'].sources[0];
  assert.equal(pending.state, 'uploading');
  assert.equal(pending.name, '', 'its id was never recorded');
  assert.equal(store.jobsMap.get(uploadJobId(KEY, '01')).state, 'running');
  // The next worker resumes the job: the lease of a stopped worker of the same kind is dead.
  api.hang = null;
  api.clock.now += 1000;
  await runner(ownerId('sw', 'next')).pump();
  assert.equal(api.posts('/sources').length, 1, 'no second source');
  assert.equal(api.all().length, 1);
  const section = ledger(store).sections['01'];
  assert.equal(section.state, 'active');
  assert.equal(section.sources[0].name, api.all()[0].name);
  assert.ok(ledger(store).log.some(x => x.action === 'adopted'));
  assert.equal(store.jobsMap.size, 0);
});

test('an answer lost on the way: every retry looks for the source first, and none is sent twice', async () => {
  const { api, store, runner, queue } = setup({ states: ['ACTIVE'] });
  await queue(SECTION_1, [source('intro')]);
  // Google makes the source, but its answer is lost. Then nothing can be reached for a while.
  api.lose = (method, path) => method === 'POST' && path.endsWith('/sources');
  await runner().pump();
  const job = () => store.jobsMap.get(uploadJobId(KEY, '01'));
  assert.deepEqual([job().state, job().attempts, job().outages], ['queued', 0, 1]);
  api.lose = () => true;
  for (let i = 0; i < 8; i++) {
    api.clock.now = job().nextAt;
    await runner().pump();
  }
  assert.deepEqual([job().state, job().attempts, job().outages], ['queued', 0, 9]);
  api.lose = null;
  api.clock.now = job().nextAt;
  await runner().pump();
  assert.equal(api.posts('/sources').length, 1, 'no second source');
  assert.equal(api.all().length, 1);
  assert.equal(ledger(store).sections['01'].state, 'active');
  assert.ok(ledger(store).log.some(x => x.action === 'adopted'));
  assert.equal(store.jobsMap.size, 0);
});

test('a worker stopped while the notebook was being made finds it instead of making another', async () => {
  const { api, store, runner, queue } = setup({ states: ['ACTIVE'] });
  await queue(SECTION_1, [source('intro')]);
  api.hang = (method, path) => method === 'POST' && path === 'notebooks';
  void runner(ownerId('sw', 'stopped')).pump();
  for (let i = 0; i < 50 && !api.posts('notebooks').length; i++)
    await new Promise(r => setImmediate(r));
  api.hang = null;
  await runner(ownerId('sw', 'next')).pump();
  assert.equal(api.posts('notebooks').length, 1, 'one notebook');
  assert.equal(ledger(store).notebook.name, 'notebooks/nb1');
  assert.ok(ledger(store).log.some(x => x.result === 'found after a stop, not made again'));
  assert.equal(ledger(store).sections['01'].state, 'active');
});

test('a source still processing after 2 minutes waits for the alarm and is polled again, not resent', async () => {
  const { api, store, runner, queue } = setup({
    states: [...Array(40).fill('PROCESSING'), 'ACTIVE']
  });
  await queue(SECTION_1, [source('intro')]);
  await runner().pump();
  const job = store.jobsMap.get(uploadJobId(KEY, '01'));
  assert.equal(job.state, 'queued');
  assert.equal(job.attempts, 0, 'waiting spends no attempt');
  assert.equal(job.nextAt, api.clock.now + PROCESSING_WAIT_MS);
  assert.equal(ledger(store).sections['01'].state, 'processing');
  for (let i = 0; i < 5 && store.jobsMap.size; i++) {
    api.clock.now += PROCESSING_WAIT_MS;
    await runner().pump();
  }
  assert.equal(store.jobsMap.size, 0);
  assert.equal(api.posts('/sources').length, 1);
  assert.equal(ledger(store).sections['01'].state, 'active');
});

test('429 waits as long as Google says, without spending an attempt', async () => {
  const { api, store, runner, queue } = setup({ states: ['ACTIVE'] });
  await queue(SECTION_1, [source('intro')]);
  let limited = true;
  api.fail = (method, path) =>
    limited && method === 'POST' && path.endsWith('/sources')
      ? googleError(429, 'RESOURCE_EXHAUSTED', 'Quota exceeded.', [
          { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '42s' }
        ])
      : null;
  await runner().pump();
  const job = store.jobsMap.get(uploadJobId(KEY, '01'));
  assert.equal(job.state, 'queued');
  assert.equal(job.attempts, 0);
  assert.equal(job.nextAt, api.clock.now + 42_000);
  assert.match(job.error, /slow down\. Try again in 42 s/);
  await runner().pump();
  assert.equal(api.posts('/sources').length, 1, 'not before the delay');
  limited = false;
  api.clock.now += 42_000;
  await runner().pump();
  assert.equal(ledger(store).sections['01'].state, 'active');
});

test('a sign-in that can’t be renewed pauses uploads until you connect again', async () => {
  const google = { connected: false, renewable: true, ended: true };
  const { api, store, events, runner, queue } = setup({ google });
  await queue(SECTION_1, [source('intro')]);
  await queue(SECTION_2, [source('middleware')]);
  api.tokens.fail = 'renew';
  const one = runner();
  await one.pump();
  assert.deepEqual(store.records.get(UPLOAD_PAUSE), {
    code: 'google-signin',
    message: UPLOAD_TEXT.paused
  });
  assert.equal(events.pauses.length, 1);
  assert.equal(api.requests.length, 0, 'no call without a token');
  const jobs = [...store.jobsMap.values()];
  assert.deepEqual(
    jobs.map(j => [j.state, j.attempts, j.error]),
    [
      ['queued', 0, UPLOAD_TEXT.paused],
      ['queued', 0, UPLOAD_TEXT.paused]
    ]
  );
  assert.equal(ledger(store).sections['01'].error, UPLOAD_TEXT.paused);
  assert.ok(events.status.some(x => x.text === UPLOAD_TEXT.paused && x.error));
  // No endless retries: later passes, and a restarted worker, do nothing while paused.
  await one.pump();
  await runner(ownerId('sw', 'restarted')).pump();
  assert.equal(events.status.filter(x => x.text === UPLOAD_TEXT.paused).length, 1);
  assert.equal(events.schedules.at(-1), false, 'no alarm while paused');
  // Connect Google account again: uploads resume.
  api.tokens.fail = null;
  Object.assign(google, { connected: true, ended: false });
  await runner(ownerId('sw', 'after')).pump();
  assert.equal(store.records.get(UPLOAD_PAUSE), null);
  assert.equal(ledger(store).sections['01'].state, 'active');
  assert.equal(ledger(store).sections['02'].state, 'active');
});

test('a Workspace account, an account new to Gemini Notebook and the API turned off block until Retry', async () => {
  for (const [response, message] of [
    [
      () =>
        googleError(403, 'PERMISSION_DENIED', 'Not supported.', [
          { reason: 'WORKSPACE_ACCOUNT_NOT_SUPPORTED' }
        ]),
      /personal Google accounts/
    ],
    [() => googleError(404, 'NOT_FOUND', 'Account not found.'), /not used Gemini Notebook yet/],
    [
      () =>
        googleError(
          403,
          'PERMISSION_DENIED',
          'Gemini Notebook API has not been used in project 1.',
          [{ reason: 'SERVICE_DISABLED' }]
        ),
      /not turned on in your Google Cloud project/
    ]
  ]) {
    const { api, store, events, runner, queue } = setup();
    await queue(SECTION_1, [source('intro')]);
    api.fail = response;
    await runner().pump();
    const job = store.jobsMap.get(uploadJobId(KEY, '01'));
    assert.equal(job.state, 'blocked');
    assert.match(job.error, message);
    assert.equal(ledger(store).sections['01'].state, 'failed');
    assert.match(ledger(store).sections['01'].error, message);
    assert.ok(events.status.some(x => x.error && message.test(x.text)));
    const calls = api.requests.length;
    await runner().pump();
    assert.equal(api.requests.length, calls, 'blocked: not tried again by itself');
  }
});

test('a full notebook blocks the job, however many sources the Google plan allows', async () => {
  const refusals = [
      googleError(429, 'RESOURCE_EXHAUSTED', 'Resource has been exhausted (e.g. check quota).'),
      googleError(400, 'FAILED_PRECONDITION', 'The source limit has been exceeded.'),
      googleError(403, 'PERMISSION_DENIED', 'Quota exceeded.')
    ],
    // One more section for a notebook that has `count` sources; `refusal` is Google's answer.
    more = async (count, refusal) => {
      const { api, store, runner, queue } = setup({ states: ['ACTIVE'] });
      await queue(SECTION_1, [source('intro')]);
      await runner().pump();
      const notebook = ledger(store).notebook.name;
      for (let i = api.all().length; i < count; i++)
        api.sources.get(notebook).push({
          name: `${notebook}/sources/x${i}`,
          displayName: `Other ${i}`,
          state: 'ACTIVE',
          seen: 0
        });
      api.fail = (method, path) =>
        refusal && method === 'POST' && path.endsWith('/sources') ? refusal : null;
      await queue(SECTION_2, [source('middleware')]);
      await runner().pump();
      return {
        job: store.jobsMap.get(uploadJobId(KEY, '02')),
        state: ledger(store).sections['02'].state,
        asked: api.posts('/sources').length - 1
      };
    };
  // Each plan's own limit, and each way Google may refuse.
  for (const [i, count] of PLAN_SOURCES.slice(0, -1).entries()) {
    const { job, asked } = await more(count, refusals[i % refusals.length]);
    assert.equal(job.state, 'blocked', count);
    assert.equal(job.error, UPLOAD_TEXT.limit, count);
    assert.equal(asked, 1, count);
  }
  // A paid plan takes the 51st source.
  const paid = await more(50, null);
  assert.deepEqual([paid.job, paid.state, paid.asked], [undefined, 'active', 1]);
  // At another count the same answers mean what they say: too many calls, a bad request.
  assert.equal((await more(60, refusals[0])).job.state, 'queued');
  assert.match((await more(60, refusals[1])).job.error, /refused the request as invalid/);
  // Past what any plan allows, nothing is asked.
  const most = await more(SOURCE_LIMIT, null);
  assert.deepEqual([most.job.error, most.asked], [UPLOAD_TEXT.limit, 0]);
});

test('a notebook full at a count no plan names is found by Google asking to slow down again and again', async () => {
  for (const [count, state] of [
    [70, 'blocked'],
    [20, 'queued']
  ]) {
    const { api, store, runner, queue } = setup({ states: ['ACTIVE'] });
    await queue(SECTION_1, [source('intro')]);
    await runner().pump();
    const notebook = ledger(store).notebook.name;
    for (let i = api.all().length; i < count; i++)
      api.sources.get(notebook).push({
        name: `${notebook}/sources/x${i}`,
        displayName: `Other ${i}`,
        state: 'ACTIVE',
        seen: 0
      });
    api.fail = (method, path) =>
      method === 'POST' && path.endsWith('/sources')
        ? googleError(429, 'RESOURCE_EXHAUSTED', 'Resource has been exhausted (e.g. check quota).')
        : null;
    await queue(SECTION_2, [source('middleware')]);
    const job = () => store.jobsMap.get(uploadJobId(KEY, '02'));
    for (let i = 0; i < 5; i++) {
      await runner().pump();
      assert.equal(job().state, 'queued', `${count}, answer ${i + 1}`);
      api.clock.now += 60_000;
    }
    await runner().pump();
    assert.equal(job().state, state, String(count));
    if (state === 'blocked') assert.equal(job().error, UPLOAD_TEXT.limit);
  }
});

test('a source that fails because the notebook is full says so', async () => {
  const { api, store, runner, queue } = setup({ states: ['FAILED'] });
  api.reason = 'The source limit has been exceeded.';
  await queue(SECTION_1, [source('intro')]);
  await runner().pump();
  assert.equal(store.jobsMap.get(uploadJobId(KEY, '01')).error, UPLOAD_TEXT.limit);
  assert.equal(ledger(store).sections['01'].sources[0].state, 'failed');
});

test('a source Gemini Notebook fails is reported, and Retry sends it again with the failed one listed', async () => {
  const { api, store, runner, queue } = setup({ states: ['FAILED'] });
  api.fail = null;
  await queue(SECTION_1, [source('intro')]);
  await runner().pump();
  const job = store.jobsMap.get(uploadJobId(KEY, '01'));
  assert.equal(job.state, 'blocked');
  assert.match(job.error, /could not process this section’s source/);
  assert.equal(ledger(store).sections['01'].state, 'failed');
  assert.equal(ledger(store).sections['01'].sources[0].state, 'failed');
  api.states = ['ACTIVE'];
  await queue(SECTION_1, [source('intro')], { manual: true });
  await runner().pump();
  const section = ledger(store).sections['01'];
  assert.equal(section.state, 'active');
  assert.deepEqual(
    section.old.map(x => x.reason),
    ['failed']
  );
  assert.equal(api.posts('/sources').length, 2);
});

test('a deleted notebook blocks with a plain message, and Retry makes a new one', async () => {
  const { api, store, runner, queue } = setup({ states: ['ACTIVE'] });
  await queue(SECTION_1, [source('intro')]);
  await runner().pump();
  api.sources.delete('notebooks/nb1');
  api.notebooks.length = 0;
  await queue(SECTION_2, [source('middleware')]);
  await runner().pump();
  const job = store.jobsMap.get(uploadJobId(KEY, '02'));
  assert.equal(job.state, 'blocked');
  assert.equal(job.error, UPLOAD_TEXT.notebookGone);
  assert.equal(ledger(store).notebook, null);
  await queue(SECTION_2, [source('middleware')], { manual: true });
  await runner().pump();
  assert.equal(api.posts('notebooks').length, 2);
  assert.equal(ledger(store).sections['02'].state, 'active');
});

test('a notebook deleted with several sections in it: each can be sent again, whole', async () => {
  const { api, store, runner, queue } = setup({ states: ['ACTIVE'] });
  await queue(SECTION_1, [source('intro')]);
  await runner().pump();
  await queue(SECTION_1, [source('intro, revised')]);
  await runner().pump();
  assert.equal(ledger(store).sections['01'].old.length, 1);
  // The second section's notebook is deleted between its two parts.
  await queue(SECTION_2, [source('middleware'), source('routing', 2)]);
  api.fail = (method, path, body) => {
    if (method === 'POST' && path.endsWith('/sources') && /routing/.test(JSON.stringify(body))) {
      api.sources.delete('notebooks/nb1');
      api.notebooks.length = 0;
    }
  };
  await runner().pump();
  api.fail = null;
  assert.equal(store.jobsMap.get(uploadJobId(KEY, '02')).error, UPLOAD_TEXT.notebookGone);
  for (const number of ['01', '02']) {
    const { state, sources, uploadedAt, old, error } = ledger(store).sections[number];
    assert.deepEqual(
      { state, sources, uploadedAt: uploadedAt ?? null, old, error },
      { state: 'failed', sources: [], uploadedAt: null, old: [], error: UPLOAD_TEXT.notebookGone }
    );
    // Upload now has something to send, and no check sends it by itself.
    const now = [source('intro, revised')];
    assert.equal(uploadAction(ledger(store).sections[number], now, { manual: true }), 'upload');
    assert.equal(uploadAction(ledger(store).sections[number], now, { updates: 'auto' }), 'none');
  }
  await queue(SECTION_2, [source('middleware'), source('routing', 2)], { manual: true });
  await runner().pump();
  assert.deepEqual(
    api.all().map(x => x.content.match(/— (.*)/)[1]),
    ['middleware', 'routing']
  );
  assert.equal(ledger(store).sections['02'].state, 'active');
});

test('a source deleted while it was processing: one Retry sends it again', async () => {
  for (const whole of [false, true]) {
    const { api, store, runner, queue } = setup({ states: ['ACTIVE'] });
    await queue(SECTION_1, [source('intro')]);
    await runner().pump();
    const first = ledger(store).sections['01'].sources[0].name;
    api.states = ['PROCESSING', 'ACTIVE'];
    await queue(SECTION_1, [source('intro, revised')]);
    // Its first poll finds it gone, by itself or with the whole notebook.
    api.fail = (method, path) => {
      if (method !== 'GET' || !/\/sources\/\w+$/.test(path)) return;
      if (whole) {
        api.sources.delete('notebooks/nb1');
        api.notebooks.length = 0;
      } else api.sources.get('notebooks/nb1').splice(1);
    };
    await runner().pump();
    api.fail = null;
    const blocked = store.jobsMap.get(uploadJobId(KEY, '01'));
    assert.equal(blocked.state, 'blocked');
    assert.equal(blocked.error, whole ? UPLOAD_TEXT.notebookGone : UPLOAD_TEXT.sourceGone);
    await store.updateJob(blocked.id, job => retriedJob(job));
    await runner().pump();
    const section = ledger(store).sections['01'];
    assert.equal(store.jobsMap.size, 0);
    assert.equal(section.state, 'active');
    assert.equal(api.posts('/sources').length, 3);
    // The version it replaces is still listed to delete, unless it went with the notebook.
    assert.deepEqual(
      section.old.map(x => x.name),
      whole ? [] : [first]
    );
  }
});

test('an upload that is done says so once its job is gone, and one that failed does not', async () => {
  const { events, api, runner, queue } = setup({ states: ['ACTIVE'] });
  await queue(SECTION_1, [source('intro')]);
  await runner().pump();
  assert.deepEqual(events.ended, [['node-guide', '01', 0]]);
  api.states = ['FAILED'];
  await queue(SECTION_2, [source('middleware')]);
  await runner().pump();
  assert.equal(events.ended.length, 1);
});

test('with upload turned off, queued sections wait and nothing is sent', async () => {
  const { api, store, events, runner, queue } = setup({ fields: { notebookUpload: false } });
  await queue(SECTION_1, [source('intro')]);
  await runner().pump();
  assert.equal(api.requests.length, 0);
  assert.equal(store.jobsMap.get(uploadJobId(KEY, '01')).error, UPLOAD_TEXT.held);
  assert.equal(events.schedules.at(-1), false);
});

test('cancel stops an upload; one resumed too often stops itself', async () => {
  const { api, store, runner, queue } = setup({ states: ['ACTIVE'] });
  await queue(SECTION_1, [source('intro')]);
  const one = runner();
  // A queued job this worker isn't running is removed.
  assert.deepEqual(await one.cancel({ jobId: uploadJobId(KEY, '01') }), {
    ok: true,
    canceled: true
  });
  assert.equal(store.jobsMap.size, 0);
  assert.equal(ledger(store).sections['01'].state, 'failed');
  assert.equal(ledger(store).sections['01'].error, UPLOAD_TEXT.stopped);
  await queue(SECTION_1, [source('intro')], { manual: true });
  const id = uploadJobId(KEY, '01');
  store.jobsMap.set(id, { ...store.jobsMap.get(id), attempts: MAX_ATTEMPTS });
  store.jobsMap.set(id, {
    ...store.jobsMap.get(id),
    state: 'running',
    lease: { owner: ownerId('sw', 'gone'), until: api.clock.now + 60000 }
  });
  await one.pump();
  assert.equal(store.jobsMap.get(id).state, 'blocked');
  assert.equal(store.jobsMap.get(id).error, UPLOAD_TEXT.interrupted(MAX_ATTEMPTS));
  assert.equal(api.requests.length, 0);
});

test('a cancel that lands while the upload is starting stops it', async () => {
  const { api, store, runner, queue } = setup({ states: ['ACTIVE'] });
  await queue(SECTION_1, [source('intro')]);
  const one = runner(),
    { claimJob, updateJob } = store;
  let canceling, called;
  const calling = new Promise(resolve => (called = resolve));
  // Google's answer waits for the cancel, which reads the job before the upload has a controller
  // and goes on after it has one.
  api.fail = async () => {
    called();
    await canceling;
    return googleError(503, 'UNAVAILABLE', 'late');
  };
  store.claimJob = async (...args) => {
    const claimed = await claimJob(...args);
    if (!claimed || canceling) return claimed;
    store.updateJob = async (...change) => {
      const result = await updateJob(...change);
      await calling;
      return result;
    };
    canceling = one.cancel({ jobId: claimed.id });
    store.updateJob = updateJob;
    return claimed;
  };
  await one.pump();
  assert.deepEqual(await canceling, { ok: true, canceled: true });
  assert.equal(store.jobsMap.size, 0, 'The upload is not tried again');
  assert.equal(ledger(store).sections['01'].error, UPLOAD_TEXT.stopped);
});

test('after Disconnect, uploads pause with that reason instead of retrying', async () => {
  const { api, store, runner, queue } = setup({ google: { connected: false } });
  await queue(SECTION_1, [source('intro')]);
  api.tokens.fail = 'not-connected';
  await runner().pump();
  assert.equal(store.records.get(UPLOAD_PAUSE).message, UPLOAD_TEXT.pausedSignedOut);
  assert.equal(store.jobsMap.get(uploadJobId(KEY, '01')).error, UPLOAD_TEXT.pausedSignedOut);
  assert.equal(api.requests.length, 0);
});

/* ------------------------- Batched updates ------------------------- */

const uploadedThenBatched = async updates => {
  const x = setup({ fields: { uploadUpdates: 'auto' }, states: ['ACTIVE'] });
  await x.queue(SECTION_1, [source('intro')]);
  await x.runner().pump();
  await x.queue(SECTION_1, [source('edited')], { batch: true });
  await x.runner().pump();
  assert.equal(x.api.posts('/sources').length, 1, 'the update waits for its quiet time');
  await x.store.put('settings', settings({ uploadUpdates: updates }));
  return x;
};

test('a batched update goes up once its quiet time ends, and starts as an ordinary upload', async () => {
  const { api, store, runner } = await uploadedThenBatched('auto');
  api.clock.now += UPDATE_QUIET_MS + 1;
  await runner().pump();
  assert.equal(api.posts('/sources').length, 2);
  assert.equal(store.jobsMap.size, 0);
  assert.equal(ledger(store).sections['01'].state, 'active');
});

test('Ask first chosen while a batched update waits: it never goes up by itself', async () => {
  const { api, store, events, runner, queue } = await uploadedThenBatched('ask');
  // A settings change wakes the runner (background.js), before the quiet time ends.
  const told = events.changes.length;
  await runner().pump();
  assert.equal(store.jobsMap.size, 0);
  assert.equal(ledger(store).sections['01'].state, 'changed');
  assert.ok(events.changes.length > told, '_Course.md is told');
  api.clock.now += UPDATE_QUIET_MS + 1;
  await runner().pump();
  assert.equal(api.posts('/sources').length, 1, 'nothing was sent');
  // Upload update still sends it.
  await queue(SECTION_1, [source('edited')], { manual: true });
  await runner().pump();
  assert.equal(api.posts('/sources').length, 2);
});

test('a section refused for its size keeps its reason, isn’t made again by itself, and Retry sends it', async () => {
  const { api, store, events, queue } = setup({ states: ['ACTIVE'] });
  let size = 201 * 1024 * 1024,
    made = 0;
  const runner = () =>
    createUploadRunner({
      store,
      client: api.client,
      googleStatus: async () => ({ connected: true }),
      status: async (text, error) => void events.status.push({ text, error: !!error }),
      pdf: async () => {
        made++;
        const blob = new Blob(['%PDF'], { type: 'application/pdf' });
        Object.defineProperty(blob, 'size', { value: size, configurable: true });
        if (size < 100) delete blob.size;
        return { blob, count: 1 };
      },
      now: () => api.clock.now
    });
  const heavy = {
    ...source('intro'),
    pictures: [{ session: 'x', id: 'y', assetKey: 'z', line: '' }]
  };
  await queue(SECTION_1, [heavy]);
  await runner().pump();
  for (let i = 0; i < 3; i++) {
    api.clock.now += 3_600_000;
    await runner().pump();
  }
  assert.equal(made, 1);
  const refused = ledger(store).sections['01'];
  assert.equal(refused.state, 'failed');
  assert.match(refused.error, /at most 200 MB per file/);
  assert.equal(api.posts('/sources').length + api.posts('/sources:upload').length, 0);
  size = 4;
  await queue(SECTION_1, [heavy], { manual: true });
  await runner().pump();
  const sent = ledger(store).sections['01'];
  assert.deepEqual([sent.state, sent.error, sent.old], ['active', '', []]);
  assert.equal(api.all().length, 1);
});

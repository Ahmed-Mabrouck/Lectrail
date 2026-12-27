/**
 * @file The service worker's AI runner, driven with an in-memory store and replayed (or stubbed)
 * provider responses. Nothing here touches the network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyReply,
  badgeFor,
  createRunner,
  KEEP_ALIVE_MS,
  rankedIds,
  throttled,
  TRANSCRIPTION_SKIPPED
} from '../../extension/background/ai-runner.js';
import {
  LEASE_MS,
  MAX_ATTEMPTS,
  claimable,
  failedJob,
  MAX_OUTAGES,
  keyedQueue,
  leaseDead,
  leaseJob,
  ownerId,
  renewLease,
  requeuedJob,
  retriedJob
} from '../../extension/shared/jobs.js';
import {
  applyDraft,
  assignHandles,
  inferenceInput,
  notePrompt,
  validateGenerated
} from '../../extension/ai/inference.js';
import { addCue } from '../../extension/notes/core.js';
import { transcriptCues } from '../../extension/capture/transcription.js';
import { applyRewrite } from '../../extension/ai/hybrid.js';
import { applyCleanup } from '../../extension/ai/cleanup.js';
import { organizeInput } from '../../extension/ai/organize.js';
import { cleanupRequest, forcedRewrite, loadLecture } from '../support/lecture-scenarios.mjs';
import { draftPlan, openEvidence } from '../../extension/capture/live.js';
import { budgetState, periodStart } from '../../extension/ai/ledger.js';
import { settingsFrom } from '../../extension/shared/settings.js';
import { BADGE_ATTENTION, BADGE_CAP, BADGE_REC } from '../../extension/shared/brand.js';
import { createReplayFetch } from '../../extension/ai/replay.js';
import { fileStore } from '../support/replay-store.mjs';
import {
  claudeStream as noteStream,
  noteResult,
  requestEvidence
} from '../browser/provider-fixtures.mjs';
import {
  KEYS,
  NOTE_RESULT,
  TUTOR_RESULT,
  TUTOR_SOURCES,
  lessonSession,
  noteInput
} from '../support/provider-scenarios.mjs';

const AUDIO = () =>
  new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4])], { type: 'audio/webm' });

// Every call is recorded in `log`, so the tests can check the order of the steps.
function memoryStore({ settings, log = [] }) {
  const records = new Map([['settings', settings]]),
    jobs = new Map(),
    assets = new Map(),
    ledger = [],
    usage = [];
  const clone = value => (value === undefined ? undefined : structuredClone(value));
  const store = {
    log,
    records,
    jobsMap: jobs,
    assets,
    ledger,
    usage,
    budgetFailures: 0,
    async get(key) {
      return clone(records.get(key));
    },
    async put(key, value) {
      records.set(key, clone(value));
    },
    async jobs() {
      return [...jobs.values()].map(clone);
    },
    async getAsset(key) {
      return assets.get(key);
    },
    async updateJob(id, change) {
      const job = clone(jobs.get(id));
      const answer = change(job);
      if (answer === null && job) {
        jobs.delete(id);
        if (job.kind === 'transcribe') assets.delete(job.payload?.assetKey);
      } else if (answer) jobs.set(id, clone(answer));
      return answer;
    },
    async claimJob(id, owner, now, ttl) {
      return store.updateJob(id, job => leaseJob(job, owner, now, ttl) ?? undefined);
    },
    async reserveRequest(limit) {
      log.push('reserve');
      const used = log.filter(step => step === 'reserve').length;
      if (limit && used > limit)
        throw Object.assign(Error('Daily AI request limit reached.'), { retryable: false });
    },
    async assertBudget(current, provider, now) {
      log.push('budget:' + provider);
      if (store.budgetFailures > 0) {
        store.budgetFailures--;
        throw Object.assign(Error('AI is paused for Claude until the budget resets.'), {
          code: 'budget-paused',
          retryable: false,
          provider
        });
      }
      const from = periodStart(now, current.budgets[provider].resetDay).getTime();
      const spent = ledger
        .filter(row => row.provider === provider && row.at >= from)
        .reduce((sum, row) => sum + row.cost, 0);
      const state = budgetState(current, provider, spent);
      if (state.state === 'none')
        throw Object.assign(Error(`Set a budget to start AI notes with ${provider}.`), {
          code: 'budget-missing',
          retryable: false,
          provider
        });
      if (state.state === 'paused')
        throw Object.assign(Error(`AI is paused for ${provider}.`), {
          code: 'budget-paused',
          retryable: false,
          provider
        });
      return state;
    },
    async appendLedger(row) {
      log.push('ledger');
      ledger.push(row);
    },
    async recordUsage(value) {
      log.push('usage');
      usage.push(value);
    }
  };
  return store;
}

const settingsWith = (overrides = {}) =>
  settingsFrom({
    noteMode: 'realtime',
    provider: 'claude',
    audio: true,
    budgets: { claude: { credit: 20 }, openai: { credit: 20 } },
    ...overrides
  });

function replayFetch(log) {
  const inner = createReplayFetch({ mode: 'replay', store: fileStore() });
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    log.push('fetch');
    requests.push({ url: String(input?.url ?? input), body: init.body });
    return inner(input, init);
  };
  return { fetchImpl, requests };
}

// Stands in for the offscreen document: checks the lease and applies the answer.
function engineStub(store, applied = []) {
  return async ({ jobId, owner }) => {
    const job = store.jobsMap.get(jobId);
    if (!job || job.state !== 'running' || job.lease?.owner !== owner || !job.output)
      return { error: 'This task is no longer running.', retryable: false };
    applied.push({ jobId, kind: job.kind, output: structuredClone(job.output) });
    await store.updateJob(jobId, () => null);
    return { ok: true };
  };
}

function setup({
  settings = settingsWith(),
  keys = KEYS,
  fetchImpl,
  owner,
  applyResult,
  ...options
} = {}) {
  const log = [];
  const store = memoryStore({ settings, log });
  const session = lessonSession();
  store.records.set('session:' + session.id, session);
  const replay = replayFetch(log);
  const applied = [],
    statuses = [],
    pauseEvents = [],
    alarms = [];
  const runner = createRunner({
    store,
    getKey: async provider => keys[provider] || null,
    fetchImpl: fetchImpl ?? replay.fetchImpl,
    applyResult: applyResult ?? engineStub(store, applied),
    status: async (message, error) => void statuses.push({ message, error }),
    onPauses: async pauses => void pauseEvents.push(structuredClone(pauses)),
    schedule: async pending => void alarms.push(pending),
    owner,
    ...options
  });
  return { runner, store, log, applied, statuses, pauseEvents, alarms, replay, session };
}

const noteJob = (overrides = {}) => ({
  id: 'job-note',
  kind: 'generate',
  sessionId: 'replay-session',
  payload: { input: noteInput(), priorResult: 'null' },
  state: 'queued',
  attempts: 0,
  nextAt: 0,
  created: 1,
  ...overrides
});

test('a note job runs budget, then daily limit, then the call, then the ledger row', async () => {
  const { runner, store, log, applied, alarms, replay } = setup();
  store.jobsMap.set('job-note', noteJob());
  await runner.pump();
  const callSteps = log.slice(log.indexOf('reserve') - 1);
  assert.deepEqual(callSteps, ['budget:claude', 'reserve', 'fetch', 'ledger', 'usage']);
  assert.equal(replay.requests.length, 1);
  assert.match(replay.requests[0].url, /^https:\/\/api\.anthropic\.com\/v1\/messages/);
  assert.equal(JSON.parse(replay.requests[0].body).model, 'claude-haiku-5-5');
  assert.equal(store.ledger.length, 1);
  const row = store.ledger[0];
  assert.equal(row.provider, 'claude');
  assert.equal(row.model, 'claude-haiku-5-5');
  assert.equal(row.step, 'draft');
  assert.equal(row.course, 'Replay Course');
  assert.equal(row.courseId, 'replay-course');
  assert.equal(row.lecture, 'Gradient descent');
  assert.equal(row.lectureId, 'gd');
  assert.ok(row.input > 0 && row.output > 0);
  assert.equal(row.priced, true);
  assert.ok(row.cost > 0);
  assert.deepEqual(
    applied.map(a => a.kind),
    ['generate']
  );
  assert.deepEqual(applied[0].output.result, NOTE_RESULT);
  assert.equal(store.jobsMap.size, 0);
  assert.equal(alarms.at(-1), false, 'The resume alarm stops once the queue is empty');
});

test('each provider uses its own model for the step', async () => {
  const { runner, store, replay } = setup({ settings: settingsWith({ provider: 'openai' }) });
  store.jobsMap.set('job-note', noteJob());
  await runner.pump();
  assert.match(replay.requests[0].url, /^https:\/\/api\.openai\.com\/v1\/responses$/);
  assert.equal(store.ledger[0].provider, 'openai');
  assert.equal(store.ledger[0].model, 'gpt-6-luna');
  assert.equal(store.ledger[0].step, 'draft');
});

test('the daily request limit blocks the job before the provider is used', async () => {
  const { runner, store, log } = setup({ settings: settingsWith({ dailyRequestLimit: 1 }) });
  log.push('reserve'); // one request already made today
  store.jobsMap.set('job-note', noteJob());
  await runner.pump();
  const job = store.jobsMap.get('job-note');
  assert.equal(job.state, 'blocked');
  assert.match(job.error, /Daily AI request limit/);
  assert.equal(log.includes('fetch'), false);
  assert.equal(log.at(log.lastIndexOf('reserve') - 1), 'budget:claude', 'Budget is checked first');
});

test('a missing budget pauses the provider: queued, not failed, with the attention badge', async () => {
  const { runner, store, log, pauseEvents, alarms } = setup({
    settings: settingsWith({ budgets: { claude: { credit: 0 }, openai: { credit: 20 } } })
  });
  store.jobsMap.set('job-note', noteJob());
  await runner.pump();
  await runner.pump();
  const job = store.jobsMap.get('job-note');
  assert.equal(job.state, 'queued');
  assert.equal(job.attempts, 0);
  assert.match(job.error, /Set a budget/);
  assert.equal(log.includes('fetch'), false);
  assert.equal(log.includes('reserve'), false, 'A paused provider spends no daily requests');
  assert.equal(runner.pauses.claude.code, 'budget-missing');
  assert.equal(pauseEvents.length, 1, 'The pause is reported once, not on every pass');
  assert.equal(alarms.at(-1), true, 'The alarm keeps checking while the job waits');
  const badge = badgeFor({ recording: true, pauses: runner.pauses });
  assert.equal(badge.text, '!');
  assert.equal(badge.color, BADGE_ATTENTION);
  assert.match(badge.title, /needs attention, Set a budget/);
  // Entering a budget resumes the job on the next pass.
  store.records.set('settings', settingsWith());
  await runner.pump();
  assert.equal(store.jobsMap.size, 0);
  assert.deepEqual(runner.pauses, {});
  assert.deepEqual(pauseEvents.at(-1), {});
});

test('a reached cap pauses AI with the CAP badge, and a cap hit during the call requeues', async () => {
  const { runner, store, log } = setup();
  store.ledger.push({ at: Date.now(), provider: 'claude', cost: 19 }); // cap is 95% of $20
  store.jobsMap.set('job-note', noteJob());
  await runner.pump();
  assert.equal(runner.pauses.claude.code, 'budget-paused');
  assert.equal(store.jobsMap.get('job-note').state, 'queued');
  const badge = badgeFor({ recording: true, lecture: 'Gradient descent', pauses: runner.pauses });
  assert.equal(badge.text, 'CAP');
  assert.equal(badge.color, BADGE_CAP);
  assert.match(badge.title, /Claude cap reached\. Capture continues\./);
  // The budget passes the pre-check but is spent by the time the call starts.
  store.ledger.length = 0;
  store.budgetFailures = 0;
  await runner.pump(); // resumes and completes
  assert.equal(store.jobsMap.size, 0);
  store.jobsMap.set('job-2', noteJob({ id: 'job-2' }));
  const original = store.assertBudget;
  let checks = 0;
  store.assertBudget = async (...args) => {
    if (++checks === 2) store.budgetFailures = 1;
    return original(...args);
  };
  const fetchesBefore = log.filter(s => s === 'fetch').length;
  await runner.pump();
  const job = store.jobsMap.get('job-2');
  assert.equal(job.state, 'queued');
  assert.equal(job.attempts, 0, 'A pause does not spend an attempt');
  assert.equal(job.lease, undefined);
  assert.equal(log.filter(s => s === 'fetch').length, fetchesBefore);
  assert.equal(runner.pauses.claude.code, 'budget-paused');
});

test('a missing key pauses with the attention badge; recording alone shows REC', () => {
  assert.deepEqual(
    {
      text: badgeFor({ recording: true, lecture: 'L1' }).text,
      color: badgeFor({ recording: true }).color
    },
    { text: 'REC', color: BADGE_REC }
  );
  assert.match(badgeFor({ recording: true, lecture: 'L1' }).title, /recording L1/);
  assert.equal(badgeFor({}).text, '');
  const both = badgeFor({
    recording: true,
    pauses: {
      claude: { code: 'budget-paused', message: 'paused' },
      openai: { code: 'missing-key', message: 'Add an OpenAI API key' }
    }
  });
  assert.equal(both.text, '!');
});

test('a job without a key waits with a clear message and no provider call', async () => {
  const { runner, store, log } = setup({ keys: { openai: KEYS.openai } });
  store.jobsMap.set('job-note', noteJob());
  await runner.pump();
  assert.equal(store.jobsMap.get('job-note').state, 'queued');
  assert.match(store.jobsMap.get('job-note').error, /AI notes need a Claude key/);
  assert.equal(runner.pauses.claude.code, 'missing-key');
  assert.equal(log.includes('fetch'), false);
});

test('leases: a job running under a live lease is never run twice', async () => {
  const a = setup({ owner: ownerId('sw', 'a') });
  const job = noteJob({
    state: 'running',
    attempts: 1,
    lease: { owner: ownerId('offscreen', 'x'), until: Date.now() + 60000 }
  });
  a.store.jobsMap.set(job.id, job);
  await a.runner.pump();
  assert.equal(a.log.includes('fetch'), false, 'Another context holds a live lease');
  assert.equal(a.store.jobsMap.get(job.id).lease.owner, ownerId('offscreen', 'x'));
  // Two runners racing over one queued job make exactly one provider call.
  const shared = setup({ owner: ownerId('sw', 'b') });
  shared.store.jobsMap.set('job-note', noteJob());
  const second = createRunner({
    store: shared.store,
    getKey: async provider => KEYS[provider],
    fetchImpl: shared.replay.fetchImpl,
    applyResult: engineStub(shared.store),
    owner: ownerId('offscreen', 'c')
  });
  await Promise.all([shared.runner.pump(), second.pump()]);
  assert.equal(shared.log.filter(step => step === 'fetch').length, 1);
  assert.equal(shared.store.ledger.length, 1);
  assert.equal(shared.store.jobsMap.size, 0);
});

test('lease rules: expiry, dead instances and renewal', () => {
  const now = 1000,
    me = ownerId('sw', 'new'),
    job = { id: 'j', state: 'queued', attempts: 0, nextAt: 0 };
  assert.equal(claimable({ ...job, nextAt: now + 1 }, me, now), false, 'Backoff not due');
  const leased = leaseJob(job, me, now, 500);
  assert.deepEqual(leased.lease, { owner: me, until: 1500 });
  assert.equal(leased.attempts, 1);
  assert.equal(leaseJob(leased, ownerId('offscreen', 'o'), now + 100), null);
  assert.equal(leaseDead(leased.lease, ownerId('offscreen', 'o'), now + 100), false);
  // A stopped worker's lease is dead for the next worker at once, and for anyone after expiry.
  assert.equal(leaseDead(leased.lease, ownerId('sw', 'other'), now + 100), true);
  assert.equal(leaseDead(leased.lease, ownerId('offscreen', 'o'), now + 600), true);
  const resumed = leaseJob(
    { ...leased, output: { result: {} } },
    ownerId('sw', 'other'),
    now + 100
  );
  assert.equal(resumed.attempts, 1, 'Resuming with a saved answer does not spend another attempt');
  assert.equal(
    leaseJob(leased, ownerId('sw', 'other'), now + 100).attempts,
    2,
    'Resuming without a saved answer pays for the call again, so it spends an attempt'
  );
  assert.equal(renewLease(leased, ownerId('sw', 'other'), now), null);
  assert.equal(renewLease(leased, me, 2000, 500).lease.until, 2500);
  const retry = failedJob(leased, { message: 'HTTP 529', retryable: true }, now);
  assert.equal(retry.state, 'queued');
  assert.equal(retry.nextAt, now + 10000);
  assert.equal(retry.lease, undefined);
  assert.equal(failedJob({ ...leased, attempts: 5 }, { retryable: true }, now).state, 'blocked');
  assert.equal(failedJob(leased, { message: 'bad' }, now).state, 'blocked');
  assert.equal(requeuedJob(leased, 'paused').attempts, 0);
});

test('an outage is waited out for about an hour, and costs no attempt', () => {
  const offline = { message: 'Could not reach Claude.', code: 'network', retryable: true };
  let job = { id: 'j', kind: 'generate', state: 'queued', attempts: 0, nextAt: 0 },
    now = 0;
  const waits = [];
  for (;;) {
    const failed = failedJob(
      { ...job, state: 'running', attempts: job.attempts + 1 },
      offline,
      now
    );
    if (failed.state === 'blocked') break;
    assert.equal(failed.attempts, 0);
    waits.push((failed.nextAt - now) / 1000);
    [job, now] = [failed, failed.nextAt];
  }
  assert.deepEqual(waits.slice(0, 5), [10, 20, 40, 60, 60]);
  assert.equal(waits.length, MAX_OUTAGES);
  assert.ok(now > 55 * 60000 && now < 65 * 60000, `${now / 60000} minutes`);
  assert.equal(retriedJob(job).outages, undefined, 'Retry starts afresh');
  // Google's side of the same thing; a cut answer and a timeout may be paid, so they count.
  const running = { ...job, outages: 0, state: 'running', attempts: 1 };
  assert.equal(failedJob(running, { ...offline, code: 'unreachable' }, 0).attempts, 0);
  for (const code of ['cut', 'timeout', 'overloaded'])
    assert.equal(failedJob(running, { ...offline, code }, 0).attempts, 1, code);
  assert.equal(
    failedJob({ ...running, attempts: 5 }, { ...offline, code: 'cut' }, 0).state,
    'blocked'
  );
});

test('a stopped worker: the next worker resumes its running job', async () => {
  const shared = setup({ owner: ownerId('sw', 'first') });
  let started;
  const hung = new Promise(resolve => (started = resolve));
  // The first worker's call never answers, as when Chrome stops the worker mid-stream.
  const first = createRunner({
    store: shared.store,
    getKey: async provider => KEYS[provider],
    fetchImpl: (url, init) =>
      new Promise((resolve, reject) => {
        started();
        init.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
      }),
    applyResult: engineStub(shared.store),
    owner: ownerId('sw', 'first')
  });
  shared.store.jobsMap.set('job-note', noteJob());
  const stopped = first.pump();
  await hung;
  const running = shared.store.jobsMap.get('job-note');
  assert.equal(running.state, 'running');
  assert.equal(running.lease.owner, ownerId('sw', 'first'));
  // A new worker instance starts (alarm, message or browser start) and pumps.
  const second = createRunner({
    store: shared.store,
    getKey: async provider => KEYS[provider],
    fetchImpl: shared.replay.fetchImpl,
    applyResult: engineStub(shared.store, shared.applied),
    owner: ownerId('sw', 'second')
  });
  await second.pump();
  assert.equal(shared.store.jobsMap.size, 0, 'The resumed job completed');
  assert.equal(shared.applied.length, 1);
  assert.equal(shared.store.ledger.length, 1);
  // The first worker's leftover call is gone; it cannot touch the finished job.
  await first.cancel({ jobId: 'job-note' });
  await stopped;
  assert.equal(shared.store.jobsMap.size, 0);
});

test('a saved answer is applied on resume without paying for it again', async () => {
  const { runner, store, log, applied } = setup({ owner: ownerId('sw', 'next') });
  store.jobsMap.set(
    'job-note',
    noteJob({
      state: 'running',
      attempts: 1,
      output: { result: NOTE_RESULT },
      lease: { owner: ownerId('sw', 'gone'), until: Date.now() + 60000 }
    })
  );
  await runner.pump();
  assert.equal(log.includes('fetch'), false);
  assert.equal(log.includes('reserve'), false);
  assert.equal(applied.length, 1);
  assert.equal(store.jobsMap.size, 0);
});

test('retry rules: retryable failures back off; a rejected answer blocks and is dropped', async () => {
  const failing = setup({
    fetchImpl: async () =>
      new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error' } }), {
        status: 529,
        headers: { 'content-type': 'application/json' }
      })
  });
  failing.store.jobsMap.set('job-note', noteJob());
  await failing.runner.pump();
  const retry = failing.store.jobsMap.get('job-note');
  assert.equal(retry.state, 'queued');
  assert.equal(retry.attempts, 1);
  assert.ok(retry.nextAt > Date.now());
  assert.match(failing.statuses.at(-1).message, /Note task will retry/);
  assert.equal(failing.store.ledger.length, 0, 'No ledger row without a response');
  const rejecting = setup({
    applyResult: async () => ({ error: 'Generated sections must cite supplied evidence IDs.' })
  });
  rejecting.store.jobsMap.set('job-note', noteJob());
  await rejecting.runner.pump();
  const blocked = rejecting.store.jobsMap.get('job-note');
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.output, undefined, 'Retry asks the provider again');
  assert.match(rejecting.statuses.at(-1).message, /needs attention/);
});

test('canceling a running job aborts the call and removes it', async () => {
  let started;
  const begun = new Promise(resolve => (started = resolve));
  const { runner, store, statuses } = setup({
    fetchImpl: (url, init) =>
      new Promise((resolve, reject) => {
        started();
        init.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
      })
  });
  store.jobsMap.set('job-note', noteJob());
  const pass = runner.pump();
  await begun;
  assert.deepEqual(await runner.cancel({ jobId: 'job-note' }), { ok: true, canceled: true });
  await pass;
  assert.equal(store.jobsMap.size, 0);
  assert.match(statuses.at(-1).message, /canceled/);
});

test('notes off: no job runs, but the tutor still answers with a saved key', async () => {
  const { runner, store, log } = setup({ settings: settingsWith({ noteMode: 'off' }) });
  store.jobsMap.set('job-note', noteJob());
  await runner.pump();
  assert.equal(log.includes('fetch'), false);
  assert.equal(store.jobsMap.get('job-note').state, 'queued');
  assert.equal((await runner.status()).ai, false);
  assert.equal((await runner.status()).transcription, false);
  const answer = await runner.request('tutor', {
    input: { question: 'Why does the loss overshoot?', sources: TUTOR_SOURCES }
  });
  assert.deepEqual(answer.result, TUTOR_RESULT);
  const keyless = setup({ settings: settingsWith({ noteMode: 'off' }), keys: {} });
  await assert.rejects(
    keyless.runner.request('tutor', { input: {} }),
    /AI notes need a Claude key/
  );
});

test('notes off globally: a course profile that turns notes on lets the runner work', async () => {
  const { runner, store } = setup({ settings: settingsWith({ noteMode: 'off' }) });
  store.records.set('profiles', { courses: { 'udemy:c1': { noteMode: 'interval' } } });
  assert.equal((await runner.status()).ai, true);
  store.records.set('profiles', { courses: { 'udemy:c1': { noteMode: 'off' } } });
  assert.equal((await runner.status()).ai, false);
});

test("a Redraft's calls run with notes off, on the service it chose, and are ledgered like live calls", async () => {
  // Preferences say Claude with notes off; the Redraft asks for OpenAI.
  const { runner, store, replay, applied } = setup({ settings: settingsWith({ noteMode: 'off' }) });
  store.jobsMap.set(
    'redraft-job',
    noteJob({
      id: 'redraft-job',
      provider: 'openai',
      payload: { input: noteInput(), redraft: { run: 'r1', call: 1 } }
    })
  );
  await runner.pump();
  assert.equal(replay.requests.length, 1);
  assert.match(replay.requests[0].url, /^https:\/\/api\.openai\.com\/v1\/responses$/);
  assert.equal(JSON.parse(replay.requests[0].body).model, 'gpt-6-luna');
  const row = store.ledger[0];
  assert.deepEqual(
    [row.provider, row.model, row.step, row.course, row.lecture, row.lectureId],
    ['openai', 'gpt-6-luna', 'draft', 'Replay Course', 'Gradient descent', 'gd']
  );
  assert.equal(applied.length, 1);
});

test("a Redraft waits for its service's key and budget exactly as live notes do", async () => {
  const keyless = setup({ keys: { claude: KEYS.claude } });
  keyless.store.jobsMap.set(
    'redraft-job',
    noteJob({
      id: 'redraft-job',
      provider: 'openai',
      payload: { input: noteInput(), redraft: { run: 'r1', call: 1 } }
    })
  );
  await keyless.runner.pump();
  assert.equal(keyless.log.includes('fetch'), false);
  assert.equal(keyless.store.jobsMap.get('redraft-job').state, 'queued');
  assert.equal(keyless.runner.pauses.openai.code, 'missing-key');
  // No credit entered for the chosen service: no call either.
  const poor = setup({ settings: settingsWith({ budgets: { claude: { credit: 5 } } }) });
  poor.store.jobsMap.set(
    'redraft-job',
    noteJob({
      id: 'redraft-job',
      provider: 'openai',
      payload: { input: noteInput(), redraft: { run: 'r1', call: 1 } }
    })
  );
  await poor.runner.pump();
  assert.equal(poor.log.includes('fetch'), false);
  assert.equal(poor.runner.pauses.openai.code, 'budget-missing');
});

const transcribeJob = () => ({
  id: 'job-audio',
  kind: 'transcribe',
  sessionId: 'replay-session',
  payload: { assetKey: 'replay-session:audio:1', start: 30, end: 36 },
  state: 'queued',
  attempts: 0,
  nextAt: 0,
  created: 1
});

test('transcription is skipped with a clear status when no OpenAI key is saved', async () => {
  const { runner, store, log, statuses, pauseEvents } = setup({ keys: { claude: KEYS.claude } });
  store.assets.set('replay-session:audio:1', AUDIO());
  store.jobsMap.set('job-audio', transcribeJob());
  await runner.pump();
  await runner.pump();
  assert.equal(store.jobsMap.size, 0);
  assert.equal(store.assets.size, 0, 'The audio segment is dropped with its job');
  assert.equal(log.includes('fetch'), false);
  assert.equal(log.includes('reserve'), false);
  assert.deepEqual(
    statuses.map(s => s.message),
    [TRANSCRIPTION_SKIPPED],
    'One status line, not an error loop'
  );
  assert.deepEqual(pauseEvents, [], 'No pause and no attention badge');
  assert.equal((await runner.status()).transcription, false);
});

test('transcription uses the OpenAI key and model whatever the note provider', async () => {
  const { runner, store, applied } = setup();
  store.assets.set('replay-session:audio:1', AUDIO());
  store.jobsMap.set('job-audio', transcribeJob());
  await runner.pump();
  assert.equal(applied[0].kind, 'transcribe');
  assert.equal(typeof applied[0].output.text, 'string');
  const row = store.ledger[0];
  assert.equal(row.provider, 'openai');
  assert.equal(row.model, 'gpt-4o-mini-transcribe');
  assert.equal(row.step, 'transcription');
  assert.ok(row.audioSeconds > 0);
  assert.equal((await runner.status()).transcription, true);
});

test('the tutor goes through the runner and is recorded under step tutor', async () => {
  const { runner, store } = setup();
  const answer = await runner.request('tutor', {
    input: { question: 'Why does the loss overshoot?', sources: TUTOR_SOURCES },
    context: { course: 'Replay Course', courseId: 'replay-course', lecture: 'Gradient descent' }
  });
  assert.deepEqual(answer.result, TUTOR_RESULT);
  assert.equal(store.ledger[0].step, 'tutor');
  assert.equal(store.ledger[0].model, 'claude-haiku-5-5');
  assert.equal(store.ledger[0].course, 'Replay Course');
});

test("a course's subject and path are asked on the live-draft model and recorded under step organize", async () => {
  const requests = [];
  const { runner, store, applied, session } = setup({
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(
        claudeStream(JSON.stringify({ subject: 'Machine learning', learningPath: 'Optimization' })),
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      );
    }
  });
  store.jobsMap.set('organize:youtube:replay-course', {
    id: 'organize:youtube:replay-course',
    kind: 'organize',
    sessionId: session.id,
    payload: {
      courseKey: 'youtube:replay-course',
      input: organizeInput(session, {}, 'English')
    },
    state: 'queued',
    attempts: 0,
    nextAt: 0,
    created: 1
  });
  await runner.pump();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.model, 'claude-haiku-5-5');
  assert.ok(requests[0].body.max_tokens <= 200);
  assert.deepEqual(
    applied.map(a => a.kind),
    ['organize']
  );
  assert.deepEqual(applied[0].output.result, {
    subject: 'Machine learning',
    learningPath: 'Optimization'
  });
  assert.equal(store.ledger.length, 1);
  assert.equal(store.ledger[0].step, 'organize');
  assert.equal(store.ledger[0].model, 'claude-haiku-5-5');
});

test('semantic search with an OpenAI key uses embeddings, recorded under step search', async () => {
  const { runner, store } = setup();
  const answer = await runner.request('embed', { texts: ['gradient descent', 'learning rate'] });
  assert.deepEqual(answer.vectors, [
    [0.1, 0.2, 0.3],
    [0.5, -0.25, 0.125]
  ]);
  assert.equal(store.ledger[0].provider, 'openai');
  assert.equal(store.ledger[0].model, 'text-embedding-3-small');
  assert.equal(store.ledger[0].step, 'search');
  assert.equal((await runner.status()).search, 'embeddings');
});

const sse = events =>
  events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
function claudeStream(
  text,
  { stopReason = 'end_turn', output = 12, model = 'claude-haiku-5-5' } = {}
) {
  return sse([
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_stub',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 420, output_tokens: 1 }
        }
      }
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: output }
      }
    ],
    ['message_stop', { type: 'message_stop' }]
  ]);
}

test('Claude only: Haiku re-ranks the keyword shortlist in one structured call', async () => {
  const requests = [];
  const { runner, store } = setup({
    keys: { claude: KEYS.claude },
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(claudeStream(JSON.stringify({ ids: ['E2', 'E31', 'E1', 'E2'] })), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      });
    }
  });
  assert.equal((await runner.status()).search, 'rerank');
  const candidates = Array.from({ length: 40 }, (_, i) => ({
    id: 'chunk-' + i,
    text: 'Excerpt ' + i
  }));
  const answer = await runner.request('rerank', { query: 'learning rate', candidates });
  assert.deepEqual(answer.ids, ['chunk-1', 'chunk-0']);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /^https:\/\/api\.anthropic\.com\/v1\/messages/);
  const body = requests[0].body;
  assert.equal(body.model, 'claude-haiku-5-5');
  assert.equal(body.output_config.format.type, 'json_schema');
  const sent = JSON.parse(body.messages[0].content[0].text);
  assert.equal(sent.excerpts.length, 30, 'Only the top 30 keyword matches are sent');
  assert.equal(sent.query, 'learning rate');
  const row = store.ledger[0];
  assert.equal(row.provider, 'claude');
  assert.equal(row.step, 'search');
  assert.equal(row.model, 'claude-haiku-5-5');
  assert.equal(row.input, 420);
  assert.deepEqual(rankedIds({ ids: ['a', 'x', 'a'] }, ['a', 'b']), ['a']);
  assert.throws(() => rankedIds({}, ['a']), /invalid/);
});

// An OpenAI Responses stream that answers `text`, for a stubbed call.
function openaiStream(text, model) {
  const base = { id: 'resp_stub', object: 'response', model, status: 'in_progress', output: [] };
  return sse([
    ['response.created', { type: 'response.created', response: base }],
    [
      'response.output_text.delta',
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text }
    ],
    [
      'response.completed',
      {
        type: 'response.completed',
        response: {
          ...base,
          status: 'completed',
          output: [
            {
              type: 'message',
              id: 'msg_stub',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text, annotations: [] }]
            }
          ],
          usage: {
            input_tokens: 500,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 40,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 540
          }
        }
      }
    ]
  ]);
}

// A request marked `escalate` (escalation.js: screenshots of code) runs on the
// escalation step's model, through the same budget, daily limit and ledger as every call.
test('a note request with screenshots of code runs on the escalation step, on each service', async () => {
  const text = JSON.stringify(NOTE_RESULT);
  for (const [provider, model] of [
    ['claude', 'claude-sonnet-5-5'],
    ['openai', 'gpt-6-sol']
  ]) {
    const requests = [];
    const { runner, store, log, applied } = setup({
      settings: settingsWith({ provider }),
      fetchImpl: async (url, init) => {
        requests.push(JSON.parse(init.body));
        return new Response(
          provider === 'claude' ? claudeStream(text, { model }) : openaiStream(text, model),
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        );
      }
    });
    const input = { ...noteInput(), escalate: true };
    store.jobsMap.set('job-note', noteJob({ payload: { input, priorResult: 'null' } }));
    await runner.pump();
    assert.equal(requests.length, 1, provider);
    assert.equal(requests[0].model, model, provider);
    assert.deepEqual(
      log.slice(log.indexOf('reserve') - 1, log.indexOf('reserve') + 3),
      [`budget:${provider}`, 'reserve', 'ledger', 'usage'],
      provider
    );
    assert.deepEqual(
      store.ledger.map(row => [row.provider, row.model, row.step]),
      [[provider, model, 'escalation']]
    );
    assert.ok(store.ledger[0].cost > 0 && store.ledger[0].priced);
    assert.equal(applied.length, 1);
    // The request is the same bytes as the draft's: only the model changes.
    const plain = notePrompt(noteInput()),
      sent = notePrompt(input);
    assert.deepEqual(sent, plain);
  }
  // The escalation model is the one Preferences holds for the step, and an unmarked draft stays a
  // draft.
  const requests = [];
  const { runner, store } = setup({
    settings: settingsWith({ models: { claude: { escalation: 'claude-haiku-5-5' } } }),
    fetchImpl: async (url, init) => {
      requests.push(JSON.parse(init.body));
      return new Response(claudeStream(text), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      });
    }
  });
  store.jobsMap.set(
    'job-a',
    noteJob({
      id: 'job-a',
      payload: { input: { ...noteInput(), escalate: true }, priorResult: 'null' }
    })
  );
  store.jobsMap.set('job-b', noteJob({ id: 'job-b', created: 2 }));
  await runner.pump();
  assert.deepEqual(
    requests.map(r => r.model),
    ['claude-haiku-5-5', 'claude-haiku-5-5']
  );
  assert.deepEqual(store.ledger.map(r => r.step).sort(), ['draft', 'escalation']);
});

const streamed = (text, options) => async () =>
  new Response(claudeStream(text, options), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' }
  });

test('billed failures are recorded: a cut-off answer and unreadable output still cost', async () => {
  for (const [label, fetchImpl, code, calls] of [
    [
      'output limit',
      streamed('{"sessionId":', { stopReason: 'max_tokens', output: 6000 }),
      'incomplete',
      1
    ],
    // Unreadable output is asked for once more with a corrective message, so it costs twice.
    ['unreadable', streamed('not json at all'), 'invalid_response', 2]
  ]) {
    const { runner, store, log } = setup({ fetchImpl });
    store.jobsMap.set('job-note', noteJob());
    await runner.pump();
    assert.equal(store.ledger.length, calls, label + ': one ledger row per billed call');
    const row = store.ledger[0];
    assert.equal(row.step, 'draft', label);
    assert.equal(row.input, 420, label);
    assert.ok(row.output > 0 && row.cost > 0, label);
    assert.deepEqual(
      log.slice(log.indexOf('reserve')),
      [
        'reserve',
        'ledger',
        'usage',
        'usage',
        ...(calls === 2 ? ['budget:claude', 'reserve', 'ledger', 'usage', 'usage'] : [])
      ],
      label + ': ledger and daily usage, then the failure count'
    );
    assert.deepEqual(store.usage.at(-1), { failures: 1 });
    assert.equal(store.jobsMap.get('job-note').state, 'blocked', label);
    assert.match(
      store.jobsMap.get('job-note').error,
      code === 'incomplete' ? /stopped before/ : /malformed/
    );
  }
  // The tutor records a billed refusal the same way.
  const refusing = setup({ fetchImpl: streamed('', { stopReason: 'refusal', output: 3 }) });
  await assert.rejects(
    refusing.runner.request('tutor', {
      input: { question: 'q', sources: TUTOR_SOURCES },
      context: { course: 'Replay Course' }
    }),
    /declined/
  );
  assert.equal(refusing.store.ledger[0].step, 'tutor');
  assert.equal(refusing.store.ledger[0].output, 3);
});

test('a paused provider does not use up daily requests, even when the cap hits mid-call', async () => {
  const { runner, store, log } = setup();
  store.jobsMap.set('job-note', noteJob());
  let checks = 0;
  const original = store.assertBudget;
  store.assertBudget = async (...args) => {
    if (++checks === 2) store.budgetFailures = 1; // passes the pre-check, fails in the call
    return original(...args);
  };
  await runner.pump();
  assert.equal(log.includes('reserve'), false);
  assert.equal(runner.pauses.claude.code, 'budget-paused');
});

test('a rejected key (401) flags the provider like a missing key, until a new key is saved', async () => {
  let calls = 0;
  const keys = { claude: 'test-claude-key-BAD-0009', openai: KEYS.openai };
  const replay = createReplayFetch({ mode: 'replay', store: fileStore() });
  const { runner, store, pauseEvents } = setup({
    keys,
    fetchImpl: async (url, init) => {
      calls++;
      if (!keys.claude.includes('BAD')) return replay(url, init);
      return new Response(
        JSON.stringify({
          type: 'error',
          error: { type: 'authentication_error', message: 'invalid x-api-key' }
        }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      );
    }
  });
  store.jobsMap.set('job-note', noteJob());
  await runner.pump();
  await runner.pump();
  await runner.pump();
  assert.equal(calls, 1, 'The rejected key is not retried');
  const job = store.jobsMap.get('job-note');
  assert.equal(job.state, 'queued');
  assert.equal(job.attempts, 0);
  assert.match(job.error, /Claude rejected the API key\. Check it in Preferences under AI notes/);
  assert.equal(runner.pauses.claude.code, 'bad-key');
  const badge = badgeFor({ recording: true, pauses: runner.pauses });
  assert.equal(badge.text, '!');
  assert.match(badge.title, /rejected the API key/);
  assert.ok(pauseEvents.length >= 1);
  assert.doesNotMatch(
    JSON.stringify(store.records.get('ai-pause')),
    /BAD-0009/,
    'Keys are never stored'
  );
  // A new key clears the flag and the job runs again.
  keys.claude = KEYS.claude;
  await runner.pump();
  assert.equal(calls, 2);
  assert.equal(store.jobsMap.size, 0, 'The job ran with the new key');
  assert.equal(runner.pauses.claude?.code, undefined);
});

test('a 401 in the tutor flags the provider too', async () => {
  const { runner } = setup({
    fetchImpl: async () =>
      new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' }
      })
  });
  await assert.rejects(
    runner.request('tutor', { input: { question: 'q', sources: TUTOR_SOURCES } }),
    /rejected the API key/
  );
  assert.equal(runner.pauses.claude.code, 'bad-key');
  await runner.pump(); // no jobs: the flag stays until the key changes
  assert.equal(runner.pauses.claude.code, 'bad-key');
});

/* ------------------- One bad answer does not stop the lecture (R3) ------------------- */

const BAD_MARKER = 'BAD-ANSWER-MARKER';
const badResult = () => ({
  ...NOTE_RESULT,
  sections: NOTE_RESULT.sections.map((section, index) =>
    index ? section : { ...section, heading: BAD_MARKER, evidenceIds: ['no-such-cue'] }
  )
});

// Answers each provider request with the next reply and keeps the request bodies.
function answers(...replies) {
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    requests.push(JSON.parse(init.body));
    const reply = replies[Math.min(requests.length, replies.length) - 1];
    return streamed(typeof reply === 'string' ? reply : JSON.stringify(reply))();
  };
  return { fetchImpl, requests };
}
const promptText = body => body.messages[0].content.map(part => part.text || '').join('\n');

// The offscreen engine's check: the real validation, with the invalid-answer flag it sets.
function validatingEngine(store, applied) {
  return async ({ jobId, owner }) => {
    const job = store.jobsMap.get(jobId);
    if (!job || job.state !== 'running' || job.lease?.owner !== owner || !job.output)
      return { error: 'This task is no longer running.', retryable: false };
    try {
      validateGenerated(job.output.result, job.payload.input, lessonSession());
    } catch (error) {
      return { error: error.message, retryable: false, invalid: true };
    }
    applied.push({ jobId, output: structuredClone(job.output) });
    await store.updateJob(jobId, () => null);
    return { ok: true };
  };
}
function retrySetup(replies, options = {}) {
  const applied = [],
    provider = answers(...replies);
  const ctx = setup({
    fetchImpl: provider.fetchImpl,
    applyResult: async args => ctx.engine(args),
    ...options
  });
  ctx.engine = validatingEngine(ctx.store, applied);
  return { ...ctx, applied, requests: provider.requests };
}

test('a note job queued before short ids is sent with short ids, and its answer applies', async () => {
  const { runner, store, applied, requests } = retrySetup([NOTE_RESULT]);
  // The input as the engine queued it before short ids: full ids and no handles.
  const queued = structuredClone(noteInput());
  delete queued.shortIds;
  delete queued.sectionRefs;
  for (const item of [...queued.cues, ...queued.images]) delete item.h;
  store.jobsMap.set('job-note', noteJob({ payload: { input: queued, priorResult: 'null' } }));
  await runner.pump();
  assert.equal(requests.length, 1, 'no corrective retry');
  const text = promptText(requests[0]);
  assert.doesNotMatch(text, /frame-20|replay-session/);
  assert.match(text, /"frames":\[\{"id":"f1"/);
  assert.match(text, /Frame f1 at 20 s/);
  assert.equal(applied.length, 1);
});

test('a task whose input cannot be saved again is given back, not left running', async () => {
  const { runner, store, requests } = retrySetup([NOTE_RESULT]);
  const queued = structuredClone(noteInput());
  delete queued.shortIds;
  store.jobsMap.set('job-note', noteJob({ payload: { input: queued, priorResult: 'null' } }));
  const { claimJob, updateJob } = store;
  store.claimJob = async (...args) => {
    const claimed = await claimJob(...args);
    if (claimed)
      store.updateJob = async () => {
        store.updateJob = updateJob;
        throw Error('The disk is full.');
      };
    return claimed;
  };
  await runner.pump();
  assert.equal(requests.length, 0, 'no call was made');
  const job = store.jobsMap.get('job-note');
  assert.notEqual(job.state, 'running');
  assert.equal(job.lease, undefined);
  assert.match(job.error, /The disk is full/);
});

test('a malformed answer retries once with the reason in the prompt, then the valid answer is applied', async () => {
  const { runner, store, applied, requests, statuses } = retrySetup([badResult(), NOTE_RESULT]);
  store.jobsMap.set('job-note', noteJob());
  await runner.pump();
  assert.equal(requests.length, 2, 'One retry, no more');
  assert.doesNotMatch(promptText(requests[0]), /"correction":/);
  const retry = promptText(requests[1]);
  assert.match(retry, /"correction":"Your previous answer/);
  assert.match(retry, /A section cites missing evidence/);
  assert.doesNotMatch(retry, new RegExp(BAD_MARKER), 'The bad answer is not echoed');
  assert.equal(requests[1].model, requests[0].model, 'Same step, same model');
  assert.equal(store.jobsMap.size, 0, 'The valid answer was applied and the job is done');
  assert.deepEqual(applied[0].output.result, NOTE_RESULT);
  assert.equal(applied.length, 1);
  assert.equal(store.ledger.length, 2, 'Both attempts are ledgered');
  assert.deepEqual(
    store.ledger.map(row => [row.step, row.model, row.lectureId]),
    [
      ['draft', 'claude-haiku-5-5', 'gd'],
      ['draft', 'claude-haiku-5-5', 'gd']
    ]
  );
  assert.ok(store.ledger.every(row => row.cost > 0));
  assert.equal(statuses.at(-1).error ?? false, false, 'No failure is reported');
});

test('unreadable provider output is retried once the same way', async () => {
  const { runner, store, applied, requests } = retrySetup(['not json at all', NOTE_RESULT]);
  store.jobsMap.set('job-note', noteJob());
  await runner.pump();
  assert.equal(requests.length, 2);
  assert.match(promptText(requests[1]), /"correction":"Your previous answer.*malformed JSON/);
  assert.equal(applied.length, 1);
  assert.equal(store.ledger.length, 2, 'The unreadable answer was billed and is ledgered');
});

test('two bad answers fail only that chunk; a later chunk on new evidence still generates', async () => {
  const { runner, store, applied, requests, statuses } = retrySetup([
    badResult(),
    badResult(),
    NOTE_RESULT
  ]);
  store.jobsMap.set('job-note', noteJob());
  await runner.pump();
  assert.equal(requests.length, 2, 'Original plus one corrective retry');
  const failed = store.jobsMap.get('job-note');
  assert.equal(failed.state, 'blocked');
  assert.equal(failed.chunkFailed, true);
  assert.match(failed.error, /rejected twice: .*cites missing evidence/);
  assert.equal(failed.output, undefined, 'The rejected answer is dropped');
  assert.deepEqual(failed.payload.input.cues, noteInput().cues, 'Its evidence is kept for Retry');
  assert.equal(store.ledger.length, 2);
  assert.equal(statuses.at(-1).error, true);
  assert.match(statuses.at(-1).message, /Later notes continue.*Retry/);
  // New evidence queues a new chunk; the failed one does not block it.
  store.jobsMap.set('job-later', noteJob({ id: 'job-later', created: 2 }));
  await runner.pump();
  assert.equal(requests.length, 3);
  assert.doesNotMatch(promptText(requests[2]), /"correction":/, 'A fresh chunk has no correction');
  assert.deepEqual(
    applied.map(a => a.jobId),
    ['job-later']
  );
  assert.equal(store.jobsMap.has('job-later'), false);
  assert.equal(store.jobsMap.get('job-note').state, 'blocked', 'The failed chunk stays listed');
});

test('Retry runs the failed chunk again from its saved evidence and merges like any answer', async () => {
  const { runner, store, applied, requests } = retrySetup([badResult(), badResult(), NOTE_RESULT]);
  store.jobsMap.set('job-note', noteJob());
  await runner.pump();
  const failed = store.jobsMap.get('job-note');
  assert.equal(failed.chunkFailed, true);
  const notes = { priorResult: '{"later":"notes"}', previous: { summary: 'Newer', sections: [] } };
  store.jobsMap.set('job-note', retriedJob(failed, notes));
  const queued = store.jobsMap.get('job-note');
  assert.equal(queued.state, 'queued');
  assert.equal(queued.attempts, 0);
  assert.equal(queued.chunkFailed, undefined);
  assert.equal(queued.invalid, undefined);
  assert.equal(queued.correction, undefined);
  assert.equal(queued.payload.priorResult, notes.priorResult, 'Rebased on the notes as they are');
  assert.deepEqual(queued.payload.input.previous, notes.previous);
  assert.deepEqual(queued.payload.input.cues, failed.payload.input.cues, 'Same saved evidence');
  await runner.pump();
  assert.equal(requests.length, 3);
  assert.doesNotMatch(promptText(requests[2]), /"correction":/);
  assert.match(promptText(requests[2]), /"summary":"Newer"/);
  assert.deepEqual(
    applied.map(a => a.jobId),
    ['job-note']
  );
  assert.equal(store.jobsMap.size, 0);
  assert.equal(store.ledger.length, 3);
  // A job that was not a failed chunk is retried exactly as before.
  const plain = { ...noteJob({ state: 'blocked', attempts: 3, error: 'Daily limit' }) };
  assert.deepEqual(retriedJob(plain, notes), { ...plain, state: 'queued', nextAt: 0, attempts: 0 });
});

test('a failed chunk leaves later evidence open; its own evidence waits for Retry', () => {
  const session = lessonSession();
  assert.equal(openEvidence(session, []), session, 'No jobs: the lesson as it is');
  assert.equal(
    openEvidence(session, [noteJob({ state: 'running' })]),
    null,
    'A chunk in flight: wait'
  );
  assert.equal(
    openEvidence(session, [noteJob({ state: 'blocked' })]),
    null,
    'Other failures still hold'
  );
  // A rewrite carries no evidence: one that failed for any reason holds nothing back.
  assert.deepEqual(
    openEvidence(session, [
      noteJob({ kind: 'rewrite', state: 'blocked', payload: { input: { window: 0 } } })
    ]),
    session
  );
  assert.equal(
    openEvidence(session, [
      noteJob({ kind: 'rewrite', state: 'queued', payload: { input: { window: 0 } } })
    ]),
    null,
    'a rewrite waiting or running still comes first'
  );
  const failed = noteJob({
    state: 'blocked',
    chunkFailed: true,
    payload: {
      input: { cues: [{ id: 'c1' }], images: [{ id: 'frame-20' }] },
      priorResult: 'null'
    }
  });
  const open = openEvidence(session, [failed]);
  assert.deepEqual(
    open.cues.map(c => c.id),
    ['c2'],
    'New cues generate; the failed chunk cues stay out'
  );
  assert.deepEqual(open.frames, []);
  assert.equal(
    openEvidence(session, [failed, noteJob({ id: 'next', state: 'queued' })]),
    null,
    'Chunks run one at a time'
  );
  // An answer held for review (the notes changed while it was written) waits aside the same
  // way: later evidence drafts, and its own waits for the merge.
  const held = { ...failed, chunkFailed: undefined, state: 'review', review: {} };
  assert.deepEqual(
    openEvidence(session, [held]).cues.map(c => c.id),
    ['c2']
  );
  assert.equal(openEvidence(session, [held, noteJob({ id: 'next', state: 'running' })]), null);
});

test('a budget pause during the corrective retry requeues the job with its correction kept', async () => {
  const { runner, store, applied, requests, pauseEvents } = retrySetup([badResult(), NOTE_RESULT]);
  store.jobsMap.set('job-note', noteJob());
  // The cap is reached right after the first answer.
  const original = store.appendLedger;
  store.appendLedger = async row => {
    await original(row);
    store.budgetFailures = 1;
  };
  await runner.pump();
  assert.equal(requests.length, 1, 'No second call while paused');
  const waiting = store.jobsMap.get('job-note');
  assert.equal(waiting.state, 'queued');
  assert.equal(waiting.invalid, 1);
  assert.match(waiting.correction, /cites missing evidence/);
  assert.equal(waiting.output, undefined);
  assert.equal(pauseEvents.at(-1).claude.code, 'budget-paused');
  assert.equal(applied.length, 0);
});

/* -------------------- Stalls, lost answers, cancels and billing -------------------- */

test('a refusal or an output-limit stop fails only that chunk, is not asked again, and later evidence still generates', async () => {
  for (const [label, stop, pattern, line] of [
    ['refusal', { stopReason: 'refusal', output: 3 }, /declined/, /Claude declined to write it/],
    [
      'output limit',
      { stopReason: 'max_tokens', output: 6000 },
      /stopped before finishing/,
      /reached the output limit/
    ]
  ]) {
    let calls = 0;
    const failedChunks = [];
    const { runner, store, applied, statuses } = setup({
      fetchImpl: async () =>
        ++calls === 1 ? streamed('{"sessionId":', stop)() : streamed(JSON.stringify(NOTE_RESULT))(),
      onChunkFailed: async chunk => void failedChunks.push(chunk)
    });
    store.jobsMap.set('job-note', noteJob());
    await runner.pump();
    assert.equal(calls, 1, label + ': not asked again with the same input');
    const failed = store.jobsMap.get('job-note');
    assert.equal(failed.state, 'blocked', label);
    assert.equal(failed.chunkFailed, true, label + ': only this chunk fails');
    assert.match(failed.error, pattern, label);
    assert.deepEqual(failed.payload.input.cues, noteInput().cues, label + ': evidence kept');
    assert.equal(store.ledger.length, 1, label + ': the stop is billed and recorded');
    assert.equal(statuses.at(-1).error, true);
    assert.match(statuses.at(-1).message, line);
    assert.match(statuses.at(-1).message, /Later notes continue.*Retry/);
    assert.deepEqual(failedChunks, [{ jobId: 'job-note', sessionId: 'replay-session' }]);
    assert.notEqual(
      openEvidence(lessonSession(), [failed]),
      null,
      label + ': the lecture is not stalled'
    );
    store.jobsMap.set('job-later', noteJob({ id: 'job-later', created: 2 }));
    await runner.pump();
    assert.equal(calls, 2);
    assert.deepEqual(
      applied.map(a => a.jobId),
      ['job-later']
    );
    assert.equal(store.jobsMap.get('job-note').state, 'blocked', label + ': waits for Retry');
  }
});

test('an answer that fails to apply for a passing reason is kept, and the retry applies it without a new call', async () => {
  assert.deepEqual(applyReply({ ok: true }), { ok: true });
  assert.deepEqual(applyReply({ error: 'The lesson store was busy.' }), {
    error: 'The lesson store was busy.',
    invalid: false,
    retryable: true
  });
  assert.deepEqual(applyReply({ error: 'Bad cite', code: 'invalid-answer' }), {
    error: 'Bad cite',
    invalid: true,
    retryable: false
  });
  assert.deepEqual(applyReply({ error: 'This task is no longer running.', retryable: false }), {
    error: 'This task is no longer running.',
    invalid: false,
    retryable: false
  });
  let failures = MAX_ATTEMPTS;
  const ctx = setup({
    applyResult: async args =>
      failures-- > 0 ? applyReply({ error: 'The lesson store was busy.' }) : ctx.engine(args)
  });
  ctx.engine = engineStub(ctx.store, ctx.applied);
  ctx.store.jobsMap.set('job-note', noteJob());
  await ctx.runner.pump();
  let job = ctx.store.jobsMap.get('job-note');
  assert.equal(job.state, 'queued', 'Retried');
  assert.deepEqual(job.output.result, NOTE_RESULT, 'The paid answer is kept');
  while (job.state === 'queued') {
    ctx.store.jobsMap.set('job-note', { ...job, nextAt: 0 });
    await ctx.runner.pump();
    job = ctx.store.jobsMap.get('job-note');
  }
  assert.equal(job.state, 'blocked', 'The attempt limit still holds');
  assert.equal(job.attempts, MAX_ATTEMPTS);
  assert.deepEqual(job.output.result, NOTE_RESULT, 'Kept for Retry even after the attempts');
  ctx.store.jobsMap.set('job-note', retriedJob(job));
  await ctx.runner.pump();
  assert.equal(ctx.replay.requests.length, 1, 'One provider call in all');
  assert.equal(ctx.store.ledger.length, 1);
  assert.equal(ctx.applied.length, 1);
  assert.equal(ctx.store.jobsMap.size, 0);
});

// A Claude stream that sends message_start and one text delta, then waits until it is aborted.
function hangingClaude(onStart) {
  const encoder = new TextEncoder();
  return async (url, init) => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            claudeStream('{"sessionId":').split('event: content_block_stop')[0] // stop mid-answer
          )
        );
        init.signal?.addEventListener('abort', () =>
          controller.error(new DOMException('The operation was aborted.', 'AbortError'))
        );
        onStart();
      }
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
}

test('a call canceled after the provider reported its input is recorded in the ledger', async () => {
  let streaming;
  const started = new Promise(resolve => (streaming = resolve));
  const { runner, store, statuses } = setup({
    fetchImpl: hangingClaude(() => {}),
    keepAlive: () => streaming() // called on the first streamed delta
  });
  store.jobsMap.set('job-note', noteJob());
  const pass = runner.pump();
  await started;
  assert.deepEqual(await runner.cancel({ jobId: 'job-note' }), { ok: true, canceled: true });
  await pass;
  assert.equal(store.jobsMap.size, 0);
  assert.match(statuses.at(-1).message, /Task canceled/);
  assert.equal(store.ledger.length, 1, 'The billed input is recorded');
  assert.equal(store.ledger[0].input, 420);
  assert.equal(store.ledger[0].model, 'claude-haiku-5-5');
  assert.ok(store.ledger[0].cost > 0);
  assert.equal(
    store.usage.some(u => u.failures),
    false,
    'A cancel is not counted as a failure'
  );
});

test('a resumed job without a saved answer spends an attempt and stops at the limit instead of paying again', async () => {
  const stale = { owner: ownerId('sw', 'gone'), until: Date.now() + 60000 };
  for (const kind of ['generate', 'transcribe']) {
    const { runner, store, log, statuses } = setup({ owner: ownerId('sw', 'next') });
    const job = kind === 'generate' ? noteJob() : transcribeJob();
    store.assets.set('replay-session:audio:1', AUDIO());
    store.jobsMap.set(job.id, { ...job, state: 'running', attempts: MAX_ATTEMPTS, lease: stale });
    await runner.pump();
    assert.equal(log.includes('fetch'), false, kind + ': no new call past the limit');
    assert.equal(log.includes('reserve'), false, kind);
    const blocked = store.jobsMap.get(job.id);
    assert.equal(blocked.state, 'blocked', kind);
    assert.equal(blocked.attempts, MAX_ATTEMPTS + 1, kind);
    assert.match(blocked.error, /interrupted 5 times/, kind);
    assert.equal(blocked.chunkFailed, kind === 'generate' ? true : undefined, kind);
    assert.equal(statuses.at(-1).error, true, kind);
  }
  // Below the limit, a resume pays once more and counts it.
  const { runner, store, log } = setup({ owner: ownerId('sw', 'next') });
  store.jobsMap.set('job-note', { ...noteJob(), state: 'running', attempts: 2, lease: stale });
  let seen;
  const original = store.updateJob;
  store.updateJob = async (id, change) =>
    original(id, job => {
      if (job?.state === 'running' && job.lease?.owner === ownerId('sw', 'next')) seen ??= job;
      return change(job);
    });
  await runner.pump();
  assert.equal(log.filter(step => step === 'fetch').length, 1);
  assert.equal(seen.attempts, 3);
});

test('keep-alive pings every lease renewal, so no gap reaches the 30 s idle limit', () => {
  let clock = 0;
  const pings = [];
  const ping = throttled(
    () => pings.push(clock),
    KEEP_ALIVE_MS,
    () => clock
  );
  // One streamed delta just after the call starts, then only lease renewals (no text streams
  // while the model reasons or audio uploads).
  clock = 500;
  ping();
  for (let renewal = LEASE_MS / 3; renewal <= 120000; renewal += LEASE_MS / 3) {
    clock = renewal;
    ping();
  }
  const gaps = pings.slice(1).map((at, i) => at - pings[i]);
  assert.ok(Math.max(...gaps) < 30000, `largest gap ${Math.max(...gaps)} ms`);
  // Bursts of deltas still ping at most once per throttle period.
  const burst = [];
  const limited = throttled(
    () => burst.push(clock),
    KEEP_ALIVE_MS,
    () => clock
  );
  for (clock = 0; clock < 30000; clock += 100) limited();
  assert.equal(burst.length, 3);
});

test('a cancel between the claim and the controller is not missed', async () => {
  const { runner, store, log, statuses } = setup();
  store.jobsMap.set('job-note', noteJob());
  let answer;
  const claim = store.claimJob;
  store.claimJob = async (...args) => {
    const claimed = await claim(...args);
    // The cancel lands after the claim committed, before the runner registers the call.
    if (claimed) answer = await runner.cancel({ jobId: claimed.id });
    return claimed;
  };
  await runner.pump();
  assert.deepEqual(answer, { ok: true, canceled: true });
  assert.equal(log.includes('fetch'), false, 'No call is made');
  assert.equal(log.includes('reserve'), false, 'No daily request is used');
  assert.equal(store.jobsMap.size, 0);
  assert.match(statuses.at(-1).message, /Task canceled/);
});

test('a call stopped because its lease was lost, or its job finished elsewhere, is not reported as canceled', async () => {
  for (const change of ['stolen', 'finished']) {
    let started;
    const begun = new Promise(resolve => (started = resolve));
    const { runner, store, statuses } = setup({
      leaseMs: 3000, // renewals every second
      fetchImpl: (url, init) =>
        new Promise((resolve, reject) => {
          started();
          init.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
        })
    });
    store.jobsMap.set('job-note', noteJob());
    const pass = runner.pump();
    await begun;
    const thief = { owner: ownerId('offscreen', 'other'), until: Date.now() + 60000 };
    if (change === 'stolen')
      store.jobsMap.set('job-note', { ...store.jobsMap.get('job-note'), lease: thief });
    else store.jobsMap.delete('job-note');
    await pass;
    assert.equal(
      statuses.some(s => /canceled/i.test(s.message)),
      false,
      change + ': no "Task canceled"'
    );
    if (change === 'stolen')
      assert.deepEqual(store.jobsMap.get('job-note').lease, thief, 'The new owner keeps it');
    else assert.equal(store.jobsMap.size, 0);
  }
});

test('a missing key or model does not use up a daily request', async () => {
  const keyless = setup({ keys: {} });
  await assert.rejects(
    keyless.runner.request('tutor', { input: { question: 'q', sources: TUTOR_SOURCES } }),
    /AI notes need a Claude key/
  );
  assert.deepEqual(keyless.log, ['budget:claude'], 'Budget, then the key; no request reserved');
  const modelless = setup();
  await assert.rejects(
    modelless.runner.call({ provider: 'claude', step: 'no-such-step', run: async () => ({}) }),
    /Choose a Claude model/
  );
  assert.equal(modelless.log.includes('reserve'), false);
  const ready = setup();
  await ready.runner.request('tutor', {
    input: { question: 'Why does the loss overshoot?', sources: TUTOR_SOURCES }
  });
  assert.deepEqual(
    ready.log.slice(0, 3),
    ['budget:claude', 'reserve', 'fetch'],
    'With a key and model, the daily request comes just before the call'
  );
});

test('a server-side fallback is ledgered per model, each part priced by the model that produced it', async () => {
  const iterations = [
    {
      type: 'message',
      model: 'claude-sonnet-5-5',
      input_tokens: 400,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0
    },
    {
      type: 'fallback_message',
      model: 'claude-haiku-5-5',
      input_tokens: 420,
      output_tokens: 30,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0
    }
  ];
  const text = JSON.stringify(NOTE_RESULT);
  const body = claudeStream(text).replace(
    '"usage":{"output_tokens":12}',
    `"usage":${JSON.stringify({ output_tokens: 30, input_tokens: 820, iterations })}`
  );
  assert.ok(body.includes('"iterations"'), 'The stub carries per-iteration usage');
  const requests = [];
  const { runner, store, applied } = setup({
    settings: settingsWith({ models: { claude: { draft: 'claude-sonnet-5-5' } } }),
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
  });
  store.jobsMap.set('job-note', noteJob());
  await runner.pump();
  assert.equal(requests[0].body.model, 'claude-sonnet-5-5');
  assert.equal(applied.length, 1);
  assert.deepEqual(
    store.ledger.map(row => [row.model, row.step, row.input, row.output, row.priced]),
    [
      ['claude-sonnet-5-5', 'draft', 400, 0, true],
      ['claude-haiku-5-5', 'draft', 420, 30, true]
    ]
  );
  const prices = settingsWith().prices;
  assert.equal(store.ledger[0].cost, (400 * prices['claude-sonnet-5-5'].input) / 1e6);
  assert.equal(
    store.ledger[1].cost,
    (420 * prices['claude-haiku-5-5'].input + 30 * prices['claude-haiku-5-5'].output) / 1e6
  );
  assert.deepEqual(
    store.usage.filter(u => 'input' in u),
    [{ input: 820, output: 30, audioSeconds: 0 }],
    'The daily counters count the call once'
  );
});

test('a lesson queue keeps two overlapping applies from overwriting each other', async () => {
  // A stored lesson, and an apply that reads it, waits (as IndexedDB and merging do), then
  // writes its copy back: the shape of a transcription apply and a note apply on a lesson
  // that is not being recorded.
  const tick = () => new Promise(resolve => setTimeout(resolve, 5));
  const apply = (store, change) => async () => {
    const copy = structuredClone(store.lesson);
    await tick();
    change(copy);
    await tick();
    store.lesson = copy;
  };
  const addCue = lesson => lesson.cues.push('audio-1');
  const addNotes = lesson => (lesson.result = { summary: 'drafted' });

  const unqueued = { lesson: { cues: [], result: null } };
  await Promise.all([apply(unqueued, addCue)(), apply(unqueued, addNotes)()]);
  assert.ok(
    unqueued.lesson.cues.length === 0 || unqueued.lesson.result === null,
    'Without the queue one change is lost (the race being fixed)'
  );

  const queued = { lesson: { cues: [], result: null } };
  const run = keyedQueue();
  await Promise.all([
    run('lesson-a', apply(queued, addCue)),
    run('lesson-a', apply(queued, addNotes))
  ]);
  assert.deepEqual(queued.lesson, { cues: ['audio-1'], result: { summary: 'drafted' } });
});

test('a lesson queue runs other lessons independently and survives a failed action', async () => {
  const run = keyedQueue(),
    order = [];
  let release;
  const held = new Promise(resolve => (release = resolve));
  const first = run('a', async () => {
    await held;
    order.push('a1');
  });
  const other = run('b', async () => order.push('b1'));
  await other;
  assert.deepEqual(order, ['b1'], 'Lesson b does not wait for lesson a');
  const failing = run('a', async () => {
    throw Error('apply failed');
  });
  const after = run('a', async () => order.push('a3'));
  release();
  await first;
  await assert.rejects(failing, /apply failed/);
  await after;
  assert.deepEqual(order, ['b1', 'a1', 'a3'], 'A failed action does not block the next one');
});

const imageCount = body => JSON.stringify(body).split('"type":"image"').length - 1;
const withImages = count => {
  const input = structuredClone(noteInput());
  input.images = Array.from({ length: count }, (_, i) => ({
    ...input.images[0],
    id: 'frame-' + (20 + i),
    h: 'f' + (i + 1),
    seconds: 20 + i
  }));
  return input;
};

test('frame budget: a corrective retry carries the same at most 8 images, and each call logs its count', async () => {
  const { runner, store, requests } = retrySetup([badResult(), NOTE_RESULT]);
  store.jobsMap.set(
    'job-note',
    noteJob({ payload: { input: withImages(8), priorResult: 'null' } })
  );
  await runner.pump();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map(imageCount), [8, 8]);
  assert.deepEqual(
    store.ledger.map(row => row.images),
    [8, 8]
  );
});

test('frame budget: a request over the budget is refused before any call', async () => {
  const { runner, store, requests } = retrySetup([NOTE_RESULT]);
  store.jobsMap.set(
    'job-note',
    noteJob({ payload: { input: withImages(9), priorResult: 'null' } })
  );
  await runner.pump();
  assert.equal(requests.length, 0, 'Nothing was sent');
  assert.equal(store.ledger.length, 0);
});

/* ------------------------------ Hybrid rewrites ------------------------------ */

// A Hybrid rewrite of the intro lecture's whole note (hybrid.js), queued as the engine queues one.
const rewriteJob = () => ({
  id: 'job-rewrite',
  kind: 'rewrite',
  sessionId: 'replay-session',
  payload: { input: forcedRewrite(loadLecture('intro')).input },
  state: 'queued',
  attempts: 0,
  nextAt: 0,
  created: 1
});

test('a rewrite runs on the interval step, with that step’s model, and the ledger says so', async () => {
  for (const provider of ['claude', 'openai']) {
    const { runner, store, applied, replay } = setup({ settings: settingsWith({ provider }) });
    store.jobsMap.set('job-rewrite', rewriteJob());
    await runner.pump();
    assert.equal(replay.requests.length, 1);
    assert.deepEqual(
      store.ledger.map(row => [row.provider, row.step, row.model]),
      [[provider, 'interval', provider === 'claude' ? 'claude-haiku-5-5' : 'gpt-6-luna']]
    );
    assert.deepEqual(applied[0].output.result, loadLecture('intro').rewrite);
    assert.equal(store.jobsMap.size, 0);
  }
  // A model chosen for the interval step is the one asked for rewrites.
  const chosen = settingsWith(),
    provider = answers(loadLecture('intro').rewrite);
  chosen.models.claude.interval = 'claude-sonnet-5-5';
  const { runner, store } = setup({ settings: chosen, fetchImpl: provider.fetchImpl });
  store.jobsMap.set('job-rewrite', rewriteJob());
  await runner.pump();
  assert.deepEqual(
    provider.requests.map(body => body.model),
    ['claude-sonnet-5-5']
  );
  assert.deepEqual(
    store.ledger.map(row => row.step),
    ['interval']
  );
});

test('a refused rewrite is asked for once more with the reason, then waits in Activity', async () => {
  const lecture = loadLecture('intro'),
    // Line numbers alone name no section's lines: the AI misread how to refer to them.
    bad = { ...lecture.rewrite, sections: [{ heading: 'Notes', lines: ['1-3'] }] },
    { session } = forcedRewrite(lecture),
    provider = answers(bad, bad),
    applied = [];
  // The engine's check for a rewrite: the real merge, against the lesson it was asked for.
  const engine =
    ctx =>
    async ({ jobId, owner }) => {
      const job = ctx.store.jobsMap.get(jobId);
      if (!job || job.lease?.owner !== owner) return { error: 'gone', retryable: false };
      try {
        applyRewrite(structuredClone(session), job.payload.input, job.output.result);
      } catch (error) {
        return { error: error.message, retryable: false, invalid: true };
      }
      applied.push(jobId);
      await ctx.store.updateJob(jobId, () => null);
      return { ok: true };
    };
  const ctx = setup({ fetchImpl: provider.fetchImpl, applyResult: args => ctx.engine(args) });
  ctx.engine = engine(ctx);
  ctx.store.jobsMap.set('job-rewrite', rewriteJob());
  await ctx.runner.pump();
  assert.equal(provider.requests.length, 2);
  assert.match(
    promptText(provider.requests[1]),
    /"correction":"Your previous answer was rejected\. No line named is in the request/
  );
  const failed = ctx.store.jobsMap.get('job-rewrite');
  assert.equal(failed.state, 'blocked');
  assert.equal(failed.chunkFailed, true);
  assert.match(failed.error, /rejected twice: No line named is in the request/);
  assert.equal(applied.length, 0, 'the drafts stay');
  assert.deepEqual(
    ctx.store.ledger.map(row => row.step),
    ['interval', 'interval']
  );
  assert.match(ctx.statuses.at(-1).message, /^One rewrite of the notes was rejected twice/);
});

test('a rewrite lands after its correction, and one that only miscounts lands at once', async () => {
  const lecture = loadLecture('intro'),
    run = async (...given) => {
      const { session } = forcedRewrite(lecture),
        provider = answers(...given),
        applied = [];
      const ctx = setup({
        fetchImpl: provider.fetchImpl,
        applyResult: async ({ jobId, owner }) => {
          const job = ctx.store.jobsMap.get(jobId);
          if (!job || job.lease?.owner !== owner) return { error: 'gone', retryable: false };
          try {
            applied.push(
              applyRewrite(structuredClone(session), job.payload.input, job.output.result)
            );
          } catch (error) {
            return { error: error.message, retryable: false, invalid: true };
          }
          await ctx.store.updateJob(jobId, () => null);
          return { ok: true };
        }
      });
      ctx.store.jobsMap.set('job-rewrite', rewriteJob());
      await ctx.runner.pump();
      assert.equal(ctx.store.jobsMap.size, 0, 'the job is done');
      assert.equal(applied.length, 1);
      return { requests: provider.requests, sections: applied[0].result.sections };
    };
  // An answer that names no line: the second one, given the reason, lands.
  const corrected = await run(
    { ...lecture.rewrite, sections: [{ heading: 'Notes', lines: ['1-3'] }] },
    lecture.rewrite
  );
  assert.equal(corrected.requests.length, 2);
  assert.match(
    promptText(corrected.requests[1]),
    /"correction":"Your previous answer was rejected\. No line named is in the request/
  );
  // A line that isn't there, one left out and two sections joined past the limits: put right here,
  // so no second answer is asked for or paid.
  const joined = await run({
    ...lecture.rewrite,
    sections: [
      { ...lecture.rewrite.sections[0], lines: ['s1.1-4'] },
      { ...lecture.rewrite.sections[1], lines: ['s2.1'] },
      { heading: 'The course', lines: ['s3.1-7', 's4.1-3'] },
      lecture.rewrite.sections[4]
    ]
  });
  assert.equal(joined.requests.length, 1);
  assert.equal(joined.sections.length, 5);
});

test('a rewrite that fails for good or is canceled tells the engine, so a left lecture can settle', async () => {
  // A provider error a retry can't fix: the rewrite waits in Activity (blocked, not a failed
  // chunk), and the engine hears of it.
  const refusedRequest = async () =>
    new Response(
      JSON.stringify({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'Bad request.' }
      }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    );
  const stopped = [],
    failing = setup({ fetchImpl: refusedRequest, onNoteStopped: async x => void stopped.push(x) });
  failing.store.jobsMap.set('job-rewrite', rewriteJob());
  await failing.runner.pump();
  const blocked = failing.store.jobsMap.get('job-rewrite');
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.chunkFailed, undefined);
  assert.deepEqual(stopped, [{ jobId: 'job-rewrite', sessionId: 'replay-session' }]);
  // A failure that will be retried says nothing yet.
  const later = [],
    retrying = setup({
      fetchImpl: async () =>
        new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error' } }), {
          status: 529,
          headers: { 'content-type': 'application/json' }
        }),
      onNoteStopped: async x => void later.push(x)
    });
  retrying.store.jobsMap.set('job-rewrite', rewriteJob());
  await retrying.runner.pump();
  assert.equal(retrying.store.jobsMap.get('job-rewrite').state, 'queued');
  assert.deepEqual(later, []);
  // Canceled while its call runs: told once the call is stopped.
  let started;
  const begun = new Promise(resolve => (started = resolve));
  const canceled = [],
    running = setup({
      fetchImpl: (url, init) =>
        new Promise((resolve, reject) => {
          started();
          init.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
        }),
      onNoteStopped: async x => void canceled.push(x)
    });
  running.store.jobsMap.set('job-rewrite', rewriteJob());
  const pass = running.runner.pump();
  await begun;
  await running.runner.cancel({ jobId: 'job-rewrite' });
  await pass;
  assert.equal(running.store.jobsMap.size, 0);
  assert.deepEqual(canceled, [{ jobId: 'job-rewrite', sessionId: 'replay-session' }]);
  // Removed from the queue before it ran (its worker stopped): told too.
  const removed = [],
    idle = setup({ onNoteStopped: async x => void removed.push(x) });
  idle.store.jobsMap.set('job-rewrite', {
    ...rewriteJob(),
    state: 'running',
    lease: { owner: 'sw:gone', until: 1 }
  });
  assert.deepEqual(await idle.runner.cancel({ jobId: 'job-rewrite' }), {
    ok: true,
    canceled: true
  });
  assert.deepEqual(removed, [{ jobId: 'job-rewrite', sessionId: 'replay-session' }]);
  // A Redraft's call that fails is its own run's business.
  const redrafted = [],
    redraft = setup({
      fetchImpl: refusedRequest,
      onNoteStopped: async x => void redrafted.push(x)
    });
  redraft.store.jobsMap.set('job-rewrite', {
    ...rewriteJob(),
    payload: { ...rewriteJob().payload, redraft: { call: 1, provider: 'claude' } }
  });
  await redraft.runner.pump();
  assert.deepEqual(redrafted, []);
});

/* ------------------------------ Interval notes ------------------------------ */

test('an Interval note runs on the interval step, with that step’s model, and the ledger says so', async () => {
  const chosen = settingsWith({ noteMode: 'interval' });
  chosen.models.claude.interval = 'claude-sonnet-5-5';
  const provider = answers(NOTE_RESULT);
  const { runner, store } = setup({ settings: chosen, fetchImpl: provider.fetchImpl });
  // The same request as a draft, marked as the engine marks an Interval call (interval.js).
  store.jobsMap.set(
    'job-note',
    noteJob({ payload: { input: { ...noteInput(), interval: true }, priorResult: 'null' } })
  );
  await runner.pump();
  assert.deepEqual(
    provider.requests.map(body => body.model),
    ['claude-sonnet-5-5']
  );
  assert.deepEqual(
    store.ledger.map(row => row.step),
    ['interval']
  );
});

/* ------------------------------ Lecture cleanup ------------------------------ */

// The cleanup that ends the intro lecture with the pass on (cleanup.js), queued as the engine
// queues one.
const cleanupJob = () => ({
  id: 'job-cleanup',
  kind: 'cleanup',
  sessionId: 'replay-session',
  payload: { input: cleanupRequest(loadLecture('intro'), 'realtime').input },
  state: 'queued',
  attempts: 0,
  nextAt: 0,
  created: 1
});

test('a cleanup runs on the cleanup step, with that step’s model, and the ledger says so', async () => {
  for (const provider of ['claude', 'openai']) {
    const { runner, store, applied, replay } = setup({
      settings: settingsWith({ provider, cleanupPass: true })
    });
    store.jobsMap.set('job-cleanup', cleanupJob());
    await runner.pump();
    assert.equal(replay.requests.length, 1);
    assert.deepEqual(
      store.ledger.map(row => [row.provider, row.step, row.model]),
      [[provider, 'cleanup', provider === 'claude' ? 'claude-sonnet-5-5' : 'gpt-6-sol']]
    );
    assert.deepEqual(applied[0].output.result, loadLecture('intro').cleanup.realtime);
    assert.equal(store.jobsMap.size, 0);
  }
});

test('a refused cleanup is asked for once more with the reason, then waits in Activity', async () => {
  const lecture = loadLecture('intro'),
    good = lecture.cleanup.realtime,
    bad = { ...good, sections: [{ heading: 'Notes', lines: ['1-3'] }] },
    { input, session } = cleanupRequest(lecture, 'realtime'),
    provider = answers(bad, bad),
    applied = [];
  // The engine's check for a cleanup: the real merge, against the lesson it was asked for.
  const ctx = setup({
    fetchImpl: provider.fetchImpl,
    applyResult: async ({ jobId, owner }) => {
      const job = ctx.store.jobsMap.get(jobId);
      if (!job || job.lease?.owner !== owner) return { error: 'gone', retryable: false };
      try {
        applyCleanup(structuredClone(session), input, job.output.result);
      } catch (error) {
        return { error: error.message, retryable: false, invalid: true };
      }
      applied.push(jobId);
      await ctx.store.updateJob(jobId, () => null);
      return { ok: true };
    }
  });
  ctx.store.jobsMap.set('job-cleanup', cleanupJob());
  await ctx.runner.pump();
  assert.equal(provider.requests.length, 2);
  assert.match(
    promptText(provider.requests[1]),
    /"correction":"Your previous answer was rejected\. No line named is in the request/
  );
  const failed = ctx.store.jobsMap.get('job-cleanup');
  assert.equal(failed.state, 'blocked');
  assert.equal(failed.chunkFailed, true);
  assert.match(failed.error, /rejected twice: No line named is in the request/);
  assert.equal(applied.length, 0, 'the drafts stay');
  assert.deepEqual(
    ctx.store.ledger.map(row => row.step),
    ['cleanup', 'cleanup']
  );
  assert.match(
    ctx.statuses.at(-1).message,
    /^The lecture cleanup was rejected twice .*The notes stay as drafted\. Choose Retry in Activity/
  );
});

test('offline: the notes catch up by themselves, or with one Retry after an hour, each caption once, each call one ledger row', async () => {
  // Side by side: the Claude client's own pause before it repeats a lost request is real time.
  await Promise.all([offlineLecture(false), offlineLecture(true)]);
});
/**
 * A 24-minute lecture, a caption every 8 s, whose connection is lost after 3 minutes. The engine is
 * stood in for by its own rules (draftPlan, inferenceInput, applyDraft); the clock is ours.
 *
 * @param {boolean} hours Whether the connection stays away until every task has given up.
 * @returns {Promise<void>}
 */
async function offlineLecture(hours) {
  const lecture = {
    ...lessonSession(),
    duration: 1700,
    cues: [],
    frames: [],
    lastSeconds: 0,
    playClock: 0
  };
  let clock = Date.now(),
    online = true,
    flushPending = false,
    drafts = 0;
  const sent = [],
    calls = { answered: 0, refused: 0 };
  const fetchImpl = async (input, init = {}) => {
    if (!online) {
      calls.refused++;
      throw new TypeError('Failed to fetch');
    }
    calls.answered++;
    if (/transcriptions/.test(String(input?.url ?? input)))
      return new Response(JSON.stringify({ text: `Spoken part ${calls.answered} of the demo.` }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    const evidence = requestEvidence(true, JSON.parse(init.body)),
      numbers = evidence.cues.map(c => c.id);
    sent.push(numbers);
    // The first caption is skipped as filler and the rest cited, so both ways are counted.
    const answer = {
      ...noteResult(
        { ...evidence, cues: evidence.cues.slice(1), frames: [] },
        {
          summary: 'A long lecture.',
          heading: `Topic ${numbers[0]}`,
          body: evidence.cues.map(c => `- ${c.text}`).join('\n')
        }
      ),
      skipped: [numbers[0]]
    };
    return new Response(noteStream(JSON.stringify(answer), 'claude-haiku-5-5'), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' }
    });
  };
  const { runner, store } = setup({
    fetchImpl,
    now: () => clock,
    applyResult: async ({ jobId, owner }) => {
      const job = store.jobsMap.get(jobId);
      assert.equal(job?.lease?.owner, owner);
      if (job.kind === 'transcribe')
        for (const cue of transcriptCues(lecture.cues, job.payload, job.output.text, jobId))
          addCue(lecture.cues, cue);
      else Object.assign(lecture, applyDraft(lecture, job.payload.input, job.output.result));
      await store.updateJob(jobId, () => null);
      return { ok: true };
    }
  });
  const list = () => [...store.jobsMap.values()];
  // One pass of the engine: draft what is due, unless a chunk of the lesson is still open.
  const pass = (options = {}) => {
    const plan = draftPlan(
      { ...lecture, flushPending },
      list().filter(j => j.kind === 'generate'),
      45,
      options
    );
    flushPending = plan.flushPending;
    if (!plan.due) return false;
    assignHandles(lecture);
    const id = `draft-${++drafts}`;
    store.jobsMap.set(
      id,
      noteJob({
        id,
        created: clock,
        payload: {
          input: inferenceInput(plan.open, settingsWith(), [], { whole: plan.flush }),
          priorResult: 'null'
        }
      })
    );
    return true;
  };
  const words = ['alpha', 'bravo', 'delta', 'gamma', 'kappa', 'omega', 'sigma', 'theta'];
  for (let n = 0; n < 180; n++) {
    if (n === 22) online = false;
    const word = words[n % 8] + words[Math.floor(n / 8) % 8] + words[Math.floor(n / 64)];
    addCue(lecture.cues, {
      id: `cue-${n}`,
      start: n * 8,
      end: n * 8 + 8,
      text: `Step ${n} explains the ${word} rule and its ${word} exception.`,
      source: 'player captions'
    });
    clock += 8000;
    lecture.lastSeconds = lecture.playClock = n * 8 + 8;
    // A stretch without captions was recorded and waits for the connection too.
    if (n === 60 || n === 61) {
      store.assets.set(`audio-${n}`, AUDIO());
      store.jobsMap.set(`audio-${n}`, {
        id: `audio-${n}`,
        kind: 'transcribe',
        sessionId: lecture.id,
        payload: {
          assetKey: `audio-${n}`,
          start: 1500 + n,
          end: 1501 + n,
          audioSeconds: 20,
          segment: `s${n}`
        },
        state: 'queued',
        attempts: 0,
        nextAt: 0,
        created: clock
      });
    }
    pass();
    await runner.pump();
  }
  const before = structuredClone(calls);
  assert.equal(before.answered, store.ledger.length);
  assert.ok(before.answered >= 1, 'Drafts ran before the connection was lost');
  // Everything waits after 21 minutes without a connection: one draft (later captions wait for it,
  // they pile up no tasks of their own) and both transcriptions.
  const states = () =>
    list()
      .map(j => [j.kind, j.state, j.attempts])
      .sort();
  assert.deepEqual(states(), [
    ['generate', 'queued', 0],
    ['transcribe', 'queued', 0],
    ['transcribe', 'queued', 0]
  ]);
  // Each try is one request, and the Claude client repeats a lost one once by itself.
  const tries = list().reduce((sum, j) => sum + j.outages * (j.kind === 'generate' ? 2 : 1), 0);
  assert.equal(calls.refused, tries);
  assert.ok(Math.max(...list().map(j => j.outages)) <= 23, 'About one try a minute');
  clock += 60000;
  if (hours) {
    // The hour is over: each task tries a last time and gives up.
    for (const job of list()) store.jobsMap.set(job.id, { ...job, outages: MAX_OUTAGES });
    await runner.pump();
    assert.deepEqual(
      states().map(([, state]) => state),
      ['blocked', 'blocked', 'blocked']
    );
    // The connection is back, and one Retry (engine.js 'retry') queues all of them again.
    for (const job of list()) store.jobsMap.set(job.id, retriedJob(job));
  }
  const refused = calls.refused;
  online = true;
  await runner.pump();
  for (let i = 0; i < 10 && (pass() || list().length); i++) await runner.pump();
  // The lecture ends: what the last drafts left is flushed.
  lecture.left = true;
  for (let i = 0; i < 10 && (pass({ flush: true }) || list().length); i++) await runner.pump();
  assert.deepEqual(list(), [], 'Nothing waits any more');
  assert.equal(calls.refused, refused);
  assert.equal(store.ledger.length, calls.answered, 'One ledger row for each answered call');
  assert.equal(store.ledger.filter(row => row.step === 'transcription').length, 2);
  // Every caption, the transcribed ones too, went out in one answered call, and the notes cite it
  // or skip it, once.
  const asked = sent.flat();
  assert.equal(new Set(asked).size, asked.length, 'No caption is paid for twice');
  const cited = lecture.result.sections.flatMap(section => section.evidenceIds),
    accounted = [...cited, ...lecture.skippedCueIds].sort();
  assert.deepEqual(accounted, lecture.cues.map(cue => cue.id).sort());
  assert.equal(lecture.cues.length, 182);
  assert.deepEqual([lecture.carriedCueIds, lecture.uncoveredCueIds], [[], []]);
}

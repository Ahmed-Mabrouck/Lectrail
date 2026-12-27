/**
 * @file Job queue rules shared by the service worker (AI jobs) and the offscreen document (vault
 * saves). Pure module: no browser APIs. Jobs live in the IndexedDB `jobs` store; db.js applies
 * these rules inside one readwrite transaction, so a claim is atomic across both contexts.
 *
 * Job states (the UI's labels depend on them): queued, running, blocked, review. A running job
 * carries a lease `{ owner, until }`. Owners are `<context>:<instance id>`, for example `sw:3f2a…`
 * or `offscreen:9c1b…`. Chrome runs at most one service worker and one offscreen document per
 * extension, so a lease held by another instance of the same context is dead: that instance was
 * stopped. Any lease past `until` is dead too.
 */

import { t } from './i18n.js';

/**
 * The job kinds the service worker runs. `organize` is a course's subject and path suggestion
 * (organize.js), in a lane of its own.
 */
export const AI_KINDS = Object.freeze(['transcribe', 'generate', 'rewrite', 'cleanup', 'organize']);
/**
 * A lesson's note jobs: drafts, Hybrid rewrites (hybrid.js) and the lecture-end cleanup
 * (cleanup.js). They run one at a time.
 */
export const NOTE_KINDS = Object.freeze(['generate', 'rewrite', 'cleanup']);
/** The job kinds that call no AI service and run in the offscreen document. */
export const LOCAL_KINDS = Object.freeze(['save']);
/** How long a lease holds without a renewal, in milliseconds. */
export const LEASE_MS = 60000;
/** How often a job may start before it blocks. */
export const MAX_ATTEMPTS = 5;
/** How often a job waits for a service that can't be reached before it needs Retry: about an hour. */
export const MAX_OUTAGES = 60;
/**
 * The error codes of a call that no service answered: an AI service that was never reached, so
 * nothing was paid (providers.js), and Google offline or too slow (notebook-api.js), where a retry
 * first looks for what the lost request may have made (upload-runner.js).
 */
const UNREACHED = ['network', 'unreachable'];

/**
 * Names one running instance of a context, as a lease records it.
 *
 * @param {string} context `sw` or `offscreen`.
 * @param {string} id This instance's random id.
 * @returns {string} `<context>:<id>`.
 */
export const ownerId = (context, id) => `${context}:${id}`;
/**
 * The context part of an owner id.
 *
 * @param {string|undefined} owner An owner id; missing reads as ''.
 * @returns {string} What stands before the colon.
 */
const contextOf = owner => String(owner || '').split(':')[0];

/**
 * Whether a lease can no longer be honored: it has run out, or its owner was an earlier instance of
 * this same context, which Chrome has stopped.
 *
 * @param {{ owner: string, until: number }|undefined} lease The job's lease.
 * @param {string} self This context's owner id, such as `sw:3f2a`.
 * @param {number} now Epoch milliseconds.
 * @returns {boolean} True when another context may take the job.
 */
export function leaseDead(lease, self, now) {
  if (!lease?.owner) return true;
  if (!(Number(lease.until) > now)) return true;
  return contextOf(lease.owner) === contextOf(self) && lease.owner !== self;
}

/**
 * Whether the job can start now: queued and due, or running on a dead lease.
 *
 * @param {import('./types.js').Job|undefined} job The job as stored.
 * @param {string} self This context's owner id.
 * @param {number} now Epoch milliseconds.
 * @returns {boolean} False for a blocked job, one in review and one not yet due.
 */
export function claimable(job, self, now) {
  if (!job) return false;
  if (job.state === 'queued') return (Number(job.nextAt) || 0) <= now;
  if (job.state === 'running') return leaseDead(job.lease, self, now);
  return false;
}

/**
 * Claims a job. A queued job starts a new attempt. A running job whose lease died is resumed: with
 * its answer saved (`job.output`) it only applies it and spends no attempt; without one it pays for
 * the call again, so it counts as an attempt and the runner stops it past MAX_ATTEMPTS
 * (ai-runner.js).
 *
 * @param {import('./types.js').Job} job The job as stored.
 * @param {string} self This context's owner id.
 * @param {number} now Epoch milliseconds.
 * @param {number} [ttl=LEASE_MS] How long the lease holds, in milliseconds.
 * @returns {import('./types.js').Job|null} The job as claimed, running under a new lease,
 *   or null when it is not claimable.
 */
export function leaseJob(job, self, now, ttl = LEASE_MS) {
  if (!claimable(job, self, now)) return null;
  const spends = job.state === 'queued' || !job.output;
  return {
    ...job,
    state: 'running',
    attempts: spends ? (job.attempts || 0) + 1 : job.attempts || 1,
    lease: { owner: self, until: now + ttl }
  };
}

/**
 * Whether this instance is the one running the job.
 *
 * @param {import('./types.js').Job|undefined} job The job as stored.
 * @param {string} self This context's owner id.
 * @returns {boolean} True while the job is running under a lease with this owner.
 */
export const holds = (job, self) => !!job && job.state === 'running' && job.lease?.owner === self;

/**
 * Extends the lease of a job this instance is running.
 *
 * @param {import('./types.js').Job} job The job as stored.
 * @param {string} self This context's owner id.
 * @param {number} now Epoch milliseconds.
 * @param {number} [ttl=LEASE_MS] How long the lease holds from now, in milliseconds.
 * @returns {import('./types.js').Job|null} The job with the new lease, or null when this
 *   instance no longer holds it.
 */
export function renewLease(job, self, now, ttl = LEASE_MS) {
  if (!holds(job, self)) return null;
  return { ...job, lease: { owner: self, until: now + ttl } };
}

/**
 * The job after a failed attempt. A retryable error queues it again until it has started
 * MAX_ATTEMPTS times, after 10, 20, 40 and 80 seconds; anything else blocks it until Retry. While
 * the service can't be reached (no internet), the attempt isn't counted: the job tries again after
 * 10, 20, 40 and then every 60 seconds, MAX_OUTAGES times.
 *
 * @param {import('./types.js').Job} job The job as it ran, its attempt counted.
 * @param {Error|string} error What failed; `error.retryable` decides whether it retries, and
 *   `error.code` whether the service was reached.
 * @param {number} now Epoch milliseconds.
 * @returns {import('./types.js').Job} The job without its lease, queued or blocked, with
 *   the error's words.
 */
export function failedJob(job, error, now) {
  // eslint-disable-next-line no-unused-vars -- rest destructuring drops the lease
  const { lease, ...rest } = job;
  const message = String(error?.message || error || t('The task failed.')),
    attempts = job.attempts || 0,
    outages = (job.outages || 0) + 1;
  if (error?.retryable && UNREACHED.includes(error.code))
    return {
      ...rest,
      state: outages <= MAX_OUTAGES ? 'queued' : 'blocked',
      error: message,
      attempts: Math.max(0, attempts - 1),
      outages,
      nextAt: now + Math.min(60000, 5000 * 2 ** outages)
    };
  return {
    ...rest,
    state: error?.retryable && attempts < MAX_ATTEMPTS ? 'queued' : 'blocked',
    error: message,
    nextAt: now + 5000 * 2 ** attempts
  };
}

/**
 * The job put back in the queue without spending an attempt: AI is paused, or a lease is handed
 * back.
 *
 * @param {import('./types.js').Job} job The job as stored.
 * @param {string} [message] Replaces the job's error text; left as it is when not given.
 * @returns {import('./types.js').Job} The queued job, due at once.
 */
export function requeuedJob(job, message) {
  // eslint-disable-next-line no-unused-vars -- rest destructuring drops the lease
  const { lease, ...rest } = job;
  return {
    ...rest,
    state: 'queued',
    attempts: Math.max(0, (job.attempts || 0) - (job.state === 'running' ? 1 : 0)),
    nextAt: 0,
    ...(message === undefined ? {} : { error: message })
  };
}

/**
 * The job after Retry: back in the queue with a fresh attempt count. A failed note chunk
 * (`chunkFailed`) also forgets its rejected-answer bookkeeping, so it gets its own single
 * corrective retry, and, given `base`, is rebased on the lesson's notes as they are now, since
 * later chunks may have been written since it failed.
 *
 * @param {import('./types.js').Job} job The blocked job.
 * @param {{ priorResult: object, previous: object, sectionRefs: object }} [base] The lesson's notes
 *   as they are now; used only for a failed chunk.
 * @returns {import('./types.js').Job} The queued job.
 */
export function retriedJob(job, base) {
  const next = { ...job, state: 'queued', nextAt: 0, attempts: 0 };
  delete next.outages;
  if (!job.chunkFailed) return next;
  delete next.chunkFailed;
  delete next.invalid;
  delete next.correction;
  if (base && job.payload?.input)
    next.payload = {
      ...job.payload,
      priorResult: base.priorResult,
      input: {
        ...job.payload.input,
        previous: base.previous,
        ...(base.sectionRefs ? { sectionRefs: base.sectionRefs } : {})
      }
    };
  return next;
}

/**
 * Makes a queue that runs the actions given for one key strictly one after another (a failed action
 * doesn't block the next), while different keys run independently. An action must never wait on its
 * own key's queue.
 *
 * @returns {(key: unknown, action: () => unknown) => Promise<unknown>} `run(key, action)`, which
 *   resolves or rejects with the action's result.
 */
export function keyedQueue() {
  const tails = new Map();
  return (key, action) => {
    const run = (tails.get(key) || Promise.resolve()).then(action);
    const tail = run.catch(() => {});
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return run;
  };
}

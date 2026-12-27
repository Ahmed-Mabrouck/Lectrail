/**
 * @file The Gemini Notebook upload runner. It lives in the service worker beside the AI runner
 * (background.js), in a lane of its own, and runs the `upload` jobs that uploads.js queues: one job
 * per course section. It follows the queue's rules (jobs.js: leases, retries, the resume alarm), so
 * a job survives a stopped worker or a browser restart, but it spends no AI budget, writes nothing
 * to the AI cost ledger and runs whether AI notes are on or off. Its own ledger and log are the
 * `uploads` store (uploads.js).
 *
 * One job makes the course's notebook once, then for each part of the section adds a source named
 * "<NN Section> · <Course>" (Markdown, or a PDF when its screenshots go with it), polls it until
 * Gemini Notebook says Active or Failed (past waitForSource's 2 minutes the job waits for the alarm
 * and polls again), and records every step in the ledger. The API has no idempotency key, so the
 * ledger records a source's name before the request and its id right after it: a job resumed after a
 * stop lists the notebook's sources and adopts the one it made instead of sending it again. The same
 * goes for the notebook. A part already Active with the same content is sent once more only when the
 * learner chose Upload again. A PDF is made right before it goes, so the job holds only the text and
 * the list of its screenshots.
 *
 * Errors: 429 waits as long as Google says. A sign-in that can't be renewed pauses every upload
 * until the learner connects Google again (no endless retries). A Workspace account, an account
 * that never opened Gemini Notebook, the API turned off, a full notebook and the like block the job
 * with their message until Retry. A passing failure retries like any job.
 *
 * No browser globals: background.js passes the store (db.js), the Notebook API client
 * (notebook-api.js) and the chrome.* hooks, so Node tests drive the runner with a fixture API.
 */
import {
  LEASE_MS,
  MAX_ATTEMPTS,
  claimable,
  failedJob,
  holds,
  leaseDead,
  ownerId,
  renewLease,
  requeuedJob
} from '../shared/jobs.js';
import { displayName, sourceErrorText, sourceState } from '../notebook/notebook-api.js';
import { settingsFrom } from '../shared/settings.js';
import {
  PROCESSING_WAIT_MS,
  PLAN_SOURCES,
  SOURCE_LIMIT,
  UPLOAD_KIND,
  UPLOAD_PAUSE,
  UPLOAD_TEXT,
  googleReady,
  logged,
  newRecord,
  notebookName,
  notebookUrl,
  sourceName,
  withSection,
  withdrawBatch,
  withoutNotebook
} from '../notebook/uploads.js';
import { t } from '../shared/i18n.js';

// Sign-in failures that only the learner can fix, with Connect Google account.
const PAUSE_CODES = new Set(['renew', 'not-connected', 'no-client']);
// Google's clock and this computer's may differ a little: a source "made after the job started"
// may carry a time up to this much earlier.
const CLOCK_SLACK_MS = 5 * 60_000;
const CANCELED = 'canceled',
  LEASE_LOST = 'lease-lost';
/**
 * A content hash cut to the length the log shows.
 *
 * @param {string} [hash] A source's content hash.
 * @returns {string} Its first 12 characters.
 */
const shortHash = hash => String(hash || '').slice(0, 12);
/**
 * When a notebook or source was created, as the API reports it.
 *
 * @param {{ createTime?: string, create_time?: string }} [item] The API's object.
 * @returns {number} Epoch milliseconds; NaN when it has no readable time.
 */
const madeAt = item => Date.parse(item?.createTime ?? item?.create_time ?? '');
/**
 * Whether a notebook or source may have been made by a request that started at `at`, allowing for
 * clock differences. One without a creation time counts.
 *
 * @param {object} item The API's object.
 * @param {number} at Epoch milliseconds.
 * @returns {boolean}
 */
const madeAfter = (item, at) => {
  const made = madeAt(item);
  return !Number.isFinite(made) || made >= at - CLOCK_SLACK_MS;
};
/**
 * Sorts API objects by creation time, latest first.
 *
 * @param {object} a One object.
 * @param {object} b Another.
 * @returns {number} Negative when `a` is the newer.
 */
const newest = (a, b) => (madeAt(b) || 0) - (madeAt(a) || 0);
/**
 * How often in a row Google may ask an upload to slow down before a notebook with as many sources
 * as the free plan allows counts as full. Google gives the same answer for both.
 */
const SLOWED_MAX = 5;
// The codes of the errors here whose own message already says to choose Retry.
const RETRY_NAMED = new Set([
  'limit',
  'notebook-gone',
  'source-gone',
  'source-failed',
  'vault',
  'pdf',
  'interrupted'
]);
/**
 * A final error with a code and a message the learner reads.
 *
 * @param {string} message What the learner reads.
 * @param {string} code What happened, such as `limit` or `source-failed`.
 * @param {object} [extra] More properties for the error.
 * @returns {Error & { code: string, retryable: boolean }}
 */
const plainError = (message, code, extra = {}) =>
  Object.assign(Error(message), { code, retryable: false, ...extra });

/**
 * Every source name the ledger knows for the course. They are Lectrail's own, and never adopted as
 * a part's lost answer.
 *
 * @param {import('../shared/types.js').UploadRecord} [record] The course's upload record.
 * @returns {Set<string>} The API names of current, replaced and old sources.
 */
function knownNames(record) {
  const names = new Set();
  for (const x of Object.values(record?.sections || {})) {
    for (const p of [...(x.sources || []), ...(x.pictures || [])]) {
      if (p.name) names.add(p.name);
      if (p.replaces?.name) names.add(p.replaces.name);
    }
    for (const o of x.old || []) if (o.name) names.add(o.name);
  }
  return names;
}
/**
 * The source a part asked for before a stop, among the notebook's sources: its display name, made
 * after the request started, and not one the ledger already knows. The latest wins.
 *
 * @param {object[]} sources The notebook's sources, as the API lists them.
 * @param {{ displayName: string, startedAt: number }} part The part in the ledger.
 * @param {import('../shared/types.js').UploadRecord} record The course's upload record.
 * @returns {object|null} Null when there is none.
 */
function adoptable(sources, part, record) {
  const known = knownNames(record);
  return (
    (sources || [])
      .filter(
        x =>
          x?.name &&
          !known.has(x.name) &&
          displayName(x) === part.displayName &&
          madeAfter(x, part.startedAt)
      )
      .sort(newest)[0] || null
  );
}
/**
 * A source that the learner has to delete by hand, for a section's `old` list.
 *
 * @param {object} p The part's entry in the ledger.
 * @param {string} reason Why it is old: `failed`, `replaced` or `removed`.
 * @param {number} at Epoch milliseconds.
 * @returns {object} The entry.
 */
const oldEntry = (p, reason, at) => ({
  name: p.name,
  displayName: p.displayName,
  hash: p.hash,
  uploadedAt: p.uploadedAt ?? p.settledAt ?? p.createdAt ?? null,
  reason,
  at
});

/**
 * Creates the upload runner. Every collaborator is passed in, so Node tests can stub them.
 *
 * @param {object} options The collaborators and limits.
 * @param {object} options.store The database (db.js): jobs, records and uploads.
 * @param {() => object} options.client Makes a Gemini Notebook API client.
 * @param {(source: { markdown: string, pictures: object[], title: string }) =>
 *   Promise<{ blob: Blob, count: number }>} [options.pdf] Makes the PDF of a source and its
 *   screenshots (section-file.js).
 * @param {() => Promise<object>} [options.googleStatus] The state of the Google connection.
 * @param {(text: string, error?: boolean) => Promise<void>} [options.status] Shows a status line.
 * @param {(pending: boolean) => Promise<void>} [options.schedule] Arms or clears the resume alarm.
 * @param {() => void} [options.keepAlive] Keeps the worker alive.
 * @param {(course: { platform: string, courseId: string, course: string },
 *   options?: { ended?: string }) => Promise<void>} [options.onChange] Told when a course's upload
 *   states change; `ended` is the number of a section whose upload is done and its job gone.
 * @param {(pause: object|null) => Promise<void>} [options.onPause] Told when uploads pause or
 *   resume.
 * @param {() => number} [options.now] Epoch milliseconds.
 * @param {string} [options.owner] This context's lease owner id.
 * @param {number} [options.leaseMs] How long a lease holds, in milliseconds.
 * @param {number} [options.processingWaitMs] How long a job waits before polling a source that is
 *   still processing.
 * @returns {{ owner: string, pump: () => Promise<void>, resume: () => Promise<void>,
 *   cancel: Function, readonly pause: object|null }}
 */
export function createUploadRunner({
  store,
  client,
  // English only: background.js always passes one
  pdf = async () => Promise.reject(Error('No PDF here.')),
  googleStatus = async () => ({}),
  status = async () => {},
  schedule = async () => {},
  keepAlive = () => {},
  // Told when a course's upload states change: the engine rewrites its _Course.md.
  onChange = async () => {},
  // Told when uploads pause or resume (the toolbar badge).
  onPause = async () => {},
  now = () => Date.now(),
  owner = ownerId('sw', crypto.randomUUID()),
  leaseMs = LEASE_MS,
  processingWaitMs = PROCESSING_WAIT_MS
}) {
  const controllers = new Map(),
    cancelRequests = new Set();
  let pause, // undefined until read from the store, then null or { code, message }
    pumping = null,
    again = false,
    timer = null;

  /**
   * The stored preferences.
   *
   * @returns {Promise<import('../shared/types.js').Settings>}
   */
  const loadSettings = async () => settingsFrom(await store.get('settings'));
  /**
   * Why uploads are paused, read from the store once.
   *
   * @returns {Promise<{ code: string, message: string }|null>}
   */
  async function readPause() {
    if (pause === undefined) pause = (await store.get(UPLOAD_PAUSE)) || null;
    return pause;
  }
  /**
   * Stores the pause and tells the badge, when it changed.
   *
   * @param {{ code: string, message: string }|null} next Null to resume.
   * @returns {Promise<void>}
   */
  async function setPause(next) {
    await readPause();
    if (JSON.stringify(next) === JSON.stringify(pause)) return;
    pause = next;
    await store.put(UPLOAD_PAUSE, next);
    await onPause(next);
  }
  /**
   * Changes a job only while this runner still holds its lease.
   *
   * @param {import('../shared/types.js').Job} job The leased job.
   * @param {(current: object) => object|null|undefined} change Returns the new job, null to delete
   *   it, or undefined to leave it.
   * @returns {Promise<object|null|undefined>} What `updateJob` returns.
   */
  const finish = (job, change) =>
    store.updateJob(job.id, current => (holds(current, owner) ? change(current) : undefined));
  /**
   * The course an upload job belongs to.
   *
   * @param {import('../shared/types.js').Job} job An upload job.
   * @returns {{ platform: string, courseId: string, course: string }}
   */
  const courseOf = job => ({
    platform: job.payload.platform,
    courseId: job.payload.courseId,
    course: job.payload.course
  });

  /* ------------------------------- One job ------------------------------- */

  /**
   * Uploads one section: the notebook, then each part that isn't in it yet, then the clean-up of
   * parts the section no longer has.
   *
   * @param {import('../shared/types.js').Job & { courseKey: string }} job The claimed job; its
   *   payload holds the section and the Markdown of each part.
   * @param {AbortSignal} signal Aborted by a cancel or a lost lease.
   * @returns {Promise<void>}
   * @throws {Error} With `wait` while a source is still processing, or with a code `failed` reads.
   */
  async function upload(job, signal) {
    const p = job.payload,
      key = job.courseKey,
      course = courseOf(job),
      section = p.section,
      api = client();
    const check = () => {
      if (signal.aborted) throw plainError(t('The upload was canceled.'), 'aborted');
    };
    const ledger = change =>
      store.updateUploads(key, record => change(record || newRecord(course)));
    const inSection = (record, change, entry) =>
      entry
        ? logged(withSection(record, course, section, change, now()), entry, now())
        : withSection(record, course, section, change, now());
    const read = async () => (await store.getUploads(key)) || newRecord(course);
    const log = entry => ({ section: section.number, ...entry });

    await ledger(r =>
      inSection(r, x => ({
        state: x.state === 'processing' ? 'processing' : 'uploading',
        error: '',
        startedAt: now()
      }))
    );
    await onChange(course);
    const notebook = await ensureNotebook(api, key, course, ledger, read, check);
    // The notebook's sources, listed once per job when a part needs them: to count against the
    // limit and to find a source asked for before a stop.
    let listed = null;
    const list = async () => {
      if (!listed)
        try {
          listed = await api.listSources(notebook.name);
        } catch (error) {
          throw gone(error);
        }
      return listed;
    };
    // Without the screenshots when the setting was turned off while the job waited.
    const { notebookPictures } = await loadSettings(),
      asPdf = src => notebookPictures && !!src.pictures?.length;
    for (const src of p.sources) {
      check();
      let record = await read(),
        part = record.sections[section.number]?.sources.find(x => x.part === src.part);
      // The same notes are the same source, unless the learner asked for their screenshots, or for
      // Upload again: then only a part sent since that is there.
      const same =
        part?.hash === src.hash &&
        !(p.again && asPdf(src) && part.file !== 'pdf') &&
        (part.startedAt || 0) >= (p.resend || 0);
      if (part?.name && same && part.state === 'active') continue;
      if (same && ['uploading', 'processing'].includes(part.state)) {
        if (!part.name) {
          // Asked for before the worker stopped: the source may exist without its id recorded.
          const found = adoptable(await list(), part, record);
          if (found) {
            await ledger(r =>
              inSection(
                r,
                x => ({
                  sources: x.sources.map(y =>
                    y.part === src.part
                      ? { ...y, name: found.name, state: 'processing', createdAt: now() }
                      : y
                  )
                }),
                log({
                  part: src.part,
                  action: 'adopted',
                  displayName: part.displayName,
                  name: found.name,
                  hash: shortHash(src.hash),
                  // English only: the upload ledger’s log
                  result: 'found in the notebook after a stop, not sent again'
                })
              )
            );
            part = { ...part, name: found.name };
          }
        }
        if (part.name) {
          await settle(api, notebook, part, src, ledger, inSection, log, signal);
          continue;
        }
      }
      // A new source. A part asked for earlier with other notes, whose id was never recorded,
      // is looked for too: if it exists, it goes on the list to delete.
      const sources = await list();
      let lost = null;
      if (part && !part.name && !same && part.displayName) lost = adoptable(sources, part, record);
      if (sources.length + 1 > SOURCE_LIMIT) throw plainError(UPLOAD_TEXT.limit, 'limit');
      record = await read();
      const entry = record.sections[section.number],
        taken = [
          ...sources.map(displayName),
          ...Object.values(record.sections).flatMap(x => [
            ...(x.sources || []).map(y => y.displayName),
            ...(x.pictures || []).map(y => y.displayName),
            ...(x.old || []).map(y => y.displayName)
          ])
        ];
      const name = sourceName({
          section: section.title,
          course: p.course,
          part: src.part,
          parts: p.sources.length,
          updated: entry?.uploadedAt ? now() : null,
          taken
        }),
        // Never before the request, even if the computer's clock was set back meanwhile.
        startedAt = Math.max(now(), p.resend || 0),
        file = asPdf(src) ? await sourcePdf(src, name) : null,
        bytes = file ? file.blob.size : src.bytes;
      check();
      await ledger(r =>
        inSection(
          r,
          x => {
            const prior = x.sources.find(y => y.part === src.part),
              old = [...x.old];
            let replaces = prior?.replaces || null;
            if (prior?.name && prior.state === 'active')
              replaces = {
                name: prior.name,
                displayName: prior.displayName,
                hash: prior.hash,
                uploadedAt: prior.settledAt ?? null
              };
            else if (prior?.name)
              old.push(
                oldEntry(prior, prior.state === 'failed' ? 'failed' : 'replaced', startedAt)
              );
            if (lost) old.push(oldEntry({ ...prior, name: lost.name }, 'replaced', startedAt));
            return {
              state: 'uploading',
              old,
              sources: [
                ...x.sources.filter(y => y.part !== src.part),
                {
                  part: src.part,
                  fileName: src.fileName,
                  words: src.words,
                  ...(file ? { file: 'pdf', count: file.count } : {}),
                  hash: src.hash,
                  bytes,
                  displayName: name,
                  name: '',
                  state: 'uploading',
                  startedAt,
                  replaces
                }
              ].sort((a, b) => a.part - b.part)
            };
          },
          log({
            part: src.part,
            action: 'sent',
            displayName: name,
            bytes,
            words: src.words,
            hash: shortHash(src.hash),
            // English only: the upload ledger’s log
            result: file ? `asked, as a PDF with ${file.count} screenshots` : 'asked'
          })
        )
      );
      check();
      let made;
      try {
        made = file
          ? await api.uploadSource(notebook.name, { displayName: name, blob: file.blob })
          : await api.createSource(notebook.name, { displayName: name, content: src.markdown });
      } catch (error) {
        throw full(error, sources.length) || gone(error);
      }
      // The id goes in the ledger before anything else, so a stop from here never sends the
      // source twice.
      await ledger(r =>
        inSection(
          r,
          x => ({
            sources: x.sources.map(y =>
              y.part === src.part
                ? { ...y, name: made.name, state: 'processing', createdAt: now() }
                : y
            )
          }),
          log({
            part: src.part,
            action: 'created',
            displayName: name,
            name: made.name,
            hash: shortHash(src.hash),
            // English only: the upload ledger’s log
            result: 'added to the notebook'
          })
        )
      );
      listed.push(made);
      await settle(
        api,
        notebook,
        { part: src.part, name: made.name, displayName: name },
        src,
        ledger,
        inSection,
        log,
        signal
      );
    }
    // Parts the section no longer has go to the list to delete, with what they replaced.
    const at = now(),
      beside = await besides(p, notebookPictures, await read(), list);
    await ledger(r =>
      inSection(
        r,
        x => {
          const kept = x.sources.filter(y => y.part <= p.sources.length),
            dropped = x.sources.filter(y => !kept.includes(y)),
            active = kept.length > 0 && kept.every(y => y.state === 'active');
          return {
            sources: kept,
            ...(beside ? { pictures: [] } : {}),
            old: [
              ...x.old,
              ...dropped.filter(y => y.name).map(y => oldEntry(y, 'removed', at)),
              ...(beside || []).map(y => oldEntry(y, 'replaced', at)),
              ...dropped.filter(y => y.replaces).map(y => oldEntry(y.replaces, 'replaced', at))
            ],
            state: active ? 'active' : x.state,
            error: '',
            ...(active ? { uploadedAt: at } : {})
          };
        },
        log({ action: 'done', result: 'active' })
      )
    );
    // The status line says it plainly; Course & export names the notebook and its sources.
    await status(t('{title} is in Gemini Notebook.', { title: section.title }));
    await onChange(course);
  }

  /**
   * The screenshots that went up as a file of their own, once nothing needs that file: a PDF of the
   * section holds them now, or its notes show none any more.
   *
   * @param {object} payload The job's.
   * @param {boolean} on The setting `notebookPictures`.
   * @param {import('../shared/types.js').UploadRecord} record The course's upload record.
   * @param {() => Promise<object[]>} list Lists the notebook's sources.
   * @returns {Promise<object[]|null>} The files for the list to delete, with those they replaced and
   *   one whose id a stop kept from the record; null while they stay.
   */
  async function besides({ section, sources }, on, record, list) {
    const x = record.sections[section.number],
      files = x?.pictures || [],
      pdfs = new Set((x?.sources || []).filter(y => y.file === 'pdf').map(y => y.part)),
      held = sources.every(y => !y.pictures?.length || pdfs.has(y.part));
    if (!files.length || !held || !(on || pdfs.size)) return null;
    const found = [];
    for (const file of files) {
      const lost = !file.name && file.displayName && adoptable(await list(), file, record);
      found.push({ ...file, name: file.name || lost?.name }, file.replaces);
    }
    return found.filter(y => y?.name);
  }

  /**
   * A part as a PDF with its screenshots.
   *
   * @param {{ markdown: string, pictures: object[] }} src The part in the job.
   * @param {string} title The source's display name.
   * @returns {Promise<{ blob: Blob, count: number }>} The file, and how many screenshots it holds.
   * @throws {Error} With the code `vault` when some are in a vault that can't be read now, or `pdf`.
   */
  async function sourcePdf({ markdown, pictures }, title) {
    try {
      return await pdf({ markdown, pictures, title });
    } catch (error) {
      if (error?.code === 'vault') throw plainError(UPLOAD_TEXT.picturesInVault, 'vault');
      throw plainError(UPLOAD_TEXT.pdfFailed, 'pdf', { retryable: true, cause: error });
    }
  }

  /**
   * The error of a full notebook, when Google refused one more source for that. It names the limit
   * only after a source was taken in; before that it may answer as for too many calls or a bad
   * request, so the count decides.
   *
   * @param {Error & { code?: string }} error What the API call failed with.
   * @param {number} count The sources in the notebook.
   * @returns {Error|null} The error, or null when it failed for another reason.
   */
  function full(error, count) {
    const refused = ['rate-limit', 'invalid', 'denied'].includes(error?.code);
    if (refused && PLAN_SOURCES.includes(count)) return plainError(UPLOAD_TEXT.limit, 'limit');
    // A plan with another limit: `failed` counts how often in a row Google asks to slow down.
    if (error?.code === 'rate-limit') error.mayBeFull = count >= PLAN_SOURCES[0];
    return null;
  }

  /**
   * Turns the API's not-found into an error that says the notebook is gone, so the ledger forgets
   * it and Retry makes a new one.
   *
   * @param {Error & { code?: string }} error What the API call failed with.
   * @returns {Error} The new error, or `error` unchanged.
   */
  function gone(error) {
    if (error?.code !== 'not-found') return error;
    return plainError(UPLOAD_TEXT.notebookGone, 'notebook-gone');
  }

  /**
   * The course's notebook: the one on record, the one a stopped job had asked for, or a new one.
   *
   * @param {object} api The Notebook API client.
   * @param {string} key The course's upload record key.
   * @param {object} course The job's course.
   * @param {(change: Function) => Promise<object>} ledger Changes the upload record.
   * @param {() => Promise<import('../shared/types.js').UploadRecord>} read Reads it.
   * @param {() => void} check Throws once the job is aborted.
   * @returns {Promise<{ name: string, displayName: string, url: string, createdAt: number }>}
   */
  async function ensureNotebook(api, key, course, ledger, read, check) {
    let record = await read();
    if (record.notebook?.name) return record.notebook;
    if (record.notebookPending) {
      const pending = record.notebookPending,
        found = (await api.listNotebooks())
          .filter(
            n =>
              n?.name && displayName(n) === pending.displayName && madeAfter(n, pending.startedAt)
          )
          .sort(newest)[0];
      if (found) {
        const notebook = {
          name: found.name,
          displayName: pending.displayName,
          createdAt: now(),
          url: notebookUrl(found)
        };
        await ledger(r =>
          logged(
            { ...r, notebook, notebookPending: null },
            {
              action: 'notebook',
              name: found.name,
              displayName: pending.displayName,
              // English only: the upload ledger’s log
              result: 'found after a stop, not made again'
            },
            now()
          )
        );
        return notebook;
      }
    }
    const name = notebookName(course.course);
    await ledger(r => ({ ...r, notebookPending: { displayName: name, startedAt: now() } }));
    check();
    const made = await api.createNotebook(name);
    const notebook = {
      name: made.name,
      displayName: displayName(made) || name,
      createdAt: now(),
      url: notebookUrl(made)
    };
    await ledger(r =>
      logged(
        { ...r, notebook, notebookPending: null },
        { action: 'notebook', name: made.name, displayName: name, result: 'made' },
        now()
      )
    );
    record = await read();
    return record.notebook;
  }

  /**
   * Polls a part's source until it is Active or Failed, and records which. Still processing after
   * waitForSource's 2 minutes, the job waits (`error.wait`) and the alarm brings it back to poll
   * again.
   *
   * @param {object} api The Notebook API client.
   * @param {{ name: string }} notebook The course's notebook.
   * @param {{ part: number, name: string, displayName: string }} part The part in the ledger.
   * @param {{ part: number }} src The part in the job.
   * @param {(change: Function) => Promise<object>} ledger Changes the upload record.
   * @param {Function} inSection Applies a change to the job's section, with a log entry.
   * @param {(entry: object) => object} log Adds the section number to a log entry.
   * @param {AbortSignal} signal The job's cancel signal.
   * @returns {Promise<void>}
   * @throws {Error} When the source failed or is gone, or with `wait` while it is processing.
   */
  async function settle(api, notebook, part, src, ledger, inSection, log, signal) {
    let source;
    try {
      source = await api.waitForSource(notebook.name, part.name);
    } catch (error) {
      if (error?.code !== 'not-found') throw error;
      // Gone with its notebook, or by itself?
      await api.listSources(notebook.name).catch(failure => {
        throw gone(failure);
      });
      // Without its name the part is sent again, and the source it replaces stays known.
      await ledger(r =>
        inSection(
          r,
          x => ({
            sources: x.sources.map(y =>
              y.part === src.part
                ? { ...y, name: '', state: 'failed', settledAt: now(), error: '' }
                : y
            )
          }),
          log({
            part: src.part,
            action: 'failed',
            displayName: part.displayName,
            name: part.name,
            // English only: the upload ledger’s log
            result: 'no longer in the notebook'
          })
        )
      );
      throw plainError(UPLOAD_TEXT.sourceGone, 'source-gone');
    }
    if (signal.aborted) throw plainError(t('The upload was canceled.'), 'aborted');
    const state = sourceState(source),
      at = now();
    if (state === 'ACTIVE') {
      await ledger(r =>
        inSection(
          r,
          x => ({
            old: [
              ...x.old,
              ...x.sources
                .filter(y => y.part === src.part && y.replaces)
                .map(y => oldEntry(y.replaces, 'replaced', at))
            ],
            sources: x.sources.map(y =>
              y.part === src.part ? { ...y, state: 'active', settledAt: at, replaces: null } : y
            )
          }),
          log({
            part: src.part,
            action: 'active',
            displayName: part.displayName,
            name: part.name,
            result: 'active'
          })
        )
      );
      return;
    }
    if (state === 'FAILED') {
      const reason = sourceErrorText(source);
      await ledger(r =>
        inSection(
          r,
          x => ({
            sources: x.sources.map(y =>
              y.part === src.part ? { ...y, state: 'failed', settledAt: at, error: reason } : y
            )
          }),
          log({
            part: src.part,
            action: 'failed',
            displayName: part.displayName,
            name: part.name,
            result: reason || 'failed'
          })
        )
      );
      throw /source limit/i.test(reason)
        ? plainError(UPLOAD_TEXT.limit, 'limit')
        : plainError(UPLOAD_TEXT.sourceFailed(reason), 'source-failed');
    }
    await ledger(r =>
      inSection(
        r,
        () => ({ state: 'processing' }),
        log({
          part: src.part,
          action: 'wait',
          displayName: part.displayName,
          name: part.name,
          // English only: the upload ledger’s log
          result: 'still processing after 2 minutes; polling again later'
        })
      )
    );
    // English only: never shown: it only makes the job wait
    throw Object.assign(Error('Gemini Notebook is still processing the source.'), { wait: true });
  }

  /* ----------------------------- Settling a job ----------------------------- */

  /**
   * Sets fields of the job's section in the upload record.
   *
   * @param {import('../shared/types.js').Job & { courseKey: string }} job An upload job.
   * @param {object} fields What to set, such as `state` and `error`.
   * @returns {Promise<void>}
   */
  async function sectionState(job, fields) {
    const course = courseOf(job);
    await store.updateUploads(job.courseKey, r =>
      withSection(r || newRecord(course), course, job.payload.section, () => fields, now())
    );
  }

  /**
   * Decides what a job that threw becomes: removed (canceled), waiting for Gemini Notebook, paused
   * for sign-in, delayed by a rate limit, queued for a retry, or blocked until Retry.
   *
   * @param {import('../shared/types.js').Job & { courseKey: string }} job The claimed job.
   * @param {Error & { code?: string, wait?: boolean, retryAfterMs?: number }} error What it failed
   *   with.
   * @param {AbortSignal} signal The job's cancel signal.
   * @returns {Promise<void>}
   */
  async function failed(job, error, signal) {
    const course = courseOf(job);
    if (signal.aborted) {
      // A lost lease is not a cancel: the job is someone else's now.
      if (signal.reason === LEASE_LOST) return;
      await finish(job, () => null);
      await sectionState(job, { state: 'failed', error: UPLOAD_TEXT.stopped });
      await status(t('Upload canceled. The section’s files in your vault are unchanged.'));
      await onChange(course);
      return;
    }
    if (error?.wait) {
      await finish(job, current => ({
        ...requeuedJob(current, ''),
        nextAt: now() + processingWaitMs
      }));
      await onChange(course);
      return;
    }
    if (PAUSE_CODES.has(error?.code)) {
      // The sign-in ended, or the learner disconnected: either way, Connect Google account resumes.
      const message = error.code === 'renew' ? UPLOAD_TEXT.paused : UPLOAD_TEXT.pausedSignedOut;
      await setPause({ code: 'google-signin', message });
      await finish(job, current => requeuedJob(current, message));
      await sectionState(job, { state: 'queued', error: message });
      await status(message, true);
      await onChange(course);
      return;
    }
    const slowed = error?.code === 'rate-limit' ? (Number(job.slowed) || 0) + 1 : 0;
    if (error?.mayBeFull && slowed > SLOWED_MAX) error = plainError(UPLOAD_TEXT.limit, 'limit');
    if (error?.code === 'rate-limit') {
      await finish(job, current => ({
        ...requeuedJob(current, error.message),
        slowed,
        nextAt: now() + (Number(error.retryAfterMs) || 60_000)
      }));
      await sectionState(job, { state: 'queued', error: error.message });
      return;
    }
    if (error?.code === 'notebook-gone')
      await store.updateUploads(job.courseKey, r => (r ? withoutNotebook(r, now()) : undefined));
    let next;
    await finish(job, current => (next = { ...failedJob(current, error, now()), slowed: 0 }));
    if (!next) return;
    const message = String(error?.message || error || t('The upload failed.'));
    await store.updateUploads(job.courseKey, r =>
      logged(
        withSection(
          r || newRecord(course),
          course,
          job.payload.section,
          x =>
            next.state === 'blocked'
              ? { state: 'failed', error: message }
              : { state: x.state === 'processing' ? 'processing' : 'queued', error: message },
          now()
        ),
        {
          section: job.payload.section.number,
          action: 'error',
          // English only: the upload ledger’s log
          result: `${next.state === 'blocked' ? 'needs Retry' : 'will retry'}: ${message}`
        },
        now()
      )
    );
    const title = job.payload.section.title,
      sentence = /[.!?؟]$/.test(message) ? message : `${message}.`,
      values = { title, error: sentence };
    let line;
    if (next.state === 'queued')
      line = t(
        '{title} didn’t reach Gemini Notebook yet, so Lectrail tries again shortly: {error}',
        values
      );
    else {
      line = t('{title} didn’t reach Gemini Notebook: {error}', values);
      // Unless the message already says to choose Retry (its code tells).
      if (!RETRY_NAMED.has(error?.code)) line += ` ${t('Choose Retry under Course & export.')}`;
    }
    await status(line, true);
    await onChange(course);
  }

  /**
   * Runs one claimed job: registers its controller, renews its lease and settles the outcome.
   *
   * @param {import('../shared/types.js').Job} job The claimed job.
   * @returns {Promise<void>}
   */
  async function process(job) {
    const controller = new AbortController();
    controllers.set(job.id, controller);
    if (cancelRequests.delete(job.id)) controller.abort(CANCELED);
    const renew = setInterval(
      () => {
        keepAlive();
        store
          .updateJob(job.id, current => renewLease(current, owner, now(), leaseMs) ?? undefined)
          .then(renewed => {
            if (!renewed) controller.abort(LEASE_LOST);
          })
          .catch(() => {});
      },
      Math.max(1000, leaseMs / 3)
    );
    renew.unref?.();
    try {
      // A job resumed again and again without finishing stops, as an AI job does.
      if ((job.attempts || 0) > MAX_ATTEMPTS)
        throw plainError(UPLOAD_TEXT.interrupted(MAX_ATTEMPTS), 'interrupted');
      await upload(job, controller.signal);
      // A note saved during the upload was not looked at (uploads.js checkCourse): checked now.
      if ((await finish(job, () => null)) === null)
        await onChange(courseOf(job), { ended: job.payload.section.number });
    } catch (error) {
      await failed(job, error, controller.signal);
    } finally {
      clearInterval(renew);
      controllers.delete(job.id);
      cancelRequests.delete(job.id);
    }
  }

  /* ---------------------------------- Lane ---------------------------------- */

  /**
   * The upload jobs in the queue.
   *
   * @returns {Promise<import('../shared/types.js').Job[]>}
   */
  const uploadJobs = async () => (await store.jobs()).filter(j => j.kind === UPLOAD_KIND);
  /**
   * Writes why on the queued jobs that are waiting.
   *
   * @param {import('../shared/types.js').Job[]} jobs Upload jobs.
   * @param {string} message What the learner reads.
   * @returns {Promise<void>}
   */
  async function note(jobs, message) {
    for (const job of jobs.filter(j => j.state === 'queued' && j.error !== message))
      await store.updateJob(job.id, current =>
        current?.state === 'queued' ? { ...current, error: message } : undefined
      );
  }

  /**
   * Withdraws the automatic updates that are still waiting (uploads.js `UPDATE_QUIET_MS`) once
   * Ask first is chosen, so none goes up by itself. Each section is marked changed since upload and
   * waits for Upload update.
   *
   * @returns {Promise<void>}
   */
  async function withdrawBatches() {
    if ((await loadSettings()).uploadUpdates === 'auto') return;
    for (const job of (await uploadJobs()).filter(j => j.state === 'queued' && j.payload?.batch))
      if (await withdrawBatch(store, job, 'changed', now())) await onChange(courseOf(job));
  }

  /**
   * One pass over the lane: holds the jobs while upload is off or paused, else uploads the
   * claimable ones oldest first, then arms the alarm for what is left.
   *
   * @returns {Promise<void>}
   */
  async function cycle() {
    const settings = await loadSettings();
    if (settings.notebookUpload) await withdrawBatches();
    const all = await uploadJobs();
    // Upload turned off: queued sections wait, and nothing is sent.
    if (!settings.notebookUpload) {
      await note(all, UPLOAD_TEXT.held);
      await schedule(false);
      return;
    }
    if (await readPause()) {
      const google = await googleStatus().catch(() => null);
      if (googleReady(google)) await setPause(null);
    }
    if (pause) {
      await note(all, pause.message);
      await schedule(false);
      return;
    }
    // Armed before any call starts: if Chrome stops this worker mid-upload, the alarm wakes the
    // next one, which resumes the job.
    await schedule(all.some(j => ['queued', 'running'].includes(j.state)));
    for (;;) {
      const at = now(),
        next = (await uploadJobs())
          .filter(j => claimable(j, owner, at))
          .sort((a, b) => a.created - b.created)[0];
      if (!next || pause) break;
      if (next.payload?.batch) {
        await withdrawBatches();
        // It starts: from here it is an upload like any other, finished whatever the setting.
        const started = await store.updateJob(next.id, current => {
          if (current?.state !== 'queued' || !current.payload?.batch) return undefined;
          const payload = { ...current.payload };
          delete payload.batch;
          return { ...current, payload };
        });
        if (!started) continue;
      }
      const claimed = await store.claimJob(next.id, owner, at, leaseMs);
      if (claimed) await process(claimed);
    }
    // Paused during this pass: the sections still waiting say why.
    if (pause) await note(await uploadJobs(), pause.message);
    const left = (await uploadJobs()).filter(j => ['queued', 'running'].includes(j.state));
    await schedule(!pause && left.length > 0);
    // Waits shorter than the alarm's period are timed here; the alarm covers the rest.
    const due = left
      .filter(j => j.state === 'queued')
      .map(j => (Number(j.nextAt) || 0) - now())
      .filter(wait => wait > 0 && wait < 30_000);
    clearTimeout(timer);
    if (due.length && !pause) {
      timer = setTimeout(() => void pump().catch(() => {}), Math.min(...due) + 50);
      timer.unref?.();
    }
  }

  /**
   * Runs every claimable upload job, one at a time. A call during a pass asks for another pass.
   *
   * @returns {Promise<void>} Resolves when the pass is over.
   */
  function pump() {
    if (pumping) {
      again = true;
      return pumping;
    }
    pumping = (async () => {
      do {
        again = false;
        await cycle();
      } while (again);
    })().finally(() => {
      pumping = null;
    });
    return pumping;
  }

  /**
   * Lifts the pause after Connect Google account succeeded, so uploads resume at once.
   *
   * @returns {Promise<void>}
   */
  async function resume() {
    await setPause(null);
    return pump();
  }

  /**
   * Cancels an upload. A running one is stopped here; one this worker isn't running (queued, or
   * leased by a stopped worker) is removed from the queue.
   *
   * @param {object} [target] What to cancel.
   * @param {string} [target.jobId] The upload job.
   * @returns {Promise<{ ok: boolean, canceled: boolean }>} `canceled` is false when there was
   *   nothing to stop.
   */
  async function cancel({ jobId } = {}) {
    const controller = controllers.get(jobId);
    if (controller) {
      controller.abort(CANCELED);
      return { ok: true, canceled: true };
    }
    if (!jobId) return { ok: true, canceled: false };
    let claimed = false,
      job;
    const removed = await store.updateJob(jobId, current => {
      if (!current || current.kind !== UPLOAD_KIND) return undefined;
      job = current;
      if (current.state !== 'running' || leaseDead(current.lease, owner, now())) return null;
      claimed = holds(current, owner);
      return undefined;
    });
    if (removed === null) {
      await sectionState(job, { state: 'failed', error: UPLOAD_TEXT.stopped });
      await onChange(courseOf(job));
      return { ok: true, canceled: true };
    }
    // Claimed by this runner, whose controller may have been registered while the job was read.
    if (claimed) {
      const registered = controllers.get(jobId);
      if (registered) registered.abort(CANCELED);
      else cancelRequests.add(jobId);
      return { ok: true, canceled: true };
    }
    return { ok: true, canceled: false };
  }

  return {
    owner,
    pump,
    resume,
    cancel,
    get pause() {
      return pause || null;
    }
  };
}

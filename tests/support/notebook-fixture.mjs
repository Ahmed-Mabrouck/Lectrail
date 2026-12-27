/**
 * @file A fixture Gemini Notebook API and an in-memory store for the upload tests. Nothing here
 * touches the network: the real client (notebook-api.js) talks to `fetchImpl`, which answers like
 * notebook.googleapis.com/v1 does, from a small in-memory account.
 */
import { leaseJob } from '../../extension/shared/jobs.js';
import { createNotebookClient } from '../../extension/notebook/notebook-api.js';
import { GoogleAuthError } from '../../extension/notebook/google-auth.js';

/** The Google token the fixture client sends; not a real one. */
export const TOKEN = 'fixture-token-NOT-REAL';
/**
 * A JSON response.
 *
 * @param {number} status HTTP status.
 * @param {object} body What to serialize.
 * @param {object} [headers] Extra headers.
 * @returns {Response} The response.
 */
const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
/**
 * An error response in Google's API shape.
 *
 * @param {number} code HTTP status.
 * @param {string} status Such as `NOT_FOUND`.
 * @param {string} message The text.
 * @param {object[]} [details] The `details` list.
 * @returns {Response} The response.
 */
export const googleError = (code, status, message, details = []) =>
  json(code, { error: { code, status, message, details } });

/**
 * A file sent in one request with its name, as sources:upload takes it (`multipart/related`).
 *
 * @param {Blob} body The request's body.
 * @param {string} type Its Content-Type.
 * @returns {Promise<{ source: object, type: string, file: Blob }>} The name's JSON, and the file.
 */
export async function readUpload(body, type) {
  const edge = /^multipart\/related; boundary=(\S+)$/.exec(type)[1],
    bytes = Buffer.from(await body.arrayBuffer()),
    [before, json, file, after, ...more] = bytes.toString('latin1').split(`--${edge}`);
  if (before || after !== '--\r\n' || more.length) throw Error('Not one name and one file');
  const part = text => {
    const at = text.indexOf('\r\n\r\n');
    return [
      /^\r\nContent-Type: ([^\r]+)$/.exec(text.slice(0, at))[1],
      Buffer.from(text.slice(at + 4, -2), 'latin1')
    ];
  };
  const [jsonType, source] = part(json),
    [fileType, content] = part(file);
  if (!jsonType.startsWith('application/json')) throw Error('The name is not JSON');
  return {
    ...JSON.parse(source.toString('utf8')),
    type: fileType,
    file: new Blob([content], { type: fileType })
  };
}

/**
 * The fixture account. `clock` is shared with the runner and the client: it moves only when the
 * client sleeps (polling) or a test moves it. `fail(method, path, body)` may return a Response to
 * send instead (an error). When `hang(method, path)` is true that request never answers, after the
 * account has acted on it (a worker stopped mid-request). When `lose(method, path)` is true the
 * account acts on it and the answer is lost (the connection broke, or the wait timed out).
 *
 * @param {object} [options]
 * @param {string[]} [options.states] What each new source reports to successive gets; the last one
 *   repeats.
 * @returns {object} The account: its data, request log, `answer(url, init)` in the place of fetch,
 *   `client()`, `posts(path)` and `all()`.
 */
export function notebookFixture({ states = ['PROCESSING', 'ACTIVE'] } = {}) {
  const account = {
    clock: { now: Date.UTC(2026, 11, 12, 9, 0, 0) },
    notebooks: [],
    sources: new Map(), // notebook name -> [source]
    requests: [],
    states,
    reason: '',
    fail: null,
    hang: null,
    lose: null,
    tokens: { fail: null }
  };
  let ids = 0;
  const iso = () => new Date(account.clock.now).toISOString();
  async function fetchImpl(href, init) {
    const url = new URL(href);
    if (url.origin !== 'https://notebook.googleapis.com') throw Error('Not the fixture API');
    const path = url.pathname.replace(/^(?:\/upload)?\/v1\//, ''),
      upload = url.pathname.startsWith('/upload/')
        ? await readUpload(init.body, init.headers['Content-Type'])
        : null,
      body = upload || (init.body ? JSON.parse(init.body) : undefined),
      method = init.method;
    account.requests.push({ method, path, body, auth: init.headers?.Authorization });
    const failed = account.fail?.(method, path, body);
    if (failed) return failed;
    let answer;
    if (method === 'GET' && path === 'notebooks')
      answer = json(200, { notebooks: account.notebooks });
    else if (method === 'POST' && path === 'notebooks') {
      const notebook = {
        name: `notebooks/nb${++ids}`,
        displayName: body.display_name,
        createTime: iso()
      };
      account.notebooks.push(notebook);
      account.sources.set(notebook.name, []);
      answer = json(200, notebook);
    } else {
      const match = /^(notebooks\/[\w-]+)\/sources(?::upload|\/([\w-]+))?$/.exec(path),
        list = match && account.sources.get(match[1]);
      if (!list) answer = googleError(404, 'NOT_FOUND', 'Requested entity was not found.');
      else if (method === 'GET' && !match[2])
        // eslint-disable-next-line no-unused-vars -- rest destructuring drops the counter
        answer = json(200, { sources: list.map(({ seen, ...rest }) => rest) });
      else if (method === 'POST' && !match[2]) {
        const source = {
          name: `${match[1]}/sources/s${++ids}`,
          displayName: upload ? upload.source.displayName : body.display_name,
          content: upload ? upload.file : body.text_content.content,
          mimeType: upload ? upload.type : body.mime_type,
          state: 'PROCESSING',
          createTime: iso(),
          seen: 0
        };
        list.push(source);
        // eslint-disable-next-line no-unused-vars -- rest destructuring drops the counter
        const { seen, content, ...shown } = source;
        answer = json(200, upload ? { source: shown } : shown);
      } else if (method === 'GET') {
        const source = list.find(x => x.name === path);
        if (!source) answer = googleError(404, 'NOT_FOUND', 'Requested entity was not found.');
        else {
          source.state =
            account.states[Math.min(source.seen++, account.states.length - 1)] || source.state;
          if (source.state === 'FAILED' && account.reason)
            source.error = { code: 8, message: account.reason };
          // eslint-disable-next-line no-unused-vars -- rest destructuring drops the counter
          const { seen, ...shown } = source;
          answer = json(200, shown);
        }
      } else answer = googleError(404, 'NOT_FOUND', 'No fixture.');
    }
    if (account.hang?.(method, path)) return new Promise(() => {});
    if (account.lose?.(method, path)) throw new TypeError('Failed to fetch');
    return answer;
  }
  account.answer = fetchImpl;
  account.client = () =>
    createNotebookClient({
      getToken: async () => {
        if (account.tokens.fail)
          throw new GoogleAuthError('Your Google sign-in has ended.', account.tokens.fail);
        return TOKEN;
      },
      fetchImpl,
      sleep: async ms => {
        account.clock.now += ms;
      },
      now: () => account.clock.now
    });
  account.posts = path =>
    account.requests.filter(r => r.method === 'POST' && (!path || r.path.endsWith(path)));
  account.all = () => [...account.sources.values()].flat();
  return account;
}

/**
 * The store the upload runner and uploads.js use, in db.js's shape, in memory.
 *
 * @param {object} [seed]
 * @param {object} [seed.settings] The stored settings.
 * @param {object[]} [seed.sessions] The lessons.
 * @param {object} [seed.outline] An imported outline.
 * @param {object} [seed.structure] The detected structure.
 * @param {object} [seed.profiles] The course profiles.
 * @returns {object} The store.
 */
export function memoryStore({ settings = {}, sessions = [], outline, structure, profiles } = {}) {
  const records = new Map([['settings', settings]]),
    jobs = new Map(),
    uploads = new Map();
  const clone = value => (value === undefined ? undefined : structuredClone(value));
  const store = {
    records,
    jobsMap: jobs,
    uploads,
    sessions,
    async get(key) {
      if (key === 'profiles') return clone(profiles);
      return clone(records.get(key));
    },
    async put(key, value) {
      records.set(key, clone(value));
    },
    async jobs() {
      return [...jobs.values()].map(clone);
    },
    async updateJob(id, change) {
      const answer = change(clone(jobs.get(id)));
      if (answer === null) jobs.delete(id);
      else if (answer) jobs.set(id, clone(answer));
      return clone(answer);
    },
    async claimJob(id, owner, now, ttl) {
      return store.updateJob(id, job => leaseJob(job, owner, now, ttl) ?? undefined);
    },
    async getUploads(id) {
      return clone(uploads.get(id));
    },
    async updateUploads(id, change) {
      const answer = change(clone(uploads.get(id)));
      if (answer === null) uploads.delete(id);
      else if (answer) uploads.set(id, clone({ ...answer, id }));
      return clone(answer);
    },
    async courseSessions(course) {
      return store.sessions
        .filter(s => s.platform === course.platform && s.courseId === course.courseId)
        .map(clone);
    },
    async courseOutline() {
      return { structure: clone(structure), outline: clone(outline) };
    }
  };
  return store;
}

/**
 * @file Runs the recording engine (capture/engine.js) in Node, for tests that act between two of
 * its steps. Chrome, the tab capture and the player are stand-ins, the library is the in-memory
 * one, and nothing here reaches the network. Import it before any other module of the extension:
 * the engine loads once per test file.
 */
import { createHash } from 'node:crypto';
import { disk, installFakeIdb, stores } from './fake-idb.mjs';
import { Vault } from './fake-vault.mjs';

/**
 * What a test sets and reads. `sample` is what the player says; `openai` whether an OpenAI key is
 * saved (its sound is then recorded), `google` whether Google is connected; `openCapture`, `closeAudio` and `encode` stand for how long
 * Chrome takes to open a capture, to close the sound and to encode a picture: each may return a
 * promise. `messages` are the engine's
 * to the service worker, `lines` its status lines, and `tracks` the captures it opened.
 */
export const env = {
  sample: () => null,
  openai: false,
  google: false,
  openCapture: () => {},
  closeAudio: () => {},
  encode: () => {},
  messages: [],
  lines: [],
  tracks: []
};

/**
 * Lets the event loop turn.
 *
 * @param {number} [count=1] How many times.
 * @returns {Promise<void>} Resolves after them.
 */
export async function turns(count = 1) {
  for (let i = 0; i < count; i++) await new Promise(resolve => setImmediate(resolve));
}
/**
 * Waits for something to become true.
 *
 * @param {() => *} holds What to wait for.
 * @param {string} [what] Named when it never comes.
 * @returns {Promise<*>} What `holds` answered.
 * @throws {Error} After 5 s.
 */
export async function until(holds, what = String(holds)) {
  const end = Date.now() + 5000;
  for (;;) {
    const answer = holds();
    if (answer) return answer;
    if (Date.now() > end) throw Error('Timed out waiting for ' + what);
    await turns();
  }
}

/** An event nobody fires. */
const event = () => ({ addListener() {} });
/**
 * What the service worker answers the engine.
 *
 * @param {object} message The request.
 * @returns {*} The answer's value.
 */
const workerAnswer = ({ type }) =>
  ({
    SAMPLE: () => env.sample(),
    AI_STATUS: () => ({ keys: { openai: env.openai } }),
    GOOGLE_STATUS: () => ({ connected: env.google })
  })[type]?.() ?? null;

let listener;
const intervals = new Map();
/** The page's video element, which plays the captured tab. */
export const video = {
  videoWidth: 1280,
  videoHeight: 720,
  addEventListener() {},
  removeEventListener() {},
  removeAttribute() {},
  play: async () => {},
  pause() {},
  load() {}
};
/** A canvas whose picture is an even gray, encoded as a small JPEG stand-in. */
const canvas = () => ({
  getContext: () => ({
    drawImage() {},
    getImageData: (x, y, width, height) => ({
      data: new Uint8ClampedArray(width * height * 4).fill(120)
    })
  }),
  toBlob: done =>
    setImmediate(async () => {
      await env.encode();
      done(new Blob(['jpg']));
    })
});
/** The tab's sound: an audio graph with nothing in it. */
class SilentAudio {
  destination = {};
  createMediaStreamSource() {
    return { connect() {} };
  }
  createAnalyser() {
    return { getFloatTimeDomainData() {}, getByteTimeDomainData() {} };
  }
  async resume() {}
  async close() {
    await env.closeAudio();
  }
}
/** Reads a picture for a draft. */
class PictureReader {
  readAsDataURL(blob) {
    void blob.arrayBuffer().then(bytes => {
      this.result = `data:image/jpeg;base64,${Buffer.from(bytes).toString('base64')}`;
      this.onload?.();
    });
  }
}
/** A recorder that keeps nothing. */
class NoRecorder {
  state = 'inactive';
  static isTypeSupported = () => true;
  addEventListener(type, listen) {
    this['on' + type] = listen;
  }
  start() {
    this.state = 'recording';
  }
  stop() {
    this.state = 'inactive';
    setImmediate(() => this.onstop?.());
  }
}
/**
 * Chrome opens a capture of the tab.
 *
 * @param {{ audio: object|false }} wanted As getUserMedia takes it.
 * @returns {Promise<object>} The stream.
 */
async function getUserMedia({ audio }) {
  await env.openCapture();
  const track = {
    stopped: false,
    stop() {
      this.stopped = true;
    },
    addEventListener() {}
  };
  env.tracks.push(track);
  return {
    getTracks: () => [track],
    getVideoTracks: () => [track],
    getAudioTracks: () => (audio ? [track] : [])
  };
}

installFakeIdb();
const clone = globalThis.structuredClone;
// A directory handle is stored as it is.
globalThis.structuredClone = value => (value instanceof Vault ? value : clone(value));
Object.assign(globalThis, {
  document: { getElementById: () => video, createElement: canvas },
  MediaStream: class {
    constructor(tracks) {
      this.getAudioTracks = () => tracks;
    }
  },
  MediaRecorder: NoRecorder,
  FileReader: PictureReader,
  AudioContext: SilentAudio,
  chrome: {
    runtime: {
      id: 'lectrail',
      getURL: path => 'chrome-extension://lectrail/' + path,
      onMessage: { addListener: listen => void (listener = listen) },
      connect: () => ({ onDisconnect: event(), onMessage: event(), disconnect() {} }),
      sendMessage: async message => {
        if (message.target === 'workbench') return void env.lines.push(message.message);
        env.messages.push(message);
        return { value: workerAnswer(message) };
      }
    }
  }
});
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    language: 'en',
    mediaDevices: { getUserMedia },
    storage: { estimate: async () => ({ usage: 1, quota: 1e12 }), persisted: async () => true }
  }
});

/** The library, on the in-memory database. */
export const db = await import('../../extension/library/db.js');
const { DEFAULTS, settingsFrom } = await import('../../extension/shared/settings.js');

/**
 * Loads the engine. Its clocks don't run: a test calls `tick` and `pump` itself.
 *
 * @param {Partial<import('../../extension/shared/types.js').Settings>} [fields] Preferences.
 * @returns {Promise<void>} Resolves once it listens.
 */
export async function boot(fields = {}) {
  await preferences(fields);
  const real = globalThis.setInterval;
  globalThis.setInterval = (run, ms) => void intervals.set(ms, run);
  try {
    await import('../../extension/capture/engine.js');
  } finally {
    globalThis.setInterval = real;
  }
  disk.slow = true;
}
/**
 * Saves the preferences: Real-time notes and no automatic screenshots unless said otherwise.
 *
 * @param {Partial<import('../../extension/shared/types.js').Settings>} [fields] The others.
 * @returns {Promise<void>} Resolves once stored.
 */
export const preferences = (fields = {}) =>
  db.put(
    'settings',
    settingsFrom({ ...DEFAULTS, noteMode: 'realtime', screenshots: 'manual', ...fields })
  );
/**
 * Sends the engine a message, as the study window or the service worker does.
 *
 * @param {string} type The command.
 * @param {object} [fields] Its other fields.
 * @param {object} [sender] Who sends it: Lectrail itself, unless a lesson's tab does.
 * @returns {Promise<object>} The reply.
 */
export const send = (type, fields = {}, sender = { id: 'lectrail' }) =>
  new Promise(resolve => listener({ target: 'engine', type, ...fields }, sender, resolve));
/**
 * The once-a-second step of the recording.
 *
 * @param {number} [count=200] How many turns to give it; a step takes fewer than 100.
 * @returns {Promise<void>} Resolves after them.
 */
export async function tick(count = 200) {
  intervals.get(1000)();
  await turns(count);
}
/**
 * Runs the queued vault saves, as the engine does twice a second.
 *
 * @returns {void}
 */
export const pump = () => intervals.get(500)();

/**
 * A stored record.
 *
 * @param {string} key Its key.
 * @returns {*} The record as the database has it.
 */
export const row = key => stores.get('records').rows.get(key);
/**
 * The stored jobs.
 *
 * @param {(job: object) => boolean} [wanted] Which ones.
 * @returns {object[]} The jobs.
 */
export const jobs = (wanted = () => true) => [...stores.get('jobs').rows.values()].filter(wanted);

const address = (course, n) => `https://www.udemy.com/course/${course}/learn/lecture/${n}`;
/**
 * A lecture of a course on Udemy, as Start stores it.
 *
 * @param {string} course The course's id.
 * @param {number} n The lecture's number.
 * @param {object} [fields] Anything else.
 * @returns {import('../../extension/shared/types.js').Lesson} The lesson; its id is
 *   `<course>-<n>`.
 */
export function lesson(course, n, fields = {}) {
  const identity = `udemy:www.udemy.com/course/${course}/learn/lecture/${n}`;
  return {
    id: `${course}-${n}`,
    identity,
    lessonId: createHash('sha256').update(identity).digest('hex').slice(0, 12),
    courseId: course,
    course: 'Course ' + course,
    platform: 'udemy',
    url: address(course, n),
    lesson: 'Lecture ' + n,
    module: 'Section',
    sectionNumber: 1,
    order: n,
    lectureNumber: n,
    duration: 600,
    cues: [],
    frames: [],
    events: [],
    result: null,
    personalNotes: '',
    created: '2026-12-22T09:00:00.000Z',
    ...fields
  };
}
/**
 * What the player says of such a lecture.
 *
 * @param {string} course The course's id.
 * @param {number} n The lecture's number.
 * @param {number} seconds The position.
 * @param {object[]} [cues] The captions since the last reading.
 * @returns {object} The sample.
 */
export const playing = (course, n, seconds, cues = []) => ({
  video: true,
  platform: 'udemy',
  courseId: course,
  course: 'Course ' + course,
  url: address(course, n),
  lesson: 'Lecture ' + n,
  module: 'Section',
  sectionNumber: 1,
  lectureNumber: n,
  seconds,
  duration: 600,
  rate: 1,
  paused: false,
  rect: { x: 0, y: 0, width: 1280, height: 720 },
  viewport: { width: 1280, height: 720 },
  cues
});
/**
 * Captions with enough words for a draft.
 *
 * @param {number} at Where the first starts, in seconds.
 * @returns {object[]} Two cues.
 */
export const speech = at =>
  [at, at + 3].map(start => ({
    start,
    end: start + 2,
    text: `Point number ${start} explains topic ${start} in detail, with enough words to count as speech.`,
    source: 'caption'
  }));

/**
 * Starts recording a stored lecture.
 *
 * @param {string} course The course's id.
 * @param {number} n The lecture's number.
 * @returns {Promise<object>} The reply.
 */
export const start = (course, n) =>
  send('start', { sessionId: `${course}-${n}`, tabId: 1, streamId: 'stream' });
/**
 * The AI has answered a chunk: the service worker holds the job and its answer.
 *
 * @param {object} job The queued job.
 * @param {string} heading The heading and text of the one section it writes.
 * @returns {Promise<() => Promise<object>>} Hands the answer to the engine; resolves with the reply.
 */
export async function answered(job, heading) {
  const result = {
    sections: [
      {
        action: 'new',
        id: '',
        heading,
        body: `- ${heading} in a sentence.`,
        evidenceIds: job.payload.input.cues.map(cue => cue.h)
      }
    ],
    screenshots: [],
    skipped: [],
    summary: `About ${heading}.`,
    questions: [],
    uncertainties: []
  };
  await db.updateJob(job.id, current => ({
    ...current,
    state: 'running',
    attempts: 1,
    lease: { owner: 'worker', until: Date.now() + 60000 },
    output: { result, text: '', usage: {} }
  }));
  return () => send('apply', { jobId: job.id, owner: 'worker' });
}

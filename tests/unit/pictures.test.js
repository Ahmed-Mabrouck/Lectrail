/**
 * @file The screenshots of a section for Gemini Notebook (notebook/pictures.js): the list its notes
 * show, a picture read from the browser or the vault, and the section's upload as one PDF with them,
 * with the setting off, on, and turned on later. A stand-in for the PDF's drawing, a fixture
 * Notebook API and an in-memory store: no network, no AI call.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readPicture, sectionPictures } from '../../extension/notebook/pictures.js';
import { createUploadRunner } from '../../extension/background/upload-runner.js';
import {
  UPLOAD_TEXT,
  checkCourse,
  courseUploads,
  newRecord,
  picturesDue,
  queueUpload,
  sameSources,
  sourcesOf,
  storedUploads,
  uploadJobId,
  uploadSection
} from '../../extension/notebook/uploads.js';
import { MOST_BYTES, roomFor, shrinkToFit } from '../../extension/notebook/smaller-pictures.js';
import { createNotebookClient } from '../../extension/notebook/notebook-api.js';
import { courseSections } from '../../extension/library/course-index.js';
import { VAULT_IMAGES } from '../../extension/library/storage-care.js';
import { OWN_FRAMES } from '../../extension/notes/core.js';
import { DEFAULTS, settingsFrom } from '../../extension/shared/settings.js';
import { jpeg } from '../support/jpeg.mjs';
import { googleError, memoryStore, notebookFixture } from '../support/notebook-fixture.mjs';
import { COURSE, KEY, lecture, structure } from '../support/upload-lectures.mjs';

const blob = (...of) => new Blob([jpeg(...of)], { type: 'image/jpeg' });
const settings = (fields = {}) =>
  settingsFrom({ ...DEFAULTS, notebookUpload: true, notebookPictures: true, ...fields });
/** A lecture whose notes show a picture at each of these times. */
const shown = (section, place, times, fields = {}) => {
  const base = lecture(section, place),
    id = n => `pic-${section}-${place}-${n}`;
  return {
    ...base,
    frames: times.map(n => ({ id: id(n), assetKey: `asset:${id(n)}`, seconds: n, reason: '' })),
    result: {
      ...base.result,
      screenshots: times.map(n => ({ id: id(n), caption: `Slide at ${n}`, sectionId: 's1' }))
    },
    ...fields
  };
};
const sectionOf = (lectures, number = 1) =>
  courseSections(lectures, { structure }).find(x => Number(x.number) === number);
/* ------------------------------------ The list ------------------------------------ */

test('a section’s pictures are those its notes show, in order, each with its line', () => {
  const lectures = [
    shown(1, 1, [65, 5]),
    lecture(1, 2),
    { ...shown(1, 3, [10]), lecture: 'no', lesson: 'Third' }
  ];
  lectures[0].frames.push({ id: 'unused', assetKey: 'asset:unused', seconds: 9 });
  assert.deepEqual(sectionPictures(sectionOf(lectures), {}), [
    {
      session: 'lec-1-1',
      id: 'pic-1-1-5',
      assetKey: 'asset:pic-1-1-5',
      line: '[Image at 0:05: Slide at 5]'
    },
    {
      session: 'lec-1-1',
      id: 'pic-1-1-65',
      assetKey: 'asset:pic-1-1-65',
      line: '[Image at 1:05: Slide at 65]'
    },
    {
      session: 'lec-1-3',
      id: 'pic-1-3-10',
      assetKey: 'asset:pic-1-3-10',
      line: '[Image at 0:10: Slide at 10]'
    }
  ]);
  const arabic = sectionPictures(sectionOf(lectures), {
    settingsFor: () => ({ language: 'Arabic' })
  });
  assert.equal(arabic[1].line, '[صورة عند 1:05: Slide at 65]');
  // Notes that show none, and a lecture without notes.
  assert.deepEqual(sectionPictures(sectionOf([lecture(1, 1)]), {}), []);
  assert.deepEqual(
    sectionPictures(sectionOf([shown(1, 1, [5], { result: null, personalNotes: '' })]), {}),
    []
  );
});

test('every picture’s line stands in the section’s text, in the same order', async () => {
  const lectures = [
      shown(1, 1, [65, 5]),
      // Note mode Off: the learner's own words and screenshots, and nothing by the AI.
      {
        ...shown(1, 2, [7, 3725]),
        result: null,
        personalNotes: 'Mine.',
        frames: [7, 3725].map(n => ({
          id: `own-${n}`,
          assetKey: `asset:own-${n}`,
          seconds: n,
          reason: OWN_FRAMES.manual
        }))
      }
    ],
    store = memoryStore({ settings: settings(), sessions: lectures, structure });
  for (const language of ['English', 'Arabic']) {
    const saved = settings({ language }),
      state = await courseUploads(store, COURSE, { settings: saved }),
      [source, ...more] = await sourcesOf(state, 1, saved);
    assert.equal(more.length, 0);
    assert.deepEqual(
      source.pictures.map(x => x.id),
      ['pic-1-1-5', 'pic-1-1-65', 'own-7', 'own-3725'],
      language
    );
    const lines = source.markdown.split('\n').map(x => x.replace(/^- /, '')),
      places = source.pictures.map(x => lines.indexOf(x.line));
    assert.ok(!places.includes(-1), `${language}: ${JSON.stringify(source.pictures)}`);
    assert.deepEqual(
      places,
      places.toSorted((a, b) => a - b)
    );
  }
});

test('a picture comes from the browser, else from the vault, and an unreadable vault says so', async () => {
  const image = blob(10, 10),
    picture = { session: 's1', id: 'f1', assetKey: 'asset:f1' };
  const folder = (entries, permission = 'granted') => ({
    queryPermission: async () => permission,
    getDirectoryHandle: async name => entries[name] ?? missing(),
    getFileHandle: async name => ({ getFile: async () => entries[name] ?? missing() })
  });
  const missing = () => {
    throw Object.assign(Error('gone'), { name: 'NotFoundError' });
  };
  const store = ({ asset = null, known, vault }) => ({
    getAsset: async () => asset,
    get: async key =>
      ({
        [VAULT_IMAGES]: known,
        vault,
        'vault-id': 'v1',
        'session:s1': { id: 's1', savedVaultId: 'v1', savedRoot: 'Course' }
      })[key]
  });
  const known = { 'asset:f1': { vaultId: 'v1', path: 'Course/_attachments/f1.jpg' } },
    vault = folder({ Course: folder({ _attachments: folder({ 'f1.jpg': image }) }) });
  assert.equal(await readPicture(store({ asset: image }), picture), image);
  assert.equal(await readPicture(store({}), picture), null, 'nowhere');
  assert.equal(await readPicture(store({ known, vault }), picture), image);
  assert.equal(await readPicture(store({ known, vault: folder({}) }), picture), null, 'deleted');
  for (const [name, at] of Object.entries({
    'no permission': { known, vault: folder({}, 'prompt') },
    'no vault': { known },
    'another vault': { known: { 'asset:f1': { vaultId: 'v2', path: 'x' } }, vault }
  }))
    await assert.rejects(readPicture(store(at), picture), { code: 'vault' }, name);
});

/* ------------------------------------ The upload ------------------------------------ */

/** A course whose first section is finished: its notes show two pictures. */
const course = () => [
  shown(1, 1, [5, 65]),
  lecture(1, 2),
  { ...lecture(2, 1), result: null, cues: [], left: false }
];
/**
 * The store, the fixture account and a runner whose PDF is its text and how many pictures could be
 * read.
 */
function setup({ fields, sessions = course(), states = ['ACTIVE'], picture } = {}) {
  const saved = settings(fields),
    api = notebookFixture({ states }),
    store = memoryStore({ settings: saved, sessions, structure });
  const context = {
    api,
    store,
    status: [],
    /** The sources a PDF was asked for. */
    drawn: [],
    async change(next) {
      await store.put('settings', settings(next));
    },
    async check() {
      return checkCourse(store, COURSE, {
        settings: await store.get('settings'),
        connected: true,
        now: api.clock.now
      });
    },
    async send(options) {
      return uploadSection(store, COURSE, 1, {
        settings: await store.get('settings'),
        connected: true,
        now: api.clock.now,
        ...options
      });
    },
    async pump() {
      await createUploadRunner({
        store,
        client: api.client,
        async pdf(source) {
          context.drawn.push(source);
          const read = await Promise.all(source.pictures.map(x => context.picture(x))),
            count = read.filter(Boolean).length;
          return { count, blob: new Blob([source.markdown], { type: 'application/pdf' }) };
        },
        googleStatus: async () => ({ connected: true }),
        status: async text => void context.status.push(text),
        now: () => api.clock.now
      }).pump();
      return store.uploads.get(KEY)?.sections['01'];
    },
    picture: picture || (async () => blob(1280, 720))
  };
  return context;
}
const sourcesIn = api => api.all().map(x => [x.displayName, x.mimeType]);
const NAME = '01 Introduction · Node.js: The Complete Guide',
  TEXT = [NAME, 'text/markdown'],
  PDF = [NAME, 'application/pdf'];

test('it is on by default, and settings that say off keep it off', () => {
  assert.equal(DEFAULTS.notebookPictures, true);
  assert.equal(DEFAULTS.notebookUpload, false, 'Nothing goes to Google before upload is turned on');
  const older = structuredClone(DEFAULTS);
  delete older.notebookPictures;
  assert.equal(settingsFrom(older).notebookPictures, true, 'Settings from before it existed');
  assert.equal(settingsFrom({ ...older, notebookPictures: false }).notebookPictures, false);
});

test('turned off, a section goes up as text, and no picture is read', async () => {
  assert.throws(() => settingsFrom({ notebookPictures: 'yes' }), /notebookPictures/);
  const at = setup({
    fields: { notebookPictures: false },
    picture: async () => assert.fail('No picture may be read')
  });
  assert.deepEqual((await at.check()).queued, ['01']);
  const { sources } = at.store.jobsMap.get(uploadJobId(KEY, '01')).payload;
  assert.equal('pictures' in sources[0], false);
  const section = await at.pump();
  assert.equal(section.state, 'active');
  assert.equal('file' in section.sources[0], false);
  assert.deepEqual(sourcesIn(at.api), [TEXT]);
});

test('with it on, a finished section goes up as one PDF with its screenshots', async () => {
  const at = setup();
  await at.check();
  const section = await at.pump();
  assert.deepEqual(sourcesIn(at.api), [PDF]);
  assert.equal(section.state, 'active');
  const [source, ...more] = section.sources,
    [sent] = at.api.all();
  assert.equal(more.length, 0);
  assert.deepEqual(
    [source.part, source.file, source.count, source.state, source.name, source.bytes],
    [1, 'pdf', 2, 'active', sent.name, sent.content.size]
  );
  assert.equal(at.drawn[0].title, NAME);
  assert.equal(await sent.content.text(), at.drawn[0].markdown);
  assert.deepEqual(
    at.drawn[0].pictures.map(x => x.id),
    ['pic-1-1-5', 'pic-1-1-65']
  );
  assert.equal(at.store.jobsMap.size, 0);
  assert.equal(at.status.at(-1), '01 Introduction is in Gemini Notebook.');
  // Nothing more to send, by itself or by hand; a backup keeps the record.
  assert.deepEqual((await at.check()).queued, []);
  assert.equal(await at.send(), 'none');
  const record = at.store.uploads.get(KEY);
  assert.deepEqual(storedUploads(record).sections['01'].sources, section.sources);
});

test('a section whose notes show no screenshot goes up as text, with the setting on too', async () => {
  const at = setup({ sessions: [lecture(1, 1), ...course().slice(1)] });
  await at.check();
  const section = await at.pump();
  assert.deepEqual(sourcesIn(at.api), [TEXT]);
  assert.equal(at.drawn.length, 0);
  assert.equal(section.state, 'active');
  assert.equal(await at.send(), 'none');
});

test('turning it on or off sends nothing by itself; Upload with screenshots replaces the text', async () => {
  const at = setup({ fields: { notebookPictures: false, uploadUpdates: 'auto' } }),
    nothing = { queued: [], batched: [], changed: [], marked: false };
  await at.check();
  await at.pump();
  await at.change({ uploadUpdates: 'auto' });
  assert.deepEqual(await at.check(), nothing);
  const due = async saved => {
    const state = await courseUploads(at.store, COURSE, { settings: saved });
    return picturesDue(state.record.sections['01'], await sourcesOf(state, 1, saved));
  };
  assert.equal(await due(settings()), 2);
  assert.equal(await due(settings({ notebookPictures: false })), 0);
  assert.equal(await at.send(), 'pictures');
  at.api.clock.now += 60_000;
  const section = await at.pump();
  assert.deepEqual(
    at.api.all().map(x => x.mimeType),
    ['text/markdown', 'application/pdf']
  );
  assert.equal(section.state, 'active');
  assert.equal(section.sources.length, 1);
  assert.deepEqual(
    section.old.map(x => [x.displayName, x.reason]),
    [[NAME, 'replaced']]
  );
  assert.equal(await due(settings()), 0);
  assert.equal(await at.send(), 'none');
  // Off again: the PDF has the same notes, so it stays.
  await at.change({ notebookPictures: false, uploadUpdates: 'auto' });
  assert.deepEqual(await at.check(), nothing);
  assert.equal(await at.send(), 'none');
});

test('turned on while a section is on its way as text: the same notes are not sent again', async () => {
  for (const states of [['PROCESSING'], ['ACTIVE']]) {
    // Uploaded by itself, and by hand.
    for (const start of ['check', 'send']) {
      const at = setup({ fields: { notebookPictures: false }, states });
      await at[start]();
      // Processing for longer than one round, or its answer lost: the job waits.
      if (states[0] === 'ACTIVE')
        at.api.lose = (method, path) => method === 'POST' && path.endsWith('/sources');
      await at.pump();
      assert.equal(at.store.jobsMap.get(uploadJobId(KEY, '01')).state, 'queued');
      at.api.lose = null;
      at.api.states = ['ACTIVE'];
      await at.change();
      await at.check();
      at.api.clock.now = at.store.jobsMap.get(uploadJobId(KEY, '01')).nextAt + 60_000;
      await at.pump();
      assert.deepEqual(sourcesIn(at.api), [TEXT], `${states} ${start}`);
      assert.equal(at.drawn.length, 0);
    }
  }
});

test('of a section in parts, only those that are there as text lack their screenshots', () => {
  const sources = [{ part: 1, pictures: [{}, {}] }, { part: 2, pictures: [{}] }, { part: 3 }],
    entry = { sources: [{ part: 1 }, { part: 2, file: 'pdf' }, { part: 3 }] };
  assert.equal(picturesDue(entry, sources), 2);
  assert.equal(picturesDue({ sources: [] }, sources), 3);
  assert.equal(picturesDue(undefined, []), 0);
});

test('an update sends one new PDF and lists the one it replaces to delete', async () => {
  const at = setup();
  await at.check();
  await at.pump();
  at.api.clock.now += 60_000;
  at.store.sessions[0].result.screenshots.pop();
  assert.equal(await at.send(), 'update');
  let section = await at.pump();
  assert.equal(at.api.all().length, 2);
  assert.match(at.api.all()[1].displayName, /^01 Introduction · .* \(updated /);
  assert.deepEqual([section.sources[0].file, section.sources[0].count], ['pdf', 1]);
  assert.deepEqual(
    section.old.map(x => [x.displayName, x.reason]),
    [[NAME, 'replaced']]
  );
  // Notes that show none any more go as text again.
  at.api.clock.now += 60_000;
  at.store.sessions[0].result.screenshots = [];
  assert.equal(await at.send(), 'update');
  section = await at.pump();
  assert.equal(at.api.all()[2].mimeType, 'text/markdown');
  assert.equal('file' in section.sources[0], false);
  assert.deepEqual([section.state, section.old.length], ['active', 2]);
});

test('screenshots that went up as a file of their own are replaced by the PDF', async () => {
  const at = setup({ fields: { notebookPictures: false } });
  await at.check();
  await at.pump();
  const beside = {
    part: 1,
    count: 2,
    hash: 'x',
    bytes: 9,
    displayName: '01 Introduction (screenshots) · Node.js: The Complete Guide',
    name: 'notebooks/nb1/sources/beside',
    state: 'active'
  };
  await at.store.updateUploads(KEY, r => ({
    ...r,
    sections: { ...r.sections, '01': { ...r.sections['01'], pictures: [beside] } }
  }));
  const kept = at.store.uploads.get(KEY);
  assert.deepEqual(storedUploads(kept).sections['01'].pictures, [beside]);
  assert.equal(
    storedUploads({ ...kept, sections: { '01': { ...kept.sections['01'], pictures: 'x' } } }),
    null
  );
  assert.equal(await at.send(), 'none', 'they stay while the setting is off');
  await at.change();
  assert.equal(await at.send(), 'pictures');
  const section = await at.pump();
  assert.deepEqual(section.pictures, []);
  assert.deepEqual(
    section.old.map(x => [x.displayName, x.reason]),
    [
      [NAME, 'replaced'],
      [beside.displayName, 'replaced']
    ]
  );
});

test('such a file is listed with the one it replaced, one a stop left without an id is found, and it goes too when no screenshot is shown', async () => {
  const title = '01 Introduction (screenshots) · Node.js: The Complete Guide',
    older = { name: 'notebooks/nb1/sources/older', displayName: 'Older' };
  for (const shows of [true, false]) {
    const at = setup({ fields: { notebookPictures: false } });
    await at.check();
    await at.pump();
    // Sent, but its answer was lost, so the record has no id for it.
    const [first] = at.api.all(),
      { name } = first,
      lost = { ...first, name: `${name}-lost`, displayName: title };
    at.api.sources.get(at.api.notebooks[0].name).push(lost);
    await at.store.updateUploads(KEY, r => ({
      ...r,
      sections: {
        ...r.sections,
        '01': {
          ...r.sections['01'],
          pictures: [
            {
              part: 1,
              hash: 'x',
              name: '',
              displayName: title,
              state: 'uploading',
              startedAt: Date.parse(first.createTime),
              replaces: older
            }
          ]
        }
      }
    }));
    await at.change();
    if (!shows) at.store.sessions[0].result.screenshots = [];
    await at.send();
    const section = await at.pump();
    assert.deepEqual(section.pictures, []);
    assert.deepEqual(
      section.old.map(x => x.name).toSorted(),
      [name, lost.name, older.name].toSorted()
    );
  }
});

test('an answer lost, or a worker stopped, after the PDF was made: it is found, not sent again', async () => {
  const at = setup();
  await at.check();
  at.api.lose = (method, path) => method === 'POST' && path.endsWith(':upload');
  let section = await at.pump();
  assert.equal(section.sources[0].state, 'uploading');
  at.api.lose = null;
  at.api.clock.now = at.store.jobsMap.get(uploadJobId(KEY, '01')).nextAt;
  section = await at.pump();
  assert.deepEqual(sourcesIn(at.api), [PDF]);
  assert.equal(at.drawn.length, 1);
  assert.deepEqual([section.state, section.sources[0].name], ['active', at.api.all()[0].name]);
});

test('screenshots only in a vault that can’t be read: nothing goes up until Retry', async () => {
  const at = setup({
    picture: async () => {
      throw Object.assign(Error('The vault can’t be read.'), { code: 'vault' });
    }
  });
  await at.check();
  let section = await at.pump();
  assert.deepEqual(sourcesIn(at.api), []);
  assert.equal(section.state, 'failed');
  assert.equal(at.store.jobsMap.get(uploadJobId(KEY, '01')).error, UPLOAD_TEXT.picturesInVault);
  at.picture = async () => blob(20, 10);
  assert.equal(await at.send(), 'upload');
  section = await at.pump();
  assert.deepEqual(sourcesIn(at.api), [PDF]);
  assert.equal(section.state, 'active');
});

test('a PDF that can’t be made: the section says so, and goes up as text with the setting off', async () => {
  const at = setup({
    picture: async () => {
      throw Error('No room for the page.');
    }
  });
  await at.check();
  let section = await at.pump();
  for (let tries = 0; at.store.jobsMap.get(uploadJobId(KEY, '01')).state === 'queued'; tries++) {
    assert.ok(tries < 10, 'it gives up');
    at.api.clock.now = at.store.jobsMap.get(uploadJobId(KEY, '01')).nextAt;
    section = await at.pump();
  }
  assert.equal(section.state, 'failed');
  assert.match(
    at.store.jobsMap.get(uploadJobId(KEY, '01')).error,
    /could not make this section’s PDF/
  );
  assert.deepEqual(sourcesIn(at.api), []);
  await at.change({ notebookPictures: false });
  await at.send();
  section = await at.pump();
  assert.deepEqual(sourcesIn(at.api), [TEXT]);
  assert.equal(section.state, 'active');
});

test('screenshots that are nowhere any more: the PDF goes without them, once', async () => {
  const at = setup({ picture: async () => null });
  await at.check();
  const section = await at.pump();
  assert.deepEqual(sourcesIn(at.api), [PDF]);
  assert.deepEqual([section.state, section.sources[0].count], ['active', 0]);
  assert.equal(await at.send(), 'none');
});

test('turned off while a section waits: it goes up as text', async () => {
  const at = setup();
  await at.check();
  await at.change({ notebookPictures: false });
  const section = await at.pump();
  assert.deepEqual(sourcesIn(at.api), [TEXT]);
  assert.equal(section.state, 'active');
});

test('Google’s refusals of a PDF are told as those of a text', async () => {
  const at = setup();
  await at.check();
  at.api.fail = (method, path) =>
    path.endsWith(':upload') ? googleError(429, 'RESOURCE_EXHAUSTED', 'Slow down.') : null;
  await at.pump();
  assert.equal(at.store.jobsMap.get(uploadJobId(KEY, '01')).state, 'queued', 'it waits');
  at.api.fail = null;
  at.api.clock.now += 60_000;
  assert.equal((await at.pump()).state, 'active');
  assert.deepEqual(sourcesIn(at.api), [PDF]);
});

test('the client: a renewed sign-in sends the file again, a wrong answer or a huge file fails', async () => {
  const seen = [];
  let answers;
  const client = createNotebookClient({
    getToken: async ({ renew }) => (renew ? 'new' : 'old'),
    fetchImpl: async (url, init) => {
      seen.push([url, init.headers.Authorization, init.body.size]);
      return answers.shift();
    }
  });
  const ok = body => new Response(JSON.stringify(body)),
    file = { displayName: 'Name “ü”', blob: blob(10, 10) };
  answers = [googleError(401, 'UNAUTHENTICATED', 'Expired'), ok({ source: { name: 'n/s/1' } })];
  assert.deepEqual(await client.uploadSource('notebooks/nb1', file), { name: 'n/s/1' });
  assert.equal(
    seen[0][0],
    'https://notebook.googleapis.com/upload/v1/notebooks/nb1/sources:upload?uploadType=multipart'
  );
  assert.deepEqual(
    seen.map(x => x[1]),
    ['Bearer old', 'Bearer new']
  );
  assert.equal(seen[0][2], seen[1][2]);
  answers = [ok({})];
  await assert.rejects(client.uploadSource('notebooks/nb1', file), { code: 'unreadable' });
  await assert.rejects(
    client.uploadSource('notebooks/nb1', { displayName: 'x', blob: { size: 210 * 1024 * 1024 } }),
    { code: 'too-large' }
  );
});

/* ------------------------------ A section with many ------------------------------ */

/** A lecture with this many screenshots, ten to a part of its notes. */
const long = (place, n) => {
  const base = shown(1, place, [...Array(n).keys()]),
    { result } = base;
  result.sections = Array.from({ length: Math.ceil(n / 10) }, (_, i) => ({
    ...result.sections[0],
    id: `s${i}`,
    seconds: i * 10
  }));
  result.screenshots.forEach((image, i) => (image.sectionId = `s${Math.floor(i / 10)}`));
  return base;
};
/** Lectures of the first section with this many screenshots each, and one in the next section. */
const heavy = (...counts) => [
  ...counts.map((n, i) => long(i + 1, n)),
  { ...lecture(2, 1), result: null, cues: [], left: false }
];
const partsOf = async (lectures, fields, saved = settings(fields)) => {
  const store = memoryStore({ settings: settings(fields), sessions: lectures, structure });
  return sourcesOf(await courseUploads(store, COURSE, { settings: settings(fields) }), 1, saved);
};

test('500 screenshots go up as one source; more are split between lectures', async () => {
  const [one, ...more] = await partsOf(heavy(250, 250));
  assert.equal(more.length, 0);
  assert.equal(one.pictures.length, 500);
  assert.equal('whole' in one, false);

  const two = await partsOf(heavy(400, 300));
  assert.deepEqual(
    two.map(x => [x.part, x.lectures, x.pictures.length]),
    [
      [1, ['lec-1-1'], 400],
      [2, ['lec-1-2'], 300]
    ]
  );
  for (const [i, x] of two.entries()) {
    assert.ok(x.pictures.every(picture => picture.session === x.lectures[0]));
    // Every screenshot of a part has its line there, and no other lecture's is.
    const lines = x.markdown.split('\n').filter(line => line.startsWith('[Image at '));
    assert.deepEqual(
      lines,
      x.pictures.map(picture => picture.line)
    );
    assert.ok(x.markdown.includes(`What lecture 1.${i + 1} teaches.`));
    assert.ok(!x.markdown.includes(`What lecture 1.${2 - i} teaches.`));
  }

  // A lecture is never split.
  assert.deepEqual(
    (await partsOf(heavy(700))).map(x => x.pictures.length),
    [700]
  );
  assert.deepEqual(
    (await partsOf(heavy(20, 700, 30))).map(x => x.pictures.length),
    [20, 700, 30]
  );
});

test('the setting alone never changes the parts, and the vault’s files are not split', async () => {
  const lectures = heavy(400, 300),
    [on, off] = [await partsOf(lectures), await partsOf(lectures, { notebookPictures: false })];
  assert.deepEqual(
    off.map(x => x.hash),
    on.map(x => x.hash)
  );
  assert.ok(off.every(x => !('pictures' in x)));
  const inVault = await partsOf(lectures, {}, null);
  assert.equal(inVault.length, 1);
  assert.deepEqual(
    on[0].whole.map(x => x.hash),
    inVault.map(x => x.hash)
  );
});

test('a section in two parts goes up as two PDFs, each once', async () => {
  const at = setup({ sessions: heavy(400, 300) });
  assert.deepEqual((await at.check()).queued, ['01']);
  assert.ok(
    at.store.jobsMap.get(uploadJobId(KEY, '01')).payload.sources.every(x => !('whole' in x)),
    'The task holds each lecture’s notes once'
  );
  const section = await at.pump();
  assert.deepEqual(
    section.sources.map(x => [x.part, x.file, x.count, x.state]),
    [
      [1, 'pdf', 400, 'active'],
      [2, 'pdf', 300, 'active']
    ]
  );
  assert.deepEqual(
    at.api.all().map(x => x.displayName),
    [
      '01 Introduction (part 1) · Node.js: The Complete Guide',
      '01 Introduction (part 2) · Node.js: The Complete Guide'
    ]
  );
  assert.equal(await at.send(), 'none');
  assert.deepEqual((await at.check()).queued, []);
});

test('a large section that is there whole has not changed, and is not sent again', async () => {
  const at = setup({ sessions: heavy(400, 300), fields: { uploadUpdates: 'auto' } });
  // As it was sent before its screenshots were counted.
  const [whole] = await partsOf(heavy(400, 300), {}, null);
  await queueUpload(
    at.store,
    COURSE,
    { number: '01', name: 'Introduction', title: '01 Introduction' },
    [{ ...whole, part: 1 }]
  );
  await at.pump();
  for (const file of ['pdf', undefined]) {
    await at.store.updateUploads(KEY, record => {
      record.sections['01'].sources[0].file = file;
      return record;
    });
    assert.deepEqual(await at.check(), { queued: [], batched: [], changed: [], marked: false });
  }
  const state = await courseUploads(at.store, COURSE, { settings: settings() }),
    entry = state.record.sections['01'],
    sources = await sourcesOf(state, 1, settings());
  assert.equal(sameSources(entry, sources), true);
  assert.equal(picturesDue(entry, sources), 700, 'There as text: its screenshots can be sent');
  assert.equal(
    picturesDue({ ...entry, sources: [{ ...entry.sources[0], file: 'pdf' }] }, sources),
    0
  );
  // One real change, and it goes up in its two parts, the old source listed to delete.
  const changed = heavy(400, 300);
  changed[0].result.summary = 'Another summary.';
  at.store.sessions.splice(0, 1, changed[0]);
  assert.equal(await at.send(), 'update');
  at.api.clock.now += 60_000;
  const section = await at.pump();
  assert.deepEqual(
    section.sources.map(x => [x.part, x.count]),
    [
      [1, 400],
      [2, 300]
    ]
  );
  assert.deepEqual(
    section.old.map(x => x.reason),
    ['replaced']
  );
});

test('a section refused for its size as one file goes up in parts with Retry', async () => {
  const at = setup({ sessions: heavy(400, 300) }),
    [whole] = await partsOf(heavy(400, 300), {}, null);
  await at.store.updateUploads(KEY, () => ({
    ...newRecord(COURSE),
    sections: {
      '01': {
        number: '01',
        title: '01 Introduction',
        state: 'failed',
        error: 'This section’s PDF is too large.',
        uploadedAt: null,
        sources: [
          {
            part: 1,
            file: 'pdf',
            hash: whole.hash,
            displayName: NAME,
            name: '',
            state: 'uploading'
          }
        ],
        old: []
      }
    }
  }));
  assert.deepEqual((await at.check()).queued, [], 'It waits for Retry');
  assert.equal(await at.send(), 'upload');
  const section = await at.pump();
  assert.equal(section.state, 'active');
  assert.equal(section.error, '');
  assert.deepEqual(
    section.sources.map(x => [x.part, x.count, x.state]),
    [
      [1, 400, 'active'],
      [2, 300, 'active']
    ]
  );
  assert.deepEqual(section.old, [], 'Nothing was there to delete');
});

/* ------------------------------------ Upload again ------------------------------------ */

const again = { again: true };
/** A section that went up, a minute ago, by the fixture account's clock. */
async function sent(options) {
  const at = setup({ fields: { uploadUpdates: 'auto' }, ...options });
  await at.check();
  await at.pump();
  at.api.clock.now += 60_000;
  return at;
}
const names = api => api.all().map(x => x.displayName);
const NOTHING = { queued: [], batched: [], changed: [], marked: false };

test('Upload again sends the same notes once, as a new source, and lists the old one to delete', async () => {
  for (const [sessions, mimeType] of [
    [course(), 'application/pdf'],
    [[lecture(1, 1), ...course().slice(1)], 'text/markdown']
  ]) {
    const at = await sent({ sessions });
    assert.equal(await at.send(), 'none', 'Nothing else sends them');
    assert.equal(await at.send(again), 'again');
    const section = await at.pump(),
      [first, second, ...more] = at.api.all();
    assert.equal(more.length, 0);
    assert.deepEqual([first.mimeType, second.mimeType], [mimeType, mimeType]);
    assert.notEqual(second.displayName, first.displayName, 'The two can be told apart');
    assert.equal(section.state, 'active');
    assert.deepEqual(
      section.sources.map(x => x.name),
      [second.name]
    );
    assert.deepEqual(
      section.old.map(x => [x.name, x.reason]),
      [[first.name, 'replaced']]
    );
    // It was for that one time.
    assert.equal(at.store.jobsMap.size, 0);
    at.api.clock.now += 86_400_000;
    assert.deepEqual(await at.check(), NOTHING);
    assert.equal(await at.send(), 'none');
    await at.pump();
    assert.equal(at.api.all().length, 2);
  }
});

test('Upload again, chosen twice or with an automatic check while it waits: still one new source', async () => {
  const at = await sent();
  await at.send(again);
  await at.send(again);
  await at.check();
  assert.equal(at.store.jobsMap.size, 1);
  await at.pump();
  assert.equal(at.api.all().length, 2);
  // A note changed while it waited: the new source has the change, and nothing follows it.
  const next = await sent();
  await next.send(again);
  next.store.sessions[0].result.summary = 'Another summary.';
  await next.check();
  const section = await next.pump();
  assert.equal(next.api.all().length, 2);
  assert.match(await next.api.all()[1].content.text(), /Another summary\./);
  assert.equal(section.old.length, 1);
  next.api.clock.now += 86_400_000;
  assert.deepEqual(await next.check(), NOTHING);
});

test('Upload again of a section in parts, refused halfway: Retry sends only what is missing', async () => {
  const at = await sent({ sessions: heavy(400, 300) }),
    before = names(at.api);
  await at.send(again);
  let uploads = 0;
  at.api.fail = (method, path) =>
    method === 'POST' && path.endsWith(':upload') && ++uploads === 2
      ? googleError(400, 'INVALID_ARGUMENT', 'Fixture refusal.')
      : null;
  let section = await at.pump();
  assert.equal(section.state, 'failed');
  assert.equal(names(at.api).length, 3);
  at.api.fail = null;
  at.api.clock.now += 60_000;
  assert.deepEqual((await at.check()).queued, [], 'It waits for Retry');
  assert.equal(await at.send(), 'update');
  section = await at.pump();
  assert.equal(section.state, 'active');
  assert.equal(names(at.api).length, 4, 'Two parts, twice');
  assert.deepEqual(section.old.map(x => x.displayName).toSorted(), before.toSorted());
  assert.deepEqual(
    section.sources.map(x => x.name),
    at.api
      .all()
      .slice(2)
      .map(x => x.name)
  );
  assert.equal(await at.send(), 'none');
});

test('Upload again after a lost answer: the source it made is found, even with the clock set back', async () => {
  const at = await sent({ sessions: heavy(400, 300) });
  await at.send(again);
  let uploads = 0;
  at.api.lose = (method, path) => method === 'POST' && path.endsWith(':upload') && ++uploads === 2;
  await at.pump();
  assert.equal(names(at.api).length, 4, 'Google has both, and Lectrail doesn’t know the second');
  at.api.lose = null;
  at.api.clock.now = at.store.jobsMap.get(uploadJobId(KEY, '01')).nextAt;
  const section = await at.pump();
  assert.equal(names(at.api).length, 4);
  assert.deepEqual([section.state, section.sources.length, section.old.length], ['active', 2, 2]);
  // The computer's clock goes back an hour after the request, and the last part is still processing.
  const next = await sent({ sessions: heavy(400, 300) });
  await next.send(again);
  next.api.clock.now -= 3_600_000;
  uploads = 0;
  next.api.fail = (method, path) =>
    method === 'POST' && path.endsWith(':upload') && ++uploads === 2
      ? googleError(400, 'INVALID_ARGUMENT', 'Fixture refusal.')
      : null;
  await next.pump();
  next.api.fail = null;
  await next.send();
  await next.pump();
  assert.equal(names(next.api).length, 4, 'The first part isn’t sent a second time');
});

test('Upload again of a section that is there whole: it goes up in its parts', async () => {
  const at = setup({ sessions: heavy(400, 300) }),
    [whole] = await partsOf(heavy(400, 300), {}, null);
  await queueUpload(
    at.store,
    COURSE,
    { number: '01', name: 'Introduction', title: '01 Introduction' },
    [{ ...whole, part: 1 }]
  );
  await at.pump();
  await at.store.updateUploads(KEY, record => {
    record.sections['01'].sources[0].file = 'pdf';
    return record;
  });
  at.api.clock.now += 60_000;
  assert.equal(await at.send(), 'none');
  assert.equal(await at.send(again), 'again');
  const section = await at.pump();
  assert.deepEqual(
    section.sources.map(x => [x.part, x.file, x.count, x.state]),
    [
      [1, 'pdf', 400, 'active'],
      [2, 'pdf', 300, 'active']
    ]
  );
  assert.equal(section.old.length, 1);
  assert.equal(at.api.all().length, 3);
});

test('Upload again never goes first: a new, changed or text-only section goes up as it always does', async () => {
  const at = setup();
  assert.equal(await at.send(again), 'upload');
  await at.pump();
  at.store.sessions[0].result.summary = 'Another summary.';
  assert.equal(await at.send(again), 'update');
  assert.equal('resend' in at.store.jobsMap.get(uploadJobId(KEY, '01')).payload, false);
  const text = setup({ fields: { notebookPictures: false } });
  await text.check();
  await text.pump();
  await text.change({});
  assert.equal(await text.send(again), 'pictures');
});

/* --------------------------------- The last resort --------------------------------- */

/** A copy whose size follows its width and quality, as a JPEG's roughly does. */
const copies = log => async (file, widest, quality) => {
  log.push([file.name, widest, quality]);
  return {
    blob: { size: Math.round(file.size * (widest / 1920) ** 2 * quality) },
    size: { width: widest, height: Math.round((widest * 9) / 16), colors: 3 }
  };
};
const files = (n, size) =>
  Array.from({ length: n }, (_, i) => ({
    blob: { name: `file ${i}`, size },
    size: { width: 1920, height: 1080, colors: 3 }
  }));

test('screenshots that fit are left as they are', async () => {
  const pictures = files(10, 100),
    before = structuredClone(pictures),
    log = [];
  await shrinkToFit(pictures, 1000, { copy: copies(log) });
  assert.deepEqual(pictures, before);
  assert.deepEqual(log, []);
});

test('screenshots over the limit get smaller step by step, always from the file itself', async () => {
  const pictures = files(10, 100),
    log = [];
  await shrinkToFit(pictures, 200, { copy: copies(log) });
  assert.ok(pictures.reduce((sum, x) => sum + x.blob.size, 0) <= 200);
  assert.deepEqual(
    pictures.map(x => x.size.width),
    Array(10).fill(1024)
  );
  assert.ok(
    log.every(([name]) => /^file \d$/.test(name)),
    'Never a copy of a copy'
  );
  assert.deepEqual(
    [...new Set(log.map(x => `${x[1]} ${x[2]}`))],
    ['1280 0.75', '1280 0.6', '1024 0.6']
  );
});

test('the drawn lines of the pages leave less room for the screenshots', () => {
  const page = (...sizes) => ({ stamps: sizes.map(size => ({ shape: { size } })) });
  assert.equal(roomFor([page(), page()]), MOST_BYTES);
  assert.equal(roomFor([page(40, 60), page(), page(1000)]), MOST_BYTES - 1100);
});

test('a copy that would be larger is not used', async () => {
  const pictures = files(2, 100),
    larger = async () => ({ blob: { size: 500 }, size: { width: 1, height: 1, colors: 3 } });
  await shrinkToFit(pictures, 10, { copy: larger });
  assert.deepEqual(pictures, files(2, 100));
});

/**
 * @file Database version 4: the Gemini Notebook upload ledger is a new store,
 * `uploads`. Opening a version 3 database keeps every store and record it had and adds only the
 * new store; the ledger's read-modify-write is one transaction, like the job queue's.
 */
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeIdb, opened, stores } from '../support/fake-idb.mjs';

// A version 3 database as a learner has it: a lesson, a screenshot, a queued job and a usage row.
const existing = {
  records: {
    rows: [
      ['session:lesson-1', { id: 'lesson-1', lesson: 'Middleware', result: { summary: 'Kept.' } }],
      ['session-index', [{ id: 'lesson-1', lesson: 'Middleware' }]],
      ['settings', { schemaVersion: 6, noteMode: 'realtime' }]
    ]
  },
  assets: { rows: [['lesson-1:frame-1', { size: 3 }]] },
  jobs: { keyPath: 'id', rows: [['save:lesson-1', { id: 'save:lesson-1', kind: 'save' }]] },
  ledger: { keyPath: 'id', rows: [[1, { id: 1, at: 1000, provider: 'claude', cost: 0.01 }]] }
};
const snapshot = () =>
  Object.fromEntries(
    Object.keys(existing).map(name => [name, structuredClone([...stores.get(name).rows])])
  );
const before3 = Object.fromEntries(
  Object.entries(existing).map(([name, { rows }]) => [name, structuredClone(rows)])
);

before(async () => {
  installFakeIdb({ existing });
  const db = await import('../../extension/library/db.js');
  await db.allUploads(); // waits for the database to open
});

test('version 4 adds the uploads store and keeps every store and record of version 3', () => {
  assert.equal(opened.version, 4);
  assert.deepEqual(opened.created, ['uploads']);
  assert.deepEqual(
    [...stores.keys()].sort(),
    ['assets', 'jobs', 'ledger', 'records', 'uploads'],
    'every store of version 3 is still there'
  );
  assert.deepEqual(snapshot(), before3, 'no record of version 3 changed');
  assert.equal(stores.get('uploads').keyPath, 'id');
  assert.equal(stores.get('uploads').rows.size, 0);
});

test('the lessons, jobs and usage rows of version 3 still read through db.js', async () => {
  const db = await import('../../extension/library/db.js');
  assert.equal((await db.get('session:lesson-1', false)).result.summary, 'Kept.');
  assert.deepEqual(
    (await db.jobs()).map(j => j.id),
    ['save:lesson-1']
  );
});

test('updateUploads reads and writes a course record in one transaction', async () => {
  const db = await import('../../extension/library/db.js');
  assert.equal(await db.getUploads('udemy:node-guide'), undefined);
  const made = await db.updateUploads('udemy:node-guide', current => {
    assert.equal(current, undefined);
    return { platform: 'udemy', courseId: 'node-guide', sections: {} };
  });
  assert.equal(made.platform, 'udemy');
  assert.deepEqual(await db.getUploads('udemy:node-guide'), {
    id: 'udemy:node-guide',
    platform: 'udemy',
    courseId: 'node-guide',
    sections: {}
  });
  // undefined leaves it alone; a thrown error writes nothing.
  await db.updateUploads('udemy:node-guide', () => undefined);
  await assert.rejects(
    db.updateUploads('udemy:node-guide', () => {
      throw Error('refused');
    }),
    /refused/
  );
  assert.equal((await db.getUploads('udemy:node-guide')).courseId, 'node-guide');
  assert.equal((await db.allUploads()).length, 1);
  await db.updateUploads('udemy:node-guide', () => null);
  assert.equal(await db.getUploads('udemy:node-guide'), undefined);
});

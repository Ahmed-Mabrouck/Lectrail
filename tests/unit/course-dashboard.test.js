/**
 * @file The Courses view data (course-dashboard.js): lectures noted, sections uploaded and AI spend
 * per course.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cardLines,
  courseDashboard,
  courseSpend,
  obsidianLink,
  usd
} from '../../extension/library/course-dashboard.js';
import { uploadJobId } from '../../extension/notebook/uploads.js';

const entry = (id, over = {}) => ({
  id,
  course: 'Node.js',
  courseId: '42',
  platform: 'udemy',
  lessonId: id,
  lesson: 'Lecture ' + id,
  updated: '2026-12-01T10:00:00Z',
  subject: 'Programming',
  result: true,
  personal: false,
  ...over
});
const structure = {
  sections: [
    { number: 1, title: 'Intro', count: 3, lectures: [] },
    { number: 2, title: 'Middleware', count: 4, lectures: [] }
  ]
};
const row = (provider, cost, over = {}) => ({
  at: 1,
  provider,
  cost,
  priced: true,
  courseId: '42',
  course: 'Node.js',
  ...over
});

test('a course shows lectures noted out of known, its category and the latest lecture to open', () => {
  const [course] = courseDashboard({
    index: [
      entry('a'),
      entry('b', { updated: '2026-12-03T10:00:00Z' }),
      entry('c', { result: false, updated: '2026-12-05T10:00:00Z' })
    ],
    structures: { 'udemy:42': structure }
  });
  assert.equal(course.title, 'Node.js');
  assert.equal(course.category, 'Programming');
  assert.deepEqual(course.lectures, { noted: 2, known: 7 });
  assert.equal(course.openId, 'b', 'the latest lecture with notes');
  assert.equal(course.upload, null, 'upload is off');
});

test('known is never fewer than noted, an imported outline wins, and no structure counts what is noted', () => {
  const index = [entry('a'), entry('b'), entry('c')];
  assert.equal(courseDashboard({ index })[0].lectures.known, 3);
  assert.equal(
    courseDashboard({
      index,
      structures: { 'udemy:42': structure },
      outlines: { 'udemy:42': { source: 'imported', items: [{ title: 'x' }, { title: 'y' }] } }
    })[0].lectures.known,
    3
  );
});

test('a lecture saved twice counts once, a deleted one not at all, and a note of your own counts', () => {
  const [course] = courseDashboard({
    index: [
      entry('a'),
      entry('a'),
      entry('b', { deletedAt: 'x' }),
      entry('c', { result: false, personal: true, lessonId: 'c' })
    ]
  });
  assert.equal(course.lectures.noted, 2);
});

test('courses are separate by platform and id, latest activity first', () => {
  const list = courseDashboard({
    index: [
      entry('a'),
      entry('b', { courseId: '7', course: 'Go', updated: '2026-12-09T10:00:00Z', subject: '' })
    ]
  });
  assert.deepEqual(
    list.map(c => [c.title, c.category]),
    [
      ['Go', 'Unsorted'],
      ['Node.js', 'Programming']
    ]
  );
});

test('sections uploaded and their states show only when upload is on', () => {
  const record = {
    id: 'udemy:42',
    notebook: { url: 'https://notebook.google.com/x' },
    sections: {
      '01': { title: '01 Intro', state: 'active' },
      '02': { title: '02 Middleware', state: 'changed' },
      '03': { title: '03 More', state: '' }
    }
  };
  const input = {
    index: [entry('a')],
    structures: { 'udemy:42': structure },
    uploads: { 'udemy:42': record }
  };
  assert.equal(courseDashboard(input)[0].upload, null);
  const { upload } = courseDashboard({ ...input, uploadOn: true })[0];
  assert.equal(upload.uploaded, 1);
  assert.equal(upload.known, 3);
  assert.deepEqual(
    upload.sections.map(s => [s.number, s.state, s.word]),
    [
      ['01', 'active', 'active'],
      ['02', 'changed', 'changed since upload']
    ]
  );
  assert.equal(upload.notebookUrl, 'https://notebook.google.com/x');
  assert.equal(courseDashboard({ index: [entry('a')], uploadOn: true })[0].upload.uploaded, 0);
});

test('a section that did not reach Gemini Notebook says why, and one without a task has stopped', () => {
  const uploads = {
    'udemy:42': {
      id: 'udemy:42',
      sections: {
        '01': { title: '01 Intro', state: 'failed', error: 'The file is too large.' },
        '02': { title: '02 Middleware', state: 'processing' },
        '03': { title: '03 More', state: 'uploading', error: 'An earlier try.' },
        '04': { title: '04 Last', state: 'active', error: 'An earlier try.' }
      }
    }
  };
  const [course] = courseDashboard({
    index: [entry('a')],
    uploads,
    jobs: [{ id: uploadJobId('udemy:42', '03') }],
    uploadOn: true
  });
  assert.deepEqual(
    course.upload.sections.map(x => [x.number, x.state, x.error]),
    [
      ['01', 'failed', 'The file is too large.'],
      ['02', 'stopped', ''],
      ['03', 'uploading', ''],
      ['04', 'active', '']
    ]
  );
  assert.equal(course.courseId, '42', 'Retry needs the course');
});

test('spend adds a course’s ledger rows per provider, highest first', () => {
  const rows = [
    row('claude', 0.5),
    row('openai', 0.75),
    row('claude', 0.25, { priced: false }),
    row('claude', 9, { courseId: '99', course: 'Other' }),
    row('claude', 1, { courseId: '', course: 'Node.js' })
  ];
  const spend = courseSpend(rows, { courseId: '42', title: 'Node.js' });
  assert.equal(spend.total, 2.5);
  assert.equal(spend.calls, 4);
  assert.equal(spend.unpriced, 1);
  assert.deepEqual(
    spend.providers.map(p => [p.provider, p.cost]),
    [
      ['claude', 1.75],
      ['openai', 0.75]
    ]
  );
  assert.equal(courseSpend([], { courseId: '1', title: 'x' }).calls, 0);
});

test('the _Course.md path comes from where the latest note was saved', () => {
  const input = { index: [entry('a')] };
  assert.equal(courseDashboard(input)[0].indexPath, '');
  const [course] = courseDashboard({
    ...input,
    saved: { 'udemy:42': { root: 'Courses/Programming/Node.js', vaultId: 'v1' } }
  });
  assert.equal(course.indexPath, 'Courses/Programming/Node.js/_Course.md');
  assert.equal(course.vaultId, 'v1');
});

test('the Obsidian link names the vault and the file without .md, and is empty when unknown', () => {
  assert.equal(
    obsidianLink('My Vault', 'Courses/A B/_Course.md'),
    'obsidian://open?vault=My%20Vault&file=Courses%2FA%20B%2F_Course'
  );
  assert.equal(obsidianLink('', 'x/_Course.md'), '');
  assert.equal(obsidianLink('V', ''), '');
});

test('money shows in dollars, small amounts as under a cent', () => {
  assert.equal(usd(0), '$0.00');
  assert.equal(usd(0.004), '< $0.01');
  assert.equal(usd(12.345), '$12.35');
});

test('the card lines name spend per provider and leave upload out when it is off', () => {
  const base = courseDashboard({
    index: [entry('a')],
    ledger: [row('claude', 0.5), row('openai', 0.25)]
  })[0];
  const lines = cardLines(base);
  assert.deepEqual(
    lines.map(l => l.label),
    ['Lectures noted', 'AI spend']
  );
  assert.equal(lines[1].value, '$0.75 · Claude $0.50 · OpenAI $0.25');
  const none = cardLines(courseDashboard({ index: [entry('a')], uploadOn: true })[0]);
  assert.deepEqual(
    none.map(l => l.label),
    ['Lectures noted', 'Sections uploaded', 'AI spend']
  );
  assert.equal(none[2].value, 'None yet');
});

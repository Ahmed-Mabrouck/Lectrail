/**
 * @file Whether a course page can't be read (page-check.js), checked against the recorded fixture
 * pages.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pageUnreadable } from '../../extension/ui/page-check.js';

const pages = JSON.parse(
  await readFile(new URL('../fixtures/pages/samples.json', import.meta.url), 'utf8')
);

test('no recorded course page counts as changed', () => {
  for (const [name, sample] of Object.entries(pages))
    assert.equal(pageUnreadable(sample), false, name);
});

test('a course page that names neither the course nor the lecture does, on every site', () => {
  const page = { video: true, courseId: 'node-guide', course: 'node-guide', lesson: '' };
  for (const platform of ['udemy', 'coursera', 'linkedin', 'youtube']) {
    assert.equal(pageUnreadable({ ...page, platform }), true, platform);
    assert.equal(pageUnreadable({ ...page, platform, course: 'My course' }), true, platform);
    assert.equal(
      pageUnreadable({ ...page, platform, lesson: 'Page title', lessonProvisional: true }),
      true
    );
  }
});

test('one of the two names, no video or another site is no reason', () => {
  const page = { video: true, platform: 'udemy', courseId: 'x', course: 'x', lesson: '' };
  assert.equal(pageUnreadable(page), true);
  assert.equal(pageUnreadable({ ...page, course: 'Node.js' }), false, 'the sidebar is hidden');
  assert.equal(pageUnreadable({ ...page, lesson: 'Intro', lessonProvisional: false }), false);
  assert.equal(pageUnreadable({ ...page, video: false }), false);
  assert.equal(pageUnreadable({ ...page, platform: 'web' }), false);
  assert.equal(pageUnreadable({ ...page, platform: 'local' }), false);
  assert.equal(pageUnreadable(null), false);
});

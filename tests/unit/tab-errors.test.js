/**
 * @file What the study window says when Chrome can't read a lesson's tab (tab-errors.js): never
 * Chrome's own words, and no other message changed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { BETWEEN_PAGES, tabMessage } from '../../extension/shared/tab-errors.js';

test('a closed tab, a page Lectrail may not read and one that failed each get plain words', () => {
  // As Chrome writes them.
  for (const [chrome, ours] of [
    ['No tab with id: 251867578', /^The connected tab is closed\. Open its page again/],
    ['No tab with id: 251867578.', /^The connected tab is closed\./],
    [
      'Cannot access contents of the page. Extension manifest must request permission to access the respective host.',
      /^Lectrail cannot read the page in that tab\./
    ],
    [
      'Cannot access contents of url "https://example.com/". Extension manifest must request permission to access this host.',
      /^Lectrail cannot read the page in that tab\./
    ],
    ['Cannot access a chrome:// URL', /^Lectrail cannot read the page in that tab\./],
    ['The extensions gallery cannot be scripted.', /^Lectrail cannot read the page in that tab\./],
    ['Frame with ID 0 is showing error page', /^The page in that tab has not loaded\./],
    ['The frame was removed.', /^The page in that tab has not loaded\./]
  ]) {
    assert.match(tabMessage(chrome), ours, chrome);
    assert.doesNotMatch(tabMessage(chrome), /\d|chrome:|manifest|frame/i, chrome);
  }
});

test('every other message stays as it is', () => {
  for (const message of [
    'Reload the lesson page, then reconnect Lectrail.',
    'Claude returned HTTP 401: invalid x-api-key',
    'Google cannot access contents of this notebook.',
    'A key frame was removed from the notes.',
    ''
  ])
    assert.equal(tabMessage(message), message);
  assert.equal(tabMessage(undefined), '');
});

test('the service worker answers with them, and shows them on its toolbar icon', async () => {
  const worker = await readFile(
    new URL('../../extension/background/background.js', import.meta.url),
    'utf8'
  );
  assert.match(worker, /error => reply\(\{ error: tabMessage\(error\.message\) \}\)/);
  assert.match(
    worker,
    /needs attention, \{message\}', \{ message: tabMessage\(error\.message\) \}/
  );
  assert.equal(BETWEEN_PAGES.test('Frame with ID 0 is not ready'), true);
});

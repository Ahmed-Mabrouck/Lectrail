/**
 * @file The line that says Lectrail was updated (whats-new.js): when it shows and where it links.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SHOWN_MS,
  WHATS_NEW,
  WHATS_NEW_PAGE,
  updateRecord,
  whatsNewDue
} from '../../extension/ui/whats-new.js';

// db.js opens IndexedDB when imported; the stub never opens a database.
globalThis.indexedDB ??= { open: () => ({}) };
const { portableKey } = await import('../../extension/library/backup.js');
const at = Date.parse('2026-12-22T09:00:00Z');

test('an update to another version is noted; nothing else is', () => {
  assert.deepEqual(updateRecord({ reason: 'update', previousVersion: '0.7.0' }, '1.0.0', at), {
    from: '0.7.0',
    to: '1.0.0',
    at
  });
  for (const details of [
    { reason: 'install' },
    { reason: 'chrome_update' },
    { reason: 'shared_module_update', previousVersion: '0.7.0' },
    // The same version loaded again, as an unpacked extension is.
    { reason: 'update', previousVersion: '1.0.0' },
    { reason: 'update' },
    undefined
  ])
    assert.equal(updateRecord(details, '1.0.0', at), null, JSON.stringify(details));
});

test('the line shows once: until it is dismissed, or a day after it was first shown', () => {
  const record = { from: '0.7.0', to: '1.0.0', at };
  assert.equal(whatsNewDue(undefined, at), false);
  // An update noted while the window stayed closed for a month still shows.
  assert.equal(whatsNewDue(record, at + 30 * SHOWN_MS), true);
  assert.equal(whatsNewDue({ ...record, shownAt: at }, at + SHOWN_MS - 1), true);
  assert.equal(whatsNewDue({ ...record, shownAt: at }, at + SHOWN_MS), false);
  assert.equal(whatsNewDue({ ...record, dismissed: true }, at), false);
  assert.equal(portableKey(WHATS_NEW), false);
});

test('the line’s link is the guide’s section with the list', () => {
  const [page, id] = WHATS_NEW_PAGE.split('#');
  const guide = readFileSync(new URL(`../../extension/${page}`, import.meta.url), 'utf8');
  assert.match(guide, new RegExp(`<h2 id="${id}">17\\. What’s new</h2>`));
});

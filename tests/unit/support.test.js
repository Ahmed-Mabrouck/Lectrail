/**
 * @file The "Support Lectrail" link (support.js): hidden until its address is set, and only ever a
 * GitHub Sponsors page.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SUPPORT_URL, showSupport } from '../../extension/ui/support.js';

test('the support link is hidden without an address and opens a GitHub Sponsors page with one', () => {
  const link = { hidden: true };
  showSupport(link, '');
  assert.deepEqual(link, { hidden: true });
  showSupport(link, 'https://github.com/sponsors/example');
  assert.deepEqual(link, { hidden: false, href: 'https://github.com/sponsors/example' });
  if (SUPPORT_URL) assert.match(SUPPORT_URL, /^https:\/\/github\.com\/sponsors\/[\w-]+$/);
  const page = readFileSync(new URL('../../extension/workbench.html', import.meta.url), 'utf8');
  assert.equal(page.match(/Support Lectrail/g).length, 1, 'one link, in one place');
  assert.match(page, /<a id="supportLink"[^>]*rel="noopener"[^>]*hidden>/);
});

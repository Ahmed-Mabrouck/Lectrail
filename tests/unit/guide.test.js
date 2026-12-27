/**
 * @file The generated usage guide (extension/guide.html): its contents links, and the English and
 * Arabic guides having the same parts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8'),
  guide = read('extension/guide.html');

test('each contents link of the guide goes to the part it names', () => {
  const links = [...guide.matchAll(/<a href="#(section-\d+)">([^<]+)<\/a>/g)];
  assert.ok(links.length > 10);
  for (const [, id, text] of links) {
    const heading = guide.match(new RegExp(`<h2 id="${id}">([^<]+)</h2>`))?.[1];
    assert.equal(heading?.replaceAll('&#39;', "'"), text, id);
  }
  // A subheading is part of its section: section-3-1, never a number of its own.
  assert.equal(guide.match(/<h2 id="section-\d+">/g).length, links.length);
});

test('the English and Arabic guides have the same parts', () => {
  const parts = path =>
    [...read(path).matchAll(/^(#{2,3}) (?:(\d+)\.)?/gm)].map(m => `${m[1]}${m[2] || ''}`);
  assert.deepEqual(parts('docs/USAGE-GUIDE.ar.md'), parts('docs/USAGE-GUIDE.md'));
});

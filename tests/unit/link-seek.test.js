/**
 * @file Seeking from a note link: once per address, also when the player loads
 * late, and never over the learner's own seek. content.js is a classic script, so it runs here
 * against stand-ins for the page, and the rule is exercised through its LinkSeek class.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../extension/content/content.js', import.meta.url), 'utf8');
const context = vm.createContext({
  URL,
  Intl,
  crypto,
  location: new URL('https://www.udemy.com/course/c/learn/lecture/1'),
  __lectrailAdapters: { adapterFor: () => ({ name: 'udemy' }) },
  document: { addEventListener() {}, querySelectorAll: () => [] },
  getComputedStyle: () => ({}),
  addEventListener() {},
  setInterval() {}
});
vm.runInContext(source, context);
const LinkSeek = context.__lectrailLinkSeek;
const player = (duration = NaN) => ({ duration, isConnected: true });
const url = '/learn/lecture/1#overview?lt=90';

test('the time comes from the fragment or the query, lt or the old hn-t', () => {
  assert.equal(LinkSeek.seconds('#lt=42'), 42);
  assert.equal(LinkSeek.seconds('#overview?lt=90'), 90);
  assert.equal(LinkSeek.seconds('#a=1&hn-t=17'), 17);
  assert.equal(LinkSeek.seconds('', '?lt=5'), 5);
  assert.equal(LinkSeek.seconds('#overview', ''), null);
});

test('waits for the duration, then seeks exactly once', () => {
  const s = new LinkSeek(),
    v = player();
  assert.equal(s.next(url, '#overview?lt=90', '', null), null, 'no player yet');
  assert.equal(s.next(url, '#overview?lt=90', '', v), null, 'no metadata yet');
  v.duration = 600;
  assert.equal(s.next(url, '#overview?lt=90', '', v), 90);
  s.seeking(v);
  assert.equal(s.next(url, '#overview?lt=90', '', v), null, 'not again');
});

test('never undoes the learner: a seek of theirs, then a late metadata event', () => {
  const s = new LinkSeek(),
    v = player(600);
  assert.equal(s.next(url, '#overview?lt=90', '', v), 90);
  s.seeking(v); // ours
  s.seeking(v); // the learner drags the progress bar
  v.duration = 601; // a late metadata event on the same source
  assert.equal(s.next(url, '#overview?lt=90', '', v), null);
});

test('a swapped player gets the seek unless the learner has moved', () => {
  const s = new LinkSeek(),
    first = player(5);
  assert.equal(s.next(url, '#lt=90', '', first), 4.9);
  s.seeking(first);
  first.isConnected = false;
  assert.equal(s.next(url, '#lt=90', '', player(600)), 90);

  const t = new LinkSeek(),
    a = player(600);
  t.next(url, '#lt=90', '', a);
  t.seeking(a);
  t.seeking(a);
  a.isConnected = false;
  assert.equal(t.next(url, '#lt=90', '', player(600)), null);
});

test('a second element beside a live player is left alone; a new address seeks again', () => {
  const s = new LinkSeek(),
    a = player(600);
  s.next(url, '#lt=90', '', a);
  assert.equal(s.next(url, '#lt=90', '', player(600)), null);
  assert.equal(s.next('/learn/lecture/1#lt=10', '#lt=10', '', a), 10);
});

test('no seek without a marker, and never past the end', () => {
  const s = new LinkSeek();
  assert.equal(s.next('/x', '#overview', '', player(600)), null);
  assert.ok(Math.abs(s.next('/y#lt=900', '#lt=900', '', player(600)) - 599.9) < 1e-9);
});

/**
 * @file Right to left (docs/BRAND.md "Arabic"): the usage guide in two languages, a
 * line's direction, and stylesheets that mirror. The layout itself is checked in the browser
 * (tests/browser/arabic-smoke.mjs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { localizePage, messageKey } from '../../extension/shared/i18n.js';
import { lineDirection, titleText } from '../../extension/notes/markdown.js';
import { GUIDES, guideFile, guidePage, guideSource } from '../../scripts/guide.mjs';

const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const ENGLISH =
    '# Guide\n\n## Start\n\n### A part\n\nChoose **Save**.\n\n## Export\n\n```\n## not one\n```',
  ARABIC = '# الدليل\n\n## البدء\n\n### جزء\n\nاختر **حفظ**.\n\n## التصدير\n\n```\n## not one\n```';
const anchors = page => [...page.matchAll(/<h2 id="([^"]+)">([^<]*)/g)].map(m => [m[1], m[2]]);
const contents = page => [...page.matchAll(/<a href="#([^"]+)">([^<]*)/g)].map(m => [m[1], m[2]]);

test('Each guide in the extension is the one its source builds, and its contents open their sections', () => {
  const sources = Object.fromEntries(
    Object.keys(GUIDES)
      .filter(language => existsSync(guideSource(language)))
      .map(language => [language, readFileSync(guideSource(language), 'utf8')])
  );
  assert.ok(sources.en);
  for (const language of Object.keys(sources)) {
    const page = guidePage(language, sources),
      at = Object.fromEntries(anchors(page));
    assert.equal(read('extension/' + guideFile(language)), page);
    assert.equal(contents(page).length, 17);
    for (const [id, title] of contents(page)) assert.equal(at[id], title);
  }
});

test('The Arabic guide has the same anchors, its own direction, and a way to the other language', () => {
  const sources = { en: ENGLISH, ar: ARABIC },
    en = guidePage('en', sources),
    ar = guidePage('ar', sources);
  assert.deepEqual(
    anchors(en).map(x => x[0]),
    ['section-1', 'section-1-1', 'section-2']
  );
  assert.deepEqual(
    anchors(ar).map(x => x[0]),
    anchors(en).map(x => x[0])
  );
  assert.deepEqual(contents(ar), [
    ['section-1', 'البدء'],
    ['section-2', 'التصدير']
  ]);
  assert.match(ar, /<html lang="ar" dir="rtl">/);
  assert.match(
    ar,
    /<a class="language" lang="en" dir="ltr" hreflang="en" href="guide\.html">English/
  );
  assert.match(en, /<html lang="en">/);
  assert.match(en, /lang="ar" dir="rtl" hreflang="ar" href="guide\.ar\.html">العربية/);
  // Alone, the English guide links to no other.
  assert.doesNotMatch(guidePage('en', { en: ENGLISH }), /class="language"/);
});

test('A guide whose headings differ from the English one is refused', () => {
  assert.throws(
    () => guidePage('ar', { en: ENGLISH, ar: ARABIC.replace('### جزء\n\n', '') }),
    /same headings/
  );
});

test('Usage guide links open the Arabic guide only once there is one', () => {
  const open = messages => {
    const link = {
      href: 'guide.html#section-3',
      getAttribute: () => link.href,
      setAttribute: (_, value) => (link.href = value)
    };
    const before = globalThis.chrome;
    globalThis.chrome = {
      i18n: { getUILanguage: () => 'ar', getMessage: key => messages[key] || '' }
    };
    try {
      localizePage({
        documentElement: {},
        title: 'Lectrail',
        body: { nodeType: 1, localName: 'body', childNodes: [], getAttribute: () => null },
        querySelectorAll: () => [link]
      });
    } finally {
      if (before === undefined) delete globalThis.chrome;
      else globalThis.chrome = before;
    }
    return link.href;
  };
  assert.equal(open({ guidePage: 'guide.ar.html' }), 'guide.ar.html#section-3');
  assert.equal(open({ [messageKey('Lectrail')]: 'Lectrail' }), 'guide.html#section-3');
});

test('A line reads in the direction of most of its words', () => {
  for (const [text, direction] of [
    ['اطرح التدرج مضروبًا في المعدل.', 'rtl'],
    ['Middleware هو مكوّن يعالج الطلب', 'rtl'],
    ['The word كتاب means book', 'ltr'],
    ['An English line.', 'ltr'],
    ['0:12', ''],
    ['', '']
  ])
    assert.equal(lineDirection(text), direction, text);
});

test('The stylesheets name sides by reading direction, so an Arabic page mirrors', () => {
  const PHYSICAL =
    /(?:^|[\s;{])(?:(?:margin|padding|border)-(?:left|right)[\w-]*|left|right|float|border-(?:top|bottom)-(?:left|right)-radius)\s*:|text-align:\s*left/;
  for (const file of ['styles/style.css', 'styles/resource.css', 'styles/guide.css'])
    read('extension/' + file)
      .split('\n')
      .forEach((line, i) => assert.doesNotMatch(line, PHYSICAL, `extension/${file}:${i + 1}`));
});

test('a title reads in the direction of most of its words, whatever it starts with', () => {
  for (const [title, shown] of [
    ['Node.js من البداية', '\u200fNode.js من البداية'],
    ['مقدمة to Machine Learning basics', '\u200eمقدمة to Machine Learning basics'],
    // The first letter already gives these theirs.
    ['من البداية إلى Node.js', 'من البداية إلى Node.js'],
    ['Middleware in Node.js', 'Middleware in Node.js'],
    ['01', '01'],
    ['', ''],
    [undefined, '']
  ])
    assert.equal(titleText(title), shown);
});

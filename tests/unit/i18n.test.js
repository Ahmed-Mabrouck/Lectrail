/**
 * @file The interface's translations (extension/shared/i18n.js, scripts/locales.mjs, docs/BRAND.md
 * "Arabic").
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fill, localizePage, messageKey, pageTexts, t, tn } from '../../extension/shared/i18n.js';
import { messagesFile, parsePage, problems, texts, unmarked } from '../../scripts/locales.mjs';

// Runs `fn` as Chrome in Arabic would, with these translations.
function inArabic(messages, fn) {
  const before = globalThis.chrome;
  globalThis.chrome = {
    i18n: { getUILanguage: () => 'ar', getMessage: key => messages[key] || '' }
  };
  try {
    return fn();
  } finally {
    if (before === undefined) delete globalThis.chrome;
    else globalThis.chrome = before;
  }
}
const visible = text => text.replace(/[\u2068\u2069]/g, '');

test('English shows as it is written in the code', () => {
  assert.equal(t('Saved.'), 'Saved.');
  assert.equal(
    t('Saved {name} to {place}.', { name: 'A $1 {x}', place: 'B' }),
    'Saved A $1 {x} to B.'
  );
  assert.equal(t('A {gap} with no value', { other: 1 }), 'A {gap} with no value');
  const forms = { one: '{n} note', other: '{n} notes' };
  assert.deepEqual(
    [0, 1, 2, 1500].map(n => tn(n, forms)),
    ['0 notes', '1 note', '2 notes', '1,500 notes']
  );
});

test('Arabic shows its translation, its six plural forms, and English where one is missing', () => {
  const forms = { one: '{n} note', other: '{n} notes' },
    key = messageKey('{n} notes');
  inArabic(
    {
      [messageKey('Saved {name}.')]: 'حُفظ {name}.',
      [`${key}_zero`]: 'لا ملاحظات',
      [`${key}_one`]: 'ملاحظة واحدة',
      [`${key}_two`]: 'ملاحظتان',
      [`${key}_few`]: '{n} ملاحظات',
      [`${key}_many`]: '{n} ملاحظة',
      [`${key}_other`]: '{n} ملاحظة'
    },
    () => {
      assert.equal(t('Saved {name}.', { name: 'Intro' }), 'حُفظ \u2068Intro\u2069.');
      assert.equal(t('Not translated yet.'), 'Not translated yet.');
      assert.deepEqual(
        [0, 1, 2, 3, 11, 100].map(n => visible(tn(n, forms))),
        ['لا ملاحظات', 'ملاحظة واحدة', 'ملاحظتان', '3 ملاحظات', '11 ملاحظة', '100 ملاحظة']
      );
    }
  );
});

test('A page gives each text once, with the inline elements of a sentence inside it', () => {
  const page = parsePage(
      '<body><p title="A tip">Choose <strong>Save</strong> or <a href="x" title="Opens the guide">read more</a>.</p>' +
        '<label>Course name<input placeholder="Your course"></label><b>12</b><code translate="no">npm test</code>' +
        '<button>Activity <span id="n">All done</span></button><script>const words = "not text";</script></body>'
    ),
    found = [];
  pageTexts(page.childNodes[0], ({ text }) => found.push(text));
  assert.deepEqual(found, [
    'A tip',
    'Choose <0>Save</0> or <1>read more</1>.',
    'Opens the guide',
    'Course name',
    'Your course',
    'Activity',
    'All done'
  ]);
});

test('Elements keep their identity inside a translated sentence, in its own order', () => {
  const link = { textContent: 'read more' },
    bold = { textContent: 'Save' },
    icon = { textContent: '' },
    out = [];
  fill({ replaceChildren: (...nodes) => out.push(...nodes) }, '<1>اقرأ</1> أو <0>احفظ</0> <2/>', [
    bold,
    link,
    icon
  ]);
  assert.deepEqual(out, [link, ' أو ', bold, ' ', icon]);
  assert.equal(link.textContent, 'اقرأ');
  assert.equal(bold.textContent, 'احفظ');
});

test('A page in English is left alone', () => {
  localizePage({
    get body() {
      throw Error('The page was read');
    }
  });
});

test('A translation must keep every {value} and every element, and nothing may go stale', () => {
  const found = new Map([
    ['Saved {name}.', { plural: null, where: [] }],
    ['Choose <0>Save</0>.', { plural: null, where: [] }],
    ['{n} notes', { plural: '{n} note', where: [] }]
  ]);
  const check = given => problems('ar', { found }, given).errors.length;
  const good = {
    'Saved {name}.': 'حُفظ {name}.',
    'Choose <0>Save</0>.': 'اختر <0>حفظ</0>.',
    '{n} notes': {
      zero: 'لا ملاحظات',
      one: 'ملاحظة واحدة',
      two: 'ملاحظتان',
      few: '{n} ملاحظات',
      many: '{n} ملاحظة',
      other: '{n} ملاحظة'
    }
  };
  assert.equal(check(good), 0);
  assert.equal(check({ ...good, 'Saved {name}.': 'حُفظ.' }), 1);
  assert.equal(check({ ...good, 'Choose <0>Save</0>.': 'اختر حفظ.' }), 1);
  assert.equal(check({ ...good, '{n} notes': { other: '{n} ملاحظة' } }), 1);
  assert.equal(check({ ...good, 'An old text': 'نص قديم' }), 1);
  assert.deepEqual(problems('ar', { found }, {}).missing, [...found.keys()]);
});

test('The generated file escapes $ as Chrome needs', () => {
  const found = new Map([['It costs $5.', { plural: null, where: [] }]]);
  const file = JSON.parse(messagesFile('ar', { found }, { 'It costs $5.': 'يكلّف $5.' }));
  assert.equal(file[messageKey('It costs $5.')].message, 'يكلّف $$5.');
  assert.ok(file.extensionDescription.message);
});

test('Every text in the code is a literal the translator can find', () => {
  const { found, errors } = texts();
  assert.deepEqual(errors, []);
  assert.ok(found.size > 300);
  assert.deepEqual(unmarked('ui/notes-status.js'), []);
});

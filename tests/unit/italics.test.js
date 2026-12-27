/**
 * @file Italics in a note (notes/markdown.js): `*emphasis*` in English and Arabic, inside bold text,
 * lists, tables, headings and links, in the window, the HTML export, a section's PDF and Anki cards;
 * and every other asterisk a note about code has, which stays as it is written.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { markdownToHtml } from '../../extension/notes/flashcards.js';
import { lineHtml, markdownHtml } from '../../extension/notes/markdown.js';

const html = text => markdownHtml(text, { mathOutput: 'mathml' });

test('*italics* in a sentence, English and Arabic', () => {
  for (const [text, shown] of [
    ['The *base wait* grows.', 'The <em>base wait</em> grows.'],
    [
      '*Note:* read (*see below*), *not* that.',
      '<em>Note:</em> read (<em>see below</em>), <em>not</em> that.'
    ],
    ['Use *.NET* or *C#*.', 'Use <em>.NET</em> or <em>C#</em>.'],
    ['*Stop.* Then “*go*”.', '<em>Stop.</em> Then “<em>go</em>”.'],
    ['it is *a* and *b*', 'it is <em>a</em> and <em>b</em>'],
    ['un *café* é *é*', 'un <em>café</em> é <em>é</em>'],
    ['إلا إلى *البطاقة نفسها*، ويصل.', 'إلا إلى <em>البطاقة نفسها</em>، ويصل.'],
    ['*المفتاح*: ثابت و*القيمة* تتغير', '<em>المفتاح</em>: ثابت و<em>القيمة</em> تتغير']
  ])
    assert.equal(html(text), `<p>${shown}</p>`);
});

test('italics with bold, code, formulas and links, whichever is inside the other', () => {
  for (const [text, shown] of [
    ['**never *charged* twice**', '<strong>never <em>charged</em> twice</strong>'],
    ['**never *charged***', '<strong>never <em>charged</em></strong>'],
    ['***both***', '<strong><em>both</em></strong>'],
    ['*a **very** long wait*', '<em>a <strong>very</strong> long wait</em>'],
    ['*the `a * b` value*', '<em>the <code>a * b</code> value</em>'],
    ['**لا *أبدًا* مرتين**', '<strong>لا <em>أبدًا</em> مرتين</strong>'],
    ['**plain** and `code`', '<strong>plain</strong> and <code>code</code>']
  ])
    assert.equal(lineHtml(text), shown);
  assert.match(
    lineHtml('*grows with $x$*', 'mathml'),
    /^<em>grows with .*<math.*<\/math>.*<\/em>$/
  );
  for (const text of ['*[the docs](https://example.com/)*', '[*the docs*](https://example.com/)'])
    assert.match(lineHtml(text), /<em>.*the docs.*<\/em>/, text);
  assert.equal(lineHtml('*<img src=x>*'), '<em>&lt;img src=x&gt;</em>');
});

test('italics in lists, tables and headings, and none in a block of code', () => {
  assert.equal(
    html('- *a* b\n  - c *d*\n* *e* f'),
    '<ul><li>' + '<em>a</em> b</li><li>c <em>d</em></li><li><em>e</em> f</li></ul>'
  );
  assert.equal(html('1. *first* step').includes('<em>first</em> step'), true);
  assert.equal(html('### The *wait*'), '<h4>The <em>wait</em></h4>');
  const table = html('| *Key* | القيمة |\n| --- | --- |\n| a `*b*` | *ثابتة* |');
  assert.match(table, /<th scope="col"><em>Key<\/em><\/th>/);
  assert.match(table, /<td>a <code>\*b\*<\/code><\/td><td><em>ثابتة<\/em><\/td>/);
  assert.equal(
    html('```python\ndef f(*args, *rest): return a *b* c\n```'),
    '<pre class="code-block"><code>def f(*args, *rest): return a *b* c</code></pre>'
  );
});

test('asterisks that are no emphasis stay as they are written', () => {
  for (const text of [
    '*args',
    'Pass *args, **kwargs on.',
    'f(*a, *b)',
    '2 * 3 * 4',
    '2*3*4 and a*b*c',
    'x * y*z',
    'SELECT *, count(*) FROM t',
    'COUNT(*) or SUM(*)',
    '*.js and *.ts',
    '*.js, *.css',
    'src/*.js and lib/*.js',
    'src/**/*.js and lib/**/*.ts',
    '**/node_modules/**',
    'test_*.py and *_test.py',
    '*_test.go and *_spec.rb',
    '*.test.*',
    'snake_case_name and other_name',
    'int *p, *q;',
    'char *s = *t;',
    'cron */5 * * * *',
    'Price* and cost*',
    '/* a comment */',
    'a 5* hotel, or 4*',
    'السعر* والكمية*',
    'س * ص * ع',
    'س*ص*ع',
    'كلمة*كلمة*كلمة'
  ])
    for (const shown of [html(text), markdownToHtml(text)])
      assert.doesNotMatch(shown, /<(em|i|strong|b)>/, `${text} → ${shown}`);
  assert.equal(lineHtml('`*a*` and `b * c`'), '<code>*a*</code> and <code>b * c</code>');
});

test('an Anki card has them too, and keeps its code and formulas', () => {
  assert.equal(
    markdownToHtml('The *base* is **never *so*** `a*b*` $a*b*c$ & *ثابت*'),
    'The <i>base</i> is <b>never <i>so</i></b> <code>a*b*</code> \\(a*b*c\\) &amp; <i>ثابت</i>'
  );
});

test('a line full of asterisks is read in no time', () => {
  for (const part of ['*a ', '**a ', '*a`', '**a*b ', '$a*b', '*`a`', 'و*'])
    for (const read of [lineHtml, markdownToHtml]) {
      const start = performance.now();
      read(part.repeat(20_000));
      assert.ok(performance.now() - start < 1500, part);
    }
});

/**
 * @file What can be read off the files. The study
 * window with its lists drawn is scanned by the same function in tests/browser/browser-smoke.mjs,
 * where the keyboard walk is too.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { accessibilityProblems } from '../browser/accessibility.mjs';
import { extensionFiles as files, readExtension as read } from '../../scripts/extension-files.mjs';
import { parsePage } from '../../scripts/locales.mjs';

const problems = html => accessibilityProblems(parsePage(html));

for (const file of files('.html'))
  test(`${file}: every control has a name, every id is one of a kind, every reference leads somewhere`, () =>
    assert.deepEqual(problems(read(file)), []));

test('each rule finds what it is there for', () => {
  for (const [html, expected] of [
    ['<button id="a"></button>', /button#a: has no name/],
    ['<button><span aria-hidden="true">x</span></button>', /has no name/],
    ['<button>×</button>', /has no name/],
    ['<input id="q" placeholder="Search">', /input#q.*has no name/],
    ['<select></select>', /has no name/],
    ['<a href="x"><img src="y" alt=""></a>', /has no name/],
    ['<dialog id="d"><p>Text</p></dialog>', /dialog#d.*has no name/],
    ['<div role="tablist"><button role="tab">One</button></div>', /tab without aria-selected/],
    ['<p id="a">1</p><p id="a">2</p>', /another element has this id/],
    ['<button aria-controls="gone">Open</button>', /aria-controls names “gone”/],
    ['<label for="gone">Name</label>', /for names “gone”/],
    ['<div role="buton">Go</div>', /unknown role/],
    ['<button tabindex="2">Go</button>', /positive tabindex/],
    ['<img src="x">', /has no alt/],
    ['<button>Go <a href="x">there</a></button>', /a control inside a button/],
    ['<div aria-hidden="true"><button>Go</button></div>', /hidden from screen readers/],
    ['<h1>One</h1><h3>Three</h3>', /h3 follows h1/]
  ])
    assert.match(problems(html).join('\n'), expected, html);
});

test('and says nothing about what is right', () => {
  for (const html of [
    '<label>Name <input></label>',
    '<label for="q">Search</label><input id="q">',
    '<button aria-label="Close">×</button>',
    '<h2 id="t">Title</h2><dialog aria-labelledby="t"><button>Close</button></dialog>',
    '<button hidden id="later"></button>',
    '<a href="x"><img src="y" alt="Home"></a>',
    '<h1>One</h1><h2>Two</h2><h3>Three</h3><h2>Four</h2>'
  ])
    assert.deepEqual(problems(html), [], html);
});

/* ------------------------------ Contrast ------------------------------ */
const tokens = read('styles/tokens.css'),
  valuesOf = block =>
    Object.fromEntries(
      [...block.matchAll(/--(\w+):\s*(#[0-9A-Fa-f]{6})\s*;/g)].map(m => [m[1], m[2]])
    ),
  light = valuesOf(tokens.match(/:root\s*\{[^}]*\}/)[0]),
  themes = {
    light,
    dark: { ...light, ...valuesOf(tokens.match(/dark\)\s*\{\s*(:root\s*\{[^}]*\})/)[1]) }
  };
// WCAG 2, as in tests/unit/tokens.test.js.
const luminance = hex =>
    [1, 3, 5]
      .map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0),
  contrast = (a, b) => {
    const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return (high + 0.05) / (low + 0.05);
  };
// What text without a background of its own can stand on.
const GROUNDS = ['bg', 'surface', 'surface2', 'warnBg'];
function rulesOf(css) {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => {
    const value = name =>
        body.match(new RegExp(`(?<![-\\w])${name}:\\s*([^;}]+)`))?.[1].trim() ?? null,
      token = text => /^var\(--(\w+)\)$/.exec(text || '')?.[1] ?? null;
    return {
      selector: selector.trim().replace(/\s+/g, ' '),
      body,
      color: token(value('color')),
      ground: token(value('background') || value('background-color'))
    };
  });
}
const SHEETS = files('.css').filter(f => f !== 'styles/tokens.css');

test('every text color a stylesheet sets is readable where it stands, in both themes', () => {
  const unreadable = [];
  let pairs = 0;
  for (const file of SHEETS)
    for (const { selector, color, ground } of rulesOf(read(file)))
      if (color)
        for (const on of ground ? [ground] : GROUNDS)
          for (const [theme, values] of Object.entries(themes)) {
            pairs++;
            const ratio = contrast(values[color], values[on]);
            if (!(ratio >= 4.5))
              unreadable.push(`${file} ${selector}: --${color} on --${on}, ${theme}: ${ratio}`);
          }
  assert.ok(pairs > 200, `${pairs} pairs`);
  assert.deepEqual(unreadable, []);
});

test('colors come from the tokens, and nothing readable is dimmed', () => {
  for (const file of SHEETS)
    for (const { selector, body } of rulesOf(read(file))) {
      assert.doesNotMatch(body, /#[0-9a-f]{3,8}\b(?![^;]*url)/i, `${file} ${selector}`);
      const opacity = Number(/(?<![-\w])opacity:\s*([\d.]+)/.exec(body)?.[1] ?? 1);
      // A control that is off, and the mark beside the version.
      if (opacity < 1) assert.match(selector, /:disabled|\bimg$/, `${file} ${selector}`);
    }
});

/* ------------------------------- Motion ------------------------------- */
test('nothing moves by itself, and scrolling glides only when motion is welcome', () => {
  for (const file of SHEETS)
    for (const { selector, body } of rulesOf(read(file)))
      if (!/!important/.test(body))
        assert.doesNotMatch(
          body,
          /(?:transition|animation|scroll-behavior)\s*:/,
          `${file} ${selector}`
        );
  for (const file of files('.js'))
    for (const line of read(file).split('\n'))
      if (/behavior:.*'smooth'/.test(line)) assert.match(line, /reducedMotion\(\) \? 'auto'/, file);
});

test('the snip overlay can be drawn without a mouse, and says so', async () => {
  const { SNIP_TEXT } = await import('../../extension/capture/live.js');
  assert.match(SNIP_TEXT.keys, /arrow keys.*Shift.*Enter/);
  // background.js hands the overlay its wording: it can read nothing outside its own body.
  assert.match(read('background/background.js'), /keys: SNIP_TEXT\.keys/);
});

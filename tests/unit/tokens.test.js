/**
 * @file docs/BRAND.md, "Palette" and "Contrast": the Keyframe tokens in
 * extension/styles/tokens.css, checked with WCAG 2 relative luminance. Text pairs need 4.5:1; focus
 * ring, recording dot, meter and warning rule need 3:1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BADGE_ATTENTION,
  BADGE_ATTENTION_TEXT,
  BADGE_CAP,
  BADGE_REC,
  BADGE_TEXT
} from '../../extension/shared/brand.js';

const css = readFileSync(new URL('../../extension/styles/tokens.css', import.meta.url), 'utf8');

const declarations = block =>
  Object.fromEntries(
    [...block.matchAll(/--([A-Za-z0-9]+):\s*(#[0-9A-Fa-f]{6})\s*;/g)].map(m => [m[1], m[2]])
  );
const lightBlock = css.match(/:root\s*\{[^}]*\}/)[0];
const darkBlock = css.match(/@media \(prefers-color-scheme: dark\)\s*\{\s*(:root\s*\{[^}]*\})/)[1];
const themes = { light: declarations(lightBlock), dark: declarations(darkBlock) };

const TOKENS = [
  'bg',
  'surface',
  'surface2',
  'ink',
  'muted',
  'line',
  'primary',
  'onPrimary',
  'link',
  'accent',
  'tsText',
  'tsBg',
  'focus',
  'rec',
  'meter',
  'meterTrack',
  'warnBg',
  'warnInk',
  'warnRule'
];

const channel = value => {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const luminance = hex => {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * channel(n >> 16) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
};
export const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// [foreground token, background token, minimum ratio]
const PAIRS = [
  // Text
  ['ink', 'bg', 4.5],
  ['ink', 'surface', 4.5],
  ['ink', 'surface2', 4.5],
  ['muted', 'bg', 4.5],
  ['muted', 'surface', 4.5],
  ['muted', 'surface2', 4.5],
  ['link', 'bg', 4.5],
  ['link', 'surface', 4.5],
  ['onPrimary', 'primary', 4.5],
  ['tsText', 'tsBg', 4.5],
  ['warnInk', 'warnBg', 4.5],
  ['ink', 'warnBg', 4.5],
  // Non-text: focus ring, recording dot, meter, warning rule, primary button against its page
  ['focus', 'bg', 3],
  ['focus', 'surface', 3],
  ['focus', 'surface2', 3],
  ['rec', 'bg', 3],
  ['rec', 'surface', 3],
  ['meter', 'meterTrack', 3],
  // The warning rule edges the warning fill, so it must stand out from the fill and the page.
  ['warnRule', 'warnBg', 3],
  ['warnRule', 'bg', 3],
  ['warnRule', 'surface', 3],
  ['primary', 'bg', 3],
  ['primary', 'surface', 3]
];

test('each theme defines every Keyframe token as a six-digit hex color, with the same names', () => {
  assert.deepEqual(Object.keys(themes.light).sort(), [...TOKENS].sort());
  assert.deepEqual(Object.keys(themes.dark).sort(), [...TOKENS].sort());
});

test('tokens.css holds the values in docs/BRAND.md', () => {
  const brand = readFileSync(new URL('../../docs/BRAND.md', import.meta.url), 'utf8');
  for (const row of brand.matchAll(
    /^\| `--(\w+)` \| `(#[0-9A-Fa-f]{6})` \| `(#[0-9A-Fa-f]{6})` \|/gm
  )) {
    const [, name, light, dark] = row;
    assert.equal(themes.light[name]?.toUpperCase(), light.toUpperCase(), `${name} (light)`);
    assert.equal(themes.dark[name]?.toUpperCase(), dark.toUpperCase(), `${name} (dark)`);
  }
});

for (const theme of ['light', 'dark'])
  for (const [fg, bg, minimum] of PAIRS)
    test(`${theme}: --${fg} on --${bg} is at least ${minimum}:1`, () => {
      const ratio = contrast(themes[theme][fg], themes[theme][bg]);
      assert.ok(
        ratio >= minimum,
        `${themes[theme][fg]} on ${themes[theme][bg]} is ${ratio.toFixed(2)}:1`
      );
    });

test('toolbar badge text is readable on each badge fill', () => {
  for (const [name, fg, bg] of [
    ['REC', BADGE_TEXT, BADGE_REC],
    ['CAP', BADGE_TEXT, BADGE_CAP],
    ['!', BADGE_ATTENTION_TEXT, BADGE_ATTENTION]
  ]) {
    const ratio = contrast(fg, bg);
    assert.ok(ratio >= 4.5, `${name} badge is ${ratio.toFixed(2)}:1`);
  }
});

test('on light surfaces yellow is never a text, link or focus color', () => {
  for (const token of ['ink', 'muted', 'link', 'tsText', 'focus', 'meter', 'primary'])
    assert.notEqual(themes.light[token].toUpperCase(), themes.light.accent.toUpperCase(), token);
});

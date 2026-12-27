/**
 * @file The screenshot gap and cap settings: their defaults, ranges and fallbacks.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, settingsFrom } from '../../extension/shared/settings.js';
import { CAPTURE_RULES } from '../../extension/capture/live.js';

test('screenshot gap and cap: defaults match the capture rules', () => {
  assert.equal(DEFAULTS.screenshotGap, 8);
  assert.equal(DEFAULTS.screenshotCap, 6);
  assert.equal(DEFAULTS.screenshotGap * 1000, CAPTURE_RULES.minGapMs);
  assert.equal(DEFAULTS.screenshotCap, CAPTURE_RULES.perMinute);
});

test('screenshot gap and cap: old settings load with the defaults', () => {
  for (const old of [{}, { schemaVersion: 1 }, { schemaVersion: 2, screenshots: 'changes' }]) {
    const s = settingsFrom(old);
    assert.deepEqual([s.screenshotGap, s.screenshotCap], [8, 6]);
  }
});

test('screenshot gap and cap: kept, rounded and clamped to their ranges', () => {
  const pick = value => {
    const s = settingsFrom(value);
    return [s.screenshotGap, s.screenshotCap];
  };
  assert.deepEqual(pick({ screenshotGap: 0, screenshotCap: 30 }), [0, 30], '0 means no gap');
  assert.deepEqual(pick({ screenshotGap: 20, screenshotCap: 2 }), [20, 2]);
  assert.deepEqual(pick({ screenshotGap: -5, screenshotCap: 0 }), [0, 1]);
  assert.deepEqual(pick({ screenshotGap: 600, screenshotCap: 99 }), [60, 30]);
  assert.deepEqual(pick({ screenshotGap: 12.4, screenshotCap: 2.6 }), [12, 3]);
  assert.deepEqual(pick({ screenshotGap: '15', screenshotCap: '4' }), [15, 4], 'form values');
});

test('screenshot gap and cap: a missing or invalid value falls back to the default', () => {
  for (const bad of [null, undefined, '', ' ', 'soon', NaN, Infinity, true, {}, []]) {
    const s = settingsFrom({ screenshotGap: bad, screenshotCap: bad });
    assert.deepEqual([s.screenshotGap, s.screenshotCap], [8, 6], String(bad));
  }
});

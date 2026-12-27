/**
 * @file A protected player that shows black (capture/live.js): when screenshots are blocked, and
 * when capture looks again.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SCREEN_RULES,
  advancePlayClock,
  draftPlan,
  screenDue,
  screenSeen,
  screenWatch,
  screenshotsBlocked
} from '../../extension/capture/live.js';
import { screenshotCoverageText } from '../../extension/notes/core.js';

// Drives the rule as engine.js does: one tick a second, a play clock that moves only while the
// video plays (advancePlayClock), and a look at the picture only on a playing tick when
// screenDue says so. `at(tick, clock)` gives { black, guarded, manual } for each tick, at the play
// clock after it; `paused(tick)` says whether the video is paused on that tick.
function run(ticks, at, watch = screenWatch(), paused = () => false) {
  let clock = 0,
    previous = null;
  const notices = [],
    looks = [];
  for (let i = 0; i < ticks; i++) {
    const wall = (i + 1) * 1000,
      sample = { paused: paused(i) };
    clock = advancePlayClock(clock, previous, sample, wall);
    previous = { wall, paused: sample.paused };
    const step = at(i, clock);
    if (sample.paused || (!step.manual && !screenDue(watch, clock))) continue;
    const seen = screenSeen(watch, {
      black: step.black,
      guarded: step.guarded,
      manual: !!step.manual,
      clock,
      seconds: clock / 1000
    });
    watch = seen.watch;
    looks.push(clock);
    if (seen.notice) notices.push([clock, seen.notice]);
  }
  return { watch, notices, looks, clock };
}
const blackProtected = () => ({ black: true, guarded: true });

test('a protected player black for 5 s of playback is blocked once, then looked at every 30 s', () => {
  const { watch, notices, looks } = run(70, blackProtected);
  assert.equal(SCREEN_RULES.blackMs, 5000);
  assert.equal(SCREEN_RULES.recheckMs, 30000);
  assert.deepEqual(notices, [[5000, 'blocked']], 'one notice, not one per second');
  assert.ok(screenshotsBlocked(watch.record));
  assert.deepEqual(watch.record, { since: 5 });
  // Every second until the block, then only every 30 s of playback.
  assert.deepEqual(looks, [0, 1000, 2000, 3000, 4000, 5000, 35000, 65000]);
});

test('4 s of black on a protected player is not a block', () => {
  const { watch, notices } = run(10, (i, clock) => ({ black: clock < 4000, guarded: true }));
  assert.deepEqual(notices, []);
  assert.equal(watch.record, null);
});

test('paused time does not count toward the 5 s', () => {
  // Three playing seconds of black, a pause of 20 s, then black playback again.
  const paused = i => i >= 3 && i < 23;
  assert.deepEqual(
    run(23, blackProtected, screenWatch(), paused).notices,
    [],
    'not blocked during the pause'
  );
  const { notices } = run(40, blackProtected, screenWatch(), paused);
  assert.deepEqual(notices, [[5000, 'blocked']], 'blocked after 5 s of play, not 5 s of wall time');
});

test('a re-check that finds a real picture clears the block, and capture looks every second again', () => {
  const { watch, notices, looks } = run(80, (i, clock) => ({
    black: clock < 50000,
    guarded: true
  }));
  assert.deepEqual(notices, [
    [5000, 'blocked'],
    [65000, 'resumed']
  ]);
  assert.equal(screenshotsBlocked(watch.record), false);
  assert.deepEqual(watch.record, { since: 5, until: 65 }, 'the lesson keeps that it was blocked');
  assert.deepEqual(looks.slice(0, 8), [0, 1000, 2000, 3000, 4000, 5000, 35000, 65000]);
  assert.deepEqual(looks.slice(8, 11), [66000, 67000, 68000]);
  // Blocked again later: a new record, said again.
  const again = run(10, blackProtected, watch);
  assert.deepEqual(again.notices, [[5000, 'blocked']]);
  assert.deepEqual(again.watch.record, { since: 5 });
});

test('an unprotected player black for minutes is never blocked; said once per black stretch', () => {
  const long = run(300, () => ({ black: true, guarded: false }));
  assert.deepEqual(long.notices, [[5000, 'black']]);
  assert.equal(long.watch.record, null);
  assert.equal(long.looks.length, 300, 'capture keeps looking every second');
  // A fade (2 s of black) says nothing. A dark stretch says so once, and the picture's return
  // says so too; the next dark stretch is said once again.
  const mixed = run(60, (i, clock) => ({
    black: (clock >= 3000 && clock < 5000) || (clock >= 10000 && clock < 25000) || clock >= 40000,
    guarded: false
  }));
  assert.deepEqual(mixed.notices, [
    [15000, 'black'],
    [25000, 'resumed'],
    [45000, 'black']
  ]);
  assert.equal(mixed.watch.record, null);
});

test('a resumed recording of a blocked lesson looks at once and says it once', () => {
  const { watch, notices, looks } = run(40, blackProtected, screenWatch({ since: 12 }));
  assert.deepEqual(notices, [[0, 'blocked']]);
  assert.deepEqual(looks, [0, 30000]);
  assert.deepEqual(watch.record, { since: 12 });
});

test('a manual look while blocked does not move the next automatic check', () => {
  const { notices, looks } = run(40, (i, clock) => ({
    ...blackProtected(),
    manual: clock === 20000
  }));
  assert.deepEqual(notices, [[5000, 'blocked']]);
  assert.deepEqual(looks, [0, 1000, 2000, 3000, 4000, 5000, 20000, 35000]);
});

test('black looks far apart start a new stretch', () => {
  // A player out of view for 10 s between two black looks: the stretch starts again.
  let watch = screenWatch();
  watch = screenSeen(watch, { black: true, guarded: true, clock: 0, seconds: 0 }).watch;
  const later = screenSeen(watch, { black: true, guarded: true, clock: 10000, seconds: 10 });
  assert.equal(later.notice, null);
  assert.equal(later.watch.blackSince, 10000);
  assert.ok(SCREEN_RULES.gapMs < 10000);
});

test('only a protected player stays blocked', () => {
  let watch = run(10, blackProtected).watch;
  assert.ok(screenshotsBlocked(watch.record));
  const seen = screenSeen(watch, { black: true, guarded: false, clock: 40000, seconds: 40 });
  watch = seen.watch;
  assert.equal(seen.notice, null);
  assert.equal(screenshotsBlocked(watch.record), false);
  assert.ok(screenDue(watch, 41000), 'capture looks every second again');
});

test('a blocked lesson still drafts from captions alone', () => {
  // No screenshot will come: speech decides, as for any lesson without frames.
  const cues = Array.from({ length: 10 }, (_, i) => ({
    id: 'c' + i,
    start: i * 5,
    end: i * 5 + 5,
    text: 'Point ' + i
  }));
  const session = {
    cues,
    frames: [],
    playClock: 50000,
    lastCueAt: 50000,
    screenshotsBlocked: { since: 5 }
  };
  assert.equal(draftPlan(session, [], 45).due, true);
});

test('the Coverage line says screenshots were blocked', () => {
  assert.equal(screenshotCoverageText({}), '');
  assert.match(
    screenshotCoverageText({ screenshotsBlocked: { since: 5 } }),
    /^Screenshots were blocked by this player, so notes come from captions\. $/
  );
  assert.match(
    screenshotCoverageText({ screenshotsBlocked: { since: 5, until: 65 } }),
    /^Screenshots were blocked by this player for part of the lesson\. $/
  );
});

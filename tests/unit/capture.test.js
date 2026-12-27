/**
 * @file Screen capture rules (capture/live.js): which frames are kept as screenshots, and the crop
 * that cuts the player out of the captured tab.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPTURE_RULES,
  VisualTracker,
  captionCells,
  changedCells,
  cropArea,
  framePlayer
} from '../../extension/capture/live.js';

// Synthetic 96×54 grayscale thumbnails, as engine.js samples them once a second.
const W = CAPTURE_RULES.width,
  H = CAPTURE_RULES.height;
function random(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const blank = value => new Float64Array(W * H).fill(value);
function box(img, x, y, w, h, value) {
  for (let j = Math.max(0, Math.round(y)); j < Math.min(H, Math.round(y + h)); j++)
    for (let i = Math.max(0, Math.round(x)); i < Math.min(W, Math.round(x + w)); i++)
      img[j * W + i] = value;
  return img;
}
function oval(img, cx, cy, rx, ry, value) {
  for (let j = 0; j < H; j++)
    for (let i = 0; i < W; i++)
      if (((i - cx) / rx) ** 2 + ((j - cy) / ry) ** 2 <= 1) img[j * W + i] = value;
  return img;
}
// Sensor noise and a slow exposure drift, as a webcam gives.
function camera(img, rnd, exposure = 0) {
  return img.map(v => Math.max(0, Math.min(255, v + exposure + (rnd() - 0.5) * 4)));
}
// A room with a bookshelf, and a speaker whose head, mouth, shoulders and hands move.
function room() {
  const img = blank(150);
  box(img, 0, 0, W, 6, 120);
  box(img, 4, 8, 18, 30, 90);
  for (let k = 0; k < 5; k++) box(img, 6 + k * 3, 10, 2, 8, 40 + k * 30);
  box(img, 74, 12, 16, 10, 200);
  return img;
}
function speaker(img, { x, y, mouth, hand, eyes = true }) {
  oval(img, 48 + x * 0.6, 50 + y * 0.3, 22, 14, 55); // shoulders
  oval(img, 48 + x, 24 + y, 8, 10, 185); // head
  box(img, 40 + x, 13 + y, 16, 4, 45); // hair
  if (eyes) {
    box(img, 44 + x, 22 + y, 2, 1, 40);
    box(img, 50 + x, 22 + y, 2, 1, 40);
  }
  box(img, 46 + x, 29 + y, 4, mouth ? 2 : 1, 70); // mouth
  if (hand) oval(img, hand.x, hand.y, 3, 3, 175);
  return img;
}
// Two minutes of an instructor talking on camera, like the Udemy intro that made 140 images.
function talkingHead(seconds, seed = 7, { frameStart = 0 } = {}) {
  const rnd = random(seed),
    frames = [];
  let x = 0,
    y = 0,
    hold = 0,
    hand = null,
    handFor = 0;
  for (let t = 0; t < seconds; t++) {
    if (hold > 0) hold--;
    else if (rnd() < 0.2) hold = 2 + Math.floor(rnd() * 3);
    else {
      x = Math.max(-5, Math.min(5, x + Math.round((rnd() - 0.5) * 4)));
      y = Math.max(-2, Math.min(2, y + Math.round((rnd() - 0.5) * 2)));
    }
    if (handFor > 0) handFor--;
    else if (rnd() < 0.1) {
      hand = { x: 48 + (rnd() < 0.5 ? -1 : 1) * (14 + rnd() * 10), y: 36 + rnd() * 10 };
      handFor = 1 + Math.floor(rnd() * 3);
    } else hand = null;
    frames.push(
      camera(
        speaker(room(), { x, y, mouth: rnd() < 0.5, hand, eyes: rnd() > 0.1 }),
        rnd,
        Math.sin((t + frameStart) / 20) * 3
      )
    );
  }
  return frames;
}
// A second camera angle: a close-up against another wall, the speaker larger and off-centre.
function closeUp({ x, y, mouth, eyes }) {
  const img = blank(95);
  box(img, 0, 0, 30, H, 70);
  oval(img, 12, 40, 6, 9, 60);
  oval(img, 58 + x, 64 + y * 0.3, 34, 22, 50); // shoulders
  oval(img, 58 + x, 26 + y, 15, 19, 185); // head
  box(img, 44 + x, 6 + y, 28, 6, 40); // hair
  if (eyes) {
    box(img, 50 + x, 22 + y, 3, 2, 40);
    box(img, 62 + x, 22 + y, 3, 2, 40);
  }
  box(img, 54 + x, 34 + y, 8, mouth ? 4 : 2, 70); // mouth
  return img;
}
// A talking head filmed from two angles, cutting between them every `every` seconds.
function cameraCuts(seconds, seed, every = 10) {
  const rnd = random(seed),
    frames = [];
  let x = 0,
    y = 0;
  for (let t = 0; t < seconds; t++) {
    if (rnd() < 0.8) {
      x = Math.max(-5, Math.min(5, x + Math.round((rnd() - 0.5) * 4)));
      y = Math.max(-2, Math.min(2, y + Math.round((rnd() - 0.5) * 2)));
    }
    const pose = { x, y, mouth: rnd() < 0.5, eyes: rnd() > 0.1, hand: null };
    frames.push(camera(Math.floor(t / every) % 2 ? closeUp(pose) : speaker(room(), pose), rnd));
  }
  return frames;
}
// Code typed slowly in a dark editor: `perSecond` characters a second, each adding about one
// brightness unit to its cell (a glyph covers a small part of a 6×6 cell), then held still.
function slowTyping(typing, holding, perSecond = 3, seed = 12) {
  const rnd = random(seed),
    frames = [];
  let img = blank(30),
    typed = 0;
  box(img, 0, 0, 5, H, 45); // line-number gutter
  for (let t = 0; t < typing + holding; t++) {
    if (t < typing)
      for (let k = 0; k < perSecond; k++, typed++) {
        const line = Math.floor(typed / 40),
          col = typed % 40,
          i = (8 + line * 2) * W + 8 + Math.floor((col * 2) / 3);
        img = img.slice();
        img[i] = Math.min(255, img[i] + 36);
      }
    frames.push(camera(img, rnd));
  }
  return frames;
}
// A slide: a title bar and `lines` lines of text, drawn from `seed`.
function slide(seed, lines = 6, { background = 235 } = {}) {
  const rnd = random(seed),
    img = blank(background);
  box(img, 6, 4, 60 + rnd() * 20, 5, 60);
  for (let k = 0; k < lines; k++) box(img, 8, 14 + k * 6, 30 + rnd() * 50, 2, 70);
  return img;
}
// Runs a sequence through a tracker, one frame a second, keeping what it accepts.
function run(frames, tracker = new VisualTracker(), start = 0) {
  const kept = [];
  frames.forEach((pixels, i) => {
    const now = (start + i) * 1000;
    if (tracker.observe(pixels, false, now)) {
      tracker.keep(pixels, false, now);
      kept.push(start + i);
    }
  });
  return kept;
}

test('a talking head makes at most a few screenshots', () => {
  for (const seed of [1, 7, 42, 99, 2026]) {
    const kept = run(talkingHead(127, seed));
    assert.ok(kept.length <= 4, `seed ${seed}: ${kept.length} screenshots at ${kept.join(', ')} s`);
    assert.equal(kept[0], 0, 'the opening screen is kept');
  }
});

test('a slide change is captured within about two seconds, also after a talking head', () => {
  const tracker = new VisualTracker(),
    head = run(talkingHead(40, 3), tracker),
    next = slide(11);
  // A cut to the slide at 40 s, then the slide holds.
  const kept = run(
    Array.from({ length: 10 }, () => camera(next.slice(), random(5))),
    tracker,
    40
  );
  assert.ok(head.length <= 3, `talking head: ${head.join(', ')}`);
  assert.ok(kept.length >= 1 && kept[0] <= 42, `slide kept at ${kept.join(', ')} s`);
  // A crossfade over two seconds is also a full-scene change.
  const other = slide(12, 4, { background: 30 }),
    blend = next.map((v, i) => (v + other[i]) / 2);
  const faded = run([blend, other, other, other, other], tracker, 50);
  assert.ok(faded.length === 1 && faded[0] <= 52, `crossfade kept at ${faded.join(', ')} s`);
});

test('a webcam overlay or a moving cursor makes no screenshots; slide changes under it do', () => {
  const rnd = random(9),
    overlay = (img, t) => {
      // A small speaker in the bottom-right corner, moving every second.
      box(img, 70, 36, 24, 16, 90);
      oval(img, 82 + Math.round(Math.sin(t) * 2), 43 + (t % 2), 4, 5, 185);
      box(img, 80 + Math.round(Math.sin(t) * 2), 46, 3, t % 3 ? 1 : 2, 60);
      return img;
    },
    cursor = (img, t) => box(img, 10 + ((t * 7) % 70), 10 + ((t * 5) % 30), 1, 2, 255);
  const frames = [];
  for (let t = 0; t < 90; t++) {
    const base = slide(t < 30 ? 1 : t < 60 ? 2 : 3);
    frames.push(camera(cursor(overlay(base, t), t), rnd));
  }
  const kept = run(frames);
  assert.equal(kept.length, 3, `kept at ${kept.join(', ')} s`);
  assert.equal(kept[0], 0);
  assert.ok(kept[1] >= 30 && kept[1] <= 32, `second slide at ${kept[1]} s`);
  assert.ok(kept[2] >= 60 && kept[2] <= 62, `third slide at ${kept[2]} s`);
});

test('new bullets and typed code are kept once they settle, with the minimum gap', () => {
  const rnd = random(4),
    frames = [];
  // Bullets appear every 2 s from 10 s to 16 s, then one every 3 s from 30 s to 45 s.
  for (let t = 0; t < 60; t++) {
    const lines = t < 10 ? 1 : t < 30 ? Math.min(5, 1 + Math.floor((t - 8) / 2)) : 0;
    const img = t < 30 ? slide(1, lines) : slide(21, Math.min(9, 1 + Math.floor((t - 30) / 3)));
    frames.push(camera(img, rnd));
  }
  const kept = run(frames);
  assert.equal(kept[0], 0);
  // The build settles at 16 s and is kept two seconds later.
  assert.ok(kept.includes(18), `kept at ${kept.join(', ')} s`);
  for (let i = 1; i < kept.length; i++) {
    const gap = kept[i] - kept[i - 1];
    // Only a full-scene change (the new slide at 30 s) may come sooner than the gap.
    if (kept[i] !== 30 && kept[i] !== 31)
      assert.ok(gap >= CAPTURE_RULES.minGapMs / 1000, `gap ${gap} s before ${kept[i]} s`);
  }
  // Typing: characters appear on a line every second, with a pause after each line.
  const code = [],
    typed = random(8);
  let img = slide(30, 0, { background: 25 });
  for (let line = 0; line < 4; line++) {
    for (let ch = 0; ch < 6; ch++) {
      img = box(img.slice(), 6 + ch * 5, 10 + line * 8, 4, 2, 200);
      code.push(camera(img, typed));
    }
    for (let p = 0; p < 6; p++) code.push(camera(img, typed));
  }
  const typedKept = run(code);
  assert.ok(typedKept.length >= 3, `typed code kept at ${typedKept.join(', ')} s`);
});

test('camera cuts between two angles of a talking head make only a handful of screenshots', () => {
  for (const seed of [2, 5, 11]) {
    const kept = run(cameraCuts(600, seed));
    assert.ok(kept.length <= 6, `seed ${seed}: ${kept.length} screenshots at ${kept.join(', ')} s`);
  }
});

test('slowly typed code, slow fades and slow builds are kept once they settle', () => {
  // 3 characters a second for 60 s in a dark editor, then 85 s still.
  const typed = run(slowTyping(60, 85));
  assert.equal(typed[0], 0);
  assert.ok(
    typed.some(t => t >= 60 && t <= 70),
    `the finished code is kept soon after typing stops: ${typed.join(', ')} s`
  );
  assert.ok(typed.length >= 2 && typed.at(-1) <= 70, `kept at ${typed.join(', ')} s`);
  // An 8-second fade from one slide to another, then held.
  const a = slide(1),
    b = slide(2, 6, { background: 40 }),
    rnd = random(6),
    fade = [];
  for (let t = 0; t < 40; t++) {
    const k = Math.max(0, Math.min(1, (t - 10) / 8));
    fade.push(
      camera(
        a.map((v, i) => v * (1 - k) + b[i] * k),
        rnd
      )
    );
  }
  const faded = run(fade);
  assert.equal(faded.length, 2, `kept at ${faded.join(', ')} s`);
  assert.ok(faded[1] >= 18 && faded[1] <= 21, `fade kept at ${faded[1]} s`);
  // A diagram drawn in over 12 seconds, one stroke a second, then held.
  const strokes = [];
  let diagram = slide(3, 1);
  for (let t = 0; t < 40; t++) {
    if (t >= 5 && t < 17) diagram = box(diagram.slice(), 10 + (t - 5) * 6, 30, 5, 10, 90);
    strokes.push(camera(diagram, rnd));
  }
  const drawn = run(strokes);
  assert.ok(
    drawn.some(t => t >= 17 && t <= 20),
    `diagram kept at ${drawn.join(', ')} s`
  );
});

test('content that lands where a looping animation stopped is kept within a few seconds', () => {
  const rnd = random(14),
    base = slide(5, 2),
    frames = [];
  for (let t = 0; t < 60; t++) {
    const img = base.slice();
    // A spinner turns until 25 s; a result table appears in its place at 27 s.
    if (t < 25) box(img, 40 + (t % 4) * 6, 30, 6, 12, 40);
    if (t >= 27) box(img, 30, 28, 40, 16, 120);
    frames.push(camera(img, rnd));
  }
  const kept = run(frames);
  assert.equal(kept[0], 0);
  assert.ok(
    kept.some(t => t >= 27 && t <= 40),
    `kept at ${kept.join(', ')} s`
  );
  assert.ok(kept.length <= 3, `kept at ${kept.join(', ')} s`);
});

// Captions over the lower part of the picture, a new one every two to four seconds with now and
// then a second without: what the page reports (shares of the picture) and the picture itself.
function captioned(frames, seed = 5) {
  const rnd = random(seed),
    out = [];
  let until = 0,
    caption = null,
    dots = 0;
  frames.forEach((pixels, t) => {
    if (t >= until) {
      caption = caption && rnd() < 0.3 ? null : { lines: rnd() < 0.5 ? 1 : 2, w: 30 + rnd() * 30 };
      until = t + (caption ? 2 + Math.floor(rnd() * 3) : 1);
      dots = Math.floor(rnd() * 1e6);
    }
    if (!caption) return out.push({ pixels, boxes: [] });
    const h = caption.lines * 4,
      w = Math.round(caption.w),
      x = Math.round((W - w) / 2),
      y = H - 4 - h,
      img = pixels.slice(),
      ink = random(dots);
    box(img, x, y, w, h, 20);
    for (let k = 0; k < w * caption.lines; k++)
      img[(y + 1 + Math.floor(ink() * (h - 2))) * W + x + 1 + Math.floor(ink() * (w - 2))] = 230;
    out.push({ pixels: img, boxes: [{ x: x / W, y: y / H, width: w / W, height: h / H }] });
  });
  return out;
}
// As `run`, with what the page reports of its captions.
function runCaptioned(shots, tracker = new VisualTracker(), told = true) {
  const kept = [];
  shots.forEach(({ pixels, boxes }, i) => {
    if (!tracker.observe(pixels, false, i * 1000, told ? boxes : [])) return;
    tracker.keep(pixels, false, i * 1000);
    kept.push(i);
  });
  return kept;
}

test('captions drawn over a still slide make no screenshots of their own', () => {
  const rnd = random(31),
    still = [slide(4, 5), slide(9, 4, { background: 40 })].map(img =>
      Array.from({ length: 180 }, () => camera(img, rnd))
    );
  for (const frames of still) {
    assert.deepEqual(run(frames), [0], 'one without captions');
    assert.ok(
      runCaptioned(captioned(frames), undefined, false).length > 2,
      'several, when the page doesn’t say where they are'
    );
    assert.deepEqual(runCaptioned(captioned(frames)), [0], 'one with them');
  }
});

test('what really changes is kept as soon with captions as without', () => {
  const rnd = random(32),
    first = slide(4, 5),
    // A box drawn on the slide, and later one line at the very bottom, beside the captions.
    marked = first.slice(),
    output = [];
  box(marked, 60, 14, 20, 12, 120);
  output.push(...marked);
  box(output, 0, 48, 14, 6, 60);
  const frames = [
      ...Array.from({ length: 21 }, () => camera(first, rnd)),
      ...Array.from({ length: 24 }, () => camera(marked, rnd)),
      ...Array.from({ length: 24 }, () => camera(output, rnd)),
      ...Array.from({ length: 24 }, () => camera(slide(77, 6), rnd))
    ],
    plain = run(frames),
    withCaptions = runCaptioned(captioned(frames));
  assert.equal(plain.length, 4);
  assert.equal(withCaptions.length, 4, withCaptions.join());
  withCaptions.forEach((at, i) => assert.ok(Math.abs(at - plain[i]) <= 3, `${at} for ${plain[i]}`));
});

test('content that a caption hid is kept once the caption leaves; a plain background is not', () => {
  const rnd = random(33),
    plain = slide(4, 3),
    // The last line of a terminal, right where the captions are.
    detailed = plain.slice(),
    boxes = [{ x: 0.2, y: 0.8, width: 0.6, height: 0.13 }],
    under = img => {
      const covered = img.slice();
      box(covered, 19, 43, 58, 7, 20);
      return covered;
    },
    shots = img => [
      ...Array.from({ length: 12 }, () => ({ pixels: camera(under(img), rnd), boxes })),
      ...Array.from({ length: 12 }, () => ({ pixels: camera(img, rnd), boxes: [] })),
      ...Array.from({ length: 12 }, () => ({ pixels: camera(under(img), rnd), boxes })),
      ...Array.from({ length: 12 }, () => ({ pixels: camera(img, rnd), boxes: [] }))
    ];
  for (let x = 20; x < 76; x += 3) box(detailed, x, 45, 2, 3, 60);
  assert.deepEqual(runCaptioned(shots(plain)), [0]);
  const kept = runCaptioned(shots(detailed));
  assert.equal(kept.length, 2, kept.join());
  assert.ok(kept[1] >= 12 && kept[1] <= 16, 'once, when it first shows');
  // A restart in between doesn't take the slide again, nor forget what is still hidden.
  const before = new VisualTracker(),
    all = shots(detailed);
  assert.deepEqual(runCaptioned(all.slice(0, 12), before), [0]);
  const after = new VisualTracker().restore(structuredClone(before.snapshot()));
  assert.equal(runCaptioned(all.slice(0, 12), after).length, 0);
  assert.equal(runCaptioned(all.slice(12), after).length, 1);
});

test('the cells under captions: every cell a box touches, and no report that covers too much', () => {
  const cells = boxes => {
    const found = captionCells(boxes);
    return found && [...found.keys()].filter(c => found[c]);
  };
  assert.equal(cells([]), null);
  assert.equal(cells(undefined), null);
  assert.deepEqual(cells([{ x: 0.5, y: 0.9, width: 0.05, height: 0.05 }]), [8 * 16 + 8]);
  assert.deepEqual(cells([{ x: -0.2, y: 0.95, width: 0.3, height: 0.4 }]), [128, 129]);
  assert.equal(cells([{ x: 0, y: 0, width: 1, height: 1 }]), null, 'the whole picture');
  assert.equal(cells([{ x: NaN, y: 0, width: 1, height: 1 }]), null);
  assert.equal(cells([{ x: 1.2, y: 0.5, width: 0.1, height: 0.1 }]), null, 'beside it');
});

test('the per-minute cap holds and a returning slide is not taken twice', () => {
  const rnd = random(3),
    look = random(17),
    frames = [];
  // A different-looking slide every 3 seconds for two minutes: each one is a full-scene change.
  let current;
  for (let t = 0; t < 120; t++) {
    if (t % 3 === 0)
      current = slide(100 + t, 3 + Math.floor(look() * 6), {
        background: 20 + Math.floor(look() * 215)
      });
    frames.push(camera(current, rnd));
  }
  const kept = run(frames);
  for (const t of kept) {
    const window = kept.filter(k => k > t - 60 && k <= t);
    assert.ok(window.length <= CAPTURE_RULES.perMinute, `${window.length} in the minute to ${t}`);
  }
  assert.ok(kept.length >= 2 * CAPTURE_RULES.perMinute - 1, `kept ${kept.length}`);
  // Slides of one template every 5 seconds: the gap, not the motion rule, sets the pace.
  const deck = [];
  for (let t = 0; t < 120; t++) deck.push(camera(slide(200 + Math.floor(t / 5)), rnd));
  assert.ok(run(deck).length >= 10);
  // Slides A, B, A, B: each is kept once.
  const flips = [];
  for (let t = 0; t < 40; t++) flips.push(camera(slide(Math.floor(t / 5) % 2 ? 2 : 1), rnd));
  assert.equal(run(flips).length, 2);
});

test('manual capture is never limited and does not use the automatic allowance', () => {
  const tracker = new VisualTracker(),
    still = slide(1);
  for (let i = 0; i < 20; i++) {
    assert.equal(tracker.observe(still, true, i * 100), true);
    tracker.keep(still, true, i * 100);
  }
  assert.equal(tracker.autoTimes.length, 0);
  // A new slide right after the manual captures is still taken automatically once it settles.
  const next = slide(2);
  assert.equal(tracker.observe(next, false, 3000), false);
  tracker.observe(next, false, 4000);
  assert.equal(tracker.observe(next, false, 5000), true);
});

test('a small exposure shift is not a change; a dark slide replacing a light one is', () => {
  const a = slide(1);
  assert.equal(
    changedCells(
      a,
      a.map(v => v + 10)
    ).some(Boolean),
    false
  );
  assert.ok(changedCells(a, slide(1, 6, { background: 20 })).filter(Boolean).length > 100);
  assert.ok(changedCells(a, blank(20)).filter(Boolean).length > 100);
});

test('crop: the player inside a tab capture of the same shape', () => {
  // A 1280×800 tab captured at device pixel ratio 2.
  const area = cropArea(
    { x: 40, y: 80, width: 800, height: 450 },
    { width: 1280, height: 800 },
    { width: 2560, height: 1600 }
  );
  assert.deepEqual(
    { sx: area.sx, sy: area.sy, sw: area.sw, sh: area.sh },
    { sx: 80, sy: 160, sw: 1600, sh: 900 }
  );
  assert.deepEqual([area.width, area.height], [1280, 720]);
});

test('crop: a tab narrowed by the docked side panel, letterboxed in the capture frame', () => {
  // The capture keeps its 16:10 frame while the tab became 900×1000: Chrome centres the tab
  // between black bars. Scaling x by 2880/900 and y by 1800/1000 separately would cut the wrong
  // area.
  const area = cropArea(
    { x: 0, y: 56, width: 900, height: 506.25 },
    { width: 900, height: 1000 },
    { width: 2880, height: 1800 }
  );
  const scale = 1800 / 1000,
    left = (2880 - 900 * scale) / 2;
  assert.equal(area.sx, left);
  assert.equal(area.sy, 56 * scale);
  assert.equal(area.sw, 900 * scale);
  assert.ok(Math.abs(area.sw / area.sh - 16 / 9) < 1e-9, 'keeps the player shape');
  assert.ok(Math.abs(area.width / area.height - 16 / 9) < 0.01);
  assert.ok(area.width <= 1280 && area.height <= 720);
  // A pillarboxed wide tab (bars above and below) works the same way.
  const wide = cropArea(
    { x: 100, y: 100, width: 640, height: 480 },
    { width: 2000, height: 800 },
    { width: 1920, height: 1080 }
  );
  assert.equal(wide.sx, 100 * 0.96);
  assert.equal(wide.sy, (1080 - 800 * 0.96) / 2 + 100 * 0.96);
  assert.ok(Math.abs(wide.width / wide.height - 4 / 3) < 0.01);
});

test('crop: never upscales, and refuses a player that is not fully in view', () => {
  const small = cropArea(
    { x: 0, y: 0, width: 320, height: 180 },
    { width: 640, height: 360 },
    { width: 640, height: 360 }
  );
  assert.deepEqual([small.width, small.height], [320, 180]);
  const view = { width: 1000, height: 800 },
    frame = { width: 1000, height: 800 };
  assert.equal(cropArea({ x: 0, y: 500, width: 800, height: 450 }, view, frame), null);
  assert.equal(cropArea({ x: -50, y: 0, width: 800, height: 450 }, view, frame), null);
  assert.equal(cropArea({ x: 0, y: 0, width: 30, height: 20 }, view, frame), null);
  assert.equal(cropArea({ x: 0, y: 0, width: 800, height: 450 }, view, { width: 0 }), null);
});

// A page with two embedded frames, as content.js measures it: a player drawn at half its own
// size, and a second frame below it.
const embedding = {
  viewport: { width: 1280, height: 800 },
  iframes: [
    { url: 'https://player.test/embed/1', x: 100, y: 200, width: 640, height: 360 },
    { url: 'https://ads.test/banner', x: 100, y: 600, width: 728, height: 90 }
  ]
};
test('embedded player: a frame drawn at another size is mapped to where the page shows it', () => {
  // The frame measures 1280×720 of its own pixels; its picture sits in from its edges.
  const player = {
    url: 'https://player.test/embed/1',
    rect: { x: 40, y: 20, width: 1200, height: 675 },
    viewport: { width: 1280, height: 720 }
  };
  const mapped = framePlayer(embedding, player);
  assert.deepEqual(mapped, {
    rect: { x: 120, y: 210, width: 600, height: 337.5 },
    viewport: { width: 1280, height: 800 }
  });
  // The crop of a 2× capture is that part of the tab, at the player's shape.
  const area = cropArea(mapped.rect, mapped.viewport, { width: 2560, height: 1600 });
  assert.deepEqual([area.sx, area.sy, area.sw, area.sh], [240, 420, 1200, 675]);
});

test('embedded player: with several frames, the one with the player’s address is used', () => {
  const player = {
    url: 'https://ads.test/banner',
    rect: { x: 0, y: 0, width: 728, height: 90 },
    viewport: { width: 728, height: 90 }
  };
  assert.deepEqual(framePlayer(embedding, player).rect, { x: 100, y: 600, width: 728, height: 90 });
  // Two frames with one address can't be told apart: the first on the page is used.
  const twice = {
    ...embedding,
    iframes: [embedding.iframes[1], { ...embedding.iframes[1], y: 20 }]
  };
  assert.equal(framePlayer(twice, player).rect.y, 600);
});

test('embedded player: a frame whose address the page doesn’t name stands for the whole tab', () => {
  const player = {
    url: 'https://player.test/embed/1?session=redirected',
    rect: { x: 40, y: 20, width: 1200, height: 675 },
    viewport: { width: 1280, height: 720 }
  };
  for (const root of [embedding, { viewport: embedding.viewport }])
    assert.deepEqual(framePlayer(root, player), {
      rect: { x: 0, y: 0, width: 1280, height: 800 },
      viewport: { width: 1280, height: 800 },
      wholeTab: true
    });
});

test('crop: a measurement that is not a finite number gives no crop', () => {
  const view = { width: 1000, height: 800 },
    frame = { width: 1000, height: 800 };
  assert.equal(cropArea({ x: NaN, y: 0, width: 800, height: 450 }, view, frame), null);
  assert.equal(cropArea({ x: 0, y: 0, width: Infinity, height: 450 }, view, frame), null);
  assert.equal(
    cropArea({ x: 0, y: 0, width: 800, height: 450 }, view, { width: NaN, height: 800 }),
    null
  );
});

// A different-looking slide every 4 seconds: every change is a full-scene change.
function flipping(seconds, seed = 31) {
  const rnd = random(seed),
    look = random(seed + 1),
    frames = [];
  let current;
  for (let t = 0; t < seconds; t++) {
    if (t % 4 === 0)
      current = slide(500 + t, 2 + Math.floor(look() * 7), {
        background: 20 + Math.floor(look() * 215)
      });
    frames.push(camera(current, rnd));
  }
  return frames;
}
// New bullets on one slide every 3 seconds (the thumbnail shows seven), a new slide every 30 s.
function building(seconds, seed = 33) {
  const rnd = random(seed);
  return Array.from({ length: seconds }, (_, t) =>
    camera(slide(40 + Math.floor(t / 30), 1 + Math.floor((t % 30) / 3)), rnd)
  );
}

test('the gap and the cap follow the learner’s settings', () => {
  // Gap 0, cap 30: partial changes are kept as soon as they settle.
  const open = new VisualTracker();
  open.limit({ gapSeconds: 0, perMinute: 30 });
  const free = run(building(60), open);
  assert.ok(free.length >= 12, `gap 0: kept ${free.length} at ${free.join(', ')} s`);
  // Gap 20, cap 2: partial changes at least 20 s apart, at most 2 in any minute.
  const strict = new VisualTracker();
  strict.limit({ gapSeconds: 20, perMinute: 2 });
  const sparse = run(building(120), strict);
  for (let i = 1; i < sparse.length; i++)
    assert.ok(sparse[i] - sparse[i - 1] >= 20, `gap 20: ${sparse.join(', ')} s`);
  for (const t of sparse)
    assert.ok(sparse.filter(k => k > t - 60 && k <= t).length <= 2, `cap 2: ${sparse.join(', ')}`);
  // Full-scene changes skip the gap but still count toward the cap.
  const scenes = new VisualTracker();
  scenes.limit({ gapSeconds: 60, perMinute: 2 });
  const flips = run(flipping(120), scenes);
  assert.ok(flips.length >= 3, `scenes: ${flips.join(', ')} s`);
  assert.ok(flips[1] - flips[0] < 60, 'a scene change skips the gap');
  for (const t of flips)
    assert.ok(flips.filter(k => k > t - 60 && k <= t).length <= 2, `cap 2: ${flips.join(', ')}`);
  // A change made while recording applies from the next observation; manual capture ignores both.
  const live = new VisualTracker();
  run(flipping(10), live);
  live.limit({ gapSeconds: 60, perMinute: 1 });
  assert.deepEqual(run(flipping(30, 77), live, 10).length <= 1, true);
  const still = slide(9);
  for (let i = 0; i < 5; i++) assert.equal(live.observe(still, true, 41000 + i), true);
  // Values that make no sense keep the current rules.
  live.limit({ gapSeconds: -1, perMinute: 0 });
  assert.deepEqual([live.rules.minGapMs, live.rules.perMinute], [60000, 1]);
});

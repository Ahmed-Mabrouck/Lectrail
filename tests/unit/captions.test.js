/**
 * @file Caption tracks: content.js reads every cue of one text track and hands a
 * cue over once playback has reached its start. content.js is a classic content script, so it
 * runs here as in a page, against a stand-in player.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { addCue } from '../../extension/notes/core.js';

const source = readFileSync(new URL('../../extension/content/content.js', import.meta.url), 'utf8');
// Values built inside the page's realm, as plain values that compare across realms.
const plain = value => JSON.parse(JSON.stringify(value));

// A text track as the browser gives it: no cues while disabled; `modes` records every change.
function textTrack({ kind = 'captions', language = 'en', label = '', mode = 'disabled', cues }) {
  return {
    kind,
    language,
    label,
    modes: [],
    loaded: cues,
    current: mode,
    get mode() {
      return this.current;
    },
    set mode(value) {
      this.current = value;
      this.modes.push(value);
    },
    get cues() {
      return this.current === 'disabled' ? null : this.loaded || [];
    },
    addEventListener() {}
  };
}
const cue = (startTime, endTime, text) => ({ startTime, endTime, text });
const ranges = list => ({ length: list.length, start: i => list[i][0], end: i => list[i][1] });

// A page with one player, its tracks and, optionally, caption text on screen.
function page(tracks, { lang = 'en', onScreen = () => '', extra = {} } = {}) {
  const listeners = {};
  const video = {
    currentTime: 0,
    paused: false,
    seeking: false,
    playbackRate: 1,
    duration: 120,
    videoWidth: 0,
    videoHeight: 0,
    clientWidth: 640,
    clientHeight: 360,
    played: ranges([]),
    textTracks: Object.assign([...tracks], { addEventListener() {} }),
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 640, height: 360 }),
    addEventListener: (type, fn) => (listeners[type] ||= []).push(fn),
    fire: type => (listeners[type] || []).forEach(fn => fn({ type }))
  };
  const adapter = {
    name: 'udemy',
    courseId: () => 'course',
    course: () => 'Course',
    sidebar: () => ({}),
    heading: () => '',
    lesson: () => 'Lecture',
    pageTitle: () => '',
    section: () => ({ number: null, name: '' }),
    lecture: lesson => ({ number: null, name: lesson }),
    position: () => ({}),
    outline: () => [],
    captionText: () => onScreen(video.currentTime),
    protected: () => false,
    ...extra
  };
  const context = vm.createContext({
    URL,
    Intl,
    crypto,
    performance: { now: () => context.wall },
    wall: 0,
    location: new URL('https://www.udemy.com/course/course/learn/lecture/1'),
    innerWidth: 1280,
    innerHeight: 720,
    __lectrailAdapters: { adapterFor: () => adapter },
    document: {
      title: 'Lecture | Udemy',
      documentElement: { lang },
      addEventListener() {},
      querySelectorAll: s => (s === 'video' ? [video] : [])
    },
    getComputedStyle: () => ({}),
    addEventListener() {},
    setInterval() {}
  });
  vm.runInContext(source, context);
  const recordingSample = (recording = 'r1', language = 'English') =>
    plain(context.__lectrailSample({ recording, language }));
  // Plays from the current position to `to` at `rate`, one timeupdate per 250 ms of wall time.
  const play = (to, rate = 1) => {
    video.playbackRate = rate;
    while (video.currentTime < to) {
      const from = video.currentTime;
      video.currentTime = Math.min(to, from + 0.25 * rate);
      context.wall += 250;
      video.played = ranges([[0, video.currentTime]]);
      video.fire('timeupdate');
    }
  };
  const seek = to => {
    video.currentTime = to;
    video.fire('seeking');
  };
  return {
    video,
    context,
    sample: recordingSample,
    play,
    seek,
    helpers: context.__lectrailCaptions
  };
}

// One cue every 1.5 s for two minutes, with a 0.2 s cue in every tenth slot.
const LECTURE = Array.from({ length: 80 }, (_, i) =>
  cue(i * 1.5, i * 1.5 + (i % 10 === 3 ? 0.2 : 1.4), `Sentence ${i + 1}.`)
);
const reached = to => LECTURE.filter(c => c.startTime <= to).map(c => c.text);
const texts = cues => [...cues].map(c => c.text);

test('the track: the one shown, else the note language, then the page language, else the first with cues', () => {
  const { helpers } = page([]);
  const { chooseTrack, matchesLanguage } = helpers;
  const en = textTrack({ language: 'en', label: 'English', cues: [cue(0, 1, 'Hi')] }),
    fr = textTrack({ language: 'fr', label: 'Français', cues: [cue(0, 1, 'Salut')] }),
    de = textTrack({ language: 'de', label: '' }),
    chapters = textTrack({ kind: 'chapters', language: 'en', mode: 'showing' });
  assert.equal(chooseTrack([en, fr, chapters], { language: 'French' }), fr, 'note language');
  fr.mode = 'showing';
  assert.equal(chooseTrack([en, fr], { language: 'English' }), fr, 'the learner’s track first');
  fr.mode = 'disabled';
  assert.equal(chooseTrack([fr, de], { language: 'Thai', pageLanguage: 'de-AT' }), de, 'page');
  assert.equal(chooseTrack([fr, de], { language: 'Thai' }), fr, 'else the first');
  const loading = textTrack({ language: 'it', mode: 'hidden', cues: [] });
  assert.equal(chooseTrack([fr, loading], {}), loading, 'one loading before switching another on');
  const ready = textTrack({ language: 'es', mode: 'hidden', cues: [cue(0, 1, 'Hola')] });
  assert.equal(chooseTrack([loading, ready], {}), ready, 'a track with cues first');
  assert.equal(chooseTrack([loading, ready], { skip: t => t === ready }), loading, 'skipped');
  assert.equal(chooseTrack([chapters], {}), undefined, 'only captions and subtitles count');
  // The note language is a name people type; tracks give a code and a label.
  for (const [track, wanted] of [
    [{ language: 'en-GB' }, 'English'],
    [{ language: 'en', label: '' }, 'english'],
    [{ language: '', label: 'English [CC]' }, 'English'],
    [{ language: 'fr' }, 'Français'],
    [{ language: 'fr-CA' }, 'French'],
    [{ language: 'de' }, 'Deutsch'],
    [{ language: 'pt-BR' }, 'pt'],
    [{ language: 'en' }, 'en-US']
  ])
    assert.equal(matchesLanguage(track, wanted), true, JSON.stringify([track, wanted]));
  for (const [track, wanted] of [
    [{ language: 'fr', label: 'Français' }, 'English'],
    [{ language: 'en', label: 'English' }, ''],
    [{ language: 'zz-not-a-code' }, 'English']
  ])
    assert.equal(matchesLanguage(track, wanted), false, JSON.stringify([track, wanted]));
});

test('a cue is due once the furthest position reaches its start, once, and after where another track left off', () => {
  const { takeDue } = page([]).helpers;
  const state = { furthest: 3, from: -Infinity, released: new Set() };
  const cues = [cue(0, 1, 'a'), cue(1.5, 1.7, 'b'), cue(3, 4, 'c'), cue(3.1, 4, 'd')];
  assert.deepEqual(texts(takeDue(cues, state)), ['a', 'b', 'c'], 'a start at the position is due');
  assert.deepEqual(texts(takeDue(cues, state)), [], 'never twice');
  state.furthest = 10;
  assert.deepEqual(texts(takeDue(cues, state)), ['d']);
  // Identical cues (a track rebuilt by the player) count once.
  assert.deepEqual(texts(takeDue([cue(0, 1, 'a')], state)), []);
  const other = { furthest: 10, from: 3, released: new Set() };
  assert.deepEqual(texts(takeDue(cues, other)), ['d'], 'only after where the last track ended');
});

test('a seek back counts the position playback had reached, not only the last reading', () => {
  const { reachedBeforeSeek } = page([]).helpers;
  const last = { at: 20, wall: 1000, rate: 2, playing: true };
  // 200 ms after the last reading at 2×: the played range ends at 20.4, where the seek began.
  assert.equal(reachedBeforeSeek(ranges([[0, 20.4]]), last, 1200), 20.4);
  // The range merges with an earlier play to 60 s: the clock bounds it.
  assert.ok(Math.abs(reachedBeforeSeek(ranges([[0, 60]]), last, 1200) - 20.45) < 1e-9);
  assert.equal(reachedBeforeSeek(ranges([[0, 60]]), { ...last, playing: false }, 9000), 20);
  assert.equal(reachedBeforeSeek(ranges([[30, 60]]), last, 1200), 20, 'no range: the reading');
  assert.equal(reachedBeforeSeek(ranges([]), null, 0), -Infinity);
});

test('captions off, 2× and a forward seek: every cue up to the furthest position, exact, once, never ahead', () => {
  const en = textTrack({ language: 'en', label: 'English', cues: LECTURE }),
    fr = textTrack({ kind: 'subtitles', language: 'fr', label: 'Français', cues: [] });
  const { video, sample, play, seek } = page([fr, en]);
  const got = [];
  const take = () => {
    const s = sample();
    // Never a cue ahead of the position playback reached.
    for (const c of s.cues) assert.ok(c.start <= video.currentTime + 1e-9, JSON.stringify(c));
    got.push(...s.cues);
  };
  take();
  // The note language's track is loaded hidden; nothing is shown and nothing else is touched.
  assert.deepEqual([en.modes, fr.modes], [['hidden'], []]);
  for (const to of [2, 4, 6, 8, 10, 12, 14]) {
    play(to, 2);
    take();
  }
  // A forward seek hands over the skipped stretch too, but nothing beyond the new position.
  seek(40);
  play(41, 2);
  take();
  assert.deepEqual(texts(got), reached(41));
  // A seek back brings nothing twice; the track's cues ahead still wait for playback.
  seek(5);
  play(12, 2);
  take();
  assert.deepEqual(texts(got), reached(41));
  play(46, 2);
  take();
  assert.deepEqual(texts(got), reached(46));
  // Exact times, every source the track, no duplicates.
  const times = new Map(LECTURE.map(c => [c.text, [c.startTime, c.endTime]]));
  for (const c of got) assert.deepEqual([c.start, c.end], times.get(c.text));
  assert.ok(got.every(c => c.source === 'player captions'));
  assert.equal(new Set(got.map(c => c.id)).size, got.length);
  assert.deepEqual(en.modes, ['hidden'], 'never made to show');
});

test('a cue that started just before a seek back is collected', () => {
  const en = textTrack({ cues: [cue(0, 1, 'a'), cue(9.9, 11, 'b'), cue(10.5, 11, 'c')] });
  const { video, context, sample, play } = page([en]);
  sample();
  play(9.75, 2);
  // 100 ms later (no timeupdate yet) the learner seeks back; playback had reached 9.95.
  context.wall += 100;
  video.played = ranges([[0, 9.95]]);
  video.currentTime = 2;
  video.fire('seeking');
  assert.deepEqual(texts(sample().cues), ['b']);
});

test('a track the learner shows is read and left as it is', () => {
  const en = textTrack({ language: 'en', label: 'English', cues: LECTURE }),
    fr = textTrack({ language: 'fr', mode: 'showing', cues: [cue(0, 2, 'Bonjour.')] });
  const { sample } = page([en, fr]);
  assert.deepEqual(texts(sample().cues), ['Bonjour.']);
  assert.deepEqual([en.modes, fr.modes, fr.mode], [[], [], 'showing']);
});

test('a lecture resumed part-way hands over what came before; the lesson keeps one copy', () => {
  const en = textTrack({ mode: 'hidden', cues: LECTURE });
  const { video, sample, play } = page([en]);
  video.currentTime = 30;
  const first = sample('first').cues;
  assert.deepEqual(texts(first), reached(30), 'a lecture opened at 0:30');
  play(36);
  const lesson = [];
  for (const c of [...first, ...sample('first').cues]) addCue(lesson, c);
  // The next recording (a resume) at 0:33 hands over everything up to there again; what the
  // lesson already holds (same text, same start) is not added twice.
  video.currentTime = 33;
  const again = sample('second').cues;
  assert.deepEqual(texts(again), reached(33));
  assert.equal(again.map(c => addCue(lesson, c)).filter(Boolean).length, 0);
  assert.deepEqual(texts(lesson), reached(36));
});

test('samples that name no recording carry no cues and take none away', () => {
  const en = textTrack({ mode: 'hidden', cues: LECTURE });
  const { video, context, sample, play } = page([en]);
  video.currentTime = 3;
  assert.deepEqual(plain(context.__lectrailSample()).cues, [], 'before recording');
  sample();
  play(6);
  assert.deepEqual(plain(context.__lectrailSample()).cues, [], 'the study window’s sample');
  assert.deepEqual(texts(sample().cues), reached(6).slice(reached(3).length));
});

test('a recording that stops asking stops collecting', () => {
  const en = textTrack({ mode: 'hidden', cues: LECTURE });
  const { video, context, sample, play } = page([en]);
  vm.runInContext('Date.now = () => globalThis.clock', context);
  context.clock = 0;
  sample();
  context.clock = 60000;
  play(20);
  // Nothing piled up while no recording asked; the next sample of it collects what is due.
  video.currentTime = 4;
  assert.deepEqual(texts(sample().cues), reached(4).slice(reached(0).length));
});

test('captions read from the screen while the track loaded are not collected twice', () => {
  const en = textTrack({ cues: [] });
  const shown = { 0: 'Sentence 1.', 1: 'Sentence 1.', 2: 'Sentence 2.' };
  const { video, sample, play } = page([en], {
    onScreen: at => shown[Math.floor(at)] || ''
  });
  // The track is switched on but has no cues yet: the screen is read meanwhile.
  const first = sample().cues;
  assert.deepEqual(
    first.map(c => [c.text, c.source]),
    [['Sentence 1.', 'visible captions (approximate time)']]
  );
  play(2.5);
  // Its cues arrive: the sentence already handed over is not collected again, and the one still
  // waiting gives way to the track's exact copy.
  en.loaded = LECTURE;
  play(2.75);
  const next = sample().cues;
  assert.deepEqual(
    next.map(c => [c.text, c.source, c.start]),
    [['Sentence 2.', 'player captions', 1.5]]
  );
  // With track cues, the screen is no longer read.
  shown[3] = 'Sentence 3.';
  play(3.5);
  assert.deepEqual(
    sample().cues.map(c => c.source),
    ['player captions']
  );
  assert.equal(video.currentTime, 3.5);
});

test('another track carries on where the last one left off, so nothing comes twice', () => {
  const en = textTrack({ language: 'en', label: 'English', cues: LECTURE }),
    fr = textTrack({ language: 'fr', cues: LECTURE.map(c => ({ ...c, text: 'FR ' + c.text })) });
  const { sample, play } = page([en, fr]);
  play(6);
  const before = texts(sample().cues);
  assert.deepEqual(before, reached(6));
  // The learner turns French captions on.
  fr.mode = 'showing';
  play(9);
  assert.deepEqual(
    texts(sample().cues),
    reached(9)
      .slice(before.length)
      .map(t => 'FR ' + t)
  );
});

test('a track the page turns off after Lectrail hid it stays off; each sentence is collected once', () => {
  const en = textTrack({ cues: LECTURE });
  // The player draws the current sentence itself, whatever the track's mode.
  const { sample, play } = page([en], {
    onScreen: at => LECTURE.find(c => c.startTime <= at && at < c.endTime)?.text || ''
  });
  assert.deepEqual(texts(sample().cues), ['Sentence 1.']);
  assert.deepEqual(en.modes, ['hidden']);
  en.mode = 'disabled';
  play(3);
  // The screen is read instead; the sentence the track already gave is not taken again.
  const onScreen = sample().cues;
  assert.deepEqual(en.modes, ['hidden', 'disabled'], 'not switched on again');
  assert.deepEqual(
    [...new Set(onScreen.map(c => c.text + ' / ' + c.source))],
    [
      'Sentence 2. / visible captions (approximate time)',
      'Sentence 3. / visible captions (approximate time)'
    ]
  );
  // The learner turns the captions on, then off: the track is theirs again, and may be hidden.
  // Its copies of what the screen gave are not collected.
  en.mode = 'showing';
  play(4);
  en.mode = 'disabled';
  play(5);
  assert.deepEqual(en.modes, ['hidden', 'disabled', 'showing', 'disabled', 'hidden']);
  assert.deepEqual(
    sample().cues.map(c => [c.text, c.source]),
    [['Sentence 4.', 'player captions']]
  );
});

// YouTube: rolling captions, the transcript panel and ads.
const words = text => text.split(' ');
test('rolling captions keep each line once, without the words of the line before', () => {
  const { RollingCaptions } = page([]).helpers;
  const rolling = new RollingCaptions();
  const lines = [];
  const show = (text, at) => lines.push(...rolling.feed(text, at).map(l => l.text));
  show('the model learns from data', 1);
  show('the model learns from data and then', 2);
  show('the model learns from data and then it predicts.', 3);
  show('and then it predicts. We check the error', 4);
  show('We check the error against the label.', 5);
  show('against the label.', 6);
  show('', 8);
  assert.deepEqual(lines, [
    'the model learns from data and then it predicts.',
    'We check the error against the label.'
  ]);
});
test('a line that starts with the word the last one ended on is not cut', () => {
  const { RollingCaptions } = page([]).helpers;
  const rolling = new RollingCaptions({ maxWords: 3 });
  const lines = [];
  for (const [t, at] of [
    ['I like it so', 1],
    ['so many things happen', 2]
  ])
    lines.push(...rolling.feed(t, at));
  lines.push(...rolling.flush());
  assert.equal(
    lines.map(l => l.text).join(' '),
    'I like it so so many things happen',
    'a one-word overlap that is neither display whole is kept'
  );
});
test('a line waits no longer than the idle time, and a pause or seek finishes it', () => {
  const { RollingCaptions } = page([]).helpers;
  const a = new RollingCaptions();
  none(a.feed('no end mark here', 10));
  none(a.feed('no end mark here', 11));
  assert.equal(a.feed('no end mark here', 12.5)[0].text, 'no end mark here');
  none(a.feed('no end mark here', 20));
  const b = new RollingCaptions();
  b.feed('first part', 1);
  assert.equal(b.flush()[0].text, 'first part');
  none(b.flush());
});
test('a long run of words is cut into lines of at most maxWords', () => {
  const { RollingCaptions } = page([]).helpers;
  const rolling = new RollingCaptions({ maxWords: 4 });
  const out = rolling.feed('one two three four five six', 1);
  assert.equal(out[0].text, 'one two three four five six', 'a display is taken whole');
  none(rolling.feed('five six seven', 2));
});

// A YouTube-shaped page: a rolling box of the lines a lecture says, and optionally the panel.
function youtubePage({ rows = () => [], ad = () => false } = {}) {
  const lecture = [
    ['Welcome to the course on gradient descent.', 0],
    ['Today we look at how a model learns from its errors.', 3],
    ['First we define the loss function.', 7],
    ['Then we take its derivative with respect to each weight.', 10],
    ['That derivative points uphill.', 14],
    ['So we step the opposite way.', 17]
  ];
  let box = '';
  const p = page([], {
    extra: {
      name: 'youtube',
      rolling: true,
      hasAds: true,
      captionText: () => box,
      transcript: () => rows(p.video.currentTime),
      ad: () => ad(p.video.currentTime)
    }
  });
  // The box shows the last two lines said, word by word as an automatic caption grows.
  const spoken = [];
  for (const [text, start] of lecture)
    words(text).forEach((w, i, all) =>
      spoken.push({ at: start + (i / all.length) * 2.5, word: w, line: text })
    );
  const show = at => {
    const upto = spoken.filter(s => s.at <= at);
    const lines = [];
    for (const s of upto)
      if (lines.at(-1)?.text !== s.line) lines.push({ text: s.line, words: [s.word] });
      else lines.at(-1).words.push(s.word);
    box = lines
      .slice(-2)
      .map(l => l.words.join(' '))
      .join(' ');
  };
  return { ...p, lecture, show, box: () => box };
}
const none = value => assert.deepEqual(plain(value), []);
const joined = cues => cues.map(c => c.text).join(' ');

test('YouTube rolling captions: every spoken word once, in order', () => {
  const y = youtubePage();
  y.sample();
  const cues = [];
  while (y.video.currentTime < 20) {
    y.play(Math.min(20, y.video.currentTime + 0.25));
    y.show(y.video.currentTime);
    y.video.fire('timeupdate');
    if (Math.round(y.video.currentTime * 4) % 4 === 0) cues.push(...y.sample().cues);
  }
  y.video.fire('pause');
  cues.push(...y.sample().cues);
  const said = y.lecture.map(l => l[0]).join(' ');
  const got = joined(cues);
  assert.equal(got, said, 'whole lines, nothing repeated, nothing missing');
  assert.ok(cues.every(c => c.source === 'visible captions (merged lines)'));
  assert.ok(cues.length >= 4, 'collected as lines, not word by word');
});

test('the transcript panel: rows with their times, released up to the furthest position', () => {
  const rows = [
    { start: 0, text: 'Welcome to the course.' },
    { start: 4, text: 'Today is gradient descent.' },
    { start: 9, text: 'First, the loss.' },
    { start: 30, text: 'Not said yet.' }
  ];
  const y = youtubePage({ rows: () => rows });
  let cues = y.sample().cues;
  y.play(5);
  cues = [...cues, ...y.sample().cues];
  assert.deepEqual(plain(cues.map(c => [c.start, c.end, c.text, c.source])), [
    [0, 4, 'Welcome to the course.', 'transcript panel'],
    [4, 9, 'Today is gradient descent.', 'transcript panel']
  ]);
  y.seek(12);
  y.video.played = ranges([
    [0, 5],
    [12, 12]
  ]);
  cues = y.sample().cues;
  assert.deepEqual(
    plain(cues.map(c => c.text)),
    ['First, the loss.'],
    'a forward seek keeps what came before, never what is ahead'
  );
  none(y.sample().cues);
});

test('rows of the last video, still on the page after the address changes, are not read', () => {
  let rows = [{ start: 0, text: 'The old video.' }];
  const y = youtubePage({ rows: () => rows });
  const first = y.sample().cues;
  y.play(2);
  assert.equal(first.length + y.sample().cues.length, 1);
  y.context.location = new URL('https://www.udemy.com/course/course/learn/lecture/2');
  y.video.currentTime = 0;
  y.video.played = ranges([[0, 0]]);
  y.play(2);
  none(y.sample().cues);
  rows = [{ start: 0, text: 'The new video.' }];
  assert.deepEqual(plain(y.sample().cues.map(c => c.text)), ['The new video.']);
});

test('the last lecture’s video, still on the page after the address changes, gives the next one nothing', () => {
  const next = [cue(0, 1, 'The next lecture.'), cue(50, 51, 'Much later.')],
    goTo = p =>
      (p.context.location = new URL('https://www.udemy.com/course/course/learn/lecture/2'));
  // `hasAds`: YouTube, where a change of media at one address is an ad's.
  for (const extra of [{}, { hasAds: true, ad: () => false }]) {
    const p = page([textTrack({ mode: 'hidden', cues: LECTURE })], { extra });
    const first = p.sample().cues;
    p.play(60);
    assert.deepEqual(texts([...first, ...p.sample().cues]), reached(60));
    // The address changes first: the old video plays on for a second.
    goTo(p);
    p.play(61);
    p.video.textTracks[0].loaded = next;
    p.video.currentTime = 0;
    p.video.fire('emptied');
    p.play(2);
    assert.deepEqual(texts(p.sample().cues), ['The next lecture.']);
  }
  // Another player element takes its place.
  const p = page([textTrack({ mode: 'hidden', cues: LECTURE })]);
  p.sample();
  p.play(60);
  p.sample();
  goTo(p);
  p.play(61);
  const other = page([textTrack({ mode: 'hidden', cues: next })]).video;
  other.currentTime = 2;
  p.context.document.querySelectorAll = s => (s === 'video' ? [other] : []);
  assert.deepEqual(texts(p.sample().cues), ['The next lecture.']);
});

test('panel rows and rolling captions of one stretch are not both collected', () => {
  const rows = [{ start: 0, text: 'Welcome to the course on gradient descent.' }];
  let open = false;
  const y = youtubePage({ rows: () => (open ? rows : []) });
  y.sample();
  while (y.video.currentTime < 3) {
    y.play(y.video.currentTime + 0.25);
    y.show(y.video.currentTime);
    y.video.fire('timeupdate');
  }
  // The panel opens before the screen's line was handed over: the row replaces it.
  open = true;
  const cues = y.sample().cues;
  assert.deepEqual(plain(cues.map(c => [c.text, c.source])), [
    ['Welcome to the course on gradient descent.', 'transcript panel']
  ]);
});

test('an ad: nothing collected, positions unchanged, and nothing lost when it ends', () => {
  let ad = false;
  const rows = [
    { start: 0, text: 'One.' },
    { start: 10, text: 'Two.' },
    { start: 20, text: 'Three.' }
  ];
  const y = youtubePage({ rows: () => rows, ad: () => ad });
  const start = y.sample();
  assert.equal(start.ad, false);
  y.play(5);
  assert.deepEqual(plain([...start.cues, ...y.sample().cues].map(c => c.text)), ['One.']);
  // The ad's own clock runs to 30 s: none of it is the lecture's position.
  ad = true;
  y.play(30);
  const during = y.sample();
  assert.equal(during.ad, true);
  none(during.cues);
  // The ad is over: the player returns to the lecture.
  ad = false;
  y.context.wall += 100;
  y.video.currentTime = 5.5;
  y.video.fire('timeupdate');
  assert.equal(y.sample().ad, true, 'the player is still settling');
  y.context.wall += 1000;
  y.play(12);
  const after = y.sample();
  assert.equal(after.ad, false);
  assert.deepEqual(
    plain(after.cues.map(c => c.text)),
    ['Two.'],
    'row Two was not released by the ad’s clock, and One is not repeated'
  );
});

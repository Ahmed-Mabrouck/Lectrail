/**
 * @file Measures what the note requests of the reference lectures cost, for any earlier commit and
 * for the working tree, without any API call:
 *
 *     node tests/support/measure-notes.mjs [commit] [--mode realtime|hybrid|interval] [--cleanup]
 *       [--off terms,questions,doubts] [--ranges] [--escalate] [--lean-previous]
 *
 * `commit` (any git ref, default HEAD; `.` for the working tree itself) is played with its own note
 * code, never the working tree's: its inference.js, live.js, core.js and settings.js are read from
 * git together with everything they import (the import graph is followed, so a new module needs no
 * change here) and run from a temporary folder. The working tree is played as it is. Both play
 * every lecture in tests/fixtures/lectures/ second by second (lecture-scenarios.mjs lectureDrafts):
 * the commit's trigger decides when a draft is due, its notePrompt builds the request, and the
 * fixture's recorded answer for that draft is applied with its applyDraft. The lectures carry the
 * engine's id formats (cue-<uuid>, frame-<uuid>, a UUID lesson id) in place of the fixtures'
 * readable ids, as a real run does.
 *
 * `--mode hybrid` plays the working tree in Hybrid (hybrid.js: drafts full or lean, a stretch's
 * rewrite on the interval step), with each fixture's recorded rewrite answers; a commit without
 * hybrid.js is played in Real-time, so the figures compare Hybrid against Real-time. Every lecture
 * is measured, the 20-minute `seminar` included (LONG_LECTURES), but the totals and the summary row
 * cover the six reference lectures only, so rows stay comparable between commits.
 *
 * `--mode interval` plays the working tree in Interval (interval.js: one note request per
 * `noteInterval` minutes of play time and at the lecture's end, in parts when one request can't
 * hold the evidence), with each fixture's recorded interval answers. A commit without interval.js
 * is played in Real-time, so the figures compare Interval against Real-time.
 *
 * `--cleanup` plays the working tree with the lecture-end cleanup pass on (cleanup.js): lean drafts
 * in the mode, then one cleanup request per lecture with the fixture's recorded `cleanup` answer.
 * The commit is played as it is, so `. --cleanup` compares the working tree's mode without the
 * cleanup against the same mode with it.
 *
 * `--off` plays the working tree with those note parts turned off.
 *
 * `--ranges` plays the working tree with each recorded note answer as a model following the range
 * rule writes it: runs of cues in evidenceIds and skipped as ranges, "c12-c31"
 * (lecture-scenarios.mjs rangedAnswer). The commit plays the answers as recorded.
 *
 * `--lean-previous` plays the working tree with the leaner note context (inference.js
 * NOTE_CONTEXT.leanPrevious, an internal switch that is off): the latest section in full, earlier
 * ones as headings with their code. `. --lean-previous` compares the working tree without it
 * against the same with it. The recorded answers can't show whether a model writes more repeats
 * without the earlier prose, so it also prints what it can: answers that add to or fix a section
 * sent without its prose ("blind"), and new cues most of whose words (60%) a section sent without
 * its prose already holds ("recap": evidence a model could note again without seeing it).
 *
 * Per lecture and step (draft, interval and cleanup) it prints:
 * - calls;
 * - user text characters, system prompt characters (counted on every call, though both providers
 *   cache it) and images sent;
 * - answer characters: the recorded answers as JSON. They are handwritten, so they show what a
 *   change to the schema or the merge does to what must be written, not what a model would write;
 * - coverage at the end: cues cited by a kept section, skipped, carried (left over for a later
 *   chunk), uncovered, and frames the notes never used.
 * A cell reads "before → after" when the commit and the working tree differ. Tokens are estimated
 * as characters / 4. A last table prices both at the default prices (settings.js) on each service,
 * with each step's default model (ledger.js costOf): the system prompt is read from the prompt
 * cache after a lecture's first call that wrote it, when it is long enough to be cached; images are
 * left out in one table, since each service prices them its own way, and counted in a second.
 *
 * The recorded answers use the short-id schema (action new/add/fix), so a commit whose note code
 * has no assignHandles is refused.
 *
 * `--escalate` turns code escalation on for the working tree (escalation.js): requests with
 * screenshots of code are counted and priced on the escalation step's model.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { noteStep } from '../../extension/ai/escalation.js';
import { costOf } from '../../extension/ai/ledger.js';
import { IMAGE_TOKENS } from '../../extension/ai/note-cost.js';
import { MODEL_DEFAULTS, PRICE_DEFAULTS } from '../../extension/shared/settings.js';
import {
  LECTURES,
  LONG_LECTURES,
  rangedAnswer,
  lectureDrafts,
  lectureSession,
  lectureSettings,
  lectureSteps,
  loadLecture,
  recordedAnswer,
  standInAnswer
} from './lecture-scenarios.mjs';

/**
 * The steps each mode asks of a commit: Hybrid adds the interval rewrite, and Interval is one note
 * call per interval with no live drafts. PLAYERS plays each mode.
 */
const MODES = {
  realtime: ['draft'],
  hybrid: ['draft', 'interval'],
  interval: ['draft', 'interval']
};

const args = process.argv.slice(2);
/**
 * Takes a `--name value` or `--name=value` option out of the arguments.
 *
 * @param {string} name The option, with its dashes.
 * @returns {string|null} Its value, empty when it has none; null when it isn't given.
 */
const flag = name => {
  const i = args.findIndex(a => a === name || a.startsWith(name + '='));
  if (i < 0) return null;
  const inline = args[i].includes('=');
  const value = inline ? args[i].slice(name.length + 1) : args[i + 1];
  args.splice(i, inline ? 1 : 2);
  return value ?? '';
};
const mode = flag('--mode') ?? 'realtime';
const cleanupIndex = args.indexOf('--cleanup'),
  withCleanup = cleanupIndex >= 0;
if (withCleanup) args.splice(cleanupIndex, 1);
// `--off` plays the working tree as a profile that turned those note parts off: the
// requests leave them out, and the recorded answers are counted without them, as a model that
// was not asked for them would write.
const off = (flag('--off') ?? '').split(',').filter(Boolean);
const OFF_KEYS = { terms: ['terms'], questions: ['questions'], doubts: ['uncertainties'] };
const noteParts = Object.fromEntries(
  ['terms', 'questions', 'doubts'].map(key => [key, !off.includes(key)])
);
const escalateIndex = args.indexOf('--escalate'),
  withEscalation = escalateIndex >= 0;
if (withEscalation) args.splice(escalateIndex, 1);
// The working tree's settings: `--off` and `--escalate`.
const withParts = settings => ({
  ...settings,
  ...(off.length ? { noteParts } : {}),
  ...(withEscalation && playingAfter ? { codeEscalation: true } : {})
});
let playingAfter = false;
const rangesIndex = args.indexOf('--ranges'),
  withRanges = rangesIndex >= 0;
if (withRanges) args.splice(rangesIndex, 1);
const leanIndex = args.indexOf('--lean-previous'),
  withLeanPrevious = leanIndex >= 0;
if (withLeanPrevious) args.splice(leanIndex, 1);
/**
 * A note answer as the version plays it: with ranges (`--ranges`) for the working tree.
 *
 * @param {object} v The version.
 * @param {object|undefined} answer The recorded answer.
 * @param {object} step The step it answers.
 * @returns {object|undefined} The answer to apply.
 */
const noteAnswer = (v, answer, step) =>
  v.ranged ? rangedAnswer(answer, step.input, v.inference) : answer;
const ref = args.find(a => !a.startsWith('-')) || 'HEAD';

/**
 * Runs git and returns what it prints.
 *
 * @param {...string} a The arguments.
 * @returns {string} Standard output.
 */
const git = (...a) =>
  execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * The relative modules a source file imports or re-exports, comments left out.
 *
 * @param {string} source JavaScript.
 * @returns {string[]} The specifiers.
 */
function importsOf(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\/|(^|[^:'"\\])\/\/.*$/gm, '$1');
  const found = [];
  const pattern =
    /\b(?:import|export)\b[^'";]*?\bfrom\s*['"](\.[^'"]+)['"]|\bimport\s*['"](\.[^'"]+)['"]/g;
  for (let m; (m = pattern.exec(code));) found.push(m[1] || m[2]);
  return found;
}

/**
 * The note code of a version: the working tree, or a commit, read from git with its whole import
 * graph into a temporary folder that is removed once the modules are loaded.
 *
 * @param {string|null} ref A git ref; null for the working tree.
 * @returns {Promise<object>} The modules and a label; `hybrid`, `interval` and `cleanup` are null
 *   where the version has none.
 * @throws {Error} When the version lacks a needed module or `assignHandles`.
 */
async function loadVersion(ref) {
  // The modes are read when the version has them.
  const entries = ['ai/inference.js', 'capture/live.js', 'notes/core.js', 'shared/settings.js'],
    optional = ['ai/hybrid.js', 'ai/interval.js', 'ai/cleanup.js'];
  let base, label, cleanup;
  if (ref === null) {
    base = new URL('../../extension/', import.meta.url).href;
    label = 'working tree';
  } else {
    const dir = mkdtempSync(join(tmpdir(), 'lectrail-measure-'));
    cleanup = () => rmSync(dir, { recursive: true, force: true });
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    const todo = [...entries, ...optional].map(f => 'extension/' + f),
      seen = new Set();
    while (todo.length) {
      const path = todo.pop();
      if (seen.has(path)) continue;
      seen.add(path);
      let source;
      try {
        source = git('show', `${ref}:${path}`);
      } catch {
        if (optional.some(f => path === 'extension/' + f)) continue;
        throw Error(`${ref} has no ${path}`);
      }
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), source);
      for (const spec of importsOf(source))
        todo.push(posix.normalize(posix.join(posix.dirname(path), spec)));
    }
    base = pathToFileURL(join(dir, 'extension') + '/').href;
    label = `${ref} (${git('rev-parse', '--short', ref).trim()})`;
  }
  try {
    const [inference, live, core, settings] = await Promise.all(entries.map(f => import(base + f)));
    const hybrid = await import(base + 'ai/hybrid.js').catch(() => null),
      interval = await import(base + 'ai/interval.js').catch(() => null),
      cleanup = await import(base + 'ai/cleanup.js').catch(() => null);
    if (typeof inference.assignHandles !== 'function')
      throw Error(`${label} has no assignHandles: the recorded answers can't be played on it.`);
    return { label, inference, live, core, settings, hybrid, interval, cleanup };
  } finally {
    cleanup?.();
  }
}

/**
 * A UUID made from a text, the same every time.
 *
 * @param {string} text The seed.
 * @returns {string} The UUID.
 */
const uuid = text => {
  const h = createHash('sha1').update(text).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
/**
 * A lecture with the engine's id formats.
 *
 * @param {string} name The lecture.
 * @returns {object} The fixture with new ids.
 */
function realistic(name) {
  const lecture = loadLecture(name),
    ids = new Map();
  for (const cue of lecture.cues) ids.set(cue.id, 'cue-' + uuid(name + cue.id));
  for (const frame of lecture.frames) ids.set(frame.id, 'frame-' + uuid(name + frame.id));
  return {
    ...lecture,
    session: { ...lecture.session, id: uuid(name) },
    cues: lecture.cues.map(c => ({ ...c, id: ids.get(c.id) })),
    frames: lecture.frames.map(f => ({ ...f, id: ids.get(f.id) }))
  };
}

/**
 * Real-time mode: one draft request per trigger, each recorded answer applied at once, so no call
 * overlaps another.
 *
 * @param {object} v The version.
 * @param {object} lecture The lecture.
 * @returns {{ events: object[], session: object, error: string|null }} The request events, the
 *   lesson at the end, and why it stopped early, if it did.
 */
function playRealtime(v, lecture) {
  const events = [],
    session = lectureSession(lecture);
  let error = null;
  try {
    for (const step of lectureDrafts(lecture, {
      trigger: v.live,
      prepare: v.inference.assignHandles,
      build: v.inference.inferenceInput,
      cleanup: null,
      settings: withParts(lectureSettings(lecture, 'realtime', v.settings.DEFAULTS)),
      seconds: v.settings.DEFAULTS.realtimeSeconds,
      session
    })) {
      const answer = noteAnswer(v, lecture.answers[step.index], step);
      if (!answer)
        throw Error(
          `draft ${step.index + 1} has no recorded answer (the trigger drafts more often)`
        );
      const prompt = v.inference.notePrompt(step.input);
      events.push({
        ...eventOf(noteStep(step.input), prompt, answer),
        ...leanSignal(v, step.input, answer, session)
      });
      Object.assign(session, v.inference.applyDraft(session, step.input, answer));
    }
  } catch (e) {
    error = e.message;
  }
  return { events, session, error };
}
/**
 * One request as the tables count it. The system prompt is kept for the cache in the cost table.
 *
 * @param {string} step The ledger step.
 * @param {object} prompt The request's prompt.
 * @param {object} answer The answer.
 * @returns {object} The counts.
 */
const eventOf = (step, prompt, answer) => ({
  step,
  text: prompt.text.length,
  system: prompt.system.length,
  systemText: prompt.system,
  images: prompt.images.length,
  answer: JSON.stringify(
    off.length
      ? Object.fromEntries(
          Object.entries(answer).filter(([key]) => !off.some(part => OFF_KEYS[part].includes(key)))
        )
      : answer
  ).length
});
// The repeat signal of one note request under the leaner context (--lean-previous): sections the
// answer adds to or fixes whose prose the request left out, and new cues whose words that prose
// already holds. Zero for a version played with the full context.
const RECAP_SHARE = 0.6;
/**
 * The repeat signal of one note request under the leaner context (`--lean-previous`): sections the
 * answer adds to or fixes whose prose the request left out, and new cues whose words that prose
 * already holds.
 *
 * @param {object} v The version.
 * @param {object} input The request input.
 * @param {object} answer The answer.
 * @param {object} session The lesson before the answer is applied.
 * @returns {{ blind: number, recap: number }} Zero for a version played with the full context.
 */
function leanSignal(v, input, answer, session) {
  if (!v.leanPrevious || !input?.previous) return { blind: 0, recap: 0 };
  const hidden = new Set(
      input.previous.sections.filter(s => typeof s.body !== 'string').map(s => s.id)
    ),
    refs = input.sectionRefs || {},
    bodies = (session.result?.sections || [])
      .filter(s => [...hidden].some(h => refs[h] === s.id))
      .map(s => v.inference.contentWords(s.body));
  const blind = (answer?.sections || []).filter(
    s => (s.action === 'add' || s.action === 'fix') && hidden.has(s.id)
  ).length;
  const fresh = new Set((session.processedCueIds || []).map(String));
  let recap = 0;
  for (const cue of input.cues || []) {
    if (fresh.has(cue.id)) continue;
    const words = [...v.inference.contentWords(cue.text)];
    if (words.length < 4) continue;
    if (bodies.some(body => words.filter(w => body.has(w)).length >= RECAP_SHARE * words.length))
      recap++;
  }
  return { blind, recap };
}
/**
 * Hybrid mode: the drafts, full or lean as the version's cost guard decides, and each stretch's
 * rewrite when it pays, with the fixture's recorded answers (lecture-scenarios.mjs recordedAnswer).
 * With `--escalate` the drafts save more, so rewrites come sooner than in the recorded answers, and
 * stand-ins take their place (standInAnswer).
 * A version without Hybrid plays Real-time.
 *
 * @param {object} v The version.
 * @param {object} lecture The lecture.
 * @returns {{ events: object[], session: object, error: string|null }} The request events, the
 *   lesson at the end, and why it stopped early, if it did.
 */
function playHybrid(v, lecture) {
  if (!v.hybrid) return playRealtime(v, lecture);
  const events = [],
    session = lectureSession(lecture);
  let error = null,
    drafts = 0;
  try {
    for (const step of lectureSteps(lecture, {
      mode: 'hybrid',
      trigger: v.live,
      prepare: v.inference.assignHandles,
      build: v.inference.inferenceInput,
      hybrid: v.hybrid,
      cleanup: null,
      settings: withParts(lectureSettings(lecture, 'hybrid', v.settings.DEFAULTS)),
      seconds: v.settings.DEFAULTS.realtimeSeconds,
      session
    })) {
      const rewrite = step.kind === 'rewrite',
        recorded =
          withEscalation && playingAfter
            ? standInAnswer(lecture, step, drafts)
            : recordedAnswer(lecture, step),
        answer = rewrite ? recorded : noteAnswer(v, recorded, step);
      if (!answer)
        throw Error(
          `${step.kind} ${step.index + 1} has no recorded answer (the guard decided otherwise)`
        );
      if (!rewrite) drafts++;
      const prompt = rewrite
        ? v.hybrid.rewritePrompt(step.input)
        : v.inference.notePrompt(step.input);
      events.push({
        ...eventOf(rewrite ? 'interval' : noteStep(step.input), prompt, answer),
        ...(rewrite ? {} : leanSignal(v, step.input, answer, session))
      });
      const apply = rewrite ? v.hybrid.applyRewrite : v.hybrid.applyNoteDraft;
      Object.assign(session, apply(session, step.input, answer));
    }
  } catch (e) {
    error = e.message;
  }
  return { events, session, error };
}
/**
 * Interval mode: one note request per interval (and one per part), each recorded answer applied at
 * once. A version without Interval plays Real-time.
 *
 * @param {object} v The version.
 * @param {object} lecture The lecture.
 * @returns {{ events: object[], session: object, error: string|null }} The request events, the
 *   lesson at the end, and why it stopped early, if it did.
 */
function playInterval(v, lecture) {
  if (!v.interval) return playRealtime(v, lecture);
  const events = [],
    session = lectureSession(lecture);
  let error = null;
  try {
    for (const step of lectureSteps(lecture, {
      mode: 'interval',
      trigger: v.live,
      prepare: v.inference.assignHandles,
      build: v.inference.inferenceInput,
      interval: v.interval,
      cleanup: null,
      settings: withParts(lectureSettings(lecture, 'interval', v.settings.DEFAULTS)),
      seconds: v.settings.DEFAULTS.realtimeSeconds,
      session
    })) {
      const answer = noteAnswer(v, recordedAnswer(lecture, step), step);
      if (!answer) throw Error(`interval note ${step.index + 1} has no recorded answer`);
      const prompt = v.inference.notePrompt(step.input);
      events.push({
        ...eventOf(noteStep(step.input), prompt, answer),
        ...leanSignal(v, step.input, answer, session)
      });
      Object.assign(session, v.inference.applyDraft(session, step.input, answer));
    }
  } catch (e) {
    error = e.message;
  }
  return { events, session, error };
}
/**
 * Any mode with the cleanup pass on (cleanup.js): lean drafts or Interval calls (Hybrid runs as
 * Real-time), then the lecture's cleanup with its recorded answer. A version without the cleanup
 * plays the mode as it is.
 *
 * @param {object} v The version.
 * @param {object} lecture The lecture.
 * @returns {{ events: object[], session: object, error: string|null }} The request events, the
 *   lesson at the end, and why it stopped early, if it did.
 */
function playCleanup(v, lecture) {
  if (!v.cleanup) return PLAYERS[mode](v, lecture);
  const events = [],
    session = lectureSession(lecture);
  let error = null;
  try {
    for (const step of lectureSteps(lecture, {
      mode,
      trigger: v.live,
      prepare: v.inference.assignHandles,
      build: v.inference.inferenceInput,
      hybrid: v.hybrid,
      interval: v.interval,
      cleanup: v.cleanup,
      settings: withParts(lectureSettings(lecture, mode, v.settings.DEFAULTS, { cleanup: true })),
      seconds: v.settings.DEFAULTS.realtimeSeconds,
      session
    })) {
      const cleanup = step.kind === 'cleanup',
        recorded = recordedAnswer(lecture, step),
        answer = cleanup ? recorded : noteAnswer(v, recorded, step);
      if (!answer) throw Error(`${step.kind} ${step.index + 1} has no recorded answer`);
      const prompt = cleanup
        ? v.cleanup.cleanupPrompt(step.input)
        : v.inference.notePrompt(step.input);
      events.push({
        ...eventOf(cleanup ? 'cleanup' : noteStep(step.input), prompt, answer),
        ...(cleanup ? {} : leanSignal(v, step.input, answer, session))
      });
      const apply = cleanup ? v.cleanup.applyCleanup : v.inference.applyDraft;
      Object.assign(session, apply(session, step.input, answer));
    }
  } catch (e) {
    error = e.message;
  }
  return { events, session, error };
}
const PLAYERS = { realtime: playRealtime, hybrid: playHybrid, interval: playInterval };
if (!MODES[mode]) {
  console.error(`Unknown mode "${mode}". Modes: ${Object.keys(MODES).join(', ')}.`);
  process.exit(2);
}
if (!PLAYERS[mode]) {
  console.error(`${mode} mode isn't built yet: it needs the ${MODES[mode].join(' and ')} step.`);
  process.exit(2);
}

const COLUMNS = ['calls', 'text', 'system', 'images', 'answer'];
const PROVIDERS_SHOWN = ['claude', 'openai'];
// The steps the tables show: the mode's, the escalated requests with --escalate, and the
// cleanup when it is on.
const stepsOf = [
  ...MODES[mode],
  ...(withEscalation ? ['escalation'] : []),
  ...(withCleanup ? ['cleanup'] : [])
];
const COVERAGE = ['cues', 'cited', 'skipped', 'carried', 'uncovered', 'unused'];

/**
 * Totals per step and the coverage counts of one version over every lecture.
 *
 * @param {object} v The version.
 * @param {boolean} [cleanup] Play with the cleanup pass on.
 * @returns {object[]} One row per lecture.
 */
function measure(v, cleanup = false) {
  const rows = [];
  for (const name of [...LECTURES, ...LONG_LECTURES]) {
    const lecture = realistic(name),
      { events, session, error } = (cleanup ? playCleanup : PLAYERS[mode])(v, lecture);
    const steps = {};
    for (const step of stepsOf) steps[step] = Object.fromEntries(COLUMNS.map(c => [c, 0]));
    for (const e of events) {
      const s = (steps[e.step] ??= Object.fromEntries(COLUMNS.map(c => [c, 0])));
      s.calls++;
      for (const c of COLUMNS.slice(1)) s[c] += e[c];
    }
    const cited = new Set((session.result?.sections || []).flatMap(s => s.evidenceIds)),
      ids = new Set(lecture.cues.map(c => c.id));
    const coverage = {
      cues: lecture.cues.length,
      cited: [...cited].filter(id => ids.has(id)).length,
      skipped: (session.skippedCueIds || []).length,
      carried: (session.carriedCueIds || []).length,
      uncovered: (session.uncoveredCueIds || []).length,
      unused: (session.unusedFrameIds || []).length
    };
    const signal = {
      blind: events.reduce((n, e) => n + (e.blind || 0), 0),
      recap: events.reduce((n, e) => n + (e.recap || 0), 0),
      repeats: Number(session.repeatsDropped) || 0
    };
    rows.push({ name, steps, coverage, error, events, signal });
  }
  return rows;
}

/**
 * Adds one figure over the reference lectures.
 *
 * @param {object[]} rows The rows from `measure`.
 * @param {Function} pick Gives the object of a row that holds the figure.
 * @param {string} key The figure.
 * @returns {number} The sum.
 */
const sumOf = (rows, pick, key) =>
  rows.filter(r => LECTURES.includes(r.name)).reduce((n, r) => n + (pick(r)?.[key] ?? 0), 0);
/**
 * The six reference lectures added up.
 *
 * @param {object[]} rows The rows from `measure`.
 * @returns {object} Totals in a row's shape.
 */
const total = rows => ({
  steps: Object.fromEntries(
    stepsOf.map(step => [
      step,
      Object.fromEntries(COLUMNS.map(c => [c, sumOf(rows, r => r.steps[step], c)]))
    ])
  ),
  coverage: Object.fromEntries(COVERAGE.map(c => [c, sumOf(rows, r => r.coverage, c)]))
});
/**
 * A table cell for two figures.
 *
 * @param {number|string} a The commit's.
 * @param {number|string} b The working tree's.
 * @returns {string} One value when they agree, else "a → b".
 */
const same = (a, b) => (a === b ? String(a) : `${a} → ${b}`);
/**
 * A Markdown table row.
 *
 * @param {Array} cells The cells.
 * @returns {string} The row.
 */
const line = cells => '| ' + cells.join(' | ') + ' |';
/**
 * A Markdown table.
 *
 * @param {string[]} head Column names.
 * @param {Array[]} body Rows.
 * @returns {string} The table.
 */
const table = (head, body) =>
  [line(head), line(head.map(() => '---')), ...body.map(line)].join('\n');

const earlier = await loadVersion(ref === '.' ? null : ref),
  before = measure(earlier),
  current = await loadVersion(null);
// The working tree's switch is turned on for its own measure only: `.` plays the same module.
if (withLeanPrevious) current.inference.NOTE_CONTEXT.leanPrevious = true;
playingAfter = true;
const after = measure(
  { ...current, ranged: withRanges, leanPrevious: withLeanPrevious },
  withCleanup
);
if (withLeanPrevious) current.inference.NOTE_CONTEXT.leanPrevious = false;
// A version without the mode's code is played in Real-time.
const asRealtime =
  (mode === 'hybrid' && !earlier.hybrid) || (mode === 'interval' && !earlier.interval);
const beforeLabel = earlier.label + (asRealtime ? ', Real-time' : '');
const afterLabel =
  (withCleanup ? 'working tree, cleanup on' : 'working tree') +
  (withRanges ? ', ranges' : '') +
  (withEscalation ? ', code escalation' : '') +
  (withLeanPrevious ? ', lean previous' : '');

console.log(`Note requests, ${mode} mode: ${beforeLabel} → ${afterLabel}`);
console.log(
  '(characters; ≈ tokens = characters / 4; "a → b" where the two differ; All is the six reference lectures)\n'
);

const names = [...LECTURES, 'All', ...LONG_LECTURES];
const pairs = names.map(name => ({
  name,
  b: name === 'All' ? total(before) : before.find(r => r.name === name),
  a: name === 'All' ? total(after) : after.find(r => r.name === name)
}));
console.log(
  table(
    ['Lecture', 'Step', 'Calls', 'User text', 'System (every call)', 'Images', 'Answer'],
    pairs.flatMap(({ name, a, b }) =>
      stepsOf.map(step => [
        name,
        step,
        ...COLUMNS.map(c => same(b.steps[step][c], a.steps[step][c]))
      ])
    )
  )
);
console.log(
  '\nCoverage of the cues at the end of each lecture (frames: those the notes never used)\n'
);
console.log(
  table(
    ['Lecture', 'Cues', 'Cited', 'Skipped', 'Carried', 'Uncovered', 'Unused frames'],
    pairs.map(({ name, a, b }) => [name, ...COVERAGE.map(c => same(b.coverage[c], a.coverage[c]))])
  )
);

const sum = (t, c) => Object.values(t.steps).reduce((n, s) => n + s[c], 0);
// Per lecture, everything sent and written: user text, system prompts and answers, all steps
// (images are counted apart, since each service prices them its own way).
const chars = t => sum(t, 'text') + sum(t, 'system') + sum(t, 'answer');
const delta = (b, a) =>
  `${a - b > 0 ? '+' : ''}${a - b} (${((100 * (a - b)) / (b || 1)).toFixed(1)}%)`;
console.log('\nTotal characters per lecture (requests and answers, all steps)\n');
console.log(
  table(
    ['Lecture', beforeLabel, afterLabel, 'Change'],
    pairs.map(({ name, a, b }) => [name, chars(b), chars(a), delta(chars(b), chars(a))])
  )
);

// The cost of one lecture's requests on a service, in USD, per step: each step's default model,
// the default prices, and the prompt cache for a system prompt long enough to be cached (Claude
// Haiku from 512 tokens, the others from 1,024): the lecture's first call that sends it writes it
// (Claude bills the write; OpenAI bills plain input), later calls read it.
const CACHE_MIN = { 'claude-haiku-5-5': 512 };
/**
 * The cost of one lecture's requests on a service, in USD, per step: each step's default model, the
 * default prices, and the prompt cache for a system prompt long enough to be cached (Claude Haiku
 * from 512 tokens, the others from 1,024). The lecture's first call that sends it writes it (Claude
 * bills the write; OpenAI bills plain input), later calls read it.
 *
 * @param {object[]} events The request events.
 * @param {'claude'|'openai'} provider The service.
 * @param {boolean} [images] Count each screenshot as `IMAGE_TOKENS`.
 * @returns {Object<string, number>} USD by step.
 */
function costs(events, provider, images = false) {
  const out = {},
    written = new Set();
  for (const e of events) {
    const model = MODEL_DEFAULTS[provider][e.step],
      system = e.system / 4,
      cached = system >= (CACHE_MIN[model] ?? 1024),
      key = model + '\n' + e.systemText,
      first = !written.has(key);
    written.add(key);
    const usage = {
      input:
        e.text / 4 +
        (images ? e.images * IMAGE_TOKENS : 0) +
        (!cached || (first && provider !== 'claude') ? system : 0),
      cacheRead: cached && !first ? system : 0,
      cacheWrite: cached && first && provider === 'claude' ? system : 0,
      output: e.answer / 4
    };
    out[e.step] = (out[e.step] || 0) + costOf(usage, PRICE_DEFAULTS[model]).cost;
  }
  return out;
}
const usd = n => '$' + n.toFixed(5);
/**
 * The cost of a lecture, or of the six reference lectures, per step.
 *
 * @param {object[]} rows The rows from `measure`.
 * @param {string} name A lecture, or "All".
 * @param {'claude'|'openai'} provider The service.
 * @param {boolean} images Count the screenshots.
 * @returns {Object<string, number>} USD by step.
 */
const lectureCost = (rows, name, provider, images) => {
  const all = {};
  for (const r of rows.filter(r => (name === 'All' ? LECTURES.includes(r.name) : r.name === name)))
    for (const [step, n] of Object.entries(costs(r.events, provider, images)))
      all[step] = (all[step] || 0) + n;
  return all;
};
/**
 * One row of a cost table.
 *
 * @param {string} name A lecture, or "All".
 * @param {'claude'|'openai'} provider The service.
 * @param {boolean} images Count the screenshots.
 * @returns {string[]} The cells.
 */
const costLine = (name, provider, images) => {
  const b = lectureCost(before, name, provider, images),
    a = lectureCost(after, name, provider, images),
    was = Object.values(b).reduce((n, x) => n + x, 0),
    now = Object.values(a).reduce((n, x) => n + x, 0);
  return [
    name,
    provider === 'claude' ? 'Claude' : 'OpenAI',
    usd(was),
    usd(now),
    usd(a.escalation || 0),
    usd(a.cleanup || 0),
    `${now >= was ? '+' : '-'}${usd(Math.abs(now - was))} (${((100 * (now - was)) / (was || 1)).toFixed(1)}%)`
  ];
};
for (const images of [false, true]) {
  console.log(
    `\nEstimated cost in USD at the default prices and models (${PROVIDERS_SHOWN.map(p => `${p}: ${[...new Set(stepsOf.map(step => MODEL_DEFAULTS[p][step]))].join(', ')}`).join('; ')}), ${images ? `each screenshot counted as ${IMAGE_TOKENS} tokens` : 'images left out'}\n`
  );
  console.log(
    table(
      [
        'Lecture',
        'Service',
        beforeLabel,
        afterLabel,
        'Of which escalation',
        'Of which cleanup',
        'Change'
      ],
      names.flatMap(name => PROVIDERS_SHOWN.map(provider => costLine(name, provider, images)))
    )
  );
}
const all = { b: total(before), a: total(after) };
const tokens = n => Math.round(n / 4);
console.log(
  `\nUser text in tokens, all lectures: ${tokens(sum(all.b, 'text'))} → ${tokens(sum(all.a, 'text'))}.`
);
// The result rows (the six reference lectures): the commit's and the working tree's.
const row = (label, t, played = mode) =>
  line([
    label,
    played,
    sum(t, 'calls'),
    sum(t, 'text'),
    sum(t, 'system'),
    sum(t, 'images'),
    sum(t, 'answer'),
    `${t.coverage.uncovered} / ${t.coverage.unused}`
  ]);
console.log(
  '\nSummary rows:\n' +
    row(`\`${ref}\``, all.b, asRealtime ? 'realtime' : mode) +
    '\n' +
    row(afterLabel, all.a, withCleanup ? `${mode} + cleanup` : mode)
);
if (withLeanPrevious) {
  console.log(
    '\nRepeat signal of the leaner context (answers are recorded, so the merge drops the same lines either way)\n'
  );
  const signalOf = (rows, name) =>
    rows
      .filter(r => (name === 'All' ? LECTURES.includes(r.name) : r.name === name))
      .reduce(
        (n, r) => ({
          blind: n.blind + r.signal.blind,
          recap: n.recap + r.signal.recap,
          repeats: n.repeats + r.signal.repeats
        }),
        { blind: 0, recap: 0, repeats: 0 }
      );
  console.log(
    table(
      ['Lecture', 'Cues', 'Blind adds or fixes', 'Recap cues', 'Repeated lines dropped'],
      names.map(name => {
        const s = signalOf(after, name),
          b = signalOf(before, name),
          cues = pairs.find(p => p.name === name).a.coverage.cues;
        return [name, cues, s.blind, s.recap, same(b.repeats, s.repeats)];
      })
    )
  );
}
const failed = [
  ...before.filter(r => r.error).map(r => `${beforeLabel}, ${r.name}: ${r.error}`),
  ...after.filter(r => r.error).map(r => `${afterLabel}, ${r.name}: ${r.error}`)
];
if (failed.length) {
  console.log('\nIncomplete lectures (the figures above stop where they failed):');
  for (const f of failed) console.log('- ' + f);
  process.exitCode = 1;
}

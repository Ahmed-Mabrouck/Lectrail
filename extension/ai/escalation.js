/**
 * @file Code escalation: a note request that carries screenshots of code goes to the `escalation`
 * step (Claude claude-sonnet-5-5, OpenAI gpt-6-sol by default) instead of the live-draft or
 * Interval model, since the smaller models misread code on screen. A pure module: inference.js
 * marks the request (`escalate`) when it is built, and the runner (ai-runner.js) calls the step's
 * model with the same budget, daily limit and ledger as every call, ledgered as `escalation`. The
 * request itself is the same bytes: only the model changes.
 *
 * It runs only with the setting `codeEscalation` on, and that is off by default: at the default
 * prices the escalation model costs about 20 times the draft model per token, so 15 minutes of
 * coding in Real-time go from about $0.01 to $0.13 (tests/support/measure-notes.mjs, the seminar).
 *
 * Nothing in a screenshot says it is code before it is sent: the frame rules (live.js
 * CAPTURE_RULES) see a 96x54 grey thumbnail only to tell a settled change from motion, and a code
 * editor and a bullet slide look alike there. So a request escalates when it carries at least one
 * screenshot and either
 *
 * - its captions read as code (`codeSpeech` at least ESCALATION.speech): code spoken aloud ("counts
 *   dot get", "default underscore factory", "import json") or written in the captions
 *   (`app.UseMiddleware()`, snake_case, `=>`), with programming words counting half; or
 * - the notes show code from the screen recently: a section with a code block (output aside) that
 *   cites a screenshot from ESCALATION.recentSeconds before the request's evidence or later, so
 *   the screen was an editor or terminal a moment ago.
 *
 * On the reference lectures this sends 18 of the 19 drafts that carry a code or terminal screenshot
 * to the escalation step, and 4 of the 33 others (a slide or the speaker during a coding stretch).
 *
 * Which calls escalate: Real-time and Hybrid drafts, full or lean, and Interval calls, by the same
 * rule, since each sends screenshots the model reads code from. Hybrid's rewrites and the cleanup
 * pass send no screenshots and write no note text, so they never do (the cleanup has its own
 * model). A Redraft follows the rule as the lecture is played again.
 */

import { codeBlocks } from './inference.js';

/**
 * The thresholds of the escalation rule: `speech` is the codeSpeech score at which captions read
 * as code, `recentSeconds` how many video seconds back code seen on screen still counts.
 */
export const ESCALATION = Object.freeze({ speech: 3, recentSeconds: 120 });

// Code read aloud: symbols ("dot", "underscore", "equals", "comma"…), each worth 1.
const SPOKEN =
  /\b(?:dot|underscore|equals|semicolon|colon|comma|brackets?|braces?|curly|parenthes[ie]s|parens?|asterisk|backslash|ampersand|tilde|caret|arrow)\b/gi;
// Code written in a caption, each worth 1: a call, a member call, camelCase, snake_case, operators.
const WRITTEN = /\w+\(\)|\w+\.\w+\(|\b[a-z]+[A-Z]\w*\b|\b[A-Za-z]+_\w+\b|=>|==|!=|\+=|::|->|[{};]/g;
// Programming words, each worth half: common in coding lectures, rare elsewhere, but not code
// alone.
const WORDS =
  /\b(?:def|import|imports|return|returns|lambda|async|await|const|function|functions|class|classes|method|methods|variable|variables|parameter|parameters|argument|arguments|string|strings|integer|boolean|null|none|print|prints|init|constructor|module|namespace|interface|loop|loops|dictionary|dictionaries|array|arrays|syntax|compile|exception|instance|tuple|tuples|dataclass|decorator|enum|struct|iterate|recursion|index)\b/gi;

/**
 * How much a request's captions read as code: 1 for each spoken symbol and each piece of written
 * code, a half for each programming word.
 *
 * @param {string} text The captions, joined.
 * @returns {number} The score.
 */
export function codeSpeech(text) {
  const t = String(text || '');
  return (
    (t.match(SPOKEN) || []).length +
    (t.match(WRITTEN) || []).length +
    0.5 * (t.match(WORDS) || []).length
  );
}

const OUTPUT = new Set(['text', 'txt', 'output', 'plaintext', 'plain', 'log', 'stdout', 'stderr']);
/**
 * Whether the notes show code, output aside, from a screenshot taken at `from` -
 * ESCALATION.recentSeconds or later.
 *
 * @param {import('../shared/types.js').Lesson} session The lecture.
 * @param {number} from Video seconds of the request's earliest evidence.
 * @returns {boolean} True when such a section exists.
 */
export function codeOnScreen(session, from) {
  const frames = new Map((session?.frames || []).map(f => [f.id, Number(f.seconds)]));
  return (session?.result?.sections || []).some(
    section =>
      codeBlocks(section.body).some(block => block.key && !OUTPUT.has(block.lang)) &&
      (section.evidenceIds || []).some(
        id => frames.has(id) && frames.get(id) >= from - ESCALATION.recentSeconds
      )
  );
}

/**
 * Whether a note request with these captions and screenshots goes to the escalation step.
 *
 * @param {import('../shared/types.js').Lesson} session The lecture, for the code its notes already
 *   show.
 * @param {import('../shared/types.js').Cue[]} cues The request's captions.
 * @param {import('../shared/types.js').Frame[]} images The request's screenshots; a request with
 *   none never escalates.
 * @returns {boolean} True when the rule above holds.
 */
export function escalates(session, cues, images) {
  if (!images?.length) return false;
  if (codeSpeech((cues || []).map(c => c.text).join(' ')) >= ESCALATION.speech) return true;
  const times = [
    ...(cues || []).map(c => Number(c.start)),
    ...images.map(f => Number(f.seconds))
  ].filter(Number.isFinite);
  return times.length > 0 && codeOnScreen(session, Math.min(...times));
}

/**
 * How much of a recorded lecture would escalate, for the Redraft estimate (note-cost.js), before
 * anything is sent. The lecture is cut into windows of `seconds` (one request's worth of video). A
 * window counts when it carries a screenshot and reads as code, itself or up to
 * ESCALATION.recentSeconds before (standing in for the recent-code rule, since the notes aren't
 * written yet).
 *
 * @param {object} lecture The recorded evidence, read for its `cues` and `frames`.
 * @param {number} seconds Video seconds per window.
 * @returns {{ calls: number, text: number, images: number }} The shares, 0 to 1, of the windows,
 *   the caption text and the screenshots that fall in counted windows.
 */
export function codeShare({ cues = [], frames = [] }, seconds) {
  const windows = new Map(),
    at = time => {
      const key = Math.floor((Number(time) || 0) / seconds);
      if (!windows.has(key)) windows.set(key, { text: '', frames: 0 });
      return windows.get(key);
    };
  for (const cue of cues) at(cue.start).text += ' ' + String(cue.text || '');
  for (const frame of frames) if (!frame.excluded) at(frame.seconds).frames++;
  const all = [...windows.values()],
    spoken = [...windows].filter(([, w]) => codeSpeech(w.text) >= ESCALATION.speech),
    back = Math.floor(ESCALATION.recentSeconds / seconds),
    code = [...windows]
      .filter(([key, w]) => w.frames && spoken.some(([k]) => k <= key && k >= key - back))
      .map(([, w]) => w),
    share = of => {
      const total = all.reduce((n, w) => n + of(w), 0);
      return total ? code.reduce((n, w) => n + of(w), 0) / total : 0;
    };
  return { calls: share(() => 1), text: share(w => w.text.length), images: share(w => w.frames) };
}

/**
 * The step a note request runs on: the escalation step for one marked `escalate`, else the
 * Interval step for an Interval call, else the live-draft step.
 *
 * @param {object} [input] The request's input.
 * @returns {'escalation'|'interval'|'draft'} The step's name.
 */
export const noteStep = input =>
  input?.escalate ? 'escalation' : input?.interval ? 'interval' : 'draft';

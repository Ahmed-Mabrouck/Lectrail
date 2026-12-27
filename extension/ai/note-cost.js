/**
 * @file What AI notes cost: per hour of video for Preferences and the welcome page, and for one
 * lecture, before it starts or before a redraft. It counts what is sent and written with the
 * settings as they are, or as someone is choosing them, and prices each step with its own model.
 * Pure module: no browser APIs; the pages use it. Every timed rule counts video time (live.js
 * `advancePlayClock`), so an hour of video costs the same at any speed.
 *
 * The figures were measured on 12 real screen recordings (8.9 hours, 319 note calls, 12 cleanup
 * passes), written as Interval notes every 2 minutes, Comprehensive, with the cleanup pass, by
 * Claude Haiku 5.5 and Claude Sonnet 5.5. What wasn't measured says so.
 */
import { costOf } from './ledger.js';
import { t } from '../shared/i18n.js';

/** Characters of text per token, as an average. */
export const CHARS_PER_TOKEN = 4;
/** Tokens per screenshot, for OpenAI. Not measured. */
export const IMAGE_TOKENS = 1600;
/** Tokens per screenshot by service. */
const SCREENSHOT = Object.freeze({ claude: 1300, openai: IMAGE_TOKENS });

/** Tokens. "An hour" is an hour of video. */
const MEASURED = Object.freeze({
  // The instructions every call begins with. The service keeps them, so they cost a tenth.
  system: 2300,
  // Captions of an hour.
  speech: 14300,
  // What a call sends beside the captions and the notes so far.
  call: 650,
  // The notes of an hour at Comprehensive. Each call sends the ones so far, up to `earlier`.
  notes: 12600,
  earlier: 5000,
  // What is written: for an hour of speech, for a screenshot, and once per call. A call that also
  // writes the summary and questions adds those (from Lectrail's seminar lecture).
  written: Object.freeze({ speech: 12800, screenshot: 60, call: 100, summary: 200 }),
  // The cleanup pass gets all notes with their line numbers, and writes for an hour of video.
  cleanup: Object.freeze({ notes: 1.6, written: 6500 })
});
/**
 * How long the notes are against Comprehensive. Detailed comes from one lecture written both ways;
 * Concise is not measured.
 */
const DETAIL = Object.freeze({ concise: 0.6, detailed: 0.9, comprehensive: 1 });
/** The most screenshots one call takes. */
const PER_CALL = 8;
/** The service forgets the instructions after this many minutes without a call. */
const CACHE_MINUTES = 5;
/**
 * Hybrid's rewrites against its drafts, from Lectrail's seminar lecture: what they are sent and what
 * they write, and their own shorter instructions.
 */
const REWRITE = Object.freeze({ sent: 0.54, written: 0.12, system: 330 });
/**
 * With code escalation on, the part of an hour of coding on screen that goes to the stronger model,
 * from Lectrail's seminar lecture.
 */
const CODING = Object.freeze({
  draft: Object.freeze({ calls: 0.62, text: 0.67, images: 0.85 }),
  interval: Object.freeze({ calls: 1, text: 1, images: 1 })
});
/** An hour's figures are those of a lecture this long, in hours: earlier notes add up in one. */
const LECTURE = 0.75;

/**
 * The automatic screenshots of an hour, for the gap and the limit per minute. It follows Lectrail's
 * own rules (live.js) as they ran over four of the recordings with 15 pairs of settings: within 8%
 * of each. A talking head gives fewer.
 *
 * @param {import('../shared/types.js').Settings} settings The settings.
 * @returns {number} 0 when screenshots are off or taken by hand.
 */
export function screenshotsPerHour({ screenshots, screenshotGap, screenshotCap }) {
  if (screenshots !== 'changes') return 0;
  const spaced = 1 / (1 / 205 + 0.00019 * Math.max(0, screenshotGap - 5.5));
  return (spaced ** -3 + (52 * screenshotCap) ** -3) ** (-1 / 3);
}

/**
 * The seconds of video one note request covers when screenshots don't ask for more.
 *
 * @param {import('../shared/types.js').Settings} settings The settings.
 * @returns {number}
 */
export const requestSeconds = ({ noteMode, noteInterval, realtimeSeconds }) =>
  noteMode === 'interval' ? 60 * noteInterval : realtimeSeconds;

/**
 * What the notes of one lecture are expected to cost, with every rewrite Hybrid could make.
 *
 * @param {import('../shared/types.js').Settings} settings Every setting that
 *   changes the cost is read from here: the mode, service, models, prices, interval, seconds of
 *   speech per draft, detail, screenshots, guidance and cleanup pass.
 * @param {object} lecture The lecture.
 * @param {number} lecture.hours Its length.
 * @param {number} [lecture.speech] Tokens of its captions; the average by default.
 * @param {number} [lecture.images] Its screenshots; as many as the settings lead to by default.
 * @param {object|null} [lecture.code=null] The part that goes to the escalation model
 *   (escalation.js `codeShare`).
 * @param {boolean} [lecture.live=false] Whether the calls come while the video plays, so far apart
 *   that the service forgets the instructions between two.
 * @returns {{ usd: number, calls: number, missing: string[] }} `missing`: the models that have no
 *   price and are left out of `usd`.
 */
function modeCost(
  settings,
  {
    hours,
    speech = MEASURED.speech * hours,
    images = screenshotsPerHour(settings) * hours,
    code = null,
    live = false
  }
) {
  const { noteMode, noteInterval, provider, models, prices, cleanupPass } = settings,
    // With the cleanup pass on, Hybrid runs as Real-time (cleanup.js "Drafts when it is on").
    mode = noteMode === 'hybrid' && cleanupPass ? 'realtime' : noteMode,
    detail = DETAIL[settings.detail],
    missing = new Set();
  let usd = 0;
  const pay = (step, calls, { input, output, system = 0, cold = false }) => {
    if (!(calls > 0)) return;
    const model = models[provider][step],
      price = prices[model],
      // A service with no price for keeping them (OpenAI) bills them as any other text.
      kept = cold && price?.cacheWrite > 0,
      // One call is priced, so a long one meets its own price.
      { cost, priced } = costOf(
        {
          input: input / calls + (cold && !kept ? system : 0),
          output: output / calls,
          cacheRead: cold ? 0 : system,
          cacheWrite: kept ? system : 0
        },
        price
      );
    if (priced) usd += cost * calls;
    else missing.add(model);
  };

  const step = mode === 'interval' ? 'interval' : 'draft',
    apart = (hours * 3600) / requestSeconds({ ...settings, noteMode: mode }),
    calls = Math.max(1, apart, images / PER_CALL + apart / 2),
    // The notes so far grow until a call carries no more of them.
    notes = MEASURED.notes * detail,
    full = MEASURED.earlier / notes,
    earlier = hours < full ? (notes * hours) / 2 : MEASURED.earlier * (1 - full / hours / 2),
    guidance = (settings.screenshotPolicy.length + settings.extraInstructions.length) / 4,
    written = MEASURED.written,
    // The cleanup pass writes the summary and questions, and Hybrid's rewrites do from the second
    // stretch on.
    summaries = cleanupPass ? 0 : mode === 'hybrid' ? Math.min(1, noteInterval / 60 / hours) : 1,
    text = speech + calls * (MEASURED.call + guidance + earlier),
    output =
      detail *
      ((written.speech * speech) / MEASURED.speech +
        written.screenshot * images +
        (written.call + summaries * written.summary) * calls),
    part = (which, share) =>
      pay(which, calls * share.calls, {
        input: text * share.text + images * share.images * SCREENSHOT[provider],
        output: output * share.calls,
        system: MEASURED.system,
        cold: live && step === 'interval' && noteInterval >= CACHE_MINUTES
      });
  if (code && images) {
    part('escalation', code);
    part(step, { calls: 1 - code.calls, text: 1 - code.text, images: 1 - code.images });
  } else part(step, { calls: 1, text: 1, images: 1 });

  const rewrites = mode === 'hybrid' ? Math.floor((hours * 60) / noteInterval) : 0;
  pay('interval', rewrites, {
    input: output * REWRITE.sent,
    output: output * REWRITE.written,
    system: REWRITE.system,
    cold: live && noteInterval >= CACHE_MINUTES
  });
  if (cleanupPass)
    pay('cleanup', 1, {
      input: notes * hours * MEASURED.cleanup.notes,
      output: detail * hours * MEASURED.cleanup.written
    });
  return {
    usd,
    calls: Math.round(calls) + rewrites + (cleanupPass ? 1 : 0),
    missing: [...missing]
  };
}
/**
 * What the notes of one lecture are expected to cost. Hybrid tidies a stretch only when that pays
 * for itself (hybrid.js, "The cost guard"), so it is never put above Real-time.
 *
 * @param {import('../shared/types.js').Settings} settings As `modeCost` takes them.
 * @param {object} lecture As `modeCost` takes it.
 * @returns {{ usd: number, calls: number, missing: string[] }} As `modeCost` returns it.
 */
function lectureCost(settings, lecture) {
  const cost = modeCost(settings, lecture);
  if (settings.noteMode !== 'hybrid' || cost.missing.length) return cost;
  const plain = modeCost({ ...settings, noteMode: 'realtime' }, lecture);
  return cost.usd > plain.usd ? plain : cost;
}

/**
 * What the transcription of an hour without captions adds. OpenAI transcribes, whatever service
 * writes the notes.
 *
 * @param {import('../shared/types.js').Settings} settings The settings.
 * @returns {{ usd: number, model: string }|null} `usd` is 0 when the model has no price per minute.
 *   Null when Lectrail doesn't transcribe by itself.
 */
function transcriptionHourly({ audio, models, prices }) {
  if (!audio) return null;
  const model = models.openai.transcription;
  return { usd: 60 * (Number(prices[model]?.perMinute) || 0), model };
}

/**
 * The expected cost of an hour of video.
 *
 * @param {import('../shared/types.js').Settings} settings As they are, or as the form shows them.
 * @param {{ live?: boolean }} [options] As `modeCost` takes it.
 * @returns {{ usd: number, missing: string[], mode: string, code?: number,
 *   transcription?: { usd: number, model: string }|null }} US dollars; 0 for Off. With code
 *   escalation on, `usd` is an hour without code and `code` an hour of coding on screen.
 *   `transcription` is what an hour without captions adds (transcriptionHourly).
 */
export function estimateHourly(settings, { live = false } = {}) {
  const mode = settings.noteMode;
  if (mode === 'off') return { usd: 0, missing: [], mode };
  const hour = code => {
      const { usd, missing } = lectureCost(settings, { hours: LECTURE, code, live });
      return { usd: usd / LECTURE, missing };
    },
    transcription = transcriptionHourly(settings),
    plain = hour(null);
  if (!settings.codeEscalation) return { ...plain, mode, transcription };
  const coding = hour(CODING[mode === 'interval' ? 'interval' : 'draft']);
  return { usd: plain.usd, code: coding.usd, missing: coding.missing, mode, transcription };
}

/**
 * What one lesson's notes are expected to cost: a redraft's from what was collected of it, or those
 * of a lecture not played yet from its length alone.
 *
 * @param {import('../shared/types.js').Settings} settings The settings it is
 *   written with.
 * @param {object} lesson The lesson.
 * @param {number} lesson.seconds Its length.
 * @param {number} [lesson.cueChars=0] Its captions' characters; 0 takes the average.
 * @param {number} [lesson.frames] Its screenshots; as many as the settings lead to by default.
 * @param {object|null} [lesson.code=null] The part that goes to the escalation model
 *   (escalation.js `codeShare`), or null with code escalation off.
 * @param {boolean} [lesson.live=false] Whether it is about to be watched. A redraft's calls follow
 *   each other at once, so the service never forgets the instructions between two.
 * @returns {{ usd: number, priced: boolean, missing: string[], calls: number, mode: string }}
 */
export function estimateRedraft(
  settings,
  { seconds, cueChars = 0, frames, code = null, live = false }
) {
  const mode = settings.noteMode;
  if (mode === 'off' || !(seconds > 0))
    return { usd: 0, priced: true, missing: [], calls: 0, mode };
  const cost = lectureCost(settings, {
    hours: seconds / 3600,
    speech: cueChars ? cueChars / CHARS_PER_TOKEN : undefined,
    images: frames,
    code,
    live
  });
  return { ...cost, priced: !cost.missing.length, mode };
}

/** The ledger steps that count as the cost of notes; tutor and search don't. */
const NOTE_STEPS = ['draft', 'interval', 'cleanup', 'escalation', 'transcription'];
/**
 * What the notes really cost per hour of video, for one mode and service.
 *
 * @param {import('../shared/types.js').LedgerRow[]} rows The ledger.
 * @param {import('../shared/types.js').Lesson[]} lectures The stored lessons:
 *   their `id` or `lessonId`, `playClock` (milliseconds of video) and `noteMode`.
 * @param {{ mode: string, provider: string }} options Which mode and service.
 * @returns {{ usd: number, hours: number }|null} Null until the ledger holds an hour of that mode.
 */
export function ledgerHourly(rows, lectures, { mode, provider }) {
  const hours = new Map(),
    spent = new Map();
  for (const lesson of lectures || [])
    if (lesson?.noteMode === mode && lesson.playClock > 0)
      hours.set(lesson.lessonId || lesson.id, lesson.playClock / 3600000);
  for (const row of rows || [])
    if (row.provider === provider && NOTE_STEPS.includes(row.step) && hours.has(row.lectureId))
      spent.set(row.lectureId, (spent.get(row.lectureId) || 0) + (Number(row.cost) || 0));
  // A lesson with nothing in the ledger says nothing about the cost.
  const total = [...spent.keys()].reduce((sum, id) => sum + hours.get(id), 0),
    usd = [...spent.values()].reduce((sum, cost) => sum + cost, 0);
  return total >= 1 ? { usd: usd / total, hours: total } : null;
}

/**
 * An amount in cents, as text.
 *
 * @param {number} usd US dollars.
 * @returns {string} Such as `$0.12`, or "less than $0.01".
 */
const money = usd => (usd < 0.01 ? t('less than $0.01') : `$${usd.toFixed(usd < 10 ? 2 : 1)}`);
/**
 * An amount per hour, fine enough to show what one choice changes.
 *
 * @param {number} usd US dollars.
 * @returns {string} Such as `$0.163`.
 */
const perHour = usd => (usd < 0.001 ? t('less than $0.001') : `$${usd.toFixed(usd < 1 ? 3 : 2)}`);

/**
 * An estimate's amount in words.
 *
 * @param {object} estimate As `estimateHourly` returns it.
 * @returns {string} '' when a model has no price. An hour of code is only said when it costs
 *   something else.
 */
function amount({ mode, usd, code = usd, missing }) {
  if (mode === 'off') return t('no AI cost');
  if (missing.length) return '';
  const cost = perHour(usd),
    coding = perHour(code);
  return coding === cost
    ? cost
    : t('{cost}, or {code} with code on screen', { cost, code: coding });
}
/**
 * The line in Preferences: what an hour of video costs with the choices as they stand, what an hour
 * without captions adds, what it costs with the saved preferences when that is something else, and
 * what it really cost so far.
 *
 * @param {object} options What to say. The estimates are as `estimateHourly` returns them.
 * @param {object} options.estimate For the choices as they stand.
 * @param {object} [options.saved] For the saved preferences.
 * @param {{ usd: number, hours: number }|null} [options.ledger] As `ledgerHourly` returns it.
 * @returns {string}
 */
export function costLine({ estimate, saved = estimate, ledger }) {
  const { mode, usd, code = usd, missing, transcription } = estimate,
    now = amount(estimate),
    before = amount(saved),
    said = [];
  if (mode === 'off') said.push(t('No AI service is called, so there is no AI cost.'));
  else if (missing.length)
    said.push(
      t('No price is set for {models}. Add it under AI notes to see an estimate.', {
        models: missing.join(', ')
      })
    );
  else if (perHour(code) === perHour(usd))
    said.push(t('About {cost} per hour of video (estimate).', { cost: now }));
  else
    said.push(
      t(
        'About {cost} per hour of video, or about {code} per hour of coding on screen (estimate).',
        {
          cost: perHour(usd),
          code: perHour(code)
        }
      )
    );
  if (transcription)
    said.push(
      transcription.usd > 0
        ? t('An hour without captions adds {cost} for transcription.', {
            cost: perHour(transcription.usd)
          })
        : t('No price per minute is set for {model}, which transcribes a video without captions.', {
            model: transcription.model
          })
    );
  if (before && before !== now)
    said.push(t('With your saved preferences: {cost}.', { cost: before }));
  if (ledger && mode !== 'off')
    said.push(
      t('Your {hours} hours in this mode so far: {cost} per hour.', {
        hours: ledger.hours.toFixed(1),
        cost: perHour(ledger.usd)
      })
    );
  return said.join(' ');
}

/**
 * The words of the button that starts a redraft.
 *
 * @param {{ priced: boolean, usd: number }} estimate From estimateRedraft.
 * @returns {string} With the cost, when it is known.
 */
export function redraftLabel(estimate) {
  if (!estimate.priced) return t('Redraft notes');
  return estimate.usd < 0.01
    ? t('Redraft notes for less than $0.01')
    : t('Redraft notes for about {cost}', { cost: money(estimate.usd) });
}

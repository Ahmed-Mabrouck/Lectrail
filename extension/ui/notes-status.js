/**
 * @file Signs of life on Notes: what the open lecture's notes are doing now, what it has cost so
 * far, and the banner a failed or held task becomes. Pure functions with unit tests; workbench.js
 * draws them. No AI call and no key: everything here reads the lecture, its tasks and the usage
 * record the study window already has.
 *
 * The next-update line follows the real-time trigger (live.js draftDue): a draft starts once the
 * new captions span the Real-time trigger's seconds of speech (video time, as the cues' own
 * positions are), or, for screenshots waiting with no speech, after DRAFT_RULES.quietSeconds of
 * video without speech. Interval mode counts its window on the play clock (live.js intervalDue).
 * The line says "about": captions arrive in pieces, so the count moves in steps.
 */
import { DRAFT_RULES, draftDue, openEvidence, pendingCues } from '../capture/live.js';
import { intervalLesson, intervalMs } from '../ai/interval.js';
import { NOTE_KINDS } from '../shared/jobs.js';
import { aiNotesOn, capUsd } from '../shared/settings.js';
import { t, tn } from '../shared/i18n.js';
import { isVaultMissing, shownError } from '../library/vault-connect.js';

const SERVICES = { claude: 'Claude', openai: 'OpenAI' };

/**
 * The sentences of the next-update line; the functions fill in their numbers (seconds or minutes of
 * video).
 */
export const STATUS_TEXT = Object.freeze({
  writing: t('Writing…'),
  writingHelp: t('Lectrail is writing the next part of this lecture’s notes.'),
  soon: t('Next update soon'),
  soonHelp: t('Enough new speech or screenshots are waiting: the next update starts in a moment.'),
  waiting: error => t('Notes waiting. {error}', { error }),
  speech: seconds => t('Next update after about {seconds} s of speech', { seconds }),
  speechOrQuiet: (seconds, quiet) =>
    t('Next update after about {seconds} s of speech, or {quiet} s without speech', {
      seconds,
      quiet
    }),
  speechHelp: seconds =>
    t(
      'The next update starts once the new captions cover about {seconds} more seconds of speech, as set by the Real-time trigger in Preferences. Screenshots go with it.',
      { seconds }
    ),
  quietHelp: t(
    'Screenshots are waiting. With no speech, they start an update after 20 seconds of video without captions.'
  ),
  interval: minutes => t('Next update in about {minutes} min of video', { minutes }),
  intervalHelp: minutes =>
    t(
      'Interval mode writes notes once every {minutes} minutes of video, and when you leave the lecture.',
      { minutes }
    )
});

/**
 * Rounds to whole steps of 5 seconds, at least 5, so the count doesn't flicker every second.
 *
 * @param {number} seconds Seconds of video still to go.
 * @returns {number} The number shown as "about N s".
 */
const aboutSeconds = seconds => Math.max(5, Math.ceil(seconds / 5) * 5);
/**
 * The values that are finite numbers.
 *
 * @param {Array<*>} values Numbers or number strings.
 * @returns {number[]} The finite ones.
 */
const finite = values => values.map(Number).filter(Number.isFinite);

/**
 * The lecture's own note tasks (drafts, rewrites, cleanups), a Redraft's left out.
 *
 * @param {import('../shared/types.js').Job[]} [jobs] All tasks.
 * @param {string} id The lesson's id.
 * @returns {import('../shared/types.js').Job[]} Its note tasks.
 */
const noteTasks = (jobs, id) =>
  (jobs || []).filter(
    j => j.sessionId === id && !j.payload?.redraft && NOTE_KINDS.includes(j.kind)
  );

/**
 * What the open lecture's notes are doing.
 *
 * @param {object} options What is known.
 * @param {import('../shared/types.js').Lesson} options.session The open lesson.
 * @param {import('../shared/types.js').Job[]} [options.jobs] All tasks.
 * @param {import('../shared/types.js').Settings} [options.settings] The lecture's own settings (its
 *   subject's and course's profile applied).
 * @param {boolean} [options.recording] Whether the capture engine records this lecture now.
 * @returns {{ key: string, text: string, help: string }|null} Null when there is nothing to say: AI
 *   notes are off for it, or it isn't recording and no task of it waits or runs.
 */
export function nextUpdate({ session, jobs = [], settings = {}, recording = false }) {
  if (!session || !aiNotesOn(settings)) return null;
  const own = noteTasks(jobs, session.id);
  if (own.some(j => j.state === 'running'))
    return { key: 'writing', text: STATUS_TEXT.writing, help: STATUS_TEXT.writingHelp };
  const queued = own.find(j => j.state === 'queued');
  if (queued)
    return queued.error
      ? { key: 'waiting', text: STATUS_TEXT.waiting(queued.error), help: queued.error }
      : { key: 'writing', text: STATUS_TEXT.writing, help: STATUS_TEXT.writingHelp };
  if (!recording) return null;
  const open = openEvidence(session, own) || session,
    now = Number(session.playClock) || 0;
  if (intervalLesson(settings, session)) {
    const ms = intervalMs(settings),
      from = session.intervalFrom == null ? NaN : Number(session.intervalFrom),
      left = Number.isFinite(from) ? ms - (now - from) : ms,
      minutes = Math.round(ms / 60000);
    if (left <= 0) return { key: 'soon', text: STATUS_TEXT.soon, help: STATUS_TEXT.soonHelp };
    return {
      key: 'interval',
      text: STATUS_TEXT.interval(Math.max(1, Math.ceil(left / 60000))),
      help: STATUS_TEXT.intervalHelp(minutes)
    };
  }
  const seconds = Number(settings.realtimeSeconds) || 45;
  if (draftDue(open, seconds, { now }))
    return { key: 'soon', text: STATUS_TEXT.soon, help: STATUS_TEXT.soonHelp };
  const carried = new Set(open.carriedCueIds || []),
    fresh = pendingCues({ ...open, cues: open.cues || [] }).filter(c => !carried.has(c.id));
  const span = fresh.length
    ? Math.max(...fresh.map(c => Number(c.end ?? c.start) || 0)) -
      Math.min(...fresh.map(c => Number(c.start) || 0))
    : 0;
  const speech = aboutSeconds(seconds - span),
    used = new Set(open.processedFrameIds || []),
    waiting = (open.frames || []).filter(f => !used.has(f.id) && !f.excluded);
  if (waiting.length && !fresh.length) {
    const taken = finite(waiting.map(f => f.capturedAt)),
      since = Math.max(...finite([open.lastCueAt]), ...(taken.length ? [Math.min(...taken)] : []));
    const quiet = Number.isFinite(since)
      ? aboutSeconds(DRAFT_RULES.quietSeconds - (now - since) / 1000)
      : DRAFT_RULES.quietSeconds;
    return {
      key: 'speech',
      text: STATUS_TEXT.speechOrQuiet(speech, quiet),
      help: `${STATUS_TEXT.speechHelp(speech)} ${STATUS_TEXT.quietHelp}`
    };
  }
  return { key: 'speech', text: STATUS_TEXT.speech(speech), help: STATUS_TEXT.speechHelp(speech) };
}

/**
 * A cost for the notes view.
 *
 * @param {*} usd US dollars; anything that is not a number counts as 0.
 * @returns {string} Two decimals, or `< $0.01`.
 */
export const money = usd => {
  const n = Number(usd) || 0;
  return n > 0 && n < 0.01 ? '< $0.01' : `$${n.toFixed(2)}`;
};
/**
 * A share of the budget in words.
 *
 * @param {number} share Percent.
 * @returns {string} One decimal under 10, `< 0.1%` for a tiny share.
 */
const percent = share =>
  share > 0 && share < 0.1 ? '< 0.1%' : `${share < 10 ? share.toFixed(1) : Math.round(share)}%`;

/**
 * The lecture's AI cost so far, from the usage record (db.js ledgerRows; a row names its lecture by
 * lessonId, or by id for an imported source), and its share of the monthly budget of the AI service
 * it spent most on.
 *
 * @param {object} options What is known.
 * @param {import('../shared/types.js').LedgerRow[]} [options.rows] The billed responses.
 * @param {import('../shared/types.js').Lesson} options.session The open lesson.
 * @param {import('../shared/types.js').Settings} [options.settings] The preferences with the
 *   budgets.
 * @returns {{ cost: number, provider: string, share: number|null, text: string, help: string
 *   }|null} `cost` in US dollars, `share` in percent or null with no budget; null with no rows.
 */
export function lectureSpend({ rows = [], session, settings = {} }) {
  if (!session) return null;
  const id = session.lessonId || session.id,
    mine = rows.filter(
      r =>
        r.lectureId === id && (!r.courseId || !session.courseId || r.courseId === session.courseId)
    );
  if (!mine.length) return null;
  const by = {};
  for (const r of mine) by[r.provider] = (by[r.provider] || 0) + (Number(r.cost) || 0);
  const cost = Object.values(by).reduce((a, b) => a + b, 0),
    [provider] = Object.entries(by).sort((a, b) => b[1] - a[1])[0],
    name = SERVICES[provider] || provider;
  // A service Lectrail doesn't know (an old row, say) has no budget here.
  const cap = settings.budgets && SERVICES[provider] ? capUsd(settings, provider) : 0;
  const share = cap > 0 ? (by[provider] / cap) * 100 : null,
    parts = Object.entries(by)
      .sort((a, b) => b[1] - a[1])
      .map(([p, c]) => `${SERVICES[p] || p} ${money(c)}`)
      .join(', '),
    unpriced = mine.some(r => r.priced === false);
  return {
    cost,
    provider,
    share,
    text:
      share === null
        ? t('This lecture: {cost}', { cost: money(cost) })
        : t('This lecture: {cost} · {share} of your {name} budget', {
            cost: money(cost),
            share: percent(share),
            name
          }),
    help: [
      t('AI cost of this lecture so far, from your usage record: {parts}.', { parts }),
      share === null
        ? t('No monthly budget is set for {name}.', { name })
        : t('That is {share} of your {name} monthly cap of {cap}.', {
            share: percent(share),
            name,
            cap: money(cap)
          }),
      ...(unpriced ? [t('A model without a price counts as $0.')] : [])
    ].join(' ')
  };
}

// What each kind of task is, in a banner's sentence.
const TASKS = Object.freeze({
  generate: t('A note update'),
  rewrite: t('A rewrite of the notes'),
  cleanup: t('The cleanup of the notes'),
  transcribe: t('Transcribing the audio'),
  save: t('Saving to the vault'),
  organize: t('The course subject suggestion')
});
/** The sentences of the banner for a failed or held task, and of its buttons. */
export const BANNER_TEXT = Object.freeze({
  failedTitle: t('Notes need attention.'),
  reviewTitle: t('A note update waits for your review.'),
  failed: (what, error) =>
    error
      ? t('{what} failed: {error} Choose Retry to run it again.', {
          what,
          error: /[.!?؟]$/.test(error) ? error : `${error}.`
        })
      : t('{what} failed. Choose Retry to run it again.', { what }),
  review: t(
    'Your notes changed while it was being written, so Lectrail kept it aside instead of merging it. Choose Review to see and merge it.'
  ),
  more: n =>
    tn(n, {
      one: '{n} more task of this lecture needs attention in Activity.',
      other: '{n} more tasks of this lecture need attention in Activity.'
    }),
  retry: t('Runs this lecture’s failed tasks again, as Retry in Activity does.'),
  reviewButton: t('Shows the saved update and what it would change, to merge or discard it.'),
  activity: t('Opens Activity, where every task is listed.')
});

/**
 * Whether a task needs the learner: it failed, or its answer waits for a review. A save that only
 * waits for a vault to be chosen does not.
 *
 * @param {import('../shared/types.js').Job} job The task.
 * @returns {boolean} True for such a task.
 */
export const needsAttention = job =>
  ['blocked', 'review'].includes(job.state) && !isVaultMissing(job.error);

/**
 * The banner a failed (blocked) or held (review) task of the open lecture becomes on Notes. A
 * failure comes first, since it needs a Retry; an upload has its own line (the Notes header's
 * Gemini Notebook line), and so has a save that waits for a vault to be chosen.
 *
 * @param {import('../shared/types.js').Job[]} [jobs] All tasks.
 * @param {string} [sessionId] The lesson's id.
 * @returns {{ kind: 'failed'|'review', job: import('../shared/types.js').Job, title: string,
 *   text: string, actions: string[] }|null} Null when no task needs attention.
 */
export function jobBanner(jobs, sessionId) {
  if (!sessionId) return null;
  const own = (jobs || []).filter(
      j => j.sessionId === sessionId && j.kind !== 'upload' && needsAttention(j)
    ),
    failed = own.filter(j => j.state === 'blocked'),
    job = failed[0] || own[0];
  if (!job) return null;
  const more = own.length - 1,
    tail = more ? ` ${BANNER_TEXT.more(more)}` : '';
  if (job.state === 'blocked') {
    const what = job.payload?.redraft ? t('A Redraft call') : TASKS[job.kind] || t('A task');
    return {
      kind: 'failed',
      job,
      title: BANNER_TEXT.failedTitle,
      text: BANNER_TEXT.failed(what, shownError(job.error)) + tail,
      actions: ['retry', 'activity']
    };
  }
  return {
    kind: 'review',
    job,
    title: BANNER_TEXT.reviewTitle,
    text: BANNER_TEXT.review + tail,
    actions: ['review', 'activity']
  };
}

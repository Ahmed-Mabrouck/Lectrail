/**
 * @file What AI notes are expected to cost for one lecture, said before it starts: "This lecture:
 * about $0.01". note-cost.js holds the measured figures; this asks it for the video's length.
 * Used by the window's first-use guidance. Pure: no browser APIs.
 */

import { t } from '../shared/i18n.js';
import { estimateRedraft } from './note-cost.js';

/**
 * The estimate for a video about to be watched. It has no captions or screenshots to count yet, so
 * it gets the average speech, and the screenshots the settings lead to.
 *
 * @param {object} options What to estimate.
 * @param {import('../shared/types.js').Settings} options.settings The lesson's own settings, its
 *   course's profile included.
 * @param {string} [options.mode] The note mode; the settings' own by default.
 * @param {number} options.seconds The video's length in seconds.
 * @returns {{ usd: number, code: boolean }|null} Null when there is nothing to say: the mode is
 *   Off, the length isn't known, or a chosen model has no price. `code` says code escalation may
 *   add to it.
 */
export function lectureEstimate({ settings, mode = settings.noteMode, seconds }) {
  if (mode === 'off' || !(Number(seconds) > 0)) return null;
  const estimate = estimateRedraft({ ...settings, noteMode: mode }, { seconds, live: true });
  return estimate.priced ? { usd: estimate.usd, code: !!settings.codeEscalation } : null;
}

/**
 * The estimate as a sentence. An amount under a cent is said as such, never as $0.00.
 *
 * @param {{ usd: number, code: boolean }|null} estimate As `lectureEstimate` returns it.
 * @returns {string} '' without an estimate.
 */
export function estimateText(estimate) {
  if (!estimate) return '';
  const cost = `$${estimate.usd.toFixed(2)}`;
  if (estimate.usd < 0.01)
    return estimate.code
      ? t('This lecture: less than $0.01, more with code on screen (estimate).')
      : t('This lecture: less than $0.01 (estimate).');
  return estimate.code
    ? t('This lecture: about {cost}, more with code on screen (estimate).', { cost })
    : t('This lecture: about {cost} (estimate).', { cost });
}

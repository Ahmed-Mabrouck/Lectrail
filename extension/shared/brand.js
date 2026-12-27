/**
 * @file The product's name, tagline and source address, and the toolbar badge's colors. Imported by
 * the service worker and the study window. docs/BRAND.md is the source of truth:
 * change it first, then this file. The version is not here: the manifest is its single source, read
 * with `chrome.runtime.getManifest().version`.
 */

import { t } from './i18n.js';

/** The product's name and tagline, the tagline in the interface's language. */
export const BRAND = Object.freeze({
  name: 'Lectrail',
  tagline: t('Mark the moment. Keep the note.')
});
/** Where the source code is. While it is empty, what links to it stays hidden. */
export const SOURCE_URL = 'https://github.com/Ahmed-Mabrouck/Lectrail';

/**
 * Toolbar badge fill while recording (docs/BRAND.md, "Badge states"). The browser draws the badge
 * from JavaScript, so the badge colors are the one place hex values live outside the CSS tokens.
 * Text is white on REC and CAP, and graphite on the yellow attention fill.
 */
export const BADGE_REC = '#D0312D';
/** Toolbar badge fill of the CAP badge. */
export const BADGE_CAP = '#5B6270';
/** Toolbar badge fill, yellow, when something needs the learner. */
export const BADGE_ATTENTION = '#FFD43B';
/** Badge text on the REC and CAP fills. */
export const BADGE_TEXT = '#FFFFFF';
/** Badge text on the attention fill: graphite. */
export const BADGE_ATTENTION_TEXT = '#16181D';

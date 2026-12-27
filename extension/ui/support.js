/**
 * @file The one quiet "Support Lectrail" link in the study window's footer. Lectrail is free with
 * nothing held back, so this never asks, counts or reminds.
 */
/** The GitHub Sponsors address. Without one the link stays hidden. */
export const SUPPORT_URL = 'https://github.com/sponsors/Ahmed-Mabrouck';

/**
 * Points the footer link at the Sponsors page and shows it, when there is an address.
 *
 * @param {HTMLAnchorElement} link The hidden link in the page.
 * @param {string} [url=SUPPORT_URL] The Sponsors address; empty leaves the link hidden.
 */
export function showSupport(link, url = SUPPORT_URL) {
  if (!url) return;
  link.href = url;
  link.hidden = false;
}

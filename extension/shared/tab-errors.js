/**
 * @file Plain words for what Chrome answers when a tab can't be read. Its own messages are English
 * whatever the interface's language, and name tabs by number. Pure functions, with no browser APIs.
 */
import { t } from './i18n.js';

/** What Chrome answers while a tab is between two pages, or shows that one failed to load. */
export const BETWEEN_PAGES = /frame\b.*\b(?:removed|not ready|error page)/i;

/**
 * An error's message as the learner should read it.
 *
 * @param {string} [message] Any error's message.
 * @returns {string} Lectrail's words for one of Chrome's about a tab; any other message as it is.
 */
export function tabMessage(message) {
  const text = String(message || '');
  if (/^(?:No tab with id\b|The tab was closed)/i.test(text))
    return t(
      'The connected tab is closed. Open its page again, then click Lectrail’s toolbar icon.'
    );
  if (/^Cannot access (?:contents of|a chrome)|^The extensions gallery cannot/i.test(text))
    return t(
      'Lectrail cannot read the page in that tab. Go to the page you want to learn from, then click Lectrail’s toolbar icon.'
    );
  if (/^(?:The )?frame\b/i.test(text) && BETWEEN_PAGES.test(text))
    return t('The page in that tab has not loaded. Reload it, then try again.');
  return text;
}

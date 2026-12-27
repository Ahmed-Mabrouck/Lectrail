/**
 * @file Who may send Lectrail's runtime messages. Its own pages, the offscreen engine and the
 * service worker may send any; a content script runs inside a course page's tab, so it may send
 * only the messages it exists for (the snip overlay's answer). A web page can't reach these
 * listeners at all (no `externally_connectable`), so this guards against a course page that gets
 * hold of its content script's world. The rule is pure, for tests.
 */

/**
 * Whether a runtime message may be handled. A content script's sender has the page's tab and the
 * page's (or frame's) address. An extension page in a tab (the study window, a source) has an
 * address under the origin; the side panel, the offscreen document and the service worker have no
 * tab.
 *
 * @param {chrome.runtime.MessageSender} sender Who sent it, as Chrome reports it.
 * @param {{ type: string }} message The message.
 * @param {{ id: string, origin: string }} self `chrome.runtime.id` and `chrome.runtime.getURL('')`.
 * @param {string[]} [pageTypes=[]] The message types a content script may send to this listener.
 * @returns {boolean} False for another extension, and for a content script's other message types.
 */
export function trustedSender(sender, message, self, pageTypes = []) {
  if (!sender || !self?.id || sender.id !== self.id) return false;
  // A content script's sender has the page's tab and the page's (or frame's) address. An
  // extension page in a tab (the study window, a source) has an address under the origin; the
  // side panel, the offscreen document and the service worker have no tab.
  const fromPage = !!sender.tab && !String(sender.url || '').startsWith(self.origin);
  return !fromPage || pageTypes.includes(message?.type);
}

/**
 * This extension's id and origin, in the shape `trustedSender` takes.
 *
 * @returns {{ id: string|undefined, origin: string }} Both empty outside an extension.
 */
export const lectrailSelf = () => ({
  id: globalThis.chrome?.runtime?.id,
  origin: globalThis.chrome?.runtime?.getURL?.('') || ''
});

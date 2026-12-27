/**
 * @file Timestamp links in the notes: a click seeks the lecture's own player instead of opening
 * another tab. The panel and the study window ask the service worker (background.js, `SEEK`), which
 * finds the lesson's tab and seeks it; with no such tab the link opens in a new one. The pure parts
 * live here so tests can reach them.
 */
import { lessonIdentity } from './core.js';

/**
 * Whether a lesson has a player to seek. Only a recorded video does: documents and articles keep
 * their own links.
 *
 * @param {import('../shared/types.js').Lesson|null|undefined} session The lesson.
 * @returns {boolean} True for a video, and for a missing lesson or kind.
 */
export const seekable = session => !session?.sourceKind || session.sourceKind === 'video';

/**
 * Whether two addresses name the same lesson.
 *
 * @param {string} a One address.
 * @param {string} b The other.
 * @returns {boolean} False also when either address is not a lesson's.
 */
export function sameLesson(a, b) {
  try {
    return lessonIdentity(a) === lessonIdentity(b);
  } catch {
    return false;
  }
}

/**
 * The tab to seek: the recorded tab while it still shows the lesson, else any tab showing it. A tab
 * whose address the extension cannot read (no host access) is trusted only when it is the recorded
 * tab, which Lectrail was given access to when it started.
 *
 * @param {{ id: number, url?: string }[]} tabs The open tabs.
 * @param {string} url The lesson's address.
 * @param {number|null} recordedId The id of the tab it was recorded in.
 * @returns {{ id: number, url?: string }|null} The tab, or null when none shows the lesson.
 */
export function findLessonTab(tabs, url, recordedId) {
  const recorded = tabs.find(t => t.id === recordedId);
  if (recorded && (recorded.url == null || sameLesson(recorded.url, url))) return recorded;
  return tabs.find(t => t.url && sameLesson(t.url, url)) || null;
}

/**
 * The message that asks the service worker to seek a lesson's player.
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {number} seconds Video seconds; rounded down, never below 0.
 * @param {number|null} [tabId] The tab the lesson was recorded in.
 * @param {string} link The address to open when no tab shows the lesson.
 * @returns {{ url: string, seconds: number, tabId: number|null, link: string, length: number|null }}
 *   The request. `length` is the video's, on a site without an adapter, where two lessons may differ
 *   in a `t` only (core.js sameLesson).
 */
export const seekRequest = (session, seconds, tabId, link) => ({
  url: session.url,
  seconds: Math.max(0, Math.floor(Number(seconds) || 0)),
  tabId: tabId || null,
  link,
  length: (session.platform === 'web' && session.duration) || null
});

/**
 * Runs inside the lesson page (executeScript, main world, so it must stand alone): moves the
 * biggest visible video, as content.js picks it, to the moment with a plain currentTime assignment,
 * which is what the player's own scrubbing does.
 *
 * @param {number} seconds Video seconds.
 * @param {number|null} [expected] The length the video must have, in seconds.
 * @returns {boolean} False when the page shows no video, or one of another length.
 */
export function seekPlayer(seconds, expected = null) {
  const video = [...document.querySelectorAll('video')]
    .filter(v => v.clientWidth * v.clientHeight > 0)
    .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  if (!video) return false;
  const length = video.duration;
  if (expected && Number.isFinite(length) && Math.abs(length - expected) > 2) return false;
  video.currentTime =
    Number.isFinite(length) && length > 0 ? Math.min(seconds, length - 0.1) : seconds;
  return true;
}

/**
 * The panel side of a click on a time: seeks the lesson's tab, or opens the link when none was
 * found or the service worker did not answer.
 *
 * @param {{ url: string, seconds: number, tabId: number|null, link: string }} request From
 *   seekRequest.
 * @param {object} actions How to reach the browser.
 * @param {(type: string, data: object) => Promise<{ found?: boolean }>} actions.ask Sends a message
 *   to the service worker.
 * @param {(link: string) => Promise<unknown>} actions.open Opens a tab.
 * @returns {Promise<boolean>} True when a tab was seeked.
 */
export async function openMoment(request, { ask, open }) {
  let reply;
  try {
    reply = await ask('SEEK', request);
  } catch {
    reply = null;
  }
  if (!reply?.found) await open(request.link);
  return !!reply?.found;
}

/**
 * @file Notices a course site that changed its page. Lectrail reads the course and lecture names
 * from the page (adapters.js); when a site changes, they can go missing while the video and its
 * captions still work. The study window then says so instead of quietly naming a lesson after its
 * address. Pure functions, with no browser APIs.
 */
import { provisionalTitle } from '../notes/core.js';

const COURSE_SITES = ['udemy', 'coursera', 'linkedin', 'youtube'];
// English only: content.js's name for a course with neither a title nor an id
const UNNAMED = 'My course';
/**
 * A page still loading looks unreadable too, so it is read again after this many milliseconds
 * before anything is said.
 */
export const RECHECK_MS = 5000;

/**
 * Whether neither the course's nor the lecture's name could be read, though the video was found.
 * Udemy with its sidebar hidden still names the course, so that alone is no reason: the lecture's
 * name follows once the sidebar shows. On sites that are not course sites the names are only ever a
 * guess, so they never count.
 *
 * @param {object} sample What content.js read from the page: `video`, `platform`, `course`,
 *   `courseId` and the lecture's title.
 * @returns {boolean} True when the study window should say it can't read the page.
 */
export function pageUnreadable(sample) {
  if (!sample?.video || !COURSE_SITES.includes(sample.platform)) return false;
  const course = String(sample.course || '').trim();
  return (!course || course === sample.courseId || course === UNNAMED) && provisionalTitle(sample);
}

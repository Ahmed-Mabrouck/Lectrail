/**
 * @file Lectures of a fixture Udemy course for the upload tests: three sections of two lectures,
 * with notes, left (final) unless a test says otherwise.
 */
/** The fixture course, as a lesson names it. */
export const COURSE = {
  platform: 'udemy',
  courseId: 'node-guide',
  course: 'Node.js: The Complete Guide'
};
/** The course's upload record id, `<platform>:<courseId>`. */
export const KEY = 'udemy:node-guide';
/** The section titles by section number. */
export const NAMES = { 1: 'Introduction', 2: 'Middleware', 3: 'Routing' };
/**
 * A recorded lecture with notes, left (final) unless `fields` says `left: false`.
 *
 * @param {number} section Section number, 1 to 3.
 * @param {number} place The lecture's place in its section, from 1.
 * @param {object} [fields] Fields to set over the defaults.
 * @returns {import('../../extension/shared/types.js').Lesson} The lesson.
 */
export function lecture(section, place, fields = {}) {
  const id = `lec-${section}-${place}`;
  return {
    id,
    identity: `https://www.udemy.com/course/node-guide/learn/lecture/${section}0${place}`,
    url: `https://www.udemy.com/course/node-guide/learn/lecture/${section}0${place}`,
    course: COURSE.course,
    courseId: COURSE.courseId,
    platform: COURSE.platform,
    lesson: `Lecture ${section}.${place}`,
    lessonId: `lesson-${section}-${place}`,
    subject: 'Programming',
    module: NAMES[section],
    sectionNumber: section,
    lectureInSection: place,
    order: section * 10 + place,
    lastSeconds: 120,
    duration: 120,
    left: true,
    updated: '2026-12-12T10:00:00.000Z',
    noteRevision: 1,
    cues: [{ id: 'c1', start: 0, end: 5, text: `Lecture ${section}.${place} speaks.` }],
    frames: [],
    events: [],
    personalNotes: '',
    result: {
      sessionId: id,
      summary: `What lecture ${section}.${place} teaches.`,
      sections: [
        { id: 's1', seconds: 0, heading: 'The point', body: '- A point.', evidenceIds: ['c1'] }
      ],
      screenshots: [],
      questions: [],
      uncertainties: []
    },
    ...fields
  };
}
/** The course's detected outline: each section with its two lectures. */
export const structure = {
  source: 'detected',
  sections: [1, 2, 3].map(number => ({
    number,
    title: NAMES[number],
    count: 2,
    lectures: [1, 2].map(place => ({ title: `Lecture ${number}.${place}`, number: place, url: '' }))
  }))
};

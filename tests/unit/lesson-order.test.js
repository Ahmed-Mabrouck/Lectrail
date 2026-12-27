/**
 * @file A lecture's order numbers its note ({order}): the platform's own lecture number when the
 * page shows it, not the order the lectures were recorded in.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { lessonOrder, updateTitle } from '../../extension/notes/core.js';

const page = numbers => ({ lesson: 'Custom Middleware Class', course: 'Course', ...numbers });

test("a new lecture takes the platform's lecture number", () => {
  // Udemy's sidebar reads "32. Custom Middleware Class": lecture 32 of the course.
  assert.deepEqual(lessonOrder(page({ lectureNumber: 32 }), undefined, []), {
    order: 32,
    provisional: false
  });
  // Being the first lecture recorded in a course does not make it number 1.
  assert.equal(lessonOrder(page({ lectureNumber: 32 }), undefined, [{ order: 5 }]).order, 32);
});

test('without a number on the page the next number is provisional', () => {
  assert.deepEqual(lessonOrder(page({}), undefined, [{ order: 3 }, { order: 7 }]), {
    order: 8,
    provisional: true
  });
  assert.deepEqual(lessonOrder(page({}), undefined, []), { order: 1, provisional: true });
});

test('a lecture recorded before keeps its order', () => {
  assert.deepEqual(lessonOrder(page({ lectureNumber: 32 }), { order: 4 }, []), {
    order: 4,
    provisional: false
  });
  assert.deepEqual(lessonOrder(page({}), { order: 9, orderProvisional: true }, []), {
    order: 9,
    provisional: true
  });
});

test('a provisional order gives way to the number the page shows later, and only then', () => {
  const session = { lesson: 'Custom Middleware Class', order: 1, orderProvisional: true };
  updateTitle(session, page({}));
  assert.equal(session.order, 1, 'no number yet');
  updateTitle(session, page({ lectureNumber: 32, sectionNumber: 4, lectureInSection: 6 }));
  assert.equal(session.order, 32);
  assert.equal(session.orderProvisional, undefined);
  assert.equal(session.sectionNumber, 4);
  // An order the learner set is never replaced.
  const yours = { lesson: 'Custom Middleware Class', order: 3 };
  updateTitle(yours, page({ lectureNumber: 32 }));
  assert.equal(yours.order, 3);
  assert.equal(yours.lectureNumber, 32);
});

test('the same video played outside its course changes neither its place nor its section', () => {
  const inList = {
      courseId: 'list',
      lesson: 'Loops',
      order: 3,
      orderProvisional: true,
      module: ''
    },
    alone = {
      courseId: 'video',
      course: 'Loops',
      lesson: 'Loops',
      module: 'Another part',
      sectionNumber: 1,
      lectureNumber: 1,
      lectureInSection: 1
    };
  const before = structuredClone(inList);
  updateTitle(inList, alone);
  assert.deepEqual(inList, before);
  // A title still waited for comes from any page that shows the video; the numbers don't.
  const waiting = {
    ...before,
    lesson: 'YouTube',
    pendingTitle: { lesson: 'YouTube', numbers: {}, provisional: 'YouTube', module: '' }
  };
  updateTitle(waiting, alone);
  assert.deepEqual(waiting, before);
  // In its own course the page's numbers count.
  updateTitle(waiting, { ...alone, courseId: 'list', lectureNumber: 7, lectureInSection: 7 });
  assert.deepEqual([waiting.order, waiting.lectureInSection], [7, 7]);
});

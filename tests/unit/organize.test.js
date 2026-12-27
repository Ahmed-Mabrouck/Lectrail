/**
 * @file A course's subject and learning path, suggested once by the AI (organize.js).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ORGANIZE_LENGTH,
  organizeDue,
  organizeFill,
  organizeInput,
  organizeName,
  organizePrompt,
  organizeStatus
} from '../../extension/ai/organize.js';

const lecture = {
  platform: 'udemy',
  courseId: 'asp-net-core',
  course: 'Asp.Net Core 10 (.NET 10) | True Ultimate Guide',
  lesson: 'Custom Middleware Class',
  module: 'Middleware'
};

test('a course is asked about once, and only while its subject or path is empty', () => {
  assert.equal(organizeDue(lecture, {}), true);
  assert.equal(organizeDue(lecture, undefined), true);
  assert.equal(organizeDue(lecture, { subject: 'Web development' }), true, 'the path is empty');
  assert.equal(organizeDue(lecture, { subject: 'Web', learningPath: 'Backend' }), false);
  assert.equal(organizeDue({ ...lecture, subject: 'Web', learningPath: 'Backend' }, {}), false);
  assert.equal(organizeDue(lecture, { organizeAsked: 1 }), false, 'never asked twice');
  assert.equal(organizeDue({ ...lecture, courseId: '' }, {}), false, 'no course to file');
});

test('the request carries the course names and your own subjects and paths, nothing else', () => {
  const profiles = {
    subjects: { 'Computer science': {} },
    courses: {
      'udemy:a': { subject: 'Web development', learningPath: 'ASP.NET Core backend' },
      'udemy:b': { subject: 'Web development', learningPath: '' },
      'youtube:c': { noteMode: 'hybrid' }
    }
  };
  const input = organizeInput({ ...lecture, cues: [{ text: 'never sent' }] }, profiles, 'Arabic');
  assert.deepEqual(input, {
    language: 'Arabic',
    platform: 'udemy',
    course: lecture.course,
    lesson: lecture.lesson,
    section: 'Middleware',
    existingSubjects: ['Computer science', 'Web development'],
    existingPaths: ['ASP.NET Core backend']
  });
  const prompt = organizePrompt(input);
  assert.equal(prompt.schemaName, 'lectrail_organize');
  assert.deepEqual(prompt.images, []);
  assert.deepEqual(prompt.schema.required, ['subject', 'learningPath']);
  const sent = JSON.parse(prompt.text);
  assert.deepEqual(sent.preferences, { language: 'Arabic' });
  assert.deepEqual(sent.existingSubjects, input.existingSubjects);
  assert.ok(!('correction' in sent));
  assert.ok(prompt.text.length < 600, 'a small request');
  assert.match(JSON.parse(organizePrompt(input, { correction: 'bad' }).text).correction, /bad/);
});

test('a suggested name is one clean line a folder can hold', () => {
  assert.equal(organizeName('  "Web development." '), 'Web development');
  assert.equal(organizeName('Web/Mobile\\Apps'), 'Web Mobile Apps');
  assert.equal(organizeName('Line one\nline two'), 'Line one line two');
  assert.equal(organizeName(''), '');
  assert.equal(organizeName(undefined), '');
  assert.equal(organizeName('x'.repeat(200)).length, ORGANIZE_LENGTH);
});

test('the answer fills only what is empty and never replaces your own', () => {
  const answer = { subject: 'Web development', learningPath: 'ASP.NET Core backend' };
  assert.deepEqual(organizeFill({}, answer), answer);
  assert.deepEqual(organizeFill({ subject: 'My subject' }, answer), {
    learningPath: 'ASP.NET Core backend'
  });
  assert.deepEqual(organizeFill({ subject: 'Mine', learningPath: 'Mine too' }, answer), {});
  assert.deepEqual(organizeFill({}, { subject: '  ', learningPath: '' }), {});
  assert.deepEqual(organizeFill({ subject: '   ' }, answer), answer, 'blank counts as empty');
});

test('the status line names what was filled', () => {
  assert.equal(
    organizeStatus('Course', { subject: 'Web development', learningPath: 'Backend' }),
    'Lectrail suggested the subject “Web development” and the learning path “Backend” for “Course”. Change them in Course & export.'
  );
  assert.match(
    organizeStatus('Course', { learningPath: 'Backend' }),
    /^Lectrail suggested the learning path “Backend” for/
  );
  assert.equal(organizeStatus('Course', {}), '');
});

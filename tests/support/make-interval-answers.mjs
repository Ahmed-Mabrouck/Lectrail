/**
 * @file Writes each fixture lecture's recorded Interval answers (`interval.answers`) into
 * tests/fixtures/lectures/<name>.json:
 *
 *     node tests/support/make-interval-answers.mjs
 *
 * The lecture is played in Interval mode (lecture-scenarios.mjs lectureSteps) and each call is
 * answered with what a good model writes for that request: the lecture's own Real-time note (its
 * recorded answers, played to the end) cut to the evidence the request carries. Each section of
 * that note that the request has evidence for is a `new` section, or an `add` to the section an
 * earlier call made from it, holding the lines of the section whose captions the request carries
 * (inference.js matchCues says which captions a line comes from; a line with none stays with the
 * line before it). Frames and their captions follow their sections, captions Real-time skipped
 * are skipped, and the summary, the one question a call may ask and the doubts come from the
 * Real-time note. So an Interval note has the Real-time note's words, in fewer, larger answers.
 * Run it again only after a deliberate change to the fixtures or to the request shapes.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as prettier from 'prettier';
import { assignHandles, handleOf, matchCues } from '../../extension/ai/inference.js';
import { linesOf } from '../../extension/ai/hybrid.js';
import { questionsFor } from '../../extension/ai/interval.js';
import {
  LECTURES,
  LONG_LECTURES,
  applyStep,
  lectureSteps,
  loadLecture,
  playRecorded
} from './lecture-scenarios.mjs';

/**
 * The Interval answers of one lecture.
 *
 * @param {object} lecture Its fixture.
 * @returns {object[]} One answer per Interval call, in order.
 */
function answersFor(lecture) {
  const { session: realtime } = playRecorded(lecture),
    note = realtime.result,
    skipped = new Set(realtime.skippedCueIds || []),
    cueById = new Map(lecture.cues.map(c => [c.id, c])),
    questions = [...note.questions],
    // The interval section made from each Real-time section, once a call has made it.
    made = new Map(),
    answers = [];
  for (const step of lectureSteps(lecture, { mode: 'interval' })) {
    const { input, session } = step,
      handle = new Map([...input.cues, ...input.images].map(x => [x.id, x.h])),
      sections = [],
      screenshots = [],
      place = new Map();
    for (const section of note.sections) {
      const mine = section.evidenceIds.filter(id => handle.has(id));
      if (!mine.length) continue;
      const own = new Set(mine),
        lines = linesOf(section.body),
        cues = section.evidenceIds.map(id => cueById.get(id)).filter(Boolean),
        held = matchCues(lines, cues);
      // A line belongs to this call when it holds a caption the call carries, and a line that
      // holds none goes with the line before it (the first with the section's first caption).
      let inside = cues.length ? own.has(cues[0].id) : true;
      const text = lines.filter((_, i) => {
        if (held[i].length) inside = held[i].some(c => own.has(c.id));
        return inside;
      });
      const evidenceIds = mine.map(id => handle.get(id)),
        id = made.get(section.id),
        key = id || 'n' + (sections.length + 1);
      sections.push(
        id && !text.length
          ? {
              action: 'fix',
              id,
              heading: session.result.sections.find(s => handleOf(s, session) === id).heading,
              body: session.result.sections.find(s => handleOf(s, session) === id).body,
              evidenceIds
            }
          : {
              action: id ? 'add' : 'new',
              id: key,
              heading: section.heading,
              body: text.join('\n').trim(),
              evidenceIds
            }
      );
      place.set(section.id, key);
      for (const shot of note.screenshots || [])
        if (shot.sectionId === section.id && handle.has(shot.id))
          screenshots.push({ id: handle.get(shot.id), caption: shot.caption, sectionId: key });
    }
    // As many of the note's questions as the call may ask (interval.js questionsFor).
    const asked = questions.splice(0, questionsFor(input));
    const answer = {
      sections,
      screenshots,
      skipped: input.cues.filter(c => skipped.has(c.id)).map(c => c.h),
      summary: note.summary,
      questions: asked,
      uncertainties: step.index === 0 ? [...(note.uncertainties || [])] : []
    };
    answers.push(answer);
    applyStep(session, step, answer);
    // The sections the call made, for the calls after it.
    assignHandles(session);
    for (const [realtimeId, key] of place) {
      if (made.has(realtimeId)) continue;
      const first = sections.find(s => s.id === key).evidenceIds[0],
        actual = [...handle].find(([, h]) => h === first)[0],
        made_ = session.result.sections.find(s => s.evidenceIds.includes(actual));
      made.set(realtimeId, handleOf(made_, session));
    }
  }
  return answers;
}

for (const name of [...LECTURES, ...LONG_LECTURES]) {
  const lecture = loadLecture(name),
    file = fileURLToPath(new URL(`../fixtures/lectures/${name}.json`, import.meta.url)),
    answers = answersFor(lecture);
  const next = { ...JSON.parse(readFileSync(file, 'utf8')) };
  next.interval = { answers };
  writeFileSync(
    file,
    await prettier.format(JSON.stringify(next), {
      ...(await prettier.resolveConfig(file)),
      filepath: file
    })
  );
  console.log(`${name}: ${answers.length} interval answer${answers.length === 1 ? '' : 's'}`);
}

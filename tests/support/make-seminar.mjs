/**
 * @file Writes tests/fixtures/lectures/seminar.json, the 20-minute fixture lecture, from its
 * script, tests/fixtures/seminar-script.json:
 *
 *     node tests/support/make-seminar.mjs
 *
 * The script holds the invented lecture as topics: each cue's `note` is the line a good model
 * writes for it ("" when the cue only continues the line before, null for filler), each frame says
 * what it shows and its caption (null when it isn't worth keeping), and a topic with `belongsTo` is
 * a later clarification of that topic. The lecture is played second by second in Real-time and in
 * Hybrid (lecture-scenarios.mjs lectureSteps), and every answer is what a good model writes for
 * that request, worked out from the script:
 * - a draft cites its cues and frames, adds to the section of a topic it continues, starts a new
 *   one for a new topic, skips filler, keeps captioned frames, and (unless it is lean) writes the
 *   summary (the first topic's sentence and up to four more, spread over the topics so far) and at
 *   most one question on a topic new in the request;
 * - a rewrite keeps one section per topic under its better heading, moves a clarification into the
 *   section of the topic it belongs to when both are in the stretch, marks the line that only
 *   restates one there as a repeat, and writes the summary and the questions its lean drafts left.
 * Run it again only after a deliberate change to the script or to the request shapes.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as prettier from 'prettier';
import { questionLimit } from '../../extension/ai/inference.js';
import { linesOf } from '../../extension/ai/hybrid.js';
import { applyStep, lectureSteps } from './lecture-scenarios.mjs';

const script = JSON.parse(
  readFileSync(new URL('../fixtures/seminar-script.json', import.meta.url), 'utf8')
);

// Cues and frames on the lecture's clock. A frame is taken as its cue ends, so it reaches the
// same draft as the words it illustrates.
const cues = [],
  frames = [],
  cueInfo = new Map(),
  frameInfo = new Map();
let clock = 0;
script.topics.forEach((topic, k) => {
  topic.cues.forEach((cue, i) => {
    const id = `sem-c${String(cues.length + 1).padStart(3, '0')}`;
    cues.push({
      id,
      start: clock,
      end: clock + cue.seconds,
      text: cue.text,
      source: 'player captions'
    });
    cueInfo.set(id, { ...cue, topic: k });
    clock += cue.seconds;
    for (const frame of topic.frames.filter(f => f.after === i)) {
      const fid = `frame-sem-${String(clock).padStart(4, '0')}`;
      frames.push({ id: fid, seconds: clock, kind: frame.kind, shows: frame.shows });
      frameInfo.set(fid, { ...frame, topic: k });
    }
  });
});
const duration = clock;

/**
 * The topic a stored section is about: the topic most of its cues come from.
 *
 * @param {object} section A note section.
 * @returns {number|undefined} The topic's index in the script.
 */
function topicOf(section) {
  const count = new Map();
  for (const id of section.evidenceIds || [])
    if (cueInfo.has(id))
      count.set(cueInfo.get(id).topic, (count.get(cueInfo.get(id).topic) || 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
}

/**
 * The lecture summary over the topics heard so far: the first topic's sentence and up to four
 * more, spread evenly over the rest, the latest included.
 *
 * @param {number[]} topics Topic indexes, in any order and possibly repeated.
 * @returns {string} The summary.
 */
function summaryOf(topics) {
  const seen = [...new Set(topics)].sort((a, b) => a - b),
    rest = seen.slice(1),
    picked =
      rest.length <= 4
        ? rest
        : [0, 1, 2, 3].map(i => rest[Math.round((i * (rest.length - 1)) / 3)]);
  return [seen[0], ...new Set(picked)].map(k => script.topics[k].summary).join(' ');
}
const heardTopics = (session, extra = []) =>
  [...(session.processedCueIds || []), ...extra]
    .filter(id => cueInfo.has(id))
    .map(id => cueInfo.get(id).topic);

/**
 * Joins the lines of one topic into a body: bullets one per line, a code block a paragraph apart.
 *
 * @param {string[]} lines Note lines from the script.
 * @returns {string} Markdown.
 */
const joinLines = lines =>
  lines.reduce(
    (text, line) =>
      !text
        ? line
        : `${text}${line.startsWith('```') || text.endsWith('```') ? '\n\n' : '\n'}${line}`,
    ''
  );

/**
 * What a good model writes for one draft request.
 *
 * @param {object} step A draft step from `lectureSteps`.
 * @returns {object} The answer in the request's short ids.
 */
function draftAnswer(step) {
  const { input, session } = step,
    groups = new Map(),
    skipped = [];
  for (const cue of input.cues) {
    const info = cueInfo.get(cue.id);
    if (info.note === null) {
      skipped.push(cue.h);
      continue;
    }
    if (!groups.has(info.topic)) groups.set(info.topic, { cues: [], lines: [], frames: [] });
    const group = groups.get(info.topic);
    group.cues.push(cue.h);
    if (info.note) group.lines.push(info.note);
  }
  for (const image of input.images) {
    const info = frameInfo.get(image.id);
    if (info.kind === 'talking head') continue;
    if (!groups.has(info.topic))
      throw Error(`Frame ${image.id} reached a draft without its topic's words.`);
    groups.get(info.topic).frames.push({ h: image.h, caption: info.caption });
  }
  const shown = (input.previous?.sections || []).map(s => ({
      ...s,
      topic: topicOf(session.result.sections.find(x => x.id === input.sectionRefs[s.id]))
    })),
    sections = [],
    screenshots = [];
  let n = 1;
  for (const [topic, group] of groups) {
    const home = shown.findLast(s => s.topic === topic && !s.edited),
      evidenceIds = [...group.cues, ...group.frames.map(f => f.h)];
    let id;
    if (home) {
      id = home.id;
      // Words that only continue a line already written are credited by the unchanged section.
      sections.push(
        group.lines.length
          ? {
              action: 'add',
              id,
              heading: script.topics[topic].heading,
              body: joinLines(group.lines),
              evidenceIds
            }
          : { action: 'fix', id, heading: home.heading, body: home.body, evidenceIds }
      );
    } else {
      if (!group.lines.length) throw Error(`Topic ${topic} starts without a note line.`);
      id = 'n' + n++;
      sections.push({
        action: 'new',
        id,
        heading: script.topics[topic].heading,
        body: joinLines(group.lines),
        evidenceIds
      });
    }
    for (const frame of group.frames)
      if (frame.caption) screenshots.push({ id: frame.h, caption: frame.caption, sectionId: id });
  }
  const answer = { sections, screenshots, skipped };
  if (!input.lean) {
    const asked = session.result?.questions || [],
      fresh = [...groups.keys()].find(
        k => script.topics[k].question && !asked.includes(script.topics[k].question)
      );
    answer.summary = summaryOf(
      heardTopics(
        session,
        input.cues.map(c => c.id)
      )
    );
    answer.questions =
      fresh !== undefined && asked.length < questionLimit(duration)
        ? [script.topics[fresh].question]
        : [];
  }
  answer.uncertainties = [];
  return answer;
}

/**
 * What a good model writes for one Hybrid rewrite request.
 *
 * @param {object} step A rewrite step from `lectureSteps`.
 * @returns {object} The answer, naming lines of the request's sections.
 */
function rewriteAnswer(step) {
  const { input, session } = step,
    window = input.sections.map(w => ({
      ...w,
      topic: topicOf(session.result.sections.find(s => s.id === w.id)),
      lines: linesOf(w.body).map(text => text.trim())
    })),
    groups = new Map();
  for (const section of window) {
    const target = script.topics[section.topic].belongsTo,
      key = target != null && window.some(x => x.topic === target) ? target : section.topic;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(section);
  }
  const restated = new Map(
    script.topics.flatMap(t => t.cues.filter(c => c.restates).map(c => [c.note, c.restates]))
  );
  const repeats = [];
  for (const members of groups.values())
    for (const section of members)
      section.lines.forEach((line, i) => {
        if (members.some(m => m.lines.includes(restated.get(line))))
          repeats.push(`${section.h}.${i + 1}`);
      });
  const asked = session.result?.questions || [];
  return {
    sections: [...groups].map(([topic, members]) => ({
      heading: script.topics[topic].rewriteHeading,
      lines: members.map(m => (m.lines.length > 1 ? `${m.h}.1-${m.lines.length}` : `${m.h}.1`))
    })),
    repeats,
    summary: summaryOf(heardTopics(session)),
    questions: [...new Set(window.map(s => s.topic))]
      .map(k => script.topics[k].question)
      .filter(q => q && !asked.includes(q))
      .slice(0, input.questionsWanted)
  };
}

const lecture = {
  about: script.about,
  session: { ...script.session, duration },
  settings: script.settings,
  cues,
  frames,
  answers: []
};
for (const step of lectureSteps(lecture, { mode: 'realtime' })) {
  const answer = draftAnswer(step);
  lecture.answers.push(answer);
  applyStep(step.session, step, answer);
}
const hybrid = { answers: [], rewrites: [] };
for (const step of lectureSteps(lecture, { mode: 'hybrid' })) {
  const answer = step.kind === 'rewrite' ? rewriteAnswer(step) : draftAnswer(step);
  hybrid[step.kind === 'rewrite' ? 'rewrites' : 'answers'].push(answer);
  applyStep(step.session, step, answer);
}
lecture.hybrid = hybrid;
// Written as the repository's formatter would write it, so `npm run format:check` passes.
const file = fileURLToPath(new URL('../fixtures/lectures/seminar.json', import.meta.url));
writeFileSync(
  file,
  await prettier.format(JSON.stringify(lecture), {
    ...(await prettier.resolveConfig(file)),
    filepath: file
  })
);
console.log(
  `seminar: ${duration} s, ${cues.length} cues, ${frames.length} frames; Real-time ${lecture.answers.length} drafts; Hybrid ${hybrid.answers.length} drafts and ${hybrid.rewrites.length} rewrites.`
);

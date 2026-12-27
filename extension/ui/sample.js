/**
 * @file The sample lecture's page (sample-lecture.js). It draws the recording with the same code as
 * a real lesson: the note's Markdown (markdown.js), where its images stand (inference.js
 * placeImages) and the file a vault would get (core.js renderLesson). It stores nothing but
 * SAMPLE_RECORD, and calls no one.
 */
import { formatNumber, localizePage, t, tn } from '../shared/i18n.js';
import { get, put } from '../library/db.js';
import { renderLesson, timestamp } from '../notes/core.js';
import { placeImages } from '../ai/inference.js';
import { renderLine, renderMarkdown } from '../notes/markdown.js';
import { SAMPLE, SAMPLE_RECORD, sampleAt } from '../notes/sample-lecture.js';

localizePage(document);
const $ = id => document.getElementById(id);
// The replay: three minutes in thirty seconds, drawn four times a second.
const SPEED = 6,
  STEP_MS = 250;
let at = SAMPLE.duration,
  timer = null,
  markdown = false,
  drawnNote = '',
  drawnEvidence = '';

/**
 * A new element with optional text and class.
 *
 * @param {string} tag The tag name.
 * @param {string} [text] Its text.
 * @param {string} [className] Its class attribute.
 * @returns {HTMLElement} The element.
 */
const element = (tag, text, className) => {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (className) e.className = className;
  return e;
};
/**
 * Merges into SAMPLE_RECORD: whether the sample was opened, and whether its card in the library was
 * removed.
 *
 * @param {object} fields The fields to set.
 * @returns {Promise<*>} Resolves once stored.
 */
const keep = async fields => put(SAMPLE_RECORD, { ...(await get(SAMPLE_RECORD)), ...fields });

/**
 * A time in the note: it shows that moment of the lecture, as a link in a real note does.
 *
 * @param {number} seconds Video seconds.
 * @param {string} [text] The button's words; by default the time.
 * @returns {HTMLButtonElement} The button.
 */
function timeLink(seconds, text = timestamp(seconds)) {
  const b = element('button', text, 'source-time');
  b.type = 'button';
  b.setAttribute('aria-label', t('Show the lecture at {time}', { time: timestamp(seconds) }));
  b.addEventListener('click', () => {
    stop();
    // The note and the evidence stay whole; only the lecture's screen moves.
    drawScreen(sampleAt(seconds + 0.01));
    $('sampleStatus').textContent = t('The lecture at {time}.', { time: timestamp(seconds) });
    $('sampleScreen').scrollIntoView({ block: 'nearest' });
  });
  return b;
}
/**
 * A screenshot with its time and caption.
 *
 * @param {import('../shared/types.js').Frame & { file: string }} frame The sample's frame.
 * @param {string} caption The caption, also the image's alternative text.
 * @returns {HTMLElement} The figure.
 */
function figure(frame, caption) {
  const f = element('figure'),
    img = element('img'),
    line = element('figcaption');
  img.src = frame.file;
  img.alt = caption;
  line.append(timeLink(frame.seconds), ` ${caption}`);
  f.append(img, line);
  return f;
}
/**
 * Draws the lecture's screen: the slide or title card, the caption and the time.
 *
 * @param {object} now sampleAt() of the moment.
 */
function drawScreen(now) {
  $('sampleSlide').hidden = !now.slide;
  if (now.slide && $('sampleSlide').getAttribute('src') !== now.slide)
    $('sampleSlide').src = now.slide;
  $('sampleCard').hidden = !!now.slide;
  $('sampleCard').textContent = SAMPLE.lesson;
  $('sampleCaption').textContent = now.caption;
  $('sampleTime').textContent = `${timestamp(now.seconds)} / ${timestamp(SAMPLE.duration)}`;
}
/**
 * Draws the captions and screenshots captured so far, only when their count changes.
 *
 * @param {object} now sampleAt() of the moment.
 */
function drawEvidence(now) {
  const signature = `${now.cues.length}/${now.frames.length}`;
  if (signature === drawnEvidence) return;
  drawnEvidence = signature;
  $('sampleCounts').textContent = [
    tn(now.cues.length, { one: '{n} caption', other: '{n} captions' }),
    tn(now.frames.length, { one: '{n} screenshot', other: '{n} screenshots' })
  ].join(' · ');
  $('sampleCues').replaceChildren(
    ...now.cues.map(c => {
      const li = element('li');
      li.append(element('span', timestamp(c.start), 'sample-at'), ` ${c.text}`);
      return li;
    })
  );
  $('sampleFrames').replaceChildren(
    ...now.frames.map(f =>
      figure(f, t('Screenshot {n}', { n: formatNumber(SAMPLE.frames.indexOf(f) + 1) }))
    )
  );
}
/**
 * Draws the note as far as it is written, or its Markdown file, only when it changes.
 *
 * @param {object} now sampleAt() of the moment.
 */
function drawNote(now) {
  const signature = `${now.sections.length}/${now.finished}/${markdown}`;
  if (signature === drawnNote) return;
  drawnNote = signature;
  const note = $('sampleNote'),
    nodes = [],
    images = SAMPLE.result.screenshots;
  if (markdown) {
    note.replaceChildren(element('pre', renderLesson(SAMPLE), 'code-block'));
    return;
  }
  if (now.finished) {
    const summary = element('div', undefined, 'note-summary');
    summary.append(renderMarkdown(SAMPLE.result.summary));
    nodes.push(summary);
  }
  for (const section of now.sections) {
    const article = element('article', undefined, 'note-section'),
      top = element('div', undefined, 'section-top'),
      body = element('div', undefined, 'note-body'),
      placed = placeImages(
        section,
        images.filter(i => i.sectionId === section.id),
        SAMPLE
      ),
      add = image =>
        body.append(
          figure(
            SAMPLE.frames.find(f => f.id === image.id),
            image.caption
          )
        );
    top.append(timeLink(section.seconds));
    const heading = element('h3');
    heading.append(renderLine(section.heading));
    article.append(top, heading, body);
    placed.start.forEach(add);
    for (const part of placed.parts) {
      body.append(renderMarkdown(part.text));
      part.images.forEach(add);
    }
    nodes.push(article);
  }
  if (now.finished) {
    // English only: headings of the English sample note, as the vault file has them.
    const headings = { terms: 'Key terms', questions: 'Review questions' };
    const terms = element('div', undefined, 'review-questions'),
      questions = element('div', undefined, 'review-questions'),
      termList = element('ul'),
      questionList = element('ol');
    for (const { term, definition } of SAMPLE.result.terms) {
      const li = element('li');
      li.append(element('strong', term), ' · ', renderLine(definition));
      termList.append(li);
    }
    for (const question of SAMPLE.result.questions) {
      const li = element('li');
      li.append(renderLine(question));
      questionList.append(li);
    }
    terms.append(element('h3', headings.terms), termList);
    questions.append(element('h3', headings.questions), questionList);
    nodes.push(terms, questions);
  }
  if (!nodes.length)
    nodes.push(
      element('p', t('The first notes arrive once there is enough speech to write about.'), 'help')
    );
  note.replaceChildren(...nodes);
}
/** Draws the page for the moment `at`. */
function draw() {
  const now = sampleAt(at);
  drawScreen(now);
  drawEvidence(now);
  drawNote(now);
}
/** Ends the replay and shows the finished note. */
function stop() {
  clearInterval(timer);
  timer = null;
  at = SAMPLE.duration;
  $('sampleReplay').textContent = t('Replay the recording');
  $('sampleFinish').disabled = true;
  draw();
}
$('sampleReplay').addEventListener('click', () => {
  if (timer) {
    stop();
    $('sampleStatus').textContent = t('Replay stopped. This is the finished note.');
    return;
  }
  at = 0;
  markdown = false;
  $('sampleMarkdown').setAttribute('aria-pressed', 'false');
  $('sampleReplay').textContent = t('Stop the replay');
  $('sampleFinish').disabled = false;
  $('sampleStatus').textContent = t(
    'Replaying. Captions, screenshots and notes arrive as they did.'
  );
  draw();
  timer = setInterval(() => {
    at += (SPEED * STEP_MS) / 1000;
    if (at < SAMPLE.duration) return draw();
    stop();
    $('sampleStatus').textContent = t('The lecture ended. This is the finished note.');
  }, STEP_MS);
});
$('sampleFinish').addEventListener('click', () => {
  stop();
  $('sampleStatus').textContent = t('This is the finished note.');
  $('sampleReplay').focus();
});
$('sampleMarkdown').addEventListener('click', () => {
  if (timer) stop();
  markdown = !markdown;
  $('sampleMarkdown').setAttribute('aria-pressed', String(markdown));
  draw();
});
$('sampleRemove').addEventListener('click', async () => {
  try {
    await keep({ removed: true });
    $('sampleRemoved').textContent = t(
      'Removed. Open the sample lecture at the bottom of Lectrail shows it again.'
    );
  } catch (error) {
    $('sampleRemoved').textContent = error.message;
  }
});
$('sampleTitle').textContent = SAMPLE.lesson;
$('sampleMeta').textContent = t('{course} · {minutes} minutes · in English', {
  course: t('Sample course'),
  minutes: formatNumber(SAMPLE.duration / 60)
});
draw();
void keep({ openedAt: Date.now() }).catch(() => {});

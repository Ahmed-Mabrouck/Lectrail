/**
 * @file A long synthetic lecture for the Interval size check: an hour of fast speech with a
 * screenshot every few seconds, far more than one request holds, with a stand-in for the model's
 * answer to any request (every caption cited, one section per request). Nothing in it is a fixture
 * of note quality, only of request size and of nothing being lost.
 */

/**
 * Builds the lecture. Screenshots come more often than the screenshot cap allows in practice, to
 * stress the split into parts.
 *
 * @param {object} [options]
 * @param {number} [options.minutes] Length of the speech.
 * @param {number} [options.cueSeconds] Length of each caption.
 * @param {number} [options.charsPerCue] About how many characters each caption holds.
 * @param {number} [options.frameEvery] Seconds between frames.
 * @returns {object} A lecture in the fixture format, without answers.
 */
export function syntheticLecture({
  minutes = 60,
  cueSeconds = 10,
  charsPerCue = 320,
  frameEvery = 5
} = {}) {
  const duration = minutes * 60,
    cues = [],
    frames = [];
  for (let start = 0, i = 1; start < duration; start += cueSeconds, i++) {
    let text = `Point ${i}.`;
    for (let w = 0; text.length < charsPerCue; w++)
      text += ` term${i}x${w} follows term${i}x${w + 1}`;
    cues.push({
      id: `syn-c${String(i).padStart(4, '0')}`,
      start,
      end: Math.min(duration, start + cueSeconds),
      text: text.slice(0, charsPerCue),
      source: 'player captions'
    });
  }
  for (let at = frameEvery; at < duration; at += frameEvery)
    frames.push({ id: `frame-syn-${String(at).padStart(4, '0')}`, seconds: at });
  return {
    session: {
      id: 'lecture-synthetic',
      course: 'Synthetic Course',
      courseId: 'synthetic-course',
      lesson: 'An hour of fast speech',
      lessonId: '1',
      platform: 'udemy',
      order: 1,
      url: 'https://www.udemy.com/course/synthetic-course/learn/lecture/1',
      duration,
      subject: 'Programming',
      updated: '2026-12-02T00:00:00.000Z'
    },
    settings: {
      language: 'English',
      detail: 'detailed',
      screenshotPolicy: 'Keep code, diagrams, equations and informative slides.',
      extraInstructions: ''
    },
    cues,
    frames,
    answers: []
  };
}

/**
 * What a model answers a request with: one new section citing every caption and frame it holds,
 * one line per caption.
 *
 * @param {object} input The request input.
 * @returns {object} The answer in the request's short ids.
 */
export function syntheticAnswer(input) {
  const lines = input.cues.length
    ? input.cues.map(c => `- ${c.text.slice(0, 100)}`)
    : ['- The screen changes without new speech.'];
  return {
    sections: [
      {
        action: 'new',
        id: 'n1',
        heading: `Part ${input.cues[0]?.h ?? input.images[0].h}`,
        body: lines.join('\n'),
        evidenceIds: [...input.cues.map(c => c.h), ...input.images.map(f => f.h)]
      }
    ],
    screenshots: [],
    skipped: [],
    summary: 'A long lecture of many points.',
    questions: [],
    uncertainties: []
  };
}

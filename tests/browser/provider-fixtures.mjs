/**
 * @file Fixture provider answers for the smoke tests: the streamed events Claude's Messages API and
 * OpenAI's Responses API send, and deterministic notes built from the evidence in a request.
 * Nothing here makes a network call.
 */

/**
 * Serializes server-sent events.
 *
 * @param {Array[]} events `[event, data]` pairs.
 * @returns {string} The stream body.
 */
const sse = events =>
  events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');

/**
 * A Claude Messages stream that answers with one text.
 *
 * @param {string} text The answer.
 * @param {string} model The model id.
 * @returns {string} The stream body.
 */
export const claudeStream = (text, model) =>
  sse([
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_fixture',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 30, output_tokens: 1 }
        }
      }
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 20 }
      }
    ],
    ['message_stop', { type: 'message_stop' }]
  ]);

/**
 * An OpenAI Responses stream that answers with one text.
 *
 * @param {string} text The answer.
 * @param {string} model The model id.
 * @returns {string} The stream body.
 */
export const openaiStream = (text, model) =>
  sse([
    ['response.output_text.delta', { type: 'response.output_text.delta', delta: text }],
    [
      'response.completed',
      {
        type: 'response.completed',
        response: {
          id: 'resp_fixture',
          model,
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
          usage: { input_tokens: 30, output_tokens: 20 }
        }
      }
    ]
  ]);

/**
 * The evidence JSON the runner sends: the first text block of the user message.
 *
 * @param {boolean} claude Whether the request is Claude's.
 * @param {object} body The request body.
 * @returns {object} The evidence.
 */
export const requestEvidence = (claude, body) =>
  JSON.parse(claude ? body.messages[0].content[0].text : body.input[0].content[0].text);

/**
 * A note answer in the short ids the request used: one new section citing every cue sent, as one
 * range when there are several ("c3-c9"), or, for visual-only evidence, the first frame; with the
 * first frame as its image.
 *
 * @param {object} evidence The evidence of the request.
 * @param {object} texts The words to answer with.
 * @param {string} texts.summary The lecture summary.
 * @param {string} texts.heading The section heading.
 * @param {string} texts.body The section body.
 * @param {string} texts.caption The image caption.
 * @param {string} [texts.uncertainty] The doubt to report.
 * @returns {object} The answer.
 */
export function noteResult(evidence, { summary, heading, body, caption, uncertainty }) {
  const numbers = evidence.cues.map(c => Number(/^c(\d+)$/.exec(c.id)?.[1]));
  const cited =
    numbers.length > 1 && numbers.every(Number.isFinite)
      ? [`c${Math.min(...numbers)}-c${Math.max(...numbers)}`]
      : evidence.cues.length
        ? evidence.cues.map(c => c.id)
        : [evidence.frames[0].id];
  return {
    sections: [{ action: 'new', id: 'n1', heading, body, evidenceIds: cited }],
    screenshots: evidence.frames.slice(0, 1).map(f => ({ id: f.id, caption, sectionId: 'n1' })),
    skipped: [],
    summary,
    questions: [],
    uncertainties: [
      uncertainty ??
        (evidence.cues.length
          ? 'Deterministic fixture provider; semantic accuracy not evaluated.'
          : 'Visual-only fixture; verify the image interpretation.')
    ]
  };
}

/**
 * A lecture cleanup answer (cleanup.js): every section of the request kept as one range of its
 * lines under its own heading, the first heading as a key term, a fixed summary and tag, and no
 * question.
 *
 * @param {object} evidence The evidence of the request.
 * @returns {object} The answer.
 */
export function cleanupResult(evidence) {
  return {
    sections: evidence.sections.map(s => ({
      heading: s.heading,
      lines: [
        Object.keys(s.lines).length > 1 ? `${s.id}.1-${Object.keys(s.lines).length}` : `${s.id}.1`
      ]
    })),
    repeats: [],
    terms: [{ term: evidence.sections[0].heading, definition: 'Fixture key term.' }],
    tags: ['fixture-cleanup'],
    summary: 'Fixture cleanup summary.',
    questions: []
  };
}

/**
 * A Hybrid rewrite answer (hybrid.js): every section of the request kept as one range of its
 * lines, the last two joined under one heading, with a fixed summary and no question.
 *
 * @param {object} evidence The evidence of the request.
 * @returns {object} The answer.
 */
export function rewriteResult(evidence) {
  const ranges = evidence.sections.map(s =>
    Object.keys(s.lines).length > 1 ? `${s.id}.1-${Object.keys(s.lines).length}` : `${s.id}.1`
  );
  const sections = evidence.sections.map((s, i) => ({ heading: s.heading, lines: [ranges[i]] }));
  if (sections.length > 1) {
    const last = sections.pop();
    sections.at(-1).lines.push(...last.lines);
    sections.at(-1).heading = 'Fixture rewrite: joined sections';
  }
  return { sections, repeats: [], summary: 'Fixture rewrite summary.', questions: [] };
}

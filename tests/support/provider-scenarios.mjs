/**
 * @file Handcrafted provider responses for the dev-replay tests. Each scenario is one provider call
 * and the response the provider would send. `node tests/support/make-replay-fixtures.mjs` records
 * them into tests/fixtures/replay/; the tests then replay those files with no network access.
 */
import {
  assignHandles,
  inferenceInput,
  notePrompt,
  NOTE_MAX_TOKENS
} from '../../extension/ai/inference.js';
import { tutorPrompt, TUTOR_MAX_TOKENS } from '../../extension/ai/tutor.js';
import { rewritePrompt, REWRITE_MAX_TOKENS } from '../../extension/ai/hybrid.js';
import { cleanupPrompt, CLEANUP_MAX_TOKENS } from '../../extension/ai/cleanup.js';
import { generate, embed, transcribe, listModels } from '../../extension/ai/providers.js';
import {
  LECTURES,
  LONG_LECTURES,
  cleanupRequest,
  forcedRewrite,
  loadLecture,
  lectureInputs,
  playMode
} from './lecture-scenarios.mjs';

/** Obviously fake keys. Tests assert they never reach a fixture file. */
export const KEYS = {
  claude: 'test-claude-key-REPLAY-ONLY-0001',
  openai: 'test-openai-key-REPLAY-ONLY-0002'
};

/** A tiny JPEG header is enough: replay never decodes images. */
export const FRAME_DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQ==';

/**
 * A two-minute lesson with two captions and one frame.
 *
 * @returns {import('../../extension/shared/types.js').Lesson} A new copy.
 */
export function lessonSession() {
  return {
    id: 'replay-session',
    course: 'Replay Course',
    courseId: 'replay-course',
    lesson: 'Gradient descent',
    lessonId: 'gd',
    platform: 'youtube',
    order: 1,
    url: 'https://www.youtube.com/watch?v=replay&list=replay-course',
    duration: 120,
    updated: '2026-11-26T00:00:00.000Z',
    cues: [
      {
        id: 'c1',
        start: 0,
        end: 12,
        text: 'Gradient descent moves the parameters against the gradient of the loss.',
        source: 'player captions'
      },
      {
        id: 'c2',
        start: 12,
        end: 30,
        text: 'The learning rate scales every step; too large and the loss overshoots.',
        source: 'player captions'
      }
    ],
    frames: [{ id: 'frame-20', seconds: 20 }],
    events: [],
    result: null
  };
}

/** The note preferences the single note scenarios send. */
export const NOTE_SETTINGS = {
  language: 'English',
  detail: 'detailed',
  screenshotPolicy: 'Keep diagrams, code and slides; skip talking heads.',
  extraInstructions: '',
  model: ''
};

/**
 * The lesson's evidence with its short ids (c1, c2, f1), as the engine sends it.
 *
 * @param {object} [session] The lesson; it gets its short ids.
 * @returns {object} The note request input.
 */
export function noteInput(session = lessonSession()) {
  assignHandles(session);
  return inferenceInput(session, NOTE_SETTINGS, [
    { id: 'frame-20', seconds: 20, dataUrl: FRAME_DATA_URL }
  ]);
}

/** A model's answer to the note request, in the short ids the request used. */
export const NOTE_RESULT = {
  sections: [
    {
      action: 'new',
      id: 'n1',
      heading: 'Stepping against the gradient',
      body: 'Each update subtracts the gradient of the loss from the parameters: $\\theta \\leftarrow \\theta - \\eta \\nabla L(\\theta)$.',
      evidenceIds: ['c1']
    },
    {
      action: 'new',
      id: 'n2',
      heading: 'Choosing the learning rate',
      body: 'The learning rate $\\eta$ scales every step. A rate that is too large overshoots the minimum, as the loss curve shows.',
      evidenceIds: ['c2', 'f1']
    }
  ],
  screenshots: [{ id: 'f1', caption: 'Loss curve for three learning rates', sectionId: 'n2' }],
  skipped: [],
  summary:
    'Gradient descent lowers the loss by stepping against the gradient, scaled by the learning rate.',
  questions: ['What happens to the loss when the learning rate is too large?'],
  uncertainties: []
};

/** The two passages the tutor scenario asks about. */
export const TUTOR_SOURCES = [
  { id: 'S1', text: 'Gradient descent moves the parameters against the gradient of the loss.' },
  { id: 'S2', text: 'The learning rate scales every step; too large and the loss overshoots.' }
];
/** A model's answer to the tutor request. */
export const TUTOR_RESULT = {
  answer:
    'Each step moves against the gradient [S1], and its size is set by the learning rate [S2].',
  citationIds: ['S1', 'S2'],
  insufficient: false,
  practice: 'Predict what a learning rate ten times larger does to the loss curve.',
  practiceAnswer: 'It overshoots the minimum and may diverge.'
};

/* ----------------------------- Response builders ----------------------------- */

/**
 * Serializes server-sent events.
 *
 * @param {Array[]} events `[event, data]` pairs.
 * @returns {string} The stream body.
 */
const sse = events =>
  events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
/**
 * Cuts a text into the deltas a stream sends.
 *
 * @param {string} text The whole text.
 * @param {number} [size] Characters per piece.
 * @returns {string[]} The pieces; empty for an empty text.
 */
const pieces = (text, size = 40) => text.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g')) || [];
/**
 * A successful event-stream response.
 *
 * @param {string} body The stream.
 * @returns {object} `{ status, contentType, body }`.
 */
const ok = body => ({ status: 200, contentType: 'text/event-stream; charset=utf-8', body });
/**
 * A JSON response.
 *
 * @param {number} status HTTP status.
 * @param {object} value What to serialize.
 * @returns {object} `{ status, contentType, body }`.
 */
const json = (status, value) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(value)
});

/**
 * A Claude Messages stream.
 *
 * @param {object} options
 * @param {string} options.model The model id.
 * @param {string} [options.text] The answer's text.
 * @param {string} [options.stopReason] Why it stopped.
 * @param {object} [options.usage] `input`, `cacheWrite`, `cacheRead` and `output` tokens.
 * @param {boolean} [options.thinking] Adds a thinking block.
 * @param {object} [options.stopDetails] Details of a refusal.
 * @param {object} [options.midStreamError] An error that arrives partway through the text.
 * @returns {object} The response.
 */
function anthropicStream({
  model,
  text = '',
  stopReason = 'end_turn',
  usage = {},
  thinking = false,
  stopDetails,
  midStreamError
}) {
  const events = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_replay',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: usage.input ?? 0,
            cache_creation_input_tokens: usage.cacheWrite ?? 0,
            cache_read_input_tokens: usage.cacheRead ?? 0,
            output_tokens: 1
          }
        }
      }
    ]
  ];
  let index = 0;
  if (thinking) {
    events.push(
      [
        'content_block_start',
        {
          type: 'content_block_start',
          index,
          content_block: { type: 'thinking', thinking: '', signature: '' }
        }
      ],
      [
        'content_block_delta',
        {
          type: 'content_block_delta',
          index,
          delta: { type: 'signature_delta', signature: 'replay-signature' }
        }
      ],
      ['content_block_stop', { type: 'content_block_stop', index }]
    );
    index++;
  }
  if (text) {
    events.push([
      'content_block_start',
      { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }
    ]);
    for (const piece of pieces(text))
      events.push([
        'content_block_delta',
        { type: 'content_block_delta', index, delta: { type: 'text_delta', text: piece } }
      ]);
    if (midStreamError) {
      events.push(['error', { type: 'error', error: midStreamError }]);
      return ok(sse(events));
    }
    events.push(['content_block_stop', { type: 'content_block_stop', index }]);
  }
  events.push(
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: {
          stop_reason: stopReason,
          stop_sequence: null,
          ...(stopDetails ? { stop_details: stopDetails } : {})
        },
        usage: { output_tokens: usage.output ?? 0 }
      }
    ],
    ['message_stop', { type: 'message_stop' }]
  );
  return ok(sse(events));
}

/**
 * An OpenAI Responses stream.
 *
 * @param {object} options
 * @param {string} options.model The model id.
 * @param {string} [options.text] The answer's text.
 * @param {object} [options.usage] `input`, `cached` and `output` tokens.
 * @param {string} [options.refusal] A refusal in place of the text.
 * @param {string} [options.incomplete] Why the response was cut short.
 * @param {object} [options.failed] The error of a failed response.
 * @returns {object} The response.
 */
function openaiStream({ model, text = '', usage = {}, refusal, incomplete, failed }) {
  const base = { id: 'resp_replay', object: 'response', model, status: 'in_progress', output: [] };
  const events = [
    ['response.created', { type: 'response.created', response: base }],
    ['response.in_progress', { type: 'response.in_progress', response: base }]
  ];
  if (failed) {
    events.push([
      'response.failed',
      { type: 'response.failed', response: { ...base, status: 'failed', error: failed } }
    ]);
    return ok(sse(events));
  }
  const content = refusal
    ? [{ type: 'refusal', refusal }]
    : [{ type: 'output_text', text, annotations: [] }];
  if (refusal)
    events.push(
      [
        'response.refusal.delta',
        { type: 'response.refusal.delta', output_index: 0, content_index: 0, delta: refusal }
      ],
      [
        'response.refusal.done',
        { type: 'response.refusal.done', output_index: 0, content_index: 0, refusal }
      ]
    );
  else
    for (const delta of pieces(text))
      events.push([
        'response.output_text.delta',
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta }
      ]);
  const done = {
    ...base,
    status: incomplete ? 'incomplete' : 'completed',
    ...(incomplete ? { incomplete_details: { reason: incomplete } } : {}),
    output: [
      { type: 'message', id: 'msg_replay', role: 'assistant', status: 'completed', content }
    ],
    usage: {
      input_tokens: usage.input ?? 0,
      input_tokens_details: { cached_tokens: usage.cached ?? 0 },
      output_tokens: usage.output ?? 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: (usage.input ?? 0) + (usage.output ?? 0)
    }
  };
  events.push(
    incomplete
      ? ['response.incomplete', { type: 'response.incomplete', response: done }]
      : ['response.completed', { type: 'response.completed', response: done }]
  );
  return ok(sse(events));
}

/**
 * A Claude error response.
 *
 * @param {number} status HTTP status.
 * @param {string} type The error type.
 * @param {string} message The text.
 * @param {object} [details] The `details` object.
 * @returns {object} The response.
 */
const anthropicError = (status, type, message, details) =>
  json(status, {
    type: 'error',
    error: { type, message, ...(details ? { details } : {}) },
    request_id: 'req_replay'
  });
/**
 * An OpenAI error response.
 *
 * @param {number} status HTTP status.
 * @param {string} type The error type.
 * @param {string|null} code The error code.
 * @param {string} message The text.
 * @returns {object} The response.
 */
const openaiError = (status, type, code, message) =>
  json(status, { error: { message, type, param: null, code } });

/* --------------------------------- Scenarios --------------------------------- */

/**
 * The smallest generate request, for the error scenarios.
 *
 * @param {string} text The user text, which makes each request's replay key unique.
 * @returns {object} Prompt, schema and limit.
 */
const tiny = text => ({
  prompt: { system: 'Replay fixture.', text, images: [] },
  schema: {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
    additionalProperties: false
  },
  schemaName: 'replay_case',
  maxTokens: 200
});

/**
 * The call that asks for notes on `noteInput()`.
 *
 * @param {'claude'|'openai'} provider The service.
 * @param {string} model The model id.
 * @returns {{ fn: string, args: object }} The call.
 */
const noteCall = (provider, model) => {
  const prompt = notePrompt(noteInput());
  return {
    fn: 'generate',
    args: {
      provider,
      model,
      prompt,
      schema: prompt.schema,
      schemaName: prompt.schemaName,
      maxTokens: NOTE_MAX_TOKENS
    }
  };
};
/**
 * The call that asks the tutor a question.
 *
 * @param {'claude'|'openai'} provider The service.
 * @param {string} model The model id.
 * @returns {{ fn: string, args: object }} The call.
 */
const tutorCall = (provider, model) => {
  const prompt = tutorPrompt({ question: 'Why does the loss overshoot?', sources: TUTOR_SOURCES });
  return {
    fn: 'generate',
    args: {
      provider,
      model,
      prompt,
      schema: prompt.schema,
      schemaName: prompt.schemaName,
      maxTokens: TUTOR_MAX_TOKENS
    }
  };
};
/** The draft step's default model on each provider. */
export const LECTURE_MODELS = { claude: 'claude-haiku-5-5', openai: 'gpt-6-luna' };
/**
 * The call for one draft of a reference lecture.
 *
 * @param {'claude'|'openai'} provider The service.
 * @param {object} input The draft's request input.
 * @returns {{ fn: string, args: object }} The call.
 */
const lectureCall = (provider, input) => {
  const prompt = notePrompt(input);
  return {
    fn: 'generate',
    args: {
      provider,
      model: LECTURE_MODELS[provider],
      prompt,
      schema: prompt.schema,
      schemaName: prompt.schemaName,
      maxTokens: NOTE_MAX_TOKENS
    }
  };
};
/**
 * The name of a draft's scenario. There is one request per draft of each reference lecture
 * (Real-time mode), on Claude Haiku and on OpenAI's draft model, both answering with the lecture's
 * recorded answer. The first draft writes the instructions to the prompt cache and every later
 * draft reads them.
 *
 * @param {string} name The lecture.
 * @param {number} index The draft, from 0.
 * @param {'claude'|'openai'} [provider] The service.
 * @returns {string} The scenario name.
 */
export const lectureScenario = (name, index, provider = 'claude') =>
  `lecture-${name}-${index + 1}${provider === 'claude' ? '' : '-' + provider}`;
const LECTURE_SCENARIOS = Object.fromEntries(
  [...LECTURES, ...LONG_LECTURES].flatMap(name => {
    const lecture = loadLecture(name),
      inputs = lectureInputs(lecture);
    return ['claude', 'openai'].flatMap(provider =>
      inputs.map((input, index) => {
        const text = JSON.stringify(lecture.answers[index]);
        return [
          lectureScenario(name, index, provider),
          {
            call: lectureCall(provider, input),
            response:
              provider === 'claude'
                ? anthropicStream({
                    model: LECTURE_MODELS.claude,
                    text,
                    usage: index
                      ? { input: 900 + 250 * index, cacheRead: 1700, output: 650 }
                      : { input: 900, cacheWrite: 1700, output: 650 }
                  })
                : openaiStream({
                    model: LECTURE_MODELS.openai,
                    text,
                    usage: { input: 2600 + 250 * index, cached: index ? 1700 : 0, output: 650 }
                  })
          }
        ];
      })
    );
  })
);

/**
 * The name of a scenario of a lecture played in Hybrid. Hybrid (hybrid.js) runs on each service's
 * default interval-step model, which is the draft step's:
 * - every request of the 20-minute lecture played in Hybrid (its drafts, full or lean, and its
 *   stretches' rewrites), each answered with its recorded answer;
 * - for each reference lecture, a rewrite of its whole Real-time note (forcedRewrite), answered
 *   with the fixture's `rewrite`.
 *
 * @param {string} name The lecture.
 * @param {'draft'|'rewrite'} kind The request.
 * @param {number} index Its number among its kind, from 0.
 * @param {'claude'|'openai'} [provider] The service.
 * @returns {string} The scenario name.
 */
export const hybridScenario = (name, kind, index, provider = 'claude') =>
  `hybrid-${name}-${kind}-${index + 1}${provider === 'claude' ? '' : '-' + provider}`;
/**
 * The name of the whole-note rewrite scenario of a reference lecture.
 *
 * @param {string} name The lecture.
 * @param {'claude'|'openai'} [provider] The service.
 * @returns {string} The scenario name.
 */
export const rewriteScenario = (name, provider = 'claude') =>
  `rewrite-${name}${provider === 'claude' ? '' : '-' + provider}`;
/**
 * A generate call on a service's draft-step model.
 *
 * @param {'claude'|'openai'} provider The service.
 * @param {object} prompt The prompt with its schema.
 * @param {number} maxTokens The output limit.
 * @returns {{ fn: string, args: object }} The call.
 */
const modelCall = (provider, prompt, maxTokens) => ({
  fn: 'generate',
  args: {
    provider,
    model: LECTURE_MODELS[provider],
    prompt,
    schema: prompt.schema,
    schemaName: prompt.schemaName,
    maxTokens
  }
});
/**
 * The stream that answers a `modelCall`.
 *
 * @param {'claude'|'openai'} provider The service.
 * @param {object} answer The recorded answer.
 * @param {number} index The request's number, which sets the made-up token counts.
 * @returns {object} The response.
 */
const modelResponse = (provider, answer, index) =>
  provider === 'claude'
    ? anthropicStream({
        model: LECTURE_MODELS.claude,
        text: JSON.stringify(answer),
        usage: { input: 900 + 250 * index, cacheRead: index ? 1700 : 0, output: 500 }
      })
    : openaiStream({
        model: LECTURE_MODELS.openai,
        text: JSON.stringify(answer),
        usage: { input: 2600 + 250 * index, cached: index ? 1700 : 0, output: 500 }
      });
const HYBRID_SCENARIOS = Object.fromEntries([
  ...LONG_LECTURES.flatMap(name =>
    playMode(loadLecture(name), 'hybrid').steps.flatMap(step =>
      ['claude', 'openai'].map(provider => [
        hybridScenario(name, step.kind, step.index, provider),
        {
          call:
            step.kind === 'rewrite'
              ? modelCall(provider, rewritePrompt(step.input), REWRITE_MAX_TOKENS)
              : modelCall(provider, notePrompt(step.input), NOTE_MAX_TOKENS),
          response: modelResponse(provider, step.answer, step.index)
        }
      ])
    )
  ),
  ...LECTURES.flatMap(name => {
    const lecture = loadLecture(name),
      { input } = forcedRewrite(lecture);
    return ['claude', 'openai'].map(provider => [
      rewriteScenario(name, provider),
      {
        call: modelCall(provider, rewritePrompt(input), REWRITE_MAX_TOKENS),
        response: modelResponse(provider, lecture.rewrite, 0)
      }
    ]);
  })
]);

/**
 * The name of an Interval scenario. Interval (interval.js) runs on each service's interval-step
 * model, which is the draft step's by default: every note request of every reference lecture played
 * in Interval, answered with its recorded `interval` answer.
 *
 * @param {string} name The lecture.
 * @param {number} index The request, from 0.
 * @param {'claude'|'openai'} [provider] The service.
 * @returns {string} The scenario name.
 */
export const intervalScenario = (name, index, provider = 'claude') =>
  `interval-${name}-${index + 1}${provider === 'claude' ? '' : '-' + provider}`;
const INTERVAL_SCENARIOS = Object.fromEntries(
  [...LECTURES, ...LONG_LECTURES].flatMap(name =>
    playMode(loadLecture(name), 'interval').steps.flatMap(step =>
      ['claude', 'openai'].map(provider => [
        intervalScenario(name, step.index, provider),
        {
          call: modelCall(provider, notePrompt(step.input), NOTE_MAX_TOKENS),
          response: modelResponse(provider, step.answer, step.index)
        }
      ])
    )
  )
);

/** Each service's default model of the cleanup step. */
export const CLEANUP_MODELS = { claude: 'claude-sonnet-5-5', openai: 'gpt-6-sol' };
/**
 * The name of a cleanup scenario. For every fixture lecture there is the cleanup request that ends
 * it with the pass on, answered with its recorded `cleanup` answer, in Real-time (Hybrid sends the
 * same) and, where its note differs, Interval.
 *
 * @param {string} name The lecture.
 * @param {'realtime'|'interval'} mode The note mode.
 * @param {'claude'|'openai'} [provider] The service.
 * @returns {string} The scenario name.
 */
export const cleanupScenario = (name, mode, provider = 'claude') =>
  `cleanup-${name}-${mode}${provider === 'claude' ? '' : '-' + provider}`;
const CLEANUP_SCENARIOS = Object.fromEntries(
  [...LECTURES, ...LONG_LECTURES].flatMap(name => {
    const lecture = loadLecture(name),
      realtime = cleanupPrompt(cleanupRequest(lecture, 'realtime').input),
      interval = cleanupPrompt(cleanupRequest(lecture, 'interval').input);
    return [
      ['realtime', realtime],
      ...(interval.text === realtime.text ? [] : [['interval', interval]])
    ].flatMap(([mode, prompt]) =>
      ['claude', 'openai'].map(provider => [
        cleanupScenario(name, mode, provider),
        {
          call: {
            fn: 'generate',
            args: {
              provider,
              model: CLEANUP_MODELS[provider],
              prompt,
              schema: prompt.schema,
              schemaName: prompt.schemaName,
              maxTokens: CLEANUP_MAX_TOKENS
            }
          },
          response:
            provider === 'claude'
              ? anthropicStream({
                  model: CLEANUP_MODELS.claude,
                  text: JSON.stringify(lecture.cleanup[mode]),
                  usage: { input: 3000, output: 700 }
                })
              : openaiStream({
                  model: CLEANUP_MODELS.openai,
                  text: JSON.stringify(lecture.cleanup[mode]),
                  usage: { input: 3000, cached: 0, output: 700 }
                })
        }
      ])
    );
  })
);

/**
 * The call of an error or edge scenario.
 *
 * @param {'claude'|'openai'} provider The service.
 * @param {string} model The model id.
 * @param {string} label Makes the request unique.
 * @returns {{ fn: string, args: object }} The call.
 */
const caseCall = (provider, model, label) => ({
  fn: 'generate',
  args: { provider, model, ...tiny(label) }
});

/** Every scenario by name: the call and the response the provider sends. */
export const SCENARIOS = {
  ...LECTURE_SCENARIOS,
  ...HYBRID_SCENARIOS,
  ...INTERVAL_SCENARIOS,
  ...CLEANUP_SCENARIOS,
  'claude-note-haiku': {
    call: noteCall('claude', 'claude-haiku-5-5'),
    response: anthropicStream({
      model: 'claude-haiku-5-5',
      text: JSON.stringify(NOTE_RESULT),
      usage: { input: 1840, cacheWrite: 0, cacheRead: 0, output: 412 }
    })
  },
  'claude-note-sonnet': {
    call: noteCall('claude', 'claude-sonnet-5-5'),
    response: anthropicStream({
      model: 'claude-sonnet-5-5',
      text: JSON.stringify(NOTE_RESULT),
      thinking: true,
      usage: { input: 312, cacheWrite: 0, cacheRead: 1528, output: 655 }
    })
  },
  'claude-tutor': {
    call: tutorCall('claude', 'claude-haiku-5-5'),
    response: anthropicStream({
      model: 'claude-haiku-5-5',
      text: JSON.stringify(TUTOR_RESULT),
      usage: { input: 640, output: 120 }
    })
  },
  'claude-401': {
    call: caseCall('claude', 'claude-haiku-5-5', 'case 401'),
    response: anthropicError(401, 'authentication_error', 'Invalid API key.')
  },
  'claude-429': {
    call: caseCall('claude', 'claude-haiku-5-5', 'case 429'),
    response: anthropicError(
      429,
      'rate_limit_error',
      'Number of request tokens has exceeded your per-minute rate limit.'
    )
  },
  'claude-429-spend-cap': {
    call: caseCall('claude', 'claude-haiku-5-5', 'case 429 spend cap'),
    response: anthropicError(
      429,
      'rate_limit_error',
      'You have reached your specified API usage limits.',
      {
        error_code: 'enforced_spend_limit_reached'
      }
    )
  },
  'claude-500': {
    call: caseCall('claude', 'claude-haiku-5-5', 'case 500'),
    response: anthropicError(500, 'api_error', 'Internal server error')
  },
  'claude-529': {
    call: caseCall('claude', 'claude-haiku-5-5', 'case 529'),
    response: anthropicError(529, 'overloaded_error', 'Overloaded')
  },
  'claude-overloaded-mid-stream': {
    call: caseCall('claude', 'claude-haiku-5-5', 'case overloaded mid-stream'),
    response: anthropicStream({
      model: 'claude-haiku-5-5',
      text: '{"ok":',
      midStreamError: { type: 'overloaded_error', message: 'Overloaded' }
    })
  },
  'claude-refusal': {
    call: caseCall('claude', 'claude-sonnet-5-5', 'case refusal'),
    response: anthropicStream({
      model: 'claude-sonnet-5-5',
      stopReason: 'refusal',
      stopDetails: { type: 'refusal', category: null, explanation: null },
      usage: { input: 20, output: 0 }
    })
  },
  'claude-incomplete': {
    call: caseCall('claude', 'claude-haiku-5-5', 'case incomplete'),
    response: anthropicStream({
      model: 'claude-haiku-5-5',
      text: '{"ok":',
      stopReason: 'max_tokens',
      usage: { input: 20, output: 200 }
    })
  },
  'claude-models': {
    call: { fn: 'listModels', args: { provider: 'claude' } },
    response: json(200, {
      data: [
        {
          type: 'model',
          id: 'claude-sonnet-5-5',
          display_name: 'Claude Sonnet 5.5',
          created_at: '2026-10-01T00:00:00Z'
        },
        {
          type: 'model',
          id: 'claude-haiku-5-5',
          display_name: 'Claude Haiku 5.5',
          created_at: '2026-09-01T00:00:00Z'
        }
      ],
      has_more: false,
      first_id: 'claude-sonnet-5-5',
      last_id: 'claude-haiku-5-5'
    })
  },
  'openai-note': {
    call: noteCall('openai', 'gpt-6-luna'),
    response: openaiStream({
      model: 'gpt-6-luna',
      text: JSON.stringify(NOTE_RESULT),
      usage: { input: 2100, cached: 1536, output: 430 }
    })
  },
  'openai-tutor': {
    call: tutorCall('openai', 'gpt-6-luna'),
    response: openaiStream({
      model: 'gpt-6-luna',
      text: JSON.stringify(TUTOR_RESULT),
      usage: { input: 700, cached: 0, output: 110 }
    })
  },
  'openai-401': {
    call: caseCall('openai', 'gpt-6-luna', 'case 401'),
    response: openaiError(
      401,
      'invalid_request_error',
      'invalid_api_key',
      'Incorrect API key provided.'
    )
  },
  'openai-429': {
    call: caseCall('openai', 'gpt-6-luna', 'case 429'),
    response: openaiError(
      429,
      'requests',
      'rate_limit_exceeded',
      'Rate limit reached for requests.'
    )
  },
  'openai-429-quota': {
    call: caseCall('openai', 'gpt-6-luna', 'case 429 quota'),
    response: openaiError(
      429,
      'insufficient_quota',
      'insufficient_quota',
      'You exceeded your current quota.'
    )
  },
  'openai-500': {
    call: caseCall('openai', 'gpt-6-luna', 'case 500'),
    response: openaiError(
      500,
      'server_error',
      null,
      'The server had an error processing your request.'
    )
  },
  'openai-failed-stream': {
    call: caseCall('openai', 'gpt-6-luna', 'case failed stream'),
    response: openaiStream({
      model: 'gpt-6-luna',
      failed: { code: 'server_error', message: 'The model failed to generate a response.' }
    })
  },
  'openai-refusal': {
    call: caseCall('openai', 'gpt-6-luna', 'case refusal'),
    response: openaiStream({ model: 'gpt-6-luna', refusal: 'I can’t help with that.' })
  },
  'openai-incomplete': {
    call: caseCall('openai', 'gpt-6-luna', 'case incomplete'),
    response: openaiStream({
      model: 'gpt-6-luna',
      text: '{"ok":',
      incomplete: 'max_output_tokens',
      usage: { input: 20, output: 200 }
    })
  },
  'openai-embed': {
    call: {
      fn: 'embed',
      args: { model: 'text-embedding-3-small', texts: ['gradient descent', 'learning rate'] }
    },
    response: json(200, {
      object: 'list',
      data: [
        { object: 'embedding', index: 1, embedding: [0.5, -0.25, 0.125] },
        { object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] }
      ],
      model: 'text-embedding-3-small',
      usage: { prompt_tokens: 6, total_tokens: 6 }
    })
  },
  'openai-transcribe': {
    call: {
      fn: 'transcribe',
      args: {
        model: 'gpt-4o-mini-transcribe',
        audio: new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4])], {
          type: 'audio/webm'
        })
      }
    },
    response: json(200, {
      text: 'The learning rate scales every step.',
      usage: {
        type: 'tokens',
        input_tokens: 150,
        input_token_details: { text_tokens: 0, audio_tokens: 150 },
        output_tokens: 12,
        total_tokens: 162
      }
    })
  },
  'openai-transcribe-duration': {
    call: {
      fn: 'transcribe',
      args: {
        model: 'whisper-1',
        audio: new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 9, 9])], { type: 'audio/webm' })
      }
    },
    response: json(200, {
      text: 'A second segment.',
      usage: { type: 'duration', seconds: 30 }
    })
  },
  'openai-models': {
    call: { fn: 'listModels', args: { provider: 'openai' } },
    response: json(200, {
      object: 'list',
      data: [
        { id: 'gpt-4o-mini-transcribe', object: 'model', created: 1742000000, owned_by: 'system' },
        { id: 'gpt-6-luna', object: 'model', created: 1790000000, owned_by: 'system' },
        { id: 'gpt-6-sol', object: 'model', created: 1790000000, owned_by: 'system' }
      ]
    })
  }
};

const functions = { generate, embed, transcribe, listModels };

/**
 * Runs one scenario's call against a fetch implementation, with no retries.
 *
 * @param {string} name A key of `SCENARIOS`.
 * @param {Function} fetchImpl The fetch to call.
 * @param {object} [extra] More arguments for the provider function.
 * @returns {Promise<object>} What the provider function resolves to.
 */
export function runScenario(name, fetchImpl, extra = {}) {
  const { fn, args } = SCENARIOS[name].call;
  const provider = args.provider || 'openai';
  return functions[fn]({ ...args, apiKey: KEYS[provider], fetchImpl, maxRetries: 0, ...extra });
}

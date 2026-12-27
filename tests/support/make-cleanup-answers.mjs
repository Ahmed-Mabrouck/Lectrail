/**
 * @file Writes each fixture lecture's recorded cleanup answers (`cleanup`) into
 * tests/fixtures/lectures/<name>.json:
 *
 *     node tests/support/make-cleanup-answers.mjs
 *
 * The lecture is played with the cleanup pass on (lecture-scenarios.mjs lectureSteps: lean drafts,
 * then one cleanup request once the lecture is left), in Real-time (Hybrid leaves the same note)
 * and in Interval, and the cleanup is answered with what a good model writes for that request:
 * - the regrouping and headings: for the six short lectures their hand-written whole-note rewrite
 *   (`rewrite`, which hybrid.test.js already checks), for the seminar the plan below. A bare
 *   section handle ("s8") stands for all of that section's lines in the mode's note;
 * - the repeats, key terms and tags: hand-written below from each lecture's note;
 * - the summary and the questions: the ones the same mode writes without the cleanup, so the
 *   measurement compares the same content (at most the questions the request allows).
 * Each answer is applied once here (cleanup.js applyCleanup), so a fixture that would be refused
 * is never written. Run it again only after a deliberate change to the fixtures or the requests.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as prettier from 'prettier';
import { applyCleanup } from '../../extension/ai/cleanup.js';
import { linesOf } from '../../extension/ai/hybrid.js';
import {
  LECTURES,
  LONG_LECTURES,
  cleanupRequest,
  loadLecture,
  playMode
} from './lecture-scenarios.mjs';

const term = (term, definition) => ({ term, definition });
const PLANS = {
  intro: {
    terms: [
      term(
        'Data-cleaning toolkit',
        'The reusable functions the course builds: read a CSV file, fix its messy text, count and group the values, and plot the result.'
      ),
      term(
        'Python 3.12',
        "The version used throughout; on versions older than 3.10 a couple of examples won't run as shown."
      ),
      term(
        'Code along',
        'Pause, type the code yourself and break it on purpose to see what the errors look like.'
      )
    ],
    tags: ['python', 'data-cleaning', 'course-overview']
  },
  dictionaries: {
    terms: [
      term('`str.split()`', 'With no arguments, splits a string on any whitespace into a list.'),
      term(
        'Insertion order',
        'Dictionaries keep their keys in the order they were first added, so you can rely on it.'
      ),
      term(
        '`dict.get`',
        '`counts.get(word, 0)` returns the current count, or `0` for a word that is not a key yet.'
      ),
      term('`KeyError`', "Raised by `counts[word] += 1` on a key that doesn't exist yet."),
      term(
        '`collections.Counter`',
        'A dictionary that counts a whole list in one call and adds `most_common`.'
      ),
      term(
        '`most_common(n)`',
        'Returns the `n` most frequent words with their counts, as a list of tuples.'
      ),
      term(
        '`re.findall`',
        'With the pattern `[a-z]+`, returns the runs of letters and drops everything else.'
      ),
      term(
        '`sorted` with a `key`',
        'Sorts by what the key function returns, such as each pair’s count; a tuple key breaks ties.'
      )
    ],
    tags: ['python', 'dictionaries', 'counting', 'regular-expressions', 'sorting']
  },
  overview: {
    terms: [
      term(
        'Heat loss calculator',
        "Estimates each room's heat lost per hour from its walls, windows and insulation, and shows what a change saves."
      ),
      term(
        'Case studies',
        'Three very different audited homes, each with a full report: thermal images, airtightness numbers and an upgrade plan.'
      ),
      term(
        'Payback challenges',
        'From a house plan and its energy bills, find the three upgrades with the best payback.'
      )
    ],
    tags: ['home-energy-audit', 'heat-loss', 'course-overview']
  },
  demo: {
    terms: [
      term(
        'Board',
        'Where the messages that matter from email, calendar and team chat land, in five columns from Ideas to Done.'
      ),
      term(
        'Assistant',
        'Set up by you, it reads the messages, turns them into tasks and drafts plans, checklists and timelines.'
      ),
      term('Timeline view', 'Lays the remaining tasks out week by week.'),
      term('Weekly digest', 'A short audio summary of everything that changed in the week.'),
      term('Focus mode', 'In beta: talk the plan through with the assistant out loud.')
    ],
    tags: ['taskloom', 'project-management', 'product-demo']
  },
  clip: {
    terms: [term('Sandbox account', 'The free account you need to run the course exercises.')],
    tags: ['sandbox-account', 'sign-up', 'course-setup']
  },
  faults: {
    terms: [
      term('Retry', 'Put a failed job back on the queue to run again, after a delay.'),
      term(
        'Thundering herd',
        'Many jobs that failed together retrying at the same moment and hitting the server at once.'
      ),
      term(
        'Exponential backoff',
        'The delay doubles with each attempt: `delay = base * 2^attempt`.'
      ),
      term(
        'Jitter',
        'A small random amount added to the delay so retries spread out; full jitter spreads the load best.'
      ),
      term('Transient error', 'A failure worth retrying, such as a timeout.'),
      term(
        'Dead-letter queue',
        'A separate queue for jobs that ran out of attempts or failed permanently, kept with their payload and error.'
      ),
      term('Idempotent', 'Safe to run more than once, as a retried job must be.'),
      term('Idempotency key', "The job's id, checked before the work and recorded after it.")
    ],
    tags: ['background-jobs', 'retries', 'exponential-backoff', 'idempotency']
  },
  seminar: {
    // The help-text section continues the argparse one, and its second line restates s6.5 (the
    // RESTATED rule in inference.js confirms it). "Recap" names the moment, not the idea. The
    // recap's first two lines are marked as repeats too, as a model might, but no other line holds
    // all of them, so they stay. (Interval's s8 doesn't repeat its code block: the merge drops an
    // identical block.)
    sections: [
      ['What the habit tracker does', 's1'],
      ['A dataclass models one habit', 's2'],
      ['Dates are stored as ISO strings', 's3'],
      ['Saving habits as JSON', 's4'],
      ['Loading habits and surviving a bad file', 's5'],
      ['argparse subcommands and their help text', 's6', 's7'],
      ['Wiring the add and done commands', 's8'],
      ['Counting a streak', 's9'],
      ['Streaks across midnight and time zones', 's10'],
      ['Formatting the list output', 's11'],
      ['Testing the streak with pytest', 's12'],
      ['Running the tool', 's13'],
      ['Packaging with a console script', 's14'],
      ['What the project brings together', 's15']
    ].map(([heading, ...lines]) => ({ heading, lines })),
    repeats: { realtime: ['s7.2', 's15.1-2'], interval: ['s7.2', 's15.1-2'] },
    terms: [
      term('`@dataclass`', "A decorator that writes the class's `__init__` method."),
      term('`default_factory=list`', 'Gives each habit its own empty `done` list.'),
      term(
        'ISO date string',
        'A date as `isoformat()` text such as `2026-12-02`; such strings sort in date order.'
      ),
      term('`asdict`', 'Turns each `Habit` into a dictionary before `json.dumps` writes it.'),
      term('Subparsers', 'One `argparse` subcommand per action: `add`, `done` and `list`.'),
      term(
        'Streak',
        'The number of consecutive days ending today that the habit was done; done yesterday but not yet today still counts.'
      ),
      term('`timedelta(days=1)`', 'Steps the date back one day at a time while counting.'),
      term(
        'pytest',
        'Runs the functions whose names start with `test_`; each test is a plain function with an `assert`.'
      ),
      term(
        'Console script',
        'A short installed command, `habits`, mapped to a function in `pyproject.toml`.'
      )
    ],
    tags: ['python', 'command-line', 'argparse', 'dataclasses', 'pytest']
  }
};

/**
 * Turns a bare section handle into the range of all its lines in this request.
 *
 * @param {object} input The cleanup request input.
 * @param {string} ref A line reference such as `s7.2`, or a section handle such as `s8`.
 * @returns {string} A line reference or range.
 * @throws {Error} When the request has no such section.
 */
const expand = (input, ref) => {
  if (ref.includes('.')) return ref;
  const section = input.sections.find(s => s.h === ref),
    count = section ? linesOf(section.body).length : 0;
  if (!count) throw Error(`No section ${ref} in the request.`);
  return count > 1 ? `${ref}.1-${count}` : `${ref}.1`;
};

/**
 * The cleanup answer of one lecture in one mode, checked by applying it.
 *
 * @param {string} name The lecture's name.
 * @param {object} lecture Its fixture.
 * @param {'realtime'|'interval'} mode The note mode.
 * @returns {object} The answer.
 */
function answerFor(name, lecture, mode) {
  const plan = PLANS[name],
    { session, input } = cleanupRequest(lecture, mode),
    { result } = playMode(lecture, mode).session;
  const sections = (plan.sections || lecture.rewrite.sections).map(s => ({
    heading: s.heading,
    lines: s.lines.map(ref => expand(input, ref))
  }));
  const answer = {
    sections,
    repeats: plan.repeats?.[mode] || [],
    terms: plan.terms,
    tags: plan.tags,
    summary: result.summary,
    questions: result.questions.slice(0, input.questionsWanted)
  };
  applyCleanup(session, input, answer);
  return answer;
}

for (const name of [...LECTURES, ...LONG_LECTURES]) {
  const lecture = loadLecture(name),
    file = fileURLToPath(new URL(`../fixtures/lectures/${name}.json`, import.meta.url));
  const cleanup = {
    realtime: answerFor(name, lecture, 'realtime'),
    interval: answerFor(name, lecture, 'interval')
  };
  const next = { ...JSON.parse(readFileSync(file, 'utf8')), cleanup };
  writeFileSync(
    file,
    await prettier.format(JSON.stringify(next), {
      ...(await prettier.resolveConfig(file)),
      filepath: file
    })
  );
  console.log(
    `${name}: cleanup answers for Real-time and Interval (${cleanup.realtime.sections.length} sections, ${cleanup.realtime.terms.length} key terms)`
  );
}

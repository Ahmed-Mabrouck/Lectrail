/**
 * @file The duplicate rules: a code block
 * the AI adds again lands once, with a lead-in left pointing at nothing; of near-duplicate images
 * in a section the settled one stays, each image sits in the section its time falls in, in time
 * order, and the learner's own screenshots and snips are never touched. Small synthetic lessons
 * only: no course material, no network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assignHandles,
  codeBlocks,
  inferenceInput,
  mergeGenerated,
  placeImages,
  repeatedCaptions,
  repeatedCode,
  sameCaption,
  sameCode,
  withoutCopiedCode,
  withoutRepeats
} from '../../extension/ai/inference.js';
import {
  OWN_FRAMES,
  noteCoverage,
  noteImages,
  noteScreenshots,
  renderLesson
} from '../../extension/notes/core.js';
import { finalCode } from '../../extension/notes/code-part.js';
import { captureReport } from '../../extension/capture/capture-report.js';
import { applyChunk } from '../support/lecture-scenarios.mjs';

// A lesson with the given cues heard so far, handles assigned.
function lesson(cues, extra = {}) {
  const session = {
    id: 'lesson-dup',
    course: 'Course',
    lesson: 'Lesson',
    url: 'https://www.youtube.com/watch?v=x&list=c',
    platform: 'youtube',
    duration: 600,
    cues,
    frames: [],
    events: [],
    result: null,
    processedCueIds: [],
    processedFrameIds: [],
    userEditedSectionIds: [],
    ...extra
  };
  assignHandles(session);
  return session;
}
const said = (id, start, end, text = 'Point ' + id) => ({ id, start, end, text });
const draft = session => {
  assignHandles(session);
  return inferenceInput(session, {}, []);
};
const answer = (sections = [], extra = {}) => ({
  sections,
  screenshots: [],
  skipped: [],
  summary: '',
  questions: [],
  uncertainties: [],
  ...extra
});
const section = (action, id, evidenceIds, body, heading = 'Heading') => ({
  action,
  id,
  heading,
  body,
  evidenceIds
});
const fence = (code, lang = 'python') => '```' + lang + '\n' + code + '\n```';
const COUNT = 'counts = {}\nfor word in words:\n    counts[word] = counts.get(word, 0) + 1';

/* ------------------------------ Identical code blocks ------------------------------ */

test('code blocks are the same when only whitespace differs, and a language one side lacks', () => {
  const [a] = codeBlocks(fence(COUNT)),
    [respaced] = codeBlocks(
      fence('counts = {}\n\nfor word in words:\n  counts[word] = counts.get(word, 0) + 1  ')
    ),
    [bare] = codeBlocks(fence(COUNT, '')),
    [other] = codeBlocks(fence(COUNT, 'javascript')),
    [oneCharacter] = codeBlocks(fence(COUNT.replace('0) + 1', '0) + 2')));
  assert.deepEqual([a.lang, a.from, a.to], ['python', 0, 4]);
  assert.ok(sameCode(a, respaced), 'two spaces or four, blank lines and trailing spaces');
  assert.ok(sameCode(a, bare) && sameCode(bare, a), 'a block without a language matches');
  assert.ok(!sameCode(a, other), 'two languages named and different: two blocks');
  assert.ok(!sameCode(a, oneCharacter), 'a block differing by one character stays apart');
  // An empty block is never a copy; an unclosed fence is no block.
  assert.ok(!sameCode(...codeBlocks('```\n```\n\n```\n```')));
  assert.deepEqual(codeBlocks('```python\nx = 1'), []);
  // Repeats are counted across bodies, in order.
  assert.equal(repeatedCode([fence(COUNT), `- Again:\n\n${fence(COUNT)}`, fence(COUNT, '')]), 2);
  assert.equal(repeatedCode([fence(COUNT), fence(COUNT.replace('word', 'term'))]), 0);
});

test('in Python and YAML a line that moves in or out makes another block; elsewhere it does not', () => {
  const same = (a, b, lang) =>
      sameCode(codeBlocks(fence(a, lang))[0], codeBlocks(fence(b, lang))[0]),
    each = 'for n in [1, 2, 3]:\n    total += n\n    print(total)',
    once = 'for n in [1, 2, 3]:\n    total += n\nprint(total)';
  for (const lang of ['python', 'py', '']) assert.ok(!same(each, once, lang), lang);
  const service = 'web:\n  image: app\n  ports:\n    - 80\n  restart: always',
    nested = 'web:\n  image: app\n  ports:\n    - 80\n    restart: always';
  for (const lang of ['yaml', 'yml', '']) assert.ok(!same(service, nested, lang), lang);
  // One names its language and the other doesn't.
  assert.ok(!sameCode(codeBlocks(fence(each))[0], codeBlocks(fence(once, ''))[0]));
  assert.ok(!sameCode(codeBlocks(fence(each, ''))[0], codeBlocks(fence(once))[0]));
  // The same depths in another style: tabs, two spaces, shared indentation, wrapped brackets.
  assert.ok(same(each, each.replaceAll('    ', '\t'), 'python'));
  assert.ok(same(each, each.replaceAll('    ', '  '), 'python'));
  assert.ok(same(each, each.replace(/^/gm, '      '), 'python'));
  const call = 'if ready:\n    send(a, # the (first\n         b)\n    wait()';
  assert.ok(same(call, call.replace('         b)', '        b)'), 'python'));
  assert.ok(!same(call, call.replace('    wait()', 'wait()'), 'python'));
  const text = 'def f():\n    """It is (odd\n    text."""\n    a()\n    b()';
  assert.ok(!same(text, text.replace('    b()', 'b()'), 'python'));
  // Braces say what is inside what, so indentation is only style.
  const js = 'for (const n of list) {\n  total += n;\n  log(total);\n}';
  for (const lang of ['js', '']) assert.ok(same(js, js.replace(/^ +/gm, ''), lang), lang);
  assert.ok(same('switch (n) {\n  case 1:\n    go();\n}', 'switch (n) {\ncase 1:\n  go();\n}', ''));
  assert.equal(repeatedCode([fence(each), fence(once), fence(each)]), 1);
});

test('both versions stay in the note, each as it was written, and the Code part shows the last sound one', () => {
  const each = fence('for n in [1, 2, 3]:\n    total += n\n    print(total)'),
    once = fence('for n in [1, 2, 3]:\n    total += n\nprint(total)'),
    flat = fence('for n in [1, 2, 3]:\ntotal += n\nprint(total)');
  let note = null;
  const add = (action, id, body) => {
    const change = { ...section(action, id, ['c1'], body), seconds: 0 };
    note = mergeGenerated(note, answer([change]), {});
    return note.sections.map(s => s.body).join('\n\n');
  };
  add('new', 's1', `- The loop adds each number and prints the total:\n\n${each}`);
  const both = add(
    'add',
    's1',
    `- Move \`print\` out of the loop to print the total once:\n\n${once}`
  );
  assert.ok(both.includes(each) && both.includes(once));
  assert.match(both, /to print the total once:\n\n```python/);
  assert.deepEqual(
    finalCode(note.sections).map(code => [code.text, code.versions]),
    [[once, 2]]
  );
  // Seen again, neither comes back.
  assert.equal(add('add', 's1', `- The final code:\n\n${once}`), both);
  // A copy without its indentation, such as one shown as a mistake, stays in the notes and never
  // stands for the final code.
  const all = add('add', 's1', `- Without indentation Python stops with an error:\n\n${flat}`);
  assert.ok(all.includes(flat));
  assert.equal(finalCode(note.sections)[0].text, once);
});

test('an added block the note holds goes with a lead-in that only points at it; one that differs by a character stays', () => {
  const held = codeBlocks(fence(COUNT));
  // "The final code:" only points at the code: both go.
  assert.deepEqual(
    withoutCopiedCode(`- The final code:\n\n${fence(COUNT)}\n\n- Same result, no \`if\`.`, held),
    {
      body: '- Same result, no `if`.',
      dropped: 2
    }
  );
  // A block differing by one character stays, and so does its lead-in.
  const changed = `- The final code:\n\n${fence(COUNT.replace('0) + 1', '0) + 2'))}`;
  assert.deepEqual(withoutCopiedCode(changed, held), { body: changed, dropped: 0 });
  // A lead-in that says more keeps every word and stops pointing: its colon becomes a full stop.
  assert.deepEqual(
    withoutCopiedCode(
      `- Import \`Counter\` at the top of the file, so every function can use it:\n\n${fence(COUNT)}`,
      held
    ),
    { body: '- Import `Counter` at the top of the file, so every function can use it.', dropped: 1 }
  );
  // A lead-in that still introduces a block that stays is left as it is.
  const both = `**Before and after:**\n\n${fence(COUNT)}\n\n${fence('from collections import Counter')}`;
  assert.deepEqual(withoutCopiedCode(both, held), {
    body: `**Before and after:**\n\n${fence('from collections import Counter')}`,
    dropped: 1
  });
  // A copy inside the same text goes too, and a line that isn't a lead-in is never touched.
  assert.deepEqual(withoutCopiedCode(`${fence(COUNT)}\n\nSame result.\n\n${fence(COUNT, '')}`), {
    body: `${fence(COUNT)}\n\nSame result.`,
    dropped: 1
  });
  // withoutRepeats drops the copy first, then a lead-in left as a sentence the section holds.
  const body = `- Count each word with \`counts.get\`.\n\n${fence(COUNT)}`;
  assert.deepEqual(
    withoutRepeats(body, `- Count each word with \`counts.get\`:\n\n${fence(COUNT)}`),
    {
      body: '',
      dropped: 2
    }
  );
});

test('the merge adds no identical block the note holds, keeps its cues cited, and lets one that differs stay', () => {
  const s = lesson([said('a', 0, 20, 'Count words with a dictionary and get.')]);
  applyChunk(
    s,
    draft(s),
    answer(
      [
        section(
          'new',
          'n1',
          ['c1'],
          `- Count words with \`counts.get\`:\n\n${fence(COUNT)}`,
          'Counting'
        )
      ],
      { summary: 'S' }
    )
  );
  // An add repeats the block, reindented, under "The final code:", and says one new thing.
  s.cues.push(said('b', 20, 40, 'Here is the final code again. Same result with no if.'));
  applyChunk(
    s,
    draft(s),
    answer([
      section(
        'add',
        's1',
        ['c2'],
        `- The final code:\n\n${fence(COUNT.replace(/\n {4}/g, '\n  '))}\n\n- Same result, no \`if\`.`
      )
    ])
  );
  assert.equal(
    s.result.sections[0].body,
    `- Count words with \`counts.get\`:\n\n${fence(COUNT)}\n\n- Same result, no \`if\`.`
  );
  assert.deepEqual(s.result.sections[0].evidenceIds, ['a', 'b'], 'its cue stays cited');
  assert.deepEqual(s.carriedCueIds, [], 'and counts as covered');
  assert.equal(s.repeatsDropped, 2);
  // A new section repeats the block without a language, and shows a version one character apart.
  s.cues.push(said('c', 40, 60, 'Once more, then a version that adds two.'));
  applyChunk(
    s,
    draft(s),
    answer([
      section(
        'new',
        'n1',
        ['c3'],
        `- It again looks like this:\n\n${fence(COUNT, '')}\n\n- A version that adds two:\n\n${fence(COUNT.replace('0) + 1', '0) + 2'))}`,
        'Variants'
      )
    ])
  );
  assert.equal(
    s.result.sections[1].body,
    `- A version that adds two:\n\n${fence(COUNT.replace('0) + 1', '0) + 2'))}`
  );
  assert.deepEqual(s.result.sections[1].evidenceIds, ['c']);
  assert.equal(s.repeatsDropped, 4);
  // A new section with nothing but a copy keeps it: a section never goes empty.
  s.cues.push(said('d', 300, 320, 'A recap of the code.'));
  applyChunk(s, draft(s), answer([section('new', 'n1', ['c4'], fence(COUNT), 'Recap')]));
  assert.equal(s.result.sections[2].body, fence(COUNT));
  assert.equal(s.repeatsDropped, 4);
});

test('a fix keeps the blocks its section had and drops only a copy it adds', () => {
  const s = lesson([said('a', 0, 20, 'Loop over the words.'), said('b', 200, 220, 'Use get.')]);
  s.cues = s.cues.slice(0, 1);
  const loop = 'for word in words:\n    print(word)';
  applyChunk(
    s,
    draft(s),
    answer([section('new', 'n1', ['c1'], `- Loop over the words.\n\n${fence(COUNT)}`, 'Loop')], {
      summary: 'S'
    })
  );
  s.cues.push(said('b', 200, 220, 'Use get to count the words.'));
  applyChunk(
    s,
    draft(s),
    answer([section('new', 'n1', ['c2'], `- Use \`get\` to count.\n\n${fence(loop)}`, 'Get')])
  );
  // The second section's fix rewrites it, keeps its own loop and brings the first section's block.
  const fixed = `- Use \`get\` to count the words.\n\n${fence(loop)}\n\n- The same code as above:\n\n${fence(COUNT)}`;
  applyChunk(s, draft(s), answer([section('fix', 's2', ['c2'], fixed)]));
  assert.equal(s.result.sections[1].body, `- Use \`get\` to count the words.\n\n${fence(loop)}`);
  // A section that already had a block another section holds keeps it through its fix.
  const t = structuredClone(s);
  t.result.sections[1].body = `- Use \`get\` to count.\n\n${fence(COUNT)}`;
  applyChunk(
    t,
    draft(t),
    answer([section('fix', 's2', ['c2'], `- Use \`get\` to count the words.\n\n${fence(COUNT)}`)])
  );
  assert.equal(t.result.sections[1].body, `- Use \`get\` to count the words.\n\n${fence(COUNT)}`);
});

/* ------------------------------------- Images ------------------------------------- */

test('captions describe the same picture when their words match, or most do with the same numbers', () => {
  assert.ok(sameCaption('Settings.py with the DEBUG flag', 'settings.py, with the debug flag!'));
  assert.ok(
    sameCaption(
      'HandlerClass process with begin and finish logging around the call',
      'HandlerClass process with begin and finish logging lines'
    ),
    'the same code view in other words'
  );
  const stages = n => `Pipeline diagram with worker stage 1 and queue stage ${n}`;
  assert.ok(sameCaption(stages(3), `${stages(3)} highlighted`));
  assert.ok(!sameCaption(stages(3), stages(2)), 'other numbers: another picture');
  assert.ok(!sameCaption('Terminal output', 'Terminal input'), 'short captions must match');
  assert.ok(!sameCaption('', ''));
  assert.equal(repeatedCaptions(['Code view', 'code view.', 'Slide', 'Code view']), 2);
});

// A lesson whose notes have three sections, with the AI's images and the learner's own screenshots.
function illustrated() {
  const frame = (id, seconds, reason = 'Visual change candidate') => ({ id, seconds, reason });
  return {
    id: 'lesson-img',
    course: 'Course',
    lesson: 'Lesson',
    url: 'https://www.youtube.com/watch?v=x',
    platform: 'youtube',
    duration: 300,
    cues: [
      { id: 'a', start: 0, end: 50, text: 'The board has five columns.' },
      { id: 'b', start: 60, end: 110, text: 'Typing the handler code.' },
      { id: 'c', start: 120, end: 200, text: 'Running the tests.' }
    ],
    frames: [
      frame('f-board', 20),
      frame('f-typing', 70),
      frame('f-typed', 95),
      frame('f-late', 150),
      frame('f-mine', 80, OWN_FRAMES.manual),
      frame('f-snip', 30, OWN_FRAMES.snip)
    ],
    processedCueIds: ['a', 'b', 'c'],
    processedFrameIds: ['f-board', 'f-typing', 'f-typed', 'f-late', 'f-mine', 'f-snip'],
    result: {
      sessionId: 'lesson-img',
      summary: 'S',
      questions: [],
      uncertainties: [],
      sections: [
        {
          id: 's1',
          seconds: 0,
          heading: 'Board',
          body: '- Five columns.\n- Cards.',
          evidenceIds: ['a']
        },
        {
          id: 's2',
          seconds: 60,
          heading: 'Handler',
          body: '- Typing the handler.\n- Done.',
          evidenceIds: ['b', 'f-typing', 'f-typed']
        },
        { id: 's3', seconds: 120, heading: 'Tests', body: '- Run the tests.', evidenceIds: ['c'] }
      ],
      // The AI put the 150 s frame under s2, and captioned two frames of the handler being typed
      // alike, the later one listed first.
      screenshots: [
        {
          id: 'f-typed',
          caption: 'Editor with the handler function and its return',
          sectionId: 's2'
        },
        { id: 'f-late', caption: 'Test run with three passing tests', sectionId: 's2' },
        {
          id: 'f-typing',
          caption: 'Editor with the handler function and its return',
          sectionId: 's2'
        },
        { id: 'f-board', caption: 'Board with five columns', sectionId: 's1' }
      ]
    }
  };
}

test('of near-duplicate images in a section the later stays, and the one left out counts as unused', () => {
  const s = illustrated(),
    before = structuredClone(s.result),
    { shown, hidden } = noteImages(s);
  assert.deepEqual(
    hidden.map(f => f.id),
    ['f-typing']
  );
  assert.ok(!shown.some(f => f.id === 'f-typing'));
  assert.ok(
    shown.some(f => f.id === 'f-typed'),
    'the settled frame stays'
  );
  // Nothing is deleted: the frame, its citation and the AI's choice are all still there.
  assert.deepEqual(s.result, before);
  assert.ok(s.frames.some(f => f.id === 'f-typing'));
  const md = renderLesson(s);
  assert.ok(!md.includes('f-typing.jpg') && md.includes('f-typed.jpg'));
  // It counts as unused, though s2 cites it, in the coverage line and the capture report.
  assert.equal(noteCoverage(s).unusedFrames, 1);
  const report = captureReport({ session: s });
  assert.equal(report.frames.unused, 1);
  assert.equal(report.frames.inNote, s.frames.length - 1);
  assert.equal(report.notes.images.hiddenAsDuplicates, 1);
  assert.equal(report.notes.images.inNote, 5);
  // Another section's image with the same caption is not this section's duplicate.
  s.result.screenshots.find(f => f.id === 'f-board').caption =
    'Editor with the handler function and its return';
  assert.deepEqual(
    noteImages(s).hidden.map(f => f.id),
    ['f-typing']
  );
});

test('an image goes to the section its time falls in, and the list is in time order', () => {
  const s = illustrated(),
    shown = noteScreenshots(s),
    place = id => shown.find(f => f.id === id).sectionId;
  // The 150 s frame the AI put under s2 belongs to s3, which starts at 120 s.
  assert.equal(place('f-late'), 's3');
  assert.equal(place('f-typed'), 's2');
  assert.equal(captureReport({ session: s }).notes.images.movedToTheirTime, 1);
  assert.deepEqual(
    shown.map(f => f.id),
    ['f-board', 'f-snip', 'f-mine', 'f-typed', 'f-late']
  );
  const md = renderLesson(s);
  assert.ok(md.indexOf('f-late.jpg') > md.indexOf('### Tests'));
  // A section the learner edited keeps the images it has and gets no other.
  s.userEditedSectionIds = ['s3'];
  assert.equal(noteScreenshots(s).find(f => f.id === 'f-late').sectionId, 's2');
  s.userEditedSectionIds = ['s2'];
  assert.equal(noteScreenshots(s).find(f => f.id === 'f-late').sectionId, 's2');
  assert.deepEqual(noteImages(s).hidden, [], 'nor loses one as a duplicate');
});

test('a manual screenshot or snip is never moved or left out, even when the AI chose it', () => {
  const s = illustrated();
  // The learner's own, not chosen: in the section its time falls in, as before.
  const own = noteScreenshots(s).filter(f => f.own);
  assert.deepEqual(
    own.map(f => [f.id, f.sectionId, f.caption]),
    [
      ['f-snip', 's1', 'My snip'],
      ['f-mine', 's2', 'My screenshot']
    ]
  );
  // Chosen by the AI under another section's time, with the caption of a later frame: it stays
  // where the AI put it, and is not left out.
  s.result.screenshots.push({
    id: 'f-mine',
    caption: 'Test run with three passing tests',
    sectionId: 's1'
  });
  s.result.screenshots.find(f => f.id === 'f-typed').caption = 'Test run with three passing tests';
  const { shown, hidden } = noteImages(s);
  assert.equal(shown.find(f => f.id === 'f-mine').sectionId, 's1');
  assert.ok(!hidden.some(f => f.id === 'f-mine'));
  // In its section it stays after the bullet nearest its time, even inside a list, where the
  // AI's own images go after the list.
  const session = {
    cues: [
      { id: 'a', start: 0, end: 10, text: 'Five columns.' },
      { id: 'b', start: 10, end: 20, text: 'Cards from email.' },
      { id: 'c', start: 20, end: 30, text: 'Done column.' }
    ],
    frames: [
      { id: 'mine', seconds: 5, reason: OWN_FRAMES.manual },
      { id: 'snip', seconds: 15, reason: OWN_FRAMES.snip },
      { id: 'ai', seconds: 4, reason: 'Visual change candidate' }
    ]
  };
  const placed = placeImages(
    {
      body: '- Five columns.\n- Cards from email.\n- Done column.',
      evidenceIds: ['a', 'b', 'c']
    },
    [
      { id: 'ai', caption: 'Board' },
      { id: 'mine', caption: 'Chosen', sectionId: 's1' },
      { id: 'snip', caption: 'My snip', own: true }
    ],
    session
  );
  assert.deepEqual(
    placed.parts.map(p => [p.text, p.images.map(i => i.id)]),
    [
      ['- Five columns.', ['mine']],
      ['- Cards from email.', ['snip']],
      ['- Done column.', ['ai']]
    ]
  );
});

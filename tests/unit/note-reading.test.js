/**
 * @file Reading tools on Notes (note-reading.js): a section copied as plain Markdown,
 * and whether the notes have code for the Code only view.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { hasCode, sectionHasCode, sectionMarkdown } from '../../extension/notes/note-reading.js';

const section = (fields = {}) => ({
  id: 's1',
  seconds: 95,
  heading: 'The  update rule',
  body: '- Start with the current parameters.\n- Step against the gradient.',
  evidenceIds: ['c1', 'c2'],
  ...fields
});
const session = {
  url: 'https://www.youtube.com/watch?v=x',
  cues: [
    { id: 'c1', start: 90, end: 100, text: 'Start with the current parameters.' },
    { id: 'c2', start: 100, end: 110, text: 'Then step against the gradient.' }
  ],
  frames: [{ id: 'f1', seconds: 104, reason: 'Visual change' }]
};

test('A section copies as its heading with the time, its text and images as sentences', () => {
  assert.equal(
    sectionMarkdown(section(), { session }),
    '### The update rule [1:35]\n\n- Start with the current parameters.\n- Step against the gradient.\n'
  );
  const withImage = sectionMarkdown(section(), {
    session,
    images: [{ id: 'f1', caption: 'The update\n rule on a slide', sectionId: 's1' }]
  });
  assert.match(withImage, /^### The update rule \[1:35\]\n\n/);
  assert.match(withImage, /\[Image at 1:44: The update rule on a slide\]\n$/);
  assert.ok(!/!\[|\]\(/.test(withImage), 'No embeds or links');
  // A document names a page or passage instead of a time.
  assert.equal(
    sectionMarkdown(section({ seconds: 3, body: 'Text.' }), {
      session: { ...session, sourceKind: 'pdf' }
    }),
    '### The update rule [Page 3]\n\nText.\n'
  );
});

test('Code only is offered when a section has a fenced block', () => {
  const code = section({ body: 'The rule:\n\n```python\nw = w - lr * grad\n```' });
  assert.equal(sectionHasCode(code), true);
  assert.equal(sectionHasCode(section()), false);
  assert.equal(sectionHasCode(section({ body: '~~~\nplain\n~~~' })), true);
  assert.equal(sectionHasCode(section({ body: 'Inline `code` only.' })), false);
  assert.equal(hasCode({ sections: [section(), code] }), true);
  assert.equal(hasCode({ sections: [section()] }), false);
  assert.equal(hasCode(null), false);
});

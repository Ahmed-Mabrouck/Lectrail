/**
 * @file The study window's library side: the journey view, organizing a
 * lesson and its note profile, search, questions to the learner's notes, review cards, earlier
 * versions, import, export, backup and Trash, and docking beside the lesson. AI calls go to the
 * service worker; the offscreen document keeps capture.
 */
import {
  get,
  put,
  sessions,
  saveSession,
  patchSession,
  searchIndex,
  allRecords,
  storageHealth,
  updateProfiles,
  deleteLessonsForever,
  addEmbeddings
} from '../library/db.js';
import { keyStatus } from '../shared/keys.js';
import {
  cleanLabels,
  effectiveSettings,
  inheritedProfile,
  courseKey,
  inScope,
  searchChunks,
  cosine,
  relatedLessons,
  reviewCards,
  scheduleReview,
  sourceLink,
  revisionManifest
} from '../library/knowledge.js';
import { createBackupParts, inspectBackup, restoreBackup } from '../library/backup.js';
import { importSource } from '../library/imports.js';
import { validateTutor } from '../ai/tutor.js';
import { renderLine, renderMarkdown, titleText } from '../notes/markdown.js';
import { courseMarkdown, courseHtml, unprintedImagesLine } from '../library/vault.js';
import { splitCourse, hasNotes, timestamp, markdownUrl } from '../notes/core.js';
import { locale, t, tn } from '../shared/i18n.js';

const $ = id => document.getElementById(id);
/** The label of each kind of search result or cited excerpt (knowledge.js chunk kinds). */
const KINDS = {
  note: t('note'),
  personal: t('personal'),
  document: t('document'),
  transcript: t('transcript'),
  visual: t('visual')
};
/**
 * The label of a chunk kind, or the kind itself when unknown.
 *
 * @param {string} kind The chunk's kind.
 * @returns {string} The label.
 */
const kindName = kind => KINDS[kind] || kind;
/**
 * A review card's question as knowledge.js reviewCards writes it, shown in the interface's
 * language; any other question shows as stored.
 *
 * @param {string} question The stored question.
 * @returns {string} What the card shows.
 */
function questionText(question) {
  const heading = String(question).match(
    // English only: matches the stored question.
    /^Explain (.*) in your own words\. Give an example and one limitation\.$/s
  )?.[1];
  return heading === undefined
    ? question
    : t('Explain {heading} in your own words. Give an example and one limitation.', { heading });
}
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
 * A saved passage as the page shows it: a note is Markdown, everything else its words as they are.
 *
 * @param {string} tag The element for plain words; a note, which has its own lines, gets a `div`
 *   where this is a `p`.
 * @param {string} text The passage.
 * @param {string} kind What it is from (knowledge.js evidenceChunks).
 * @returns {HTMLElement}
 */
const passage = (tag, text, kind) => {
  if (kind !== 'note' && kind !== 'personal') return element(tag, text);
  const e = element(tag === 'p' ? 'div' : tag);
  e.append(renderMarkdown(text));
  return e;
};
/**
 * A button that runs an action.
 *
 * @param {string} text Its words.
 * @param {(event: MouseEvent) => *} action The click handler.
 * @returns {HTMLButtonElement} The button.
 */
const button = (text, action) => {
  const b = element('button', text);
  b.type = 'button';
  b.onclick = action;
  return b;
};
/**
 * A list option.
 *
 * @param {string} label Its words.
 * @param {string} [value=label] Its value.
 * @returns {HTMLOptionElement} The option.
 */
const option = (label, value = label) => {
  const o = element('option', label);
  o.value = value;
  return o;
};
/**
 * Wires the library's dialogs and panels.
 *
 * @param {object} api What the study window provides.
 * @param {() => import('../shared/types.js').Lesson|null} api.session The open lesson.
 * @param {() => import('../shared/types.js').Settings} api.settings The saved preferences.
 * @param {() => number|null} api.tabId The connected tab.
 * @param {(text: string, error?: boolean) => void} api.status The status line.
 * @param {(id: string) => Promise<void>} api.open Opens a saved lesson.
 * @param {() => Promise<void>} api.list Draws the library again.
 * @param {() => Promise<void>} api.reload Reads the open lesson again.
 * @param {(id: string) => Promise<void>} api.changed Tells the rest of the window a lesson changed.
 * @param {() => Promise<void>} api.flush Saves what is typed.
 * @param {() => Promise<void>} api.pause Pauses recording.
 * @param {() => Promise<void>} api.clear Closes the open lesson.
 * @param {() => void} api.finishEditing Ends note editing.
 * @param {(content: *, name: string, type: string) => void} api.download Saves a file.
 * @param {(type: string, data: object) => Promise<*>} api.background Sends the service worker a
 *   message.
 * @returns {{ refresh: (options?: { opened?: boolean }) => Promise<void>,
 *   review: () => Promise<void> }} Redraws what follows the open lesson, or the review card.
 */
export function setupHub(api) {
  let viewed = '',
    profileKey = '',
    verifiedBackup,
    tutorController,
    searchController,
    pendingDelete = [],
    refreshSignature = '',
    chatDraws = 0,
    reviewDraws = 0;
  // What the organization and the profile form were last filled with, and for which lesson, course
  // or subject: a field that differs from it holds something typed and not saved yet.
  const forms = {};
  const field = id => ($(id).type === 'checkbox' ? $(id).checked : $(id).value);
  const unsaved = name =>
    Object.entries(forms[name].values).some(([id, value]) => field(id) !== value);
  /**
   * Fills a form, and keeps what the learner typed there and hasn't saved: while recording, the
   * lesson and its subject change without them. A form with unsaved changes for another lesson (or
   * another course or subject) stays as it is, and saves to the one it was filled for.
   *
   * @param {'organization'|'profile'} name The form.
   * @param {{ id: string, key: string }} target The lesson on screen, and what the form belongs to.
   * @param {Record<string, string|boolean>} values The stored value of each field, by element id.
   * @param {boolean} [replace] The learner opened another lesson: drop what was typed for the last.
   * @returns {boolean} Whether the form now belongs to `target`.
   */
  function fillForm(name, target, values, replace = false) {
    const before = forms[name],
      other = !!before && before.target.key !== target.key && before.target.id !== target.id,
      typed = before ? Object.keys(values).filter(id => field(id) !== before.values[id]) : [];
    if (other && typed.length && !replace) return false;
    for (const [id, value] of Object.entries(values)) {
      if (typed.includes(id) && !other) continue;
      if ($(id).type === 'checkbox') $(id).checked = value;
      else $(id).value = value;
      // As the field holds it: a list drops a choice it doesn't have, a text box changes line ends.
      values[id] = field(id);
    }
    forms[name] = { target, values };
    return true;
  }
  /**
   * Wraps an event handler: ignores a second event while the first runs, and shows its error.
   *
   * @param {(event?: Event) => *} action The work.
   * @param {string} [feedback] The id of a line that also shows the error.
   * @returns {(event?: Event) => Promise<void>} The handler.
   */
  const run = (action, feedback) => async e => {
    e?.preventDefault();
    const target = e?.currentTarget;
    if (target?.dataset.busy) return;
    if (target) target.dataset.busy = 'true';
    try {
      await action(e);
    } catch (error) {
      if (feedback) $(feedback).textContent = error.message;
      api.status(error.message, true);
    } finally {
      if (target) {
        delete target.dataset.busy;
        // The study window disables every button marked busy whenever it redraws its controls
        // (buttons() in workbench.js), and an action that pauses or clears the lesson redraws
        // them. Without this, such a button would stay disabled until Lectrail is reopened.
        target.disabled = false;
      }
    }
  };
  // Attaches a wrapped handler to the element with this id.
  const on = (id, event, action, feedback) => $(id).addEventListener(event, run(action, feedback));
  // The open lesson; throws when none is open.
  const current = () => {
    const s = api.session();
    if (!s) throw Error(t('Open a lesson first.'));
    return s;
  };
  /**
   * The lessons a question may draw on, for the chosen scope.
   *
   * @param {import('../shared/types.js').Lesson} s The open lesson.
   * @param {'lesson'|'course'|'subject'} scope The chosen scope.
   * @returns {object} A filter for inScope.
   * @throws {Error} When the subject scope is chosen for a lesson without a subject.
   */
  const scopeFilter = (s, scope) =>
    scope === 'lesson'
      ? { sessionId: s.id }
      : scope === 'course'
        ? { courseKey: courseKey(s) }
        : s.subject
          ? { subject: s.subject }
          : (() => {
              throw Error(t('Assign this lesson to a subject first.'));
            })();
  // The search index's excerpts of the lessons inside a filter.
  const scopeChunks = async filter => {
    const index = (await sessions()).filter(s => inScope(s, filter)),
      ids = new Set(index.map(s => s.id));
    return (await searchIndex()).filter(c => ids.has(c.sessionId));
  };
  /**
   * Asks the service worker for an AI call (ai-runner.js). Closing the dialog or canceling aborts
   * the call there too.
   *
   * @param {'rerank'|'embed'|'tutor'} op The kind of call.
   * @param {object} payload What it needs.
   * @param {AbortSignal} [signal] Cancels it.
   * @returns {Promise<*>} The runner's answer.
   * @throws {Error} With the runner's message when the call fails.
   */
  async function ai(op, payload, signal) {
    const requestId = crypto.randomUUID();
    const abort = () =>
      chrome.runtime
        .sendMessage({ target: 'background', type: 'AI_CANCEL', requestId })
        .catch(() => {});
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const reply = await chrome.runtime.sendMessage({
        target: 'background',
        type: 'AI_REQUEST',
        op,
        payload,
        requestId
      });
      if (reply?.error) throw Error(reply.error);
      return reply?.value;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }
  // What the usage record says a tutor answer was for.
  const ledgerContext = s =>
    s
      ? { course: s.course, courseId: s.courseId, lecture: s.lesson, lectureId: s.lessonId || s.id }
      : {};
  /**
   * A link to the place an excerpt came from: a page, a passage or a time.
   *
   * @param {object} chunk A search index excerpt.
   * @returns {HTMLAnchorElement} The link.
   */
  function linkFor(chunk) {
    const a = element(
      'a',
      chunk.page
        ? t('Page {page}', { page: chunk.page })
        : ['text', 'article', 'pdf'].includes(chunk.sourceKind)
          ? t('Source passage {number}', { number: chunk.seconds })
          : timestamp(chunk.seconds)
    );
    a.href = sourceLink(chunk, chunk.seconds, chunk.page);
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return a;
  }
  /**
   * Fills the subject and learning path filters and name suggestions from the library.
   *
   * @param {object[]} index The library index.
   */
  async function filters(index) {
    for (const [field, id, listId, label] of [
      ['subject', 'subjectFilter', 'subjectNames', t('All subjects')],
      ['learningPath', 'pathFilter', 'pathNames', t('All paths')]
    ]) {
      const selected = $(id).value,
        values = [...new Set(index.map(s => s[field]).filter(Boolean))].sort();
      $(id).replaceChildren(option(label, ''), ...values.map(x => option(x)));
      $(id).value = values.includes(selected) ? selected : '';
      $(listId).replaceChildren(...values.map(x => option(x)));
    }
  }
  /**
   * Draws Your journey: the totals, the latest lessons, the goal and the learning paths.
   *
   * @param {object[]|null} [index] The library index, if already read.
   */
  async function journey(index = null) {
    index ||= await sessions();
    const subjects = new Set(index.map(s => s.subject).filter(Boolean));
    const watched = index.filter(s => s.watched).length,
      noted = index.filter(s => s.result || s.personal).length,
      reviewed = index.filter(s => s.reviewed).length;
    const total = tn(
      index.length,
      {
        one: '{n} sources across {subjects} subjects.',
        other: '{n} sources across {subjects} subjects.'
      },
      { n: index.length, subjects: subjects.size }
    );
    const done = [
      tn(watched, { one: '{n} watched or read', other: '{n} watched or read' }, { n: watched }),
      tn(noted, { one: '{n} with notes', other: '{n} with notes' }, { n: noted }),
      tn(reviewed, { one: '{n} reviewed.', other: '{n} reviewed.' }, { n: reviewed })
    ].join(' · ');
    $('journeySummary').textContent = `${total} ${done}`;
    $('continueLearning').replaceChildren(element('h3', t('Continue learning')));
    for (const entry of index
      .slice()
      .sort((a, b) => b.updated.localeCompare(a.updated))
      .slice(0, 5)) {
      const row = element('div', undefined, 'journey-row');
      row.append(
        button(
          entry.lesson,
          run(() => api.open(entry.id))
        ),
        element('span', [entry.subject || t('Unsorted'), entry.course].join(' / '))
      );
      row.append(
        button(
          t('Open source'),
          run(async () => {
            const s = await get('session:' + entry.id, false);
            await chrome.tabs.create({ url: sourceLink(s, s.lastSeconds || 0) });
          })
        )
      );
      $('continueLearning').append(row);
    }
    if (!index.length)
      $('continueLearning').append(
        element('p', t('Start a lesson or add a source to begin your trail.'))
      );
    const config = (await get('journey')) || {};
    if (document.activeElement !== $('learningGoal')) $('learningGoal').value = config.goal || '';
    $('journeyPaths').replaceChildren();
    for (const path of [...new Set(index.map(s => s.learningPath).filter(Boolean))].sort()) {
      const items = index.filter(s => s.learningPath === path),
        row = element('div', undefined, 'journey-row');
      row.append(
        button(
          path,
          run(async () => {
            $('pathFilter').value = path;
            await api.list();
            $('journeyPanel').hidden = true;
          })
        ),
        element(
          'span',
          [
            tn(items.length, { one: '{n} sources', other: '{n} sources' }, { n: items.length }),
            t('{count} reviewed', { count: items.filter(s => s.reviewed).length })
          ].join(' · ')
        )
      );
      $('journeyPaths').append(row);
    }
  }
  on('openJourney', 'click', async () => {
    await journey();
    $('coursesPanel').hidden = true;
    $('journeyPanel').hidden = false;
    $('journeyPanel').scrollIntoView();
    $('journeyPanel').focus({ preventScroll: true });
  });
  on('closeJourney', 'click', () => {
    $('journeyPanel').hidden = true;
    $('openJourney').focus();
  });
  on('goalForm', 'submit', async () => {
    await put('journey', { ...(await get('journey')), goal: $('learningGoal').value.trim() });
    api.status(t('Learning goal saved.'));
  });
  for (const id of ['subjectFilter', 'pathFilter'])
    on(id, 'change', async () => {
      await api.list();
      await review();
    });
  on('organization', 'submit', async () => {
    // The lesson the form was filled for: recording may have moved on to the next one meanwhile.
    const s = forms.organization?.target.lesson || current();
    await patchSession(s.id, {
      subject: $('lessonSubject').value.trim().slice(0, 80),
      learningPath: $('lessonPath').value.trim().slice(0, 80),
      tags: cleanLabels($('lessonTags').value),
      concepts: cleanLabels($('lessonTags').value),
      watched: $('lessonWatched').checked,
      reviewed: $('lessonReviewed').checked
    });
    const names = {
      subject: $('lessonSubject').value.trim(),
      learningPath: $('lessonPath').value.trim()
    };
    await updateProfiles(({ courses }) => {
      // What the learner saves is theirs: the AI's suggestion is not named for it (organize.js).
      // eslint-disable-next-line no-unused-vars -- rest destructuring drops the suggestion
      const { suggested, ...course } = courses[courseKey(s)] || {};
      courses[courseKey(s)] = { ...course, ...names };
    });
    window.dispatchEvent(new Event('lectrail-profiles'));
    await api.changed(s.id);
    viewed = '';
    delete forms.organization;
    await api.reload();
    api.status(t('Organization saved. New lessons in this course inherit its subject and path.'));
  });
  const PART_CONTROLS = [
    ['terms', 'profilePartTerms'],
    ['questions', 'profilePartQuestions'],
    ['doubts', 'profilePartDoubts'],
    ['code', 'profilePartCode']
  ];
  /**
   * Fills the note profile form with the chosen scope's overrides (`fillForm`).
   *
   * @param {boolean} [replace] The learner opened another lesson.
   */
  async function loadProfile(replace = false) {
    const s = current(),
      profiles = (await get('profiles')) || {},
      scope = $('profileScope').value,
      key = scope === 'subject' ? s.subject : courseKey(s),
      profile = profiles[scope === 'subject' ? 'subjects' : 'courses']?.[key] || {};
    const part = value => (typeof value === 'boolean' ? (value ? 'on' : 'off') : '');
    const filled = fillForm(
      'profile',
      { id: s.id, key: `${scope}:${key || ''}`, lesson: s },
      {
        profileTemplate: profile.template || '',
        profileLanguage: profile.language || '',
        profileDetail: profile.detail || '',
        profileNoteMode: profile.noteMode || '',
        profileNoteInterval: String(profile.noteInterval || ''),
        profileInstructions: profile.extraInstructions || '',
        ...Object.fromEntries(
          PART_CONTROLS.map(([name, id]) => [id, part(profile.noteParts?.[name])])
        )
      },
      replace
    );
    // The line under the form names the course or subject it belongs to.
    if (!filled) return;
    $('profileStatus').textContent =
      scope !== 'subject'
        ? t('Course: {course}. Blank overrides inherit subject or global preferences.', {
            course: s.course
          })
        : s.subject
          ? t('Subject: {subject}. Course preferences override subject preferences.', {
              subject: s.subject
            })
          : t('Subject: Assign a subject first. Course preferences override subject preferences.');
  }
  on('profileScope', 'change', async () => {
    delete forms.profile;
    await loadProfile();
  });
  on('profileForm', 'submit', async () => {
    const s = forms.profile?.target.lesson || current(),
      scope = $('profileScope').value,
      key = scope === 'subject' ? s.subject : courseKey(s);
    if (!key) throw Error(t('Save a subject for this lesson first.'));
    const group = scope === 'subject' ? 'subjects' : 'courses',
      chosen = {
        template: $('profileTemplate').value,
        language: $('profileLanguage').value.trim(),
        detail: $('profileDetail').value,
        // Empty means inherit: effectiveNoteMode ignores it.
        noteMode: $('profileNoteMode').value,
        noteInterval: $('profileNoteInterval').value.trim()
          ? Math.round(Number($('profileNoteInterval').value))
          : '',
        extraInstructions: $('profileInstructions').value.trim(),
        // Only an explicit On or Off is stored; blank inherits (settings.js noteParts).
        noteParts: Object.fromEntries(
          PART_CONTROLS.filter(([, id]) => $(id).value).map(([key, id]) => [
            key,
            $(id).value === 'on'
          ])
        )
      };
    await updateProfiles(profiles => {
      profiles[group][key] = { ...profiles[group][key], ...chosen };
    });
    window.dispatchEvent(new Event('lectrail-profiles'));
    delete forms.profile;
    if (api.session()) await loadProfile();
    $('profileStatus').textContent = t(
      'Profile saved. Applies to the next note update; existing notes are preserved.'
    );
  });
  on('resetProfile', 'click', async () => {
    const s = forms.profile?.target.lesson || current(),
      scope = $('profileScope').value,
      key = scope === 'subject' ? s.subject : courseKey(s),
      group = scope === 'subject' ? 'subjects' : 'courses';
    const changed = await updateProfiles(profiles => {
      if (!profiles[group][key]) return false;
      profiles[group][key] = inheritedProfile(profiles[group][key]);
      return true;
    });
    if (changed) window.dispatchEvent(new Event('lectrail-profiles'));
    delete forms.profile;
    await loadProfile();
  });
  on('searchKnowledge', 'click', () => {
    $('knowledgeQuery').value = $('librarySearch').value;
    $('knowledgeDialog').showModal();
    $('knowledgeQuery').focus();
  });
  on(
    'knowledgeSearchForm',
    'submit',
    async () => {
      searchController?.abort();
      searchController = new AbortController();
      const controller = searchController;
      $('knowledgeResults').replaceChildren();
      $('searchStatus').textContent = t('Searching your saved sources…');
      const query = $('knowledgeQuery').value.trim(),
        index = await scopeChunks({
          subject: $('subjectFilter').value,
          path: $('pathFilter').value
        });
      let matches = searchChunks(index, query);
      if ($('semanticSearch').checked && !(await keyStatus()).openai) {
        // Claude only: Haiku re-ranks the keyword shortlist.
        if (!(await keyStatus()).claude)
          throw Error(t('Add a Claude or OpenAI key in Preferences to search by meaning.'));
        $('searchStatus').textContent = t('Ranking the closest matches by meaning…');
        const shortlist = searchChunks(index, query, 30),
          ranked = await ai(
            'rerank',
            { query, candidates: shortlist.map(c => ({ id: c.id, text: c.text })) },
            controller.signal
          );
        const byId = new Map(shortlist.map(c => [c.id, c]));
        matches = ranked.ids.map((id, i) => ({ ...byId.get(id), score: 1 - i / 100 }));
      } else if ($('semanticSearch').checked) {
        const model = api.settings().models.openai.search;
        if (!model) throw Error(t('Set a semantic search embedding model in Preferences first.'));
        const cache = (await get('embeddings:' + model)) || {},
          missing = index.filter(c => cache[c.id]?.text !== c.text);
        for (let i = 0; i < missing.length; i += 64) {
          $('searchStatus').textContent = t(
            'Indexing meaning: {done} of {total} new excerpts. Close this dialog to cancel.',
            { done: Math.min(i + 64, missing.length), total: missing.length }
          );
          const batch = missing.slice(i, i + 64),
            result = await ai('embed', { texts: batch.map(c => c.text) }, controller.signal);
          const added = {};
          batch.forEach((c, j) => {
            added[c.id] = cache[c.id] = { text: c.text, vector: result.vectors[j] };
          });
          await addEmbeddings(model, added);
        }
        const queryResult = await ai('embed', { texts: [query] }, controller.signal);
        const keyword = new Map(matches.map(c => [c.id, c.score]));
        matches = index
          .map(c => ({
            ...c,
            score:
              cosine(cache[c.id]?.vector, queryResult.vectors[0]) +
              Math.min(0.2, (keyword.get(c.id) || 0) / 40)
          }))
          .filter(c => c.score > 0.15)
          .sort((a, b) => b.score - a.score)
          .slice(0, 50);
      }
      if (controller.signal.aborted) return;
      const found = tn(
          matches.length,
          {
            one: '{n} matching excerpts from {total} indexed passages.',
            other: '{n} matching excerpts from {total} indexed passages.'
          },
          { n: matches.length, total: index.length }
        ),
        covered =
          $('subjectFilter').value || $('pathFilter').value
            ? t('Library filters apply.')
            : t('All saved subjects included.');
      $('searchStatus').textContent = `${found} ${covered}`;
      for (const match of matches) {
        const row = element('article', undefined, 'search-result');
        row.append(
          element('h3', titleText(match.lesson)),
          element(
            'small',
            `${match.course} / ${match.subject || t('Unsorted')} / ${kindName(match.kind)}`
          ),
          passage('p', match.text.slice(0, 500), match.kind),
          linkFor(match),
          button(
            t('Open notes'),
            run(async () => {
              $('knowledgeDialog').close();
              await api.open(match.sessionId);
            })
          )
        );
        $('knowledgeResults').append(row);
      }
      if (!matches.length)
        $('knowledgeResults').append(
          element('p', t('No matching evidence. Try another term or add the missing source.'))
        );
    },
    'searchStatus'
  );
  $('knowledgeDialog').addEventListener('close', () => searchController?.abort());
  /** Draws Backup & storage: how full storage is, and Trash. */
  async function recovery() {
    const health = await storageHealth(),
      mb = n => ((n || 0) / 1048576).toFixed(1);
    $('storageSummary').textContent = [
      t('{used} MB used of {quota} MB available browser quota.', {
        used: mb(health.usage),
        quota: mb(health.quota)
      }),
      health.persistent
        ? t('Persistent storage is enabled.')
        : t('Persistent storage has not been granted.'),
      health.pressure ? t('Storage is almost full; new screenshots will wait.') : ''
    ]
      .filter(Boolean)
      .join(' ');
    $('trashList').replaceChildren();
    const trashed = (await sessions(true)).filter(entry => entry.deletedAt);
    for (const entry of trashed) {
      const row = element('div', undefined, 'journey-row');
      row.append(
        element('span', titleText(entry.lesson)),
        button(
          t('Restore lesson'),
          run(async () => {
            await patchSession(entry.id, { deletedAt: null });
            hideTrashConfirm();
            await recovery();
            await api.list();
          })
        ),
        button(
          t('Delete permanently'),
          run(() => askDelete([entry]))
        )
      );
      $('trashList').append(row);
    }
    if (!trashed.length) $('trashList').append(element('p', t('Trash is empty.')));
    $('emptyTrash').hidden = !trashed.length;
    if (!trashed.length) hideTrashConfirm();
  }
  /** Puts the question about permanent deletion away. */
  function hideTrashConfirm() {
    pendingDelete = [];
    $('trashConfirm').hidden = true;
  }
  /**
   * Permanent deletion always asks first, in words that name what goes and what stays.
   *
   * @param {{ id: string, lesson: string }[]} entries The lessons to delete.
   */
  function askDelete(entries) {
    pendingDelete = entries.map(entry => entry.id);
    const names = entries.slice(0, 5).map(entry => `“${entry.lesson}”`),
      more = entries.length - names.length,
      listed = { count: entries.length, names: names.join(', '), more },
      what =
        entries.length === 1
          ? names[0]
          : more > 0
            ? t('{count} lessons: {names}, and {more} more', listed)
            : t('{count} lessons: {names}', listed);
    $('trashConfirmText').textContent =
      entries.length === 1
        ? t(
            'Delete {what} permanently? Its notes, your own notes, screenshots, transcript, review cards and earlier versions will be erased from this browser. This cannot be undone. Files already saved to Obsidian are not touched, and your AI usage history is kept.',
            { what }
          )
        : t(
            'Delete {what} permanently? Their notes, your own notes, screenshots, transcript, review cards and earlier versions will be erased from this browser. This cannot be undone. Files already saved to Obsidian are not touched, and your AI usage history is kept.',
            { what }
          );
    $('trashConfirmYes').textContent =
      entries.length === 1
        ? t('Delete permanently')
        : tn(
            entries.length,
            { one: 'Delete {n} lessons permanently', other: 'Delete {n} lessons permanently' },
            { n: entries.length }
          );
    $('trashConfirm').hidden = false;
    $('trashConfirmNo').focus();
  }
  on('emptyTrash', 'click', async () => {
    const trashed = (await sessions(true)).filter(entry => entry.deletedAt);
    if (!trashed.length) throw Error(t('Trash is empty.'));
    askDelete(trashed);
  });
  on('trashConfirmNo', 'click', async () => {
    hideTrashConfirm();
    $('trashStatus').textContent = t('Nothing was deleted.');
  });
  on(
    'trashConfirmYes',
    'click',
    async () => {
      const ids = pendingDelete;
      if (!ids.length) return;
      hideTrashConfirm();
      const count = await deleteLessonsForever(ids);
      await recovery();
      await api.list();
      $('trashStatus').textContent = count
        ? tn(
            count,
            {
              one: 'Deleted {n} lesson permanently. Obsidian files and your AI usage history were not touched.',
              other:
                'Deleted {n} lessons permanently. Obsidian files and your AI usage history were not touched.'
            },
            { n: count }
          )
        : t('Those lessons are no longer in Trash, so nothing was deleted.');
    },
    'trashStatus'
  );
  // Lessons named in a sentence: the first five, then how many more.
  const namesOf = leftOut =>
    [
      ...leftOut.slice(0, 5).map(x => `“${x.lesson}”`),
      ...(leftOut.length > 5 ? [t('and {more} more', { more: leftOut.length - 5 })] : [])
    ].join(', ');
  on('openRecovery', 'click', async () => {
    await recovery();
    $('recoveryDialog').showModal();
  });
  on('persistStorage', 'click', async () => {
    const granted = await navigator.storage.persist();
    api.status(
      granted
        ? t('Persistent browser storage enabled.')
        : t('Chrome did not grant persistent storage. Download a backup regularly.')
    );
    await recovery();
  });
  on(
    'backupLibrary',
    'click',
    async () => {
      await api.flush();
      await api.pause();
      $('backupStatus').textContent = t('Creating and checking your backup…');
      let total = 0,
        parts = 0;
      const leftOut = [];
      for await (const part of createBackupParts(undefined, leftOut)) {
        const verified = await inspectBackup(part.blob);
        api.download(
          part.blob,
          `lectrail-${new Date().toISOString().slice(0, 10)}-part-${part.number}.lectrail`,
          'application/gzip'
        );
        total += verified.lessonCount;
        parts++;
        $('backupStatus').textContent = t('Verified and downloaded part {number}…', {
          number: part.number
        });
      }
      await put('last-backup', { date: new Date().toISOString(), lessons: total, parts });
      const done = tn(
          total,
          {
            one: 'Backup verified and downloaded: {n} lessons in {parts} part(s). Keep every part together. Recording is paused; resume when ready.',
            other:
              'Backup verified and downloaded: {n} lessons in {parts} part(s). Keep every part together. Recording is paused; resume when ready.'
          },
          { n: total, parts }
        ),
        missing = leftOut.length
          ? tn(
              leftOut.length,
              {
                one: '{n} lesson is damaged and is not in the backup: {names}.',
                other: '{n} lessons are damaged and are not in the backup: {names}.'
              },
              { n: leftOut.length, names: namesOf(leftOut) }
            )
          : '';
      $('backupStatus').textContent = [done, missing].filter(Boolean).join(' ');
    },
    'backupStatus'
  );
  on('chooseBackup', 'click', () => $('backupFile').click());
  on(
    'backupFile',
    'change',
    async e => {
      verifiedBackup = null;
      $('restoreBackup').hidden = true;
      const file = e.target.files[0];
      // Cleared at once, so choosing the same file again after an error is a change again.
      e.target.value = '';
      if (!file) return;
      $('backupStatus').textContent = t('Verifying every record and attachment…');
      // One file at a time: another one chosen meanwhile would be ignored.
      $('chooseBackup').disabled = true;
      try {
        verifiedBackup = await inspectBackup(file);
      } finally {
        $('chooseBackup').disabled = false;
      }
      const verified = tn(
        verifiedBackup.lessonCount,
        {
          one: 'Verified backup from {date}: {n} lessons. Restore adds missing lessons and preserves existing ones. Reconnect the vault and add your API keys again on a new installation.',
          other:
            'Verified backup from {date}: {n} lessons. Restore adds missing lessons and preserves existing ones. Reconnect the vault and add your API keys again on a new installation.'
        },
        {
          n: verifiedBackup.lessonCount,
          date: new Date(verifiedBackup.created).toLocaleString(locale())
        }
      );
      const { leftOut } = verifiedBackup,
        damaged = leftOut.length
          ? tn(
              leftOut.length,
              {
                one: '{n} lesson in this file is damaged and will not be restored: {names}.',
                other: '{n} lessons in this file are damaged and will not be restored: {names}.'
              },
              { n: leftOut.length, names: namesOf(leftOut) }
            )
          : '';
      $('backupStatus').textContent = [verified, damaged].filter(Boolean).join(' ');
      $('restoreBackup').hidden = false;
    },
    'backupStatus'
  );
  on(
    'restoreBackup',
    'click',
    async () => {
      await api.flush();
      await api.pause();
      const report = await restoreBackup(verifiedBackup);
      const restored = tn(
        report.added,
        {
          one: '{n} lessons restored; {skipped} existing lessons preserved. Reload Lectrail if preferences were restored. Recording is paused.',
          other:
            '{n} lessons restored; {skipped} existing lessons preserved. Reload Lectrail if preferences were restored. Recording is paused.'
        },
        { n: report.added, skipped: report.skipped }
      );
      $('backupStatus').textContent = report.history
        ? `${restored} ${t('AI usage history and Gemini Notebook upload records were added too.')}`
        : restored;
      $('restoreBackup').hidden = true;
      verifiedBackup = null;
      await api.list();
      await recovery();
    },
    'backupStatus'
  );
  on('trashLesson', 'click', async () => {
    const s = current();
    api.finishEditing();
    await api.flush();
    await api.pause();
    await patchSession(s.id, { deletedAt: new Date().toISOString() });
    if (forms.organization?.target.id === s.id) delete forms.organization;
    await api.clear();
    api.status(t('Lesson moved to Trash. Restore it from Your journey → Backup & storage.'));
  });
  on('openHistory', 'click', async () => {
    const s = current();
    $('historyList').replaceChildren();
    const records = (await allRecords('records', `revision:${s.id}:`)).sort(
      (a, b) => b[1].revision - a[1].revision
    );
    for (const [, revision] of records) {
      const redrafted = revision.reason === 'redraft',
        number = revision.revision,
        name = revision.draftConflict
          ? redrafted
            ? t('Retained draft (before a redraft)')
            : t('Retained draft')
          : redrafted
            ? t('Revision {number} (before a redraft)', { number })
            : t('Revision {number}', { number });
      const row = element('details'),
        summary = element('summary', `${name} · ${revision.updated || t('Earlier version')}`);
      row.append(
        summary,
        renderMarkdown(
          (revision.thoughtsOnly ? '' : revision.result?.summary) ||
            revision.personalNotes ||
            t('No notes yet')
        )
      );
      row.append(
        button(
          t('Restore this version'),
          run(async () => {
            api.finishEditing();
            await api.flush();
            if (!revision.thoughtsOnly) await api.pause();
            const owner = await get('session:' + s.id, false);
            // A retained draft is the learner's own words only: the study notes stay.
            if (!revision.thoughtsOnly) {
              owner.result = revision.result;
              owner.userEditedSectionIds = revision.userEditedSectionIds || [];
              owner.userEditedSummary = revision.userEditedSummary || false;
              await saveSession(owner);
            }
            await patchSession(owner.id, { personalNotes: revision.personalNotes || '' });
            await api.changed(owner.id);
            $('historyDialog').close();
            await api.reload();
            api.status(
              revision.thoughtsOnly
                ? t('Your thoughts are restored. The ones they replaced are in History.')
                : t('Earlier notes restored as a new revision. Recording is paused.')
            );
          })
        )
      );
      $('historyList').append(row);
    }
    if (!records.length)
      $('historyList').append(element('p', t('Earlier versions appear after notes change.')));
    $('historyDialog').showModal();
  });
  on('openImport', 'click', () => {
    $('importStatus').textContent = '';
    $('importDialog').showModal();
  });
  // What the import form says about the source.
  const importMetadata = () => ({
    course: $('importCourse').value,
    subject: $('importSubject').value,
    title: $('importTitleInput').value,
    url: $('importSourceUrl').value
  });
  /**
   * Opens an imported source and says what to do next.
   *
   * @param {import('../shared/types.js').Lesson} s The new lesson.
   */
  async function finishImport(s) {
    await api.open(s.id);
    $('importDialog').close();
    api.status(
      s.sourceKind === 'video'
        ? t('Video imported. Open its source player to start live capture.')
        : t('Source imported with cited passages. Choose Update notes now to generate notes.')
    );
    if (s.sourceKind === 'video') await chrome.tabs.create({ url: s.url });
  }
  on(
    'importSourceForm',
    'submit',
    async () => {
      await finishImport(
        await importSource($('sourceFile').files[0], importMetadata(), text => {
          $('importStatus').textContent = text;
        })
      );
      $('sourceFile').value = '';
    },
    'importStatus'
  );
  on(
    'importArticle',
    'click',
    async () => {
      const article = await api.background('ARTICLE', { tabId: api.tabId() });
      if (!article?.text?.trim()) throw Error(t('No article text found in the connected tab.'));
      const metadata = importMetadata();
      metadata.title ||= article.title;
      metadata.url ||= article.url;
      await finishImport(
        await importSource(
          new File([article.text], article.title + '.txt', { type: 'text/plain' }),
          metadata
        )
      );
    },
    'importStatus'
  );
  // Dock beside lesson and Open in a window switch where Lectrail is, and the toolbar icon opens
  // it there next time (background.js Layout). Recording carries on through the switch.
  on('dockPanel', 'click', async () => {
    api.finishEditing();
    const id = api.tabId();
    if (!id) throw Error(t('Connect a source tab before docking.'));
    // Keep the open call in the click gesture, before asynchronous preparation.
    await chrome.sidePanel.open({ tabId: id });
    await chrome.sidePanel.setOptions({
      tabId: id,
      path: `workbench.html?tab=${id}&docked=1`,
      enabled: true
    });
    await api.background('LAYOUT', { layout: 'docked' });
    api.status(t('Lectrail is docked beside the lesson.'));
    window.close();
  });
  // With no lesson connected (a site the panel can't read), the window opens from the toolbar
  // icon next time.
  // The service worker closes this panel first and then opens the study window in front
  // (background.js LAYOUT); where Chrome can't close a panel by API, the panel closes itself.
  on('undockPanel', 'click', async () => {
    api.finishEditing();
    const id = api.tabId() || undefined,
      windowId = (await chrome.windows.getCurrent()).id;
    const reply = await api.background('LAYOUT', {
      layout: 'window',
      tabId: id,
      panel: { tabId: id, windowId }
    });
    if (!reply?.closed) window.close();
  });
  // Where the questions and answers of the open scope are stored.
  const chatKey = s =>
    `chat:${s.id}:${$('tutorScope').value}:${$('tutorScope').value === 'subject' ? s.subject : courseKey(s)}`;
  /** Draws the questions and answers for the chosen scope, with their sources. */
  async function renderChat() {
    const s = api.session(),
      draw = ++chatDraws,
      rows = [];
    if (!s) {
      $('tutorAnswers').replaceChildren();
      return;
    }
    for (const item of (await get(chatKey(s))) || []) {
      const row = element('article', undefined, 'tutor-answer');
      row.append(element('h3', titleText(item.question)), renderMarkdown(item.result.answer));
      for (const id of item.result.citationIds) {
        const source = item.sources.find(c => c.id === id);
        if (!source) continue;
        const evidence = element('details'),
          summary = element('summary', `[${id}] ${source.lesson} · ${kindName(source.kind)}`);
        evidence.append(
          summary,
          passage('blockquote', source.text, source.kind),
          linkFor(source),
          button(
            t('Open lesson notes'),
            run(() => api.open(source.sessionId))
          )
        );
        row.append(evidence);
      }
      if (item.result.practice) {
        row.append(element('h4', t('Try it yourself')), renderMarkdown(item.result.practice));
        const reveal = element('details');
        reveal.append(
          element('summary', t('Reveal a suggested answer')),
          renderMarkdown(item.result.practiceAnswer)
        );
        row.append(reveal);
      }
      row.append(
        button(
          item.saved ? t('Saved to your notes') : t('Save explanation to notes'),
          run(async () => {
            if (item.saved) return;
            await api.flush();
            const owner = await get('session:' + s.id, false);
            const citationText = item.sources
              .filter(c => item.result.citationIds.includes(c.id))
              .map(c => `[${c.id}: ${c.lesson}](${markdownUrl(sourceLink(c, c.seconds, c.page))})`)
              .join('\n');
            const text =
              (owner.personalNotes || '') +
              `\n\n### ${item.question}\n\n${item.result.answer}\n\n${citationText}`;
            await patchSession(
              s.id,
              { personalNotes: text },
              { personalNotes: owner.personalNotes || '' }
            );
            const chat = (await get(chatKey(s))) || [];
            const saved = chat.find(c => c.id === item.id);
            if (saved) saved.saved = true;
            await put(chatKey(s), chat);
            await api.changed(s.id);
            await api.reload();
            await renderChat();
          })
        )
      );
      rows.push(row);
    }
    // Only the latest draw is placed: another lesson or scope may have been opened meanwhile.
    if (draw === chatDraws) $('tutorAnswers').replaceChildren(...rows);
  }
  on('tutorScope', 'change', renderChat);
  on(
    'tutorForm',
    'submit',
    async () => {
      if (tutorController) throw Error(t('Wait for the current answer or cancel it.'));
      const s = current(),
        key = chatKey(s),
        question = $('tutorQuestion').value.trim(),
        filter = scopeFilter(s, $('tutorScope').value),
        chunks = await scopeChunks(filter);
      let sources = searchChunks(chunks, question, 16);
      if (!sources.length && $('tutorScope').value === 'lesson') sources = chunks.slice(0, 16);
      if (!sources.length)
        throw Error(
          t(
            'No matching source evidence was found. Try a more specific question or add the missing source.'
          )
        );
      sources = sources.map((c, i) => ({ ...c, id: 'S' + (i + 1), chunkId: c.id }));
      tutorController = new AbortController();
      $('cancelTutor').hidden = false;
      $('tutorStatus').textContent = tn(
        sources.length,
        {
          one: 'Reading {n} retrieved excerpts from {lessons} lessons. This answer covers those excerpts.',
          other:
            'Reading {n} retrieved excerpts from {lessons} lessons. This answer covers those excerpts.'
        },
        { n: sources.length, lessons: new Set(sources.map(c => c.sessionId)).size }
      );
      try {
        const history = (await get(key)) || [],
          response = await ai(
            'tutor',
            {
              input: {
                question,
                sources,
                language: effectiveSettings(api.settings(), s, (await get('profiles')) || {})
                  .language,
                history: history
                  .slice(-3)
                  .map(x => ({ question: x.question, answer: x.result.answer.slice(0, 4000) }))
              },
              context: ledgerContext(s)
            },
            tutorController.signal
          );
        const result = validateTutor(response.result, sources);
        await put(key, [
          // Read again: an earlier answer may have been saved to the notes in the meantime.
          ...((await get(key)) || []),
          { id: crypto.randomUUID(), question, sources, result, created: Date.now() }
        ]);
        if (api.session()?.id === s.id && chatKey(s) === key) await renderChat();
        $('tutorStatus').textContent = result.insufficient
          ? t('The saved evidence does not fully answer this question.')
          : t(
              'Answer saved with its supporting excerpts. Verify important claims against the source.'
            );
      } finally {
        tutorController = null;
        $('cancelTutor').hidden = true;
      }
    },
    'tutorStatus'
  );
  on('cancelTutor', 'click', () => {
    tutorController?.abort();
    $('tutorStatus').textContent = t('Answer canceled.');
  });
  /** Draws the next due review card, when the review queue is enabled. */
  async function review() {
    const draw = ++reviewDraws,
      config = (await get('journey')) || {};
    if (draw !== reviewDraws) return;
    $('enableReview').textContent = config.reviewEnabled
      ? t('Pause review queue')
      : t('Enable review queue');
    if (!config.reviewEnabled) {
      $('reviewCard').replaceChildren();
      $('reviewSummary').textContent = t(
        'Review is optional. Enable it to build cards from your saved note sections.'
      );
      return;
    }
    const index = (await sessions()).filter(s =>
      inScope(s, { subject: $('subjectFilter').value, path: $('pathFilter').value })
    );
    const cards = [];
    for (const entry of index) {
      const s = await get('session:' + entry.id, false);
      for (const card of reviewCards(s)) {
        const record = (await get('review:' + card.id)) || {};
        cards.push({
          ...record,
          ...card,
          answer: card.answer,
          question: record.question || card.question,
          lesson: s.lesson,
          url: s.url,
          sourceKind: s.sourceKind
        });
      }
      for (const card of (await get('review:' + s.id + ':custom')) || [])
        cards.push({ ...card, lesson: s.lesson, url: s.url, sourceKind: s.sourceKind });
    }
    // Only the latest draw is placed, so that two at once never show two cards.
    if (draw !== reviewDraws) return;
    const due = cards
      .filter(c => !c.due || c.due <= Date.now())
      .sort((a, b) => (a.due || 0) - (b.due || 0));
    $('reviewSummary').textContent = tn(
      cards.length,
      {
        one: '{due} due of {n} cards. Library subject and path filters apply.',
        other: '{due} due of {n} cards. Library subject and path filters apply.'
      },
      { n: cards.length, due: due.length }
    );
    const card = due[0];
    if (!card) {
      $('reviewCard').replaceChildren(
        element(
          'p',
          t('You are caught up. New note sections become available for review automatically.')
        )
      );
      return;
    }
    const question = element('h3');
    question.append(renderLine(questionText(card.question)));
    $('reviewCard').replaceChildren(element('small', card.lesson), question);
    const response = document.createElement('textarea');
    response.rows = 3;
    response.placeholder = t('Explain it before checking the answer…');
    response.setAttribute('aria-label', t('Your recall answer'));
    $('reviewCard').append(response);
    const reveal = element('details');
    reveal.append(
      element('summary', t('Reveal source answer')),
      renderMarkdown(card.answer),
      linkFor(card)
    );
    const ratings = element('div', undefined, 'actions');
    for (const [grade, label] of [
      ['again', t('Again')],
      ['hard', t('Hard')],
      ['good', t('Good')],
      ['easy', t('Easy')]
    ])
      ratings.append(
        button(
          label,
          run(async () => {
            const updated = scheduleReview({ ...card, lastRecall: response.value }, grade);
            if (card.custom) {
              const key = 'review:' + card.sessionId + ':custom',
                items = (await get(key)) || [];
              await put(
                key,
                items.map(c => (c.id === card.id ? updated : c))
              );
            } else await put('review:' + card.id, updated);
            await review();
          })
        )
      );
    reveal.append(ratings);
    $('reviewCard').append(reveal);
  }
  on('tab-study', 'click', async () => {
    await renderChat();
    await review();
  });
  on('enableReview', 'click', async () => {
    const config = (await get('journey')) || {};
    config.reviewEnabled = !config.reviewEnabled;
    await put('journey', config);
    await review();
  });
  on('customReview', 'submit', async () => {
    const s = current(),
      key = 'review:' + s.id + ':custom',
      items = (await get(key)) || [];
    items.push({
      id: s.id + ':custom:' + crypto.randomUUID(),
      sessionId: s.id,
      custom: true,
      question: $('reviewQuestion').value.trim(),
      answer: $('reviewAnswer').value.trim(),
      seconds: s.lastSeconds || 0,
      due: 0
    });
    await put(key, items);
    $('customReview').reset();
    await review();
    api.status(t('Review question saved. Enable the review queue when you want to practice.'));
  });
  /** Says how many lessons and courses the subject export would hold. */
  async function packSummary() {
    const subject = $('packSubject').value,
      items = (await sessions()).filter(s => s.subject === subject && (s.result || s.personal));
    $('packSummary').textContent = tn(
      items.length,
      {
        one: '{n} saved lessons from {courses} courses. The download includes a revision manifest.',
        other:
          '{n} saved lessons from {courses} courses. The download includes a revision manifest.'
      },
      { n: items.length, courses: new Set(items.map(courseKey)).size }
    );
  }
  on('openPack', 'click', async () => {
    const subjects = [...new Set((await sessions()).map(s => s.subject).filter(Boolean))].sort();
    if (!subjects.length) throw Error(t('Organize at least one lesson into a subject first.'));
    $('packSubject').replaceChildren(...subjects.map(s => option(s)));
    await packSummary();
    $('packDialog').showModal();
  });
  on('packSubject', 'change', packSummary);
  on('exportSubject', 'click', async () => {
    await api.flush();
    const subject = $('packSubject').value,
      index = (await sessions()).filter(s => s.subject === subject),
      items = (await Promise.all(index.map(s => get('session:' + s.id)))).filter(hasNotes);
    if (!items.length) throw Error(t('This subject has no saved notes to export.'));
    const manifest = revisionManifest(items, await get('pack:' + subject)),
      groups = splitCourse(items, api.settings().exportWords),
      format = $('packFormat').value,
      profiles = (await get('profiles')) || {};
    for (let i = 0; i < groups.length; i++)
      api.download(
        format === 'html'
          ? await courseHtml(groups[i], subject, [], api.settings(), profiles)
          : courseMarkdown(groups[i], subject, [], api.settings(), profiles),
        `${subject}-part-${i + 1}.${format === 'html' ? 'html' : 'md'}`,
        format === 'html' ? 'text/html' : 'text/markdown'
      );
    api.download(
      JSON.stringify({ ...manifest, subject, parts: groups.length }, null, 2),
      subject + '-revisions.json',
      'application/json'
    );
    await put('pack:' + subject, manifest);
    const exported = tn(
      items.length,
      {
        one: 'Exported {n} lessons. {added} added, {changed} changed, {removed} removed since the previous export. Replace superseded Gemini Notebook sources manually.',
        other:
          'Exported {n} lessons. {added} added, {changed} changed, {removed} removed since the previous export. Replace superseded Gemini Notebook sources manually.'
      },
      {
        n: items.length,
        added: manifest.added.length,
        changed: manifest.changed.length,
        removed: manifest.removed.length
      }
    );
    $('packSummary').textContent = [exported, format === 'html' ? unprintedImagesLine(items) : '']
      .filter(Boolean)
      .join(' ');
  });
  /**
   * Redraws the filters, the journey, the organization form and related lessons when they changed.
   *
   * @param {object} [options] The occasion.
   * @param {boolean} [options.opened] The learner opened the lesson; recording didn't move to it.
   */
  async function refresh({ opened = false } = {}) {
    const s = api.session(),
      index = await sessions(),
      signature = JSON.stringify(
        index.map(x => [x.id, x.subject, x.learningPath, x.tags, x.result, x.watched, x.reviewed])
      );
    if (signature !== refreshSignature) {
      refreshSignature = signature;
      await filters(index);
      if (!$('journeyPanel').hidden) await journey(index);
    }
    if (!s) {
      viewed = '';
      // With no lesson open, only unsaved changes still belong to one.
      for (const name of Object.keys(forms)) if (!unsaved(name)) delete forms[name];
      return;
    }
    const key = s.id + ':' + (s.subject || '') + ':' + (s.learningPath || '');
    if (viewed !== key) {
      viewed = key;
      // The AI's suggestion (organize.js) is named as one until the learner saves their own.
      const suggested = ((await get('profiles'))?.courses || {})[courseKey(s)]?.suggested || {},
        filled = fillForm(
          'organization',
          { id: s.id, key: s.id, lesson: s },
          {
            lessonSubject: s.subject || '',
            lessonPath: s.learningPath || '',
            lessonTags: (s.tags || []).join(', '),
            lessonWatched: !!s.watched,
            lessonReviewed: !!s.reviewed
          },
          opened
        );
      $('organizationDraft').hidden = filled;
      if (filled)
        $('organizationHint').hidden = !(
          (suggested.subject && suggested.subject === s.subject) ||
          (suggested.learningPath && suggested.learningPath === s.learningPath)
        );
      else
        $('organizationDraft').textContent = t(
          'Not saved yet: these are your changes to “{lesson}”.',
          {
            lesson: titleText(forms.organization.target.lesson.lesson)
          }
        );
      await loadProfile(opened);
      await renderChat();
      // A recall answer being typed stays; its card doesn't depend on the lesson.
      if (!$('reviewCard').querySelector('textarea')?.value.trim()) await review();
    }
    const relatedKey = key + ':' + signature;
    if (profileKey !== relatedKey) {
      profileKey = relatedKey;
      $('relatedLessons').replaceChildren();
      for (const item of relatedLessons(s, index))
        $('relatedLessons').append(
          button(
            `${item.session.lesson} — ${item.shared.join(', ')}`,
            run(() => api.open(item.session.id))
          )
        );
      if (!$('relatedLessons').childElementCount)
        $('relatedLessons').append(
          element('p', t('Use the same tags on related lessons to connect ideas across courses.'))
        );
    }
  }
  return { refresh, review };
}

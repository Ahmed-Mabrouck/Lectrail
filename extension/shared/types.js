/**
 * @file The shapes of what Lectrail stores and passes between its parts, for the JSDoc of every
 * other module: `@param {import('../shared/types.js').Lesson} session`. It holds no code.
 *
 * Times come in three kinds, and each field says which one it is:
 * - **video seconds**: a position in the lecture;
 * - **play clock**: milliseconds of video played while recording, whatever the playback speed;
 * - **epoch milliseconds**: `Date.now()`.
 */

/**
 * One caption line, from the player's caption track, the transcript panel, the screen or a
 * transcription.
 *
 * @typedef {object} Cue
 * @property {string} id Kept for good: notes cite it as evidence.
 * @property {string} [h] The short handle it has in AI requests, such as `c12`.
 * @property {number} start Video seconds.
 * @property {number} end Video seconds.
 * @property {string} text The words.
 * @property {string} source Where it came from, such as `caption track`.
 */

/**
 * One screenshot or region snip.
 *
 * @typedef {object} Frame
 * @property {string} id Kept for good: notes cite it as evidence.
 * @property {string} [h] The short handle it has in AI requests, such as `f3`.
 * @property {number} seconds Video seconds.
 * @property {number} [capturedAt] Play clock at the moment it was taken.
 * @property {string} reason Why it was kept. `Manual capture` and `Region snip` are the learner's own.
 * @property {string} [assetKey] The image's key in the `assets` store.
 * @property {Blob} [blob] The image itself, once read from that store.
 */

/**
 * One section of the notes: a heading, its points and what they rest on.
 *
 * @typedef {object} NoteSection
 * @property {string} id Stays the same while the section is edited, moved or tidied.
 * @property {string} heading The heading, without its time.
 * @property {string} body Markdown.
 * @property {number} seconds Video seconds of the section's first evidence.
 * @property {string[]} evidenceIds Ids of the cues and frames it was written from.
 */

/**
 * The notes of one lecture.
 *
 * @typedef {object} NoteResult
 * @property {string} sessionId The lesson's id.
 * @property {string} summary Two or three sentences.
 * @property {NoteSection[]} sections In lecture order.
 * @property {{ id: string, caption: string, sectionId: string }[]} screenshots The images the notes
 *   show: the frame's id, a description in words, and the section it stands in.
 * @property {{ term: string, definition: string }[]} [terms] Key terms.
 * @property {string[]} [questions] Review questions.
 * @property {string[]} [uncertainties] Points under **Needs verification**.
 */

/**
 * A lesson: one lecture, article, PDF or local video, with its evidence and its notes. The code
 * calls it a session. Stored in the `records` store as `session:<id>`.
 *
 * @typedef {object} Lesson
 * @property {string} id Lectrail's own id.
 * @property {string} platform `udemy`, `coursera`, `youtube`, `linkedin`, `web`, or `local` for an import.
 * @property {string} courseId The platform's id of the course.
 * @property {string} course The course's title.
 * @property {string} lessonId The platform's id of the lecture.
 * @property {string} lesson The lecture's title.
 * @property {string} url The lecture's address.
 * @property {string} [module] The section's title.
 * @property {number} [order] The lecture's place in the whole course, from 1.
 * @property {number} [sectionNumber] The section's number. LinkedIn's introduction is 0.
 * @property {number} [lectureInSection] The lecture's place in its section, from 1.
 * @property {number} [duration] The video's length in seconds.
 * @property {number} [lastSeconds] Where the video was last, in video seconds.
 * @property {number} [playClock] The play clock: milliseconds of video recorded so far.
 * @property {string} [subject] The course's category.
 * @property {string} [learningPath] The learner's goal that the course belongs to.
 * @property {string[]} [tags] The learner's tags.
 * @property {string[]} [concepts] Concepts that connect it to other lessons.
 * @property {string} [noteMode] The note mode it was recorded in.
 * @property {Cue[]} cues Captions and transcript, in video order.
 * @property {Frame[]} frames Screenshots and snips.
 * @property {string[]} [events] What happened while recording, such as a seek, in words.
 * @property {string[]} [processedCueIds] Cues that already went into the notes, or were set aside.
 * @property {string[]} [processedFrameIds] The same for frames.
 * @property {boolean} [left] The learner has left the lecture, so its notes can become final.
 * @property {NoteResult} [result] The notes, once there are any.
 * @property {number} [resultRevision] Counts the changes of `result`.
 * @property {string} [personalNotes] **My notes**, in Markdown. The AI never writes here.
 * @property {string[]} [userEditedSectionIds] Sections the learner corrected; no AI answer
 *   rewrites them.
 * @property {boolean} [userEditedSummary] The same for the summary.
 * @property {boolean} [watched] The learner's own checkmark.
 * @property {boolean} [reviewed] The learner's own checkmark.
 * @property {string} [sourceKind] `video`, `pdf`, `text` or `article`; missing on a recorded lecture.
 * @property {string} [savedPath] The note's path in the vault, once saved.
 * @property {string} [savedMarkdown] The note as it was last saved, to notice edits made in Obsidian.
 * @property {string} [deletedAt] When it went to Trash, as an ISO date.
 * @property {string} updated When it last changed, as an ISO date.
 */

/**
 * A task in the `jobs` store. The service worker runs AI jobs and the offscreen document runs vault
 * saves; `shared/jobs.js` has the rules.
 *
 * @typedef {object} Job
 * @property {string} id
 * @property {'transcribe'|'generate'|'rewrite'|'cleanup'|'organize'|'save'|'upload'} kind What it
 *   does.
 * @property {string} sessionId The lesson it belongs to.
 * @property {object} payload What it needs, by kind. A note job's `input` is the request's evidence.
 * @property {'queued'|'running'|'blocked'|'review'} state Blocked waits for Retry; review waits for
 *   the learner to merge its answer.
 * @property {number} attempts How often it has started.
 * @property {number} nextAt Epoch milliseconds before which a queued job doesn't start.
 * @property {number} [outages] How often its service couldn't be reached; not counted in `attempts`.
 * @property {{ owner: string, until: number }} [lease] Who runs it, and until when that holds.
 * @property {object} [output] The answer, saved before it is applied, so a restart doesn't pay twice.
 * @property {object} [review] In the review state, the answer waiting for the learner.
 * @property {string} [error] The last failure, in words the learner reads.
 * @property {number} created Epoch milliseconds.
 */

/**
 * One billed AI response, a row of the `ledger` store.
 *
 * @typedef {object} LedgerRow
 * @property {number} at Epoch milliseconds.
 * @property {'claude'|'openai'} provider The AI service.
 * @property {string} model The model that answered.
 * @property {string} step What it was for, such as `draft` or `cleanup`.
 * @property {string} course The course's title.
 * @property {string} courseId The platform's id of the course.
 * @property {string} lecture The lecture's title.
 * @property {string} lectureId The lesson's id.
 * @property {number} input Input tokens that were not cached.
 * @property {number} output Output tokens.
 * @property {number} cacheRead Input tokens read from the service's cache.
 * @property {number} cacheWrite Input tokens written to it.
 * @property {number} audioSeconds Audio sent for transcription.
 * @property {number} images Images sent.
 * @property {number} cost US dollars, from the price table at that moment.
 * @property {boolean} priced False when the table had no price for the model.
 */

/**
 * The preferences, as `settingsFrom` returns them. `shared/settings.js` has every default and rule.
 *
 * @typedef {object} Settings
 * @property {number} schemaVersion
 * @property {'off'|'realtime'|'hybrid'|'interval'} noteMode How notes are made.
 * @property {number} noteInterval Minutes of video between Hybrid's rewrites and Interval's notes.
 * @property {number} realtimeSeconds Seconds of new speech that start a Real-time draft.
 * @property {'claude'|'openai'} provider The AI service in use.
 * @property {Record<string, Record<string, string>>} models The model of each step, by service.
 * @property {Record<string, { credit: number, capPercent: number, resetDay: number }>} budgets The
 *   monthly budget of each service.
 * @property {Record<string, object>} prices US dollars per million tokens, by model.
 * @property {string} language The language of the notes.
 * @property {'changes'|'manual'|'off'} screenshots When screenshots are taken.
 * @property {number} screenshotGap Seconds of video between automatic screenshots.
 * @property {number} screenshotCap Automatic screenshots per minute of video.
 * @property {boolean} audio Transcribe a lecture that has no captions.
 * @property {boolean} autoSave Save notes to the vault as they are written.
 * @property {string} root The folder in the vault that Lectrail writes to.
 * @property {string} folderPattern The course folder's name, with `{fields}`.
 * @property {string} sectionPattern The section folder's name.
 * @property {string} notePattern The note's file name.
 * @property {boolean} cleanupPass Tidy a lecture's notes when it ends.
 * @property {boolean} codeEscalation Send stretches with code on screen to the stronger model.
 * @property {boolean} notebookUpload Upload each finished section to Gemini Notebook.
 * @property {boolean} notebookPictures Upload a section as a PDF with the screenshots its notes show.
 */

/**
 * What a course or subject sets for itself. An empty field inherits: course, then subject, then the
 * preferences.
 *
 * @typedef {object} Profile
 * @property {string} [template] The learning style, such as `programming`.
 * @property {string} [language] The language of the notes.
 * @property {string} [detail] How detailed the notes are.
 * @property {string} [noteMode] A note mode of its own.
 * @property {number|string} [noteInterval] An interval of its own, in minutes.
 * @property {string} [extraInstructions] Added to the note request.
 * @property {Record<string, boolean>} [noteParts] Optional parts turned off for it.
 */

/**
 * One section of a course as its platform lists it.
 *
 * @typedef {object} CourseSection
 * @property {number} number From 1; LinkedIn's introduction is 0.
 * @property {string} title
 * @property {number|null} count How many lectures the platform says it has, when it says so.
 * @property {{ title: string, number: number|null, lectureNumber: number|null, url: string, current?: boolean }[]} lectures
 *   The lectures seen so far: `number` is the place in the section, `lectureNumber` the platform's
 *   own number in the whole course. `current` marks the open one, only as a page reports it.
 */

/**
 * What was uploaded to Gemini Notebook for one course, a record of the `uploads` store.
 *
 * @typedef {object} UploadRecord
 * @property {string} id `<platform>:<courseId>`.
 * @property {string} platform
 * @property {string} courseId
 * @property {string} course The course's title.
 * @property {{ name: string, displayName: string, url: string, createdAt: number }|null} notebook The
 *   course's notebook, once it exists.
 * @property {Record<string, UploadSection>} sections By two-digit section number.
 * @property {{ at: number, section: number, action: string, result: string }[]} log The last uploads.
 */

/**
 * One section of an upload record.
 *
 * @typedef {object} UploadSection
 * @property {string} number Two digits.
 * @property {string} title Such as `04 Middleware`.
 * @property {string} state Where it stands, such as `queued`, `processing` or `active`.
 * @property {string} error Why it failed, in words the learner reads.
 * @property {{ name: string, hash: string, part: number, state: string, file?: string,
 *   count?: number }[]} sources The sources in the notebook now, one per part; `file` is `pdf` for one
 *   with its screenshots, `count` how many.
 * @property {object[]} [pictures] The same for pictures that are there as a file of their own.
 * @property {object[]} old Replaced sources that the learner has to delete by hand.
 */

export {};

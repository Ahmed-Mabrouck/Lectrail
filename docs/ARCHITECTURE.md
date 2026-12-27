# Architecture

Lectrail is a Manifest V3 extension in plain JavaScript modules. There is no framework, no bundler and no server. The files in `extension/` are the files Chrome runs.

This page explains which parts run where, how a lecture turns into a note, and which rules the code depends on. Each module opens with a comment that says what it owns; start there for the details.

## Four places the code runs

```mermaid
flowchart LR
  subgraph Page["Course page"]
    C["content/<br>adapters.js, content.js"]
  end
  subgraph Off["Offscreen document"]
    E["capture/engine.js"]
  end
  subgraph SW["Service worker"]
    B["background/background.js"]
    A["ai-runner.js"]
    U["upload-runner.js"]
  end
  subgraph Win["Window or side panel"]
    W["ui/workbench.js"]
  end
  D[("IndexedDB")]
  V["Obsidian vault"]
  C -- "player, names, captions" --> E
  W -- "commands" --> E
  E -- "lessons, queued jobs" --> D
  A -- "claims AI jobs" --> D
  U -- "claims uploads" --> D
  W -- "reads" --> D
  E --> V
  A --> P["Claude or OpenAI"]
  U --> G["Gemini Notebook"]
```

| Context | Entry point | What it does | How long it lives |
| --- | --- | --- | --- |
| Content script | `content/content.js` | Reads the player, the captions and the course's names. Seeks when a time is clicked | As long as the page |
| Offscreen document | `capture/engine.js` | Records: screenshots, sound, when notes are due, applying answers, saving to the vault | While there is something to record or save |
| Service worker | `background/background.js` | The toolbar icon, messages, every AI call and every upload | Chrome stops it whenever it is idle |
| Window, side panel | `ui/workbench.js` | Everything the learner sees | Until it is closed |

Chrome can stop the service worker in the middle of its work, so nothing important lives only in memory. Work waits in a queue in IndexedDB, and an alarm every 30 seconds picks up what was left.

## From a lecture to a note

1. **Detect.** `content/adapters.js` has one adapter for each platform. It names the course, the section and the lecture, and finds the captions.
2. **Collect.** The engine samples the page once a second. Captions are kept as they are spoken. A screenshot is kept when the picture has really changed (`VisualTracker` in `capture/live.js`).
3. **Decide.** The note mode says when a piece of notes is due: after some seconds of speech, or every few minutes. Those seconds are video time. The *play clock* counts how much video has played, whatever the speed, so a lecture at 2× gives the same notes for the same cost.
4. **Ask.** `ai/inference.js` builds the request from the new captions, the new screenshots and the notes so far. The engine puts it in the queue. `background/ai-runner.js` takes it, checks the budget, makes the call and records what it cost.
5. **Check and merge.** An answer may only cite captions and screenshots that were in its request. `ai/inference.js` merges it, drops what the notes already say, and puts each picture beside the point it shows.
6. **Save.** `notes/core.js` turns the lesson into Markdown and `library/vault.js` writes it. A file somebody edited is never overwritten.

Hybrid mode (`ai/hybrid.js`) and the cleanup pass (`ai/cleanup.js`) add a later step that tidies what is there. They refer to existing lines by number instead of repeating them, which keeps answers short.

## The queue

A job is a record in the `jobs` store. `shared/jobs.js` holds the rules, and `library/db.js` applies them inside one transaction, so two contexts can never take the same job.

| State | Meaning |
| --- | --- |
| `queued` | Waiting, possibly until a given time |
| `running` | Taken by one context, under a lease of 60 seconds that it keeps renewing |
| `blocked` | Needs the learner: a missing key, a budget, a lost folder |
| `review` | An answer that must not overwrite an edit, waiting for a yes |

When a service can't be reached, its jobs try again about once a minute for an hour, and then wait for Retry.

If the context that runs a job disappears, its lease ends and another one takes over. An answer is saved in the job before it is applied, so a crash in between doesn't pay for the same call twice.

AI jobs, uploads and vault saves are separate lanes. A stuck upload never holds back a note.

An upload sends each section as one source: a PDF of its notes with the screenshots they show. When they show none, or the learner turned the screenshots off, it is the same text as Markdown. A PDF needs a document to draw in, which the service worker doesn't have, so the offscreen page makes it (`notebook/section-pdf.js`) and hands it to the worker (`notebook/section-file.js`). Gemini Notebook reads a PDF's text and also shows every picture in it, so the screenshots, the files as they were taken, are its only pictures. The text is there once, line by line in its place on the page (`notebook/pdf-text.js`), in the fonts every PDF reader has. Those fonts know only the letters of Western Europe, and Lectrail bundles none: a line of Arabic, a formula or a row of a table keeps its text in a blank font, to be read, searched and copied, and shows as one letter of a font made for that page, whose shape is the line as Chrome drew it. A section with more than 500 screenshots goes up in parts, split between lectures, because Google takes at most 200 MB per file. The screenshots are counted with the setting off too, so the parts are always the same, and the file in the vault is never split. If a single lecture is still too large, its screenshots go as smaller copies (`notebook/smaller-pictures.js`). Whether a section changed is decided by its text alone, so turning the setting on or off never sends anything again. The same notes go up a second time only when the learner chooses Upload with screenshots or Upload again; the request carries its time, and a part sent since then is not sent once more after a stop or a Retry.

## What is stored, and where

| Where | What |
| --- | --- |
| IndexedDB `records` | Lessons, settings, profiles, course outlines, note history, review cards, search vectors |
| IndexedDB `assets` | Screenshots, sound waiting for transcription, imported files |
| IndexedDB `jobs`, `ledger`, `uploads` | The queue, one row per AI call, one record per course with uploads |
| `chrome.storage.local` | API keys, and whether Lectrail opens as a window or a panel |
| `chrome.storage.session` | The Google sign-in and which lecture records. Gone when Chrome closes |
| The vault | Notes, pictures, transcripts, course pages, notebook sources, flashcards |

The shapes of these records are described in `extension/shared/types.js`.

## Folders

| Folder | What belongs there |
| --- | --- |
| `background/` | The service worker and its two runners |
| `content/` | Code that runs inside a course page |
| `capture/` | Recording, and the rules for screenshots, timing and resuming |
| `ai/` | Requests, answers, models, prices, budgets |
| `notes/` | The note itself: Markdown, links, code, language, flashcards |
| `library/` | Storage, search, backup, imports, course outlines, the vault |
| `notebook/` | Google sign-in, sources and uploads for Gemini Notebook |
| `shared/` | Settings, keys, translations, the queue's rules, types |
| `ui/` | The window, its panels and dialogs |
| `vendor/` | KaTeX, PDF.js and the Anthropic SDK, copied by `npm run vendor` |

Most of `ai/`, `notes/`, `library/` and `shared/` is *pure*: no browser API and no storage, only values in and out. That is where the decisions are, and it is why most tests run in Node in a few seconds.

## Rules that hold everywhere

- **One writer per lesson.** Changes to a lesson go through its queue in the engine, or one transaction in `db.js`. While a lecture is recorded, and until a pause has saved it, the copy in the engine's memory is the one to change (`ownerFor`).
- **What the learner wrote wins.** An edited section, **My notes** and an edited file in the vault are never replaced by the AI.
- **No content is lost.** A caption or a screenshot counts as used only after the notes that hold it are saved.
- **Every call is counted.** An AI call that was billed gets a row in the ledger, even when its answer was no use.
- **Keys stay put.** They are read for a call and appear in no log, error, export or backup.
- **Nothing remote is loaded.** The content security policy allows scripts from the extension only.
- **No fork by browser or platform.** What differs between course sites is in the adapters.

## Adding a platform

1. Write an adapter in `content/adapters.js`: how to recognize the site and how to read its course, section, lecture, numbers and captions.
2. Add its address to `manifest.json`, under `host_permissions` and `content_scripts`, and the platform to `platformOf` and `PLATFORM_NAMES` in `notes/core.js` and to the `platforms` setting in `shared/settings.js`.
3. Save a small invented page that has the site's structure in `tests/fixtures/pages/` and cover it in `tests/unit/adapters.test.js`. Leave out anything that belongs to a real course.
4. Try it on a real lecture, start to finish.

# Lectrail

**Mark the moment. Keep the note.**

Lectrail is a Chrome extension for people who learn from course videos. It sits beside the lecture, collects the captions and the screens that matter, and writes notes you can study from. Click a time in a note and the video goes there.

Notes are saved as Markdown in your Obsidian vault. You bring your own Claude or OpenAI key. There is no Lectrail account and no server.

![Lectrail docked beside a lecture on binary search. Each part of the note has its time, and the lecture's drawing stands under the point it explains](docs/images/en-2-beside-a-lesson.png)

**[Add to Chrome](https://chromewebstore.google.com/detail/lectrail/hdmjjfggpodialbgbphafhhdlbakplno)** · [Install](docs/INSTALL.md) · [Usage guide](docs/USAGE-GUIDE.md) · [دليل الاستخدام](docs/USAGE-GUIDE.ar.md) · [Questions](docs/FAQ.md) · [Privacy](docs/PRIVACY.md)

## Why

Taking notes from a video means pausing every minute, typing what is on the slide, and losing the thread. Without notes, you watch ten hours and remember one. And when you do have notes, you can't tell which minute of which lecture they came from.

Lectrail does the typing and keeps the trail. You watch, write down your own thoughts if you like, and check any point against the video with one click.

## What you get

### Notes that follow the lecture

One section per topic, each with its time, the code as it was shown, and the slide or diagram beside the point it explains. Edit any section while recording goes on; the AI won't touch it again.

![Two sections of a note: a search explained step by step with the lecture's drawing, then the loop in Python](docs/images/guide/en-note-section.png)

There are three ways to have them written: live, live with a tidy-up every few minutes, or once every few minutes for less. You can also leave AI off and collect captions, screenshots and your own notes, for free and without a key.

### A vault, in order

Every lecture becomes one Markdown file, in the course's own order:

```text
Courses/
  Computer science/
    Algorithms, step by step/
      _Course.md
      02 Searching/
        01 Binary search.md
        02 Search in two dimensions.md
      _attachments/
```

And this is a section of one:

```markdown
### One search, step by step [\[0:38\]](https://course.example/binary-search#lt=38)

- Two markers, **low** and **high**, fence off the part that can still hold the answer.
- Second look: low 4, high 7, middle 5, which holds 31. Found in two looks.
- low moves to 4, not 3: position 3 was already checked.

![[frame-1.jpg|Eight sorted numbers with low, middle and high marked for both looks]]
```

Folder and file names are patterns you can change.

### Your own notes, answering back

Search by word or by meaning, across every course. Ask a question and get an answer made from your notes, with links to the moments it came from. Review with cards that ask you to explain an idea first, or send the cards to Anki or to Obsidian's Spaced Repetition plugin.

![A question about the lecture, answered from two passages of the notes, with an exercise](docs/images/guide/en-ask.png)

### Every course in one place

How far you are, and what the notes have cost.

![Four courses with their progress and AI cost](docs/images/en-3-courses.png)

### And also

- One source per section for Gemini Notebook, to copy, drag in, or have uploaded for you.
- Transcription for lectures without captions.
- PDFs, articles and local videos beside your lectures.
- Any playback speed. At 2× you get the same notes, for the same cost.
- English and Arabic, right to left, in light and dark. Notes in any language your AI service writes.

![A lecture's code in the dark theme](docs/images/guide/en-dark.png)

## Get started

You need Chrome 120 or newer.

1. Install Lectrail [from the Chrome Web Store](https://chromewebstore.google.com/detail/lectrail/hdmjjfggpodialbgbphafhhdlbakplno), or [from a download](docs/INSTALL.md#from-a-download).
2. Open a lecture on YouTube, Udemy, Coursera or LinkedIn Learning, and click Lectrail in the toolbar.
3. Follow **Set up Lectrail**, or skip it.
4. Choose **Start learning**.

To look around first, choose **Open the sample lecture** at the bottom of the window. It shows a finished note, without a key.

![The first steps: vault, AI service, key and budget, note mode, a finished note](docs/images/guide/en-setup.png)

Other sites with a standard video player work too, with a little more typing: Lectrail may not know the course's name there.

## What it costs

Lectrail is free. Your AI service bills you for what you use. With the default models and settings, an hour of video comes to about 6 cents in Interval, and about 8 cents in Hybrid or Real-time.

Those figures start from 12 real screen recordings, 8.9 hours in all, with Claude writing in Interval. Hybrid, Real-time, OpenAI and Concise notes were not measured, so their figures are worked out from the same recordings. The recordings gave about 180 screenshots an hour. A talking head gives far fewer, and costs less.

Preferences shows the estimate for your own choices while you make them, and what you have really paid once you have some hours. You set a monthly budget, and AI notes pause when it is used up.

## Your data

Captions and screenshots go to the AI service you chose, and only while a note mode is on or when you ask for something that needs it. Nothing goes to us: there is no server, no analytics and no tracking. Your keys never leave the browser except to the service they belong to, and they are in no export or backup. [Privacy](docs/PRIVACY.md) has the full list.

The notes are for your own study. Follow the terms of the courses you take, and don't republish their material.

## For developers

There is no build step. Clone the [repository](https://github.com/Ahmed-Mabrouck/Lectrail), load the `extension` folder in `chrome://extensions`, and you are running it.

```text
extension/   the extension itself: what you load is what runs
  background/  the service worker, the AI queue and the upload queue
  capture/     recording: captions, screenshots, transcription
  content/     what runs inside a course page
  ai/          requests, models, costs
  notes/       Markdown, links, code, flashcards
  library/     storage, search, backup and the vault
  notebook/    Gemini Notebook
  shared/      settings, keys, texts
  ui/          the window and the side panel
docs/        guides, architecture, brand
locales/     translations
scripts/     checks, packaging, pictures
tests/       unit tests, and browser tests in real Chrome
```

[Architecture](docs/ARCHITECTURE.md) explains how the parts work together, and [Contributing](CONTRIBUTING.md) how to test and send a change. Found a security problem? Please report it [in private](SECURITY.md).

## License

[GPLv3](LICENSE). The bundled libraries keep their own licenses, listed in the [third-party notices](THIRD-PARTY-NOTICES.md).

Lectrail is an independent project. The platforms and services it works with don't make, sponsor or endorse it.

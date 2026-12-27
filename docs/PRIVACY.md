# Lectrail privacy policy

Last updated: 25 December 2026, for version 1.0.0.

**In short:** Lectrail has no account, no server, no analytics and no advertising. Your notes stay on your computer. Something leaves it only when you turn on a feature that needs an outside service, and it goes straight from your browser to that service, under your own account.

## What leaves your computer

Nothing does until you turn one of these on.

### AI notes, with your own Claude or OpenAI key

When a note mode is on, or when you redraft notes, ask a question or search by meaning with Claude, Lectrail sends the service you chose:

- the lecture's captions or transcript, in pieces, and the screenshots picked for the notes;
- the names of the course, section and lecture, and the lecture's address;
- your note preferences and the notes written so far for that lecture;
- for a question or a search: your question, and excerpts from your saved notes, **My notes** included;
- once per course that has no subject or learning path: the platform, the names above, and the subjects and learning paths you already use.

Testing a key asks the service for its list of models, and nothing else.

### Transcription and search by meaning, with OpenAI

- **Transcription:** the lecture's sound, in pieces of about 30 seconds, when a lecture has no captions and you turned transcription on or chose **Transcribe this lecture**. This records the lecture's tab, never your microphone.
- **Search by meaning:** with an OpenAI key saved, the text of the notes you search is sent to be indexed. The index is kept on your computer.

### Gemini Notebook, with your own Google account

After you connect Google and turn on upload, or when you choose **Upload now** or **Send a test source**, Lectrail sends Google each course section as a source, or as several when it has more than 500 screenshots: its notes, a description of each picture in words, the course and section names, your **My notes** for those lectures, and the screenshots the notes show. A section with screenshots goes as a PDF. To keep the screenshots on your computer, turn off **Upload the notes’ screenshots too** in **Preferences → Gemini Notebook**; sections then go as text. Screenshots you left out of the notes are never sent. Lectrail also reads the names of your notebooks, to find the course's own.

You sign in on Google's page, so Lectrail never sees your password. It asks only for access to Gemini Notebook. Lectrail's use of information received from Google's APIs follows the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including its Limited Use requirements.

### What those services do with it

They handle what they receive under their own terms: [Anthropic](https://www.anthropic.com/legal/privacy), [OpenAI](https://openai.com/policies/privacy-policy/), [Google](https://policies.google.com/privacy).

## What never leaves your computer

- Your API keys and your Google sign-in, except to the service each one belongs to.
- Your library as a whole. The project's developers receive nothing about you, your courses or your use of Lectrail.
- Anything from pages that aren't lectures. Lectrail runs only on YouTube, Udemy, Coursera and LinkedIn, and on another page only after you click its icon there. On those sites it reads lecture pages: titles, the course outline, captions and the player.

Lectrail sends nothing to the course platforms. It never sells or shares data, and it loads no code from the web.

## What is kept on your computer

- **In this Chrome profile:** your notes, captions, screenshots, imported files, questions and answers, settings, usage and costs, and a record of uploads. Your API keys are kept there too, apart from the library, and never go into an export, a backup or a report. The Google sign-in is cleared when Chrome closes.
- **In your Obsidian vault:** the notes, screenshots, transcripts, course pages and, if you turn them on, flashcards. Lectrail writes only inside the folder you chose.
- **In files you download:** exports and backups. A full backup holds your library, your AI usage history and the record of uploads. These files are not encrypted, so keep them somewhere private.

**Copy diagnostics**, **Copy capture report** and **Copy course report** put a short report on your clipboard, to paste into a bug report if you choose to. They hold counts, settings and errors, and never notes, captions or keys. The last two also name the course and its lectures.

## Delete your data

- **One lecture, or everything in the trash:** **Your journey → Backup & storage → Trash**, then **Delete permanently** or **Empty trash**.
- **An API key:** remove it under **Preferences → AI notes**.
- **The Google sign-in:** choose **Disconnect** under **Preferences → Gemini Notebook**. Do this before you uninstall: an extension that is gone can't cancel its own access. You can also remove it in your Google account, under third-party connections.
- **Everything Lectrail keeps in Chrome:** uninstall it.

These stay until you delete them yourself: the files in your vault, your downloads, your notebooks in Gemini Notebook, and what the AI services keep under their own terms.

## Permissions

| Chrome permission | Why |
| --- | --- |
| Access to YouTube, Udemy, Coursera and LinkedIn | To read a lecture's names, outline and captions, and to move its player when you click a timestamp |
| Access to Gemini Notebook | To upload a section to your own notebook, when you use that. Claude and OpenAI need no access of their own |
| Access to another site | Asked one site at a time, when a lecture's player sits there |
| Tab capture | To take screenshots of the lecture and, for transcription, its sound |
| Side panel, storage, alarms, offscreen, scripting, active tab | To show the panel, keep your library, resume waiting work and record in the background |
| Identity | To open Google's sign-in |

## Children

Lectrail is not directed at children under 13.

## Changes and questions

A change to this policy is published with the version that brings it, and listed in the [changelog](../CHANGELOG.md). For a question, [open an issue](https://github.com/Ahmed-Mabrouck/Lectrail/issues). Please don't put personal information in it.

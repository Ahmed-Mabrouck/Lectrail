# Lectrail usage guide

Version 1.0.0 · Mark the moment. Keep the note.

Lectrail sits beside a course video, collects its captions and the screens that matter, and turns them into notes you can study from. Each note leads back to its moment in the video. This guide covers every part of it. If you have five minutes, read section 1 and the first part of section 3, then watch a lecture.

![The study window with a finished note: a summary, then one section per idea with its time](images/en-1-notes.png)

## 1. Install or update

From the Chrome Web Store, choose **Add to Chrome**, then pin Lectrail from the puzzle icon in Chrome's toolbar. Chrome keeps it up to date.

From a downloaded release:

1. Extract the zip and move its `lectrail` folder somewhere it can stay. Chrome loads Lectrail from there every time.
2. Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked** and pick the folder.
3. Pin Lectrail in Chrome's toolbar.

To update a downloaded release, back up first (section 13), replace the files in the same folder, and choose the reload arrow on Lectrail's card in `chrome://extensions`.

Your library lives in this Chrome profile, so **uninstalling Lectrail deletes it**. Notes saved in your vault stay. Before you uninstall, download a full backup. If you connected Google, choose **Disconnect** under **Preferences → Gemini Notebook** too, so its access ends at Google as well.

### Set up on first use

Open a lesson on YouTube, Udemy, Coursera or LinkedIn Learning and click Lectrail. The first time, **Set up Lectrail** shows five short steps: connect your Obsidian vault, choose an AI service, add your key and a budget, pick a note mode, and see a finished note.

![Set up Lectrail, with its five steps](images/guide/en-setup.png)

You can skip any step, or all of them. Captions, screenshots and your own notes work without a vault, a key or an AI service. **Set up Lectrail**, at the bottom of the window, opens the steps again.

Two more links down there are worth a look:

- **Open the sample lecture** shows what Lectrail collects from a three-minute lecture, and the note it makes. It needs no key, sends nothing, costs nothing and stays out of your courses.
- **What leaves your computer** lists what goes to Claude, OpenAI and Google, when it goes, and what never does.

In a lesson without notes, **Turn on AI notes** takes you through whatever is still missing. Before a lecture starts, Lectrail shows about what its notes will cost, from the video's length, your note mode and your prices.

## 2. Note modes and AI notes

**Note mode**, in Preferences, decides when notes are written.

| Mode | What it does | Good for |
| --- | --- | --- |
| Off | Collects captions and screenshots. Nothing goes to an AI service | Taking your own notes. This is the default |
| Real-time | Drafts notes while you watch, within seconds | Following along |
| Hybrid | Drafts in real time, and every few minutes tidies the drafts it just wrote into clean sections | Notes you will keep, without waiting for them |
| Interval | Writes one set of notes every few minutes and nothing in between | Slow, talk-only lectures, at the lowest cost |

Hybrid tidies a stretch only when that costs less than it saves, so it doesn't cost more than Real-time. It goes by the prices of your two models: with a much dearer model for **Interval notes and rewrites** than for **Live drafts**, it may not tidy at all. A section it hasn't tidied yet shows **Draft**.

**Interval (minutes)** sets how often Hybrid tidies and Interval writes: 1 to 15, and 5 unless you change it. These are minutes of video. Leaving the lecture, or choosing **Update notes now**, writes whatever is waiting.

A course can have a mode of its own: see section 5.

### What an hour costs

The bar at the bottom of Preferences says what an hour of video costs with the choices on the screen. It follows each one as you make it: the mode, the detail, the screenshots, a model, a price you type. Nothing is saved until you choose **Save preferences**. When your saved preferences cost something else, the bar says that too. Once you have used a mode for an hour, it adds what those hours really cost.

With the default preferences on Claude, an hour comes to about:

| | Interval | Hybrid | Real-time |
| --- | --- | --- | --- |
| Notes | $0.058 | $0.079 | $0.081 |
| With the cleanup pass | $0.150 | $0.169 | $0.169 |

These are estimates. Interval notes on Claude were measured on 12 real screen recordings, 8.9 hours in all, with notes every 2 minutes, Comprehensive detail and the cleanup pass. Hybrid, Real-time, OpenAI and Concise notes were not measured: their figures are worked out from the same recordings.

Screenshots make up much of the cost. Those recordings gave about 180 an hour. A talking head gives far fewer, and costs less. The note language isn't counted, though some languages, Arabic among them, take more tokens for the same text.

### Connect Claude or OpenAI

Lectrail calls the AI service straight from your browser, with your own API key. An API account is separate from a ChatGPT or Claude subscription, and you pay the service for what you use.

![Preferences, AI notes: the service, its key, and the budget with its meter](images/guide/en-ai-settings.png)

1. In **Preferences → AI notes**, choose the **AI service**. Each one keeps its own key, budget and models, so you can switch back and forth without losing anything.
2. Paste the key and choose **Test key**. The test only asks the service for its list of models. Then choose **Save key**.
3. Enter your **Credit (USD)**, the amount you put in your account, and the **Reset day** on which your budget starts again. AI notes wait until you do.
4. Choose a **Note mode**, then **Save preferences**. That one button saves everything in the dialog except keys, which have their own.

The line under **Study notes** then names your service, for example **Real-time AI notes with Claude**. While the mode is Off it says **Capture only · AI notes off**.

Open **Claude models** or **OpenAI models** to pick a model for each step, and **Reset to defaults** to go back. **Model prices** holds the prices the budget meter counts with. Correct them there if your service changes them.

Keys stay in this browser's storage. They are never part of a settings export or a backup.

### Your budget

The **Cap** is the share of your credit at which AI notes pause: 95% unless you change it. The meter shows one of four states:

- **No budget**: enter a credit to start.
- **OK**.
- **Near the cap**: 80% or more is used.
- **Paused until** a date: the cap is reached, and the toolbar icon shows **CAP**.

While AI notes are paused, captions, screenshots and your own notes carry on. If a model has no price in the table, a warning says its calls aren't counted. The figures are Lectrail's own count, so set a spending limit at the service as well.

### When a Real-time draft starts

A draft starts after the **Real-time trigger**: 45 seconds of new speech, or whatever you set from 20 to 120. It ends at the end of a sentence, so no point is cut in half. The sentence still being spoken goes with the next draft, and so do new screenshots. On their own, screenshots start a draft after about 20 seconds of video without speech, as in a silent demo, or when 6 are waiting.

### Tidy each lecture's notes

**Tidy each lecture's notes when it ends (cleanup pass)**, in Preferences, is off by default. With it on, one more call runs after you leave a lecture. It regroups the sections, drops points that repeat from one section to another, and adds key terms, the summary and the review questions. It never touches a section you edited, or **My notes**.

With the default models it adds about 9 cents per hour of video, which can double the cost of the notes or more. The cost at the bottom of Preferences includes it. With the pass on, Hybrid works like Real-time, since the pass does the tidying.

The pass waits until you have really left: the video ended, the next lecture began, or the tab closed. A pause doesn't count. Activity lists it while it runs. When it is done, the status line says **Cleanup done** and the lecture is marked "tidied by the cleanup pass". If it fails, your drafts stay as they are, and Activity offers **Retry**.

### Use a stronger model for code

**Use the escalation model when code is on screen**, in Preferences, is off by default. With it on, a request with screenshots goes to the **Code-heavy escalation** model (Claude Sonnet or GPT Sol, unless you choose another) when the captions read like code, or when the notes showed code from the screen in the last two minutes. Everything else stays on the usual model. It works in every mode and in **Redraft notes**.

It sends no extra requests, but the stronger model costs about 20 times as much for the same text. At the default prices, an hour of a coding lecture comes to between $1.05 and $1.30, instead of 6 to 9 cents. Talks and slides cost what they did. Interval sends several minutes at once, so one stretch of code takes that whole call to the stronger model.

## 3. A normal learning session

1. Open the lecture and click Lectrail's toolbar icon.
2. Check the course and lesson names. If one is wrong, correct it in **Lesson details**.
3. Choose **Start learning**, or **Resume recording** for a lesson you began earlier.
4. Watch. Captions and screenshots collect under **Evidence**, and notes appear in the mode you chose.
5. Choose **Pause recording** when you stop.

You can close Lectrail's window: recording goes on in the background. Closing the lecture's own tab stops it.

![The lesson controls: start or pause, capture a screenshot, snip a region](images/guide/en-controls.png)

### Beside the lesson, or in a window

**Dock beside lesson** moves Lectrail into Chrome's side panel, next to the video. **Open in a window** moves it back. The toolbar icon opens the one you used last. Switching, or closing either one, doesn't stop a recording.

![Lectrail docked in the side panel, beside a lecture on binary search](images/en-2-beside-a-lesson.png)

In the panel, one row stays at the top while you scroll: **Start** or **Pause**, **Screenshot**, **Snip**, the time and **More**. **More** holds the rest, and Escape closes it.

Docked, Chrome lets Lectrail read only YouTube, Udemy, Coursera and LinkedIn Learning from the toolbar icon. For a lesson on another site, choose **Open in a window** first, then click the icon.

### Your own notes and screenshots

Write in **Your thoughts** while you watch. Every word is kept as a draft at once, and goes into the lesson shortly after you stop typing. **Save to lesson** does it immediately. **Add timestamp** links what you write to the current moment.

If the same text changed in Obsidian or in another window while you typed, both are kept. Yours stays a draft until you choose **Save to lesson**, and the text it replaces goes to **Note history**.

**Capture screenshot** keeps the current picture. **Snip region** keeps part of it, such as the code: drag a rectangle over the player and release. Escape, a right click, or a click without a drag cancels. From the keyboard, an arrow key shows a frame and moves it, Shift with an arrow resizes it, and Enter takes it.

Everything you capture yourself always appears in the note, at its moment, whether or not the AI chose it. With Note mode Off, the note lists your pictures by time under **My screenshots**.

### Automatic screenshots

Lectrail takes a screenshot when something on the screen really changes:

- A new slide, or any change of the whole screen, within about 2 seconds.
- A new bullet, new code or a step in a demo, once it settles.
- Typing and other slow changes, once they stop.

It ignores a speaker or webcam that moves and captions that change over the video, and doesn't keep a screen again when the lecture goes back to it.

![The Evidence tab, with how much of the captions the notes cover and three screenshots with their times](images/guide/en-evidence.png)

Every screenshot is under **Evidence**, at its time. **Exclude candidate** keeps one out of later notes.

Two preferences under **Preferences → Capture and platform settings** set the pace: **Minimum gap between automatic screenshots** (8 seconds, from 0 to 60) and **Automatic screenshots per minute** (6, from 1 to 30). A new slide skips the gap but counts toward the limit. Your own screenshots ignore both. A change applies while you record.

Keep the whole player visible in its tab. Lectrail crops the picture to the video, and can only capture what the tab shows. One AI request never carries more than 8 screenshots; the rest go with the next.

### What the AI writes

You get one section per topic, with every point the lecture makes and nothing it doesn't.

- New notes are added below. Earlier points stay as they were, and a point or a piece of code that is already there isn't repeated.
- Lines that only narrate the recording, such as "Next step: go to the Solution Explorer", are left out.
- A section that grows past about 8 points or 2 minutes is followed by a new one.
- A tidy-up drops a repeated point only when the first one holds nearly all of its words and every number, piece of code, key term and "not" in it.
- There is about one review question for every two minutes, at most 8, and at most 3 points under **Needs verification**.

Every caption line is accounted for: it is in the notes, or it was filler such as a greeting. Any other line gets another try in the next update. The first lines under **Evidence** say what share of the captions the notes cover, and name any stretch still missing.

A screenshot appears once, in the section its moment falls in, after the point or the code it shows. When two show the same thing, such as code caught halfway through typing, the note shows the later one. The other stays with the lesson.

Lectures without speech can have notes from screenshots alone. Such a section says "From the screen only; no narration", because a picture can't tell what the teacher meant.

AI can be wrong. The times are there so you can check.

### While notes are being written

A line above the notes says **Writing…** during an update, or how far away the next one is, such as "Next update after about 20 s of speech". Beside it is what this lecture has cost so far, and its share of your budget.

If you are reading further up when a new section arrives, the page stays where it is. **Jump to latest** takes you down to it.

### Lessons without captions

Lectrail reads the player's whole caption track, in your note language when there is one, without turning on captions you switched off. Skip ahead, or start in the middle, and it still collects the captions you passed over. On YouTube it also reads the transcript panel when you have it open.

LinkedIn Learning shows its captions line by line and offers no whole track. Keep them on there: Lectrail collects them as you watch, but not for the parts you skip.

When a lecture has none, OpenAI can transcribe its sound. That needs a note mode other than Off and an OpenAI key, even if Claude writes your notes.

- With **Transcribe tab audio** on in Preferences, it starts by itself after about 30 seconds of video without captions. At the default price, an hour of it adds about $0.18.
- With it off, which is the default, the lesson offers **Transcribe this lecture**. That sends the sound of this one lecture and changes no preference.

The sound goes in pieces of about 30 seconds, from where the captions stopped, and ends if captions arrive. A lecture shorter than that, without a single caption, is covered too. Sound that was never sent is deleted.

### Players that block screenshots, and ads

Some players protect their video, and Chrome then gives Lectrail a black picture. After about 5 seconds of that, Lectrail says "This player blocks screenshots. Notes continue from captions." It looks again every 30 seconds and carries on if the picture comes back. It doesn't work around the protection. The lines under **Evidence** mention it, so you know the notes come from captions alone.

A fade or a dark slide on an ordinary player is only skipped.

While an ad plays on YouTube, Lectrail records nothing: no captions, no screenshots, no sound. It carries on when the lecture returns.

### Watch at any speed

Lectrail counts in video time. At 2× you get the same notes and screenshots per minute of video as at 1×, for the same cost, and you can change speed whenever you like. A few things use real time on purpose: the sound sent for transcription, which is billed by its length, the check for blocked players, and sign-in timers.

## 4. Organize subjects and learning paths

Open a lesson, then **Course & export → Give your learning a home**.

![Give your learning a home: subject, learning path and tags](images/guide/en-organize.png)

- **Subject** is the broad category, such as Computer science, Design or Languages. It is also the course's folder in your vault.
- **Learning path** is what you are working toward, such as Machine learning foundations or Conversational Spanish.
- **Tags and concepts** connect ideas across courses. Use the same name in two lessons, such as `probability`, and each shows the other under **Connected concepts**.
- **I have watched or read this source** and **I have reviewed my understanding** are yours to tick. Lectrail never ticks them for you.

Choose **Save organization**. New lessons of the course take the same subject and path. Lessons you already have keep theirs until you change them.

### Suggested by the AI

When AI notes start on a course that has no subject or no learning path, Lectrail asks the AI for them, once for that course. It sends the platform, the course, section and lecture names, and the subjects and paths you already use, so it can pick one of yours. That costs a few hundred tokens and shows as **Course subject and path** in your usage.

The answer fills only empty fields and never replaces a name of yours. The status line says what it filled in, and the form says "Suggested by the AI" until you save it. A course is asked once, even if you clear the fields later.

### Where the notes go

By default a course's notes go in `Courses/<subject>/<course>/`, or in `Courses/Unsorted/<course>/` while it has no subject. To have the learning path in the folder names as well, put `{path}` in **Course folder pattern** in Preferences, for example `{category}/{path}/{course}`.

## 5. Use subject and course profiles

One course may need exact code, another vocabulary and grammar. In **Course & export**, open **Note preferences for this subject or course**, choose whether they apply to the subject or to the course, and pick a learning style:

| Style | What the notes stress |
| --- | --- |
| General concepts | Each idea explained clearly, with the lecture's own examples |
| Programming & engineering | Exact code, stated versions, errors, edge cases and debugging |
| Mathematics & science | Definitions, notation, assumptions, units and worked steps |
| Language learning | Original expressions, translations, grammar and vocabulary |
| Business & practical frameworks | Context, examples, tradeoffs and action items |
| Visual demonstrations | Visible tools, steps and changes, and nothing guessed from a picture |

You can also set a language, how detailed the notes are, guidance of your own, a note mode and an interval. What you leave empty comes from the subject, then from Preferences. **Use inherited preferences** clears it all.

**Key terms**, **Review questions**, **Needs verification** and **Code** can each be turned off here. They are on by default. The AI isn't asked for a part that is off, which saves a little. Key terms come from the cleanup pass, so you only get them with it on. **Code** gathers the last version of each file or snippet from the notes, without AI, once there are at least two.

A profile applies to notes written from then on. It doesn't rewrite the ones you have.

### Note language

**Note language** sets the language the notes are written in, along with everything Lectrail writes around them: headings, picture descriptions, Gemini Notebook sources, flashcards, course pages and exports. Lectrail has its own words in English, Arabic, French, Spanish, German and Portuguese. In any other language the notes are written in it, and those words stay English. File names, folders and frontmatter are the same in every language.

Change the language later, and a saved lecture gets its headings in the new one the next time it is saved. What the AI wrote stays as it was, and so do **My notes** and your review schedule. To have the lecture written again in the new language, use **Redraft notes**.

## 6. Find knowledge and resume learning

**Search notes** looks through your notes, transcripts, picture descriptions and your own thoughts. A result opens at its moment in the video or its page in the document, and **Open notes** opens the lesson. The subject and learning-path filters in the library narrow the search too.

![Search results, each with its lesson, its course and its time](images/guide/en-search.png)

**Search by meaning** finds a passage that says the same thing in other words. With an OpenAI key, Lectrail sends the text of the notes in scope to OpenAI once and keeps the index on your computer, so the first search takes longer than the next. With only a Claude key, Claude ranks the 30 closest word matches instead. Close the dialog to cancel.

### Your journey

**Your journey** brings back your recent lessons, shows your progress, and keeps a goal if you write one. Backups, note history and subject exports are there too.

![Your learning journey, with recent lessons and a goal](images/guide/en-journey.png)

### Your courses

**Courses**, beside **Search notes**, lists every course in your library, the latest first.

![Your courses: lectures noted, and what each has cost](images/en-3-courses.png)

Each card shows:

- **Lectures noted**, out of the lectures Lectrail knows in the course from its pages or from an outline you imported.
- **Sections uploaded** to Gemini Notebook, when you have upload turned on.
- **AI spend** so far, in total and for each service.

**Course & export** on a card opens that course's page. For the course you have open, a recording goes on. For another, its latest lecture opens, and that pauses the recording. **Open _Course.md in Obsidian** opens the course page in your vault.

## 7. Ask your sources

Open **Ask & review**, choose **This lesson**, **This course** or **This subject**, and ask. You need a key for the AI service you chose.

![An answer with its two sources, and an exercise](images/guide/en-ask.png)

Lectrail picks the passages of your own library that fit the question, and says how many it used. The answer comes from those. A marker such as `[S1]` belongs to a source below: open it to read the passage and go to its moment. Some answers end with an exercise and a hidden solution.

- **Save explanation to notes** adds the answer and its links to your thoughts.
- **Cancel** stops waiting. The service may still charge for a question it has already received.
- If your notes don't hold the answer, it says so. Ask something narrower, or add the missing source.

It doesn't search the web or read your whole library for each answer, and a source shows where a claim came from, not that it is right. Answers are kept on your computer and are part of a full backup.

## 8. Practice and review

Choose **Enable review queue** in **Ask & review**. Lectrail makes a card from each section of your notes. Explain the idea in your own words, then reveal the section and rate yourself:

| Rating | When it comes back |
| --- | --- |
| Again | In about 10 minutes |
| Hard | In 1 day |
| Good | After at least 1 day, then about 2.2 times the last interval |
| Easy | After at least 4 days, then about 3 times the last interval |

![A review card that asks you to explain an idea before you see the answer](images/guide/en-review.png)

You can add questions of your own. The library's subject and learning-path filters apply here too. **Pause review queue** hides the cards and keeps their history. Lectrail sends no reminders: the cards wait until you open it.

If you would rather review in Obsidian or Anki, see **Flashcards** in section 11.

## 9. Read, edit and recover notes

A click on a time moves the lecture's own player there. If the lecture isn't open, it opens. A link you follow from Obsidian opens the lesson and starts at that moment. Away from YouTube, Lectrail has to be active in the lecture's tab for that.

![Two sections of a note, with a screenshot and the lecture's code](images/guide/en-note-section.png)

**Copy** on a section copies it as Markdown, with its heading and time. **Code only** shows just the code of each section. Choose it again for the whole note.

Notes can hold lists, tables, links, code and mathematics (`$x^2$`, or `$$x^2$$` on a line of its own). HTML shows as text.

### Edit

**Edit notes** puts an **Edit** button on the summary and on each section. You edit one part at a time, while recording goes on. New material goes to a new section in the meantime.

**Save section** saves that part, and **Cancel** leaves it as it was. From then on the section is yours: no AI update rewrites it, and it keeps its time and sources. If an update was being written when you saved, it waits in Activity under **Review saved response**. If the window closes while a section is open, that section takes new notes again after 2 minutes.

### When an update needs you

If a task fails or waits for you, a banner on Notes says what happened. **Retry** runs the failed tasks again, **Review** opens the saved update, and **Show in Activity** lists every task.

A saved update shows its summary, sections and pictures before anything changes. **Merge reviewed update** adds it and keeps your corrections. If the notes changed again while you were reading, close it and open it once more. New notes keep arriving meanwhile.

### Redraft

**Redraft notes** writes a lecture's notes again from its saved captions and screenshots. You don't need the video. It is good for trying another mode, service or language on the same lecture.

![Redraft notes: the mode, the service, and what it will cost](images/guide/en-redraft.png)

The dialog shows the estimated cost first, and sends nothing until you confirm. The earlier notes stay in **Note history**. Sections you edited and **My notes** stay as they are.

### History and trash

**Your journey → Note history** lists the earlier versions of a lesson's notes. Restoring one adds a new version and deletes nothing. Lectrail keeps the last 30 automatic versions and 100 of your own edits for each lesson.

**Course & export → Move lesson to trash** takes a lesson out of search, questions and reviews. **Your journey → Backup & storage → Trash** restores it, or deletes it for good with **Delete permanently** or **Empty trash**. Both ask first. Deleting erases the lesson's notes, screenshots, transcript, cards and versions from this browser. Its files in Obsidian stay, and so does your AI usage history.

## 10. Import PDFs, articles and local video

Choose **Add source**, name the collection or course, and pick what to add.

- **PDF.** Lectrail reads the text on your computer and keeps the page numbers and the file. A scanned PDF needs OCR first. Diagrams, equations and text inside pictures may be missing, so keep the original at hand.
- **Text, Markdown or HTML.** The text is split into passages. Scripts and menus are left out.
- **The article in front of you.** Open it, click Lectrail's toolbar icon, then choose **Import the connected article**. Read through the result: a complicated page can bring in text you don't want, or leave some out.
- **Local video.** The file is copied into the browser and opens in Lectrail's own player. Play it and start learning as with any lecture. MP4 with H.264 and WebM work.

With AI notes on, choose **Update notes now** to have notes written for a document. With Note mode Off, you can still search it and write your own.

A file can be up to 150 MB, or 10 MB for text and HTML. Imported files are part of your backups and take space in the browser.

### Other video sites

YouTube, Udemy, Coursera and LinkedIn Learning are read in full: course, sections, lecture numbers and captions. You can switch any of them off under **Preferences → Capture and platform settings → Platforms**.

On another site with a standard video player, open the page and click Lectrail's icon. You may have to name the course yourself. If the player comes from another address, choose **Allow this player domain** in Preferences. The page's address tells its lessons apart; a time in it (`t=90`) or a campaign tag (`utm_source`) doesn't make a new lesson.

## 11. Save into Obsidian

Choose **Connect vault** and pick your vault's folder: the one that has the vault's own name, not one above or inside it. When Chrome asks for access, choose **Allow on every visit**, or it will ask again after each restart. Chrome doesn't allow system folders, such as your home folder, so keep the vault inside Documents or iCloud Drive.

If the folder doesn't look like an Obsidian vault, a line in the window says so. Your notes are saved there all the same, but **Open in Obsidian** may not find them. Choose **Change vault** to pick another folder. Notes already saved stay in the first one: open a lecture and choose **Save to vault** to write it in the new one.

```text
Courses/
  Computer science/              the subject, or Unsorted
    Algorithms, step by step/
      _Course.md                 the outline and your progress
      02 Searching/
        01 Binary search.md
        02 Search in two dimensions.md
      _attachments/              screenshots, snips and transcripts
      _notebook/                 one Gemini Notebook source per section
        02 Searching.md
      _flashcards/               one deck per section, if you turn them on
        02 Searching.md
```

Sections and lectures carry the platform's own numbers, with two digits. A YouTube playlist is section 01, in playlist order. A single video is `01 Lectures/01 <title>.md`. LinkedIn Learning's introduction is section 00.

With **Save generated notes to the vault** on, a note is saved as it grows. **Save to vault** saves it at once, without pausing a recording. Until you connect a vault, notes wait on this device, and connecting one saves them.

### Inside a lecture's note

1. The frontmatter: course, category, platform, section, lecture, address, duration, tags, a **status** and the caption coverage, followed by your learning path, concepts and checkmarks. Dataview can query all of it.
2. **Summary**.
3. **Key ideas**, one heading per section with its time, which links to the moment. Code and screenshots stand beside the point they show, and each picture has a line with its time and a description. Pictures are embedded by file name, so they still show if you move the note.
4. **Code**, when the lecture has at least two files or snippets: the final version of each.
5. **My screenshots**, only with Note mode Off.
6. **Key terms**, **Review questions** and **Needs verification**, when they hold something.
7. **Related**: links to up to five notes about the same things, from this course or another. Lectrail picks them on your computer from headings, key terms and tags. A lecture with a `#` in its name is named without a link, here and in `_Course.md`, because Obsidian can't follow a link to it. In `_Course.md`, so is every lecture of a section with a `#` in its name.
8. **My notes**, always last.

**status** is `draft` while Lectrail may still add something, and `final` once you have left the lecture and everything it recorded is in the notes. Record it again, and it is a draft until you leave it again.

**Add an Evidence line to each note section**, in Preferences, lists the captions and screenshots under each section. It is off by default.

### Edit in Obsidian

**My notes** goes both ways. What you write between its two markers, `lectrail:personal:start` and `lectrail:personal:end`, comes back into Lectrail the next time the note is saved, so leave the markers where they are.

If you change another part of the note, or the same part of **My notes** in both places, Lectrail doesn't overwrite your file. It keeps yours and writes its own version beside it. It doesn't watch the vault between saves.

If Chrome stops letting Lectrail write to the folder, a **Reconnect vault** banner shows how many notes are waiting. Choose it and allow access, and they are saved.

### Names and folders

Three patterns under **Preferences → Files and export settings** decide the names, inside a root folder that you can change too:

| Pattern | Default |
| --- | --- |
| Course folder pattern | `{category}/{course}` |
| Section folder pattern | `{sectionNumber} {section}`. Empty puts every note in the course folder |
| Lesson filename pattern | `{lectureInSection} {lesson}` |

They can use these fields:

| Field | What it becomes |
| --- | --- |
| `{category}` | The subject, or `Unsorted` |
| `{course}`, `{lesson}` | The titles |
| `{section}` | The section's name, or `Lectures`. `{module}` is the same, or `Lessons` |
| `{sectionNumber}`, `{lectureInSection}` | Two digits: the section, and the lecture's place in it |
| `{lectureNumber}` | The lecture's number in the whole course, as Udemy shows it |
| `{order}` | The same number with three digits. Without one on the page, the next free number in the course |
| `{platform}`, `{courseId}`, `{lessonId}`, `{subject}`, `{path}` | As they are |

When a name is already taken, the next lecture gets `… (2).md`, then `… (3).md`. Lectrail never overwrites a file it didn't write.

When a lecture's name changes, because you corrected a title, gave the course a subject or changed a pattern, the next save writes the note under its new name. The old file goes if you never edited it. If you did, it stays for you to keep or delete.

### The course page

`_Course.md` is the course at a glance: its platform, category and learning path, how many lectures you have noted, and every section with its lectures. A lecture with notes is a link that says `draft` or `final`. One without is only named.

Lectrail learns the outline from the course's pages as you visit them: Udemy's sidebar, a Coursera module, LinkedIn Learning's chapters or a YouTube playlist. It can also take an outline you import. It writes the page again on every save, so put your own words in the lecture notes, not here. Two different courses with the same title get a folder each.

### Gemini Notebook sources

Each save also writes the section's file in `_notebook/`, on your computer and without AI. It holds the section's lectures in order, as plain Markdown that makes sense away from your vault. A header names the course and the section. A screenshot becomes a sentence, such as "[Image at 7:40: Program.cs with three inline middleware lambdas]", and times stay as text, so an answer in Gemini Notebook leads you back to the video. **My notes** come last in each lecture, marked as yours. Anything inside `%%…%%` is left out. The file holds no pictures. An upload adds them: a section with screenshots goes up as one PDF (section 12).

Gemini Notebook takes up to 1,000,000 bytes or 500,000 words in one source. A longer section is split between two lectures into `02 Searching (part 2).md`.

### Flashcards

Lectrail makes cards from each lecture's key terms and review questions, on your computer and without AI. The back of a question is the section of the notes that answers it best. A question that no section answers is left out.

**For Obsidian,** install the community plugin **Spaced Repetition**, by Stephen Mwangi. Then turn on **Write a flashcard deck for each section to the vault** under **Preferences → Files and export settings**. The deck goes in `_flashcards/`:

```
#flashcards/node-guide/04-middleware

Middleware
?
A function that wraps a **handler**.
Lecture: [[Courses/Programming/Node Guide/04 Middleware/06 Middleware|Middleware]] · 0:10
```

The plugin finds the deck by its tag and writes your schedule into the file. Lectrail keeps that schedule when it writes the deck again, for every card whose question is the same. Don't edit the deck by hand.

**For Anki,** choose **Course & export → Export Anki flashcards**. In Anki 2.1.54 or newer, choose **File → Import**, pick the file, check that the note type is **Basic**, then **Import**. You get one deck per section, with a link to the video on each card. Import a newer file later, and it updates your cards instead of adding them twice.

## 12. Export to Gemini Notebook

Gemini Notebook, formerly NotebookLM, answers questions from sources you give it. A section of a course makes a good source, and there are three ways to get it there.

A section's source holds the notes of its video lectures. The section's readings, quizzes and files aren't part of it, so add those to the notebook yourself if you need them.

### Copy or drag, with nothing to set up

**Course & export → Gemini Notebook** lists every section that has notes.

![The Gemini Notebook part of Course & export, with one section](images/guide/en-gemini-notebook.png)

- **Copy section source** copies the section. In Gemini Notebook, add a source, choose **Copied text** and paste. A very long section is copied one part at a time.
- **Show the _notebook file** shows where the file is in your vault, with **Open in Obsidian** and **Copy path**. Find it in Finder or File Explorer and drag it in.

Wait until a section's lectures are `final`, so you don't have to replace the source.

### Export a whole course or subject

**Course & export → Prepare course export** gathers a course, and **Your journey → Export a subject** gathers a subject across platforms. Look through the lessons and the coverage warnings, then choose a format:

- **Markdown**, with notes, evidence, links and picture descriptions.
- **Printable document**, with the pictures and formulas themselves. Open it in a browser and print it to PDF.

A course export lists what each lesson covers. A subject export lists the lessons added, changed and removed since the last one, so you know which sources to replace. Long exports are split between lessons.

### Set up Gemini Notebook upload (optional)

Lectrail can also upload each finished section by itself, to a notebook named after the course. Google's interface for this is a free preview that takes only a sign-in through a Google Cloud project of your own, so it needs about 10 minutes of setup, once.

**Preferences → Gemini Notebook** ticks off each step as you go.

1. Open [notebook.google.com](https://notebook.google.com) once with the Google account you will use. Take a personal account: the preview refuses Workspace accounts from work or school.
2. In the [Google Cloud console](https://console.cloud.google.com), create a project, for example "Lectrail".
3. In **APIs & Services → Library**, find the **Gemini Notebook API** and choose **Enable**.
4. Set up the consent screen under **Google Auth Platform**. Choose the audience **External**, enter an app name and your email, and leave the publishing status in **Testing**. Under **Audience → Test users**, add your Google account. Under **Data Access**, add the scope `https://www.googleapis.com/auth/notebook`.
5. Under **Clients**, create an OAuth client of type **Web application**. Under **Authorized redirect URIs**, add the address that **Preferences → Gemini Notebook** shows; **Copy** copies it. If you installed Lectrail from a downloaded release, it is `https://ajinmmbiomoebmholhnbgpeeijffjnpb.chromiumapp.org/`, with the slash at the end. Leave the JavaScript origins empty.
6. Copy the client id, which ends in `.apps.googleusercontent.com`, into **OAuth client id** in Lectrail, and choose **Save preferences**. A client id is not a secret.
7. Choose **Connect Google account**, pick your account and allow access. Google may warn that it hasn't verified the app. It is your own app, so choose **Continue**.
8. Choose **Send a test source**. Lectrail adds a short source to a notebook named "Lectrail test" and waits up to 2 minutes for it. **Test passed** means you are done. You can delete that notebook.
9. Turn on **Upload each finished section to Gemini Notebook** and choose **Save preferences**.

Lectrail renews the sign-in by itself while your Google session lasts, and asks you to connect again when it can't. The sign-in stays in this browser until Chrome closes. **Disconnect** forgets it and cancels it at Google.

If a step fails:

| Message | What to do |
| --- | --- |
| "accepts only personal Google accounts" | You signed in with a Workspace account. **Disconnect**, then connect a personal one |
| "has not used Gemini Notebook yet" | Open notebook.google.com once with that account |
| "not turned on in your Google Cloud project" | Enable the Gemini Notebook API (step 3), then wait a few minutes |
| "Error 400: redirect_uri_mismatch" | The address in step 5 isn't the one Lectrail shows |
| Google says access is blocked, or the app isn't verified | Add your account as a test user (step 4) |

### The screenshots in a section

A section whose notes show screenshots goes up as a PDF, with its notes and the screenshots together, each above the line that describes it. You can then ask Gemini Notebook about a detail that is only in a picture, such as a number in a diagram. A section without screenshots goes as text.

The screenshots go to your Google account. To keep them on your computer, turn off **Upload the notes’ screenshots too** in **Preferences → Gemini Notebook** and choose **Save preferences**. Sections then go as text, with each screenshot described in a sentence.

- A section that went up as text stays as it is. Lectrail says how many screenshots it lacks, and **Upload with screenshots** sends it again as a PDF. The text it replaces is then listed under the section, for you to delete in Gemini Notebook.
- A section takes one place in the notebook either way. One with more than 500 screenshots goes up in parts, named "(part 1)", "(part 2)" and on, and each part takes a place. A lecture is never split.
- Screenshots you left out of the notes are not sent.

### How sections go to Gemini Notebook

A section goes up when you start a lecture in a later section, or when the course's last lecture ends. If one of its lectures is still being recorded or written, the section waits for it. An update that failed, or that waits for your review, doesn't hold it back: the section goes up as it is, with that lecture marked "(draft)".

**Upload now** sends a section at once, finished or not.

Each section shows where it stands. Hover over it for the full sentence.

| State | What it means |
| --- | --- |
| Not finished yet | You haven't moved past the section |
| Waiting for notes | You moved on, and a lecture in it is still being written |
| Not uploaded | It is finished but never went up, for example because upload was off |
| Queued, Uploading, Processing | On its way. Sections go one at a time |
| Active | In the notebook, ready to use |
| Update waiting | It changed, and the update goes up soon |
| Changed since upload | It changed. Choose **Upload update** |
| Paused | Your Google sign-in ended. Connect again |
| Failed, Stopped | It didn't get there. Read the reason, then **Retry**. A failed section also shows on **Notes** and in **Your courses** until it is sent |

A lecture that holds its section back says why, with the button for it: **Not left yet**, **Notes being written**, **Needs attention**, **Update to review** or **Not drafted yet**.

While you study, a line under the Notes header shows the open lecture's section, for example "Gemini Notebook: 04 Middleware · Active". Choose it to go to the section.

### When a section changes after its upload

Gemini Notebook can't replace or delete a source for Lectrail. Every update is one more source, and the old one is yours to delete. Lectrail lists the old ones under the section, and never uploads the same notes twice by itself.

To send an **Active** section once more, for example after you deleted its source in Gemini Notebook, choose **Upload again**. It adds a new source and lists the one it replaces, for you to delete.

**Updates after upload**, in Preferences, decides what happens:

- **Ask first**, the default, marks the section **Changed since upload** and waits for **Upload update**.
- **Upload automatically** sends the changes together, once the section has been quiet for 30 minutes or when you start a lecture in another one.

A notebook holds 50 sources on the free plan and 100 to 600 on Google's paid ones. When it is full, delete old sources there and choose **Retry**.

An upload survives a restart: it goes on where it stopped, and doesn't add the same source twice. It uses no AI and none of your AI budget.

## 13. Back up and restore the full library

Chrome holds your library, and removing Lectrail or your Chrome profile deletes it. A backup is a file of your own.

![Backup and storage, with the space your library uses](images/guide/en-backup.png)

1. Open **Your journey → Backup & storage**.
2. Choose **Download full backup**. A recording pauses while the backup is made, and every part is checked before it downloads.
3. Keep all the `.lectrail` files together, somewhere you back up. A large library comes in several parts.

If you have new lessons and your last backup is more than a month old, a line in the library reminds you.

To restore, choose **Verify a backup** and pick a file. Lectrail checks it and changes nothing. Then choose **Restore missing lessons**, and do the same for each part. Restoring only adds what is missing: it never replaces a lesson you have.

A backup holds your lessons with their notes, drafts, transcripts, screenshots and imported files, your subjects, profiles, note history, answers and review cards, waiting tasks, your AI usage history and the record of your uploads. On a new computer the monthly budget therefore goes on from what you have spent, and a section already in Gemini Notebook isn't uploaded again.

It doesn't hold your API keys, your Google sign-in or the access to your vault: set those up again. Restored tasks wait until you choose **Retry**. The search index is built again when you next search by meaning.

Backups are compressed, not encrypted. Keep them where you would keep other private files.

### When space runs out

The same page shows how much space the library uses. **Protect browser storage** asks Chrome not to clear it when the disk is full. At 85% of what Chrome allows, automatic screenshots stop, and captions and notes go on.

**Remove local screenshots already saved to the vault** makes room. It takes only pictures that a finished note shows and that your vault holds an identical copy of, tells you how many and how large they are, and asks first. The window then shows them from the vault. Redrafts, backups and printable exports go without them from then on.

If a picture is lost in both places, the note is still saved. It keeps the picture's time and description, and the status line says how many are missing.

## 14. Usage controls, interruptions and troubleshooting

**Preferences → AI notes → AI usage** shows what each service has cost in this budget period. **Export CSV** saves one row per call. The service's own dashboard has the final word on what you pay.

**Daily AI request limit** stops new requests after that many in a day. Zero means no limit.

The toolbar icon tells you how things stand: **REC** while recording, **CAP** when the budget's cap is reached, and **!** when something needs you. Hover over it for the reason.

**Activity**, at the bottom of the window, lists every task: transcribing, writing, saving and uploading. A passing problem is tried again by itself, and without internet the tasks keep trying for about an hour. **Retry jobs needing attention** runs the others once you have fixed what they ask for. Canceling a note task keeps the captions and stops new notes for that lesson until you choose **Update notes now** or resume it.

### After a restart or a crash

If Chrome quits in the middle of a lecture, the recording goes on with the same note once the lecture's tab is open again. Captions, screenshots, your own notes and waiting updates are all still there, and nothing is collected twice. So are AI tasks and uploads.

After a restart, Chrome lets Lectrail see the picture again only when you click its icon on the lecture's tab. Until then it records captions and says **Screenshots paused**. One click brings them back.

What is lost is the last second or so, sound that wasn't sent for transcription yet, a snip you were drawing, and a redraft that was running. If the video played on while nothing recorded, its captions are still collected.

A lecture you had paused, or whose tab you closed, doesn't start again by itself. Neither does one whose tab stays away for 10 minutes. Open it and choose **Resume recording**.

### On a page without a video

Between lectures you may meet a reading, a quiz or a page that is still loading. Recording waits up to a minute for the next video. If another lecture comes, it gets its own note. After a minute recording pauses, and you choose **Start learning** or **Resume recording** at the next video.

### If something is wrong

| What you see | What to do |
| --- | --- |
| No AI notes | Note mode may be Off, in Preferences or for this course. Check that a key and a credit are saved |
| **CAP** or **!** on the icon | Hover over it, then check the key, credit and cap in **Preferences → AI notes** |
| No captions | Turn on the site's captions, import a VTT or SRT file under **Evidence**, or choose **Transcribe this lecture** |
| Notes stopped | Read the banner on Notes, or look in Activity: the budget, a canceled task, a service error or an update to review |
| A model is no longer offered | The service withdrew it. Lectrail uses another one that costs no more until you choose a new model in **Preferences → AI notes**. If there is none, the tasks wait |
| No new screenshots | Look for a storage warning, a player that isn't fully visible, an ad, a player that blocks screenshots, or a low limit in Preferences |
| **Screenshots paused** after a restart | Click Lectrail's icon on the lecture's tab |
| Notes aren't saved to the vault | Choose **Reconnect vault** in the banner |
| A section isn't in Gemini Notebook | **Course & export → Gemini Notebook** gives the reason, with **Retry** or **Upload now** |
| You deleted a course's notebook in Gemini Notebook | At the course's next upload, Lectrail marks every section that was in it with **Retry**. The first section you send again gets a new notebook, and the others go into it |
| "You already have this video" | You recorded this YouTube video before. **Open that lesson** goes on in the same note, and **Start learning** makes a new lesson |
| Wrong course or lesson name | Pause, choose **Detect lesson again** in **Lesson details**, correct it there and resume |
| An imported PDF has gaps | Run OCR on a scanned PDF and import it again |
| An imported article has gaps | Save the page and import the HTML, or paste its text into a Markdown file |
| Your library is empty after an update | Make sure Chrome loads Lectrail from the same folder as before, or restore a backup |

### Report a problem

**Copy diagnostics**, in Activity, copies versions, settings, counts and recent errors, ready to paste into a report. It holds no keys, names, addresses, captions or notes.

If the problem is with one lecture's capture or notes, **Copy capture report** adds its figures: captions, screenshots, AI calls, and how the notes compare with what was said. **Copy course report** does so for every lesson of the course. Both name the course and its lessons, and neither holds captions, notes, pictures or keys.

## 15. Shortcuts

| Action | Shortcut |
| --- | --- |
| Capture screenshot | Alt+Shift+S |
| Snip a region of the player | Alt+Shift+R |
| Add a timestamp to your thoughts | Alt+Shift+T |
| Go to the library's search | Alt+Shift+F |
| Move between the lesson's views | Arrow keys, on a tab |

On a Mac, use Option for Alt. They work while Lectrail's window or panel is active. The one for a snip works anywhere in Chrome while a lesson records, and you can change it at `chrome://extensions/shortcuts`.

**Focus** hides the library, for reading.

## 16. Before you rely on it

Try one short lecture on each site you use. Compare the notes with the video, follow a few times, look at the screenshots, and open the file in your vault. Then make a backup and verify it.

AI notes can be wrong, and course sites change without warning. Every section links to its moment, so check there before you depend on a point.

The notes are for your own study. Videos, slides and captions belong to the people who made them, so follow the course's terms and don't republish them.

## 17. What’s new

After an update, Lectrail shows one line that links here. Version 1.0.0 is the first release, so everything in this guide is new.

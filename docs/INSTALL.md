# Install Lectrail

You need Chrome 120 or newer, on a computer. Obsidian is optional. Without it, notes stay in Lectrail and you can download them.

## From the Chrome Web Store

1. Open [Lectrail's page in the Chrome Web Store](https://chromewebstore.google.com/detail/lectrail/hdmjjfggpodialbgbphafhhdlbakplno) and choose **Add to Chrome**.
2. Click the puzzle icon in Chrome's toolbar, then the pin beside Lectrail.
3. Open a lecture on YouTube, Udemy, Coursera or LinkedIn Learning and click Lectrail's icon.

Chrome installs updates by itself.

## From a download

1. Download `lectrail-<version>.zip` from the [project's releases](https://github.com/Ahmed-Mabrouck/Lectrail/releases) and extract it. You get a folder named `lectrail`.
2. Move the folder somewhere it can stay. Chrome reads it from there every time it starts.
3. Open `chrome://extensions` and turn on **Developer mode**, at the top right.
4. Choose **Load unpacked** and pick the `lectrail` folder.
5. Pin Lectrail as above.

To update, [back up your library](#back-up-and-move) first. Then replace the files in the same folder with the new ones and choose the reload arrow on Lectrail's card in `chrome://extensions`. Don't choose **Remove**: that deletes your library.

## The first five minutes

The first time you open Lectrail, it shows the steps below. All of them are optional.

![Set up Lectrail: connect a vault, choose an AI service, add a key and a budget, pick a note mode, see a finished note](images/guide/en-setup.png)

### Your vault

Choose your Obsidian vault's folder, and **Allow on every visit** when Chrome asks. With any other answer, Chrome asks again after each restart. Chrome refuses system folders such as your home folder, so the vault has to be inside Documents or iCloud Drive.

### Your AI service

You need an API key from [Claude](https://platform.claude.com/settings/keys) or [OpenAI](https://platform.openai.com/api-keys), and some credit there. A ChatGPT or Claude subscription is something else and doesn't include one. Set a spending limit at the service while you are there.

![Preferences, AI notes: the service, its key, the credit, the cap and the reset day](images/guide/en-ai-settings.png)

In Lectrail, choose the service, paste the key, and choose **Test key**, then **Save key**. Enter how much credit you added and the day of the month your budget starts again. AI notes wait until you have, and pause when the budget's cap is reached.

### Your note mode

**Off** writes no AI notes. **Real-time** writes while you watch, **Hybrid** tidies as it goes, and **Interval** writes every few minutes and costs the least. The bar at the bottom of Preferences shows what an hour of video costs with your choices, before you save them: about 6 cents in Interval and 8 cents in the other two, unless you change something. Interval on Claude was measured. Hybrid, Real-time, OpenAI and Concise notes were not, and a talking head, with few screenshots, costs less. The [usage guide](USAGE-GUIDE.md#what-an-hour-costs) says more.

## If Chrome gets in the way

**"This extension can't read this site."** Open `chrome://extensions`, then **Details** on Lectrail's card, and allow the site under **Site access**.

**The toolbar icon does nothing on another site.** Lectrail opens there only from its window. Choose **Open in a window** first, then click the icon on the lecture's page.

**Chrome warns about developer mode.** That is normal for an extension loaded from a folder.

## Gemini Notebook

You don't have to set anything up to use a section there: **Course & export → Gemini Notebook → Copy section source** copies it, ready to paste. If you want Lectrail to upload finished sections by itself, follow [Set up Gemini Notebook upload](USAGE-GUIDE.md#set-up-gemini-notebook-upload-optional). It takes about 10 minutes, once.

A store install and a download have different addresses for Google's sign-in. Copy the one that **Preferences → Gemini Notebook** shows.

## Back up and move

Your library lives in one Chrome profile.

![Backup and storage: protect the storage, download a full backup, verify one](images/guide/en-backup.png)

**To back up,** open **Your journey → Backup & storage** and choose **Download full backup**. A large library comes in several files. Keep them all.

**To move to another computer,** or from a download to the store's version, back up, install Lectrail in the new place, choose **Verify a backup** and then **Restore missing lessons**. Connect your vault and enter your API key again, because neither is in a backup.

## Uninstall

Removing Lectrail deletes its library: lessons, screenshots, history, settings and keys. The notes in your vault stay.

Back up first. If you connected Google, choose **Disconnect** under **Preferences → Gemini Notebook**, so the access ends at Google too. Then remove Lectrail in `chrome://extensions`.

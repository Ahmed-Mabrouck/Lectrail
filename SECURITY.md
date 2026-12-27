# Security

## Report a vulnerability

On the [project's GitHub page](https://github.com/Ahmed-Mabrouck/Lectrail), choose **Security → Report a vulnerability**. Only the maintainers can read it. Please don't open a public issue, and never include an API key or a sign-in, not even a revoked one.

Say what an attacker could do, how to reproduce it, and which version you used. Fixes go into the newest version.

## What matters most

- A web page, a lecture's captions or an imported file that can run code in Lectrail or read what it stores.
- An API key or a Google sign-in that shows up anywhere outside the browser's extension storage.
- A file written outside the vault folder the user chose.
- Data sent to anyone other than the service the user turned on.

## Known and accepted

Lectrail saves a note exactly as the AI wrote it. A lecture could contain text that talks the AI into adding a web image or an embedded page, and Obsidian would load it when you open the note.

If you use Obsidian plugins that run code found in notes, such as Dataview's JavaScript queries or Templater, switch that off for the folder Lectrail writes to.

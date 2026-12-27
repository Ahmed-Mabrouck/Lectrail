---
course: "Practical Python Projects"
category: "Programming"
platform: "udemy"
section: "01 Lectures"
lecture: "07 Building a command-line habit tracker"
url: "https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview"
duration: "19:59"
tags: ["course/practical-python-projects"]
status: "final"
lesson: "Building a command-line habit tracker"
source: "https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview"
session_id: "lecture-seminar"
learning_path: ""
concepts: []
watched: false
reviewed: false
revision: 0
coverage: 100
seek_needs_lectrail: true
updated: "2026-12-02T10:00:00.000Z"
---

# Building a command-line habit tracker

## Summary

The project is a terminal habit tracker with three commands, JSON storage and a tested streak. A `Habit` dataclass holds a name and a list of ISO date strings. `argparse` subparsers define the `add`, `done` and `list` commands. `format_habit` builds one padded line per habit, and `list` prints it for each habit. The tracker combines a dataclass, ISO date strings, JSON storage, argparse, a tested streak and a console script.

## Key ideas

### What the habit tracker does [\[0:10\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=10)

- The project is a **habit tracker** that runs in the terminal.
- Three commands: `add` a habit, mark it `done`, and `list` the habits.
- All the code lives in one file, `habits.py`.
- Habits are saved in a **JSON file**, so there is no database to set up.
- Only the standard library is used: `json`, `argparse` and `datetime`.
- The **streak** is the number of days in a row the habit was done, and it is what keeps you motivated, so it is tested properly.
- The plan: data model, dates, saving, loading, commands, then the streak, tests and packaging.

![[frame-sem-0021.jpg|Slide listing the three commands and the JSON file]]

[\[0:21\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=21) *Slide listing the three commands and the JSON file*

### A dataclass models one habit [\[1:25\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=85)

- A habit is modeled by a `Habit` class with a `name` and a list of the days it was done.
- The `@dataclass` decorator writes the `__init__` method for us.
- Import `dataclass` and `field` from the `dataclasses` module, then define the class:

```python
from dataclasses import dataclass, field

@dataclass
class Habit:
    name: str
    done: list[str] = field(default_factory=list)
```

- `done` uses `default_factory=list`, so each habit gets its own list.
- The days are stored as strings, because JSON has no date type.

![[frame-sem-0115.jpg|Habit dataclass with a name and a done list]]

[\[1:55\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=115) *Habit dataclass with a name and a done list*

### Dates are stored as ISO strings [\[2:49\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=169)

- `date.today()` from the `datetime` module returns today's date, with no time of day.
- To store a date in JSON it becomes a string with `isoformat()`, like `2026-12-02`.
- `date.fromisoformat()` parses such a string back into a `date`.
- A small helper returns today's date as a string:

```python
from datetime import date

def today_str() -> str:
    return date.today().isoformat()
```

- ISO strings sort in date order, so sorting the text sorts the days.

![[frame-sem-0225.jpg|today_str helper returning today's date as ISO string]]

[\[3:45\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=225) *today_str helper returning today's date as ISO string*

### Saving habits as JSON [\[4:14\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=254)

- `save_habits` writes the habits to disk as JSON using `json.dumps`.
- Each `Habit` is first turned into a dictionary with `asdict`.
- The saving function:

```python
import json
from dataclasses import asdict
from pathlib import Path

def save_habits(path: Path, habits: list[Habit]) -> None:
    data = [asdict(h) for h in habits]
    path.write_text(json.dumps(data, indent=2))
```

- `indent=2` makes the file easy to read.
- A `pathlib.Path` keeps the file handling short: `write_text` opens, writes and closes the file.
- The file holds a list of objects, each with a `name` and a `done` list of date strings.

![[frame-sem-0293.jpg|save_habits converting habits with asdict and writing JSON text]]

[\[4:53\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=293) *save_habits converting habits with asdict and writing JSON text*

### Loading habits and surviving a bad file [\[5:39\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=339)

- `load_habits` reads the JSON file back into a list of `Habit` objects.
- On the first run the file doesn't exist, so `load_habits` returns an empty list instead of raising `FileNotFoundError`.
- Broken JSON makes `json.loads` raise `JSONDecodeError`, which is caught and replaced by a clear message naming the file.
- The `load_habits` function:

```python
def load_habits(path: Path) -> list[Habit]:
    if not path.exists():
        return []
    try:
        data = json.loads(path.read_text())
    except json.JSONDecodeError as err:
        raise SystemExit(f"{path} is not valid JSON: {err}")
    return [Habit(**item) for item in data]
```

- `Habit(**item)` unpacks each dictionary into the fields.
- `SystemExit` prints the message and stops the program cleanly.

![[frame-sem-0408.jpg|load_habits returning an empty list for a missing file]]

[\[6:48\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=408) *load_habits returning an empty list for a missing file*

### argparse subcommands [\[7:04\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=424)

- `argparse` from the standard library parses the command line; a parser with **subparsers** gives one subcommand per action.
- `add` and `done` take a habit name; `list` takes no arguments.
- The parser is built in one function:

```python
import argparse

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="habits")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("add").add_argument("name")
    sub.add_parser("done").add_argument("name")
    sub.add_parser("list")
    return parser
```

- `dest="command"` stores which command was typed, and `required=True` forces the user to pick one.
- `argparse` also writes a help message for free: `-h` lists the commands.
- A missing name is reported as an error by `argparse`.

![[frame-sem-0464.jpg|build_parser defining add, done and list subcommands]]

[\[7:44\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=464) *build_parser defining add, done and list subcommands*

### Help text for each subcommand [\[8:29\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=509)

- Each subparser can take its own `help` text, which `-h` shows next to the command.
- `argparse` writes a help message for free.
- With `help` text on each subparser, the command list explains itself.

### Wiring the add and done commands [\[8:54\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=534)

- A `main` function loads the habits, runs the chosen command, then saves them.
- `add` appends a new `Habit` unless the name already exists.
- `done` finds the habit by name and appends today's date string to its `done` list.
- A day is added only once, so running `done` twice on the same day changes nothing.
- `main` with the `add` and `done` branches:

```python
def main(argv=None) -> None:
    args = build_parser().parse_args(argv)
    path = Path("habits.json")
    habits = load_habits(path)
    if args.command == "add":
        if all(h.name != args.name for h in habits):
            habits.append(Habit(args.name))
    elif args.command == "done":
        for h in habits:
            if h.name == args.name and today_str() not in h.done:
                h.done.append(today_str())
    save_habits(path, habits)
```

- The `list` command comes after the output formatting.

![[frame-sem-0602.jpg|main with add and done branches]]

[\[10:02\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=602) *main with add and done branches*

### Counting a streak [\[10:19\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=619)

- The **streak** is the number of consecutive days ending today that the habit was done; if it was done yesterday but not yet today, the streak is still alive.
- `streak(done, today)` takes the list of date strings and today's date and returns an integer.
- The idea: turn the strings into a set of dates, then step back one day at a time from today.
- The streak function:

```python
from datetime import date, timedelta

def streak(done: list[str], today: date) -> int:
    days = {date.fromisoformat(d) for d in done}
    day = today if today in days else today - timedelta(days=1)
    count = 0
    while day in days:
        count += 1
        day -= timedelta(days=1)
    return count
```

- The loop counts while the day is in the set, stepping back one day with `timedelta(days=1)`.
- If neither today nor yesterday is done, the streak is `0`.

![[frame-sem-0675.jpg|streak function counting back through a set of dates]]

[\[11:15\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=675) *streak function counting back through a set of dates*

### Streaks across midnight and time zones [\[11:44\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=704)

- Edge case: the clock passing **midnight**.
- Two completions ten minutes apart can land on two different dates.
- The streak counts calendar days, not hours, so a `date` is stored and not a `datetime`.
- Time zones make it worse: the same moment is a different day in different places.
- `date.today()` uses the computer's clock, so the day matches the place where the user is.
- Traveling can skip or repeat a day, and this tool does not handle that.

![[frame-sem-0709.jpg|Timeline: two completions ten minutes apart across midnight, two dates]]

[\[11:49\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=709) *Timeline: two completions ten minutes apart across midnight, two dates*

### Formatting the list output [\[13:09\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=789)

- `list` prints one line per habit with the name, the streak and a check mark if it was done today.
- `format_habit` builds one line:

```python
def format_habit(habit: Habit, today: date) -> str:
    count = streak(habit.done, today)
    mark = "x" if today.isoformat() in habit.done else " "
    return f"[{mark}] {habit.name:<12} {count} day streak"
```

- `{habit.name:<12}` pads the name to twelve characters so the columns line up.
- In `main`, a `list` branch prints `format_habit` for each habit:

```python
    elif args.command == "list":
        for h in habits:
            print(format_habit(h, date.today()))
```

- `today` is passed in rather than calling `date.today()` inside the function.

![[frame-sem-0828.jpg|format_habit building one line with name, mark and streak]]

[\[13:48\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=828) *format_habit building one line with name, mark and streak*

### Testing the streak with pytest [\[14:34\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=874)

- `streak` is tested with **pytest** because it is easy to get wrong.
- Tests go in `test_habits.py`, and pytest runs functions whose names start with `test_`.
- Each test is a plain function with an `assert`; a fixed `today` keeps tests independent of the clock.
- Three tests cover a run, a missing today, and a gap:

```python
from datetime import date
from habits import streak

TODAY = date(2026, 3, 1)

def test_three_day_run():
    assert streak(["2026-02-27", "2026-02-28", "2026-03-01"], TODAY) == 3

def test_missing_today_keeps_streak():
    assert streak(["2026-02-27", "2026-02-28"], TODAY) == 2

def test_gap_resets_streak():
    assert streak(["2026-02-25", "2026-03-01"], TODAY) == 1
```

- The three cases: a three-day run gives `3`, a missing today still gives `2`, and a gap resets the count to `1`.
- Running `pytest` in the terminal reports `3 passed`; a failing test shows which `assert` broke.

![[frame-sem-0919.jpg|Three pytest tests for the streak function]]

[\[15:19\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=919) *Three pytest tests for the streak function*

### Running the tool [\[16:04\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=964)

- `python habits.py add read` creates the habit `read`.
- `python habits.py list` shows `read` with a streak of `0`.
- `python habits.py done read` marks it done today, and `list` then shows `[x] read` with a one day streak.
- A second habit, `stretch`, starts with a streak of `0`.
- Running `done read` again changes nothing: the streak stays at one.
- `habits.json` holds both habits, each with its `done` list of dates.
- A file broken by hand gives the clear message naming the file.

![[frame-sem-0998.jpg|Terminal listing read with a check mark and a one day streak]]

[\[16:38\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=998) *Terminal listing read with a check mark and a one day streak*

### Packaging with a console script [\[17:24\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=1044)

- Typing `python habits.py` every time is clumsy; a **console script** installs a short command, `habits`.
- A `pyproject.toml` file describes the project and its entry point.
- The `pyproject.toml`:

```toml
[project]
name = "habits"
version = "0.1.0"

[project.scripts]
habits = "habits:main"
```

- The `[project.scripts]` table maps the command name to a function: `habits:main` means module `habits`, function `main`.
- After `pip install -e .` in editable mode, `habits list` works directly in the terminal.
- `main` takes an optional `argv`, so it can be called with a list of arguments.

![[frame-sem-1078.jpg|pyproject.toml mapping the habits command to habits:main]]

[\[17:58\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=1078) *pyproject.toml mapping the habits command to habits:main*

### Recap [\[18:54\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=1134)

- A habit is modeled with a `Habit` dataclass.
- Dates are stored as ISO strings because JSON has no date type.
- Habits are saved and loaded as JSON through a temporary file, handling a missing or broken file.
- `argparse` subcommands provide `add`, `done` and `list`.
- The streak counts days in a row, using `date` and not `datetime`.
- The streak is tested with `pytest`, and the tool is packaged with a console script.
- Next steps: a command to delete a habit, or a weekly summary.

![[frame-sem-1139.jpg|Recap slide listing the pieces of the habit tracker]]

[\[18:59\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=1139) *Recap slide listing the pieces of the habit tracker*

## Code

**A dataclass models one habit** [\[1:25\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=85)

```python
from dataclasses import dataclass, field

@dataclass
class Habit:
    name: str
    done: list[str] = field(default_factory=list)
```

**Dates are stored as ISO strings** [\[2:49\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=169)

```python
from datetime import date

def today_str() -> str:
    return date.today().isoformat()
```

**Saving habits as JSON** [\[4:14\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=254)

```python
import json
from dataclasses import asdict
from pathlib import Path

def save_habits(path: Path, habits: list[Habit]) -> None:
    data = [asdict(h) for h in habits]
    path.write_text(json.dumps(data, indent=2))
```

**Loading habits and surviving a bad file** [\[5:39\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=339)

```python
def load_habits(path: Path) -> list[Habit]:
    if not path.exists():
        return []
    try:
        data = json.loads(path.read_text())
    except json.JSONDecodeError as err:
        raise SystemExit(f"{path} is not valid JSON: {err}")
    return [Habit(**item) for item in data]
```

**argparse subcommands** [\[7:04\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=424)

```python
import argparse

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="habits")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("add").add_argument("name")
    sub.add_parser("done").add_argument("name")
    sub.add_parser("list")
    return parser
```

**Wiring the add and done commands** [\[8:54\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=534)

```python
def main(argv=None) -> None:
    args = build_parser().parse_args(argv)
    path = Path("habits.json")
    habits = load_habits(path)
    if args.command == "add":
        if all(h.name != args.name for h in habits):
            habits.append(Habit(args.name))
    elif args.command == "done":
        for h in habits:
            if h.name == args.name and today_str() not in h.done:
                h.done.append(today_str())
    save_habits(path, habits)
```

**Counting a streak** [\[10:19\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=619)

```python
from datetime import date, timedelta

def streak(done: list[str], today: date) -> int:
    days = {date.fromisoformat(d) for d in done}
    day = today if today in days else today - timedelta(days=1)
    count = 0
    while day in days:
        count += 1
        day -= timedelta(days=1)
    return count
```

**Formatting the list output** [\[13:09\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=789)

```python
def format_habit(habit: Habit, today: date) -> str:
    count = streak(habit.done, today)
    mark = "x" if today.isoformat() in habit.done else " "
    return f"[{mark}] {habit.name:<12} {count} day streak"
```

**Formatting the list output** [\[13:09\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=789)

```python
    elif args.command == "list":
        for h in habits:
            print(format_habit(h, date.today()))
```

**Testing the streak with pytest** [\[14:34\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=874)

```python
from datetime import date
from habits import streak

TODAY = date(2026, 3, 1)

def test_three_day_run():
    assert streak(["2026-02-27", "2026-02-28", "2026-03-01"], TODAY) == 3

def test_missing_today_keeps_streak():
    assert streak(["2026-02-27", "2026-02-28"], TODAY) == 2

def test_gap_resets_streak():
    assert streak(["2026-02-25", "2026-03-01"], TODAY) == 1
```

**`pyproject.toml`** [\[17:24\]](https://www.udemy.com/course/practical-python-projects/learn/lecture/52000007#overview?lt=1044)

```toml
[project]
name = "habits"
version = "0.1.0"

[project.scripts]
habits = "habits:main"
```

## Review questions

1. Why does `done` use `default_factory=list` instead of a plain empty list as its default?
2. Why do ISO date strings help when counting streaks?
3. How does `asdict` help `save_habits`, and what does the saved file look like?
4. What are the two failures `load_habits` must handle, and what does it do for each?
5. What do `dest="command"` and `required=True` each do in the parser?
6. Where does the text that `habits -h` shows for each command come from?
7. Why does running `done` twice on the same day leave the streak unchanged?
8. Why does `streak` start from yesterday when today isn't in the set?

## My notes

<!-- lectrail:personal:start -->

<!-- lectrail:personal:end -->

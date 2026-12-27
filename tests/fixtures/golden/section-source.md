# Python for Data Work — 01 Getting Started

Study notes on one section of an online course, written by Lectrail for Gemini Notebook.

- **Course:** Python for Data Work
- **Platform:** Udemy
- **Category:** Programming
- **Learning path:** Data analysis
- **Section:** 01 Getting Started
- **Lectures:**
  - 01 Welcome and course overview
  - 02 Create your sandbox account
  - 03 Counting words with dictionaries (draft)

Times in square brackets, like [7:40], are moments in that lecture's video. Images are described in words in square brackets. Text under "My notes" is the learner's own, not the lecture's. A lecture marked (draft) may still get more notes.

## 01 Welcome and course overview

### Summary

This opening lecture introduces Python for Data Work, a hands-on course for learners who know basic Python and want to turn messy data into answers. Over six sections (setup, text cleaning, dictionaries and counting, CSV files, pandas and a final project) you build a reusable data-cleaning toolkit that reads CSV files, cleans text, counts and groups values, and plots the results. The course uses Python 3.12 with VS Code and expects you to code along.

### Key ideas

#### Who the course is for [0:09]

- **Prerequisites:** basic Python: variables, loops and functions.
- **Goal:** handle a messy spreadsheet and get answers from it with confidence.
- **Approach:** practical rather than theoretical. Every section ends with working code you can reuse.

#### What you'll build: a data-cleaning toolkit [0:25]

A small set of reusable functions that:

1. read a CSV file,
2. fix the messy text in it,
3. count and group the values,
4. plot the result.

#### How the course is organised [0:36]

Six sections:

1. **Setup**: getting Python and an editor ready.
2. **Strings and text cleaning**
3. **Dictionaries and counting**
4. **CSV files**
5. **pandas**
6. **Final project**

[Image at 0:44: Course map: the six sections]

What each section brings:

- **Strings and text cleaning**: almost every data set has messy text.
- **Dictionaries and counting**: where the toolkit really starts.
- **CSV files**: reading and writing them with the standard library's `csv` module.
- **Final project**: everything put together.

#### Tools and versions [1:10]

- **Python 3.12** is used throughout; any recent Python 3 works.
- On versions **older than 3.10**, a couple of examples won't run as shown.
- **Editor:** VS Code. **Jupyter** is optional; both are shown.

#### How to study this course [1:26]

- **Code along** rather than just watching: pause, type the code yourself, and break it on purpose to see what the errors look like.
- Each section ends with a **short exercise**. Solutions are in the resources of that section's last lecture.
- When stuck, ask in the course **Q&A**.

## 02 Create your sandbox account

### Summary

Running the course exercises needs a free sandbox account. With an account, sign in with your email; without one, create an account, choose who it is for and enter your name.

### Key ideas

#### Creating a sandbox account [0:03]

- **Already have an account:** on the sign-in page, enter your email and press **Continue**.
- **No account yet:** choose **Create account**, below the Continue button.
- Choose who the account is for: **For myself**, **For a class I teach** or **For my company's team**.
- Enter your details, starting with your name: **First name** and an optional **Last name**, then **Next**.
- The account is **free**, and you need one to run the course exercises.

[Image at 0:18: Account type choice: myself, a class I teach, or my company's team]

### My notes

_The learner's own words, not from the lecture._

Use the free sandbox, not a work account.
> **Tip:** Before section 2
> Sign in once.

## 03 Counting words with dictionaries (draft)

### Summary

Counting how often each word appears in a text is a core data-cleaning pattern, and a dictionary is the natural tool for it. The lecture builds it three ways: a plain dict with an `if`/`else`, the `counts.get(word, 0) + 1` idiom that avoids a `KeyError`, and `collections.Counter`, which counts in one call and adds `most_common`. Before counting real text, lowercase it and extract the words with `re.findall(r"[a-z]+", ...)` so capitals and punctuation don't split the counts. `sorted` with a `key` function gives custom orders, such as by count with alphabetical tie-breaks.

### Key ideas

#### Why count words with a dictionary [0:00]

Counting how often each word appears in a text is the pattern behind word clouds, log analysis and a lot of data cleaning. A **dictionary** is the natural tool for the job.

#### Splitting text into words [0:14]

Start with a short, clean string (lowercase, no punctuation) so the result can be checked by eye:

```python
text = "the cat sat on the mat the cat slept"
words = text.split()
```

`str.split()` with no arguments splits on any whitespace, so `words` is a list: `['the', 'cat', 'sat', 'on', 'the', 'mat', ...]`.

#### Counting with a plain dictionary [0:36]

Make an empty dict and loop over the words, checking whether each word is already a key:

```python
counts = {}
for word in words:
    if word in counts:
        counts[word] += 1
    else:
        counts[word] = 1

print(counts)
```

If a word is already a key, add one to its count; otherwise set its count to 1. Running it prints:

```text
{'the': 3, 'cat': 2, 'sat': 1, 'on': 1, 'mat': 1, 'slept': 1}
```

The keys come out in the order each word first appeared: dictionaries keep **insertion order**, so you can rely on it.

[Image at 0:42: Code: splitting the text and counting with a plain dictionary]

#### Shorter counting with `dict.get` [1:10]

`counts.get(word, 0)` returns the word's current count, or `0` if the word isn't a key yet. That turns the loop body into one line, the idiom you'll see everywhere:

```python
counts = {}
for word in words:
    counts[word] = counts.get(word, 0) + 1
```

Same result, no `if`, and no error for a new word.

[Image at 1:28: Code: counting with counts.get(word, 0)]

**Why not just `counts[word] += 1`?** On a key that doesn't exist yet it raises a `KeyError`, so the very first word fails:

```text
    counts[word] += 1
KeyError: 'the'
```

#### Counting in one call with `collections.Counter` [1:51]

Counting is common enough that the standard library has a tool for it (note the capital C):

```python
from collections import Counter

counts = Counter(words)
print(counts.most_common(2))
```

- `Counter(words)` counts the whole list in one call, with no loop.
- A `Counter` is a dictionary underneath, so everything you know about dicts still works.
- `counts.most_common(2)` prints `[('the', 3), ('cat', 2)]`.
- `most_common(n)` returns the `n` most frequent words with their counts, as a list of tuples.
- `most_common()` with no argument returns every word, from most to least common.

[Image at 2:14: Code: Counter and most_common(2), with its output]

#### Why real text needs cleaning first [2:29]

Real text has capitals and punctuation. Counting it as it is:

```python
text = "The cat sat on the mat. The cat slept!"
print(Counter(text.split()))
```

```text
Counter({'The': 2, 'cat': 2, 'sat': 1, 'on': 1, 'the': 1, 'mat.': 1, 'slept!': 1})
```

- `The` and `the` are counted as different words.
- `mat.` (with its full stop) is a different key from `mat`.

#### Normalising: lowercase, then extract the words [2:52]

Two steps before counting:

1. **Lowercase** everything with `text.lower()`.
2. **Extract only the words** with a regular expression.

`re.findall` with the pattern `[a-z]+` finds runs of letters and drops everything else:

```python
import re
from collections import Counter

text = "The cat sat on the mat. The cat slept!"
words = re.findall(r"[a-z]+", text.lower())
counts = Counter(words)
print(counts)
```

```text
Counter({'the': 3, 'cat': 2, 'sat': 1, 'on': 1, 'mat': 1, 'slept': 1})
```

The counts now match the clean example.

[Image at 3:15: Code: lowercasing and re.findall before Counter, with its output]

**Limits of `[a-z]+`:** it matches only the letters a to z.
- `don't` is split into `don` and `t`. For English text with apostrophes, add the apostrophe inside the brackets.
- Accented words lose letters: `café` becomes `caf`.

#### Custom sort orders with `sorted` [3:44]

For an order other than `most_common`, sort the dictionary's items yourself.

```python
by_count = sorted(counts.items(), key=lambda pair: pair[1], reverse=True)
```

- `counts.items()` gives `(word, count)` pairs.
- `key=lambda pair: pair[1]` makes `sorted` compare the counts, at index 1.
- `reverse=True` puts the biggest counts first.

To break ties alphabetically, sort by a tuple: the negated count, then the word. No `reverse` is needed:

```python
by_count = sorted(counts.items(), key=lambda pair: (-pair[1], pair[0]))
```

[Image at 4:15: Code: sorting by count, with ties broken alphabetically]

#### Choosing an approach [4:18]

- **Plain dict with `get`:** works anywhere and shows exactly what's happening.
- **`Counter`:** the same in one line, plus `most_common`.
- Either way, **clean the text first**, or capital letters and full stops become separate words.

**Exercise:** count the words in a real book chapter and find the ten most common.

### Review questions

1. What does `text.split()` with no arguments return, and where does it split the text?
2. What does `counts.get(word, 0)` return for a word that isn't in the dictionary yet, and why does that make the `if` unnecessary?
3. What does `re.findall(r"[a-z]+", "Don't stop!".lower())` return, and why?

### Needs verification

- Insertion order is described as guaranteed since Python 3.6. The language guarantees it from Python 3.7; in 3.6 it was a CPython implementation detail.

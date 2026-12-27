---
course: "Python for Data Work"
category: "Programming"
platform: "udemy"
section: "01 Lectures"
lecture: "14 Counting words with dictionaries"
url: "https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview"
duration: "4:45"
tags: ["course/python-for-data-work"]
status: "final"
lesson: "Counting words with dictionaries"
source: "https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview"
session_id: "lecture-dicts"
learning_path: ""
concepts: []
watched: false
reviewed: false
revision: 0
coverage: 100
seek_needs_lectrail: true
updated: "2026-11-30T10:30:00.000Z"
---

# Counting words with dictionaries

## Summary

Counting how often each word appears in a text is a core data-cleaning pattern, and a dictionary is the natural tool for it. The lecture builds it three ways: a plain dict with an `if`/`else`, the `counts.get(word, 0) + 1` idiom that avoids a `KeyError`, and `collections.Counter`, which counts in one call and adds `most_common`. Before counting real text, lowercase it and extract the words with `re.findall(r"[a-z]+", ...)` so capitals and punctuation don't split the counts. `sorted` with a `key` function gives custom orders, such as by count with alphabetical tie-breaks.

## Key ideas

### Why count words with a dictionary [\[0:00\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=0)

Counting how often each word appears in a text is the pattern behind word clouds, log analysis and a lot of data cleaning. A **dictionary** is the natural tool for the job.

### Splitting text into words [\[0:14\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=14)

Start with a short, clean string (lowercase, no punctuation) so the result can be checked by eye:

```python
text = "the cat sat on the mat the cat slept"
words = text.split()
```

`str.split()` with no arguments splits on any whitespace, so `words` is a list: `['the', 'cat', 'sat', 'on', 'the', 'mat', ...]`.

### Counting with a plain dictionary [\[0:36\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=36)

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

![[frame-dict-042.jpg|Code: splitting the text and counting with a plain dictionary]]

[\[0:42\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=42) *Code: splitting the text and counting with a plain dictionary*

### Shorter counting with `dict.get` [\[1:10\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=70)

`counts.get(word, 0)` returns the word's current count, or `0` if the word isn't a key yet. That turns the loop body into one line, the idiom you'll see everywhere:

```python
counts = {}
for word in words:
    counts[word] = counts.get(word, 0) + 1
```

Same result, no `if`, and no error for a new word.

![[frame-dict-088.jpg|Code: counting with counts.get(word, 0)]]

[\[1:28\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=88) *Code: counting with counts.get(word, 0)*

**Why not just `counts[word] += 1`?** On a key that doesn't exist yet it raises a `KeyError`, so the very first word fails:

```text
    counts[word] += 1
KeyError: 'the'
```

### Counting in one call with `collections.Counter` [\[1:51\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=111)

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

![[frame-dict-134.jpg|Code: Counter and most_common(2), with its output]]

[\[2:14\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=134) *Code: Counter and most_common(2), with its output*

### Why real text needs cleaning first [\[2:29\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=149)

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

### Normalising: lowercase, then extract the words [\[2:52\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=172)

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

![[frame-dict-195.jpg|Code: lowercasing and re.findall before Counter, with its output]]

[\[3:15\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=195) *Code: lowercasing and re.findall before Counter, with its output*

**Limits of `[a-z]+`:** it matches only the letters a to z.
- `don't` is split into `don` and `t`. For English text with apostrophes, add the apostrophe inside the brackets.
- Accented words lose letters: `café` becomes `caf`.

### Custom sort orders with `sorted` [\[3:44\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=224)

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

![[frame-dict-255.jpg|Code: sorting by count, with ties broken alphabetically]]

[\[4:15\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=255) *Code: sorting by count, with ties broken alphabetically*

### Choosing an approach [\[4:18\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=258)

- **Plain dict with `get`:** works anywhere and shows exactly what's happening.
- **`Counter`:** the same in one line, plus `most_common`.
- Either way, **clean the text first**, or capital letters and full stops become separate words.

**Exercise:** count the words in a real book chapter and find the ten most common.

## Code

**Splitting text into words** [\[0:14\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=14)

```python
text = "the cat sat on the mat the cat slept"
words = text.split()
```

**Shorter counting with `dict.get`** [\[1:10\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=70) · final of 2 versions

```python
counts = {}
for word in words:
    counts[word] = counts.get(word, 0) + 1
```

**Why real text needs cleaning first** [\[2:29\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=149)

```python
text = "The cat sat on the mat. The cat slept!"
print(Counter(text.split()))
```

**Normalising: lowercase, then extract the words** [\[2:52\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=172) · final of 2 versions

```python
import re
from collections import Counter

text = "The cat sat on the mat. The cat slept!"
words = re.findall(r"[a-z]+", text.lower())
counts = Counter(words)
print(counts)
```

**Custom sort orders with `sorted`** [\[3:44\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=224)

```python
by_count = sorted(counts.items(), key=lambda pair: pair[1], reverse=True)
```

**Custom sort orders with `sorted`** [\[3:44\]](https://www.udemy.com/course/python-for-data-work/learn/lecture/41000014#overview?lt=224)

```python
by_count = sorted(counts.items(), key=lambda pair: (-pair[1], pair[0]))
```

## Review questions

1. What does `text.split()` with no arguments return, and where does it split the text?
2. What does `counts.get(word, 0)` return for a word that isn't in the dictionary yet, and why does that make the `if` unnecessary?
3. What does `re.findall(r"[a-z]+", "Don't stop!".lower())` return, and why?

## Needs verification

- Insertion order is described as guaranteed since Python 3.6. The language guarantees it from Python 3.7; in 3.6 it was a CPython implementation detail.

## My notes

<!-- lectrail:personal:start -->

<!-- lectrail:personal:end -->

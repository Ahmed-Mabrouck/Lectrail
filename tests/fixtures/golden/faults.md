---
course: "Background Jobs in Practice"
category: "Programming"
platform: "udemy"
section: "01 Lectures"
lecture: "21 Retries and dead-letter queues"
url: "https://www.udemy.com/course/background-jobs-in-practice/learn/lecture/41000021#overview"
duration: "5:15"
tags: ["course/background-jobs-in-practice"]
status: "final"
lesson: "Retries and dead-letter queues"
source: "https://www.udemy.com/course/background-jobs-in-practice/learn/lecture/41000021#overview"
session_id: "lecture-faults"
learning_path: ""
concepts: []
watched: false
reviewed: false
revision: 0
coverage: 100
seek_needs_lectrail: true
updated: "2026-11-30T14:00:00.000Z"
---

# Retries and dead-letter queues

## Summary

Failed background jobs are retried after a growing, randomised wait, and jobs that can never succeed go to a dead-letter queue. Jobs must be idempotent, because a retry can run them twice.

## Key ideas

### Retries and fixed delays [\[0:00\]](https://www.udemy.com/course/background-jobs-in-practice/learn/lecture/41000021#overview?lt=0)

- A worker's job can fail for reasons outside its control, for example a welcome email whose mail server times out.
- The simplest response is to **retry**: put the same job back on the queue to run again.
- Most queues let you cap the **maximum number of attempts**.
- Don't retry straight away: if the mail server is down, an immediate retry fails again, so wait before each retry.
- The wait is the **delay**, and a fixed delay such as 30 seconds is easy to reason about.
- A fixed delay breaks down when many jobs fail at once.
- If a thousand jobs fail together and share a 30-second delay, they all return together and hit the server at the same moment: a **thundering herd**.

![[frame-faults-012.jpg|A failed job returns to the queue]]

[\[0:12\]](https://www.udemy.com/course/background-jobs-in-practice/learn/lecture/41000021#overview?lt=12) *A failed job returns to the queue*

### Exponential backoff [\[1:45\]](https://www.udemy.com/course/background-jobs-in-practice/learn/lecture/41000021#overview?lt=105)

- The fix is **exponential backoff**: the delay doubles with each attempt, 30, 60, 120, then 240 seconds.
- The formula `delay = base * 2^attempt`.

![[frame-faults-125.jpg|Backoff formula and growing delays]]

[\[2:05\]](https://www.udemy.com/course/background-jobs-in-practice/learn/lecture/41000021#overview?lt=125) *Backoff formula and growing delays*

### Jitter [\[2:15\]](https://www.udemy.com/course/background-jobs-in-practice/learn/lecture/41000021#overview?lt=135)

- **Jitter** is a small random amount added to the delay, so retries from many jobs spread out instead of landing together.
- **Full jitter** picks a delay anywhere between zero and the backoff delay.
- **Partial jitter** adds a few random seconds to the backoff delay.
- Full jitter spreads the load best.
- Jitter keeps a thousand retrying jobs from landing at the same moment.

### Retry only transient errors [\[3:00\]](https://www.udemy.com/course/background-jobs-in-practice/learn/lecture/41000021#overview?lt=180)

- A **timeout** is a transient error and worth retrying.
- A **validation error**, such as a malformed email address, fails every time, so retrying it is wasted work.
- Classify each error as transient or permanent, and retry only the transient ones.
- Permanent failures go straight to a **dead-letter queue**.

![[frame-faults-215.jpg|Queue, worker and dead-letter queue]]

[\[3:35\]](https://www.udemy.com/course/background-jobs-in-practice/learn/lecture/41000021#overview?lt=215) *Queue, worker and dead-letter queue*

### Dead-letter queue [\[3:45\]](https://www.udemy.com/course/background-jobs-in-practice/learn/lecture/41000021#overview?lt=225)

- A **dead-letter queue** is a separate queue for jobs that ran out of attempts or failed permanently.
- Someone reviews it later and decides what to do with each job.
- A job in it keeps its payload and error message, so you can fix the bug and replay it.

### Idempotent jobs [\[4:30\]](https://www.udemy.com/course/background-jobs-in-practice/learn/lecture/41000021#overview?lt=270)

- A retry means a job can run more than once, so the job must be **idempotent**: sending the welcome email twice is a bug.
- Store a flag when the email goes out.
- An **idempotency key**, the job's id, is checked before the work and recorded after it.

## Review questions

1. Why is a validation error never retried?
2. What is an idempotency key and when is it checked?

## My notes

<!-- lectrail:personal:start -->

<!-- lectrail:personal:end -->

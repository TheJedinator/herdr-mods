import random

MAX_DELAY = 30


def backoff(attempt):
    base = min(MAX_DELAY, 2 ** attempt)
    return base * random.uniform(0.5, 1.0)


def run(job, attempts=5, sleep=None):
    for attempt in range(attempts):
        try:
            return job()
        except Exception:
            if attempt == attempts - 1:
                raise
            if sleep:
                sleep(backoff(attempt))

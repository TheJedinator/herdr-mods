def backoff(attempt):
    return 2 ** attempt


def run(job, attempts=5, sleep=None):
    for attempt in range(attempts):
        try:
            return job()
        except Exception:
            if attempt == attempts - 1:
                raise
            if sleep:
                sleep(backoff(attempt))

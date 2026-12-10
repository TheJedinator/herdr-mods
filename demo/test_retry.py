import unittest

from retry import MAX_DELAY, backoff, run


class RetryTest(unittest.TestCase):
    def test_backoff_is_capped(self):
        self.assertLessEqual(backoff(20), MAX_DELAY)

    def test_run_retries_then_succeeds(self):
        calls = []

        def job():
            calls.append(1)
            if len(calls) < 3:
                raise ValueError
            return "ok"

        self.assertEqual(run(job, sleep=lambda s: None), "ok")


if __name__ == "__main__":
    unittest.main()

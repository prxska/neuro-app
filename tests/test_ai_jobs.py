import json
import threading
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from unittest.mock import Mock

from scripts.ai_api import ApiHandler, JobQueueFull, SummaryEngine, SummaryJobs
from test_ai_cache import puzzle, render


class SummaryJobTests(unittest.TestCase):
    def setUp(self):
        self.release = threading.Event()
        self.entered = threading.Event()
        self.generator = Mock(side_effect=self.blocked)
        self.generator.model = None
        self.engine = SummaryEngine(self.generator, render)
        self.jobs = SummaryJobs(self.engine, max_pending=2, capacity=3)
        self.payload = {"items": [puzzle()]}

    def blocked(self, item):
        self.entered.set()
        if not self.release.wait(5):
            raise RuntimeError("test timed out")
        return render(item)

    def tearDown(self):
        self.release.set()
        self.jobs.close()
        self.jobs.worker.join(timeout=5)
        self.assertFalse(self.jobs.worker.is_alive())

    def finish(self):
        self.release.set()
        self.jobs.queue.join()

    def test_returns_job_while_inference_blocked_and_deduplicates(self):
        first = self.jobs.submit("a", self.payload)
        self.assertEqual(first["status"], "queued")
        self.assertTrue(self.entered.wait(5))
        duplicate = self.jobs.submit("a", self.payload)
        self.assertEqual(duplicate["jobId"], first["jobId"])
        self.assertEqual(duplicate["status"], "running")
        self.assertIsNone(self.jobs.get("b", first["jobId"]))
        self.finish()
        done = self.jobs.get("a", first["jobId"])
        self.assertEqual(done["status"], "completed")
        self.assertEqual(done["completedRounds"], 1)
        self.assertEqual(done["result"]["summaries"][0]["source"], "model_verified_template")
        self.assertEqual(self.jobs.submit("a", self.payload)["jobId"], first["jobId"])
        self.assertEqual(self.generator.call_count, 1)

    def test_queue_limit_then_completed_job_eviction(self):
        self.jobs.submit("a", self.payload)
        self.assertTrue(self.entered.wait(5))
        self.jobs.submit("a", {"items": [puzzle(11)]})
        with self.assertRaises(JobQueueFull):
            self.jobs.submit("a", {"items": [puzzle(12)]})
        self.finish()
        for seconds in (12, 13, 14):
            self.jobs.submit("a", {"items": [puzzle(seconds)]})
            self.jobs.queue.join()
        self.assertLessEqual(len(self.jobs.jobs), 3)
        self.assertEqual(len(self.jobs.index), len(self.jobs.jobs))

    def test_partial_only_contains_verified_rounds(self):
        def second_blocked(item):
            if item["metrics"]["activeTimeSeconds"] == 11:
                return self.blocked(item)
            return {"resumen": "texto que debe descartarse"}

        self.generator.side_effect = second_blocked
        job = self.jobs.submit("a", {"items": [puzzle(), puzzle(11)]})
        self.assertTrue(self.entered.wait(5))
        partial = self.jobs.get("a", job["jobId"])
        self.assertEqual(partial["completedRounds"], 1)
        self.assertEqual(partial["summaries"][0]["summary"], render(puzzle())["resumen"])
        self.assertEqual(partial["summaries"][0]["source"], "deterministic_fallback")
        self.finish()
        self.assertEqual(self.jobs.get("a", job["jobId"])["completedRounds"], 2)

    def test_failed_jobs_are_retryable_and_worker_survives(self):
        self.generator.side_effect = RuntimeError("private error detail")
        with self.assertLogs("neuroflex.ai", level="ERROR"):
            first = self.jobs.submit("a", self.payload)
            self.jobs.queue.join()
        failed = self.jobs.get("a", first["jobId"])
        self.assertEqual(failed["status"], "failed")
        self.assertNotIn("private", failed["error"])
        self.generator.side_effect = render
        second = self.jobs.submit("a", self.payload)
        self.jobs.queue.join()
        self.assertNotEqual(first["jobId"], second["jobId"])
        self.assertEqual(self.jobs.get("a", second["jobId"])["status"], "completed")

    def test_finished_jobs_expire_but_active_jobs_do_not(self):
        now = [0]
        self.jobs.clock = lambda: now[0]
        job = self.jobs.submit("a", self.payload)
        self.assertTrue(self.entered.wait(5))
        now[0] = 7200
        self.assertIsNotNone(self.jobs.get("a", job["jobId"]))
        self.finish()
        now[0] += 3601
        self.assertIsNone(self.jobs.get("a", job["jobId"]))

    def test_http_post_is_202_and_get_requires_same_owner(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), ApiHandler)
        server.summary_jobs = self.jobs
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def request(method, path, login=None, payload=None):
            conn = HTTPConnection("127.0.0.1", server.server_port, timeout=3)
            headers = {"Content-Type": "application/json"}
            if login:
                headers["Tailscale-User-Login"] = login
            try:
                conn.request(method, path, json.dumps(payload) if payload else None, headers)
                response = conn.getresponse()
                return response.status, json.loads(response.read())
            finally:
                conn.close()

        try:
            status, job = request("POST", "/api/summary-jobs", "a", self.payload)
            self.assertEqual(status, 202)
            self.assertTrue(self.entered.wait(5))
            path = "/api/summary-jobs/" + job["jobId"]
            self.assertEqual(request("GET", path)[0], 403)
            self.assertEqual(request("GET", path, "b")[0], 404)
            self.assertEqual(request("GET", path, "a")[1]["status"], "running")
            self.finish()
            self.assertEqual(request("GET", path, "a")[1]["status"], "completed")
            self.assertEqual(request("POST", "/api/summary-jobs", "a", self.payload)[0], 200)
            self.assertEqual(request("POST", "/api/summary-jobs", "a", {"metrics": {}})[0], 400)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)


if __name__ == "__main__":
    unittest.main()

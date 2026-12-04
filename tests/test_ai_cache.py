import json
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from unittest.mock import Mock

from scripts.ai_api import ApiHandler, SummaryEngine, validate_item


def puzzle(seconds=10):
    return validate_item({
        "scenarioId": "puzzle", "status": "completed",
        "metrics": {
            "resolutionTimeSeconds": seconds, "activeTimeSeconds": seconds,
            "incorrectMoves": 0, "completedPieces": 4, "totalPieces": 4, "aidsUsed": 0,
        },
    })


def render(item):
    return {"resumen": f"Tiempo: {item['metrics']['activeTimeSeconds']} s."}


class SummaryCacheTests(unittest.TestCase):
    def setUp(self):
        self.generator = Mock(side_effect=render)
        # Avoid exposing fake CUDA attributes to generate_session_synthesis.
        self.generator.model = None
        self.engine = SummaryEngine(self.generator, render)

    def test_repeat_reuses_verified_result_and_preserves_source(self):
        first = self.engine.summarize([puzzle()])
        second = self.engine.summarize([puzzle()])
        self.assertEqual(self.generator.call_count, 1)
        self.assertFalse(first["performance"]["responseCacheHit"])
        self.assertTrue(second["performance"]["responseCacheHit"])
        self.assertEqual(second["summaries"][0]["source"], "model_verified_template")
        self.assertEqual(first["summaries"], second["summaries"])

    def test_metric_changes_generate_again_but_metadata_changes_reuse_round(self):
        self.engine.summarize([puzzle()])
        changed = self.engine.summarize([puzzle(11)])
        self.assertEqual(changed["performance"]["cachedRounds"], 0)
        self.assertEqual(self.generator.call_count, 2)
        new_ml = self.engine.summarize(
            [puzzle(11)], {"estimatedScore0to100": 83, "riskLabel": "Evaluado"},
        )
        self.assertIn("83/100", new_ml["sessionSummary"])
        self.assertEqual(new_ml["performance"]["cachedRounds"], 1)
        self.assertFalse(new_ml["performance"]["responseCacheHit"])
        self.assertEqual(self.generator.call_count, 2)

    def test_comparison_change_does_not_return_stale_delta(self):
        snapshot = {"score": 70, "durationSeconds": 100,
                    "completedRounds": 1, "sceneScores": []}
        comparison = {"current": deepcopy(snapshot), "previous": deepcopy(snapshot)}
        first = self.engine.summarize([puzzle()], comparison=comparison)
        comparison["current"]["score"] = 80
        second = self.engine.summarize([puzzle()], comparison=comparison)
        self.assertNotEqual(first["comparisonSummary"], second["comparisonSummary"])
        self.assertIn("+10", second["comparisonSummary"])
        self.assertEqual(self.generator.call_count, 1)

    def test_key_order_does_not_force_inference(self):
        item = puzzle()
        reordered = dict(reversed(list(item.items())))
        reordered["metrics"] = dict(reversed(list(item["metrics"].items())))
        self.engine.summarize([item])
        result = self.engine.summarize([reordered])
        self.assertTrue(result["performance"]["responseCacheHit"])
        self.assertEqual(self.generator.call_count, 1)

    def test_returned_data_cannot_poison_cache(self):
        result = self.engine.summarize([puzzle()])
        result["summaries"][0]["summary"] = "modified"
        again = self.engine.summarize([puzzle()])
        self.assertEqual(again["summaries"][0]["summary"], render(puzzle())["resumen"])

    def test_fallback_is_still_labelled_on_hit(self):
        self.generator.side_effect = json.JSONDecodeError("invalid", "", 0)
        self.engine.summarize([puzzle()])
        result = self.engine.summarize([puzzle()])
        self.assertEqual(result["summaries"][0]["source"], "deterministic_fallback")
        self.assertEqual(self.generator.call_count, 1)

    def test_runtime_errors_are_not_cached(self):
        self.generator.side_effect = RuntimeError("offline")
        with self.assertRaises(RuntimeError):
            self.engine.summarize([puzzle()])
        self.generator.side_effect = render
        self.engine.summarize([puzzle()])
        self.assertEqual(self.generator.call_count, 2)

    def test_lru_eviction_and_model_restart_invalidate(self):
        engine = SummaryEngine(self.generator, render, round_capacity=1, response_capacity=1)
        engine.summarize([puzzle()])
        engine.summarize([puzzle(20)])
        engine.summarize([puzzle()])
        self.assertEqual(self.generator.call_count, 3)
        SummaryEngine(self.generator, render).summarize([puzzle()])
        self.assertEqual(self.generator.call_count, 4)

    def test_concurrent_duplicates_only_infer_once(self):
        entered, release = threading.Event(), threading.Event()

        def blocked(item):
            entered.set()
            if not release.wait(5):
                raise RuntimeError("test timed out")
            return render(item)

        self.generator.side_effect = blocked
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.engine.summarize, [puzzle()])
            try:
                self.assertTrue(entered.wait(5))
                second = pool.submit(self.engine.summarize, [puzzle()])
            finally:
                release.set()
            first.result(timeout=5)
            self.assertTrue(second.result(timeout=5)["performance"]["responseCacheHit"])
        self.assertEqual(self.generator.call_count, 1)


class CacheHttpTests(unittest.TestCase):
    def test_cache_does_not_bypass_auth_or_payload_validation(self):
        generator = Mock(side_effect=render)
        generator.model = None
        server = ThreadingHTTPServer(("127.0.0.1", 0), ApiHandler)
        server.summary_engine = SummaryEngine(generator, render)
        server.allow_loopback_dev = True
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()

        def post(payload, origin="http://localhost:8082"):
            conn = HTTPConnection("127.0.0.1", server.server_port, timeout=5)
            try:
                conn.request("POST", "/api/summaries", json.dumps(payload),
                             {"Content-Type": "application/json", "Origin": origin})
                response = conn.getresponse()
                return response.status, json.loads(response.read())
            finally:
                conn.close()

        try:
            payload = {"items": [puzzle()]}
            self.assertEqual(post(payload)[0], 200)
            status, result = post(payload)
            self.assertEqual(status, 200)
            self.assertTrue(result["performance"]["responseCacheHit"])
            self.assertEqual(post(payload, "https://example.org")[0], 403)
            bad = deepcopy(payload)
            bad["items"][0]["metrics"]["activeTimeSeconds"] = -1
            self.assertEqual(post(bad)[0], 400)
            bad = {**payload, "mlPrediction": {"score": float("nan")}}
            self.assertEqual(post(bad)[0], 400)
            self.assertEqual(generator.call_count, 1)
        finally:
            server.shutdown()
            server.server_close()
            worker.join(timeout=5)


if __name__ == "__main__":
    unittest.main()

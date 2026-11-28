"""Geolocation rescue uses only non-deprecated 3.8 Flash after billing verification.

The default configuration sends no rescue API calls. Once explicitly enabled
and verified for the project, the rescue never uses Gemini 3.6 Flash (reserved
for reports), records the model used, and stops on provider daily quota.
"""
import contextlib
import importlib.util
import io
import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("geolocate", "geolocate.py")
geolocate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(geolocate)


def payload(n):
    return {"event_id": f"e{n}", "title": f"Event {n}"}


class RescueChainTests(unittest.TestCase):
    def setUp(self):
        self.original = (geolocate.GEMINI_RESCUE_MODELS, geolocate.GEMINI_RESCUE_MODEL,
                         geolocate.BATCH_SIZE, geolocate.GEMINI_RESCUE_BILLING_VERIFIED)
        geolocate.GEMINI_RESCUE_MODELS = ["model-a", "model-b", "model-c"]
        geolocate.BATCH_SIZE = 2
        geolocate.GEMINI_RESCUE_BILLING_VERIFIED = True

    def tearDown(self):
        (geolocate.GEMINI_RESCUE_MODELS, geolocate.GEMINI_RESCUE_MODEL,
         geolocate.BATCH_SIZE, geolocate.GEMINI_RESCUE_BILLING_VERIFIED) = self.original

    def run_rescue(self, exhausted, items):
        calls = []

        def fake(batch, instructions_override=None, model_override=None):
            calls.append((model_override, [item["event_id"] for item in batch]))
            if model_override in exhausted:
                raise geolocate.GeminiQuotaError("429")
            return [{"event_id": item["event_id"], "country": "France"} for item in batch]

        with mock.patch.object(geolocate, "process_batch_resilient", side_effect=fake):
            results, done = geolocate.rescue_unknown_events(items)
        return results, done, calls

    def test_only_current_38_is_configured_and_project_verification_defaults_off(self):
        self.assertEqual(self.original[0], ["gemini-3.8-flash"])
        self.assertFalse(self.original[3])
        self.assertNotIn("gemini-3.7-flash", self.original[0])
        self.assertNotIn("gemini-3.5-flash", self.original[0])
        self.assertNotIn("gemini-3.6-flash", self.original[0])

    def test_unverified_billing_blocks_all_rescue_requests_and_preserves_retry(self):
        geolocate.GEMINI_RESCUE_BILLING_VERIFIED = False
        with mock.patch.object(geolocate, "process_batch_resilient") as stub:
            results, done = geolocate.rescue_unknown_events([payload(1), payload(2)])
        self.assertEqual((results, done), ([], {}))
        stub.assert_not_called()

    def test_a_spent_model_hands_the_same_batch_to_the_next(self):
        results, done, calls = self.run_rescue({"model-a"}, [payload(n) for n in range(4)])
        self.assertEqual(calls, [("model-a", ["e0", "e1"]), ("model-b", ["e0", "e1"]), ("model-b", ["e2", "e3"])])
        self.assertEqual(len(results), 4)
        self.assertEqual(done, {"e0": "model-b", "e1": "model-b", "e2": "model-b", "e3": "model-b"})

    def test_all_models_spent_keeps_finished_batches_and_stops(self):
        calls = []

        def fake(batch, instructions_override=None, model_override=None):
            calls.append(model_override)
            if len(calls) > 1:
                raise geolocate.GeminiQuotaError("429")
            return [{"event_id": item["event_id"]} for item in batch]

        with mock.patch.object(geolocate, "process_batch_resilient", side_effect=fake):
            results, done = geolocate.rescue_unknown_events([payload(n) for n in range(6)])
        self.assertEqual(calls, ["model-a", "model-a", "model-b", "model-c"])
        self.assertEqual(done, {"e0": "model-a", "e1": "model-a"}, "unfinished events stay retryable")

    def test_a_transient_failure_stops_without_switching_models(self):
        def fake(batch, instructions_override=None, model_override=None):
            raise geolocate.GeminiTransientError("503")

        with mock.patch.object(geolocate, "process_batch_resilient", side_effect=fake) as stub:
            results, done = geolocate.rescue_unknown_events([payload(n) for n in range(4)])
        self.assertEqual((results, done, stub.call_count), ([], {}, 1))

    def test_the_frozen_event_records_the_model_that_handled_it(self):
        event = {}
        geolocate.mark_rescue_complete(event, "located", "reason", model="model-b")
        self.assertEqual(event["ai_geo_rescue_model"], "model-b")

    def test_the_run_request_cap_stops_the_rescue_without_switching_models(self):
        def fake(batch, instructions_override=None, model_override=None):
            raise geolocate.GeminiCallCapError("cap")

        with mock.patch.object(geolocate, "process_batch_resilient", side_effect=fake) as stub:
            results, done = geolocate.rescue_unknown_events([payload(n) for n in range(4)])
        self.assertEqual((results, done, stub.call_count), ([], {}, 1))
        self.assertEqual(geolocate.GEMINI_RESCUE_MODEL, "model-a")


class DailyQuotaTests(unittest.TestCase):
    # The per-run caps are module state: every test starts a fresh run.
    def setUp(self):
        self.saved_counts = (geolocate.GEMINI_REQUESTS_SENT, geolocate.GEMINI_FAILED_REQUESTS)
        geolocate.GEMINI_REQUESTS_SENT = geolocate.GEMINI_FAILED_REQUESTS = 0

    def tearDown(self):
        geolocate.GEMINI_REQUESTS_SENT, geolocate.GEMINI_FAILED_REQUESTS = self.saved_counts

    def test_a_daily_quota_answer_is_not_retried(self):
        response = mock.Mock(status_code=429, headers={},
                             text='{"error": {"details": [{"quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]}}')
        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": "test"}), \
             mock.patch.object(geolocate.requests, "post", return_value=response) as post, \
             mock.patch.object(geolocate.time, "sleep") as sleep:
            with self.assertRaises(geolocate.GeminiQuotaError):
                geolocate.call_gemini_batch([payload(1)], model_override="model-a")
        self.assertEqual(post.call_count, 1)
        sleep.assert_not_called()

    def test_a_per_minute_answer_is_still_retried(self):
        response = mock.Mock(status_code=429, headers={"Retry-After": "10"},
                             text='{"error": {"details": [{"quotaId": "GenerateRequestsPerMinutePerProjectPerModel-FreeTier"}]}}')
        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": "test"}), \
             mock.patch.object(geolocate.requests, "post", return_value=response) as post, \
             mock.patch.object(geolocate.time, "sleep"):
            with self.assertRaises(geolocate.GeminiQuotaError):
                geolocate.call_gemini_batch([payload(1)], model_override="model-a")
        self.assertEqual(post.call_count, geolocate.REQUEST_ATTEMPTS)
        self.assertEqual(geolocate.GEMINI_FAILED_REQUESTS, 0, "a rate limit is not a failed request")

    def test_the_run_cap_counts_every_request_retries_included(self):
        response = mock.Mock(status_code=503, headers={}, text="unavailable")
        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": "test"}), \
             mock.patch.object(geolocate, "MAX_CALLS_PER_RUN", 2), \
             mock.patch.object(geolocate.requests, "post", return_value=response) as post, \
             mock.patch.object(geolocate.time, "sleep"):
            with self.assertRaises(geolocate.GeminiTransientError):
                geolocate.call_gemini_batch([payload(1)], model_override="model-a")
            # The retry took the second request: nothing is left for this one.
            with self.assertRaises(geolocate.GeminiCallCapError):
                geolocate.call_gemini_batch([payload(2)], model_override="model-a")
        self.assertEqual(post.call_count, 2)
        # The cap stops through the existing quota checkpoint path.
        self.assertTrue(issubclass(geolocate.GeminiCallCapError, geolocate.GeminiQuotaError))

    def test_a_model_gets_two_requests_for_a_5xx_or_a_timeout(self):
        unavailable = mock.Mock(status_code=503, headers={}, text="unavailable")
        for failure in ({"return_value": unavailable},
                        {"side_effect": geolocate.requests.Timeout("read timed out")}):
            with mock.patch.dict(os.environ, {"GEMINI_API_KEY": "test"}), \
                 mock.patch.object(geolocate, "GEMINI_FAILED_REQUESTS", 0), \
                 mock.patch.object(geolocate.requests, "post", **failure) as post, \
                 mock.patch.object(geolocate.time, "sleep"):
                with self.assertRaises(geolocate.GeminiTransientError):
                    geolocate.call_gemini_batch([payload(1)], model_override="model-a")
                with self.assertRaises(geolocate.GeminiTransientError):
                    geolocate.call_gemini_batch([payload(2)], model_override="model-a", model_attempts=1)
                self.assertEqual(geolocate.GEMINI_FAILED_REQUESTS, 3, "each one is a failed request")
            self.assertEqual(post.call_count, geolocate.MODEL_ATTEMPTS + 1)
        self.assertEqual(geolocate.MODEL_ATTEMPTS, 2)
        self.assertEqual(geolocate.REQUEST_ATTEMPTS, 5, "still the most one call may send")

    def test_failed_requests_have_a_cap_of_their_own(self):
        unavailable = mock.Mock(status_code=503, headers={}, text="unavailable")
        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": "test"}), \
             mock.patch.object(geolocate.requests, "post", return_value=unavailable) as post, \
             mock.patch.object(geolocate.time, "sleep") as sleep:
            for number in (1, 2):
                with self.assertRaises(geolocate.GeminiTransientError):
                    geolocate.call_gemini_batch([payload(number)], model_override="model-a")
            # The fifth failure stops at once: no wait, no retry, no fallback.
            with self.assertRaises(geolocate.GeminiFailureCapError):
                geolocate.call_gemini_batch([payload(3)], model_override="model-b")
            self.assertEqual(sleep.call_count, 2)
            with self.assertRaises(geolocate.GeminiFailureCapError):
                geolocate.call_gemini_batch([payload(4)], model_override="model-b")
        self.assertEqual(post.call_count, geolocate.MAX_FAILED_REQUESTS_PER_RUN)
        self.assertEqual(geolocate.MAX_FAILED_REQUESTS_PER_RUN, 5)
        # Failed requests still count toward the run's cap of 12.
        self.assertEqual(geolocate.GEMINI_REQUESTS_SENT, 5)
        # It stops through the cap's checkpoint path, and the rescue does not
        # take it for one model's quota.
        self.assertTrue(issubclass(geolocate.GeminiFailureCapError, geolocate.GeminiCallCapError))

    def test_a_429_wait_is_kept_when_the_reserve_stops_the_retry(self):
        # The next batch must not meet the same per-minute limit at once.
        response = mock.Mock(status_code=429, headers={"Retry-After": "30"}, text="per minute")
        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": "test"}), \
             mock.patch.object(geolocate, "MAX_CALLS_PER_RUN", 3), \
             mock.patch.object(geolocate.requests, "post", return_value=response) as post, \
             mock.patch.object(geolocate.time, "sleep") as sleep:
            with self.assertRaises(geolocate.GeminiReserveError):
                geolocate.call_gemini_batch([payload(1)], model_override="model-a",
                                            batch_requests=geolocate.BatchRequests(later_batches=2))
        self.assertEqual(post.call_count, 1)
        sleep.assert_called_once_with(30)

    def test_the_reserve_stops_a_5xx_or_timeout_retry_before_its_wait(self):
        unavailable = mock.Mock(status_code=503, headers={}, text="unavailable")
        for failure in ({"return_value": unavailable},
                        {"side_effect": geolocate.requests.Timeout("read timed out")}):
            with mock.patch.dict(os.environ, {"GEMINI_API_KEY": "test"}), \
                 mock.patch.object(geolocate, "GEMINI_REQUESTS_SENT", 0), \
                 mock.patch.object(geolocate, "GEMINI_FAILED_REQUESTS", 0), \
                 mock.patch.object(geolocate, "MAX_CALLS_PER_RUN", 3), \
                 mock.patch.object(geolocate.requests, "post", **failure) as post, \
                 mock.patch.object(geolocate.time, "sleep") as sleep, \
                 contextlib.redirect_stdout(io.StringIO()) as output:
                with self.assertRaises(geolocate.GeminiReserveError):
                    geolocate.call_gemini_batch([payload(1)], model_override="model-a",
                                                batch_requests=geolocate.BatchRequests(later_batches=2))
            self.assertEqual(post.call_count, 1)
            # No wait for a retry that is not sent, and the log says so.
            sleep.assert_not_called()
            self.assertIn("attempt 1/2; no retry, to keep a request for each later batch", output.getvalue())
            self.assertNotIn("retrying", output.getvalue())

    def test_the_default_cap_is_twelve_requests_a_run(self):
        # Normal runs need 2-7; a forced refresh (about 330) spreads over runs.
        self.assertEqual(geolocate.MAX_CALLS_PER_RUN, 12)


def gemini_reply(results):
    text = json.dumps({"results": results})
    return mock.Mock(status_code=200, headers={}, text="", json=lambda: {
        "status": "completed",
        "steps": [{"type": "model_output", "content": [{"type": "text", "text": text}]}]})


def incomplete_reply():
    return mock.Mock(status_code=200, headers={}, text="", json=lambda: {"status": "incomplete"})


def request_ids(body):
    return [item["event_id"] for item in json.loads(body["input"].split("\n\n", 1)[1])["events"]]


def country_answers(body, country="CO", confidence=0.9):
    batch = json.loads(body["input"].split("\n\n", 1)[1])["events"]
    return [{"event_id": item["event_id"], "country": "", "country_iso2": country, "city": "",
             "region": "", "precision": "country", "confidence": confidence, "latitude": 0,
             "longitude": 0, "location_is_inferred": False, "evidence": "e", "reason": "r"}
            for item in batch]


class RunCapTests(unittest.TestCase):
    """main() under AI_GEO_MAX_CALLS_PER_RUN: unsent batches keep their AI points."""

    def run_main(self, events, *, force=False, cap=1, reply=None):
        directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, directory, True)
        path = os.path.join(directory, "events.json")
        with open(path, "w", encoding="utf-8") as handle:
            json.dump({"events": events}, handle)
        sent = []

        def post(url, headers=None, json=None, timeout=None):
            sent.append(json)
            return gemini_reply((reply or country_answers)(json))

        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": "test"}), \
             mock.patch.object(geolocate, "INPUT_FILE", path), \
             mock.patch.object(geolocate, "OUTPUT_FILE", path), \
             mock.patch.object(geolocate, "FORCE_AI", force), \
             mock.patch.object(geolocate, "BATCH_SIZE", 1), \
             mock.patch.object(geolocate, "MAX_CALLS_PER_RUN", cap), \
             mock.patch.object(geolocate, "GEMINI_REQUESTS_SENT", 0), \
             mock.patch.object(geolocate, "GEMINI_FAILED_REQUESTS", 0), \
             mock.patch.object(geolocate, "GEMINI_FALLBACK_SPENT", False), \
             mock.patch.object(geolocate.requests, "post", side_effect=post), \
             mock.patch.object(geolocate.time, "sleep"), \
             contextlib.redirect_stdout(io.StringIO()) as output:
            os.environ.pop("AI_GEO_PRESERVE_IDS_FILE", None)
            geolocate.main()
        with open(path, encoding="utf-8") as handle:
            saved = {event["id"]: event for event in json.load(handle)["events"]}
        return saved, sent, output.getvalue()

    def answered(self, event_id, version, located_at, fingerprint=None):
        event = {"id": event_id, "title": f"Attack {event_id}", "ai_geo_complete": True,
                 "ai_geo_version": version, "country_code": "PE", "country": "Peru",
                 "city": "Lima", "latitude": located_at[0], "longitude": located_at[1],
                 "location_precision": "city", "location_method": "ai_city_geonames"}
        if fingerprint:
            event["ai_geo_fingerprint"] = geolocate.event_fingerprint(
                geolocate.event_ai_payload(event, 0))
        return event

    def test_capped_run_answers_only_what_it_sent(self):
        events = [{"id": f"new{n}", "title": f"Attack {n}", "latitude": 1.5, "longitude": 1.5}
                  for n in range(3)]
        saved, sent, output = self.run_main(events, cap=1)
        self.assertEqual(len(sent), 1)
        self.assertIn("Gemini request cap for this run reached.", output)
        self.assertEqual(saved["new0"]["location_method"], "ai_country_capital")
        self.assertEqual(saved["new0"]["city"], "Bogotá")
        # Never-AI (lexical) points are still withdrawn up front, then retried.
        for event_id in ("new1", "new2"):
            self.assertIsNone(saved[event_id]["latitude"])
            self.assertIs(saved[event_id]["ai_geo_complete"], False)
            self.assertEqual(saved[event_id]["location_method"], "awaiting_ai_geolocation")

    def test_forced_refresh_under_the_cap_keeps_unsent_ai_points(self):
        current = geolocate.AI_GEO_VERSION
        events = [self.answered("current1", current, (-12.04, -77.03), fingerprint=True),
                  self.answered("stale", "gemini-ai-first-v5.2-one-shot-rescue", (-12.05, -77.04)),
                  self.answered("current2", current, (-12.06, -77.05), fingerprint=True)]
        events[1]["ai_geo_rescue_complete"] = True
        saved, sent, output = self.run_main(events, force=True, cap=1)
        self.assertEqual(len(sent), 1)
        # The record the current engine has not answered goes first.
        self.assertIn('"event_id": "stale"', sent[0]["input"])
        self.assertEqual(saved["stale"]["city"], "Bogotá")
        self.assertEqual(saved["stale"]["ai_geo_version"], current)
        self.assertIs(saved["stale"]["ai_geo_rescue_complete"], False)
        for event_id, point in (("current1", (-12.04, -77.03)), ("current2", (-12.06, -77.05))):
            self.assertEqual((saved[event_id]["latitude"], saved[event_id]["longitude"]), point)
            self.assertIs(saved[event_id]["ai_geo_complete"], True)
            self.assertEqual(saved[event_id]["location_method"], "ai_city_geonames")

    def test_a_forced_refresh_larger_than_the_cap_is_finished_by_scheduled_runs(self):
        current = geolocate.AI_GEO_VERSION
        events = [self.answered(f"e{n}", current, (-12.0 - n / 100, -77.0), fingerprint=True) for n in range(3)]
        saved, sent, _ = self.run_main(events, force=True, cap=1)
        self.assertEqual(len(sent), 1)
        pending = [event_id for event_id, event in saved.items() if event.get("ai_geo_refresh_pending")]
        self.assertEqual(len(pending), 2, "the two events the cap left are marked")
        for event_id in pending:
            self.assertEqual(saved[event_id]["location_method"], "ai_city_geonames", "their points are kept")
        # A new event arrives: scheduled runs answer it first, then the refresh.
        later = list(saved.values()) + [{"id": "new", "title": "Attack new"}]
        saved, sent, _ = self.run_main(later, cap=1)
        self.assertIn('"event_id": "new"', sent[0]["input"])
        for _ in range(2):
            saved, sent, _ = self.run_main(list(saved.values()), cap=1)
            self.assertEqual(len(sent), 1)
        self.assertFalse(any(event.get("ai_geo_refresh_pending") for event in saved.values()))
        saved, sent, _ = self.run_main(list(saved.values()), cap=1)
        self.assertEqual(sent, [], "nothing left once the refresh is done")

    def test_pending_events_go_newest_arrival_first(self):
        # As in events.json: newest article first.
        events = [
            {"id": "fresh", "title": "Attack 1", "published": "2026-11-27T05:00:00+00:00",
             "added_at": "2026-11-27T05:40:00+00:00"},
            {"id": "before-added-at", "title": "Attack 2", "published": "2026-11-26T23:00:00+00:00"},
            {"id": "leftover", "title": "Attack 3", "published": "2026-11-26T22:00:00+00:00",
             "added_at": "2026-11-27T00:30:00+00:00"},
            {"id": "late-article", "title": "Attack 4", "published": "2026-11-20T08:00:00Z",
             "added_at": "2026-11-27T05:40:00+00:00"},
        ]
        saved, sent, _ = self.run_main(events, cap=4)
        # A late article added in this run goes before older arrivals; an
        # event without added_at arrives with its article.
        self.assertEqual([request_ids(body)[0] for body in sent],
                         ["fresh", "late-article", "leftover", "before-added-at"])

    def test_an_exhausted_rescue_keeps_no_low_confidence_point(self):
        def reply(body):
            if body["model"] == "rescue-model":
                return country_answers(body, country="")
            return country_answers(body, confidence=0.3)

        with mock.patch.object(geolocate, "GEMINI_RESCUE_BILLING_VERIFIED", True), \
             mock.patch.object(geolocate, "GEMINI_RESCUE_MODELS", ["rescue-model"]), \
             mock.patch.object(geolocate, "GEMINI_RESCUE_MODEL", "rescue-model"):
            saved, sent, _ = self.run_main([{"id": "weak", "title": "Attack"}], cap=5, reply=reply)
        self.assertEqual(len(sent), 2)
        event = saved["weak"]
        self.assertEqual((event["location_method"], event["excluded_from_map"]), ("ai_unlocated_final", True))
        self.assertEqual((event["city"], event["latitude"], event["longitude"]), (None, None, None))


class TemporaryFailureTests(unittest.TestCase):
    """5 November, 18:07 UTC: 7 new events, 0 located, because one failed batch
    ended the step while selection carried on on 3.1 Flash Lite."""

    PRIMARY, FALLBACK = "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"

    def run_main(self, events, *, failing=lambda model, n: False, fallback=FALLBACK, cap=12,
                 batch_size=1, incomplete=lambda ids: False, daily_quota=lambda model, n: False):
        directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, directory, True)
        path = os.path.join(directory, "events.json")
        with open(path, "w", encoding="utf-8") as handle:
            json.dump({"events": events}, handle)
        sent = []
        self.requested = []

        def post(url, headers=None, json=None, timeout=None):
            sent.append(json["model"])
            self.requested.append(request_ids(json))
            if failing(json["model"], len(sent)):
                return mock.Mock(status_code=503, headers={}, text="unavailable")
            if daily_quota(json["model"], len(sent)):
                return mock.Mock(status_code=429, headers={}, text=(
                    '{"error": {"details": [{"quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]}}'))
            if incomplete(self.requested[-1]):
                return incomplete_reply()
            return gemini_reply(country_answers(json))

        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": "test"}), \
             mock.patch.object(geolocate, "INPUT_FILE", path), \
             mock.patch.object(geolocate, "OUTPUT_FILE", path), \
             mock.patch.object(geolocate, "FORCE_AI", False), \
             mock.patch.object(geolocate, "BATCH_SIZE", batch_size), \
             mock.patch.object(geolocate, "MAX_CALLS_PER_RUN", cap), \
             mock.patch.object(geolocate, "GEMINI_REQUESTS_SENT", 0), \
             mock.patch.object(geolocate, "GEMINI_FAILED_REQUESTS", 0), \
             mock.patch.object(geolocate, "GEMINI_FALLBACK_SPENT", False), \
             mock.patch.object(geolocate, "GEMINI_MODEL", self.PRIMARY), \
             mock.patch.object(geolocate, "GEMINI_FALLBACK_MODEL", fallback), \
             mock.patch.object(geolocate.requests, "post", side_effect=post), \
             mock.patch.object(geolocate.time, "sleep") as sleep, \
             contextlib.redirect_stdout(io.StringIO()) as output:
            os.environ.pop("AI_GEO_PRESERVE_IDS_FILE", None)
            geolocate.main()
        self.waits = [call.args[0] for call in sleep.call_args_list]
        self.output = output.getvalue()
        with open(path, encoding="utf-8") as handle:
            return {event["id"]: event for event in json.load(handle)["events"]}, sent

    @staticmethod
    def events(count):
        return [{"id": f"new{n}", "title": f"Attack {n}"} for n in range(count)]

    def test_a_primary_outage_no_longer_keeps_accepted_events_off_the_map(self):
        saved, sent = self.run_main(self.events(7), failing=lambda model, n: model == self.PRIMARY)
        self.assertEqual(sent, [self.PRIMARY] + [self.FALLBACK] * 7,
                         "the first 503 moves the rest of the run to the fallback")
        for event in saved.values():
            self.assertIs(event["ai_geo_complete"], True)
            self.assertEqual(event["ai_geo_model"], self.FALLBACK, "the record names the model that answered")

    def test_one_503_moves_the_batch_to_the_fallback_at_once(self):
        # 9-27 Nov 2026: up to five 503s and minutes of waits came before the
        # fallback, which then answered at once.
        saved, sent = self.run_main(self.events(1), failing=lambda model, n: n == 1)
        self.assertEqual(sent, [self.PRIMARY, self.FALLBACK], "answered within 3 requests")
        self.assertEqual(self.waits, [geolocate.REQUEST_PAUSE_SECONDS], "no wait before the fallback")
        self.assertIs(saved["new0"]["ai_geo_complete"], True)
        self.assertEqual(saved["new0"]["ai_geo_model"], self.FALLBACK)

    def test_a_failed_batch_does_not_end_the_step(self):
        # Without a fallback: the first batch fails both its attempts, then the
        # primary recovers and the next batches are still answered.
        saved, sent = self.run_main(self.events(3), fallback="",
                                    failing=lambda model, n: n <= geolocate.MODEL_ATTEMPTS)
        self.assertEqual(sent, [self.PRIMARY] * (geolocate.MODEL_ATTEMPTS + 2))
        self.assertIs(saved["new0"]["ai_geo_complete"], False, "it stays pending for the next run")
        for key in ("new1", "new2"):
            self.assertIs(saved[key]["ai_geo_complete"], True)
            self.assertEqual(saved[key]["ai_geo_model"], self.PRIMARY)

    def test_both_models_down_stop_at_the_failure_cap(self):
        saved, sent = self.run_main(self.events(4), failing=lambda model, n: True)
        # The first batch: one primary and two fallback requests. The second
        # batch goes back to the primary, then to the fallback, whose failure
        # is the fifth: the run stops there.
        self.assertEqual(sent, [self.PRIMARY, self.FALLBACK, self.FALLBACK, self.PRIMARY, self.FALLBACK])
        self.assertEqual(len(sent), geolocate.MAX_FAILED_REQUESTS_PER_RUN)
        self.assertIn("Gemini failed-request cap for this run reached.", self.output)
        # Every failed request has its log line, the last one included.
        self.assertEqual(self.output.count("Gemini temporary HTTP 503 on"), 5)
        self.assertIn(f"HTTP 503 on {self.FALLBACK}; attempt 1/2; failed-request cap reached", self.output)
        self.assertTrue(all(event["ai_geo_complete"] is False for event in saved.values()))

    def test_a_fallback_that_fails_sends_the_next_batch_to_the_primary(self):
        # One 503 on the primary, and the fallback is down as well: the run
        # does not stay on the fallback until the failure cap.
        saved, sent = self.run_main(self.events(7),
                                    failing=lambda model, n: n == 1 or model == self.FALLBACK)
        self.assertEqual(sent, [self.PRIMARY, self.FALLBACK, self.FALLBACK] + [self.PRIMARY] * 6)
        self.assertIs(saved["new0"]["ai_geo_complete"], False, "it stays pending for the next run")
        for n in range(1, 7):
            self.assertIs(saved[f"new{n}"]["ai_geo_complete"], True)
            self.assertEqual(saved[f"new{n}"]["ai_geo_model"], self.PRIMARY)

    def test_the_fallbacks_daily_quota_leaves_the_run_to_the_primary(self):
        # 3.1 Flash Lite's day is shared with the selection overflow, the
        # background jobs and the Worker: one 503 on the primary must not
        # end geolocation when that day is spent.
        saved, sent = self.run_main(self.events(5), failing=lambda model, n: n in (1, 4),
                                    daily_quota=lambda model, n: model == self.FALLBACK)
        # The primary's second 503 is retried on it: the fallback is not
        # asked again in this run.
        self.assertEqual(sent, [self.PRIMARY, self.FALLBACK] + [self.PRIMARY] * 5)
        self.assertIn(f"{self.FALLBACK} is not used again in this run.", self.output)
        self.assertNotIn("Gemini quota/capacity temporarily unavailable.", self.output)
        self.assertIs(saved["new0"]["ai_geo_complete"], False, "it stays pending for the next run")
        for n in range(1, 5):
            self.assertIs(saved[f"new{n}"]["ai_geo_complete"], True)
            self.assertEqual(saved[f"new{n}"]["ai_geo_model"], self.PRIMARY)

    def test_a_run_on_the_fallback_goes_back_to_the_primary_when_its_quota_is_spent(self):
        saved, sent = self.run_main(self.events(4), failing=lambda model, n: n == 1,
                                    daily_quota=lambda model, n: model == self.FALLBACK and n == 3)
        self.assertEqual(sent, [self.PRIMARY, self.FALLBACK, self.FALLBACK, self.PRIMARY, self.PRIMARY])
        self.assertEqual(saved["new0"]["ai_geo_model"], self.FALLBACK)
        self.assertIs(saved["new1"]["ai_geo_complete"], False, "it stays pending for the next run")
        for key in ("new2", "new3"):
            self.assertIs(saved[key]["ai_geo_complete"], True)
            self.assertEqual(saved[key]["ai_geo_model"], self.PRIMARY)

    def test_the_primarys_daily_quota_still_stops_the_run(self):
        saved, sent = self.run_main(self.events(3), daily_quota=lambda model, n: model == self.PRIMARY)
        self.assertEqual(sent, [self.PRIMARY])
        self.assertIn("Gemini quota/capacity temporarily unavailable.", self.output)
        self.assertTrue(all(event["ai_geo_complete"] is False for event in saved.values()))

    def test_with_six_batches_and_twelve_requests_every_batch_gets_one(self):
        # A batch that keeps coming back incomplete is split again and again:
        # its halves may not take the requests the five batches after it need.
        first = {f"new{n}" for n in range(8)}
        saved, sent = self.run_main(self.events(48), batch_size=8,
                                    incomplete=lambda ids: bool(first & set(ids)))
        self.assertEqual(len(sent), 12)
        for start in range(8, 48, 8):
            batch = {f"new{n}" for n in range(start, start + 8)}
            self.assertEqual(sum(1 for ids in self.requested if batch & set(ids)), 1)
            for event_id in batch:
                self.assertIs(saved[event_id]["ai_geo_complete"], True)
        for event_id in first:
            self.assertIs(saved[event_id]["ai_geo_complete"], False, "it stays pending for the next run")

    def test_a_split_keeps_the_answers_it_has_when_the_reserve_stops_a_half(self):
        # Eleven batches of eight and twelve requests: the first batch comes
        # back incomplete as a whole, its first half is answered, and its
        # second half would take the last batch's request.
        first = {f"new{n}" for n in range(8)}
        saved, sent = self.run_main(self.events(88), batch_size=8,
                                    incomplete=lambda ids: set(ids) == first)
        self.assertEqual(len(sent), 12)
        for n in range(4):
            self.assertIs(saved[f"new{n}"]["ai_geo_complete"], True, "the answer already paid for is kept")
        for n in range(4, 8):
            self.assertIs(saved[f"new{n}"]["ai_geo_complete"], False, "it stays pending for the next run")
        for n in range(8, 88):
            self.assertIs(saved[f"new{n}"]["ai_geo_complete"], True)
        # Gemini did not omit them: they were not sent again.
        self.assertIn("4 event(s) of this batch got no answer; they stay pending for a later run.", self.output)
        self.assertNotIn("Gemini omitted", self.output)

    def test_a_fallback_retry_leaves_a_request_for_every_later_batch(self):
        # Eleven batches and twelve requests: after the primary's 503, the
        # fallback's own 503 is not retried, as that would take the last
        # batch's request. The next batch goes back to the primary.
        saved, sent = self.run_main(self.events(11), failing=lambda model, n: n <= 2)
        self.assertEqual(sent, [self.PRIMARY, self.FALLBACK] + [self.PRIMARY] * 10)
        self.assertEqual(self.requested[2:], [[f"new{n}"] for n in range(1, 11)])
        self.assertIn(f"HTTP 503 on {self.FALLBACK}; attempt 1/2; no retry, to keep a request "
                      "for each later batch", self.output)
        self.assertEqual([wait for wait in self.waits if wait != geolocate.REQUEST_PAUSE_SECONDS], [],
                         "no wait for a retry that is not sent")
        self.assertIn("No other request for this batch: the run has 10 request(s) left "
                      "for the 10 batch(es) after it.", self.output)
        self.assertIs(saved["new0"]["ai_geo_complete"], False, "it stays pending for the next run")
        for n in range(1, 11):
            self.assertIs(saved[f"new{n}"]["ai_geo_complete"], True)

    def test_the_first_fallback_request_goes_whatever_the_reserve(self):
        # A catch-up run: thirteen batches and twelve requests. After the
        # primary's 503 the first batch still gets its fallback request, and
        # the last batches wait, as they would have without the 503.
        saved, sent = self.run_main(self.events(13), failing=lambda model, n: n == 1)
        self.assertEqual(sent, [self.PRIMARY] + [self.FALLBACK] * 11)
        self.assertNotIn("No other request for this batch", self.output)
        self.assertIn("Gemini request cap for this run reached.", self.output)
        self.assertEqual(saved["new0"]["ai_geo_model"], self.FALLBACK)
        for n in range(11):
            self.assertIs(saved[f"new{n}"]["ai_geo_complete"], True)
        for key in ("new11", "new12"):
            self.assertIs(saved[key]["ai_geo_complete"], False, "it stays pending for the next run")

    def test_a_refresh_keeps_no_request_from_a_new_event(self):
        # The refresh's eleven events keep their AI points meanwhile: their
        # batches do not take the new event's fallback retry.
        refresh = [{"id": f"old{n}", "title": f"Attack old {n}", "ai_geo_complete": True,
                    "ai_geo_version": geolocate.AI_GEO_VERSION, "ai_geo_refresh_pending": True,
                    "country_code": "PE", "city": "Lima", "latitude": -12.05, "longitude": -77.04,
                    "location_precision": "city", "location_method": "ai_city_geonames"}
                   for n in range(11)]
        saved, sent = self.run_main([{"id": "new", "title": "Attack new"}] + refresh,
                                    failing=lambda model, n: model == self.PRIMARY or n == 2)
        self.assertEqual(sent, [self.PRIMARY] + [self.FALLBACK] * 11)
        self.assertEqual(self.requested[:3], [["new"], ["new"], ["new"]])
        self.assertIs(saved["new"]["ai_geo_complete"], True)
        self.assertEqual(saved["old10"]["latitude"], -12.05, "the unsent one keeps its point")

    def test_the_fallback_is_answered_like_the_flash_lite_primary(self):
        bodies = []
        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": "test"}), \
             mock.patch.object(geolocate, "GEMINI_FALLBACK_MODEL", self.FALLBACK), \
             mock.patch.object(geolocate, "GEMINI_REQUESTS_SENT", 0), \
             mock.patch.object(geolocate, "GEMINI_FAILED_REQUESTS", 0), \
             mock.patch.object(geolocate.requests, "post", side_effect=lambda *a, **k: bodies.append(k["json"]) or
                               gemini_reply(country_answers(k["json"]))), \
             mock.patch.object(geolocate.time, "sleep"):
            geolocate.call_gemini_batch([payload(1)], model_override=self.FALLBACK)
        self.assertEqual(bodies[0]["generation_config"]["thinking_level"], "minimal")

    def test_the_workflow_sets_the_fallback_model(self):
        with open(".github/workflows/update-map.yml", encoding="utf-8") as handle:
            workflow = handle.read()
        self.assertIn(f'GEMINI_GEO_FALLBACK_MODEL: "{self.FALLBACK}"', workflow)


class StoredLocationRepairTests(unittest.TestCase):
    """Zero-AI repairs run by geolocate.py itself on every run."""

    def records(self):
        return {
            "sinaloa": {"id": "sinaloa", "location_method": "ai_region_coordinates", "country_code": "MX",
                        "region": "Sinaloa", "latitude": 24.5369, "longitude": 107.545,
                        "location_precision": "region", "ai_geo_complete": True},
            "segou": {"id": "segou", "location_method": "ai_region_coordinates", "country_code": "ML",
                      "latitude": 14.4, "longitude": 6.22, "ai_geo_complete": True},
            "reunion": {"id": "reunion", "location_method": "ai_region_coordinates", "country_code": "FR",
                        "latitude": -21.1151, "longitude": 55.5364, "ai_geo_complete": True},
            "pacific": {"id": "pacific", "location_method": "ai_region_coordinates", "country_code": "US",
                        "latitude": 0.0, "longitude": -140.0, "ai_geo_complete": True},
            "us": {"id": "us", "location_method": "ai_unlocated", "location_precision": "unlocated",
                   "country_code": "US", "country": "United States", "city": None,
                   "latitude": None, "longitude": None, "ai_geo_complete": True},
            "us_city": {"id": "us_city", "location_method": "ai_unlocated", "location_precision": "unlocated",
                        "country_code": "US", "city": None, "latitude": None, "longitude": None,
                        "ai_geo_complete": True, "geolocation_validation_issue": "ambiguous_or_unresolved_city",
                        "geolocation_requested_city": "Washington", "geolocation_review_required": True},
            "final": {"id": "final", "location_method": "ai_unlocated_final", "location_precision": "unlocated",
                      "ai_geo_rescue_status": "unlocated_final", "excluded_from_map": True,
                      "country_code": "BY", "city": "Minsk", "latitude": 53.9, "longitude": 27.57,
                      "ai_geo_complete": True},
        }

    def test_repairs_are_exact_idempotent_and_send_nothing(self):
        events = self.records()
        untouched = {key: dict(events[key]) for key in ("reunion", "pacific", "us_city")}
        with mock.patch.object(geolocate.requests, "post") as post, \
             contextlib.redirect_stdout(io.StringIO()) as output:
            counts = geolocate.repair_stored_locations(list(events.values()))
            again = geolocate.repair_stored_locations(list(events.values()))
        post.assert_not_called()
        self.assertEqual(dict(counts), {"longitude_sign": 2, "capital_placed": 1, "unlocated_final_cleared": 1})
        self.assertEqual(sum(again.values()), 0)
        self.assertEqual(output.getvalue().count("Stored-location repair (no AI)"), 6)
        self.assertEqual(events["sinaloa"]["longitude"], -107.545)
        self.assertEqual(events["segou"]["longitude"], -6.22)
        for key in ("sinaloa", "segou"):
            self.assertEqual(events[key]["ai_geo_coordinate_correction"], "longitude_sign")
        self.assertEqual((events["us"]["city"], events["us"]["location_precision"],
                          events["us"]["latitude"]), ("Washington", "country_capital", 38.89511))
        self.assertEqual((events["final"]["city"], events["final"]["latitude"],
                          events["final"]["longitude"]), (None, None, None))
        for key, before in untouched.items():
            self.assertEqual(events[key], before)
        # Nothing is re-queued for Gemini or flagged for review.
        for event in events.values():
            self.assertIs(event["ai_geo_complete"], True)
        self.assertNotIn("geolocation_review_required", events["us"])


class ResolverTests(unittest.TestCase):
    """Real GeoNames data: namesakes, capitals and coordinate signs."""

    def test_capitals_with_same_country_namesakes_are_placed(self):
        for code, geonameid in (("US", 4140963), ("VN", 1581130), ("CR", 3621849), ("CO", 3688689)):
            self.assertEqual(geolocate.resolve_capital(code)["geonameid"], geonameid)
            event = {}
            geolocate.apply_ai_result(event, {"precision": "country", "country_iso2": code,
                                              "confidence": .8, "evidence": "country only"}, "fp")
            capital = geolocate.CITIES[str(geonameid)]
            self.assertEqual((event["location_precision"], event["location_method"]),
                             ("country_capital", "ai_country_capital"))
            self.assertEqual((event["latitude"], event["longitude"]),
                             (capital["latitude"], capital["longitude"]))

    def test_the_models_point_picks_among_city_namesakes(self):
        for name, code, point, geonameid in (("Perth", "AU", (-31.95, 115.86), "2063523"),
                                             ("Washington", "US", (38.9, -77.03), "4140963"),
                                             ("Hanoi", "VN", (21.03, 105.85), "1581130")):
            event = {}
            geolocate.apply_ai_result(event, {"precision": "city", "city": name, "country_iso2": code,
                                              "confidence": .9, "latitude": point[0],
                                              "longitude": point[1]}, "fp")
            place = geolocate.CITIES[geonameid]
            self.assertEqual(event["location_method"], "ai_city_geonames", name)
            self.assertEqual((event["latitude"], event["longitude"]),
                             (place["latitude"], place["longitude"]))
            self.assertNotIn("geolocation_validation_issue", event)
        # Without the model's point a namesake is still never chosen by population.
        self.assertIsNone(geolocate.resolve_city("Perth", "AU"))

    def test_one_town_listed_twice_and_reviewed_spellings_resolve(self):
        self.assertEqual(geolocate.resolve_city("Karak", "JO")["geonameid"], 250624)
        self.assertEqual(geolocate.resolve_city("Kerak", "JO")["geonameid"], 250624)
        for name, code, geonameid in (("Hodeidah", "YE", 79415), ("Rankous", "SY", 165533),
                                      ("Deir Ezzor", "SY", 170794), ("Givat Shmuel", "IL", 294981)):
            self.assertEqual(geolocate.resolve_city(name, code)["geonameid"], geonameid)
        # A supplement spelling never leaves its country.
        self.assertIsNone(geolocate.resolve_city("Hodeidah", "SA"))

    def test_a_dropped_longitude_sign_is_restored_and_recorded(self):
        event = {"ai_geo_coordinate_correction": "stale"}
        geolocate.apply_ai_result(event, {"precision": "region", "region": "Sinaloa", "country_iso2": "MX",
                                          "confidence": .8, "latitude": 24.54, "longitude": 107.55}, "fp")
        self.assertEqual((event["latitude"], event["longitude"]), (24.54, -107.55))
        self.assertEqual(event["location_method"], "ai_region_coordinates")
        self.assertEqual(event["ai_geo_coordinate_correction"], "longitude_sign")
        geolocate.apply_ai_result(event, {"precision": "region", "region": "Sinaloa", "country_iso2": "MX",
                                          "confidence": .8, "latitude": 24.54, "longitude": -107.55}, "fp")
        self.assertNotIn("ai_geo_coordinate_correction", event)

    def test_overseas_and_maritime_points_keep_their_coordinates(self):
        for code, point in (("FR", (-21.1151, 55.5364)), ("US", (0.0, -140.0)), ("YE", (20.0, 38.0))):
            event = {}
            geolocate.apply_ai_result(event, {"precision": "region", "region": "far", "country_iso2": code,
                                              "confidence": .8, "latitude": point[0],
                                              "longitude": point[1]}, "fp")
            self.assertEqual((event["latitude"], event["longitude"]), point)
            self.assertEqual(event["location_method"], "ai_region_coordinates")
            self.assertNotIn("ai_geo_coordinate_correction", event)


class SourceFaithfulGeolocationTests(unittest.TestCase):
    def test_city_normalization_keeps_nonlatin_aliases_and_decodes_entities(self):
        self.assertEqual(geolocate.normalize_name('北京'), '北京')
        self.assertEqual(geolocate.normalize_name('C&#xfa;cuta'), geolocate.normalize_name('Cúcuta'))
        self.assertEqual(geolocate.resolve_city('北京', 'CN')['name'], 'Beijing')
        self.assertEqual(geolocate.resolve_city('القاهرة', 'EG')['name'], 'Cairo')
        self.assertEqual(geolocate.resolve_city('C&#xfa;cuta', 'CO')['name'], 'Cúcuta')

    def test_ambiguous_city_never_becomes_a_capital_point(self):
        event = {'id':'unresolved','title':'Incident in an unresolved Colombian locality'}
        geolocate.apply_ai_result(event, {'precision':'city','city':'Unresolved village',
            'country_iso2':'CO','confidence':.99,'latitude':1,'longitude':2,
            'evidence':'Source names the village','reason':'Location requires review'}, 'fingerprint')
        self.assertEqual(event['country_code'], 'CO')
        self.assertIsNone(event['latitude'])
        self.assertIsNone(event['city'])
        self.assertEqual(event['geolocation_requested_city'], 'Unresolved village')
        self.assertTrue(event['geolocation_review_required'])
        self.assertEqual(event['location_evidence'], ['Source names the village'])

    def test_country_only_result_remains_an_explicit_country_level_marker(self):
        event = {}
        geolocate.apply_ai_result(event, {'precision':'country','country_iso2':'CO',
            'confidence':.8,'evidence':'Colombia only'}, 'fingerprint')
        self.assertEqual(event['location_precision'], 'country_capital')
        self.assertEqual(event['city'], 'Bogotá')
        self.assertNotIn('geolocation_review_required', event)

    def test_punctuated_country_alias_is_normalized_on_both_sides(self):
        self.assertEqual(geolocate.resolve_country_code({'country':'U.S.A.'}), 'US')
        self.assertEqual(geolocate.resolve_country_code({'country':'Côte d’ivoire'}), 'CI')

    def test_payload_keeps_original_language_text_for_geography(self):
        event = {
            "id": "e-source",
            "title": "Youth accused of terrorism after bringing toxic products to school in Brazil",
            "original_title": "Jovem é acusado de terrorismo ao levar produtos tóxicos para escola",
            "summary": "Generated English summary.",
            "original_summary": "Resumo original sem país.",
            "source": "gmconline.com.br",
            "related_articles": [{
                "title": "Generated related title",
                "original_title": "Título relacionado original",
                "original_summary": "Resumo relacionado original",
                "source": "Example",
            }],
        }
        item = geolocate.event_ai_payload(event, 0)
        self.assertEqual(item["original_title"], event["original_title"])
        self.assertEqual(item["original_summary"], event["original_summary"])
        self.assertEqual(item["related_articles"][0]["original_title"], "Título relacionado original")
        self.assertEqual(item["related_articles"][0]["original_summary"], "Resumo relacionado original")

    def test_prompt_rejects_publisher_country_as_standalone_evidence(self):
        text = geolocate.SYSTEM_INSTRUCTIONS.lower()
        self.assertIn("original_title", text)
        self.assertIn("publisher's home country", text)
        self.assertIn("is not event-location evidence by itself", text)
        self.assertIn("return unknown", text)

    def test_prompt_explicitly_checks_source_country_contradictions(self):
        text = geolocate.SYSTEM_INSTRUCTIONS.lower()
        self.assertIn("source-country contradiction check", text)
        self.assertIn("suspected translation/publisher leakage", text)
        self.assertIn("independent same-incident source", text)
        self.assertIn("article language or cctld", text)

    def test_prompt_handles_multi_location_and_non_physical_events(self):
        text = geolocate.SYSTEM_INSTRUCTIONS.lower()
        self.assertIn("multi-location events", text)
        self.assertIn("digital / non-physical events", text)
        self.assertIn("national institutions", text)
        self.assertIn("do not infer a capital city", text)
        self.assertIn("website shutdown", text)
        self.assertIn("return the common region or country", text)


if __name__ == "__main__":
    unittest.main()

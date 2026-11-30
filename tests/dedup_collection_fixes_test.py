"""Text deduplication and the collection's own duplicate work: identical
headlines respect the 7-day window, headlines in another script are not
compared through their Latin residue, a template headline that only swaps the
city does not merge, clustering compares a record only with the clusters it
could join and still finds the clusters of a full scan (a change of the veto
rules it mirrors fails a test), an article already held by a record or by the
daily queue is not reviewed again, alias chains survive the consolidation
state, and one collection wave asks Google News once per URL. No network
access."""
import copy
import hashlib
import importlib.util
import inspect
import io
import json
import os
import random
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import daily_pipeline
import map_evidence_integrity

spec = importlib.util.spec_from_file_location("collector", "collector.py")
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)


def record(title, day, url, country="Turkey", source="Outlet", summary="", **extra):
    return {
        "id": url.rsplit("/", 1)[-1], "title": title, "original_title": title,
        "summary": summary, "url": url, "source": source,
        "published": f"{day}T10:00:00+00:00", "category": "Attacks",
        "categories": ["Attacks"], "country": country, **extra,
    }


def quietly(function, *args):
    with redirect_stdout(io.StringIO()):
        return function(*args)


def match(title1, title2, day1="2026-10-31", day2="2026-10-31"):
    return collector.event_match(record(title1, day1, "https://a.test/1"),
                                 record(title2, day2, "https://b.test/2"))


class TimeWindowTests(unittest.TestCase):
    RECAAP = "ReCAAP ISC reports two armed robbery incidents at sea"

    def test_an_identical_bulletin_headline_36_days_later_is_a_new_incident(self):
        existing = record(self.RECAAP, "2026-06-09", "https://safety4sea.test/june", "Singapore")
        fresh = record(self.RECAAP, "2026-07-15", "https://safety4sea.test/july", "Singapore")
        self.assertEqual(collector.profile_pair_score(fresh, existing)[2], "outside_time_window")
        self.assertFalse(collector.event_match(fresh, existing)[0])

        events = quietly(collector.deduplicate_incremental, [existing], [fresh])

        self.assertEqual(len(events), 2)
        self.assertEqual([e["published"][:10] for e in events], ["2026-06-09", "2026-07-15"])

    def test_an_identical_headline_two_days_apart_still_merges(self):
        title = "Gunmen kill five villagers in Zamfara state raid"
        self.assertEqual(match(title, title, "2026-10-29", "2026-10-31")[:1], (True,))
        self.assertEqual(match(title, title, "2026-10-29", "2026-10-31")[2], "same_normalized_title")

    def test_the_same_link_still_merges_whatever_the_dates(self):
        old = record(self.RECAAP, "2026-06-09", "https://safety4sea.test/a")
        again = record(self.RECAAP, "2026-07-15", "https://safety4sea.test/a/")
        self.assertEqual(collector.profile_pair_score(again, old)[2], "same_url")


class NonLatinHeadlineTests(unittest.TestCase):
    def test_two_unrelated_hebrew_headlines_with_a_hyphen_stay_apart(self):
        # Both reduce to "-" under the Latin-only normalization (record 22c7d6f26bbb).
        strike = record("דיווח: מחבל חוסל בתקיפה ממוקדת של רכב בשכונת תל אל-הווא ברצועת עזה",
                        "2026-11-02", "https://he.test/1", "Palestinian Territory")
        arrest = record("מחבל בחנות הבגדים: הלוחמים הגיעו בהסוואה - המבוקש נכנע ונעצר",
                        "2026-11-02", "https://he.test/2", "Palestinian Territory")
        self.assertEqual(collector.profile_pair_score(strike, arrest), (False, 0.0, "non_comparable_title"))
        self.assertEqual(len(quietly(collector.deduplicate_events, [strike, arrest])), 2)

    def test_headlines_sharing_only_a_number_or_a_latin_word_stay_apart(self):
        pairs = [
            ("مقتل 3 جنود في هجوم بسيناء", "مقتل 3 مدنيين في قصف على غزة"),
            ("تجريف الأراضي واقتلاع 300 شجرة زيتون في القنيطرة",
             "بعد التوقف والتوترات.. انتعاش الأجواء العراقية بعبور 300 طائرة يومياً"),
            ("В Волгограде мужчину задержали за комментарии в Telegram",
             "Волгоградского подростка будут судить за призывы к терроризму в Telegram"),
        ]
        for title1, title2 in pairs:
            with self.subTest(title1=title1):
                a, b = record(title1, "2026-10-31", "https://x.test/1"), record(title2, "2026-10-31", "https://x.test/2")
                self.assertEqual(collector.profile_pair_score(a, b)[2], "non_comparable_title")
                self.assertFalse(collector.event_match(a, b)[0])

    def test_a_non_latin_article_still_merges_through_its_link(self):
        title = "مقتل خمسة جنود في هجوم على نقطة تفتيش شمال العراق"
        a = record(title, "2026-10-31", "https://ar.test/1?oc=5", "Iraq")
        b = record(title, "2026-10-31", "https://ar.test/1", "Iraq")
        self.assertEqual(collector.event_match(a, b), (True, 1.0, "same_url"))


class TemplateHeadlineTests(unittest.TestCase):
    def test_city_substitutions_in_a_template_headline_do_not_merge(self):
        # Haber 7 headlines merged into records d6732066a9e9 and db670aa3e63b.
        pairs = [
            ("Van'daki terör saldırısı", "Silvan'daki terör saldırısı"),
            ("Ankara'daki terör saldırısı", "Hakkari'deki terör saldırısı"),
            ("Bitlis'teki terör saldırısı", "İdlib'deki terör saldırısı"),
            ("Bitlis'te terör operasyonu", "Siirt'te terör operasyonu"),
            ("Counter-terrorism operation in Sirnak", "Counter-terrorism operation in Bitlis"),
        ]
        for title1, title2 in pairs:
            with self.subTest(title1=title1):
                self.assertFalse(match(title1, title2)[0])

    def test_one_haber7_batch_keeps_one_cluster_per_city(self):
        titles = ["Van'daki terör saldırısı", "Silvan'daki terör saldırısı", "Ankara'daki terör saldırısı",
                  "Hakkari'deki terör saldırısı", "Van'da terör saldırısı", "Hakkari'daki terör saldırısı"]
        records = [record(t, "2026-10-31", f"https://haber7.test/{n}", source="Haber 7") for n, t in enumerate(titles)]
        clusters = quietly(collector.deduplicate_events, records)
        self.assertEqual(len(clusters), 4, "Van, Silvan, Ankara and Hakkari")

    def test_wire_rewrites_and_translations_still_merge(self):
        pairs = [
            ("Liberadas cerca de 50 personas secuestradas en el noreste de RDC por un grupo vinculado a Estado Islámico",
             "Liberadas cerca de 50 pessoas sequestradas no nordeste da RDC por um grupo ligado ao Estado Islâmico"),
            ("Arrestado en Siria un destacado cabecilla de Estado Islámico por el ataque a una mezquita alauí en Homs",
             "Arrestado na Síria um destacado chefe do Estado Islâmico pelo ataque a uma mesquita alauíta em Homs"),
            ("Zim confirm loss of container ship attacked in Black Sea",
             "Zim Confirms Loss of Containership Attacked in Black Sea off Bulgaria"),
            ("22-year-old neo-Nazi arrested in Milan for planning attacks against synagogues and mosques",
             "22-year-old arrested in Milan for planning attacks on a synagogue and mosque"),
            ("Houthis launch cross-border raids on Saudi military positions",
             "Houthis launched cross border raids on Saudi military posts, sources say"),
            ("Attentat raciste de Trappes : Kévin Tessier s’entraînait au fusil à pompe, selon Mediapart",
             "Attentat raciste à Trappes : Kévin Tessier s’entraînait au fusil à pompe selon Médiapart"),
            ("Van'daki terör saldırısı", "Van'da terör saldırısı"),
        ]
        for title1, title2 in pairs:
            with self.subTest(title1=title1):
                self.assertEqual(match(title1, title2)[:1], (True,))
                self.assertEqual(match(title1, title2)[2], "very_high_title_similarity")

    def test_soft_hyphens_inside_words_do_not_split_them(self):
        soft, zero_width = "\N{SOFT HYPHEN}", "\N{ZERO WIDTH SPACE}"
        hyphenated = (f"Mut{soft}maß{soft}li{soft}che Sa{soft}bo{soft}teu{soft}re nach "
                      f"Starlink-{zero_width}Anschlag fest{soft}ge{soft}nom{soft}men")
        self.assertTrue(match("Mutmaßliche Saboteure nach Starlink-Anschlag festgenommen", hyphenated)[0])

    def test_headline_stems_drop_apostrophe_suffixes_and_elided_articles(self):
        self.assertEqual(collector.headline_stems({"van'daki", "van'da", "silvan'daki"}), {"van", "silvan"})
        self.assertEqual(collector.headline_stems({"l'attaque", "dell'attentato", "pakistan's", "'quoted'"}),
                         {"attaque", "attentato", "pakistan", "quoted"})


def full_scan_deduplicate_events(records):
    """deduplicate_events before its index: each record against every cluster
    of its 7-day window, newest first, until a 0.98 match."""
    rows = list(records)
    for row in rows:
        collector.ensure_event_metadata(row)
    rows.sort(key=lambda event: collector.event_datetime(event) or datetime.min.replace(tzinfo=timezone.utc))
    clusters = []
    for row in rows:
        when = collector.event_datetime(row)
        best, best_score, best_method = None, 0.0, None
        for cluster in reversed(clusters):
            then = collector.event_datetime(cluster)
            if when and then and (when - then).total_seconds() / 86400.0 > collector.MAX_DEDUP_WINDOW_DAYS:
                break
            matched, score, method = collector.event_match(row, cluster)
            if matched and score > best_score:
                best, best_score, best_method = cluster, score, method
                if score >= 0.98:
                    break
        if best is None:
            clusters.append(row)
        else:
            collector.merge_event(best, row, best_score, best_method)
    for cluster in clusters:
        collector.ensure_event_metadata(cluster)
    return clusters


# Real places and groups, as the feeds name them; invented outlets and people.
FIXTURE_PLACES = (("Kidal", "Mali"), ("Gao", "Mali"), ("Maiduguri", "Nigeria"), ("Zamfara", "Nigeria"),
                  ("Mogadishu", "Somalia"), ("Kismayo", "Somalia"), ("Peshawar", "Pakistan"), ("Quetta", "Pakistan"),
                  ("Kirkuk", "Iraq"), ("Mosul", "Iraq"), ("Idlib", "Syria"), ("Arauca", "Colombia"),
                  ("Diyarbakir", "Turkey"), ("Marseille", "France"))
FIXTURE_GROUPS = ("al-Shabaab", "Boko Haram", "JNIM", "Lakurawa", "ISIS", "PKK", "ELN", "Ansaroul Islam")
FIXTURE_OUTLETS = ("Sahel Wire", "Desert Post", "Frontline Daily", "Lake Chad Radio", "Harbour Gazette",
                   "Coastal Times")
FIXTURE_PEOPLE = ("Quillon Draym", "Ressa Vantorre", "Ilbert Moskar", "Taveny Orrel", "Odran Pelcq")
WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")


def candidate_fixture(incidents=145, seed=20261127):
    """About 1,000 feed candidates over four weeks, built to pair on every key
    primary_pair_supported accepts: a shared word (of the original headline
    too), the same link, the same headline, a headline extending another, the
    same original article. Also: dates past the 7-day window, other time
    zones, undated rows, stored clusters with related articles, and merges
    that put a major outlet's headline and link on a cluster. Most headline
    words are generic, as in real feeds, so the incidents stay apart."""
    rng = random.Random(seed)
    start = datetime(2026, 11, 1, 6, tzinfo=timezone.utc)
    rows, tokens = [], iter(range(1, 10 ** 6))

    def link(host="news.google.com"):
        token = next(tokens)
        return (f"https://news.google.com/rss/articles/CBMi{token:06d}?oc=5" if host == "news.google.com"
                else f"https://{host}/{token}")

    def add(title, moment, url, source, summary="", offset=0, **extra):
        published = moment.astimezone(timezone(timedelta(hours=offset))).isoformat() if moment else None
        row = {"id": f"c{len(rows):04d}", "title": title, "original_title": title, "summary": summary,
               "url": url, "source": source, "published": published,
               "category": "Attacks", "categories": ["Attacks"], **extra}
        rows.append(row)
        return row

    for number in range(incidents):
        place, country = FIXTURE_PLACES[number % len(FIXTURE_PLACES)]
        group = FIXTURE_GROUPS[(number * 3 + number // len(FIXTURE_PLACES)) % len(FIXTURE_GROUPS)]
        dead = 2 + number % 11
        outlet = FIXTURE_OUTLETS[number % len(FIXTURE_OUTLETS)]
        moment = start + timedelta(days=rng.randrange(18), hours=rng.randrange(24), minutes=rng.randrange(60))

        def later(hours):
            return moment + timedelta(hours=hours, minutes=rng.randrange(60))
        summary = f"{group} fighters attacked {place}, {country}; {dead} people were killed."
        base = f"{dead} killed in {place} attack"
        first = add(base, moment, link(), outlet, summary)
        add(f"{base} on {WEEKDAYS[number % 7]}", later(2), link(), FIXTURE_OUTLETS[(number + 1) % 6], summary)
        rewrite = add(f"{group} attack in {place} kills {dead}", later(3), link("wire.example"),
                      FIXTURE_OUTLETS[(number + 2) % 6], summary, offset=5 if number % 4 == 0 else 0)
        add(f"UPDATE: {base}", later(5), first["url"], outlet, summary)
        if number % 3 == 0:
            add(f"{place} : {dead} morts dans une attaque de {group}", later(4), link(), "Le Guetteur",
                f"Une attaque a fait {dead} morts.", original_language="fr")
        if number % 3 == 1:
            # Another script: only the link ties it to the rewrite.
            add(f"דיווח: מחבלים תקפו מוצב {number}", later(6), rewrite["url"], "Kol Hamidbar",
                original_language="he")
        if number % 5 in (0, 1):
            # A headline of generic words only and one extending it, in either order.
            short = f"Police arrest {number + 3} suspects"
            long_ = f"{short} in {place} raid"
            for step, title in enumerate((short, long_) if number % 5 == 0 else (long_, short)):
                add(title, later(8 + 2 * step), link("local.example"), FIXTURE_OUTLETS[(number + step) % 6])
        if number % 6 == 0:
            # One original article under two links and two spellings, generic words only.
            original, published = f"Police arrest {number + 2} suspects after attack", later(7)
            add(original, published, link(), "Sahel Wire")
            add(original + "!", published, link(), "Sahel Wire", original_title=original)
        if number % 7 == 0:
            # A major outlet's headline and link replace a minor one's in the
            # cluster; a later row shares only that link.
            add(f"{group} claims {place} attack, {dead} dead", later(11), link(), "Harbour Gazette", summary)
            major = add(f"{group} claims deadly attack in {place}", later(12), link("wire.example"), "Reuters",
                        summary)
            add(f"Атака {number}", later(14), major["url"], "Vostok Desk", original_language="ru")
        if number % 8 == 0:
            person = FIXTURE_PEOPLE[number % len(FIXTURE_PEOPLE)]
            add(f"Court charges {person} over {place} plot", later(20), link(), outlet,
                f"Prosecutors say {person} planned an attack in {place}.")
            add(f"{person} charged over {place} plot", later(22), link(), "Coastal Times",
                f"{person} appeared in court.")
        if number % 9 == 0:
            # The same link, then the same headline, more than a week later.
            add(base, later(24 * 9), first["url"], outlet, summary)
            add(base, later(24 * 10), link(), outlet, summary)
        if number % 10 == 0:
            # A stored cluster: English headline, original in French, related articles.
            add(f"{group} attack kills {dead} in {place}", later(1), link("wire.example"), "Associated Press",
                summary, original_title=f"Attaque de {group} à {place} : {dead} morts", original_language="fr",
                related_articles=[{"title": f"{place} attack toll rises to {dead}", "summary": summary,
                                   "url": link(), "source": "Desert Post", "published": later(2).isoformat()}],
                title_variants=[f"{place} attack toll rises to {dead}"], sources=["Associated Press", "Desert Post"])
    for number in range(6):
        add(f"Explosion reported near {FIXTURE_PLACES[number][0]} market", None, link(), "Lake Chad Radio")
    return rows


class IndexedClusteringTests(unittest.TestCase):
    """deduplicate_events compares a record only with the clusters it shares a
    key of primary_pair_supported with. The full scan took 309 s for 4,030
    records on 27 November; it must still give the same clusters."""

    def clusters(self, function, records):
        """(clusters as JSON, event_match calls)."""
        calls = []
        compare = collector.event_match

        def counted(incoming, existing):
            calls.append(1)
            return compare(incoming, existing)
        with patch.object(collector, "event_match", counted):
            result = quietly(function, copy.deepcopy(records))
        return json.dumps(result, ensure_ascii=False), len(calls)

    def test_about_a_thousand_candidates_give_the_clusters_of_the_full_scan(self):
        records = candidate_fixture()
        indexed, indexed_calls = self.clusters(collector.deduplicate_events, records)
        full, full_calls = self.clusters(full_scan_deduplicate_events, records)
        self.assertEqual(indexed, full)
        self.assertLess(len(json.loads(indexed)), len(records) / 3, "the fixture merges, it does not just pass")
        self.assertLess(indexed_calls * 10, full_calls)

    def test_a_merge_that_moves_a_cluster_date_moves_its_window_too(self):
        # merge_event keeps the smallest date string: another time zone can move a
        # cluster later, the first report of a stored cluster earlier.
        gao, bus = "https://sahel.test/gao-market", "https://desert.test/gao-bus"
        cases = {
            "a later time zone": ([
                record("Bomb kills 3 at Gao market", "2026-11-10", gao, "Mali", id="first"),
                record("UPDATE: Bomb kills 3 at Gao market", "2026-11-10", gao, "Mali", id="update",
                       published="2026-11-10T08:00:00-05:00"),
                # 7 days 1 hour after the first article, 6 days 22 hours after the update.
                record("Bomb kills 3 at Gao market", "2026-11-17", gao, "Mali", id="a-week-on",
                       published="2026-11-17T11:00:00+00:00"),
            ], ["first"]),
            "an earlier first report": ([
                record("Gunmen storm checkpoint near Kidal", "2026-11-05", "https://sahel.test/kidal", "Mali",
                       id="kidal"),
                record("Explosion at Gao bus station", "2026-11-10", bus, "Mali", id="stored",
                       first_reported="2026-11-01T09:00:00+00:00"),
                record("UPDATE: Explosion at Gao bus station", "2026-11-10", bus, "Mali", id="update",
                       published="2026-11-10T11:00:00+00:00"),
                # Five days after the Kidal article, but the newer cluster now dates from 1 November.
                record("Gunmen storm checkpoint near Kidal", "2026-11-10", "https://frontline.test/kidal", "Mali",
                       id="again", published="2026-11-10T12:00:00+00:00"),
            ], ["kidal", "stored", "again"]),
        }
        for case, (records, expected) in cases.items():
            with self.subTest(case):
                indexed, _ = self.clusters(collector.deduplicate_events, records)
                full, _ = self.clusters(full_scan_deduplicate_events, records)
                self.assertEqual(indexed, full)
                self.assertEqual([cluster["id"] for cluster in json.loads(indexed)], expected)

    # The rules of map_evidence_integrity that _dedup_pair_keys and _DedupIndex
    # mirror: how primary_pair_supported combines the headline, its words, the
    # link and the original article. words and original_article_key are not
    # pinned: the index calls them itself, so a change inside them reaches it.
    VETO_RULES = ("primary_pair_supported", "same_primary_identity", "same_original_article")
    VETO_SHA256 = "c5149f1301d21c16297e80aaa3d60bf99f7cb546455055537a9fbf44eff188a2"

    def test_event_match_accepts_no_pair_the_veto_refuses(self):
        # The index never offers such a pair, so no other rule may accept it.
        same = record("Gunmen storm checkpoint near Kidal", "2026-11-10", "https://sahel.test/kidal", "Mali")
        self.assertTrue(collector.event_match(same, copy.deepcopy(same))[0], "one article matches itself")
        with patch("map_evidence_integrity.primary_pair_supported", lambda left, right: False):
            self.assertFalse(collector.event_match(same, copy.deepcopy(same))[0])

    def test_the_veto_rules_the_index_mirrors_have_not_changed(self):
        # A new kind of pair accepted there, such as two spellings of one link,
        # would never be compared: those merges would stop with every other test green.
        source = "".join(inspect.getsource(getattr(map_evidence_integrity, name)) for name in self.VETO_RULES)
        self.assertEqual(hashlib.sha256(source.encode("utf-8")).hexdigest(), self.VETO_SHA256,
                         "map_evidence_integrity's veto changed: make collector._dedup_pair_keys and _DedupIndex "
                         "index every pair it can now accept, then update VETO_SHA256")


class AlreadyHeldArticleTests(unittest.TestCase):
    GNEWS = "https://news.google.com/rss/articles/"

    def setUp(self):
        collector.COLLECTION_STATS.clear()
        self.existing = record("Attack on the embassy in Belgrade", "2026-10-28", "https://outlet.test/belgrade",
                               "Serbia", ai_selection_complete=True,
                               related_articles=[{"title": "Embassy attacked in Belgrade", "summary": "s",
                                                  "url": self.GNEWS + "CBMiAAA?oc=5", "source": "Wire",
                                                  "published": "2026-10-28T12:00:00+00:00"}])

    def test_a_refetched_article_with_an_edited_headline_is_not_reviewed_again(self):
        fresh = [
            record("UPDATE: Embassy attacked in Belgrade, one wounded", "2026-10-28", self.GNEWS + "CBMiAAA?oc=5", "Serbia"),
            record("Attack on the embassy in Belgrade - Outlet", "2026-10-28", "https://outlet.test/belgrade/", "Serbia"),
            record("Another attack elsewhere", "2026-10-28", "https://outlet.test/other", "Serbia"),
        ]
        pending = quietly(collector.exclude_reviewed_articles, fresh, [self.existing])
        self.assertEqual([e["url"] for e in pending], ["https://outlet.test/other"])
        self.assertEqual(collector.COLLECTION_STATS["already_reviewed_articles"], 2)

    def test_only_reviewed_records_hold_their_links(self):
        # Same rule as the fingerprints: a record Gemini never reviewed does not block.
        self.existing["ai_selection_complete"] = False
        fresh = [record("UPDATE: Embassy attacked", "2026-10-28", self.GNEWS + "CBMiAAA?oc=5", "Serbia")]
        self.assertEqual(len(quietly(collector.exclude_reviewed_articles, fresh, [self.existing])), 1)

    def test_the_daily_queue_drops_a_fresh_copy_of_a_queued_link(self):
        now = datetime(2026, 10, 29, 9, 0, tzinfo=timezone.utc)
        queued = record("Gunmen attack police post in Kidal", "2026-10-28", "https://outlet.test/kidal", "Mali",
                        related_articles=[{"title": "Kidal police post attacked", "summary": "",
                                           "url": self.GNEWS + "CBMiKID?oc=5", "source": "Wire",
                                           "published": "2026-10-28T11:00:00+00:00"}])
        fresh = [
            # Same links, headline edited since it was queued.
            record("Gunmen attack police post in Kidal, two killed", "2026-10-28", "https://outlet.test/kidal", "Mali"),
            record("Kidal: police post attacked overnight", "2026-10-28", self.GNEWS + "CBMiKID?oc=7", "Mali"),
            record("Bomb defused in Gao market", "2026-10-28", "https://outlet.test/gao", "Mali"),
        ]
        saved = collector.deduplicate_events
        collector.deduplicate_events = lambda rows: rows
        try:
            recent, backlog, _ = daily_pipeline.prepare(fresh, [queued], [], collector, now)
        finally:
            collector.deduplicate_events = saved
        self.assertEqual([e["url"] for e in recent], ["https://outlet.test/kidal", "https://outlet.test/gao"])
        self.assertIs(recent[0], queued, "the queued cluster itself is kept unchanged")
        self.assertEqual(backlog, [])


class AliasChainTests(unittest.TestCase):
    def test_an_alias_to_a_merged_incident_is_re_pointed_not_dropped(self):
        state = {"version": 1, "reviewed": {},
                 "aliases": {"inc-a": "inc-b", "inc-b": "inc-c", "inc-x": "inc-gone",
                             "inc-loop1": "inc-loop2", "inc-loop2": "inc-loop1"}}
        events = [{"id": "e1", "incident_id": "inc-c"}, {"id": "e2", "incident_id": "inc-loop1"}]
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "state.json"
            collector.save_incident_state(state, events, path)
            saved = collector.load_incident_state(path)
        self.assertEqual(saved["aliases"], {"inc-a": "inc-c", "inc-b": "inc-c", "inc-loop2": "inc-loop1"})
        self.assertEqual(collector.resolve_incident_alias("inc-a", saved["aliases"]), "inc-c")


class Response:
    def __init__(self, status):
        self.status_code, self.headers = status, {}

    def raise_for_status(self):
        if self.status_code >= 400:
            raise collector.requests.HTTPError(str(self.status_code))


class GoogleNewsWaveMemoTests(unittest.TestCase):
    def setUp(self):
        self.saved = (collector.session, collector.time, collector._collect_all_once,
                      collector.COLLECTION_STARTED, collector.SERVER_ERROR_STREAK)
        self.requested = []
        self.replies = {}
        collector.time = SimpleNamespace(sleep=lambda seconds: None, monotonic=time.monotonic)
        collector.COLLECTION_STARTED = time.monotonic()

        def get(url, timeout):
            self.requested.append(url)
            statuses = self.replies.get(url)
            return Response(statuses.pop(0) if statuses else 200)
        collector.session = SimpleNamespace(get=get)

    def tearDown(self):
        (collector.session, collector.time, collector._collect_all_once,
         collector.COLLECTION_STARTED, collector.SERVER_ERROR_STREAK) = self.saved
        collector.QUERY_STATS.clear()

    def test_a_repeated_url_is_requested_once_per_wave(self):
        url, other, failing = ("https://news.google.com/rss/search?q=" + q for q in ("isis", "pkk", "down"))
        self.replies[failing] = [503, 503, 200]
        answers = []

        def wave(days):
            for each in (url, other, url, failing, failing, url):
                answers.append(collector._request_google_news_network(each))
            return dict(collector.QUERY_STATS)
        collector._collect_all_once = wave

        stats = quietly(collector.collect_all, 3)

        # The failed query was not remembered: its second call asked Google again.
        self.assertEqual(self.requested, [url, other, failing, failing, failing])
        self.assertIs(answers[2], answers[0])
        self.assertIs(answers[5], answers[0])
        self.assertIsNone(answers[3])
        self.assertEqual(answers[4].status_code, 200)
        self.assertEqual(stats["deduplicated_urls"], 2)
        self.assertEqual(stats["successful"], 5, "memo answers still count as successful queries")
        self.assertEqual(stats["failed"], 1)
        self.assertIsNone(collector.GOOGLE_NEWS_WAVE_RESPONSES, "released after the wave")

    def test_a_retry_wave_asks_google_again(self):
        url = "https://news.google.com/rss/search?q=isis"
        waves = []

        def wave(days):
            waves.append(dict(collector.GOOGLE_NEWS_WAVE_RESPONSES))
            collector._request_google_news_network(url)
            collector._request_google_news_network(url)
            if len(waves) == 1:
                raise RuntimeError("Too many Google News queries failed (70/100).")
            return dict(collector.QUERY_STATS)
        collector._collect_all_once = wave

        stats = quietly(collector.collect_all, 3)

        self.assertEqual(waves, [{}, {}], "every wave starts with an empty memo")
        self.assertEqual(self.requested, [url, url])
        self.assertEqual(stats["deduplicated_urls"], 1)

    def test_outside_a_collection_nothing_is_remembered(self):
        url = "https://news.google.com/rss/search?q=isis"
        collector._request_google_news_network(url)
        collector._request_google_news_network(url)
        self.assertEqual(self.requested, [url, url])
        self.assertEqual(collector.QUERY_STATS["deduplicated_urls"], 0)


if __name__ == "__main__":
    unittest.main()

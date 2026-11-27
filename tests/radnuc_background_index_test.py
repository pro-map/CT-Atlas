"""The DATABASE reader's date indexes remain small and range-searchable."""
import importlib.util
import re
import sqlite3
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("sync_background_indexes", "tools/sync_background_corpus.py")
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)

# The production table and its plain indexes, as sqlite_master listed them in the D1
# database ct-atlas-background-articles on 27 Nov 2026. No script in this repository
# creates these indexes, and the database has no statistics (ANALYZE never ran): with
# them, SQLite prefers idx_ba_kind to the RadNuc date indexes unless a query names its
# index. The fixture has them so that the plans below are production's plans.
PRODUCTION_TABLE = """CREATE TABLE background_articles (
  url TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  summary TEXT,
  source TEXT,
  published TEXT,
  category TEXT,
  categories TEXT,
  actor_group TEXT,
  primary_event_type TEXT,
  original_language TEXT,
  ai_relevance_score INTEGER,
  ai_relevance_reason TEXT,
  collected_at TEXT NOT NULL
, kind TEXT NOT NULL DEFAULT 'rejected_candidate', country TEXT, region TEXT, parent_event_id TEXT, parent_incident_id TEXT)"""
PRODUCTION_PLAIN_INDEXES = (
    "CREATE INDEX idx_background_articles_published ON background_articles(published)",
    "CREATE INDEX idx_background_articles_category ON background_articles(category)",
    "CREATE INDEX idx_background_articles_actor_group ON background_articles(actor_group)",
    "CREATE INDEX idx_ba_collected_at ON background_articles(collected_at)",
    "CREATE INDEX idx_ba_kind ON background_articles(kind)",
    "CREATE INDEX idx_ba_country ON background_articles(country)",
    "CREATE INDEX idx_ba_parent_incident ON background_articles(parent_incident_id)",
)
PERIOD_BOUNDS = ("2026-10-12T11:00:00Z", "2026-10-13T11:00:00Z")
PARIS_DAY_BOUNDS = ("2026-10-12T22:00:00Z", "2026-10-13T22:00:00Z")


def production_fixture():
    db = sqlite3.connect(":memory:")
    db.execute(PRODUCTION_TABLE)
    db.executemany(
        "INSERT INTO background_articles (url, title, kind, category, primary_event_type, published, collected_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        [(f"https://archive.test/{n}", "Incident report", "archived_incident", "Attacks", "ATTACK",
          "2026-10-13T08:00:00Z", "2026-10-13T10:00:00Z") for n in range(200)]
        + [(f"https://radnuc.test/{n}", "Regulator guidance", "radnuc_background", "Radiological/Nuclear",
            "BACKGROUND_INFO", published, "2026-10-13T10:00:00+00:00")
           for n, published in enumerate(["2026-10-12T23:46:00Z", "", None, "invalid"])],
    )
    for sql in PRODUCTION_PLAIN_INDEXES + sync.RADNUC_BACKGROUND_INDEXES:
        db.execute(sql)
    return db


class RadNucBackgroundIndexTests(unittest.TestCase):
    def setUp(self):
        self.db = production_fixture()

    def tearDown(self):
        self.db.close()

    def reader_sql(self, name, period_sql=None):
        source = Path("cloudflare-worker/database-query.js").read_text(encoding="utf-8")
        values = {
            "BACKGROUND_DATE_SQL": re.search(r'const BACKGROUND_DATE_SQL = "([^"]+)";', source).group(1),
            "BACKGROUND_SCOPE_SQL": re.search(r'const BACKGROUND_SCOPE_SQL = `([^`]+)`;', source).group(1),
            "MAX_BACKGROUND_RESULTS": re.search(r'const MAX_BACKGROUND_RESULTS = (\d+);', source).group(1),
            "periodSql": period_sql or re.search(r'const periodSql = filters.periodDays \? `([^`]+)`', source).group(1),
        }
        sql = re.search(rf'const {name} = `([^`]+)`;', source).group(1)
        for _ in range(2):
            for key, value in values.items():
                sql = sql.replace("${" + key + "}", value)
        self.assertNotIn("${", sql)
        return sql

    def plan(self, sql, bounds):
        """The table steps of a query's plan: one SEARCH or SCAN of background_articles each."""
        rows = self.db.execute("EXPLAIN QUERY PLAN " + sql, bounds).fetchall()
        return [row[3] for row in rows if "background_articles" in row[3]]

    def test_index_creation_is_idempotent_and_excludes_other_archive_kinds(self):
        for sql in sync.RADNUC_BACKGROUND_INDEXES:
            self.db.execute(sql)
        indexes = {row[1] for row in self.db.execute("PRAGMA index_list(background_articles)")}
        self.assertIn("idx_radnuc_background_published", indexes)
        self.assertIn("idx_radnuc_background_collected", indexes)
        # Invalid or absent publication dates still fall back to collection.
        expression = "COALESCE(julianday(NULLIF(TRIM(published), '')), julianday(collected_at))"
        count = self.db.execute(
            f"SELECT COUNT(*) FROM background_articles WHERE kind = 'radnuc_background' "
            f"AND {expression} >= julianday(?) AND {expression} < julianday(?)",
            ("2026-10-12T22:00:00Z", "2026-10-13T22:00:00Z"),
        ).fetchone()[0]
        self.assertEqual(count, 4)

    def test_actual_worker_date_expression_uses_publication_range_index(self):
        source = Path("cloudflare-worker/database-query.js").read_text(encoding="utf-8")
        expression = re.search(r'const BACKGROUND_DATE_SQL = "([^"]+)";', source).group(1)
        self.assertIn(expression, sync.RADNUC_BACKGROUND_INDEXES[0])
        steps = self.plan(self.reader_sql("itemsSql"), PERIOD_BOUNDS)
        self.assertEqual(len(steps), 1, steps)
        self.assertTrue(steps[0].startswith("SEARCH background_articles USING INDEX idx_radnuc_background_published"),
                        f"the list reads its period through the publication index, not {steps[0]}")

    def test_paris_daily_additions_use_collection_range_index(self):
        steps = self.plan(self.reader_sql("countSql"), PERIOD_BOUNDS + PARIS_DAY_BOUNDS)
        self.assertEqual(len(steps), 2, steps)
        self.assertTrue(steps[0].startswith("SEARCH background_articles USING INDEX idx_radnuc_background_published"),
                        f"the period total reads the publication index, not {steps[0]}")
        self.assertTrue(steps[1].startswith("SEARCH background_articles USING INDEX idx_radnuc_background_collected"),
                        f"the added-today count reads the collection index, not {steps[1]}")

    def test_a_list_without_a_period_still_reads_the_publication_index(self):
        sql = self.reader_sql("itemsSql", period_sql="1 = 1")
        steps = self.plan(sql, ())
        self.assertEqual(len(steps), 1, steps)
        self.assertTrue(steps[0].startswith("SCAN background_articles USING INDEX idx_radnuc_background_published"),
                        f"the whole RadNuc list still reads the publication index, not {steps[0]}")
        self.assertEqual(len(self.db.execute(sql).fetchall()), 4)
        counts = self.db.execute(self.reader_sql("countSql", period_sql="1 = 1"), PARIS_DAY_BOUNDS).fetchone()
        self.assertEqual(counts, (4, 4))

    def test_a_missing_index_fails_the_query_instead_of_reading_every_row(self):
        # The Worker reports such a failure as "background unavailable" (database-background.test.cjs).
        for index, query, bounds in [("idx_radnuc_background_published", "itemsSql", PERIOD_BOUNDS),
                                     ("idx_radnuc_background_collected", "countSql", PERIOD_BOUNDS + PARIS_DAY_BOUNDS)]:
            with self.subTest(index=index):
                db = production_fixture()
                try:
                    db.execute(f"DROP INDEX {index}")
                    with self.assertRaisesRegex(sqlite3.OperationalError, f"no such index: {index}"):
                        db.execute(self.reader_sql(query), bounds)
                finally:
                    db.close()

    def test_actual_reader_counts_publication_and_collection_separately(self):
        bounds = PERIOD_BOUNDS + PARIS_DAY_BOUNDS
        counts = self.db.execute(self.reader_sql("countSql"), bounds).fetchone()
        self.assertEqual(counts, (4, 4))
        bounds = ("2026-10-13T00:00:00Z", "2026-10-13T11:00:00Z") + PARIS_DAY_BOUNDS
        counts = self.db.execute(self.reader_sql("countSql"), bounds).fetchone()
        self.assertEqual(counts, (3, 4), "publication period cannot hide today's earlier-publication additions")


if __name__ == "__main__":
    unittest.main()

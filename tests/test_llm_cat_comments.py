"""Key-less unit tests for the #307 cat-comment generation cycle (no network, no API key):
export_comment_inputs (material merge), cat_comments (render / validate / batch+single runs on a fake
transport / ledger + cache behaviour), export_comment_sql (idempotent SQL, applied twice to a real
schema). Run: uv run python3 -m pytest tests/test_llm_cat_comments.py"""
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "scripts", "llm"))

import cat_comments  # noqa: E402
import export_comment_inputs  # noqa: E402
import export_comment_sql  # noqa: E402
import export_sites  # noqa: E402
import judge  # noqa: E402

REC = {"id": "sample-1", "url": "https://example.org/", "name": "手作りパンの店",
       "description_ja": "小さなパン屋のサイト。", "description_en": "A small bakery site.",
       "title": "手作りパンの店", "meta_description": "毎朝焼くパンの紹介",
       "lang": "ja",
       "body_excerpt": "--- page: https://example.org/ ---\n店主が毎朝4時に起きて焼いています。通販はしていません。"
                       "\n--- page: https://example.org/about ---\n2010年から同じ場所で営業。店主の名前は山田です。",
       "features": {}}

GOOD = {"shiro": "運営者は店主の山田さんで、問い合わせ先も明記されています。",
        "kuro": "毎朝焼くパンの一覧を自前で更新している。",
        "yomogi": "2010年から同じ場所で続いているのがすごいにゃ。"}


def msg(obj, usage=None):
    return {"stop_reason": "end_turn",
            "content": [{"type": "text", "text": json.dumps(obj, ensure_ascii=False)}],
            "usage": usage or {"input_tokens": 3000, "output_tokens": 200,
                               "cache_creation_input_tokens": 900, "cache_read_input_tokens": 0}}


class ExportInputsTests(unittest.TestCase):
    def test_merge_reference_and_about(self):
        cands = [{"id": "a", "url": "https://a.example/", "title": "A", "meta_description": "meta",
                  "lang": None, "body_excerpt": "", "features": {"source": "stored fetch result"}}]
        refs = [{"id": "a", "name": "えー", "description_ja": "紹介文", "description_en": "Desc",
                 "categories": [], "country_code": None, "region_code": None}]
        about = {"a": {"id": "a", "body_excerpt": "--- page: https://a.example/ ---\n本文"}}
        (rec,) = export_comment_inputs.build(cands, refs, about)
        self.assertEqual(rec["name"], "えー")
        self.assertEqual(rec["description_ja"], "紹介文")
        self.assertIn("--- page:", rec["body_excerpt"])
        (plain,) = export_comment_inputs.build(cands, refs)
        self.assertEqual(plain["body_excerpt"], "")


class MaterialTests(unittest.TestCase):
    def test_render_shows_description_and_pages_and_defangs(self):
        text = cat_comments.render_material(dict(REC, body_excerpt="本文 <b>太字</b>"))
        self.assertIn("existing_description_ja: 小さなパン屋のサイト。", text)
        self.assertIn("＜b＞", text)
        self.assertNotIn("<b>", text)
        text2 = cat_comments.render_material(REC)
        self.assertIn("--- page: https://example.org/about ---", text2)

    def test_has_material(self):
        self.assertTrue(cat_comments.has_material(REC))
        self.assertTrue(cat_comments.has_material({"body_excerpt": "", "meta_description": "x"}))
        self.assertFalse(cat_comments.has_material({"body_excerpt": " ", "meta_description": None}))
        self.assertFalse(cat_comments.has_material({"body_excerpt": "", "meta_description": ""}))

    def test_key_stable_and_changes_with_material(self):
        gen = _gen(self)
        k1 = gen.key(REC)
        self.assertEqual(k1, gen.key(dict(REC)))
        self.assertNotEqual(k1, gen.key(dict(REC, body_excerpt="別の本文")))


class ValidateTests(unittest.TestCase):
    def test_good(self):
        out, problem = cat_comments.validate_comments(GOOD, REC)
        self.assertIsNone(problem)
        self.assertEqual(out, GOOD)

    def test_cat_ending_only_for_yomogi(self):
        for cat in ("kuro", "shiro"):
            for tail in ("にゃ。", "ニャ。", "にゃん。", "だにゃ", "にゃあ。", "にゃ〜。", "にゃ！", "にゃ」。"):
                out, problem = cat_comments.validate_comments(dict(GOOD, **{cat: "パンの一覧を更新している" + tail}), REC)
                self.assertIsNone(out, (cat, tail))
                self.assertIn("cat-like", problem)

    def test_cat_word_mid_sentence_is_valid(self):
        for cat in ("kuro", "shiro"):
            for text in ("こんにゃくの産地を紹介している。", "ニャンコ先生のグッズを扱っている。", "ニヤリとする小ネタを載せている。",
                         "ミニヤードの設計図を公開している。", "ホニャララ駅の写真を載せています。"):
                out, problem = cat_comments.validate_comments(dict(GOOD, **{cat: text}), REC)
                self.assertIsNone(problem, (cat, text))
        out, problem = cat_comments.validate_comments(dict(GOOD, shiro="運営者は山田さんで、問い合わせ先も明記されています。"), REC)
        self.assertIsNone(problem)
        out, problem = cat_comments.validate_comments(GOOD, REC)  # yomogi ends with にゃ
        self.assertIsNone(problem)

    def test_residence_is_invalid_for_every_cat_and_coexists_with_ending_check(self):
        for cat in cat_comments.CATS:
            out, problem = cat_comments.validate_comments(dict(GOOD, **{cat: "埼玉県在住の個人が運営している。"}), REC)
            self.assertIsNone(out, cat)
            self.assertIn("在住", problem)
        out, problem = cat_comments.validate_comments(dict(GOOD, kuro="都内在住者のブログだにゃ"), REC)
        self.assertIsNone(out)
        out, problem = cat_comments.validate_comments(dict(GOOD, kuro="パンの一覧を載せているにゃ。"), REC)
        self.assertIn("cat-like", problem)
        self.assertIsNone(cat_comments.validate_comments(GOOD, REC)[1])  # yomogi's own ending is still fine

    def test_no_false_positive_on_ordinary_words(self):
        for text in ("こんにゃくの産地を紹介している。", "住所と現在の営業時間を載せている。", "存在しない駅の写真を集めている。",
                     "居住区ごとの防災マップを公開している。", "ニャンコ先生のグッズを扱っている。"):
            out, problem = cat_comments.validate_comments(dict(GOOD, kuro=text), REC)
            self.assertIsNone(problem, text)

    def test_system_prompt_states_the_quality_rules(self):
        s = cat_comments.SYSTEM
        for kw in ("住所", "開庁時間", "法人番号", "null for shiro",
                   "PRIVACY", "在住", "employer", "e-mail address",
                   "ONE concrete particular", "null for kuro",
                   "never add a claim the material lacks", "長年", "一人で",
                   "all-null answer", "never pad"):
            self.assertIn(kw, s, kw)

    def test_all_null_is_no_comment_not_an_error(self):
        out, problem = cat_comments.validate_comments({"shiro": None, "kuro": None, "yomogi": None}, REC)
        self.assertIsNone(problem)
        self.assertEqual(out, {})

    def test_too_long(self):
        out, problem = cat_comments.validate_comments(dict(GOOD, kuro="あ" * 61), REC)
        self.assertIsNone(out)
        self.assertIn("max", problem)

    def test_repeats_description(self):
        out, problem = cat_comments.validate_comments(dict(GOOD, shiro="小さなパン屋のサイト。"), REC)
        self.assertIsNone(out)
        self.assertIn("repeats the listed description", problem)

    def test_repeats_another_cat(self):
        out, problem = cat_comments.validate_comments(dict(GOOD, yomogi=GOOD["kuro"]), REC)
        self.assertIsNone(out)
        self.assertIn("another cat", problem)

    def test_bad_shape(self):
        for bad in ({"shiro": "x"}, {"shiro": "x", "kuro": None, "yomogi": None, "mike": "y"},
                    {"shiro": 3, "kuro": None, "yomogi": None}, {"shiro": " ", "kuro": None, "yomogi": None},
                    ["not", "a", "dict"]):
            out, problem = cat_comments.validate_comments(bad, REC)
            self.assertIsNone(out, bad)
            self.assertIsNotNone(problem, bad)


def _gen(case, **over):
    tmp = tempfile.mkdtemp()
    argv = ["inputs.jsonl", "--var-dir", os.path.join(tmp, "var"),
            "--ledger", os.path.join(tmp, "ledger.jsonl"), "--poll-seconds", "0"]
    for k, v in over.items():
        argv += [k, v]
    a = cat_comments.make_parser().parse_args(argv)
    a.model = judge.MODELS.get(a.model, a.model)
    a.cache_dir = os.path.join(a.var_dir, "cat-comment-cache")
    gen = cat_comments.CommentGen(a)
    gen.ledger.ensure_ready(a.cache_dir, True)
    case.addCleanup(lambda: None)
    return gen


class FakeTransport:
    """judge.http's shape. Serves one batch whose results are the given per-id objects (or raw errors)."""

    def __init__(self, objects):
        self.objects = objects      # {site id: output object | Exception marker}
        self.submits = 0

    def __call__(self, method, url, body=None, raw=False):
        if method == "POST" and url.endswith("/batches"):
            self.submits += 1
            self.reqs = body["requests"]
            return {"id": "batch_fake"}
        if method == "GET" and url.endswith("/batches/batch_fake"):
            return {"processing_status": "ended", "results_url": "https://api.example/results"}
        if method == "GET" and raw:
            lines = []
            for r in self.reqs:
                obj = self.objects[r["custom_id"]]
                lines.append(json.dumps({"custom_id": r["custom_id"],
                                         "result": {"type": "succeeded", "message": msg(obj)}}))
            return "\n".join(lines)
        raise AssertionError(f"unexpected call {method} {url}")


class BatchRunTests(unittest.TestCase):
    def test_batch_end_to_end_and_cache(self):
        gen = _gen(self)
        fake = FakeTransport({"sample-1": GOOD})
        out = gen.run_batch([REC], http_fn=fake)
        self.assertEqual(fake.submits, 1)
        (r,) = out
        self.assertIsNone(r["error"])
        self.assertEqual(r["comments"], GOOD)
        self.assertGreater(gen.ledger.total(), 0)
        # second run: all cached, nothing submitted again
        out2 = gen.run_batch([REC], http_fn=fake)
        self.assertEqual(fake.submits, 1)
        self.assertTrue(out2[0]["cached"])
        self.assertEqual(out2[0]["comments"], GOOD)

    def test_batch_invalid_output_is_an_error_and_not_cached(self):
        gen = _gen(self)
        fake = FakeTransport({"sample-1": dict(GOOD, kuro="あ" * 61)})
        (r,) = gen.run_batch([REC], http_fn=fake)
        self.assertIsNotNone(r["error"])
        self.assertIsNone(r["comments"])
        (r2,) = gen.run_batch([REC], http_fn=fake)   # not cached: submitted again
        self.assertEqual(fake.submits, 2)
        self.assertIsNotNone(r2["error"])

    def test_unsettled_state_refuses_a_new_batch(self):
        gen = _gen(self)
        state_dir = os.path.join(gen.args.var_dir, "cat-comment-batches")
        os.makedirs(state_dir, exist_ok=True)
        judge.write_state(os.path.join(state_dir, "pending-x.json"),
                          {"model": gen.model, "reserved_usd": 0.1, "tag": "x", "batch_id": None,
                           "ids": ["sample-1"], "settled": False})
        with self.assertRaises(SystemExit):
            gen.run_batch([REC], http_fn=FakeTransport({"sample-1": GOOD}))


class SingleRunTests(unittest.TestCase):
    def test_single_with_retry(self):
        gen = _gen(self)
        calls = []

        def fake(method, url, body=None, raw=False):
            calls.append(body)
            return msg(dict(GOOD, kuro="あ" * 61)) if len(calls) == 1 else msg(GOOD)

        r = gen.gen_one(REC, fake)
        self.assertEqual(len(calls), 2)
        self.assertIsNone(r["error"])
        self.assertEqual(r["comments"], GOOD)
        self.assertEqual(calls[0]["thinking"], {"type": "disabled"})   # thinking off (design)


def _comment_ledger(tmp, budget_month, rows=()):
    path = os.path.join(tmp, "ledger.jsonl")
    with open(path, "w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r) + "\n")
    return cat_comments.CommentLedger(path, 1000.0, 100000.0, budget_month)


def _call_row(cost, ts):
    return {"kind": "call", "run": "r", "id": "x", "model": "m", "mode": "batch",
            "cost_usd": cost, "ts": ts}


class MonthBudgetTests(unittest.TestCase):
    """The monthly cap (docs: --budget-month, default the shared 100 USD) is enforced on this stage's
    path via judge.Ledger.month_total, at the same guard points as the run / total budgets."""

    def test_default_is_the_shared_cap(self):
        a = cat_comments.make_parser().parse_args(["inputs.jsonl"])
        self.assertEqual(a.budget_month, 100.0)
        gen = _gen(self)
        self.assertIsInstance(gen.ledger, cat_comments.CommentLedger)
        self.assertEqual(gen.ledger.budget_month, 100.0)

    def test_month_cap_blocks_check_and_reserve(self):
        month = cat_comments.current_month()
        led = _comment_ledger(tempfile.mkdtemp(), 10.0, [_call_row(9.5, month + "-15T00:00:00Z")])
        led.check(0.4)                                   # 9.5 + 0.4 <= 10: allowed
        with self.assertRaises(judge.BudgetExceeded):
            led.check(1.0)                               # 9.5 + 1.0 > 10: stopped
        with self.assertRaises(judge.BudgetExceeded):
            led.reserve(1.0, "tag-month")                # the reserve path is guarded too

    def test_month_cap_counts_open_reservations_net_of_releases(self):
        month = cat_comments.current_month()
        rows = [{"kind": "reserve", "batch": "b1", "usd": 8.0, "ts": month + "-02T00:00:00Z"},
                {"kind": "release", "batch": "b1", "usd": 3.0, "ts": month + "-03T00:00:00Z"}]
        led = _comment_ledger(tempfile.mkdtemp(), 10.0, rows)
        self.assertAlmostEqual(led.month_total(month), 5.0)
        led.check(4.0)
        with self.assertRaises(judge.BudgetExceeded):
            led.check(6.0)

    def test_month_cap_ignores_other_months(self):
        led = _comment_ledger(tempfile.mkdtemp(), 10.0, [_call_row(50.0, "2020-01-15T00:00:00Z")])
        led.check(1.0)                                   # last month's spend does not block this month


class LedgerReadyTests(unittest.TestCase):
    """A missing ledger must be detected from this stage's own batch state too, not only judge's dirs."""

    def _args(self, tmp):
        var = os.path.join(tmp, "var")
        argv = ["inputs.jsonl", "--var-dir", var, "--ledger", os.path.join(tmp, "ledger.jsonl")]
        a = cat_comments.make_parser().parse_args(argv)
        a.model = judge.MODELS.get(a.model, a.model)
        a.cache_dir = os.path.join(var, "cat-comment-cache")
        return a

    def test_missing_ledger_with_batch_state_refuses_to_start(self):
        tmp = tempfile.mkdtemp()
        a = self._args(tmp)
        state = os.path.join(a.var_dir, "cat-comment-batches")
        os.makedirs(state)
        with open(os.path.join(state, "batch_x.json"), "w", encoding="utf-8") as f:
            f.write("{}")
        gen = cat_comments.CommentGen(a)
        with self.assertRaises(judge.LedgerError):
            cat_comments.ensure_ledger_ready(gen, a)
        self.assertFalse(os.path.exists(gen.ledger.path))
        # nothing left behind: the ledger is initialised instead
        os.remove(os.path.join(state, "batch_x.json"))
        cat_comments.ensure_ledger_ready(gen, a)
        self.assertTrue(os.path.exists(gen.ledger.path))

    def test_init_ledger_bypasses_the_refusal_on_purpose(self):
        tmp = tempfile.mkdtemp()
        a = self._args(tmp)
        a.init_ledger = True
        state = os.path.join(a.var_dir, "cat-comment-batches")
        os.makedirs(state)
        with open(os.path.join(state, "batch_x.json"), "w", encoding="utf-8") as f:
            f.write("{}")
        gen = cat_comments.CommentGen(a)
        cat_comments.ensure_ledger_ready(gen, a)
        self.assertTrue(os.path.exists(gen.ledger.path))


class SqlTests(unittest.TestCase):
    RESULTS = [{"id": "sample-1", "model": "claude-haiku-5-5", "input_hash": "h1",
                "comments": GOOD, "error": None, "generated_at": "2026-12-05T00:00:00Z"},
               {"id": "sample-2", "model": "claude-haiku-5-5", "input_hash": "h2",
                "comments": {"shiro": "白だけの一言です。"}, "error": None,
                "generated_at": "2026-12-05T00:00:00Z"},
               {"id": "sample-3", "model": "claude-haiku-5-5", "input_hash": "h3",
                "comments": {}, "error": None, "generated_at": "2026-12-05T00:00:00Z"},
               {"id": "sample-4", "model": "claude-haiku-5-5", "input_hash": None,
                "comments": None, "error": "bad", "generated_at": None}]

    def test_build_counts(self):
        sql, stats = export_comment_sql.build(self.RESULTS)
        self.assertEqual((stats["rows"], stats["sites"], stats["no_comments"], stats["invalid"]), (4, 2, 1, 1))
        self.assertEqual(sql.count("INSERT INTO site_comments"), 4)

    def test_apply_twice_is_idempotent_and_hash_change_updates(self):
        db = export_sites.load_db()
        sql, _ = export_comment_sql.build(self.RESULTS)
        db.executescript(sql)
        db.executescript(sql)
        rows = db.execute("SELECT site_id, cat, text_ja FROM site_comments ORDER BY site_id, cat").fetchall()
        self.assertEqual(len(rows), 4)
        changed = [dict(r, input_hash="h1b", comments=dict(GOOD, kuro="差し替え後の黒猫の一言。"))
                   if r["id"] == "sample-1" else r for r in self.RESULTS]
        sql2, _ = export_comment_sql.build(changed)
        db.executescript(sql2)
        rows2 = db.execute("SELECT text_ja FROM site_comments WHERE site_id='sample-1' AND cat='kuro'").fetchall()
        self.assertEqual(rows2, [("差し替え後の黒猫の一言。",)])
        self.assertEqual(db.execute("SELECT COUNT(*) FROM site_comments").fetchone()[0], 4)
        db.close()

    def test_current_skips_unchanged(self):
        current = {("sample-1", "shiro"): "h1", ("sample-1", "kuro"): "h1", ("sample-1", "yomogi"): "h1"}
        sql, stats = export_comment_sql.build(self.RESULTS, current)
        self.assertEqual(stats["unchanged"], 3)
        self.assertEqual(stats["rows"], 1)
        self.assertIn("sample-2", sql)
        self.assertNotIn("sample-1", sql)


class MainTests(unittest.TestCase):
    def test_main_dry_run_and_batch_with_fake_transport(self):
        tmp = tempfile.mkdtemp()
        inp = os.path.join(tmp, "inputs.jsonl")
        with open(inp, "w", encoding="utf-8") as f:
            f.write(json.dumps(REC, ensure_ascii=False) + "\n")
            f.write(json.dumps(dict(REC, id="sample-9", body_excerpt="", meta_description=None),
                               ensure_ascii=False) + "\n")
        out = os.path.join(tmp, "results.json")
        base = [inp, "--var-dir", os.path.join(tmp, "var"), "--ledger", os.path.join(tmp, "ledger.jsonl"),
                "--out", out, "--poll-seconds", "0"]
        self.assertEqual(cat_comments.main(base + ["--dry-run"]), 0)
        fake = FakeTransport({"sample-1": GOOD})
        self.assertEqual(cat_comments.main(base, http_fn=fake), 0)
        with open(out, encoding="utf-8") as f:
            results = json.load(f)
        by_id = {r["id"]: r for r in results}
        self.assertEqual(by_id["sample-1"]["comments"], GOOD)
        self.assertEqual(by_id["sample-9"]["skipped"], "no material")
        sql, stats = export_comment_sql.build(results)
        self.assertEqual(stats["rows"], 3)


if __name__ == "__main__":
    unittest.main()

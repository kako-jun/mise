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
                       "\n--- page: https://example.org/about ---\n2010年から同じ場所で営業しています。店主の名前は山田です。"
                       "問い合わせはメールで受け付けています。",
       "features": {}}

GOOD = {"shiro": "運営者は店主の山田さんだと明記されています。",
        "kuro": "毎朝焼くパンの一覧を自前で更新している。",
        "yomogi": "2010年から同じ場所で続いているのがすごいにゃ。"}


# Verbatim quotes from REC's material (body_excerpt) that support GOOD's lines.
EV = {"shiro": "店主の名前は山田です。問い合わせはメールで受け付けています。",
      "kuro": "店主が毎朝4時に起きて焼いています。通販はしていません。",
      "yomogi": "2010年から同じ場所で営業しています。店主の名前は山田です。"}


def O(texts, ev=None):
    """Model-output shape: each cat -> {"text", "evidence"} (None stays None; non-strings pass through)."""
    if not isinstance(texts, dict):
        return texts
    ev = dict(EV, **(ev or {}))
    return {c: ({"text": v, "evidence": ev.get(c, "")} if isinstance(v, str) else v) for c, v in texts.items()}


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
        out, problem = cat_comments.validate_comments(O(GOOD), REC)
        self.assertIsNone(problem)
        self.assertEqual(out, GOOD)

    def test_cat_ending_only_for_yomogi(self):
        for cat in ("kuro", "shiro"):
            for tail in ("にゃ。", "ニャ。", "にゃん。", "だにゃ", "にゃあ。", "にゃ〜。", "にゃ！", "にゃ」。"):
                out, dropped, problem, _ev = cat_comments.check_comments(O(dict(GOOD, **{cat: "パンの一覧を更新している" + tail})), REC)
                self.assertIsNone(problem)
                self.assertNotIn(cat, out, (cat, tail))
                self.assertIn("cat-like", dropped[cat])
                self.assertEqual(len(out), 2)   # the other two cats are kept

    def test_cat_word_mid_sentence_is_valid(self):
        for cat in ("kuro", "shiro"):
            for text in ("こんにゃくの産地を紹介している。", "ニャンコ先生のグッズを扱っている。", "ニヤリとする小ネタを載せている。",
                         "ミニヤードの設計図を公開している。", "ホニャララ駅の写真を載せています。"):
                out, problem = cat_comments.validate_comments(O(dict(GOOD, **{cat: text})), REC)
                self.assertIsNone(problem, (cat, text))
        out, problem = cat_comments.validate_comments(O(dict(GOOD, shiro="運営者は山田さんだと明記されています。")), REC)
        self.assertIsNone(problem)
        out, problem = cat_comments.validate_comments(O(GOOD), REC)  # yomogi ends with にゃ
        self.assertIsNone(problem)

    def test_residence_is_invalid_for_every_cat_and_coexists_with_ending_check(self):
        for cat in cat_comments.CATS:
            out, dropped, problem, _ev = cat_comments.check_comments(O(dict(GOOD, **{cat: "埼玉県在住の個人が運営している。"})), REC)
            self.assertIsNone(problem)
            self.assertNotIn(cat, out, cat)
            self.assertIn("在住", dropped[cat])
        out, dropped, problem, _ev = cat_comments.check_comments(O(dict(GOOD, kuro="都内在住者のブログだにゃ")), REC)
        self.assertNotIn("kuro", out)
        out, dropped, problem, _ev = cat_comments.check_comments(O(dict(GOOD, kuro="パンの一覧を載せているにゃ。")), REC)
        self.assertIn("cat-like", dropped["kuro"])
        self.assertIsNone(cat_comments.validate_comments(O(GOOD), REC)[1])  # yomogi's own ending is still fine

    def test_no_false_positive_on_ordinary_words(self):
        for text in ("こんにゃくの産地を紹介している。", "住所と現在の営業時間を載せている。", "存在しない駅の写真を集めている。",
                     "居住区ごとの防災マップを公開している。", "ニャンコ先生のグッズを扱っている。"):
            out, problem = cat_comments.validate_comments(O(dict(GOOD, kuro=text)), REC)
            self.assertIsNone(problem, text)

    def test_system_prompt_states_the_quality_rules(self):
        s = cat_comments.SYSTEM
        for kw in ("住所", "開庁時間", "法人番号", "null for shiro",
                   "PRIVACY", "在住", "employer", "e-mail address",
                   "ONE concrete particular", "null for kuro",
                   "never add a claim the material lacks", "長年", "一人で",
                   "all-null answer", "never pad",
                   "ABOUT 40 CHARACTERS", "absolute ceiling", "DIFFERENT fact", "must NOT use that same number"):
            self.assertIn(kw, s, kw)

    def test_all_null_is_no_comment_not_an_error(self):
        out, problem = cat_comments.validate_comments(O({"shiro": None, "kuro": None, "yomogi": None}), REC)
        self.assertIsNone(problem)
        self.assertEqual(out, {})

    def test_too_long(self):
        out, dropped, problem, _ev = cat_comments.check_comments(O(dict(GOOD, kuro="あ" * 61)), REC)
        self.assertIsNone(problem)
        self.assertEqual(out, {"shiro": GOOD["shiro"], "yomogi": GOOD["yomogi"]})   # only kuro is dropped
        self.assertEqual(dropped, {"kuro": "61 characters (max 60)"})
        out, dropped, problem, _ev = cat_comments.check_comments(O(dict(GOOD, kuro="あ" * 60)), REC)
        self.assertEqual((dropped, len(out)), ({}, 3))   # exactly the ceiling is fine

    def test_all_cats_dropped_is_empty_comments_not_invalid(self):
        bad = {"shiro": "あ" * 61, "kuro": "い" * 70, "yomogi": "運営は山田さん在住だにゃ"}
        out, dropped, problem, _ev = cat_comments.check_comments(O(bad), REC)
        self.assertIsNone(problem)
        self.assertEqual(out, {})
        self.assertEqual(set(dropped), set(cat_comments.CATS))
        self.assertEqual(cat_comments.validate_comments(O(bad), REC), ({}, None))

    def test_dropped_cat_does_not_break_the_repeat_check(self):
        # kuro is dropped for length; yomogi with the same text is then not a "repeat" of a kept line
        long_ = "あ" * 61
        out, dropped, problem, _ev = cat_comments.check_comments(O(dict(GOOD, kuro=long_, yomogi=long_)), REC)
        self.assertEqual(set(dropped), {"kuro", "yomogi"})
        self.assertNotIn("repeats", dropped["yomogi"])
        # a kept line still blocks a later identical one
        out, dropped, problem, _ev = cat_comments.check_comments(O(dict(GOOD, yomogi=GOOD["kuro"])), REC)
        self.assertEqual(out, {"shiro": GOOD["shiro"], "kuro": GOOD["kuro"]})
        self.assertIn("another cat", dropped["yomogi"])

    def test_repeats_description(self):
        out, dropped, problem, _ev = cat_comments.check_comments(O(dict(GOOD, shiro="小さなパン屋のサイト。")), REC)
        self.assertNotIn("shiro", out)
        self.assertIn("repeats the listed description", dropped["shiro"])

    def test_repeats_another_cat(self):
        out, dropped, problem, _ev = cat_comments.check_comments(O(dict(GOOD, yomogi=GOOD["kuro"])), REC)
        self.assertNotIn("yomogi", out)
        self.assertIn("another cat", dropped["yomogi"])

    def test_bad_shape(self):
        for bad in ({"shiro": "x"}, {"shiro": "x", "kuro": None, "yomogi": None, "mike": "y"},
                    {"shiro": 3, "kuro": None, "yomogi": None}, {"shiro": " ", "kuro": None, "yomogi": None},
                    ["not", "a", "dict"]):
            out, problem = cat_comments.validate_comments(O(bad), REC)
            self.assertIsNone(out, bad)
            self.assertIsNotNone(problem, bad)


class EvidenceTests(unittest.TestCase):
    def check(self, obj, rec=REC):
        return cat_comments.check_comments(obj, rec)

    def test_quote_in_material_keeps_the_cat_and_returns_the_quote(self):
        out, dropped, problem, ev = self.check(O(GOOD))
        self.assertEqual((out, dropped, problem), (GOOD, {}, None))
        self.assertEqual(ev, EV)

    def test_quote_not_in_material_drops_only_that_cat(self):
        out, dropped, problem, ev = self.check(O(GOOD, {"kuro": "毎朝5時に起きて焼いているそうです。"}))
        self.assertIsNone(problem)
        self.assertEqual(set(out), {"shiro", "yomogi"})
        self.assertEqual(dropped, {"kuro": "evidence not in material"})
        self.assertNotIn("kuro", ev)

    def test_width_whitespace_and_newline_differences_are_absorbed(self):
        for quote in ("店主が毎朝４時に起きて焼いています。通販はしていません。",         # full-width digit
                      "店主が 毎朝4時に\n起きて焼いています。通販は していません。"):    # spaces / newline
            out, dropped, problem, _ = self.check(O(GOOD, {"kuro": quote}))
            self.assertIn("kuro", out, quote)
        rec = dict(REC, body_excerpt="Open Source tools\nfor Bakers and more", meta_description=None)  # 31 chars: short field, may be quoted whole
        out, dropped, _p, _e = self.check(O({"shiro": None, "kuro": "運営者の情報を載せている。", "yomogi": None},
                                            {"kuro": "ＯＰＥＮ　ｓｏｕｒｃｅ tools for bakers and more"}), rec)
        self.assertIn("kuro", out)

    def test_quote_may_not_span_two_fields(self):
        rec = dict(REC, title="手作りパンの店ですよ", meta_description="毎朝焼くパンの紹介です", body_excerpt="x")
        out, dropped, _p, _e = self.check(O(GOOD, {"kuro": "手作りパンの店ですよ毎朝焼くパンの紹介です"}), rec)
        self.assertEqual(dropped["kuro"], "evidence not in material")

    def test_missing_empty_short_or_non_string_evidence_drops_the_cat(self):
        for q in (None, "", "山田です。", "毎朝4時", 5):
            obj = O(GOOD)
            obj["kuro"] = {"text": GOOD["kuro"], "evidence": q}
            out, dropped, problem, _ = self.check(obj)
            self.assertIsNone(problem, q)
            self.assertEqual(dropped, {"kuro": "evidence not in material"}, q)
        obj = O(GOOD)
        obj["kuro"] = {"text": GOOD["kuro"]}                    # key missing altogether
        out, dropped, problem, _ = self.check(obj)
        self.assertEqual(dropped, {"kuro": "evidence not in material"})
        self.assertEqual(set(out), {"shiro", "yomogi"})

    def test_old_string_format_is_structurally_invalid(self):
        out, dropped, problem, ev = self.check(GOOD)
        self.assertIsNotNone(problem)
        self.assertEqual((out, dropped, ev), ({}, {}, {}))

    def test_evidence_is_exempt_from_text_checks(self):
        # a quote may be over 60 chars, contain 在住 and end in にゃ: it is the site's own wording
        body = "この店は埼玉県在住の店主が一人で営んでいる小さな店で、毎朝4時から" + "パンを焼き続けているにゃ。" + "あ" * 120
        rec = dict(REC, body_excerpt=body)
        quote = body[:75]
        self.assertGreater(len(quote), cat_comments.TEXT_MAX)
        out, dropped, problem, ev = self.check(O({"shiro": None, "kuro": "毎朝パンを焼き続けている店だ。", "yomogi": None},
                                                 {"kuro": quote}), rec)
        self.assertEqual(out, {"kuro": "毎朝パンを焼き続けている店だ。"})
        self.assertEqual(ev["kuro"], quote)

    def test_evidence_may_come_from_title_meta_or_listed_description(self):
        rec = dict(REC, body_excerpt="x", title="全国の古いパン屋を網羅したガイド決定版ページ", description_en="A small bakery site run by one person.", meta_description="創業五十年以上の店だけを集めた一覧のサイト")
        for quote in ("創業五十年以上の店だけを集めた一覧のサイト", "全国の古いパン屋を網羅したガイド決定版ページ", "A small bakery site run by one person."):
            out, _d, _p, _e = self.check(O(GOOD, {"kuro": quote}), rec)
            self.assertIn("kuro", out, quote)

    def test_material_is_what_was_sent_body_beyond_the_limit_does_not_count(self):
        rec = dict(REC, body_excerpt="あ" * 100 + EV["kuro"] + "い" * 100)
        out, dropped, _p, _e = cat_comments.check_comments(O(GOOD), rec, body_limit=100)
        self.assertEqual(dropped["kuro"], "evidence not in material")
        out, dropped, _p, _e = cat_comments.check_comments(O(GOOD), rec, body_limit=1000)
        self.assertNotIn("kuro", dropped)

    def test_absence_statements_are_dropped_per_cat(self):
        for text in ("広告の有無については本文から確認できません。", "広告がないと明記されてはいません。",
                     "運営者の情報は書かれていません。", "個人情報の扱いは記載がありません。"):
            obj = O(GOOD)
            obj["shiro"] = {"text": text, "evidence": EV["shiro"]}
            out, dropped, problem, _ = self.check(obj)
            self.assertIsNone(problem, text)
            self.assertIn("not written", dropped["shiro"], text)
            self.assertEqual(set(out), {"kuro", "yomogi"})

    def test_length_bounds_are_20_and_150_normalised_characters(self):
        for n, ok in ((19, False), (20, True), (21, True), (150, True), (151, False)):
            body = "い" * 400 + ("ろ" * n) + "は" * 400      # long field, so the copy rule is not involved
            rec = dict(REC, body_excerpt=body)
            out, dropped, _p, _e = self.check(O(GOOD, {"kuro": "ろ" * n}), rec)
            self.assertEqual("kuro" in out, ok, n)
            if not ok:
                self.assertEqual(dropped["kuro"], "evidence not in material")

    def test_whole_field_copy_is_dropped_but_a_normal_quote_and_a_short_field_pass(self):
        body = "".join(chr(0x3041 + i % 80) for i in range(140))   # 140 distinct-ish chars, quoted whole
        rec = dict(REC, body_excerpt=body, meta_description=None, title=None)
        out, dropped, _p, _e = self.check(O(GOOD, {"kuro": body}), rec)
        self.assertEqual(dropped["kuro"], "evidence not in material")
        out, dropped, _p, _e = self.check(O(GOOD, {"kuro": body[:60]}), rec)          # 60/140 < half
        self.assertIn("kuro", out)
        out, dropped, _p, _e = self.check(O(GOOD, {"kuro": body[:80]}), rec)          # 80/140 > half
        self.assertIn("kuro", dropped)
        short = dict(REC, body_excerpt="", meta_description="毎朝焼くパンの紹介と店主のこだわり集", title=None)
        out, _d, _p, _e = self.check(O(GOOD, {"kuro": "毎朝焼くパンの紹介と店主のこだわり集"}), short)
        self.assertNotIn("kuro", out)   # 18 chars < 20 -> too short
        short = dict(short, meta_description="毎朝焼くパンの紹介と店主のこだわりを集めたページ")  # 25 chars <= 40: quotable whole
        out, _d, _p, _e = self.check(O(GOOD, {"kuro": "毎朝焼くパンの紹介と店主のこだわりを集めたページ"}), short)
        self.assertIn("kuro", out)

    def test_absence_regex_covers_the_forbidden_forms_without_false_positives(self):
        hits = ("確認できません", "確認できない", "明記されていない", "明記されていません", "明記されてはいません",
                "載っていません", "載っていない", "見当たりません", "見当たらない", "記載がない", "記載がありません",
                "記載されていない", "書かれていない", "書かれていません", "言及はありません",
                "示されていません", "示されてはいません", "示されていない", "示されず", "不明です", "広告の有無は不明", "運営者が不明",
                "わかりません", "分かりません", "読み取れません", "読み取れない", "触れられていません", "触れられていない")
        for h in hits:
            self.assertTrue(cat_comments.ABSENCE_RE.search("広告の有無は" + h + "。"), h)
        for ok in ("営業時間を確認できる", "確認ページがある", "料金は明記されています", "広告なしと明記している",
                   "記載された条文を載せている", "確認できる範囲を示している", "見当たる所を地図で示す",
                   "広告なしと示されている", "利用条件が示されています", "不明な点は問い合わせフォームへ", "触れられる展示がある",
                   "読み取れる数値をグラフにしている"):
            self.assertIsNone(cat_comments.ABSENCE_RE.search(ok), ok)

    def test_number_not_in_material_drops_only_that_cat(self):
        out, dropped, problem, _ = self.check(O(GOOD, {}) | {"yomogi": {"text": "1998年から続いているにゃ。", "evidence": EV["yomogi"]}})
        self.assertEqual(dropped, {"yomogi": "number not in material"})
        self.assertEqual(set(out), {"shiro", "kuro"})

    def test_numbers_are_normalised_and_unit_numbers_exempt(self):
        rec = dict(REC, body_excerpt=REC["body_excerpt"] + "\n全国に1,200店舗。２０２０年に開始。")
        for text in ("1200店舗を紹介している。", "1,200店舗を紹介している。", "２０２０年から続いている。", "2020年から続いている。"):
            self.assertEqual(cat_comments.missing_numbers(text, cat_comments.material_numbers(rec)), [], text)
        nums = cat_comments.material_numbers(REC)
        for text in ("2万6千件を収録している。", "約3億円の規模だ。", "1万件以上ある。"):
            self.assertEqual(cat_comments.missing_numbers(text, nums), [], text)   # unit notation: not checked
        self.assertEqual(cat_comments.missing_numbers("43作品と2010年", nums), ["43"])
        # a digit run must match as a whole number, not as a substring ("10" is not in "2010")
        self.assertEqual(cat_comments.missing_numbers("10年続いている。", nums), ["10"])

    def test_rewritten_quoted_term_is_dropped_but_a_term_in_the_material_passes(self):
        rec = dict(REC, body_excerpt=REC["body_excerpt"] + "\nすすたわりの里と呼ばれています。Open Source Bakers Club の会員。")
        nums = None
        for text, ok in (("「すすたわり」の里を紹介しているにゃ。", True), ("「すすわたり」の里を紹介しているにゃ。", False),
                         ("『すすわたり』という名の里にゃ。", False), ("“Open Source Bakers Club” の会員だにゃ。", True),
                         ('"open source bakers club"の会員だにゃ。', True), ('"Open Source Bakers Society"の会員だにゃ。', False)):
            obj = O(GOOD)
            obj["yomogi"] = {"text": text, "evidence": EV["yomogi"]}
            out, dropped, problem, _ = self.check(obj, rec)
            self.assertEqual("yomogi" in out, ok, text)
            if not ok:
                self.assertEqual(dropped["yomogi"], "quoted term not in material")
                self.assertEqual(set(out), {"shiro", "kuro"})

    def test_quoted_term_exemptions_ellipsis_newline_and_one_character(self):
        self.assertEqual(cat_comments.quoted_terms("「あ」と「…の続き」と「ほげ\nふが」と「すすたわり」"), ["すすたわり"])
        self.assertEqual(cat_comments.quoted_terms('"a..." と "Ab Cd"'), ["abcd"])
        obj = O(GOOD)
        obj["kuro"] = {"text": "「材料に無い…」という見出しがある。", "evidence": EV["kuro"]}
        out, dropped, _p, _e = self.check(obj)
        self.assertIn("kuro", out)

    def test_cats_with_overlapping_evidence_drop_the_later_cat(self):
        long_ev = "市ホームページのトップページに掲載するバナー広告を募集しています。"
        rec = dict(REC, body_excerpt="--- page: https://example.org/ ---\n" + long_ev + "詳しくは担当課へ。" + "あ" * 80)
        texts = {"shiro": None, "kuro": "市のトップページに案内を載せている。", "yomogi": "担当課の案内が並ぶにゃ。"}
        for other in (long_ev,                                   # identical
                      long_ev[:20],                              # contained in the earlier cat's quote
                      long_ev[:25] + "詳しくは担当課へ。"[:0] + "ほげ",   # (not in the material: dropped for that reason)
                      ):
            out, dropped, _p, ev = self.check(O(texts, {"kuro": long_ev, "yomogi": other}), rec)
            self.assertIn("kuro", out)
            self.assertNotIn("yomogi", out, other)
        out, dropped, _p, _e = self.check(O(texts, {"kuro": long_ev, "yomogi": long_ev}), rec)
        self.assertEqual(dropped, {"yomogi": "evidence overlaps another cat"})
        # the earlier cat is the one kept; contained quote and shared 20-char start are also overlaps
        out, dropped, _p, _e = self.check(O(texts, {"kuro": long_ev, "yomogi": long_ev[:22]}), rec)
        self.assertEqual(dropped, {"yomogi": "evidence overlaps another cat"})
        rec2 = dict(rec, body_excerpt="--- page: https://example.org/ ---\n" + long_ev + "詳しくは担当課へ。" + "あ" * 40
                    + "\n" + long_ev[:21] + "別の続きの文章がここに入ります。" + "い" * 40)
        out, dropped, _p, _e = self.check(O(texts, {"kuro": long_ev, "yomogi": long_ev[:21] + "別の続きの文章がここに入ります。"}), rec2)
        self.assertEqual(dropped, {"yomogi": "evidence overlaps another cat"})

    def test_different_evidence_keeps_both_cats_and_a_dropped_cat_does_not_block(self):
        out, dropped, _p, _e = self.check(O(GOOD))
        self.assertEqual((set(out), dropped), (set(cat_comments.CATS), {}))
        # shiro dropped for another reason -> its evidence does not make kuro / yomogi overlap
        obj = O(GOOD, {"kuro": EV["shiro"]})
        obj["shiro"] = {"text": "あ" * 61, "evidence": EV["shiro"]}
        out, dropped, _p, _e = self.check(obj)
        self.assertIn("kuro", out)
        self.assertIn("shiro", dropped)

    def test_leading_zeros_do_not_matter_but_10_is_not_2010(self):
        for mat, text in (("公開日 2026-12-01", "12月1日に公開した。"), ("2026/12/01 更新", "12月1日に更新した。"),
                          ("05番出口", "5番出口がある。"), ("5番出口", "05番出口がある。")):
            nums = cat_comments.material_numbers(dict(REC, body_excerpt=mat, name=None))
            self.assertEqual(cat_comments.missing_numbers(text, nums), [], (mat, text))
        nums = cat_comments.material_numbers(dict(REC, body_excerpt="2010年から", name=None))
        self.assertEqual(cat_comments.missing_numbers("10年続く", nums), ["10"])
        self.assertEqual(cat_comments.missing_numbers("2月に開く", nums), ["2"])
        self.assertEqual(cat_comments.missing_numbers("00は零", cat_comments.material_numbers(dict(REC, name="0"))), [])

    def test_name_counts_for_numbers_and_quoted_terms_but_not_for_evidence(self):
        rec = dict(REC, name="3min Calendar")
        obj = O(GOOD)
        obj["yomogi"] = {"text": "「3min Calendar」は3分で予定を見られるにゃ。", "evidence": EV["yomogi"]}
        out, dropped, _p, _e = self.check(obj, rec)
        self.assertIn("yomogi", out)                                           # "3" comes from the name
        obj["yomogi"] = {"text": "「3min Calendar」は5分で予定を見られるにゃ。", "evidence": EV["yomogi"]}
        out, dropped, _p, _e = self.check(obj, rec)
        self.assertEqual(dropped.get("yomogi"), "number not in material")
        obj["yomogi"] = {"text": "「3min Calendar」という名前のサイトだにゃ。", "evidence": EV["yomogi"]}
        out, dropped, _p, _e = self.check(obj, rec)
        self.assertIn("yomogi", out)
        out, dropped, _p, _e = self.check(obj, dict(rec, name="別の名前"))
        self.assertEqual(dropped["yomogi"], "number not in material")
        # the name alone is not a quotable proof
        obj["yomogi"] = {"text": "予定を見られるサイトだにゃ。", "evidence": "3min Calendar is a calendar app for you"}
        out, dropped, _p, _e = self.check(obj, dict(rec, name="3min Calendar is a calendar app for you"))
        self.assertEqual(dropped["yomogi"], "evidence not in material")

    def test_system_prompt_states_evidence_and_specificity_rules(self):
        s = cat_comments.SYSTEM
        for kw in ("WRITTEN FACTS ONLY", "確認できません", "EVIDENCE", "VERBATIM", "substring",
                   "市政情報・手続き・防災・観光", "代表電話", "EXACTLY", "DIFFERENT passages"):
            self.assertIn(kw, s, kw)
        item = cat_comments.SCHEMA["properties"]["kuro"]["anyOf"][0]
        self.assertEqual(item["required"], ["text", "evidence"])


class Round5RuleTests(unittest.TestCase):
    """#307 round 5: hedging / negative phrasing / incidents / vague words / names missing from the material."""

    def reason(self, text, rec=None, cat="kuro"):
        """The drop reason for one line of `cat` (its evidence is a valid quote), or None if kept."""
        obj = O({"shiro": None, "kuro": None, "yomogi": None, cat: text})
        out, dropped, problem, _ = cat_comments.check_comments(obj, rec or REC)
        self.assertIsNone(problem)
        return dropped.get(cat)

    def test_hedged_lines_are_dropped(self):
        for t in ("毎朝焼くパンの記録が多い感じだにゃ。", "詳しく分かるかもにゃ。", "毎朝パンを焼いている店かも。",
                  "毎朝パンを焼いているかもしれない。", "毎朝のパンが並ぶ感じです。", "手作りな感じのパン屋だ。",
                  "毎朝パンを焼いているらしい。", "毎朝パンを焼いているようだ。", "毎朝パンを焼いているようです。",
                  "毎朝パンを焼いていると思われる。", "毎朝パンを焼いているみたいだ。", "毎朝焼いているのではないか。"):
            self.assertEqual(self.reason(t), "hedged", t)

    def test_non_hedged_lookalikes_are_kept(self):
        for t in ("かもめ食堂のパンを毎朝焼いている。", "ひかもパンを毎朝焼いている。", "鴨肉のパンを毎朝焼いている。",
                  "毎朝焼くパンの香りを感じる展示がある。", "男らしい店主のパンを毎朝焼いている。",
                  "毎朝焼くパンの写真がある。", "きょうだいで毎朝焼いている。"):
            self.assertIsNone(self.reason(t), t)

    def test_negative_phrasing_is_dropped_but_plain_facts_are_kept(self):
        for t in ("広告の掲載や営利目的の記載はなく、写真の著作権は店主にある。",
                  "広告を掲載しない運営ではなく、店のホームページとして毎朝焼いている。",
                  "広告の記載なしで、毎朝焼いている。", "広告は掲載されておらず、毎朝焼いている。"):
            self.assertEqual(self.reason(t), "states what is not written (はなく / ではなく etc.)", t)
        rec = dict(REC, body_excerpt=REC["body_excerpt"] + "このサイトは完全に広告なしで運営しています。")
        obj = O({"shiro": "広告なしと明記して運営している。", "kuro": None, "yomogi": None},
                {"shiro": "このサイトは完全に広告なしで運営しています。"})
        out, dropped, _p, _e = cat_comments.check_comments(obj, rec)
        self.assertEqual((out, dropped), ({"shiro": "広告なしと明記して運営している。"}, {}))

    def test_negative_verb_forms_are_dropped_but_affirmative_ori_passes(self):
        reason = "states what is not written (ておらず / ていない etc.)"
        for t in ("記事の無断転載は禁止されておらず、転載時は参照リンクを付けるよう求めています。",
                  "個人情報は公開しておらず、毎朝焼いている。", "転載は禁止されていない。", "転載は禁止していない。",
                  "個人情報を公開していません。", "転載は禁止されていません。", "転載は禁止しておりません。"):
            self.assertEqual(self.reason(t), reason, t)
        for t in ("転載を禁止しており、参照リンクを求めています。", "個人情報を公開しており、毎朝焼いている。",
                  "広告を掲載していない。", "広告を表示していません。", "広告なしで運営している。"):
            self.assertIsNone(self.reason(t), t)
        # the ad exemption does not shelter another negative in the same line
        self.assertEqual(self.reason("広告を掲載していないが、転載は禁止されておらず、毎朝焼いている。"), reason)

    def test_negative_continuative_is_dropped_but_other_zu_words_pass(self):
        reason = "states what is not written (せず / しないで etc.)"
        for t in ("広告は掲載せず、Carbon Adsの広告を載せていると明記されています。",
                  "広告を掲載していることを明記せず、市のホームページとして運営されています。",
                  "転載を禁止せずに、毎朝焼いている。", "個人情報を公開しないで、毎朝焼いている。",
                  "宣伝せぬ姿勢で毎朝焼いている。", "「パン」を紹介せず、毎朝焼いている。"):
            self.assertEqual(self.reason(t), reason, t)
        # other words ending in / containing ず, and ず-names, are not negative continuatives
        for t in ("ずっと毎朝焼いている。", "毎朝一つずつ焼いている。", "まず毎朝パンを焼いている。",
                  "ひとまず毎朝焼いている。", "予約ずみの分を毎朝焼いている。", "パンがずらりと並ぶ。",
                  "思わず買いたくなるパンを毎朝焼いている。", "絶えず毎朝焼いている。", "必ず毎朝焼いている。",
                  "ずんだ餅のパンを毎朝焼いている。", "ズボンの形のパンを毎朝焼いている。",
                  "広告を掲載していない。", "広告なしで運営している。", "転載を禁止しており、参照リンクを求めている。"):
            self.assertIsNone(self.reason(t), t)
        # the 広告 exemption of ていない does not cover せず
        self.assertEqual(self.reason("広告を掲載していないが、転載を禁止せず、毎朝焼いている。"), reason)

    def test_ad_solicitation_is_dropped_but_ad_free_facts_pass(self):
        for t in ("トップページにバナー広告を掲載できる。", "広告を募集中だにゃ。", "営利目的の広告掲載がある。",
                  "広告を載せられるページがある。", "バナー広告の募集をしている。", "広告掲載が可能なページがある。"):
            self.assertEqual(self.reason(t), "ad solicitation", t)
        for t in ("広告なしの非営利運営だ。", "広告を掲載していない。", "非営利で広告なしと明記している。",
                  "営利目的の広告を掲載していない。", "毎朝パンを焼いて募集もしている。"):
            self.assertNotEqual(self.reason(t), "ad solicitation", t)

    def test_incident_lines_are_dropped(self):
        for t in ("メールアドレスの漏えいについて重要なお知らせを掲載している。", "個人情報の流出を報告している。",
                  "不正アクセスの経緯を載せている。", "被害の記録を毎朝まとめている。", "訃報を掲載している。"):
            self.assertEqual(self.reason(t), "incident", t)
        self.assertIsNone(self.reason("毎朝4時から焼くパンを並べている。"))

    def test_vague_lines_are_dropped(self):
        for t in ("多様な機能を持つ。", "幅広い内容を扱う。", "さまざまなパンを紹介している。", "多彩な品揃えだ。",
                  "豊富な記事がある。", "内容が充実している。"):
            self.assertEqual(self.reason(t), "vague", t)

    def test_names_must_be_in_the_material(self):
        rec = dict(REC, body_excerpt=REC["body_excerpt"] + "Jason Kottke runs kottke.org. Hacker News と NGC2403 と GreenPad "
                   "のカタログ。パンデミックの記録。", name="手作りパンの店")
        ev = {"kuro": "Jason Kottke runs kottke.org. Hacker News と NGC2403 と GreenPad のカタログ。"}

        def r(t):
            out, dropped, _p, _e = cat_comments.check_comments(
                O({"shiro": None, "kuro": t, "yomogi": None}, ev), rec)
            return dropped.get("kuro")
        # kept: Latin / katakana names present in the material (case and width differences are absorbed)
        for t in ("Hacker News の話題を集めている。", "ＮＧＣ２４０３のカタログがある。", "GreenPad の説明がある。",
                  "jason kottke が運営している。", "パンデミックの記録を載せている。", "pdf 版が毎朝更新される。"):
            self.assertIsNone(r(t), t)
        # dropped: a name absent from the material, a katakana name absent, a katakana+Latin mixed word
        self.assertEqual(r("Hacker Newz の話題を集めている。"), "name not in material")
        self.assertEqual(r("NGCX のカタログがある。"), "name not in material")
        self.assertEqual(r("ジェイソン・ケottke本人が運営している。"), "name not in material")
        self.assertEqual(r("ケottke本人が運営している。"), "name not in material")
        self.assertEqual(r("プログラミングの話を載せている。"), "name not in material")
        # a mixed word spelled the same in the material is fine; hiragana / kanji are never checked
        rec2 = dict(rec, body_excerpt=rec["body_excerpt"] + "店名のケottke とは別人です、と書かれている。")
        out, dropped, _p, _e = cat_comments.check_comments(O({"shiro": None, "kuro": "ケottke が運営している。",
                                                              "yomogi": None}, {"kuro": "店名のケottke とは別人です、と書かれている。"}), rec2)
        self.assertNotIn("kuro", dropped)

    def test_katakana_stem_match(self):
        mats = [norm for norm in ("コンピュータの歴史とwebサイトとプロジェクトの記録",)]
        f = cat_comments.names_not_in_material
        # paraphrases pass: long vowel mark, ウェブ <-> Web, same stem
        self.assertEqual(f("コンピューターの歴史がある。", mats), [])
        self.assertEqual(f("ウェブサイトの記録がある。", mats), [])
        self.assertEqual(f("プロジェクトの記録がある。", mats), [])
        # a name the material never has is dropped; same-looking prefix with a different 3-char stem too
        self.assertEqual(f("アンドロメダの記録がある。", mats), ["アンドロメダ"])
        self.assertEqual(f("プログラミングの記録がある。", mats), ["プログラミング"])
        # mixed katakana+Latin words and Latin words keep the strict check
        self.assertIn("ケottke", f("ケottkeの記録がある。", mats))
        self.assertEqual(f("Kottke の記録がある。", mats), ["Kottke"])
        # known gap: a different word sharing the 3-char stem passes
        self.assertEqual(f("コンピュートの記録がある。", mats), [])

    def test_shiro_boilerplate_contact(self):
        rec = dict(REC, body_excerpt=REC["body_excerpt"] + "法人番号と受付時間、問い合わせ先が掲載されています。電話番号と所在地。"
                   "無断転載を禁止し、問い合わせ先は下記です。")

        def r(t, q):
            _o, dropped, _p, _e = cat_comments.check_comments(
                O({"shiro": t, "kuro": None, "yomogi": None}, {"shiro": q}), rec)
            return dropped.get("shiro")
        self.assertEqual(r("法人番号と受付時間、問い合わせ先が掲載されています。", "法人番号と受付時間、問い合わせ先が掲載されています。電話番号と所在地。"),
                         "boilerplate contact info")
        self.assertEqual(r("所在地と電話番号が載っています。", "法人番号と受付時間、問い合わせ先が掲載されています。電話番号と所在地。"),
                         "boilerplate contact info")
        # a rights word keeps the line
        self.assertIsNone(r("無断転載を禁止し、問い合わせ先は下記だと明記されています。", "無断転載を禁止し、問い合わせ先は下記です。"))
        # kuro is not subject to the shiro rule
        _o, dropped, _p, _e = cat_comments.check_comments(
            O({"shiro": None, "kuro": "法人番号と受付時間が載っている。", "yomogi": None},
              {"kuro": "法人番号と受付時間、問い合わせ先が掲載されています。電話番号と所在地。"}), rec)
        self.assertNotEqual(dropped.get("kuro"), "boilerplate contact info")

    def test_kuro_generic_listing(self):
        rec = dict(REC, body_excerpt=REC["body_excerpt"] + "区の行政情報を多数掲載している。各種申請や届出、入札情報。"
                   "公園が43か所あります。「区民だより」を毎月発行。")
        ev = "区の行政情報を多数掲載している。各種申請や届出、入札情報。"

        def r(t, q=ev):
            _o, dropped, _p, _e = cat_comments.check_comments(
                O({"shiro": None, "kuro": t, "yomogi": None}, {"kuro": q}), rec)
            return dropped.get("kuro")
        self.assertEqual(r("区の行政情報を多数掲載している。"), "generic listing")
        self.assertEqual(r("各種申請や届出、入札情報を掲載している。"), "generic listing")
        # a number or a proper name keeps the line
        self.assertIsNone(r("区の行政情報のほか、公園43か所を紹介している。", "各種申請や届出、入札情報。公園が43か所あります。"))
        self.assertIsNone(r("「区民だより」を毎月発行している。", "公園が43か所あります。「区民だより」を毎月発行。"))
        # no generic word at all: not this rule's business
        self.assertIsNone(r("申請や届出、入札の案内がある。"))

    def test_system_prompt_states_round6_rules(self):
        for kw in ("HARD RULE", "MUST be null", "行政情報", "多数"):
            self.assertIn(kw, cat_comments.SYSTEM, kw)

    def test_system_prompt_states_round7_rules(self):
        for kw in ("禁止されておらず", "NO AD SOLICITATION", "バナー広告を募集中", "だと紹介している", "力強さ"):
            self.assertIn(kw, cat_comments.SYSTEM, kw)

    def test_system_prompt_states_round5_rules(self):
        for kw in ("NO GUESSING", "感じ", "かもしれない", "NO NEGATIVE PHRASING", "ではなく", "NO INCIDENTS", "漏えい",
                   "NO VACUOUS", "多様な", "まとめている", "NAMES AND FAITHFULNESS", "ケottke", "evidence does not contain"):
            self.assertIn(kw, cat_comments.SYSTEM, kw)


class Round9StaleLineTests(unittest.TestCase):
    """#307 round 9: lines that go stale or say nothing about the place (stale_or_boilerplate)."""

    def check(self, reason, texts, cat="kuro"):
        for t in texts:
            self.assertEqual(cat_comments.stale_or_boilerplate(cat, t), reason, t)

    def test_statistics(self):
        self.check("statistics", (
            "人口2,008人、1,283世帯の数字を掲載している。", "面積は20.54k㎡で、位置も載せている。", "町の人口は3,298人だ。",
            "総人口138,253人などを公表している。", "16,784人・9,414世帯の内訳がある。", "戸数は1,159だ。",
            "4,233人が暮らす町だ。", "男性939人、女性1,002人の町だ。", "市の概要と人口・世帯数の統計を掲載している。",
            "村の人口を男性・女性・世帯数まで示している。", "人口２,００８人の島だ。"))
        self.check(None, (
            "国立社会保障・人口問題研究所の論文を公開している。", "人口学の資料として1920年からの国勢調査を公開している。",
            "日本の将来推計人口と世帯の研究を公開している。", "野鳥を描く関係人口創出事業の記録がある。",
            "村の面積の9割以上が山林で、V字渓谷に集落が点在している。", "鋸山の境内は約33万平方メートルだ。",
            "毎年秋の祭りには村外から5,000人も訪れる。"))

    def test_news_and_recent_dates(self):
        self.check("time-bound", (
            "新着情報を日付つきで掲載している。", "お知らせを一覧で掲載している。", "地域おこし協力隊を募集している。",
            "義援金の受付を案内している。", "申請を受付中だ。", "文化祭が開催された。", "展示会が開かれている。",
            "広報の12月号を公開している。", "2026年12月1日現在の施設数を載せている。", "10月末時点の貯水量を示している。",
            "令和8年度の防災訓練を紹介している。", "令和8年の大雨への対応を載せている。", "11月21日に公民館で文化祭があった。",
            "2026年12月の献血を案内している。", "令和8年4月から窓口が変わる。", "今年度は3回の講座がある。",
            "旧校舎の居場所が12月1日に開設される。"))
        # no year threshold: the same shapes are stale in any year
        self.check("time-bound", ("2031年4月1日現在の施設数を載せている。", "令和15年度の訓練を紹介している。",
                                  "2031年12月の献血を案内している。"))

    def test_history_and_founding_years_pass(self):
        self.check(None, (
            "1998年から続く日記を公開している。", "1997年から公開している地図帳だ。", "昭和46年設置の公文書館だ。",
            "1933年の記述も収録している。", "昭和51年9月1日に39番目の市として誕生した。", "2016年4月に3研究所が統合して発足した。",
            "令和4年11月にユネスコ無形文化遺産に登録された。", "令和5年に開校した学校の記録がある。",
            "市議会だよりを平成17年から令和8年まで年ごとに掲載している。", "400年以上の歴史を持つやきものの町だ。",
            "冬の風物詩のイルミネーションの開催場所を地図で示している。", "毎年8月に開催される踊りの由来を載せている。",
            "公募で選ばれた町の花を紹介している。", "避難所の受付をスマートフォンで行う仕組みがある。",
            "1～12月の花を色分けした図鑑がある。", "ヒメボタルの観測状況を毎日の天気つきで伝える。",
            "鳥栖の名は鳥を飼い献上したことに由来する。", "ナイタイ高原牧場を日本一広い公共育成牧場として紹介している。"))

    def test_ad_placement(self):
        self.check("ad placement", (
            "広告は市の基準で掲載されています。", "広告欄があります。", "広告主の支援を受けて広告を掲載しています。",
            "広告収入を広報に活用しています。", "Carbon Adsの広告を載せていると明記しています。"), cat="shiro")
        self.check(None, (
            "広告なしの非営利運営です。", "広告を掲載していないと明記しています。", "営利目的の広告掲載はありません。",
            "広告のないサイトだと明記しています。"), cat="shiro")
        self.check(None, ("昭和の広告ポスター300点を収蔵している。",))

    def test_site_operation(self):
        self.check("site operation", (
            "2024年にサイトをリニューアルした。", "ウェブアクセシビリティ方針を定めている。", "推奨ブラウザを示している。",
            "文字サイズを3段階で変えられる。", "自動翻訳ページがある。", "10言語に翻訳できる。", "リンクは原則自由だ。",
            "リンクする際は連絡を求めている。", "リンク設定のルールを定めている。"))
        self.check(None, ("名古屋の行政機関のリンク集がある。", "屋内アイスリンクを紹介している。",
                          "方言を標準語に翻訳した辞典がある。"))

    def test_contact_boilerplate_for_every_cat(self):
        for cat in ("kuro", "yomogi", "shiro"):
            self.check("contact boilerplate", ("市の法人番号と開庁時間を掲載している。",
                                               "市役所の住所を載せている。", "代表電話を案内している。"), cat=cat)
        self.check(None, ("住所の旧地名を調べられる。", "遺跡の所在地を地図で示している。"))

    def test_talking_about_the_material(self):
        self.check("talks about the material", (
            "本文から判断できる範囲で方針が示されています。", "確認できる範囲では個人運営だ。", "本文によると個人運営だ。",
            "手作りの様子が読み取れる。", "材料によると個人運営だ。"))
        self.check(None, ("万葉集の本文を公開している。", "地元の材料で作る菓子の作り方がある。"))

    def test_shiro_rights_and_privacy_lines_stay(self):
        self.check(None, (
            "無断転載を禁止すると明記しています。", "個人情報保護条例に基づき扱うと明記しています。",
            "利用目的をお知らせした上で個人情報を集めると定めています。",
            "2024年4月1日現在の個人情報の方針を掲載しています。"), cat="shiro")

    def test_shiro_reuse_policy_survives_a_link_mention(self):
        kept = ("他サイトからのリンクは条件付きで自由に設定でき、著作物の無断複製・転用は認められないと明記されています。",
                "転載には町の許可が必要で、リンクは自由に行えると明記しています。",
                "二次利用は不可ですが、リンクは原則自由としています。")
        self.check(None, kept, cat="shiro")
        self.check("site operation", kept)   # shiro only
        self.check("site operation", ("リンクは原則自由で、承認の連絡は不要と明記されています。",
                                      "著作権・リンク等の専用ページがあります。"), cat="shiro")

    def test_area_that_describes_the_land_passes(self):
        self.check(None, ("村の総面積は537.29km2で、その96%を山林が占めている。",
                          "総面積は182.38平方キロメートルで、淡路島の約30.6％を占める。",
                          "面積は2,177.61平方kmで日本一大きな市だ。"))
        self.check("statistics", ("面積110.36平方kmで、海岸総延長は43kmだ。",
                                  "人口80,858人、面積は2,177.61平方kmで日本一大きな市だ。",
                                  "1,283世帯で、面積の9割を山林が占める。"))

    def test_recent_matters_that_slipped(self):
        self.check("time-bound", (
            "令和11年に創立150周年を迎える予定だ。", "完了報告の期限が延長された。", "あいぽっくの休館に伴う窓口移転がある。",
            "龍源寺間歩の休場を載せている。", "町長の11月のあいさつを載せている。", "立候補予定者説明会の案内がある。",
            "ぎんざんカートの運行変更がある。", "バスを令和8年10月1日から市内全域で運行している。",
            "2027年鉄道カレンダー配布の案内がある。", "「LOVEラジオ2026」公開収録の案内がある。"))
        self.check(None, (
            "町長のあいさつに町の名の由来がある。", "平成10年4月から運行している巡回バス「ふれあい号」がある。",
            "施設の休館日を一覧にしている。", "鉄道カレンダーの原画300点を収蔵している。", "返却期限を本ごとに調べられる。"))

    def test_history_with_month_or_long_ago(self):
        self.check(None, ("1954年4月に市制を施行した。", "明治22年4月の町村制で生まれた村だ。", "400年前から開催される祭りがある。"))
        self.check("time-bound", ("2026年4月に協定を締結した。", "公民館で祭りが開催される。"))

    def test_site_boilerplate_that_slipped(self):
        self.check("site operation", (
            "掲載される情報は、予告なしに変更または削除されることがあります。", "当サイトは大山町役場が管理・運営をしています。",
            "外部サイトの内容に町は責任を負わないとしています。"), cat="shiro")
        self.check(None, ("役場が管理する棚田の記録がある。", "投稿の掲載責任を筆者が負う同人誌の目録がある。"))

    def test_population_listing_that_slipped(self):
        self.check("statistics", ("ふるさと納税や町の人口も見られる。", "見どころや人口、財政などの資料編を掲載している。"))
        self.check(None, ("人口問題の研究所で、人口、財政の論文を公開している。", "野鳥の数が見られる関係人口の記録がある。"))

    def test_incident_extension_goes_through_check_comments(self):
        r = Round5RuleTests.reason
        for t in ("不適正な表示のお詫びを載せている。", "職員の懲戒処分を公表している。", "書類の誤送付を報告している。"):
            self.assertEqual(r(self, t), "incident", t)
        self.assertIsNone(r(self, "ごみの処分の仕方を毎朝まとめている。"))

    def test_check_comments_drops_only_the_stale_cat(self):
        out, dropped, problem, _ = cat_comments.check_comments(
            O({"shiro": GOOD["shiro"], "kuro": "毎朝のパンの新着情報がある。", "yomogi": GOOD["yomogi"]}), REC)
        self.assertIsNone(problem)
        self.assertEqual(dropped, {"kuro": "time-bound"})
        self.assertEqual(set(out), {"shiro", "yomogi"})

    def test_system_prompt_states_round9_rules(self):
        for kw in ("LINES MUST NOT GO STALE", "HOUSEKEEPING", "NEVER TALK ABOUT YOUR INPUT", "PUBLIC BODIES",
                   "1998年から続く", "鳥栖の名は", "移住ポータルや観光情報への入口が並ぶ", "silence is better"):
            self.assertIn(kw, cat_comments.SYSTEM, kw)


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
        fake = FakeTransport({"sample-1": O(GOOD)})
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

    def test_batch_overlong_cat_is_dropped_others_kept_and_cached(self):
        gen = _gen(self)
        fake = FakeTransport({"sample-1": O(dict(GOOD, kuro="あ" * 63))})
        (r,) = gen.run_batch([REC], http_fn=fake)
        self.assertIsNone(r["error"])
        self.assertEqual(r["comments"], {"shiro": GOOD["shiro"], "yomogi": GOOD["yomogi"]})
        self.assertEqual(r["dropped"], {"kuro": "63 characters (max 60)"})
        (r2,) = gen.run_batch([REC], http_fn=fake)
        self.assertEqual(fake.submits, 1)   # cached
        self.assertTrue(r2["cached"])

    def test_batch_all_dropped_is_no_comment(self):
        gen = _gen(self)
        fake = FakeTransport({"sample-1": O({c: "あ" * 61 for c in cat_comments.CATS})})
        (r,) = gen.run_batch([REC], http_fn=fake)
        self.assertIsNone(r["error"])
        self.assertEqual(r["comments"], {})
        self.assertEqual(set(r["dropped"]), set(cat_comments.CATS))

    def test_batch_invalid_output_is_an_error_and_not_cached(self):
        gen = _gen(self)
        fake = FakeTransport({"sample-1": {"shiro": "x"}})   # structural fault
        (r,) = gen.run_batch([REC], http_fn=fake)
        self.assertIsNotNone(r["error"])
        self.assertIsNone(r["comments"])
        (r2,) = gen.run_batch([REC], http_fn=fake)   # not cached: submitted again
        self.assertEqual(fake.submits, 2)
        self.assertIsNotNone(r2["error"])

    def test_batch_null_body_is_an_error_and_not_cached(self):
        gen = _gen(self)
        fake = FakeTransport({"sample-1": None})
        (r,) = gen.run_batch([REC], http_fn=fake)
        self.assertEqual((r["comments"], bool(r["error"])), (None, True))
        gen.run_batch([REC], http_fn=fake)
        self.assertEqual(fake.submits, 2)

    def test_resume_without_keys_still_applies_for_generation(self):
        gen = _gen(self)
        fake = FakeTransport({"sample-1": O(GOOD)})
        fake.reqs = [{"custom_id": "sample-1"}]
        (r,) = gen.run_batch([REC], resume="batch_fake", http_fn=fake)
        self.assertEqual((r["comments"], r["error"]), (GOOD, None))

    def test_unsettled_state_refuses_a_new_batch(self):
        gen = _gen(self)
        state_dir = os.path.join(gen.args.var_dir, "cat-comment-batches")
        os.makedirs(state_dir, exist_ok=True)
        judge.write_state(os.path.join(state_dir, "pending-x.json"),
                          {"model": gen.model, "reserved_usd": 0.1, "tag": "x", "batch_id": None,
                           "ids": ["sample-1"], "settled": False})
        with self.assertRaises(SystemExit):
            gen.run_batch([REC], http_fn=FakeTransport({"sample-1": O(GOOD)}))


class SingleRunTests(unittest.TestCase):
    def test_single_with_retry(self):
        gen = _gen(self)
        calls = []

        def fake(method, url, body=None, raw=False):
            calls.append(body)
            return msg({"shiro": "x"}) if len(calls) == 1 else msg(O(GOOD))   # structural fault, then fine

        r = gen.gen_one(REC, fake)
        self.assertEqual(len(calls), 2)
        self.assertIsNone(r["error"])
        self.assertEqual(r["comments"], GOOD)
        self.assertEqual(calls[0]["thinking"], {"type": "disabled"})   # thinking off (design)

    def test_single_partial_drop_is_not_retried(self):
        gen = _gen(self)
        calls = []

        def fake(method, url, body=None, raw=False):
            calls.append(body)
            return msg(O(dict(GOOD, kuro="あ" * 61)))

        r = gen.gen_one(REC, fake)
        self.assertEqual(len(calls), 1)   # no extra spend for one overlong cat
        self.assertIsNone(r["error"])
        self.assertEqual(set(r["comments"]), {"shiro", "yomogi"})
        self.assertIn("kuro", r["dropped"])

    def test_single_all_dropped_retries_once_then_is_no_comment(self):
        gen = _gen(self)
        calls = []
        allbad = O({c: "あ" * 61 for c in cat_comments.CATS})

        def fake(method, url, body=None, raw=False):
            calls.append(body)
            return msg(allbad)

        r = gen.gen_one(REC, fake)
        self.assertEqual(len(calls), 2)
        self.assertIsNone(r["error"])
        self.assertEqual(r["comments"], {})
        self.assertEqual(set(r["dropped"]), set(cat_comments.CATS))

    def test_single_all_null_is_not_retried(self):
        gen = _gen(self)
        calls = []

        def fake(method, url, body=None, raw=False):
            calls.append(body)
            return msg({c: None for c in cat_comments.CATS})

        r = gen.gen_one(REC, fake)
        self.assertEqual((len(calls), r["comments"], r["error"]), (1, {}, None))

    def test_single_and_batch_agree(self):
        obj = O(dict(GOOD, kuro="あ" * 63))
        rs = _gen(self).gen_one(REC, lambda *a, **k: msg(obj))
        (rb,) = _gen(self).run_batch([REC], http_fn=FakeTransport({"sample-1": obj}))
        for k in ("comments", "dropped", "error", "evidence"):
            self.assertEqual(rs[k], rb[k], k)

    def test_single_and_batch_agree_on_evidence_drops(self):
        obj = O(GOOD, {"kuro": "材料にはどこにも無い引用文ですよ。"})
        rs = _gen(self).gen_one(REC, lambda *a, **k: msg(obj))
        (rb,) = _gen(self).run_batch([REC], http_fn=FakeTransport({"sample-1": obj}))
        self.assertEqual(rs["dropped"], {"kuro": "evidence not in material"})
        for k in ("comments", "dropped", "error", "evidence"):
            self.assertEqual(rs[k], rb[k], k)
        self.assertEqual(set(rb["evidence"]), {"shiro", "yomogi"})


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
        fake = FakeTransport({"sample-1": O(GOOD)})
        self.assertEqual(cat_comments.main(base, http_fn=fake), 0)
        with open(out, encoding="utf-8") as f:
            results = json.load(f)
        by_id = {r["id"]: r for r in results}
        self.assertEqual(by_id["sample-1"]["comments"], GOOD)
        self.assertEqual(by_id["sample-9"]["skipped"], "no material")
        self.assertEqual(by_id["sample-1"]["evidence"], EV)
        sql, stats = export_comment_sql.build(results)
        self.assertEqual(stats["rows"], 3)
        self.assertNotIn("店主が毎朝4時に起きて", sql)   # evidence stays in the results only, not exported


if __name__ == "__main__":
    unittest.main()

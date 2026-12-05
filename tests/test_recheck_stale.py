"""既掲載サイトの再点検（#129 項目4、scripts/llm/recheck_stale.py）。ネットワーク不要・本番 D1 には接続しない。

観点:
- 候補条件の境界: ちょうど3年前は候補／3年未満は非候補、© の年だけ・例外あり・例外未判定・
  confidence が high でない・個人でない・freshness が stale でない・日付なしは、いずれも非候補。
  解釈できない日付は signal_unparseable として内訳に落ち、再点検全体は落ちない。
- 対象範囲: 既掲載 = review_state='approved' かつ export_approved_sql.build() が書き出す行
  （frontier.state='candidate'、verdict が pass / suspect、紹介文あり、有効なカテゴリあり、URL 重複でない）。
  pending / rejected の stale 行や、書き出し条件を満たさない承認済み行は対象に入らず、
  満たさない行は内訳の理由（not_listed）に数えられる。
- 台帳は無変更（read-only で開くので、実行前後でファイルのバイト列が変わらない）。
- 生成 SQL の冪等性: モック D1（SQLite）に2回適用しても候補だけが消え、2回目でエラーにならない。
- 台帳ファイルが無い場合は exit 1 で分かりやすく終わる。
- レポートの内訳件数（候補でない理由の合計・候補数・対象数）が実分類と一致する。
"""
import datetime
import hashlib
import io
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock
from pathlib import Path

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / 'scripts' / 'llm'))
sys.path.insert(0, str(ROOT / 'scripts' / 'pipeline'))
import approve_policy as ap
import export_approved_sql
import frontier
import recheck_stale as rs

TODAY = datetime.date(2026, 11, 18)   # 3年前の境界は 2023-11-18（approve_policy.stale_cutoff）


def row(**kw):
    """候補になる行を既定とし、kw で1条件だけ崩して境界を確かめる。"""
    base = {'key': 'stale.example.jp', 'site_kind': 'individual', 'freshness': 'stale', 'exempt': 'none',
            'confidence': 'high', 'reviewed_at': '2026-01-01T00:00:00+00:00', 'host': 'stale.example.jp',
            'url': 'https://stale.example.jp/', 'final_url': None, 'title': '古い個人サイト',
            'freshness_signal_at': '2019-01-01', 'freshness_source': 'header',
            # 既掲載（export_approved_sql.build() が書き出す行）の条件。崩すテストはここを上書きする
            'state': 'candidate', 'spam_verdict': 'pass', 'description_ja': '説明。', 'description_en': 'Desc.',
            'categories': '["astronomy"]'}
    base.update(kw)
    if 'url' not in kw:   # URL は key ごとに変える（既定のままだと全行が同じ URL で duplicate_url に落ちる）
        base['url'] = f"https://{base['key']}/"
    return base


def make_ledger(path, rows):
    """frontier / llm_judgement だけの台帳を作る。rows は row() の dict に review_state を足したもの。"""
    db = frontier.connect(str(path))
    try:
        for r in rows:
            db.execute("INSERT INTO frontier (key,host,url,source,discovered_at,state,final_url,title,freshness_signal_at,freshness_source) "
                       "VALUES (?,?,?, 'x', 't', ?, ?, ?, ?, ?)",
                       (r['key'], r['key'], r['url'], r['state'], r['final_url'], r['title'], r['freshness_signal_at'], r['freshness_source']))
            db.execute("INSERT INTO llm_judgement (key,input_hash,origin,model,judged_at,imported_at,spam_verdict,spam_kind,spam_reason,"
                       "description_ja,description_en,categories,tags,adult,site_kind,site_kind_reason,site_scope,confidence,review_state,"
                       "reviewed_at,freshness,exempt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                       (r['key'], 'h' + r['key'], 'judge', 'm', 't', 't', r['spam_verdict'], 'none', 'r', r['description_ja'], r['description_en'],
                        r['categories'], '[]', 'no',
                        r['site_kind'], 'r', 'standalone', r['confidence'], r.get('review_state', 'approved'), r['reviewed_at'],
                        r['freshness'], r['exempt']))
        db.commit()
    finally:
        db.close()


class CandidateBoundary(unittest.TestCase):
    """plan() / not_candidate_reason() の境界（DB 不要、dict 行で確かめる）。"""

    def reason(self, **kw):
        return rs.not_candidate_reason(row(**kw), TODAY)

    def test_exactly_three_years_ago_is_a_candidate(self):
        self.assertEqual(ap.stale_cutoff(TODAY).isoformat(), '2023-11-18')
        self.assertIsNone(self.reason(freshness_signal_at='2023-11-18'))   # ちょうど3年前は候補
        self.assertIsNone(self.reason(freshness_signal_at='2023-11-17'))
        self.assertIsNone(self.reason(freshness_signal_at='2019-01-01'))
        candidates, reasons = rs.plan([row(freshness_signal_at='2023-11-18')], TODAY)
        self.assertEqual([c['key'] for c in candidates], ['stale.example.jp'])
        self.assertEqual(sum(reasons.values()), 0)

    def test_less_than_three_years_is_not_a_candidate(self):
        self.assertEqual(self.reason(freshness_signal_at='2023-11-19'), 'signal_recent')   # 3年未満（境界の翌日）
        self.assertEqual(self.reason(freshness_signal_at='2026-11-18'), 'signal_recent')

    def test_copyright_only_signal_is_not_a_candidate(self):
        self.assertEqual(self.reason(freshness_source='footer_copyright'), 'signal_copyright_only')
        # © でない出所なら同じ古い日付でも候補になる（出所だけが理由であることの裏返し）
        for src in ('header', 'footer_updated', 'sitemap', 'feed'):
            self.assertIsNone(self.reason(freshness_source=src), src)

    def test_exempt_is_not_a_candidate(self):
        for ex in ('rare_genre', 'notable'):
            self.assertEqual(self.reason(exempt=ex), 'exempt', ex)

    def test_exempt_unknown_is_not_a_candidate(self):
        self.assertEqual(self.reason(exempt=None), 'exempt_unknown')   # 未判定（NULL）
        self.assertEqual(self.reason(exempt='something-else'), 'exempt_unknown')

    def test_confidence_not_high_is_not_a_candidate(self):
        for cf in ('medium', 'low', None):
            self.assertEqual(self.reason(confidence=cf), 'confidence_not_high', cf)

    def test_non_individual_is_not_a_candidate(self):
        for kind in ('business', 'organization', 'company', 'unknown', None):
            self.assertEqual(self.reason(site_kind=kind), 'not_individual', kind)

    def test_freshness_not_stale_is_not_a_candidate(self):
        for fr in ('active', 'unknown', None):
            self.assertEqual(self.reason(freshness=fr), 'freshness_not_stale', fr)

    def test_no_signal_is_not_a_candidate(self):
        self.assertEqual(self.reason(freshness_signal_at=None), 'no_signal')
        self.assertEqual(self.reason(freshness_signal_at=''), 'no_signal')

    def test_unparseable_signal_is_not_a_candidate(self):
        # 解釈できない日付は証拠にならない。例外で落ちず、専用の理由コードで数えられる（S1）
        for bad in ('not-a-date', '2023-13-40', '////', '2023/11/18'):
            self.assertEqual(self.reason(freshness_signal_at=bad), 'signal_unparseable', bad)

    def test_plan_agrees_with_stale_evidence(self):
        # plan() の候補判定が approve_policy.stale_evidence() と食い違わないこと（片方だけ候補になる行が無い）。
        # N3: ケースごとに異なる key を付け、key の照合が「全部同じ key」にならないようにする
        cases = [row(key='plain-candidate.example.jp'),
                 row(key='boundary.example.jp', freshness_signal_at='2023-11-18'),
                 row(key='recent.example.jp', freshness_signal_at='2023-11-19'),
                 row(key='copyright.example.jp', freshness_source='footer_copyright'),
                 row(key='notable.example.jp', exempt='notable'),
                 row(key='exempt-unknown.example.jp', exempt=None),
                 row(key='medium.example.jp', confidence='medium'),
                 row(key='business.example.jp', site_kind='business'),
                 row(key='active.example.jp', freshness='active'),
                 row(key='no-signal.example.jp', freshness_signal_at=None)]
        self.assertEqual(len({c['key'] for c in cases}), len(cases))   # key が全ケースで相異なること
        candidates, reasons = rs.plan(cases, TODAY)
        expected = [c for c in cases if ap.stale_evidence(c, TODAY)]
        self.assertEqual([c['key'] for c in expected], ['plain-candidate.example.jp', 'boundary.example.jp'])
        self.assertEqual([c['key'] for c in candidates], [c['key'] for c in expected])
        self.assertEqual(len(candidates) + sum(reasons.values()), len(cases))


class ListedScope(unittest.TestCase):
    """対象は approved の行だけ。pending / rejected の stale 行は load_listed() に入らない。"""

    def test_only_approved_rows_are_loaded(self):
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / 'ledger.sqlite'
            make_ledger(db_path, [
                row(key='candidate.example.jp'),
                row(key='also-listed.example.jp', freshness='active'),   # approved だが候補でない
                row(key='pending.example.jp', review_state='pending'),
                row(key='rejected.example.jp', review_state='rejected'),
            ])
            rows = rs.load_listed(str(db_path))
            self.assertEqual([r['key'] for r in rows], ['also-listed.example.jp', 'candidate.example.jp'])
            candidates, reasons = rs.plan(rows, TODAY)
            self.assertEqual([c['key'] for c in candidates], ['candidate.example.jp'])
            self.assertEqual(dict(reasons), {'freshness_not_stale': 1})


class ExportScope(unittest.TestCase):
    """既掲載の定義は export_approved_sql.build() と同じ（M1）。書き出されない承認済み行は
    対象に入らず、候補にもならず、内訳の not_listed 理由に数えられる。いずれの行も
    候補条件（個人・stale・high・例外なし・古い日付）は満たした状態で崩し、理由がその条件であることを isolating する。"""

    def scope(self, rows):
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / 'ledger.sqlite'
            make_ledger(db_path, rows)
            return rs.load_scope(str(db_path))

    def test_frontier_state_not_candidate_is_not_listed(self):
        listed, skipped, orphans = self.scope([
            row(key='listed.example.jp'),
            row(key='moved-rejected.example.jp', state='rejected'),
            row(key='blocked.example.jp', state='blocked_by_robots'),
            row(key='deferred.example.jp', state='deferred'),
            row(key='fetched.example.jp', state='fetched'),
        ])
        self.assertEqual([r['key'] for r in listed], ['listed.example.jp'])
        self.assertEqual(dict(skipped), {'state_not_candidate': 4})
        self.assertEqual(orphans, 0)
        candidates, _ = rs.plan(listed, TODAY)
        self.assertEqual([c['key'] for c in candidates], ['listed.example.jp'])   # state で落ちた stale 行は候補にならない

    def test_verdict_not_exportable_is_not_listed(self):
        listed, skipped, _ = self.scope([
            row(key='pass.example.jp'),
            row(key='suspect.example.jp', spam_verdict='suspect'),   # suspect は書き出し対象（対照）
            row(key='reject.example.jp', spam_verdict='reject'),
            row(key='deferred-verdict.example.jp', spam_verdict='deferred'),
        ])
        self.assertEqual([r['key'] for r in listed], ['pass.example.jp', 'suspect.example.jp'])
        self.assertEqual(dict(skipped), {'verdict_not_exportable': 2})

    def test_missing_description_is_not_listed(self):
        listed, skipped, _ = self.scope([
            row(key='described.example.jp'),
            row(key='no-ja.example.jp', description_ja=None),
            row(key='empty-en.example.jp', description_en=''),
            row(key='no-both.example.jp', description_ja=None, description_en=None),
        ])
        self.assertEqual([r['key'] for r in listed], ['described.example.jp'])
        self.assertEqual(dict(skipped), {'no_description': 3})

    def test_no_valid_category_is_not_listed(self):
        listed, skipped, _ = self.scope([
            row(key='categorised.example.jp'),
            row(key='empty-cats.example.jp', categories='[]'),
            row(key='bogus-cat.example.jp', categories='["no-such-category"]'),
        ])
        self.assertEqual([r['key'] for r in listed], ['categorised.example.jp'])
        self.assertEqual(dict(skipped), {'no_valid_category': 2})

    def test_broken_categories_json_is_not_listed_and_does_not_crash(self):
        # 壊れた JSON の categories は台帳の異常値: 全体を落とさず「有効なカテゴリが無い」に数える
        listed, skipped, _ = self.scope([
            row(key='categorised.example.jp'),
            row(key='broken-cats.example.jp', categories='[broken'),
        ])
        self.assertEqual([r['key'] for r in listed], ['categorised.example.jp'])
        self.assertEqual(dict(skipped), {'no_valid_category': 1})

    def test_main_survives_a_broken_categories_json(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            db_path = td / 'ledger.sqlite'
            make_ledger(db_path, [row(key='ok.example.jp'),
                                  row(key='broken-cats.example.jp', categories='{"unclosed"')])
            out = io.StringIO()
            with redirect_stdout(out):
                rc = rs.main(['--db', str(db_path), '--today', TODAY.isoformat(),
                              '--report', str(td / 'report.md'), '--sql', str(td / 'delist.sql')])
            self.assertEqual(rc, 0)
            self.assertIn('listed=1', out.getvalue())

    def test_duplicate_url_is_not_listed(self):
        # build() の正規化 URL 重複スキップ: 先行行（key 順）だけが載り、後行は duplicate_url
        listed, skipped, _ = self.scope([
            row(key='aaa-twin.example.jp', url='https://twin.example.jp/'),
            row(key='bbb-twin.example.jp', url='https://www.twin.example.jp'),
        ])
        self.assertEqual([r['key'] for r in listed], ['aaa-twin.example.jp'])
        self.assertEqual(dict(skipped), {'duplicate_url': 1})

    def test_not_listed_reasons_appear_in_the_report(self):
        rows = [row(key='listed.example.jp'),
                row(key='moved.example.jp', state='deferred'),
                row(key='reject.example.jp', spam_verdict='reject'),
                row(key='no-ja.example.jp', description_ja=None),
                row(key='bogus-cat.example.jp', categories='["no-such-category"]')]
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / 'ledger.sqlite'
            make_ledger(db_path, rows)
            listed, skipped, orphans = rs.load_scope(str(db_path))
            candidates, reasons = rs.plan(listed, TODAY)
            report = rs.build_report(listed, candidates, reasons, TODAY, str(db_path), skipped, orphans)
        self.assertEqual(sum(skipped.values()), 4)
        self.assertIn('承認済みだが既掲載でない行: 4 件', report)
        labels = dict(rs.NOT_LISTED_REASONS)
        for why, n in skipped.items():
            self.assertIn(f"| {labels[why]} | {n} |", report)
        # 対象行の母数: 承認済み 5 件のうち既掲載 1 件、と読めること
        self.assertIn('台帳で承認済み 5 件のうち', report)
        self.assertIn('既掲載） 1 件', report)
        self.assertNotIn('moved.example.jp', report.split('## 候補一覧')[1])


class UnparseableSignal(unittest.TestCase):
    """異常な freshness_signal_at を持つ行があっても再点検全体は落ちない（S1）。"""

    def test_plan_counts_unparseable_and_continues(self):
        rows = [row(key='ok.example.jp'),
                row(key='broken.example.jp', freshness_signal_at='not-a-date'),
                row(key='also-ok.example.jp', freshness_signal_at='2023-11-18')]
        candidates, reasons = rs.plan(rows, TODAY)   # 例外にならないこと
        self.assertEqual([c['key'] for c in candidates], ['ok.example.jp', 'also-ok.example.jp'])
        self.assertEqual(dict(reasons), {'signal_unparseable': 1})

    def test_main_survives_an_unparseable_signal(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            db_path = td / 'ledger.sqlite'
            make_ledger(db_path, [row(key='ok.example.jp'),
                                  row(key='broken.example.jp', freshness_signal_at='not-a-date')])
            out = io.StringIO()
            with redirect_stdout(out):
                rc = rs.main(['--db', str(db_path), '--today', TODAY.isoformat(),
                              '--report', str(td / 'report.md'), '--sql', str(td / 'delist.sql')])
            self.assertEqual(rc, 0)
            self.assertIn('listed=2 candidates=1', out.getvalue())
            self.assertIn('not_candidate signal_unparseable: 1', out.getvalue())
            report = (td / 'report.md').read_text(encoding='utf-8')
            self.assertIn(f"| {dict(rs.NOT_CANDIDATE_REASONS)['signal_unparseable']} | 1 |", report)
            self.assertNotIn('broken.example.jp', report.split('## 候補一覧')[1])
            self.assertNotIn('broken.example.jp', (td / 'delist.sql').read_text(encoding='utf-8'))

    def test_invalid_today_is_a_clean_error(self):
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / 'ledger.sqlite'
            make_ledger(db_path, [row()])
            err = io.StringIO()
            with redirect_stderr(err):
                rc = rs.main(['--db', str(db_path), '--today', 'not-a-date',
                              '--report', str(Path(td) / 'r.md'), '--sql', str(Path(td) / 'd.sql')])
            self.assertEqual(rc, 1)
            self.assertIn('invalid --today', err.getvalue())
            self.assertIn('not-a-date', err.getvalue())
            self.assertEqual([p.name for p in Path(td).iterdir()], ['ledger.sqlite'])   # 出力は作らない


class LedgerUnchanged(unittest.TestCase):
    """台帳は read-only: main() を実行してもファイル内容が変わらない。"""

    def test_main_leaves_the_ledger_untouched(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            db_path = td / 'ledger.sqlite'
            make_ledger(db_path, [row(), row(key='active.example.jp', freshness='active', freshness_signal_at='2026-05-01')])
            before = hashlib.sha256(db_path.read_bytes()).hexdigest()
            out = io.StringIO()
            with redirect_stdout(out):
                rc = rs.main(['--db', str(db_path), '--today', TODAY.isoformat(),
                              '--report', str(td / 'report.md'), '--sql', str(td / 'delist.sql')])
            self.assertEqual(rc, 0)
            self.assertIn('listed=2 candidates=1', out.getvalue())
            self.assertEqual(hashlib.sha256(db_path.read_bytes()).hexdigest(), before)
            # 読み取りで WAL / ジャーナル等の副ファイルも残らない
            self.assertEqual(sorted(p.name for p in td.iterdir()), ['delist.sql', 'ledger.sqlite', 'report.md'])
            self.assertIn('stale.example.jp', (td / 'report.md').read_text(encoding='utf-8'))
            self.assertIn('DELETE FROM sites', (td / 'delist.sql').read_text(encoding='utf-8'))


class DelistSqlIdempotent(unittest.TestCase):
    """生成 SQL をモック D1 に2回適用しても、候補だけが消え、2回目は無変化・無エラー。"""

    def make_mock_d1(self, path, site_ids):
        con = sqlite3.connect(str(path))
        con.executescript(
            "CREATE TABLE sites (id TEXT PRIMARY KEY, url TEXT NOT NULL, name TEXT NOT NULL);"
            "CREATE TABLE site_tags (site_id TEXT NOT NULL, label_ja TEXT, label_en TEXT);"
            "CREATE TABLE site_categories (site_id TEXT NOT NULL, category_id TEXT NOT NULL);")
        for sid in site_ids:
            con.execute("INSERT INTO sites VALUES (?, ?, ?)", (sid, f'https://{sid}.example/', sid))
            con.execute("INSERT INTO site_tags VALUES (?, 'タグ', 'tag')", (sid,))
            con.execute("INSERT INTO site_categories VALUES (?, 'astronomy')", (sid,))
        con.commit()
        return con

    def test_sql_applied_twice_deletes_only_candidates(self):
        cand = row()
        keep = row(key='keep.example.jp')
        candidates, _ = rs.plan([cand], TODAY)
        sql = rs.build_sql(candidates, TODAY)
        cand_id, keep_id = export_approved_sql.site_id(cand['key']), export_approved_sql.site_id(keep['key'])
        # 削除は子（site_tags → site_categories）→ sites の順で、候補の id だけを狙う
        stmts = rs.delist_statements(cand)
        self.assertEqual([s.split()[2] for s in stmts], ['site_tags', 'site_categories', 'sites'])
        self.assertTrue(all(cand_id in s for s in stmts))
        with tempfile.TemporaryDirectory() as td:
            con = self.make_mock_d1(Path(td) / 'd1.sqlite', [cand_id, keep_id])
            try:
                for _ in range(2):   # 2回目もエラーにならず、結果が変わらない（冪等）
                    con.executescript(sql)
                    con.commit()
                    self.assertEqual([r[0] for r in con.execute("SELECT id FROM sites ORDER BY id")], [keep_id])
                    self.assertEqual([r[0] for r in con.execute("SELECT site_id FROM site_tags")], [keep_id])
                    self.assertEqual([r[0] for r in con.execute("SELECT site_id FROM site_categories")], [keep_id])
            finally:
                con.close()

    def test_empty_candidates_sql_is_a_noop(self):
        sql = rs.build_sql([], TODAY)
        self.assertNotIn('DELETE', sql)
        with tempfile.TemporaryDirectory() as td:
            con = self.make_mock_d1(Path(td) / 'd1.sqlite', ['fr-someone-00000000'])
            try:
                con.executescript(sql); con.commit()
                self.assertEqual(con.execute("SELECT count(*) FROM sites").fetchone()[0], 1)
            finally:
                con.close()


class MissingLedger(unittest.TestCase):
    """台帳ファイルが存在しない場合は exit 1 で分かりやすく終わる（レポート/SQL は作らない）。"""

    def test_main_returns_1_with_a_clear_message(self):
        with tempfile.TemporaryDirectory() as td:
            missing = str(Path(td) / 'no-such-ledger.sqlite')
            err = io.StringIO()
            with redirect_stderr(err):
                rc = rs.main(['--db', missing, '--report', str(Path(td) / 'r.md'), '--sql', str(Path(td) / 'd.sql')])
            self.assertEqual(rc, 1)
            self.assertIn('no ledger at', err.getvalue())
            self.assertIn(missing, err.getvalue())
            self.assertEqual(list(Path(td).iterdir()), [])

    def test_cli_exits_1(self):
        with tempfile.TemporaryDirectory() as td:
            missing = str(Path(td) / 'no-such-ledger.sqlite')
            proc = subprocess.run([sys.executable, str(ROOT / 'scripts' / 'llm' / 'recheck_stale.py'), '--db', missing],
                                  capture_output=True, text=True)
            self.assertEqual(proc.returncode, 1)
            self.assertIn('no ledger at', proc.stderr)


class ReportBreakdown(unittest.TestCase):
    """レポートの内訳件数が実分類（plan() の Counter）と一致する。"""

    # 理由を1件ずつ網羅する行 + 候補2件
    ROWS = [row(key='cand1.example.jp'), row(key='cand2.example.jp', freshness_signal_at='2023-11-18'),
            row(key='biz.example.jp', site_kind='business'),
            row(key='rare.example.jp', exempt='rare_genre'),
            row(key='notable.example.jp', exempt='notable'),
            row(key='unknown-exempt.example.jp', exempt=None),
            row(key='active.example.jp', freshness='active'),
            row(key='medium.example.jp', confidence='medium'),
            row(key='no-signal.example.jp', freshness_signal_at=None),
            row(key='unparseable.example.jp', freshness_signal_at='not-a-date'),
            row(key='copyright.example.jp', freshness_source='footer_copyright'),
            row(key='recent.example.jp', freshness_signal_at='2023-11-19')]

    def test_breakdown_counts_match_the_classification(self):
        candidates, reasons = rs.plan(self.ROWS, TODAY)
        self.assertEqual(len(candidates), 2)
        self.assertEqual(dict(reasons), {'not_individual': 1, 'exempt': 2, 'exempt_unknown': 1, 'freshness_not_stale': 1,
                                         'confidence_not_high': 1, 'no_signal': 1, 'signal_unparseable': 1,
                                         'signal_copyright_only': 1, 'signal_recent': 1})
        # 内訳の合計 + 候補数 = 対象数（理由は NOT_CANDIDATE_REASONS の全種を網羅する）
        self.assertEqual({why for why, _ in rs.NOT_CANDIDATE_REASONS}, set(reasons))
        self.assertEqual(sum(reasons.values()) + len(candidates), len(self.ROWS))

        report = rs.build_report(self.ROWS, candidates, reasons, TODAY, 'ledger.sqlite')
        self.assertIn(f"対象: 台帳で承認済み {len(self.ROWS)} 件のうち、掲載書き出し（export_approved_sql.py）の条件を満たし"
                      f"実際に `fr-` として書き出される行（既掲載） {len(self.ROWS)} 件", report)
        self.assertIn(f"**非掲載化の候補: {len(candidates)} 件**", report)
        self.assertIn(f"候補でない既掲載: {len(self.ROWS) - len(candidates)} 件", report)
        # 内訳表の各行: ラベルと件数が実分類どおりで、表の件数の合計も一致する
        labels = dict(rs.NOT_CANDIDATE_REASONS)
        total_in_table = 0
        for why, n in reasons.items():
            self.assertIn(f"| {labels[why]} | {n} |", report)
            total_in_table += n
        self.assertEqual(total_in_table, len(self.ROWS) - len(candidates))
        # 候補一覧には候補の key / サイト名（N1）/ 掲載サイト id / 証拠が載り、非候補は載らない
        for c in candidates:
            self.assertIn(f"| {c['key']} | {c['title']} | {export_approved_sql.site_id(c['key'])} |", report)
        self.assertNotIn('biz.example.jp', report.split('## 候補一覧')[1])

    def test_report_with_no_candidates(self):
        rows = [row(freshness='active')]
        candidates, reasons = rs.plan(rows, TODAY)
        report = rs.build_report(rows, candidates, reasons, TODAY, 'ledger.sqlite')
        self.assertIn('**非掲載化の候補: 0 件**', report)
        self.assertIn('候補は無い。', report)

    def test_approved_total_includes_orphans(self):
        # 承認済みの総数は frontier 行の無い承認済み（orphans）を含み、内訳が足し合うと読める
        rows = [row(key='listed.example.jp')]
        candidates, reasons = rs.plan(rows, TODAY)
        report = rs.build_report(rows, candidates, reasons, TODAY, 'ledger.sqlite', orphans=2)
        self.assertIn('台帳で承認済み 3 件のうち', report)
        self.assertIn('frontier 行が無い承認済み判定が 2 件ある', report)
        self.assertIn('承認済みの総数には含めたが', report)

    def test_candidate_table_escapes_all_cells(self):
        # key・サイト名・URL 以外の列（日付・出所・freshness・exempt・信頼度）も '|' と改行を処理する
        cand = row(key='esc.example.jp', freshness_source='foo|bar\nbaz')
        candidates, reasons = rs.plan([cand], TODAY)
        self.assertEqual(len(candidates), 1)
        report = rs.build_report([cand], candidates, reasons, TODAY, 'ledger.sqlite')
        table = report.split('## 候補一覧')[1]
        cand_lines = [ln for ln in table.splitlines() if 'esc.example.jp' in ln]
        self.assertEqual(len(cand_lines), 1)
        self.assertIn('foo\\|bar baz', cand_lines[0])

    def test_plan_raises_on_internal_disagreement(self):
        # not_candidate_reason と stale_evidence の読みが食い違ったら、assert でなく明示の例外で止まる（python -O でも消えない）
        with mock.patch.object(rs, 'not_candidate_reason', lambda row, today=None: None):
            with self.assertRaises(ValueError):
                rs.plan([row(freshness='active')], TODAY)


if __name__ == '__main__':
    unittest.main()

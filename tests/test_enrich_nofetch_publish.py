"""#305 の掲載段・migration 0045・preflight・ランナーの停止伝播。
D1 は実マイグレーション全部から作った in-memory SQLite(test_enrich_publish_stage.FakeD1)。ネットワーク・本番には出ない。
取得しない段そのものの観点表は tests/test_enrich_nofetch_stage.py の冒頭コメントにある。

観点表(確認項目 -> 対応テスト名):
  掲載段で material_source のある行のメディアジョブが excluded になること(通常行は従来どおり pending)
    -> PublishNoFetch.test_no_fetch_publish_excludes_both_media_jobs
       PublishNoFetch.test_plan_marks_no_fetch_only_when_material_source_present
       PublishNoFetch.test_normal_row_without_material_source_keeps_pending_jobs
       PublishNoFetch.test_verify_checks_no_fetch_media_job_exclusion(verify() も除外状態まで確認する)
       PublishNoFetch.test_already_listed_no_fetch_row_leaves_existing_jobs_alone(既掲載に寄せる行では除外は走らない)
       PublishNoFetch.test_no_fetch_adult_row_excludes_both_jobs_too
  ランナーの停止伝播(nofetch 段の Wikidata 中断は終了コード 3、検証不一致は終了コード 1 で中断より優先)
    -> RunnerStopped.test_wikidata_abort_becomes_exit_3
       RunnerStopped.test_no_stop_stays_exit_0
       RunnerStopped.test_verify_failed_wins_over_stopped(verify_failed と stopped が両方立ったら exit 1)
  migration 0045 が空に近い DB・全 migration の流れのどちらでも適用できること
    -> Migration0045.test_applies_to_a_fresh_candidates_table_and_preserves_rows
       Migration0045.test_full_migration_set_from_empty_db_has_the_column
  preflight(material_source 列が無い場合に nofetch 段を含む実行だけが止まること)
    -> Preflight.test_missing_material_source_stops_apply_run_with_nofetch
       Preflight.test_missing_material_source_warns_only_on_dry_run
       Preflight.test_missing_material_source_does_not_stop_run_without_nofetch
       Preflight.test_column_present_passes_with_nofetch
"""
import sqlite3
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT / 'scripts' / 'enrich'))
sys.path.insert(0, str(ROOT / 'scripts' / 'llm'))
sys.path.insert(0, str(ROOT / 'tests'))
import enrich_online as eo
import publish_stage as ps
from test_enrich_publish_stage import FakeD1, add_candidate

MATERIAL_SQL = (ROOT / 'migrations' / '0045_url_candidates_material_source.sql').read_text(encoding='utf-8')


def jobs(d1, sid):
    return {r['kind']: dict(r) for r in d1.db.execute('SELECT * FROM site_media_jobs WHERE site_id=?', (sid,))}


class PublishNoFetch(unittest.TestCase):
    def setUp(self):
        self.d1 = FakeD1()
        self.logs = []

    def run_stage(self):
        return ps.run(self.d1, limit=50, apply=True, log=self.logs.append)

    def test_no_fetch_publish_excludes_both_media_jobs(self):
        add_candidate(self.d1, material_source='wikidata:Q866')
        res = self.run_stage()
        self.assertEqual((res['published'], res['held'], res['errors']), (1, 0, 0), self.logs)
        sid = ps.site_id('alpha.example.jp')
        self.assertIsNotNone(self.d1.one('SELECT 1 FROM sites WHERE id=?', (sid,)))   # 画像なしで掲載される
        js = jobs(self.d1, sid)
        self.assertEqual({k: (v['state'], v['eligible'], v['excluded']) for k, v in js.items()},
                         {'favicon': ('excluded', 0, 1), 'thumbnail': ('excluded', 0, 1)})
        self.assertEqual(self.d1.one("SELECT state FROM url_progress WHERE identity_key='alpha.example.jp/'")[0], 'published')

    def test_plan_marks_no_fetch_only_when_material_source_present(self):
        add_candidate(self.d1, material_source='wikidata:Q866')
        row = dict(self.d1.query("SELECT p.identity_key,c.* FROM url_progress p JOIN url_candidates c USING(identity_key) "
                                 "WHERE p.identity_key='alpha.example.jp/'")[0])
        self.assertTrue(ps.plan(row)['no_fetch'])
        row['material_source'] = None
        self.assertFalse(ps.plan(row)['no_fetch'])
        row['material_source'] = '   '
        self.assertFalse(ps.plan(row)['no_fetch'])   # 空白だけは材料なし(通常行)として扱う

    def test_normal_row_without_material_source_keeps_pending_jobs(self):
        add_candidate(self.d1)   # material_source は NULL(通常の取得行)
        res = self.run_stage()
        self.assertEqual(res['published'], 1, self.logs)
        js = jobs(self.d1, ps.site_id('alpha.example.jp'))
        self.assertEqual({k: (v['state'], v['eligible'], v['excluded']) for k, v in js.items()},
                         {'favicon': ('pending', 1, 0), 'thumbnail': ('pending', 1, 0)})

    def test_verify_checks_no_fetch_media_job_exclusion(self):
        add_candidate(self.d1, material_source='wikidata:Q866')
        row = dict(self.d1.query("SELECT p.identity_key,c.* FROM url_progress p JOIN url_candidates c USING(identity_key) "
                                 "WHERE p.identity_key='alpha.example.jp/'")[0])
        p = ps.plan(row)
        res = self.run_stage()
        self.assertEqual(res['published'], 1, self.logs)
        self.assertEqual(ps.verify(self.d1, p), [])
        self.d1.db.execute("UPDATE site_media_jobs SET state='pending', eligible=1, excluded=0 WHERE site_id=? AND kind='favicon'", (p['id'],))
        problems = ps.verify(self.d1, p)
        self.assertTrue(any('no_fetch media jobs not excluded' in x for x in problems), problems)

    def test_already_listed_no_fetch_row_leaves_existing_jobs_alone(self):
        # 境界: 既掲載として寄せる経路(media_and_state)では除外処理は走らない。既存サイトのジョブが
        # 通常行由来なら対象外で、掲載済みサイト行を変更しない原則どおりジョブも触らない(docs/operations/enrich.md)
        add_candidate(self.d1, material_source='wikidata:Q866')
        self.d1.db.execute("INSERT INTO sites(id,url,name,description_ja,description_en) VALUES('manual-1','http://www.Alpha.example.jp','Hand name','手書き','Hand')")
        self.d1.db.execute("INSERT INTO site_categories VALUES('manual-1','arts')")
        self.d1.db.execute("UPDATE url_progress SET state='approved' WHERE identity_key='alpha.example.jp/'")   # sites INSERT のトリガが published に寄せるので戻す(既存テストと同じ)
        res = self.run_stage()
        self.assertEqual((res['already_listed'], res['published']), (1, 0), self.logs)
        js = jobs(self.d1, 'manual-1')
        self.assertEqual({k: (v['state'], v['eligible'], v['excluded']) for k, v in js.items()},
                         {'favicon': ('pending', 1, 0), 'thumbnail': ('pending', 1, 0)})

    def test_no_fetch_adult_row_excludes_both_jobs_too(self):
        add_candidate(self.d1, adult='yes', material_source='wikidata:Q866')
        res = self.run_stage()
        self.assertEqual(res['published'], 1, self.logs)
        js = jobs(self.d1, ps.site_id('alpha.example.jp'))
        self.assertEqual({k: (v['state'], v['eligible'], v['excluded']) for k, v in js.items()},
                         {'favicon': ('excluded', 0, 1), 'thumbnail': ('excluded', 0, 1)})


class RunnerStopped(unittest.TestCase):
    """S2: nofetch 段の Wikidata 中断(429/503)がランナーの終了コード 3(レート制限)に伝わること。"""

    def run_with_nofetch_stats(self, stats):
        orig = eo.nofetch_stage.run
        eo.nofetch_stage.run = lambda *a, **k: stats
        try:
            out = []
            code, _, _ = eo.run_pipeline(FakeD1(), stages=('nofetch',), apply=True, out=out.append, bookmark_fn=lambda c: 'bm-1')
            return code, '\n'.join(map(str, out))
        finally:
            eo.nofetch_stage.run = orig

    def test_wikidata_abort_becomes_exit_3(self):
        code, text = self.run_with_nofetch_stats({'selected': 2, 'moved': 0, 'held': 0, 'lookup_failed': 0, 'verify_failed': 0, 'stopped': 'WDQS 429'})
        self.assertEqual(code, 3)
        self.assertIn('nofetch', text)
        self.assertIn('WDQS 429', text)

    def test_no_stop_stays_exit_0(self):
        code, _ = self.run_with_nofetch_stats({'selected': 0, 'moved': 0, 'held': 0, 'lookup_failed': 0, 'verify_failed': 0, 'stopped': None})
        self.assertEqual(code, 0)

    def test_verify_failed_wins_over_stopped(self):
        # 中断以前の行で verify_failed が立っていたら、データ不整合(exit 1)をレート制限(exit 3)に隠さない
        code, text = self.run_with_nofetch_stats({'selected': 2, 'moved': 0, 'held': 0, 'lookup_failed': 0, 'verify_failed': 1, 'stopped': 'WDQS 429'})
        self.assertEqual(code, 1)
        self.assertIn('verify', text)


class Migration0045(unittest.TestCase):
    def test_applies_to_a_fresh_candidates_table_and_preserves_rows(self):
        db = sqlite3.connect(':memory:')
        db.executescript((ROOT / 'migrations' / '0036_url_candidates.sql').read_text(encoding='utf-8'))
        db.execute("INSERT INTO url_candidates(identity_key,title) VALUES('a.jp/','既存の行')")
        db.executescript(MATERIAL_SQL)   # 空に近い DB(候補表だけ)へそのまま適用できる
        cols = {r[1]: r for r in db.execute('PRAGMA table_info(url_candidates)')}
        self.assertIn('material_source', cols)
        self.assertEqual(cols['material_source'][2], 'TEXT')
        self.assertEqual(cols['material_source'][3], 0)   # NULL 可
        self.assertEqual(db.execute("SELECT title,material_source FROM url_candidates WHERE identity_key='a.jp/'").fetchone(), ('既存の行', None))
        db.execute("INSERT INTO url_candidates(identity_key) VALUES('b.jp/')")   # 列なし INSERT も従来どおり
        db.execute("UPDATE url_candidates SET material_source='wikidata:Q866' WHERE identity_key='b.jp/'")
        self.assertEqual(db.execute("SELECT material_source FROM url_candidates WHERE identity_key='b.jp/'").fetchone()[0], 'wikidata:Q866')

    def test_full_migration_set_from_empty_db_has_the_column(self):
        import export_sites
        db = export_sites.load_db(str(ROOT))   # 空 DB に全 migration を順に適用したもの
        names = [r[1] for r in db.execute('PRAGMA table_info(url_candidates)')]
        self.assertIn('material_source', names)
        self.assertIn('site_name', names)


class Preflight(unittest.TestCase):
    def setUp(self):
        self.d1 = FakeD1()
        self.out = []

    def preflight(self, apply, nofetch_active=True):
        return eo.preflight(self.d1, apply, lambda c: 'bm-1', self.out.append,
                            judge_active=False, llm_active=False, nofetch_active=nofetch_active)

    def test_missing_material_source_stops_apply_run_with_nofetch(self):
        self.d1.db.execute('ALTER TABLE url_candidates DROP COLUMN material_source')
        with self.assertRaises(eo.Stop) as cm:
            self.preflight(apply=True)
        self.assertEqual(cm.exception.code, 1)
        self.assertIn('material_source', cm.exception.message)
        self.assertIn('migration 0045', cm.exception.message)

    def test_missing_material_source_warns_only_on_dry_run(self):
        self.d1.db.execute('ALTER TABLE url_candidates DROP COLUMN material_source')
        self.preflight(apply=False)
        self.assertTrue(any('WARNING' in m and 'material_source' in m for m in self.out), self.out)

    def test_missing_material_source_does_not_stop_run_without_nofetch(self):
        self.d1.db.execute('ALTER TABLE url_candidates DROP COLUMN material_source')
        counts = self.preflight(apply=True, nofetch_active=False)   # nofetch 段を含まない実行は止まらない
        self.assertIn('blocked', counts)

    def test_column_present_passes_with_nofetch(self):
        counts = self.preflight(apply=True)
        self.assertIn('blocked', counts)
        self.assertFalse(any('material_source' in m for m in self.out), self.out)


if __name__ == '__main__':
    unittest.main()

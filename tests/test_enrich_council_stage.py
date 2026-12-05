"""Stage "council" (scripts/enrich/council_stage.py): project finished deliberations into the
public council_posts table (#53). D1 is an in-memory SQLite built from the repo's REAL migrations.
No network, no production D1, no files.
Also covers the runner side of #53: preflight's migration 0046 check (only runs including the
council stage stop when council_posts is missing) and the absence of a --council-limit option
(the stage projects the full set, deletions included, so it takes no per-run cap)."""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT / 'tests'))
import enrich_online as eo
from enrich import council_stage as cs
from test_enrich_publish_stage import FakeD1, add_candidate

KEY = 'alpha.example.jp/'


def add_deliberation(d1, key=KEY, status='decided', decision='approve', decided_at='2026-12-01T00:00:00Z', **kw):
    row = dict(identity_key=key, status=status, decision=decision, input_hash='hash-1',
               shiro_vote='approve', shiro_reason='広告が少なく独自の内容', shiro_model='m-shiro',
               kuro_vote='approve', kuro_reason='量産でなく手作りの構成', kuro_model='m-kuro',
               yomogi_vote='hold', yomogi_reason='更新は少ないが長く続いている', yomogi_model='m-yomogi',
               decided_at=decided_at, updated_at=decided_at)
    row.update(kw)
    cols = ','.join(row)
    d1.db.execute(f'INSERT INTO deliberations ({cols}) VALUES ({",".join("?" * len(row))})', list(row.values()))


class Council(unittest.TestCase):
    def setUp(self):
        self.d1 = FakeD1()
        self.logs = []

    def run_stage(self, apply=True):
        return cs.run(self.d1, apply=apply, log=self.logs.append)

    def post(self, key=KEY):
        return self.d1.one('SELECT * FROM council_posts WHERE identity_key=?', (key,))

    def test_decided_row_is_projected_with_public_fields_only(self):
        add_candidate(self.d1, site_name='アルファ')
        add_deliberation(self.d1)
        res = self.run_stage()
        self.assertEqual((res['selected'], res['projected'], res['removed']), (1, 1, 0))
        post = self.post()
        self.assertEqual(post['name'], 'アルファ')            # url_candidates.site_name
        self.assertEqual(post['host'], 'alpha.example.jp')
        self.assertEqual(post['status'], 'decided')
        self.assertEqual(post['decision'], 'approve')
        self.assertEqual(post['shiro_reason'], '広告が少なく独自の内容')
        self.assertEqual(post['yomogi_vote'], 'hold')
        self.assertEqual(post['adult'], 'no')                  # 属性だけが移る
        cols = [r[1] for r in self.d1.db.execute('PRAGMA table_info(council_posts)').fetchall()]
        for private in ('shiro_model', 'kuro_model', 'yomogi_model', 'input_hash', 'lease_until'):
            self.assertNotIn(private, cols)

    def test_site_name_wins_over_candidate_name(self):
        add_candidate(self.d1, site_name='候補の名前')
        self.d1.db.execute("INSERT INTO sites(id,url,name,description_ja,progress_key) VALUES('s1','https://alpha.example.jp/','掲載名','説明',?)", (KEY,))
        add_deliberation(self.d1)
        self.run_stage()
        self.assertEqual(self.post()['name'], '掲載名')

    def test_meeting_row_is_projected_without_decision(self):
        add_candidate(self.d1)
        add_deliberation(self.d1, status='meeting', decision=None, decided_at=None)
        self.run_stage()
        post = self.post()
        self.assertEqual(post['status'], 'meeting')
        self.assertIsNone(post['decision'])

    def test_running_row_is_not_projected(self):
        add_candidate(self.d1)
        add_deliberation(self.d1, status='running', decision=None, decided_at=None)
        res = self.run_stage()
        self.assertEqual(res['selected'], 0)
        self.assertIsNone(self.post())

    def test_dry_run_writes_nothing(self):
        add_candidate(self.d1)
        add_deliberation(self.d1)
        res = self.run_stage(apply=False)
        self.assertEqual(res['projected'], 1)
        self.assertEqual(self.d1.writes, 0)
        self.assertIsNone(self.post())

    def test_second_run_is_a_noop(self):
        add_candidate(self.d1)
        add_deliberation(self.d1)
        self.run_stage()
        res = self.run_stage()
        self.assertEqual((res['projected'], res['removed'], res['unchanged']), (0, 0, 1))

    def test_changed_reason_is_reprojected(self):
        add_candidate(self.d1)
        add_deliberation(self.d1)
        self.run_stage()
        self.d1.db.execute("UPDATE deliberations SET kuro_reason='理由が変わった' WHERE identity_key=?", (KEY,))
        res = self.run_stage()
        self.assertEqual(res['projected'], 1)
        self.assertEqual(self.post()['kuro_reason'], '理由が変わった')

    def test_row_back_to_running_is_removed(self):
        add_candidate(self.d1)
        add_deliberation(self.d1)
        self.run_stage()
        self.d1.db.execute("UPDATE deliberations SET status='running' WHERE identity_key=?", (KEY,))
        res = self.run_stage()
        self.assertEqual(res['removed'], 1)
        self.assertIsNone(self.post())


class Preflight(unittest.TestCase):
    def setUp(self):
        self.d1 = FakeD1()
        self.out = []

    def preflight(self, apply, council_active=True):
        return eo.preflight(self.d1, apply, lambda c: 'bm-1', self.out.append,
                            judge_active=False, llm_active=False, council_active=council_active)

    def test_missing_council_posts_stops_apply_run_with_council(self):
        self.d1.db.execute('DROP TABLE council_posts')
        with self.assertRaises(eo.Stop) as cm:
            self.preflight(apply=True)
        self.assertEqual(cm.exception.code, 1)
        self.assertIn('council_posts', cm.exception.message)
        self.assertIn('migration 0046', cm.exception.message)

    def test_missing_council_posts_warns_only_on_dry_run(self):
        self.d1.db.execute('DROP TABLE council_posts')
        self.preflight(apply=False)
        self.assertTrue(any('WARNING' in m and 'council_posts' in m for m in self.out), self.out)

    def test_missing_council_posts_does_not_stop_run_without_council(self):
        self.d1.db.execute('DROP TABLE council_posts')
        counts = self.preflight(apply=True, council_active=False)   # council 段を含まない実行は止まらない
        self.assertIsNotNone(counts)

    def test_table_present_passes_with_council(self):
        counts = self.preflight(apply=True)
        self.assertIsNotNone(counts)
        self.assertFalse(any('council_posts' in m for m in self.out), self.out)

    def test_pipeline_stops_before_council_stage_when_table_missing(self):
        self.d1.db.execute('DROP TABLE council_posts')
        code, *_ = eo.run_pipeline(self.d1, stages=('council',), apply=True, out=self.out.append, bookmark_fn=lambda c: 'bm-1')
        self.assertEqual(code, 1)
        self.assertTrue(any('migration 0046' in m for m in self.out), self.out)


class CouncilLimitOption(unittest.TestCase):
    def test_council_limit_is_not_accepted(self):
        with self.assertRaises(SystemExit):   # 未知の引数として引数エラーになる(無言で無視されない)
            eo.main(['--council-limit', '5'], client=FakeD1())

    def test_council_has_no_default_limit(self):
        self.assertNotIn('council', eo.DEFAULT_LIMITS)


if __name__ == '__main__':
    unittest.main()

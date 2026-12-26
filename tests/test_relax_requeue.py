"""#306 / #304 の戻しツール(scripts/relax_requeue.py)。D1 = 実 migration の in-memory SQLite。ネットワーク・LLM なし。"""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT / 'tests'))
import relax_requeue as rq  # noqa: E402
from enrich import publish_stage as ps  # noqa: E402
from test_enrich_publish_stage import FakeD1, add_candidate  # noqa: E402


class FakeLease:
    def acquire(self):
        return True

    def renew(self):
        pass

    def release(self):
        pass


def state(d1, key):
    return d1.one("SELECT p.state, c.state, c.reject_reason, c.review_state, c.review_reason FROM url_progress p JOIN url_candidates c "
                  "USING(identity_key) WHERE identity_key=?", (key + '/',))


class Relax(unittest.TestCase):
    def setUp(self):
        self.d1, self.out = FakeD1(), []
        # refetch: 取得段の却下(#306 で理由にしない)と robots(#304)
        for key, ps_, rr in (('thin.example.jp', 'rejected', 'thin_content'), ('city.example.lg.jp', 'rejected', 'public_body_other_pipeline'),
                             ('rob.example.jp', 'blocked', 'robots'), ('noidx.example.jp', 'rejected', 'noindex'),
                             ('dns.example.jp', 'failed', 'dns_nxdomain')):
            add_candidate(self.d1, key, state=ps_, review_state=None, spam_verdict=None, reject_reason=rr)
        # approve: 説明・カテゴリがそろっている保留(LLM 無し)
        add_candidate(self.d1, 'pub.example.jp', state='candidate', review_state='pending', review_reason='public_body', site_kind='organization')
        # rejudge: suspect insufficient_input で説明なし
        add_candidate(self.d1, 'insuf.example.jp', state='candidate', review_state='pending', review_reason='not_pass', spam_verdict='suspect',
                      spam_kind='insufficient_input', description_ja=None, description_en=None, text_head='小さな店です')
        # keep: 人の決定・スパム疑い
        add_candidate(self.d1, 'human.example.jp', state='candidate', review_state='pending', review_reason='human:hold')
        add_candidate(self.d1, 'spamq.example.jp', state='candidate', review_state='pending', spam_verdict='suspect', spam_kind='spam')
        # progress (#304): approved なのに url_progress が candidate
        add_candidate(self.d1, 'lost.example.jp', state='candidate', review_state='approved', review_reason='auto_approved')

    def run_tool(self, *args):
        return rq.main(list(args), client=self.d1, lease=FakeLease(), out=self.out.append, bookmark=lambda c: 'bm')

    def test_dry_run_writes_nothing_and_counts(self):
        w = self.d1.writes
        self.assertEqual(self.run_tool(), 0)
        self.assertEqual(self.d1.writes, w)
        text = '\n'.join(self.out)
        for line in ('refetch   thin_content', 'refetch   robots ', 'approve   policy_ok', 'rejudge   no_description', 'progress  approved_not_in_progress',
                     'keep      human', 'keep      suspect_spam'):
            self.assertIn(line, text)
        self.assertIn('LLM 無しで掲載へ(approve+progress)=2', text)
        self.assertNotIn('noidx', text)
        self.assertNotIn('dns.example', text)

    def test_no_llm_moves_only_publishable_rows_and_is_idempotent(self):
        # #434: 見送り以外の遷移では公開用理由を消す(approve 経路)
        self.d1.db.execute("UPDATE url_progress SET reason_code='public_body' WHERE identity_key='pub.example.jp/'")
        self.assertEqual(self.run_tool('--apply', '--no-llm'), 0)
        self.assertIsNone(self.d1.one("SELECT reason_code FROM url_progress WHERE identity_key='pub.example.jp/'")[0])
        self.assertEqual(state(self.d1, 'pub.example.jp')[0::3], ('approved', 'approved'))
        self.assertEqual(state(self.d1, 'pub.example.jp')[4], rq.APPROVE_REASON)
        self.assertEqual(state(self.d1, 'lost.example.jp')[0], 'approved')
        self.assertEqual(state(self.d1, 'thin.example.jp')[0], 'rejected')         # not part of --no-llm
        self.assertEqual(state(self.d1, 'insuf.example.jp')[0], 'candidate')
        res = ps.run(self.d1, limit=10, apply=True, log=lambda *_: None)          # the publish stage lists them without the LLM
        self.assertEqual(res['published'], 2)
        self.out.clear()
        self.assertEqual(self.run_tool('--apply', '--no-llm'), 0)
        self.assertIn("moved={}", '\n'.join(self.out))

    def test_apply_all_kinds_keeps_both_tables_in_step(self):
        # #434: refetch で準備中に戻る行は、見送り理由を残さない
        self.d1.db.execute("UPDATE url_progress SET reason_code='robots' WHERE identity_key='rob.example.jp/'")
        self.assertEqual(self.run_tool('--apply'), 0)
        self.assertIsNone(self.d1.one("SELECT reason_code FROM url_progress WHERE identity_key='rob.example.jp/'")[0])
        self.assertEqual(tuple(state(self.d1, 'thin.example.jp')), ('discovered', 'discovered', None, None, None))
        self.assertEqual(tuple(state(self.d1, 'city.example.lg.jp'))[:3], ('discovered', 'discovered', None))
        self.assertEqual(tuple(state(self.d1, 'rob.example.jp'))[:3], ('discovered', 'discovered', None))
        self.assertEqual(tuple(state(self.d1, 'insuf.example.jp'))[0::3], ('fetched', None))
        for key, want in (('noidx.example.jp', 'rejected'), ('dns.example.jp', 'failed'), ('human.example.jp', 'candidate'), ('spamq.example.jp', 'candidate')):
            self.assertEqual(state(self.d1, key)[0], want, key)
        self.assertNotIn('verify mismatch', '\n'.join(self.out))

    def test_listed_rows_are_settled_without_the_gate_or_the_llm(self):
        # #304: already listed under another spelling; old English-only tags would fail gate:quality_tags if sent back to 'approved'
        for key, extra in (('old.example.jp', {'review_state': 'approved', 'review_reason': 'auto_approved'}),
                           ('held.example.jp', {'review_state': 'pending', 'review_reason': 'public_body'})):
            add_candidate(self.d1, key, state='approved')
            ps.run(self.d1, limit=10, apply=True, log=lambda *_: None)
            for t in ('url_progress', 'url_candidates'):
                self.d1.db.execute(f'DELETE FROM {t} WHERE identity_key=?', (key + '/',))
            add_candidate(self.d1, key, state='candidate', tags='["university|university"]', **extra)
        sites = self.d1.one('SELECT COUNT(*) FROM sites')[0]
        self.assertEqual(self.run_tool('--apply', '--no-llm'), 0)
        for key in ('old.example.jp', 'held.example.jp'):
            self.assertEqual(state(self.d1, key)[0::3], ('published', 'approved'), key)
        self.assertEqual(self.d1.one('SELECT COUNT(*) FROM sites')[0], sites)
        self.assertNotIn('verify mismatch', '\n'.join(self.out))

    def test_unlisted_mismatch_failing_a_quality_gate_waits_for_the_llm(self):
        add_candidate(self.d1, 'tags.example.jp', state='candidate', review_state='approved', tags='["university|university"]')
        self.assertEqual(self.run_tool('--apply', '--no-llm'), 0)
        self.assertEqual(state(self.d1, 'tags.example.jp')[0], 'candidate')
        self.assertIn('progress_gate gate:quality_tags', ' '.join('\n'.join(self.out).split()))

    def test_second_cycle_after_fetch_and_judge_requeues_nothing(self):
        from enrich import fetch_stage as fs, judge_stage as js
        from test_enrich_fetch_stage import ok, err
        from test_enrich_quality_stages import ScriptedLLM
        self.d1.db.execute("UPDATE url_candidates SET notes='old note' WHERE identity_key='insuf.example.jp/'")
        self.assertEqual(self.run_tool('--apply'), 0)
        self.assertEqual(state(self.d1, 'insuf.example.jp')[0], 'fetched')
        self.assertEqual(self.d1.one("SELECT notes FROM url_candidates WHERE identity_key='insuf.example.jp/'")[0], 'old note')

        def fetch(url):
            if 'rob.' in url:
                return err('robots_disallowed')        # still refused under the fixed parser
            if 'thin.' in url:
                return err('redirect_offsite')         # a redirect to a non-http scheme
            return {**ok(), 'final_url': url}
        mine = ('thin.example.jp', 'city.example.lg.jp', 'rob.example.jp', 'insuf.example.jp')
        self.d1.db.execute("UPDATE url_progress SET state='published' WHERE state='discovered' AND identity_key NOT IN (?,?,?)",
                           [k + '/' for k in mine[:3]])
        fs.run(self.d1, limit=20, apply=True, log=lambda *_: None, fetch=fetch)
        llm = ScriptedLLM({('describe', 'dj'): (None, None), ('describe', 'de'): (None, None)})   # the text supports no description
        js.run(self.d1, limit=20, apply=True, log=lambda *_: None, llm=llm)
        self.assertEqual(state(self.d1, 'rob.example.jp')[:3], ('blocked', state(self.d1, 'rob.example.jp')[1], 'robots'))
        self.assertEqual(state(self.d1, 'thin.example.jp')[0], 'rejected')
        for key in ('insuf.example.jp', 'city.example.lg.jp'):
            self.assertEqual(state(self.d1, key)[0::3], ('candidate', 'pending'), key)
        before = [tuple(state(self.d1, k)) for k in mine]
        self.out.clear()
        self.assertEqual(self.run_tool('--apply', '--limit', '1'), 0)
        text = '\n'.join(self.out)
        self.assertIn('keep      already_requeued', text)
        self.assertIn('refetch=0', text)
        self.assertIn('rejudge=0', text)
        self.assertEqual([tuple(state(self.d1, k)) for k in mine], before)

    def test_rights_sign_rows_are_kept_for_humans(self):
        # #427: 権利の兆候で保留中の行は、ポリシーが承認する形（説明・カテゴリあり）でも戻さない
        add_candidate(self.d1, 'rights.example.jp', state='candidate', review_state='pending', review_reason='rights_suspect',
                      rights='suspect')
        self.assertEqual(self.run_tool(), 0)
        self.assertIn('rights_suspect', '\n'.join(self.out))
        self.assertEqual(state(self.d1, 'rights.example.jp')[3:], ('pending', 'rights_suspect'))   # 動いていない
        # 兆候が無い行は従来どおり承認へ戻る
        add_candidate(self.d1, 'clear.example.jp', state='candidate', review_state='pending', review_reason='public_body',
                      rights='clear', site_kind='organization')
        self.run_tool('--apply')
        self.assertEqual(state(self.d1, 'clear.example.jp')[3], 'approved')

    def test_marks_hold_the_state_before_the_move(self):
        import json
        self.run_tool('--apply')
        v = json.loads(self.d1.one("SELECT cursor_value FROM discovery_cursors WHERE source='relax' AND cursor_key='thin.example.jp/'")[0])
        self.assertEqual((v['action'], v['reject_reason']), ('refetch', 'thin_content'))
        self.assertIsNone(self.d1.one("SELECT 1 FROM discovery_cursors WHERE source='relax' AND cursor_key='pub.example.jp/'"))

    def test_exclude_by_host_or_key(self):
        self.assertEqual(self.run_tool('--apply', '--exclude', 'WWW.pub.example.jp,lost.example.jp/', '--exclude', 'thin.example.jp'), 0)
        for key, want in (('pub.example.jp', 'candidate'), ('lost.example.jp', 'candidate'), ('thin.example.jp', 'rejected'),
                          ('city.example.lg.jp', 'discovered')):
            self.assertEqual(state(self.d1, key)[0], want, key)
        self.assertIn('keep      excluded', '\n'.join(self.out))

    def test_old_name_shape_rejections_are_refetched_and_refused_rows_are_not_requeued(self):
        add_candidate(self.d1, '0762231234.jp', state='rejected', review_state=None, spam_verdict=None, reject_reason='spam_like_name')
        add_candidate(self.d1, 'a-b-c-d-e.jp', state='candidate', review_state='pending', review_reason='public_body', site_kind='organization')
        add_candidate(self.d1, 'refused.example.jp', state='candidate', review_state='pending', review_reason='judge_refused',
                      spam_verdict=None, description_ja=None, description_en=None)
        self.assertEqual(self.run_tool('--apply'), 0)
        for key, want in (('0762231234.jp', 'discovered'), ('a-b-c-d-e.jp', 'approved'), ('refused.example.jp', 'candidate')):
            self.assertEqual(state(self.d1, key)[0], want, key)
        self.assertIn('refetch   spam_like_name', '\n'.join(self.out))
        self.assertIn('keep      judge_refused', '\n'.join(self.out))

    def test_a_user_page_under_a_listed_host_is_not_settled_as_listed(self):
        add_candidate(self.d1, 'isp.example.jp', state='approved')
        ps.run(self.d1, limit=10, apply=True, log=lambda *_: None)
        url = 'https://isp.example.jp/~taro/'
        add_candidate(self.d1, 'isp.example.jp/~taro', state='candidate', review_state='pending', review_reason='public_body',
                      frontier_key='isp.example.jp', host='isp.example.jp', url=url, final_url=url)
        self.assertEqual(self.run_tool('--apply', '--no-llm'), 0)
        self.assertEqual(state(self.d1, 'isp.example.jp/~taro')[0], 'approved')

    def test_the_site_id_rule_is_the_same_as_the_publish_stage(self):
        for key, listed_url in (('sonpo.example.jp', 'https://www.sonpo.example.jp/sonpo'), ('isp2.example.jp', 'https://isp2.example.jp/~old/')):
            self.d1.db.execute("INSERT INTO sites(id,url,name,description_ja) VALUES(?,?,'n','説明')", (ps.site_id(key), listed_url))
            add_candidate(self.d1, key, state='rejected', review_state=None, spam_verdict=None, reject_reason='thin_content')
        self.assertEqual(self.run_tool('--apply'), 0)
        self.assertEqual(state(self.d1, 'sonpo.example.jp')[0], 'rejected')     # the same site: a duplicate
        self.assertEqual(state(self.d1, 'isp2.example.jp')[0], 'discovered')    # the listed one is a personal page

    def test_the_same_host_rule_is_the_same_as_the_publish_stage(self):
        for sid, url in (('fr-x', 'https://below.example.jp/sonpo'), ('fr-y', 'https://person.example.jp/~old/'),
                         ('pb-z', 'https://agency.example.go.jp/isa/')):
            self.d1.db.execute("INSERT INTO sites(id,url,name,description_ja) VALUES(?,?,'n','説明')", (sid, url))
        for key in ('below.example.jp', 'person.example.jp', 'agency.example.go.jp'):
            add_candidate(self.d1, key, state='rejected', review_state=None, spam_verdict=None, reject_reason='thin_content')
        self.assertEqual(self.run_tool('--apply'), 0)
        for key, want in (('below.example.jp', 'rejected'), ('person.example.jp', 'discovered'), ('agency.example.go.jp', 'discovered')):
            self.assertEqual(state(self.d1, key)[0], want, key)

    def test_duplicate_of_listed_site_is_not_refetched(self):
        add_candidate(self.d1, 'dup.example.jp', state='approved')
        ps.run(self.d1, limit=10, apply=True, log=lambda *_: None)
        self.d1.db.execute("UPDATE sites SET url='https://dup.example.jp/?locale=ja' WHERE url LIKE 'https://dup.example.jp%'")
        add_candidate(self.d1, 'www.dup.example.jp', state='rejected', review_state=None, spam_verdict=None, reject_reason='redirect_offsite',
                      frontier_key='dup.example.jp', url='https://www.dup.example.jp/', final_url='https://www.dup.example.jp/')
        self.run_tool()
        self.assertIn('keep      duplicate', '\n'.join(self.out))


if __name__ == '__main__':
    unittest.main()

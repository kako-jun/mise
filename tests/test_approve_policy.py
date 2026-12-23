"""自動承認ポリシー（#129、#306 で緩和）。ネットワーク不要。"""
import datetime
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / 'scripts' / 'llm'))
sys.path.insert(0, str(ROOT / 'scripts' / 'pipeline'))
import approve_policy as ap
import frontier

TODAY = datetime.date(2026, 11, 18)


def row(**kw):
    base = {'key': 'example.jp', 'title': 'たろうの部屋', 'spam_verdict': 'pass', 'confidence': 'high',
            'description_ja': '個人の趣味サイト。', 'description_en': 'A personal hobby site.', 'categories': json.dumps(['astronomy']),
            'site_kind': 'individual', 'freshness': 'active', 'exempt': 'none', 'freshness_signal_at': '2026-05-01', 'freshness_source': 'header'}
    base.update(kw)
    return base


class Decide(unittest.TestCase):
    """#306: 止めるのはスパム・駐車の疑い・説明/カテゴリの欠落・証拠つきの更新停止だけ。それ以外の疑いは承認する。"""
    def d(self, **kw):
        return ap.explain(row(**kw), TODAY)

    def test_public_bodies_are_approved(self):
        # 公的機関は保留にしない(#306。public-bodies で既に載っているものは掲載段が既掲載として扱う)
        for desc in ('都道府県が設置する15〜39歳の若年求職者向け就職支援施設を解説するサイト。', '市が運営する子育て情報サイト。', '市立図書館のサイト。'):
            self.assertEqual(self.d(site_kind='organization', description_ja=desc), ('approve', 'ok'), desc)
        for host in ('www.city.kanazawa.ishikawa.jp', 'example.lg.jp', 'moj.go.jp', 'school.ed.jp'):
            self.assertEqual(self.d(site_kind='organization', key=host), ('approve', 'ok'), host)
        self.assertTrue(ap.public_looking({'key': 'example.lg.jp'}))   # 属性としての判定は残る

    def test_active_individual_approved(self):
        self.assertEqual(self.d(), ('approve', 'ok'))
        self.assertEqual(ap.decide(row(), TODAY), 'approve')

    def test_non_individual_ignores_freshness(self):
        for fr in ('stale', 'unknown', None):
            self.assertEqual(self.d(site_kind='business', freshness=fr, freshness_signal_at='2019-01-01')[0], 'approve')

    def test_stale_individual_with_evidence_rejected(self):
        # 決定論の日付が古く、© 年だけではなく、個人 + stale + exempt なし + high のときだけ却下(#129 のまま)
        self.assertEqual(self.d(freshness='stale', freshness_signal_at='2019-01-01'), ('reject_stale', 'stale_individual'))
        self.assertEqual(self.d(freshness='stale', freshness_signal_at='2019-01-01', freshness_source='feed')[0], 'reject_stale')
        self.assertEqual(self.d(freshness='stale', freshness_signal_at='2023-11-18')[0], 'reject_stale')   # ちょうど 3 年前は stale
        self.assertTrue(ap.signal_is_stale('2023-11-18', TODAY))
        self.assertFalse(ap.signal_is_stale('2023-11-19', TODAY))

    def test_doubts_about_freshness_are_approved(self):
        # 以前は保留だった疑い(日付なし・© 年だけ・新しい日付との矛盾・medium・例外つき・未判定・個人か不明)は、止める理由にしない
        cases = [dict(freshness='unknown', freshness_signal_at=None), dict(freshness='stale', freshness_signal_at=None),
                 dict(freshness='stale', freshness_signal_at='2019-12-31', freshness_source='footer_copyright'),
                 dict(freshness='stale', freshness_signal_at='2023-11-19'), dict(freshness='active', freshness_signal_at='2019-01-01'),
                 dict(freshness='stale', confidence='medium', freshness_signal_at='2019-01-01'),
                 dict(freshness='stale', exempt='rare_genre', freshness_signal_at='2019-01-01'), dict(freshness=None, freshness_signal_at=None),
                 dict(site_kind='unknown', freshness='stale', freshness_signal_at='2019-01-01'), dict(site_kind=None, freshness=None)]
        for kw in cases:
            self.assertEqual(self.d(**kw), ('approve', 'ok'), kw)

    def test_confidence_is_not_a_reason(self):
        for cf in ('high', 'medium', 'low', None):
            self.assertEqual(self.d(confidence=cf), ('approve', 'ok'), cf)

    def test_suspect_only_spam_and_parking_hold(self):
        for kind in ('advertising', 'affiliate', 'mass_produced', 'other', 'insufficient_input'):
            self.assertEqual(self.d(spam_verdict='suspect', spam_kind=kind), ('approve', 'ok'), kind)
        self.assertEqual(self.d(spam_verdict='suspect', spam_kind='spam'), ('hold', 'suspect_spam'))
        self.assertEqual(self.d(spam_verdict='suspect', spam_kind='parking'), ('hold', 'suspect_parking'))
        self.assertEqual(self.d(spam_verdict='deferred'), ('hold', 'not_pass'))   # 旧い判定: やり直す
        self.assertEqual(self.d(spam_verdict=None), ('hold', 'not_pass'))

    def test_rights_sign_is_held_never_approved_nor_rejected(self):
        # #427: 権利の兆候は止めるだけ。紹介文・カテゴリがそろっていても承認せず、自動却下もしない（許諾の有無は人が見る）
        self.assertEqual(self.d(rights='suspect'), ('hold', 'rights_suspect'))
        self.assertEqual(ap.decide(row(rights='suspect'), TODAY), 'hold')
        # stale の証拠がそろっていても、権利の兆候があれば却下でなく保留（人・合議が先に見る）
        self.assertEqual(self.d(rights='suspect', freshness='stale', freshness_signal_at='2019-01-01'), ('hold', 'rights_suspect'))

    def test_no_rights_sign_approves_as_before(self):
        # 兆候なし・判定不能・未判定（NULL = #427 より前の判定）は従来どおり
        for rt in ('clear', 'unknown', None):
            self.assertEqual(self.d(rights=rt), ('approve', 'ok'), rt)
        self.assertEqual(ap.explain(row(), TODAY), ('approve', 'ok'))   # rights キー自体が無い行（旧い呼び出し）も同じ

    def test_missing_description_or_category(self):
        self.assertEqual(self.d(description_en=None), ('hold', 'no_description'))
        self.assertEqual(self.d(description_ja=''), ('hold', 'no_description'))
        self.assertEqual(self.d(spam_verdict='suspect', spam_kind='insufficient_input', description_ja=None), ('hold', 'no_description'))
        self.assertEqual(self.d(categories='[]'), ('hold', 'no_valid_category'))
        self.assertEqual(self.d(categories=json.dumps(['no-such-category'])), ('hold', 'no_valid_category'))


class Db(unittest.TestCase):
    def test_dry_run_and_apply_never_touch_human_decisions(self):
        with tempfile.TemporaryDirectory() as td:
            db = frontier.connect(str(Path(td) / 'f.sqlite'))
            def add(key, state='pending', **kw):
                r = row(key=key, **kw)
                db.execute("INSERT INTO frontier (key,host,url,source,discovered_at) VALUES (?,?,?,?,?)", (key, key, 'https://' + key, 'x', 't'))
                db.execute("UPDATE frontier SET title=?, freshness_signal_at=? WHERE key=?", (r['title'], r['freshness_signal_at'], key))
                db.execute("INSERT INTO llm_judgement (key,input_hash,origin,model,judged_at,imported_at,spam_verdict,spam_kind,spam_reason,description_ja,description_en,categories,tags,adult,site_kind,site_kind_reason,site_scope,confidence,review_state,freshness,exempt) "
                           "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                           (key, 'h' + key, 'judge', 'm', 't', 't', r['spam_verdict'], 'none', 'r', r['description_ja'], r['description_en'], r['categories'], '[]', 'no',
                            r['site_kind'], 'r', 'standalone', r['confidence'], state, r['freshness'], r['exempt']))
            add('ok.jp')
            add('stale.jp', freshness='stale', freshness_signal_at='2019-01-01')
            add('rare.jp', freshness='stale', exempt='rare_genre', freshness_signal_at='2019-01-01')
            add('human-rejected.jp', state='rejected')
            add('human-approved-stale.jp', state='approved', freshness='stale', freshness_signal_at='2019-01-01')
            db.commit()
            counts, plan = ap.run(db, apply=False, today=TODAY)
            self.assertEqual(sorted((k, d) for k, d, _ in plan), [('ok.jp', 'approve'), ('rare.jp', 'approve'), ('stale.jp', 'reject_stale')])
            self.assertEqual(db.execute("SELECT count(*) FROM llm_judgement WHERE review_state='approved'").fetchone()[0], 1)  # dry-run は書かない
            ap.run(db, apply=True, today=TODAY)
            st = {r['key']: (r['review_state'], r['review_reason']) for r in db.execute('SELECT key, review_state, review_reason FROM llm_judgement')}
            self.assertEqual(st['ok.jp'], ('approved', 'auto_approved'))
            self.assertEqual(st['stale.jp'], ('rejected', 'stale_individual'))
            self.assertEqual(st['rare.jp'], ('approved', 'auto_approved'))   # #306: 例外つきの古い個人サイトも止めない
            self.assertEqual(st['human-rejected.jp'], ('rejected', None))
            self.assertEqual(st['human-approved-stale.jp'], ('approved', None))

    def test_old_ledger_gets_columns(self):
        import sqlite3
        with tempfile.TemporaryDirectory() as td:
            p = str(Path(td) / 'old.sqlite')
            c = sqlite3.connect(p)
            old = (ROOT / 'scripts' / 'pipeline' / 'schema.sql').read_text(encoding='utf-8')
            old = '\n'.join(l for l in old.splitlines() if not l.lstrip().startswith(('freshness', 'exempt', 'review_reason')))
            old = re.sub(r',[ \t]*(--[^\n]*)?\n\);', '\n);', old)   # 取り除いた列の直前の末尾カンマ
            c.executescript(old)
            c.commit(); c.close()
            db = frontier.connect(p)
            cols = {r[1] for r in db.execute('PRAGMA table_info(llm_judgement)')}
            self.assertTrue({'freshness', 'exempt', 'review_reason'} <= cols)
            fcols = {r[1] for r in db.execute('PRAGMA table_info(frontier)')}
            self.assertTrue({'freshness_signal_at', 'freshness_source'} <= fcols)


if __name__ == '__main__':
    unittest.main()

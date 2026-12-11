"""Stage C publish (scripts/enrich/publish_stage.py). D1 is an in-memory SQLite built from the repo's REAL migrations (schema, triggers, CHECKs).
No network, no production D1, no files."""
import json
import os
import sqlite3
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / 'scripts' / 'enrich'))
sys.path.insert(0, str(ROOT / 'scripts' / 'llm'))
import publish_stage as ps
import integrity
import export_sites

LEAF = 'libraries'          # a leaf-ish id of data/categories.csv (parent: reference)
PARENT = 'reference'


_BASE = None


class FakeD1:
    """media_online.Cloudflare.query/.batch on SQLite. batch is ONE transaction (rolled back on any error, like D1). >100 params fails like D1."""
    def __init__(self):
        global _BASE
        mem = _BASE = _BASE or export_sites.load_db(str(ROOT))
        self.db = sqlite3.connect(':memory:', isolation_level=None)
        mem.backup(self.db)
        self.db.execute('PRAGMA foreign_keys=ON')
        self.db.row_factory = sqlite3.Row
        self.before_batch = None
        self.max_params = 0
        self.writes = 0

    def _exec(self, sql, params):
        params = list(params)
        self.max_params = max(self.max_params, len(params))
        if len(params) > 100:
            raise RuntimeError('too many SQL variables')
        try:
            return [dict(r) for r in self.db.execute(sql, params).fetchall()]
        except sqlite3.Error as e:
            raise RuntimeError(str(e))

    def query(self, sql, params=()):
        if not sql.lstrip().upper().startswith(('SELECT', 'PRAGMA')):
            self.writes += 1
        return self._exec(sql, params)

    def batch(self, statements):
        self.writes += 1
        if self.before_batch:
            hook, self.before_batch = self.before_batch, None
            hook(self.db)
        self.db.execute('BEGIN')
        try:
            out = [self._exec(s, p) for s, p in statements]
        except Exception:
            self.db.execute('ROLLBACK')
            raise
        self.db.execute('COMMIT')
        return out

    def one(self, sql, params=()):
        return self.db.execute(sql, params).fetchone()


def add_candidate(d1, key='alpha.example.jp', state='approved', **kw):
    row = dict(identity_key=key + '/', frontier_key=key, host=key, url='https://' + key + '/', final_url='https://' + key + '/', title='Alpha Page',
               description_ja='アルファの個人サイト。', description_en='Personal site of Alpha.', categories=json.dumps([LEAF]), tags=json.dumps(['猫|cat', '犬|dog']),
               adult='no', country_code='JP', region_code='JP-13', spam_verdict='pass', last_fetched_at='2026-11-24T11:26:33+00:00',
               review_state='approved')
    row.update(kw)
    cols = ','.join(row)
    d1.db.execute(f'INSERT INTO url_candidates ({cols}) VALUES ({",".join("?" * len(row))})', list(row.values()))
    d1.db.execute("INSERT INTO url_progress(identity_key,url,state) VALUES(?,?,?) ON CONFLICT(identity_key) DO UPDATE SET state=excluded.state", (key + '/', row['url'] or 'https://x/', state))


class Publish(unittest.TestCase):
    def setUp(self):
        self.d1 = FakeD1()
        self.logs = []
        self.base_sites = self.d1.one('SELECT COUNT(*) FROM sites')[0]

    def run_stage(self, apply=True, limit=50):
        return ps.run(self.d1, limit=limit, apply=apply, log=self.logs.append)

    def test_normal_publish(self):
        add_candidate(self.d1)
        before = self.d1.one('SELECT n FROM scope_counts WHERE scope=?', ('all',))[0]
        res = self.run_stage()
        self.assertEqual((res['published'], res['held'], res['errors']), (1, 0, 0))
        sid = ps.site_id('alpha.example.jp')
        s = self.d1.one('SELECT * FROM sites WHERE id=?', (sid,))
        self.assertEqual((s['url'], s['name'], s['description_en'], s['country_code'], s['region_code'], s['adult_content'], s['bulk_import']),
                         ('https://alpha.example.jp/', 'Alpha Page', 'Personal site of Alpha.', 'JP', 'JP-13', 0, 0))
        self.assertEqual(s['progress_key'], 'alpha.example.jp/')
        self.assertEqual(s['last_crawled_at'], '2026-11-24T11:26:33Z')
        self.assertTrue(s['registered_at'])                       # trigger 0006
        self.assertIn('alpha', s['search_text'])                  # trigger: search text incl. tags
        self.assertIn('cat', s['search_text'])
        self.assertEqual([r[0] for r in self.d1.db.execute('SELECT category_id FROM site_categories WHERE site_id=?', (sid,))], [LEAF])
        self.assertEqual(self.d1.one('SELECT COUNT(*) FROM site_tags WHERE site_id=?', (sid,))[0], 2)
        jobs = {r['kind']: r for r in self.d1.db.execute('SELECT * FROM site_media_jobs WHERE site_id=?', (sid,))}
        self.assertEqual({k: (v['state'], v['eligible'], v['identity_key']) for k, v in jobs.items()},
                         {'favicon': ('pending', 1, 'alpha.example.jp/'), 'thumbnail': ('pending', 1, 'alpha.example.jp/')})
        self.assertEqual(self.d1.one("SELECT state FROM url_progress WHERE identity_key='alpha.example.jp/'")[0], 'published')
        self.assertEqual(self.d1.one('SELECT n FROM scope_counts WHERE scope=?', ('all',))[0], before + 1)
        self.assertEqual(res['integrity'], {})
        self.assertEqual(integrity.errors_of(integrity.run_checks(lambda q: self.d1.db.execute(q).fetchall())) and
                         {n: r for n, r in integrity.errors_of(integrity.run_checks(lambda q: self.d1.db.execute(q).fetchall())).items() if r}, {})

    def test_site_name_first_segment_fallback(self):
        # #267: site_name inherits derive_name's fallback via suggest_name
        self.assertEqual(ps.site_name({'title': '群馬のiPhone修理サービス｜画面修理・バッテリー交換なら修理専門店', 'site_name': None}, 'gunma.example.jp'),
                         ('群馬のiPhone修理サービス', True))
        self.assertEqual(ps.site_name({'title': '通助｜地域活性化・地域ブランド戦略、マーケティング、プロセスデザインで地方創生', 'site_name': None}, 'tsuujo.example.jp'),
                         ('通助', True))
        t = '木更津市の不動産会社｜アクアエステート木更津｜千葉県袖ケ浦・木更津・君津・富津の不動産・住宅情報'
        self.assertEqual(ps.site_name({'title': t, 'site_name': None}, 'aqua.example.jp'), (t, False))   # a long compound stays whole: not repaired

    def test_publish_applies_the_first_segment_fallback(self):
        add_candidate(self.d1, 'tsuujo.example.jp', title='通助｜地域活性化・地域ブランド戦略、マーケティング、プロセスデザインで地方創生')
        res = self.run_stage()
        self.assertEqual(res['published'], 1)
        self.assertEqual(res['repaired']['name'], 1)
        sid = ps.site_id('tsuujo.example.jp')
        self.assertEqual(self.d1.one('SELECT name FROM sites WHERE id=?', (sid,))[0], '通助')

    def test_publish_keeps_a_whole_long_compound_name(self):
        t = '木更津市の不動産会社｜アクアエステート木更津｜千葉県袖ケ浦・木更津・君津・富津の不動産・住宅情報'   # 48 chars, stays whole
        add_candidate(self.d1, 'aqua.example.jp', title=t)
        res = self.run_stage()
        self.assertEqual(res['published'], 1)
        self.assertEqual(res['repaired']['name'], 0)
        sid = ps.site_id('aqua.example.jp')
        self.assertEqual(self.d1.one('SELECT name FROM sites WHERE id=?', (sid,))[0], t)

    def test_site_id_convention(self):
        self.assertRegex(ps.site_id('alpha.example.jp'), r'^fr-alpha-example-jp-[0-9a-f]{8}$')

    def test_already_existing_site_untouched(self):
        add_candidate(self.d1)
        self.d1.db.execute("INSERT INTO sites(id,url,name,description_ja,description_en) VALUES('manual-1','http://www.Alpha.example.jp','Hand name','手書き','Hand')")
        self.d1.db.execute("INSERT INTO site_categories VALUES('manual-1','arts')")
        self.d1.db.execute("UPDATE url_progress SET state='approved' WHERE identity_key='alpha.example.jp/'")
        res = self.run_stage()
        self.assertEqual((res['already_listed'], res['published']), (1, 0))
        self.assertEqual(self.d1.one('SELECT COUNT(*) FROM sites')[0], self.base_sites + 1)
        self.assertIsNone(self.d1.one('SELECT 1 FROM sites WHERE id=?', (ps.site_id('alpha.example.jp'),)))
        s = self.d1.one("SELECT name,description_ja FROM sites WHERE id='manual-1'")
        self.assertEqual((s[0], s[1]), ('Hand name', '手書き'))
        self.assertEqual(self.d1.one("SELECT state FROM url_progress WHERE identity_key='alpha.example.jp/'")[0], 'published')

    # ---- #306: the same site under a top-equivalent path / another page of the same host
    def listed(self, url, sid='manual-1'):
        self.d1.db.execute("INSERT INTO sites(id,url,name,description_ja,description_en) VALUES(?,?,'n','説明','d')", (sid, url))
        self.d1.db.execute("INSERT INTO site_categories VALUES(?,'arts')", (sid,))

    def test_redirect_to_a_top_equivalent_page_of_a_listed_site_is_a_duplicate(self):
        self.listed('https://x.example.jp/')
        for i, path in enumerate(('ja/', 'index.html', 'ja/index.php', '?locale=ja')):
            add_candidate(self.d1, f'old{i}.example.jp', final_url='https://www.x.example.jp/' + path)
        res = self.run_stage()
        self.assertEqual((res['already_listed'], res['published']), (4, 0))
        self.assertEqual(self.d1.one('SELECT COUNT(*) FROM sites')[0], self.base_sites + 1)
        self.assertEqual(self.d1.one("SELECT COUNT(*) FROM url_progress WHERE state='published' AND identity_key LIKE 'old%'")[0], 4)

    def test_listed_top_equivalent_spelling_makes_the_root_a_duplicate(self):
        self.listed('https://x.example.jp/index.html')
        self.listed('https://y.example.jp/?locale=ja', 'manual-2')
        add_candidate(self.d1, 'x.example.jp')
        add_candidate(self.d1, 'y.example.jp')
        self.assertEqual(self.run_stage()['already_listed'], 2)

    def test_other_paths_and_queries_are_not_the_top(self):
        for u in ('https://h.jp/~user/', 'https://h.jp/shop/', 'https://h.jp/index.php?user=3', 'https://h.jp/?id=2'):
            self.assertFalse(ps.is_top_url(u), u)
        self.assertEqual(ps.top_key('https://www.h.jp/~user/index.html'), 'h.jp/~user')

    def page(self, name='~taro'):
        url = f'https://isp.example.jp/{name}/'
        add_candidate(self.d1, f'isp.example.jp/{name}', frontier_key='isp.example.jp', host='isp.example.jp', url=url, final_url=url,
                      title=f'Page {name}')

    def test_a_user_page_is_not_the_listed_host(self):
        self.listed('https://isp.example.jp/', ps.site_id('isp.example.jp'))
        self.page('~taro')
        self.page('~hanako')
        res = self.run_stage()
        self.assertEqual((res['published'], res['already_listed']), (2, 0), self.logs)

    def test_a_listed_user_page_does_not_hide_the_host_even_under_the_old_id(self):
        self.listed('https://isp.example.jp/~old/', ps.site_id('isp.example.jp'))   # listed under the host-only id before this change
        add_candidate(self.d1, 'isp.example.jp')
        res = self.run_stage()
        self.assertEqual((res['published'], res['already_listed']), (1, 0), self.logs)
        self.assertEqual(self.d1.one('SELECT COUNT(*) FROM sites')[0], self.base_sites + 2)

    def test_a_site_listed_under_the_host_id_at_a_path_is_still_that_site(self):
        for n, path in enumerate(('sonpo', 'wp/', 'shop/c/ca106')):
            key = f's{n}.example.jp'
            self.listed(f'https://www.{key}/{path}', ps.site_id(key))
            add_candidate(self.d1, key)
        res = self.run_stage()
        self.assertEqual((res['already_listed'], res['published']), (3, 0), self.logs)
        self.assertEqual(self.d1.one('SELECT COUNT(*) FROM sites')[0], self.base_sites + 3)

    def test_a_listed_personal_page_under_the_host_id_leaves_the_host_publishable(self):
        for n, url in enumerate(('https://p0.example.jp/~taro/', 'https://p1.example.jp/%7Etaro/index.html', 'https://ameblo.jp/taro/')):
            key = url.split('/')[2]
            self.listed(url, ps.site_id(key))
            add_candidate(self.d1, key)
        res = self.run_stage()
        self.assertEqual((res['published'], res['already_listed']), (3, 0), self.logs)

    def test_a_path_named_after_the_host_is_the_top_but_another_agency_is_not(self):
        # seeded by the real migrations: the public-bodies pipeline listed it under a pb- id, not under the host id
        self.assertTrue(self.d1.one("SELECT id FROM sites WHERE url='https://www.jma.go.jp/jma/'")[0].startswith('pb-'))
        self.listed('https://www.ministry.go.jp/isa/', 'pb-nat-test2')
        add_candidate(self.d1, 'www.jma.go.jp', frontier_key='jma.go.jp')
        add_candidate(self.d1, 'www.ministry.go.jp', frontier_key='ministry.go.jp')
        res = self.run_stage()
        self.assertEqual((res['already_listed'], res['published']), (1, 1), self.logs)
        self.assertIsNone(self.d1.one("SELECT 1 FROM sites WHERE url='https://www.jma.go.jp/'"))
        self.assertEqual(ps.top_key('https://www.jma.go.jp/jma/index.html'), 'jma.go.jp')
        self.assertEqual(ps.top_key('https://ameblo.jp/ameblo/'), 'ameblo.jp/ameblo')   # a shared service: a user's name
        self.assertEqual(ps.top_key('https://x.co.jp/co/'), 'x.co.jp/co')
        self.assertFalse(ps.personal_page('https://taro.blogspot.com/p/index.html'))   # inside the user's own sub-domain

    def lower(self, key, path):
        url = f'https://{key}/{path}'
        add_candidate(self.d1, f'{key}/{path}', frontier_key=key, host=key, url=url, final_url=url)

    def test_a_page_below_a_listed_top_is_not_listed_again(self):
        add_candidate(self.d1, 'x.example.jp')
        self.assertEqual(self.run_stage()['published'], 1)
        self.lower('x.example.jp', 'sonpo')
        res = self.run_stage()
        self.assertEqual((res['already_listed'], res['published']), (1, 0), self.logs)

    def test_the_top_is_not_listed_after_a_page_below_it_whatever_its_id(self):
        self.listed('https://x.example.jp/sonpo', 'fr-path-carrying-id')
        self.listed('https://www.q.example.jp/index.php?id=3', 'manual-q')
        add_candidate(self.d1, 'x.example.jp')
        add_candidate(self.d1, 'q.example.jp')
        res = self.run_stage()
        self.assertEqual((res['already_listed'], res['published']), (2, 0), self.logs)

    def test_both_directions_within_one_run(self):
        self.lower('a.example.jp', 'shop')
        add_candidate(self.d1, 'a.example.jp')
        res = self.run_stage()
        self.assertEqual((res['published'], res['already_listed']), (1, 1), self.logs)

    def test_a_persons_page_on_an_isp_host_does_not_hide_the_isp_top(self):
        self.listed('https://www.ne.jp/asahi/someone/family/main.htm', 'collected-person')
        add_candidate(self.d1, 'www.ne.jp', frontier_key='ne.jp')
        self.assertEqual(self.run_stage()['published'], 1, self.logs)

    def test_the_insert_guard_has_the_same_rule(self):
        for key, url, sid, inserted in (('g1.example.jp', 'https://g1.example.jp/sonpo', 'fr-a', False),
                                        ('g2.example.jp', 'https://g2.example.jp/~taro/', 'fr-b', True),
                                        ('g3.go.jp', 'https://www.g3.go.jp/isa/', 'pb-c', True),
                                        ('g4.go.jp', 'https://www.g4.go.jp/g4/', 'pb-d', False)):
            add_candidate(self.d1, key)
            self.listed(url, sid)
            p = ps.plan(dict(self.d1.query("SELECT p.identity_key,c.* FROM url_progress p JOIN url_candidates c USING(identity_key) "
                                           "WHERE p.identity_key=?", [key + '/'])[0]))
            self.d1.batch(ps.publish_statements(p))   # as if the row had appeared after existing_site had looked
            self.assertEqual(self.d1.one('SELECT 1 FROM sites WHERE id=?', (p['id'],)) is not None, inserted, key)

    def test_removal_request_for_the_host_still_covers_its_pages(self):
        self.d1.db.execute("INSERT INTO requests(type,status,url,host,normalized_key) VALUES('remove','approved','https://isp.example.jp/','isp.example.jp','isp.example.jp')")
        self.page()
        self.assertEqual(self.run_stage()['published'], 0)

    def test_gate_failures_go_to_candidate_with_reason(self):
        add_candidate(self.d1, 'nocat.example.jp', categories=json.dumps(['no-such-cat']))
        add_candidate(self.d1, 'nodesc.example.jp', description_en='')
        add_candidate(self.d1, 'badverdict.example.jp', spam_verdict='reject')
        add_candidate(self.d1, 'badjson.example.jp', tags='{oops')
        add_candidate(self.d1, 'nourl.example.jp', url=None, final_url=None)
        res = self.run_stage()
        self.assertEqual((res['held'], res['published']), (5, 0))
        for k, reason in [('nocat.example.jp', 'gate:no_valid_category'), ('nodesc.example.jp', 'gate:no_description'), ('badverdict.example.jp', 'gate:verdict_reject'),
                          ('badjson.example.jp', 'gate:bad_tags_json'), ('nourl.example.jp', 'gate:no_url')]:
            self.assertEqual(self.d1.one('SELECT state FROM url_progress WHERE identity_key=?', (k + '/',))[0], 'candidate')
            self.assertEqual(self.d1.one('SELECT review_reason FROM url_candidates WHERE identity_key=?', (k + '/',))[0], reason)
        self.assertEqual(self.d1.one('SELECT COUNT(*) FROM sites')[0], self.base_sites)

    def test_blocked_host_is_held_not_published(self):
        add_candidate(self.d1)
        self.d1.db.execute("INSERT INTO blocked_hosts(host,path_prefix,reason) VALUES('alpha.example.jp','','test')")
        res = self.run_stage()
        self.assertEqual((res['held'], res['published']), (1, 0))
        self.assertEqual(self.d1.one("SELECT state FROM url_progress WHERE identity_key='alpha.example.jp/'")[0], 'candidate')
        self.assertEqual(self.d1.one('SELECT COUNT(*) FROM sites')[0], self.base_sites)

    def test_partial_failure_is_atomic(self):
        add_candidate(self.d1)
        add_candidate(self.d1, 'beta.example.jp', tags=json.dumps(['爆|boom']))
        # a failure at the tags step of ONE site: the whole batch of that site is rolled back (site row, categories, media jobs, counters)
        self.d1.db.execute("CREATE TRIGGER poison BEFORE INSERT ON site_tags WHEN NEW.label_ja='爆' BEGIN SELECT RAISE(ABORT,'poison'); END")
        base = self.d1.one('SELECT n FROM scope_counts WHERE scope=?', ('all',))[0]
        res = self.run_stage()
        self.assertEqual((res['published'], res['errors']), (1, 1))
        sid = ps.site_id('beta.example.jp')
        for t in ('sites', 'site_categories', 'site_tags', 'site_media_jobs'):
            col = 'id' if t == 'sites' else 'site_id'
            self.assertEqual(self.d1.one(f'SELECT COUNT(*) FROM {t} WHERE {col}=?', (sid,))[0], 0, t)
        self.assertEqual(self.d1.one("SELECT state FROM url_progress WHERE identity_key='beta.example.jp/'")[0], 'approved')   # retried next run
        self.assertEqual(self.d1.one('SELECT n FROM scope_counts WHERE scope=?', ('all',))[0], base + 1)

    def test_adult_site_thumbnail_excluded(self):
        add_candidate(self.d1, adult='yes', title='Racy Title')
        res = self.run_stage()
        self.assertEqual(res['published'], 1)
        sid = ps.site_id('alpha.example.jp')
        s = self.d1.one('SELECT name,adult_content FROM sites WHERE id=?', (sid,))
        self.assertEqual((s[0], s[1]), ('alpha.example.jp', 1))   # adult=yes: the host, not the title
        t = self.d1.one("SELECT state,eligible FROM site_media_jobs WHERE site_id=? AND kind='thumbnail'", (sid,))
        f = self.d1.one("SELECT state,eligible FROM site_media_jobs WHERE site_id=? AND kind='favicon'", (sid,))
        self.assertEqual((tuple(t), tuple(f)), (('excluded', 0), ('pending', 1)))

    def test_adult_unknown_is_null_and_eligible(self):
        add_candidate(self.d1, adult='unknown')
        self.run_stage()
        sid = ps.site_id('alpha.example.jp')
        self.assertIsNone(self.d1.one('SELECT adult_content FROM sites WHERE id=?', (sid,))[0])
        self.assertEqual(tuple(self.d1.one("SELECT state,eligible FROM site_media_jobs WHERE site_id=? AND kind='thumbnail'", (sid,))), ('pending', 1))

    def test_ancestor_category_dropped(self):
        add_candidate(self.d1, categories=json.dumps([PARENT, LEAF]))
        self.run_stage()
        sid = ps.site_id('alpha.example.jp')
        self.assertEqual([r[0] for r in self.d1.db.execute('SELECT category_id FROM site_categories WHERE site_id=?', (sid,))], [LEAF])

    def test_param_limit(self):
        add_candidate(self.d1, tags=json.dumps(['タグ%d|tag%d' % (i, i) for i in range(30)]),
                      final_url='https://alpha.example.jp/' + 'a/' * 5, categories=json.dumps([LEAF, 'dictionaries', 'archives', 'arts']))
        res = self.run_stage()
        self.assertEqual((res['published'], res['errors']), (1, 0))
        self.assertLessEqual(self.d1.max_params, 100)
        sid = ps.site_id('alpha.example.jp')
        self.assertEqual(self.d1.one('SELECT COUNT(*) FROM site_tags WHERE site_id=?', (sid,))[0], 2)     # 30 new tags: at most 2 new ones per site (tag reuse, #273; the dev seed gives the vocabulary)
        self.assertLessEqual(self.d1.one('SELECT COUNT(*) FROM site_categories WHERE site_id=?', (sid,))[0], 3)

    def test_dry_run_writes_nothing(self):
        add_candidate(self.d1)
        add_candidate(self.d1, 'bad.example.jp', categories='[]')
        before = self.d1.db.total_changes
        res = self.run_stage(apply=False)
        self.assertEqual((res['would_publish'], res['held'], res['published'], res['dry_run']), (1, 1, 0, True))
        self.assertEqual(self.d1.db.total_changes, before)
        self.assertEqual(self.d1.writes, 0)
        self.assertEqual(self.d1.one("SELECT state FROM url_progress WHERE identity_key='bad.example.jp/'")[0], 'approved')

    def test_limit_and_only_approved(self):
        for k in ('a.example.jp', 'b.example.jp', 'c.example.jp'):
            add_candidate(self.d1, k)
        add_candidate(self.d1, 'd.example.jp', state='fetched')
        res = self.run_stage(limit=2)
        self.assertEqual(res['published'], 2)
        self.assertEqual(self.d1.one("SELECT COUNT(*) FROM url_progress WHERE state='approved'")[0], 1)

    def test_no_local_files(self):
        import tempfile
        add_candidate(self.d1)
        cwd = os.getcwd()
        with tempfile.TemporaryDirectory() as td:
            os.chdir(td)
            try:
                self.run_stage()
                self.assertEqual(os.listdir(td), [])
            finally:
                os.chdir(cwd)
        src = (ROOT / 'scripts' / 'enrich' / 'publish_stage.py').read_text(encoding='utf-8')
        self.assertNotRegex(src, r'\bopen\(|sqlite3\.connect|subprocess|tempfile')

    def test_rejected_request_and_path_prefix_block(self):
        add_candidate(self.d1)
        add_candidate(self.d1, 'beta.example.jp', url='https://beta.example.jp/sub/', final_url='https://beta.example.jp/sub/')
        self.d1.db.execute("INSERT INTO requests(type,status,url,host,normalized_key) VALUES('add','rejected','https://alpha.example.jp/','alpha.example.jp','alpha.example.jp')")
        self.d1.db.execute("INSERT INTO blocked_hosts(host,path_prefix,reason) VALUES('beta.example.jp','/sub','test')")
        res = self.run_stage()
        self.assertEqual((res['published'], res['held']), (0, 2))
        self.assertEqual(self.d1.one('SELECT COUNT(*) FROM sites')[0], self.base_sites)

    def test_dry_run_matches_guards(self):
        add_candidate(self.d1)
        self.d1.db.execute("INSERT INTO blocked_hosts(host,path_prefix,reason) VALUES('alpha.example.jp','','test')")
        res = self.run_stage(apply=False)
        self.assertEqual((res['would_publish'], res['held']), (0, 1))

    def test_race_same_url_listed_between_check_and_batch(self):
        add_candidate(self.d1)
        def other(db):
            db.execute("INSERT INTO sites(id,url,name,description_ja,description_en) VALUES('raced','https://alpha.example.jp/','Raced','競合','Raced')")
            db.execute("INSERT INTO site_categories VALUES('raced','arts')")
        self.d1.before_batch = other
        res = self.run_stage()
        self.assertEqual((res['published'], res['already_listed'], res['errors']), (0, 1, 0))
        self.assertEqual(self.d1.one('SELECT COUNT(*) FROM sites')[0], self.base_sites + 1)
        self.assertIsNone(self.d1.one('SELECT 1 FROM sites WHERE id=?', (ps.site_id('alpha.example.jp'),)))

    def test_published_row_not_reprocessed(self):
        add_candidate(self.d1)
        self.run_stage()
        n = self.d1.one('SELECT COUNT(*) FROM sites')[0]
        res = self.run_stage()
        self.assertEqual(res['selected'], 0)
        self.assertEqual(self.d1.one('SELECT COUNT(*) FROM sites')[0], n)

    def test_category_missing_in_d1_never_publishes_without_category(self):
        ps.VALID_CATEGORIES.add('ghost-cat')
        self.addCleanup(ps.VALID_CATEGORIES.discard, 'ghost-cat')
        ps.LEAF_CATEGORIES.add('ghost-cat')
        self.addCleanup(ps.LEAF_CATEGORIES.discard, 'ghost-cat')
        add_candidate(self.d1, categories=json.dumps(['ghost-cat']))
        res = self.run_stage()
        self.assertEqual((res['held'], res['published']), (1, 0))
        self.assertEqual(self.d1.one('SELECT review_reason FROM url_candidates')[0], 'gate:no_category')
        self.assertEqual(self.d1.one('SELECT COUNT(*) FROM sites')[0], self.base_sites)
        # the in-batch fail-safe alone also rolls everything back
        p = ps.plan(dict(self.d1.one('SELECT * FROM url_candidates')))
        with self.assertRaises(RuntimeError):
            self.d1.batch(ps.publish_statements(p))
        self.assertEqual(self.d1.one('SELECT COUNT(*) FROM sites')[0], self.base_sites)

    def test_port_443_duplicate_by_progress_key(self):
        self.d1.db.execute("INSERT INTO sites(id,url,name,description_ja,description_en) VALUES('manual-2','https://alpha.example.jp:443/','Hand','手書き','Hand')")
        self.d1.db.execute("INSERT INTO site_categories VALUES('manual-2','arts')")
        add_candidate(self.d1)
        res = self.run_stage()
        self.assertEqual((res['already_listed'], res['published']), (1, 0))
        self.assertEqual(self.d1.one('SELECT COUNT(*) FROM sites')[0], self.base_sites + 1)

    def test_bad_urls_are_gated(self):
        for i, u in enumerate(['https://user:pw@a.example.jp/', 'https://a.example.jp/ x', 'https://a.example.jp/\tx', 'ftp://a.example.jp/']):
            add_candidate(self.d1, f'bad{i}.example.jp', url=u, final_url=u)
        res = self.run_stage()
        self.assertEqual((res['held'], res['held_reasons']), (4, {'gate:no_url': 4}))

    def test_existing_site_adult_sync_only_from_null(self):
        self.d1.db.execute("INSERT INTO sites(id,url,name,description_ja,description_en,adult_content) VALUES('m-null','https://alpha.example.jp/','n','d','d',NULL)")
        self.d1.db.execute("INSERT INTO sites(id,url,name,description_ja,description_en,adult_content) VALUES('m-set','https://beta.example.jp/','n','d','d',0)")
        add_candidate(self.d1, adult='yes')
        add_candidate(self.d1, 'beta.example.jp', adult='yes')
        self.run_stage()
        self.assertEqual(self.d1.one("SELECT adult_content FROM sites WHERE id='m-null'")[0], 1)
        self.assertEqual(tuple(self.d1.one("SELECT state,eligible FROM site_media_jobs WHERE site_id='m-null' AND kind='thumbnail'")), ('excluded', 0))
        self.assertEqual(self.d1.one("SELECT adult_content FROM sites WHERE id='m-set'")[0], 0)   # never overwritten
        self.assertEqual(tuple(self.d1.one("SELECT state,eligible FROM site_media_jobs WHERE site_id='m-set' AND kind='thumbnail'")), ('pending', 1))

    def test_verify_failure_stops_the_loop(self):
        add_candidate(self.d1, 'a.example.jp')
        add_candidate(self.d1, 'b.example.jp')
        self.d1.db.execute("CREATE TRIGGER breakjobs AFTER INSERT ON site_media_jobs BEGIN DELETE FROM site_media_jobs WHERE rowid=NEW.rowid AND NEW.kind='favicon'; END")
        res = self.run_stage()
        self.assertTrue(res['stopped'])
        self.assertEqual(res['published'], 0)
        self.assertEqual(len(res['verify_problems']), 1)
        self.assertEqual(self.d1.one("SELECT COUNT(*) FROM url_progress WHERE state='approved'")[0], 1)   # the second one was not touched

    def test_failing_row_goes_to_back_of_queue(self):
        add_candidate(self.d1, 'a.example.jp', tags=json.dumps(['爆|boom']))
        add_candidate(self.d1, 'b.example.jp')
        self.d1.db.execute("UPDATE url_progress SET updated_at='2000-01-01 00:00:00' WHERE identity_key='a.example.jp/'")
        self.d1.db.execute("UPDATE url_progress SET updated_at='2001-01-01 00:00:00' WHERE identity_key='b.example.jp/'")
        self.d1.db.execute("CREATE TRIGGER poison BEFORE INSERT ON site_tags WHEN NEW.label_ja='爆' BEGIN SELECT RAISE(ABORT,'poison'); END")
        self.run_stage(limit=1)
        self.assertGreater(self.d1.one("SELECT updated_at FROM url_progress WHERE identity_key='a.example.jp/'")[0], '2000')
        res = self.run_stage(limit=1)
        self.assertEqual(res['published'], 1)   # b is now first

    def test_hold_does_not_touch_candidate_that_moved_on(self):
        add_candidate(self.d1, state='published', categories='[]')
        self.d1.batch(ps.hold_statements('alpha.example.jp/', 'gate:x'))
        self.assertIsNone(self.d1.one("SELECT review_reason FROM url_candidates WHERE identity_key='alpha.example.jp/'")[0])


if __name__ == '__main__':
    unittest.main()

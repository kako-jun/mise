#!/usr/bin/env python3
"""名簿スクリプトのテスト。実行: uv run --with openpyxl python3 -m unittest scripts/test_public_bodies.py -v
ネットワークには出ない。コミット済み台帳（data/public-bodies/ledger.csv）の整合も検査する。"""
import csv, pathlib, sqlite3, sys, unittest
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import public_bodies_common as common
import public_bodies_diff as pdiff
import public_bodies_sql as psql
import public_bodies_resolve as pres
import public_bodies_reach as preach

LEDGER = pathlib.Path(__file__).resolve().parent.parent / 'data' / 'public-bodies' / 'ledger.csv'

def row(**kw):
    base = {'code': '010006', 'name_ja': 'A', 'url': 'https://a.example.jp/', 'host': 'a.example.jp', 'status': 'active',
            'type': '町', 'status_date': '', 'successor_code': '', 'note': ''}
    base.update(kw); return base

class HostKey(unittest.TestCase):
    def test_normalize(self):
        for u in ('http://www.city.x.lg.jp/', 'https://city.x.lg.jp', 'HTTPS://WWW.City.X.lg.jp/index.html'):
            self.assertEqual(common.host_key(u), 'city.x.lg.jp')
        self.assertEqual(common.host_key('https://www2.city.x.lg.jp/'), 'www2.city.x.lg.jp')
    def test_clean_url(self):
        self.assertEqual(common.clean_url('http://a.jp/index.html'), 'http://a.jp/')
        for u, want in (('https://v.jp/gyosei/index.html/', 'https://v.jp/gyosei/'), ('http://a.jp/INDEX.HTM', 'http://a.jp/'),
                        ('http://a.jp/x/Index.php?lang=ja#top', 'http://a.jp/x/'), ('http://a.jp/default.aspx', 'http://a.jp/'),
                        ('http://a.jp', 'http://a.jp'), ('http://a.jp/index_ja.html', 'http://a.jp/index_ja.html'), (' http://a.jp/top/ ', 'http://a.jp/top/')):
            self.assertEqual(common.clean_url(u), want, u)
    def test_url_key_keeps_path(self):
        self.assertEqual(common.url_key('https://www.mlit.go.jp/'), 'mlit.go.jp')
        self.assertEqual(common.url_key('http://MLIT.go.jp/jtsb/index.html'), 'mlit.go.jp/jtsb')
        self.assertNotEqual(common.url_key('https://www.mlit.go.jp/jtsb/'), common.url_key('https://www.mlit.go.jp/'))

class Diff(unittest.TestCase):
    def kinds(self, o, n): return [r[0] for r in pdiff.diff({r['code']: r for r in o}, {r['code']: r for r in n})]
    def test_same(self): self.assertEqual(self.kinds([row()], [row()]), [])
    def test_host_change(self): self.assertEqual(self.kinds([row()], [row(url='https://b.example.jp/', host='b.example.jp')]), ['URL変更(host)'])
    def test_url_only_change(self):
        self.assertEqual(self.kinds([row(url='http://a.example.jp/')], [row(url='https://a.example.jp/')]), ['URL変更(url)'])
        self.assertEqual(self.kinds([row()], [row(url='https://a.example.jp/new/')]), ['URL変更(url)'])
    def test_type_change(self):
        self.assertEqual(self.kinds([row()], [row(type='市')]), ['種別変更'])
        self.assertEqual(pdiff.diff({'010006': row()}, {'010006': row(type='市')}), [('種別変更', '010006', 'A', '町', '市', '')])
    def test_type_change_with_rename_reports_both(self):
        # 種別変更と名称変更が同時なら両方出て、列の形式(name_ja は新名称、old/new は変更前後の値)も既存と揃う(#121)
        rows = pdiff.diff({'010006': row()}, {'010006': row(name_ja='B', type='市')})
        self.assertEqual(rows, [('名称変更', '010006', 'B', 'A', 'B', ''), ('種別変更', '010006', 'B', '町', '市', '')])
    def test_type_change_with_status_change_reports_both(self):
        # 状態変更(廃止/合併)を伴う種別変更でも、レポート側は両方出す(SQL 側の扱いは Sql.test_type_change_with_demotion_is_removal_only)(#121)
        self.assertEqual(self.kinds([row()], [row(status='merged', type='市')]), ['廃止/合併', '種別変更'])
    def test_rename_merge_new_vanish(self):
        self.assertEqual(self.kinds([row()], [row(name_ja='B')]), ['名称変更'])
        self.assertEqual(self.kinds([row()], [row(status='merged')]), ['廃止/合併'])
        self.assertEqual(self.kinds([], [row()]), ['新設'])
        self.assertEqual(self.kinds([row()], []), ['消失'])

class Ledger(unittest.TestCase):
    @classmethod
    def setUpClass(cls): cls.rows = list(csv.DictReader(open(LEDGER, encoding='utf-8')))
    def test_active_has_two_sources_and_matching_host(self):
        for r in self.rows:
            if r['status'] != 'active': continue
            # 案(c): J-LIS を数えないので、掲載対象は 出典1以上 + reach の 2 要素、掲載しない行政区は出典1以上
            self.assertGreaterEqual(len(r['sources'].split(';')), 1 if r['type'] == '行政区' else 2, r['code'])
            self.assertEqual(common.host_key(r['url']), r['host'], r['code'])
    def test_successor_exists_and_not_self(self):
        codes = {r['code'] for r in self.rows if r['status'] in ('active', 'unverified-reach')} | {r['code'] for r in csv.DictReader(open(LEDGER.with_name('review.csv'), encoding='utf-8'))}
        for r in self.rows:
            if r['status'] == 'active': continue
            for s in filter(None, r['successor_code'].split('|')):
                self.assertIn(s, codes, r['code'] + ' -> ' + s); self.assertNotEqual(s, r['code'])
    def test_successor_name_matches_reason(self):
        names = {r['code']: r['name_ja'] for r in self.rows}
        names.update({r['code']: r['name_ja'] for r in csv.DictReader(open(LEDGER.with_name('review.csv'), encoding='utf-8'))})
        for r in self.rows:
            if r['status'] != 'merged' or not r['successor_code']: continue
            if '合併後は' in r['note'] and len(r['note'].split('合併後は')[1].split(' ')[0]) > 0:
                dest = r['note'].split('合併後は')[1].split(' ')[0]
                self.assertIn(dest, [names[s] for s in r['successor_code'].split('|')], r['code'])
    def test_horonai_horokanai_one_to_one(self):
        by = {r['code']: r for r in self.rows}
        self.assertEqual(by['014397']['successor_code'], '014729')
        self.assertEqual(by['014885']['successor_code'], '015202')

def lrow(**kw):
    base = {'code': '011002', 'name_ja': "札幌市", 'name_en': 'Sapporo', 'type': '市', 'prefecture': '北海道', 'url': 'https://www.city.sapporo.jp/',
            'status': 'active', 'sources': 'wikidata@2026-11-13;e-gov@2026-11-12'}
    base.update(kw); return base
PREF = lrow(code='010006', name_ja='北海道', name_en='Hokkaido', type='都道府県', prefecture='北海道', url='https://www.pref.hokkaido.lg.jp/')

class Sql(unittest.TestCase):
    def test_insert_local_and_national(self):
        sql = psql.generate([PREF, lrow(), lrow(code='nat:abc', name_ja='人事院', name_en='', type='国の機関', prefecture='', url='https://www.jinji.go.jp/')])
        self.assertIn("'pb-011002'", sql); self.assertIn("1,'JP-01'", sql)
        self.assertIn('Official website of Sapporo, Hokkaido, Japan.', sql)
        self.assertIn("'pb-nat-abc'", sql); self.assertNotIn("'JP-nat", sql)
        self.assertIn("'2026-11-13T00:00:00Z',1", sql); self.assertIn('ADD COLUMN bulk_import', sql)
        self.assertNotIn('ADD COLUMN', psql.generate([PREF, lrow()], [PREF]))
        self.assertIn("NOT EXISTS (SELECT 1 FROM sites WHERE rtrim(", sql); self.assertIn("='city.sapporo.jp')", sql)
    def test_skips_wards_inactive_and_quotes(self):
        rows = [PREF, lrow(code='011011', type='行政区', name_ja='札幌市中央区'), lrow(code='012025', status='merged'), lrow(code='013001', name_ja="O'x")]
        sql = psql.generate(rows)
        self.assertNotIn('pb-011011', sql); self.assertNotIn('pb-012025', sql); self.assertIn("'O''x'", sql)
        self.assertIn('pb-011011', psql.generate(rows, include_wards=True))
    def test_since_diff(self):
        old = [PREF, lrow(), lrow(code='012025', name_ja='函館市', url='https://a.jp/')]
        new = [PREF, lrow(name_ja='札幌新市'), lrow(code='012025', name_ja='函館市', url='https://a.jp/', status='merged'), lrow(code='013005', name_ja='新市', url='https://n.jp/')]
        sql = psql.generate(new, old)
        self.assertIn("UPDATE sites SET url='https://www.city.sapporo.jp/',name='札幌新市'", sql)
        self.assertIn("DELETE FROM sites WHERE id='pb-012025'", sql)
        self.assertIn("INSERT INTO sites", sql); self.assertIn("'pb-013005'", sql)
        self.assertNotIn("INSERT INTO sites (id,url,name,description_ja,description_en,country_code,region_code) SELECT 'pb-010006'", sql)
    def test_committed_migration_matches_ledger(self):
        mig = pathlib.Path(__file__).resolve().parent.parent / 'migrations' / '0015_public_bodies.sql'
        self.assertEqual(mig.read_text(encoding='utf-8'), psql.generate(psql.load(LEDGER)), '台帳を変えたら migration を再生成するか、適用済みなら --since で新しい migration を足す')
    def test_dedupe_by_host_and_path(self):
        a, b = lrow(), lrow(code='011003', url='http://WWW.city.sapporo.jp/index.html/')
        self.assertEqual(psql.norm(a['url']), psql.norm(b['url']))
        self.assertIn("rtrim(replace(replace(replace(lower(url)", psql.generate([PREF, a]))
    def test_category_added_to_existing_by_normalized_url(self):
        self.assertIn("SELECT id,'government-government-agencies' FROM sites WHERE rtrim(", psql.generate([PREF, lrow()]))
    def test_since_diff_uses_type_leaf_categories(self):
        # 0021(#114)で旧カテゴリ government-government-agencies は消えた。差分 migration は種別の葉を付ける(初回の 0015 だけ旧カテゴリ)
        sql = psql.generate([PREF, lrow()], [PREF])
        self.assertNotIn('government-government-agencies', sql)
        self.assertIn("SELECT id,'cities' FROM sites WHERE rtrim(", sql)
        self.assertNotIn("'prefectures'", sql)  # 追加は市だけ
    def test_type_change_only_retags_leaf_and_tag(self):
        # 種別だけの変更(町->市。名称・URL は同じ)でも検出し、旧葉・旧タグを消して新葉・新タグを付ける(#121)
        sql = psql.generate([PREF, lrow(type='市')], [PREF, lrow(type='町')])
        self.assertIn('種別変更 1 件', sql)
        self.assertIn('名称・URL変更 0 件', sql)  # 種別のみの変更は「名称・URL変更」に数えない(種別変更と二重計上にしない。#121)
        self.assertIn("UPDATE sites SET url='https://www.city.sapporo.jp/',name='札幌市'", sql)  # 紹介文の追従も含め UPDATE は1回だけ
        self.assertEqual(sql.count('UPDATE sites SET'), 1)
        # 葉の DELETE は付けるときと同じ URL 正規化キーで対象サイトを引く(重複掲載で別 id の既存サイトにも届かせるため。#121)
        self.assertIn("DELETE FROM site_categories WHERE category_id='towns' AND site_id IN (SELECT id FROM sites WHERE rtrim(", sql)
        self.assertIn("='city.sapporo.jp');", sql)
        self.assertIn("DELETE FROM site_tags WHERE site_id='pb-011002' AND label_ja='町';", sql)
        self.assertIn("SELECT id,'cities' FROM sites WHERE rtrim(", sql)
        self.assertIn("('pb-011002','市','City')", sql)
        # DELETE が INSERT より先(付け替え)。再適用は DELETE+INSERT OR IGNORE で冪等
        self.assertLess(sql.index("DELETE FROM site_categories WHERE category_id='towns'"), sql.index("SELECT id,'cities'"))
    def test_type_change_with_rename_updates_once(self):
        # 種別変更と名称変更が同時でも UPDATE は二重に出ない(#121)
        sql = psql.generate([PREF, lrow(type='市', name_ja='札幌新市')], [PREF, lrow(type='町')])
        self.assertEqual(sql.count('UPDATE sites SET'), 1)
        self.assertIn("name='札幌新市'", sql)
        self.assertIn("category_id='towns'", sql)
    def test_type_change_national_updates_description(self):
        # 紹介文は種別に依存する(国の機関->独立行政法人)。UPDATE で紹介文も付け替わる(#121)
        o = lrow(code='nat:abc', name_ja='人事院', name_en='', type='国の機関', prefecture='', url='https://www.jinji.go.jp/')
        n = dict(o, type='独立行政法人')
        sql = psql.generate([n], [o])
        self.assertIn("description_ja='独立行政法人「人事院」の公式サイト。'", sql)
        self.assertIn("DELETE FROM site_categories WHERE category_id='national-agencies' AND site_id IN (SELECT id FROM sites WHERE rtrim(", sql)
        self.assertIn("DELETE FROM site_tags WHERE site_id='pb-nat-abc' AND label_ja='国の機関';", sql)
        self.assertIn("SELECT id,'independent-agencies' FROM sites WHERE rtrim(", sql)
    def test_type_change_with_demotion_is_removal_only(self):
        # 種別変更と同時に active でなくなったら、種別変更ではなく掲載から外す処理だけ(二重処理にしない)(#121)
        sql = psql.generate([PREF, lrow(type='市', status='merged')], [PREF, lrow(type='町')])
        self.assertNotIn('種別変更', sql)
        self.assertNotIn('UPDATE sites SET', sql)
        self.assertNotIn('category_id=', sql)  # 付け替え用の部分 DELETE は出ない(removed の全 DELETE のみ)
        self.assertIn("DELETE FROM sites WHERE id='pb-011002';", sql)
    def test_type_change_from_inactive_is_addition_only(self):
        # 非 active から active への復帰時に種別も変わっていたら、新設として新種別で入るだけ(付け替えは出ない)(#121)
        sql = psql.generate([PREF, lrow(type='市')], [PREF, lrow(type='町', status='merged')])
        self.assertNotIn('種別変更', sql)
        self.assertNotIn('UPDATE sites SET', sql)
        self.assertNotIn('category_id=', sql)
        self.assertIn("INSERT INTO sites", sql); self.assertIn("SELECT id,'cities' FROM sites WHERE rtrim(", sql)
    def test_ward_type_change_shares_city_leaf(self):
        # 行政区の葉は市と同じ cities。--include-wards のときだけ種別変更として扱い、葉は付け替え(同値)、タグは 市->行政区 に変わる(#121)
        sql = psql.generate([PREF, lrow(type='行政区')], [PREF, lrow()], include_wards=True)
        self.assertIn('種別変更 1 件', sql)
        self.assertIn("DELETE FROM site_categories WHERE category_id='cities' AND site_id IN (SELECT id FROM sites WHERE rtrim(", sql)
        self.assertIn("SELECT id,'cities' FROM sites WHERE rtrim(", sql)
        self.assertIn("DELETE FROM site_tags WHERE site_id='pb-011002' AND label_ja='市';", sql)
        self.assertIn("('pb-011002','行政区','Ward')", sql)
        # 行政区を載せない指定では、行政区への変更は種別変更ではなく掲載から外れる扱いになる
        sql = psql.generate([PREF, lrow(type='行政区')], [PREF, lrow()])
        self.assertNotIn('種別変更', sql)
        self.assertIn("DELETE FROM sites WHERE id='pb-011002';", sql)
    def test_prefecture_to_city_type_change(self):
        # 都道府県->市: 葉は prefectures->cities、都道府県タグを消し、市タグと都道府県タグ(所属)を付ける(#121)
        sql = psql.generate([dict(PREF, type='市')], [PREF])
        self.assertIn("DELETE FROM site_categories WHERE category_id='prefectures' AND site_id IN (SELECT id FROM sites WHERE rtrim(", sql)
        self.assertIn("DELETE FROM site_tags WHERE site_id='pb-010006' AND label_ja='都道府県';", sql)
        self.assertIn("SELECT id,'cities' FROM sites WHERE rtrim(", sql)
        self.assertIn("('pb-010006','市','City')", sql); self.assertIn("('pb-010006','北海道',NULL)", sql)  # 新台帳に都道府県行が無いので英語名は引けない
    def test_no_type_change_no_retag(self):
        # 種別変更が無い差分では付け替え SQL も件数表示も出ない(従来と同一の生成を保つ)(#121)
        sql = psql.generate([PREF, lrow(name_ja='札幌新市')], [PREF, lrow()])
        self.assertNotIn('種別変更', sql)
        self.assertNotIn('category_id=', sql)
        self.assertNotIn("label_ja='市'", sql)
    def test_ledger_ids_and_urls_unique(self):
        listed = psql.listed(psql.load(LEDGER), False).values()
        listed = list(listed)
        self.assertEqual(len({psql.norm(r['url']) for r in listed}), len(listed))
        for r in listed: self.assertEqual(common.clean_url(r['url']), r['url'], r['code'])
    # 掲載 URL に J-LIS 由来のパスが無いこと。J-LIS の URL は照合にだけ使い、掲載するのは他出典かサイト自身が返した URL（docs/collection/public-bodies.md）。
    # 自治体のトップは `/` が原則。パスがあるのは、Wikidata の公式サイト(P856)自身がそのパスを持つ次の2件だけ（raw の wikidata-p429.csv で確認済み）。
    WIKIDATA_DEEP = {'015199': '/rishirifuji', '262137': '/www/'}
    def test_no_jlis_derived_paths_in_listed_urls(self):
        import urllib.parse
        for r in csv.DictReader(open(LEDGER, encoding='utf-8')):
            if r['status'] != 'active' or r['type'] not in ('都道府県', '市', '町', '村', '特別区'): continue
            path = urllib.parse.urlsplit(r['url']).path
            self.assertEqual(path if path else '/', self.WIKIDATA_DEEP.get(r['code'], '/'), r['code'] + ' ' + r['url'])
    def test_listed_basis_is_non_jlis_source_plus_reach(self):
        # 案(c): J-LIS は出典に数えない。掲載行は Wikidata か e-Gov のどちらかと、到達確認(reach)を sources に持つ。
        for r in csv.DictReader(open(LEDGER, encoding='utf-8')):
            names = {x.split('@')[0] for x in r['sources'].split(';') if x}
            self.assertFalse([n for n in names if n.startswith('j-lis')], r['code'] + ' sources に j-lis')
            if r['status'] == 'active' and r['type'] in ('都道府県', '市', '町', '村', '特別区', '国の機関', '独立行政法人'):
                self.assertTrue(names & {'wikidata', 'e-gov', 'override'}, r['code'] + ' に非J-LIS出典が無い')
                self.assertIn('reach', names, r['code'])
    def test_credit_does_not_cite_jlis(self):
        root = LEDGER.parent.parent.parent
        for f in ('public/app.js', 'public/index.html', 'public/licenses/public-data-credits.txt'):
            self.assertNotIn('J-LIS', (root / f).read_text(encoding='utf-8'), f)
    def test_listed_rows_have_ok_reachability(self):
        ev = {e['code']: e for e in csv.DictReader(open(LEDGER.with_name('evidence') / 'reachability.csv', encoding='utf-8'))}
        for r in psql.listed(psql.load(LEDGER), False).values():
            e = ev.get(r['code'])
            self.assertIsNotNone(e, r['code'] + ' に到達確認が無い'); self.assertEqual(e['verdict'], 'ok', r['code'])
            self.assertEqual(common.host_key(r['url']), common.host_key(e['final_url']), r['code'])
        for r in psql.load(LEDGER):
            if r['status'] == 'unverified-reach': self.assertNotIn(r['code'], psql.listed(psql.load(LEDGER), False))
    def test_national_urls_match_wikidata_by_path(self):
        ev = LEDGER.with_name('evidence') / 'wikidata-gojp.csv'
        keys = {common.url_key(e['site']) for e in csv.DictReader(open(ev, encoding='utf-8'))}
        for r in csv.DictReader(open(LEDGER, encoding='utf-8')):
            if r['code'].startswith('nat:') and r['status'] == 'active':
                # 到達確認で最終 URL に置換された行は note に旧→新が残る。それ以外は台帳の URL がそのまま Wikidata の P856 にある
                self.assertTrue(common.url_key(r['url']) in keys or 'URL移転' in r['note'], r['name_ja'])

class SqlApply(unittest.TestCase):
    """生成した差分 SQL を最小スキーマの sqlite に実際に適用し、付け替え後の状態を見る(#121)。"""
    SCHEMA = ("CREATE TABLE sites (id TEXT PRIMARY KEY, url TEXT, name TEXT, description_ja TEXT, description_en TEXT);"
              "CREATE TABLE site_categories (site_id TEXT, category_id TEXT, PRIMARY KEY (site_id, category_id));"
              "CREATE TABLE site_tags (site_id TEXT, label_ja TEXT, label_en TEXT, PRIMARY KEY (site_id, label_ja));")
    def db(self, site_id='pb-011002'):
        con = sqlite3.connect(':memory:'); con.executescript(self.SCHEMA)
        con.execute("INSERT INTO sites VALUES (?, 'https://www.city.sapporo.jp/', '札幌市', '', NULL)", (site_id,))
        return con
    def cats(self, con, site_id): return {r[0] for r in con.execute("SELECT category_id FROM site_categories WHERE site_id=?", (site_id,))}
    def tags(self, con, site_id): return {r[0] for r in con.execute("SELECT label_ja FROM site_tags WHERE site_id=?", (site_id,))}
    def test_type_change_apply_twice_is_idempotent(self):
        # 通常の pb 行: 町->市 の差分 SQL を2回適用しても、葉は cities だけ・タグは 市+北海道 で変わらない(#121)
        con = self.db()
        con.execute("INSERT INTO site_categories VALUES ('pb-011002', 'towns')")
        con.execute("INSERT INTO site_tags VALUES ('pb-011002', '町', 'Town')")
        con.execute("INSERT INTO site_tags VALUES ('pb-011002', '北海道', 'Hokkaido')")
        sql = psql.generate([PREF, lrow(type='市')], [PREF, lrow(type='町')])
        con.executescript(sql); first = (self.cats(con, 'pb-011002'), self.tags(con, 'pb-011002'))
        con.executescript(sql)
        self.assertEqual(first, ({'cities'}, {'市', '北海道'}))
        self.assertEqual((self.cats(con, 'pb-011002'), self.tags(con, 'pb-011002')), first)
    def test_type_change_on_duplicate_listing_replaces_leaf_on_existing_site(self):
        # 【回帰テスト】かつては実装の不足を示す失敗するテストだった: 重複掲載で pb-<code> の行が無く、
        # URL が一致する既存サイト(別 id)に旧葉が付いている場合、付け替えの DELETE が pb-<code> の id 指定
        # だったため既存サイトに届かず、INSERT(URL キー)だけが効いて新旧両方の葉が付いた状態になっていた。
        # 葉の DELETE も URL 正規化キーで引くよう修正済みで、2回適用しても cities だけになることを固定する(#121)
        con = self.db(site_id='ext-1')
        con.execute("INSERT INTO site_categories VALUES ('ext-1', 'towns')")
        sql = psql.generate([PREF, lrow(type='市')], [PREF, lrow(type='町')])
        con.executescript(sql); con.executescript(sql)
        self.assertEqual(self.cats(con, 'ext-1'), {'cities'})
    def test_type_change_to_prefecture_drops_prefecture_tag(self):
        # 【回帰テスト】かつては実装の不足を示す失敗するテストだった: 市->都道府県では都道府県タグ(北海道)の
        # 有無も種別に依存する(tags() は都道府県行に付けない)が、付け替えの DELETE が旧種別タグしか消さず、
        # 都道府県タグが残っていた。DELETE を「旧タグ集合にあって新タグ集合に無いもの」全部に広げて修正済みで、
        # 同じ理由で LOCAL->国の機関・独立行政法人でも都道府県タグが消える(#121)
        con = self.db()
        con.execute("INSERT INTO site_categories VALUES ('pb-011002', 'cities')")
        con.execute("INSERT INTO site_tags VALUES ('pb-011002', '市', 'City')")
        con.execute("INSERT INTO site_tags VALUES ('pb-011002', '北海道', 'Hokkaido')")
        sql = psql.generate([PREF, lrow(type='都道府県')], [PREF, lrow(type='市')])
        con.executescript(sql)
        self.assertEqual(self.cats(con, 'pb-011002'), {'prefectures'})
        self.assertEqual(self.tags(con, 'pb-011002'), {'都道府県'})
    def test_type_change_with_prefecture_en_rename_drops_prefecture_tag(self):
        # 市->都道府県の種別変更と同時に都道府県の英語名も変わった差分でも、都道府県タグが消える(#121)。
        # タグ DELETE が label_en(新台帳の pen で計算)まで条件に含むと、DB 内の旧タグ(Hokkaido)と
        # 食い違って DELETE が外れ、タグが残っていた。DELETE は label_ja のみで引く
        con = self.db()
        con.execute("INSERT INTO site_categories VALUES ('pb-011002', 'cities')")
        con.execute("INSERT INTO site_tags VALUES ('pb-011002', '市', 'City')")
        con.execute("INSERT INTO site_tags VALUES ('pb-011002', '北海道', 'Hokkaido')")
        sql = psql.generate([dict(PREF, name_en='Hokkaido Prefecture'), lrow(type='都道府県')], [PREF, lrow(type='市')])
        con.executescript(sql)
        self.assertEqual(self.cats(con, 'pb-011002'), {'prefectures'})
        self.assertEqual(self.tags(con, 'pb-011002'), {'都道府県'})

class Reach(unittest.TestCase):
    ROW = {'host': 'city.x.lg.jp'}
    def v(self, **kw):
        a = dict(robots_ok=True, exit_code=0, status=200, final='https://www.city.x.lg.jp/', title='X市')
        a.update(kw); return preach.verdict(self.ROW, **a)
    def test_ok_and_moves(self):
        self.assertEqual(self.v(), 'ok')
        self.assertEqual(self.v(final='https://www.town.y.lg.jp/'), 'ok')   # 公的ドメインへの移転
        self.assertEqual(self.v(exit_code=63), 'ok')                       # サイズ上限で打ち切り
    def test_not_ok(self):
        self.assertEqual(self.v(final='https://shop.example.com/'), 'other-org')
        self.assertEqual(self.v(exit_code=6, status=0, final=''), 'dead')
        self.assertEqual(self.v(status=404), 'dead'); self.assertEqual(self.v(status=503), 'dead')
        self.assertEqual(self.v(exit_code=28, status=0), 'unverified'); self.assertEqual(self.v(status=403), 'unverified')
        self.assertEqual(self.v(robots_ok=False), 'unverified')
        self.assertEqual(self.v(title='This domain is for sale'), 'parked')

class Resolve(unittest.TestCase):
    R = {'code': '1', 'wikidata_urls': 'https://new.example.lg.jp/', 'egov_url': '', 'jlis_url': 'http://old.example.jp/'}
    def ev(self, **kw):
        e = {'code': '1', 'source': 'jlis', 'from_url': 'http://old.example.jp/', 'robots': 'allowed', 'http_status': '200',
             'final_url': 'https://www.new.example.lg.jp/', 'checked_at': '2026-11-14T00:00:00Z'}
        e.update(kw); return [e]
    def test_promote_when_redirect_lands_on_other_source_host(self):
        self.assertEqual(pres.promotable(self.R, self.ev()), ('https://new.example.lg.jp/', 'jlis', 'wikidata', '2026-11-14'))
    def test_not_promoted_otherwise(self):
        for kw in ({'final_url': 'https://other.example.jp/'}, {'http_status': '503'}, {'robots': 'disallowed'}, {'final_url': 'http://old.example.jp/'}):
            self.assertIsNone(pres.promotable(self.R, self.ev(**kw)), kw)

class Credits(unittest.TestCase):
    ROOT = pathlib.Path(__file__).resolve().parent.parent / 'public'
    def test_not_on_screen(self):
        for f in ('app.js', 'index.html'):
            self.assertNotIn('編集・加工', (self.ROOT / f).read_text(encoding='utf-8'), f)
    def test_static_file_has_credits(self):
        t = (self.ROOT / 'licenses' / 'public-data-credits.txt').read_text(encoding='utf-8')
        for w in ('総務省「全国地方公共団体コード」', 'e-Gov', '公共データ利用規約 第1.0版', 'Wikidata(CC0)', '編集・加工'):
            self.assertIn(w, t, w)

if __name__ == '__main__': unittest.main()

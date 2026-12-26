"""取得しない段(scripts/enrich/nofetch_stage.py)(#305)。D1 は実マイグレーション(0032/0036/0040/0045)から作った
in-memory SQLite、Wikidata は全て偽関数/偽 http_get で差し替える。実 API・本番 D1・対象サイトへの取得は一切しない。

観点表(確認項目 -> 対応テスト名):
  対象行の選択条件(blocked x reject_reason=robots/http_403 のみ、未判定・材料未記録・保留印なし、identity_key 順・limit)
    -> Select.test_selects_only_blocked_robots_and_http403_in_identity_order
       Select.test_review_state_empty_string_is_undecided_but_any_value_excludes
       Select.test_hold_prefix_only_at_notes_start_excludes
       Select.test_limit
  claim の CAS(updated_at 比較交換、状態は blocked のまま、競合時に二重処理しない、claim 後の競合では書かない)
    -> Claim.test_claim_wins_once_and_keeps_blocked
       Claim.test_claim_loses_after_updated_at_moved
       Claim.test_claim_skips_non_blocked
       Run.test_competitor_touch_after_claim_blocks_the_write
       Run.test_claim_lost_is_counted_in_stats(claim に負けた行が統計 lost_claim に残る)
  材料ありで fetched へ進み各列(title/description/text_head/lang/material_source/reject_reason/state)が置かれる
    -> Run.test_material_moves_to_fetched_and_writes_all_columns
       Run.test_material_en_only_fallbacks
       Run.test_text_head_capped_at_300
       Run.test_processes_more_than_one_claim_group
  材料なしで保留印(nofetch_hold=<理由>)が付き blocked のまま再選択されない / ラベル無しは wikidata_no_label
    -> Run.test_no_material_holds_and_is_never_reselected
       Run.test_wikidata_without_label_holds_as_wikidata_no_label
  問い合わせ失敗は印を付けず次回再試行できる / WikidataAbort(429/503)で残りを止める
    -> Run.test_lookup_failure_leaves_no_hold_and_retries_next_run
       Run.test_wikidata_abort_stops_the_rest
       Run.test_abort_leaves_unprocessed_rows_of_the_group_unclaimed(中断時、未処理行は claim されず updated_at も進まない)
  候補側ホストの正規化(末尾ドット・ポート・大文字の変形も normalize_host で畳んでから引く。P856 側と片側だけ揃えない)
    -> Run.test_candidate_host_variants_are_normalized_before_lookup
  dry-run は問い合わせも書き込みもしない
    -> Run.test_dry_run_no_lookup_no_writes
  Wikidata のホスト完全一致(www・大文字・末尾ドット・ポートの正規化は一致、見せかけ/サブドメイン/別ホストは排除)
    -> ParseResults.test_exact_host_match_after_normalization
       ParseResults.test_lookalike_and_subdomain_hosts_are_rejected
       ParseResults.test_malformed_bindings_are_ignored
  複数一致時の機械的な決定順(日英そろい -> 英そろい -> ラベル有無 -> QID 数値順)と同一 QID の行の統合
    -> ParseResults.test_same_qid_bindings_merge
       ParseResults.test_ranking_complete_ja_then_en_then_label_then_numeric_qid
  material_source の記録形式(wikidata:Q<n>)と build_material の組み立て
    -> BuildMaterial.test_source_format_and_text_head (Run.test_material_moves_to_fetched_and_writes_all_columns でも確認)
  title / description の上限(取得経路 features.py と同じ 300 字 / 500 字。取得しない経路だけ無制限にしない)
    -> ParseResults.test_title_and_description_are_capped_like_the_fetch_path
  Wikidata クライアント(クエリ形、状態コードの扱い、呼び出し間隔)
    -> WikidataClient.test_lookup_builds_query_and_parses
       WikidataClient.test_status_codes
       WikidataClient.test_bad_json_is_lookup_error
       WikidataClient.test_interval_sleeps_between_calls
  WDQS のページング(ORDER BY + LIMIT/OFFSET で全件をたどる。50 件超でも一致が漏れず、境目で抜け・重複が無く、
  途中ページの 429/503 は中断、上限到達は材料なしに倒さず LookupError)
    -> WikidataClient.test_query_is_ordered_and_paged(ORDER BY は選択変数全体)
       WikidataClient.test_paging_finds_match_beyond_the_first_page
       WikidataClient.test_paging_boundary_neither_loses_nor_duplicates_rows
       WikidataClient.test_paging_tie_rows_crossing_boundary_are_not_lost(同一 (?item, ?url) の同点行が境界を跨いでも欠落しない)
       WikidataClient.test_paging_abort_on_a_later_page_still_aborts
       WikidataClient.test_paging_cap_is_a_lookup_error_not_no_material
  掲載段で material_source のある行のメディアジョブが excluded になること(通常行は従来どおり)
    -> tests/test_enrich_nofetch_publish.py の PublishNoFetch
  migration 0045 が空 DB に適用できること / preflight(列が無い場合に nofetch 段を含む実行が止まること)
    -> tests/test_enrich_nofetch_publish.py の Migration0045 / Preflight
"""
import datetime
import json
import re
import sqlite3
import sys
import unittest
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT / 'scripts' / 'pipeline'))
from enrich import nofetch_stage as nf
from progress_identity import progress_identity_key

PROGRESS_DDL = re.search(r'CREATE TABLE IF NOT EXISTS url_progress \(.*?\n\);', (ROOT / 'migrations' / '0032_url_progress.sql').read_text(encoding='utf-8'), re.S).group(0)
CAND_DDL = (ROOT / 'migrations' / '0036_url_candidates.sql').read_text(encoding='utf-8')
SITE_NAME_SQL = (ROOT / 'migrations' / '0040_url_candidates_site_name.sql').read_text(encoding='utf-8')
MATERIAL_SQL = (ROOT / 'migrations' / '0045_url_candidates_material_source.sql').read_text(encoding='utf-8')
T0 = datetime.datetime(2026, 11, 24, 12, 0, 0)
OLD = '2026-11-24 00:00:00'


class FakeD1:
    def __init__(self):
        self.db = sqlite3.connect(':memory:')
        self.db.row_factory = sqlite3.Row
        self.db.execute(PROGRESS_DDL)
        self.db.executescript((ROOT / 'migrations' / '0050_url_progress_reason.sql').read_text(encoding='utf-8'))   # 公開用理由列(#434)
        self.db.executescript(CAND_DDL)
        self.db.executescript(SITE_NAME_SQL)
        self.db.executescript(MATERIAL_SQL)
        self.writes = 0

    def query(self, sql, params=()):
        params = list(params)
        if len(params) > 100:
            raise RuntimeError('too many SQL variables')
        if not sql.lstrip().upper().startswith('SELECT'):
            self.writes += 1
        rows = [dict(r) for r in self.db.execute(sql, params).fetchall()]
        self.db.commit()
        return rows

    def batch(self, stmts):
        return [self.query(s, p) for s, p in stmts]

    def add(self, url, state='blocked', reject_reason='robots', updated=OLD, **cand):
        k = progress_identity_key(url)
        self.db.execute('INSERT INTO url_progress(identity_key,url,state,updated_at) VALUES(?,?,?,?)', (k, url, state, updated))
        row = {'identity_key': k, 'state': state, 'reject_reason': reject_reason}
        row.update(cand)
        cols = ','.join(row)
        self.db.execute(f'INSERT INTO url_candidates ({cols}) VALUES ({",".join("?" * len(row))})', list(row.values()))
        self.db.commit()
        return k

    def state(self, k):
        return self.db.execute('SELECT state FROM url_progress WHERE identity_key=?', (k,)).fetchone()[0]

    def updated(self, k):
        return self.db.execute('SELECT updated_at FROM url_progress WHERE identity_key=?', (k,)).fetchone()[0]

    def cand(self, k):
        r = self.db.execute('SELECT * FROM url_candidates WHERE identity_key=?', (k,)).fetchone()
        return dict(r) if r else None


def wd(qid='Q866', **kw):
    base = {'qid': qid, 'label_ja': 'エックス', 'description_ja': '日本のサービス', 'label_en': 'X Service', 'description_en': 'A service from Japan'}
    base.update(kw)
    return base


def fake_wd(table, calls=None):
    def f(host, url=None):
        if calls is not None:
            calls.append((host, url))
        v = table[host]
        if isinstance(v, Exception):
            raise v
        return v
    return f


def go(d, table, limit=100, apply=True, calls=None):
    return nf.run(d, limit=limit, apply=apply, log=lambda *_: None, wikidata=fake_wd(table, calls), now=lambda: T0)


class Select(unittest.TestCase):
    def test_selects_only_blocked_robots_and_http403_in_identity_order(self):
        d = FakeD1()
        targets = [d.add('https://b-robots.jp/', reject_reason='robots'),
                   d.add('https://a-403.jp/', reject_reason='http_403')]
        # 対象外: blocked でも理由が違う / 理由が無し
        for i, reason in enumerate(('http_404', 'parking_or_default_page', 'dns_nxdomain', 'noindex', None)):
            d.add(f'https://x{i}-reason.jp/', reject_reason=reason)
        # 対象外: 理由は robots でも状態が違う
        for i, st in enumerate(('discovered', 'queued', 'fetched', 'reviewing', 'candidate', 'approved', 'rejected', 'failed', 'published')):
            d.add(f'https://y{i}-state.jp/', state=st, reject_reason='robots')
        # 対象外: 判定済み / 材料記録済み / 保留印つき
        d.add('https://z-judged.jp/', reject_reason='robots', review_state='approved')
        d.add('https://z-judged2.jp/', reject_reason='http_403', review_state='pending')
        d.add('https://z-material.jp/', reject_reason='robots', material_source='wikidata:Q1')
        d.add('https://z-held.jp/', reject_reason='robots', notes='nofetch_hold=no_material')
        rows = nf.select_rows(d, 100)
        self.assertEqual([r['identity_key'] for r in rows], sorted(targets))

    def test_review_state_empty_string_is_undecided_but_any_value_excludes(self):
        d = FakeD1()
        k = d.add('https://empty-review.jp/', reject_reason='robots', review_state='')
        d.add('https://space-review.jp/', reject_reason='robots', review_state=' ')
        self.assertEqual([r['identity_key'] for r in nf.select_rows(d, 10)], [k])

    def test_hold_prefix_only_at_notes_start_excludes(self):
        d = FakeD1()
        k = d.add('https://memo-first.jp/', reject_reason='robots', notes='memo: nofetch_hold=no_material と書いてあるだけ')
        d.add('https://held-first.jp/', reject_reason='http_403', notes='nofetch_hold=wikidata_no_label; old note')
        self.assertEqual([r['identity_key'] for r in nf.select_rows(d, 10)], [k])

    def test_limit(self):
        d = FakeD1()
        for n in ('cc', 'aa', 'bb'):
            d.add(f'https://{n}-limit.jp/', reject_reason='robots')
        self.assertEqual([r['identity_key'] for r in nf.select_rows(d, 2)], ['aa-limit.jp/', 'bb-limit.jp/'])


class Claim(unittest.TestCase):
    def test_claim_wins_once_and_keeps_blocked(self):
        d = FakeD1()
        k = d.add('https://claim.jp/')
        rows = nf.select_rows(d, 10)
        mine = nf.claim(d, rows, T0)
        self.assertEqual([r['identity_key'] for r in mine], [k])
        self.assertEqual(mine[0]['claimed_at'], T0.strftime(nf.FMT))
        self.assertEqual(d.state(k), 'blocked')                       # 状態は変えない
        self.assertEqual(d.updated(k), T0.strftime(nf.FMT))
        self.assertEqual(nf.claim(d, rows, T0), [])                   # 同じ行を二重に claim しない

    def test_claim_loses_after_updated_at_moved(self):
        d = FakeD1()
        k = d.add('https://stale.jp/')
        rows = nf.select_rows(d, 10)
        d.db.execute("UPDATE url_progress SET updated_at='2026-11-24 01:00:00' WHERE identity_key=?", (k,)); d.db.commit()
        self.assertEqual(nf.claim(d, rows, T0), [])
        self.assertEqual(d.updated(k), '2026-11-24 01:00:00')

    def test_claim_skips_non_blocked(self):
        d = FakeD1()
        k = d.add('https://moved-on.jp/')
        rows = nf.select_rows(d, 10)
        d.db.execute("UPDATE url_progress SET state='fetched' WHERE identity_key=?", (k,)); d.db.commit()
        self.assertEqual(nf.claim(d, rows, T0), [])


class Run(unittest.TestCase):
    def test_material_moves_to_fetched_and_writes_all_columns(self):
        d = FakeD1(); calls = []
        k = d.add('https://www.example.jp/', reject_reason='robots')
        s = go(d, {'www.example.jp': wd()}, calls=calls)
        self.assertEqual((s['selected'], s['moved'], s['held'], s['verify_failed']), (1, 1, 0, 0))
        self.assertEqual(calls, [('www.example.jp', 'https://www.example.jp/')])   # ホストと URL が継ぎ目に渡る
        self.assertEqual(d.state(k), 'fetched')
        c = d.cand(k)
        self.assertEqual(c['title'], 'エックス')                                   # 日ラベル優先
        self.assertEqual(c['description'], '日本のサービス')                        # 日説明優先
        self.assertEqual(c['text_head'], 'エックス\n日本のサービス\nA service from Japan')
        self.assertEqual(c['lang'], 'ja')
        self.assertEqual(c['material_source'], 'wikidata:Q866')
        self.assertIsNone(c['reject_reason'])                                      # blocked の理由は消える
        self.assertEqual(c['state'], 'fetched')
        self.assertEqual(nf.select_rows(d, 10), [])                                # 進んだ行は再選択されない

    def test_material_en_only_fallbacks(self):
        d = FakeD1()
        k = d.add('https://en-only.jp/', reject_reason='http_403')
        s = go(d, {'en-only.jp': wd(label_ja=None, description_ja=None)})
        self.assertEqual(s['moved'], 1)
        c = d.cand(k)
        self.assertEqual((c['title'], c['description'], c['text_head'], c['lang'], c['material_source']),
                         ('X Service', 'A service from Japan', 'X Service\nA service from Japan', 'en', 'wikidata:Q866'))

    def test_text_head_capped_at_300(self):
        d = FakeD1()
        k = d.add('https://long.jp/', reject_reason='robots')
        go(d, {'long.jp': wd(label_ja='あ' * 200, description_ja='い' * 200, description_en='x' * 200)})
        c = d.cand(k)
        self.assertEqual(len(c['text_head']), nf.TEXT_HEAD_MAX)
        self.assertTrue(c['text_head'].startswith('あ' * 200))

    def test_candidate_host_variants_are_normalized_before_lookup(self):
        # 候補側の変形(末尾ドット・ポート・大文字)も P856 側と同じ normalize_host を通してから引く
        for url in ('https://example.jp./', 'https://example.jp:8080/', 'https://EXAMPLE.JP/', 'https://www.Example.JP./path'):
            with self.subTest(url=url):
                d = FakeD1(); calls = []
                host = nf.host_of(url)
                k = d.add(url, reject_reason='robots')
                s = go(d, {host: wd()}, calls=calls)
                self.assertEqual(s['moved'], 1)
                self.assertEqual(calls[0][0], host)
        self.assertEqual(nf.host_of('https://example.jp./'), 'example.jp')
        self.assertEqual(nf.host_of('https://example.jp:8080/'), 'example.jp')
        self.assertEqual(nf.host_of('https://EXAMPLE.JP/'), 'example.jp')
        self.assertEqual(nf.host_of('https://user@example.jp/'), 'example.jp')
        self.assertEqual(nf.host_of('https://192.0.2.1/'), '')       # IP はホスト名にならない(P856 側と同じ)

    def test_processes_more_than_one_claim_group(self):
        d = FakeD1(); table = {}
        for i in range(7):   # claim は 5 件ずつのグループ
            host = f'g{i}-group.jp'
            d.add(f'https://{host}/', reject_reason='robots')
            table[host] = wd(qid=f'Q{i + 1}')
        s = go(d, table)
        self.assertEqual((s['selected'], s['moved']), (7, 7))

    def test_no_material_holds_and_is_never_reselected(self):
        d = FakeD1(); calls = []
        k = d.add('https://unknown.jp/', reject_reason='http_403', notes='発見メモ')
        s = go(d, {'unknown.jp': None}, calls=calls)
        self.assertEqual((s['moved'], s['held'], s['verify_failed']), (0, 1, 0))
        self.assertEqual(d.state(k), 'blocked')
        c = d.cand(k)
        self.assertEqual(c['notes'], 'nofetch_hold=no_material; 発見メモ')   # 旧 notes は後ろに残る
        self.assertIsNone(c['material_source']); self.assertIsNone(c['title'])
        self.assertEqual(c['reject_reason'], 'http_403')                      # 理由は保留中も残る
        s2 = go(d, {'unknown.jp': wd()}, calls=calls)                         # 材料が後から用意できても再選択されない
        self.assertEqual((s2['selected'], s2['moved']), (0, 0))
        self.assertEqual(len(calls), 1)

    def test_wikidata_without_label_holds_as_wikidata_no_label(self):
        d = FakeD1()
        k = d.add('https://nolabel.jp/', reject_reason='robots')
        s = go(d, {'nolabel.jp': wd(label_ja=None, label_en=None, description_ja=None, description_en=None)})
        self.assertEqual((s['moved'], s['held']), (0, 1))
        self.assertEqual(d.state(k), 'blocked')
        self.assertTrue(d.cand(k)['notes'].startswith('nofetch_hold=wikidata_no_label'))

    def test_lookup_failure_leaves_no_hold_and_retries_next_run(self):
        d = FakeD1()
        k = d.add('https://flaky.jp/', reject_reason='robots')
        s = go(d, {'flaky.jp': LookupError('WDQS http_500')})
        self.assertEqual((s['lookup_failed'], s['moved'], s['held']), (1, 0, 0))
        self.assertEqual(d.state(k), 'blocked')
        self.assertFalse((d.cand(k)['notes'] or '').startswith(nf.HOLD_PREFIX))
        s2 = go(d, {'flaky.jp': wd()})
        self.assertEqual(s2['moved'], 1)

    def test_wikidata_abort_stops_the_rest(self):
        d = FakeD1(); calls = []
        ka = d.add('https://a-abort.jp/', reject_reason='robots')
        kb = d.add('https://b-abort.jp/', reject_reason='robots')
        s = go(d, {'a-abort.jp': nf.WikidataAbort('WDQS 429'), 'b-abort.jp': wd()}, calls=calls)
        self.assertEqual(s['stopped'], 'WDQS 429')
        self.assertEqual((s['moved'], s['held']), (0, 0))
        self.assertEqual([h for h, _ in calls], ['a-abort.jp'])   # 2 件目には問い合わせない
        for k in (ka, kb):
            self.assertEqual(d.state(k), 'blocked')
            self.assertFalse((d.cand(k)['notes'] or '').startswith(nf.HOLD_PREFIX))

    def test_abort_leaves_unprocessed_rows_of_the_group_unclaimed(self):
        # claim は処理直前に 1 行ずつ。グループ先頭で WikidataAbort が来ても、残りの行は updated_at が進まない
        d = FakeD1()
        ka = d.add('https://a-first.jp/', reject_reason='robots')
        others = [d.add(f'https://{n}-later.jp/', reject_reason='robots') for n in ('b', 'c', 'd')]
        s = go(d, {'a-first.jp': nf.WikidataAbort('WDQS 503'), 'b-later.jp': wd(), 'c-later.jp': wd(), 'd-later.jp': wd()})
        self.assertEqual(s['stopped'], 'WDQS 503')
        for k in others:
            self.assertEqual(d.updated(k), OLD)   # claim 印(updated_at)も付いていない
            self.assertEqual(d.state(k), 'blocked')

    def test_claim_lost_is_counted_in_stats(self):
        # claim に負けた行は問い合わせず、統計の lost_claim に残る(selected との差分で推測させない)
        d = FakeD1(); calls = []
        d.add('https://lost1.jp/', reject_reason='robots')
        d.add('https://lost2.jp/', reject_reason='robots')
        orig_claim = nf.claim
        nf.claim = lambda client, rows, now: []   # 全行 claim に負けた状態
        try:
            s = go(d, {}, calls=calls)
        finally:
            nf.claim = orig_claim
        self.assertEqual((s['selected'], s['lost_claim'], s['moved'], s['held']), (2, 2, 0, 0))
        self.assertEqual(calls, [])   # claim に負けた行は Wikidata へ問い合わせない

    def test_dry_run_no_lookup_no_writes(self):
        d = FakeD1()
        k = d.add('https://dry.jp/', reject_reason='robots')
        def boom(host, url=None):
            self.fail('dry-run で問い合わせてはいけない')
        s = nf.run(d, limit=10, apply=False, log=lambda *_: None, wikidata=boom, now=lambda: T0)
        self.assertEqual((s['selected'], s['dry_run'], d.writes), (1, True, 0))
        self.assertEqual(d.state(k), 'blocked'); self.assertIsNone(d.cand(k)['title'])

    def test_competitor_touch_after_claim_blocks_the_write(self):
        d = FakeD1()
        k = d.add('https://raced.jp/', reject_reason='robots')
        def wd_touch(host, url=None):   # claim の後、書き込みの前に別の処理が updated_at を動かした状態
            d.db.execute("UPDATE url_progress SET updated_at='2026-11-24 13:00:00' WHERE identity_key=?", (k,)); d.db.commit()
            return wd()
        s = nf.run(d, limit=10, apply=True, log=lambda *_: None, wikidata=wd_touch, now=lambda: T0)
        self.assertEqual((s['moved'], s['verify_failed']), (0, 1))
        self.assertEqual(d.state(k), 'blocked')
        c = d.cand(k)
        self.assertIsNone(c['title']); self.assertIsNone(c['material_source']); self.assertEqual(c['reject_reason'], 'robots')


def binding(qid, url, **fields):
    b = {'item': {'value': f'http://www.wikidata.org/entity/{qid}'}, 'url': {'value': url}}
    for name, v in fields.items():
        if v is not None:
            b[name] = {'value': v}
    return b


def sparql(*bindings):
    return {'results': {'bindings': list(bindings)}}


class ParseResults(unittest.TestCase):
    def test_exact_host_match_after_normalization(self):
        for url in ('https://example.jp/', 'https://www.example.jp/path?x=1', 'http://EXAMPLE.JP:8080/a',
                    'https://example.jp./', 'https://user@example.jp/'):
            got = nf.parse_results(sparql(binding('Q10', url, label_ja='例')), 'example.jp')
            self.assertIsNotNone(got, url)
            self.assertEqual(got['qid'], 'Q10', url)
        # 対象側が www. つきでも、P856 が素のホストなら一致する
        got = nf.parse_results(sparql(binding('Q11', 'https://example.jp/', label_en='Ex')), 'www.example.jp')
        self.assertEqual(got['qid'], 'Q11')

    def test_lookalike_and_subdomain_hosts_are_rejected(self):
        for url in ('https://example.jp.evil.example/', 'https://evil-example.jp/', 'https://notexample.jp/',
                    'https://sub.example.jp/', 'https://example.jp@evil.example/', 'https://example.jp.evil.jp/'):
            got = nf.parse_results(sparql(binding('Q10', url, label_ja='見せかけ', label_en='Fake',
                                                  desc_ja='説明', desc_en='Desc')), 'example.jp')
            self.assertIsNone(got, url)
        # 見せかけ(材料がそろっている)が混ざっても、本物のホストの項目だけが採用される
        got = nf.parse_results(sparql(
            binding('Q1', 'https://example.jp.evil.example/', label_ja='偽', desc_ja='偽の説明'),
            binding('Q2', 'https://example.jp/', label_en='Real')), 'example.jp')
        self.assertEqual(got['qid'], 'Q2')

    def test_malformed_bindings_are_ignored(self):
        self.assertIsNone(nf.parse_results({}, 'example.jp'))
        self.assertIsNone(nf.parse_results({'results': {'bindings': []}}, 'example.jp'))
        self.assertIsNone(nf.parse_results(sparql(binding('Q10', 'https://example.jp/')), ''))
        bad = [{'item': {'value': 'http://www.wikidata.org/entity/XYZ'}, 'url': {'value': 'https://example.jp/'}},   # QID でない
               {'item': {'value': 'http://www.wikidata.org/entity/Q5'}},                                               # URL 無し
               {'item': {'value': 'http://www.wikidata.org/entity/Q6'}, 'url': {'value': 'not a url'}},
               {'item': {'value': 'http://www.wikidata.org/entity/Q7'}, 'url': {'value': 'https://192.0.2.1/'}}]        # IP はホスト名にならない
        self.assertIsNone(nf.parse_results({'results': {'bindings': bad}}, 'example.jp'))

    def test_same_qid_bindings_merge(self):
        got = nf.parse_results(sparql(
            binding('Q42', 'https://example.jp/', label_ja='例'),
            binding('Q42', 'https://www.example.jp/', desc_ja='説明です', label_en='Example')), 'example.jp')
        self.assertEqual((got['qid'], got['label_ja'], got['description_ja'], got['label_en']), ('Q42', '例', '説明です', 'Example'))

    def test_ranking_complete_ja_then_en_then_label_then_numeric_qid(self):
        url = 'https://example.jp/'
        # 日英そろい(Q100)が、英そろい(Q9)・ラベルのみ(Q1)に勝つ
        got = nf.parse_results(sparql(
            binding('Q1', url, label_en='Only label'),
            binding('Q9', url, label_en='En', desc_en='En desc'),
            binding('Q100', url, label_ja='日', desc_ja='日説明', label_en='En', desc_en='En desc')), 'example.jp')
        self.assertEqual(got['qid'], 'Q100')
        # 英そろいはラベルのみに勝つ
        got = nf.parse_results(sparql(binding('Q1', url, label_ja='ラベルのみ'),
                                      binding('Q9', url, label_en='En', desc_en='En desc')), 'example.jp')
        self.assertEqual(got['qid'], 'Q9')
        # 同格なら QID の数値順(文字列順では Q100 < Q9 になる)
        got = nf.parse_results(sparql(binding('Q100', url, label_ja='日', desc_ja='説明'),
                                      binding('Q9', url, label_ja='日', desc_ja='説明')), 'example.jp')
        self.assertEqual(got['qid'], 'Q9')


    def test_title_and_description_are_capped_like_the_fetch_path(self):
        m = nf.build_material(wd(label_ja='あ' * 400, description_ja='い' * 600, description_en='x' * 600))
        self.assertEqual(len(m[0]), nf.TITLE_MAX)          # 300(features.py の title と同じ)
        self.assertEqual(len(m[1]), nf.DESCRIPTION_MAX)    # 500(features.py の description と同じ)
        d = FakeD1()
        k = d.add('https://cap.jp/', reject_reason='robots')
        go(d, {'cap.jp': wd(label_ja='あ' * 400, description_ja='い' * 600)})
        c = d.cand(k)
        self.assertEqual((len(c['title']), len(c['description'])), (nf.TITLE_MAX, nf.DESCRIPTION_MAX))


class BuildMaterial(unittest.TestCase):
    def test_source_format_and_text_head(self):
        self.assertEqual(nf.build_material(wd(qid='Q123')), ('エックス', '日本のサービス', 'エックス\n日本のサービス\nA service from Japan', 'ja', 'wikidata:Q123'))
        self.assertIsNone(nf.build_material(None))
        self.assertIsNone(nf.build_material({}))
        self.assertIsNone(nf.build_material(wd(label_ja=None, label_en=None)))   # 名前が作れなければ材料にならない
        m = nf.build_material(wd(description_ja=None, description_en=None))
        self.assertEqual((m[1], m[2]), (None, 'エックス'))                        # 説明が無くても名前だけで進める


class WikidataClient(unittest.TestCase):
    BODY = json.dumps({'results': {'bindings': [{'item': {'value': 'http://www.wikidata.org/entity/Q866'},
                                                  'url': {'value': 'https://example.jp/'}, 'label_ja': {'value': '例'}}]}}).encode()

    def client(self, responses, **kw):
        seen = []
        def get(url):
            seen.append(url)
            return responses.pop(0)
        return nf.Wikidata(http_get=get, sleep=lambda s: None, clock=lambda: 0.0, interval=0, **kw), seen

    def test_lookup_builds_query_and_parses(self):
        c, seen = self.client([(200, self.BODY)])
        got = c.lookup('example.jp', 'https://example.jp/')
        self.assertEqual(got['qid'], 'Q866')
        self.assertIn('query.wikidata.org/sparql', seen[0])
        self.assertIn('P856', seen[0])
        q = nf.build_query('example.jp')
        self.assertIn('wdt:P856', q); self.assertIn('"example.jp"', q)
        self.assertIn('label', q)   # 日英ラベル・説明を取る形であること
        self.assertIn('description', q)

    def test_status_codes(self):
        for status, exc in ((429, nf.WikidataAbort), (503, nf.WikidataAbort), (500, LookupError), (404, LookupError)):
            c, _ = self.client([(status, b'')])
            with self.assertRaises(exc, msg=str(status)):
                c.lookup('example.jp')

    def test_bad_json_is_lookup_error(self):
        c, _ = self.client([(200, b'<html>')])
        with self.assertRaises(LookupError):
            c.lookup('example.jp')

    def paged_client(self, master, seen=None):
        """偽 WDQS: クエリの LIMIT / OFFSET を解釈し、並び済みの全行(master)からそのページだけ返す。"""
        def get(url):
            if seen is not None:
                seen.append(url)
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)['query'][0]
            limit = int(re.search(r'LIMIT (\d+)', q).group(1))
            offset = int(re.search(r'OFFSET (\d+)', q).group(1))
            return 200, json.dumps({'results': {'bindings': master[offset:offset + limit]}}).encode()
        return nf.Wikidata(http_get=get, sleep=lambda s: None, clock=lambda: 0.0, interval=0)

    def test_query_is_ordered_and_paged(self):
        q = nf.build_query('example.jp')
        # 全順序は選択変数全体にかける((?item, ?url) だけでは OPTIONAL の有無で同点行が残る)
        self.assertIn('ORDER BY ?item ?url ?label_ja ?label_en ?desc_ja ?desc_en', q)
        self.assertIn('LIMIT 50 OFFSET 0', q)
        self.assertIn('LIMIT 50 OFFSET 100', nf.build_query('example.jp', 50, 100))

    def test_paging_tie_rows_crossing_boundary_are_not_lost(self):
        # 同一 (?item, ?url) でラベル/説明の有無だけが違う同点行がページ境界(50 行目)を跨ぐケース。
        # 偽 WDQS はクエリの ORDER BY の変数で並べ、同点行の並びはページごとに逆転させうるものとする
        # (全順序でない ORDER BY では WDQS の返す同点行の順序は保証されない、という前提の再現)。
        # ORDER BY が選択変数全体なら同点は完全な重複行だけになり、どの行も欠落しない。
        tie = [binding('Q999', 'https://example.jp/', label_ja='本物'),
               binding('Q999', 'https://example.jp/', label_en='Real'),
               binding('Q999', 'https://example.jp/', desc_ja='説明です'),
               binding('Q999', 'https://example.jp/', desc_en='Description')]
        master = [binding(f'Q{i + 1}', f'https://other{i}.example.jp/', label_en=f'Other {i}') for i in range(48)]
        master += tie   # 49〜52 行目: 境界を跨ぐ
        master += [binding(f'Q{2000 + i}', f'https://more{i}.example.jp/') for i in range(3)]

        def get(url):
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)['query'][0]
            limit = int(re.search(r'LIMIT (\d+)', q).group(1))
            offset = int(re.search(r'OFFSET (\d+)', q).group(1))
            order_vars = re.findall(r'\?(\w+)', re.search(r'ORDER BY (.+?) LIMIT', q).group(1))
            rows = sorted(master, key=lambda b: tuple((b.get(v) or {}).get('value', '') for v in order_vars))
            if offset:   # 同点行の並びはページごとに変わりうる: 同点グループを逆転させる
                flipped, i = [], 0
                while i < len(rows):
                    j = i
                    key = tuple((rows[j].get(v) or {}).get('value', '') for v in order_vars)
                    while j < len(rows) and tuple((rows[j].get(v) or {}).get('value', '') for v in order_vars) == key:
                        j += 1
                    flipped += rows[i:j][::-1]
                    i = j
                rows = flipped
            return 200, json.dumps({'results': {'bindings': rows[offset:offset + limit]}}).encode()

        c = nf.Wikidata(http_get=get, sleep=lambda s: None, clock=lambda: 0.0, interval=0)
        got = c.lookup('example.jp')
        self.assertEqual(got['qid'], 'Q999')
        # 境界の向こう側の同点行(desc_ja / desc_en)も含め、4 行すべての材料がそろう
        self.assertEqual((got.get('label_ja'), got.get('label_en'), got.get('description_ja'), got.get('description_en')),
                         ('本物', 'Real', '説明です', 'Description'))

    def test_paging_finds_match_beyond_the_first_page(self):
        # 先行 87 行は別ホスト(CONTAINS で拾われるが突き合わせで落ちる行)。LIMIT 50 の打ち切りでは材料ありを取りこぼす
        master = [binding(f'Q{i + 1}', f'https://other{i}.example.jp/', label_en=f'Other {i}') for i in range(87)]
        master.append(binding('Q999', 'https://example.jp/', label_ja='本物', desc_ja='説明'))
        master += [binding(f'Q{1000 + i}', f'https://more{i}.example.jp/') for i in range(20)]
        seen = []
        got = self.paged_client(master, seen).lookup('example.jp')
        self.assertEqual(got['qid'], 'Q999')
        self.assertEqual(len(seen), 3)   # 50 + 50 + 8 行の 3 ページを全部たどる

    def test_paging_boundary_neither_loses_nor_duplicates_rows(self):
        master = [binding(f'Q{i + 1}', f'https://example.jp/p{i}', label_en=f'Item {i}') for i in range(100)]
        master[99] = binding('Q100', 'https://example.jp/p99', label_ja='最後', desc_ja='境目の向こう')
        captured = {}
        orig = nf.parse_results
        def spy(data, host):
            captured['bindings'] = data['results']['bindings']
            return orig(data, host)
        nf.parse_results = spy
        try:
            got = self.paged_client(master).lookup('example.jp')
        finally:
            nf.parse_results = orig
        self.assertEqual(got['qid'], 'Q100')                       # 100 行目(境目の向こう)が漏れない
        keys = [((b['item']['value']), b['url']['value']) for b in captured['bindings']]
        self.assertEqual(len(keys), 100)
        self.assertEqual(len(set(keys)), 100)                      # 重複も無い

    def test_paging_abort_on_a_later_page_still_aborts(self):
        master = [binding(f'Q{i + 1}', f'https://other{i}.example.jp/') for i in range(60)]
        calls = [0]
        def get(url):
            calls[0] += 1
            if calls[0] == 2:
                return 429, b''
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)['query'][0]
            offset = int(re.search(r'OFFSET (\d+)', q).group(1))
            return 200, json.dumps({'results': {'bindings': master[offset:offset + 50]}}).encode()
        c = nf.Wikidata(http_get=get, sleep=lambda s: None, clock=lambda: 0.0, interval=0)
        with self.assertRaises(nf.WikidataAbort):
            c.lookup('example.jp')

    def test_paging_cap_is_a_lookup_error_not_no_material(self):
        full = json.dumps({'results': {'bindings': [binding('Q1', 'https://other.example.jp/')] * 50}}).encode()
        c, seen = self.client([(200, full)] * nf.WDQS_MAX_PAGES)
        with self.assertRaises(LookupError):   # 材料なし(None)には倒さない: 保留印を付けず次回また試せる
            c.lookup('example.jp')
        self.assertEqual(len(seen), nf.WDQS_MAX_PAGES)

    def test_interval_sleeps_between_calls(self):
        sleeps, t = [], [0.0]
        c = nf.Wikidata(http_get=lambda url: (200, self.BODY), sleep=sleeps.append, clock=lambda: t[0], interval=5.0)
        c.lookup('example.jp')
        self.assertEqual(sleeps, [])          # 1 回目の前は待たない
        t[0] = 2.0
        c.lookup('example.jp')
        self.assertEqual(sleeps, [3.0])       # 間隔 5 秒の不足分だけ待つ
        t[0] = 100.0
        c.lookup('example.jp')
        self.assertEqual(sleeps, [3.0])       # 十分たっていれば待たない


if __name__ == '__main__':
    unittest.main()

"""初回投入の残件整理レポート（#132、scripts/llm/leftovers_report.py）。ネットワーク不要・本番 D1 には接続しない。

観点表（確認項目 → 対応テスト）:
- 状態別集計の正確さ → AggregationCounts.test_state_counts_match_ledger / test_report_state_table
- verdict×confidence 別集計（pending のみ、承認/却下済みは入らない） → AggregationCounts.test_verdict_confidence_counts_only_pending
- suspect の spam_kind 別集計（suspect 以外の kind は数えない） → AggregationCounts.test_suspect_kinds_only_for_suspect
- explain() 共用の decision/reason 集計が正本と一致 → PolicySharing.test_policy_counter_matches_explain
- 壊れた categories で落ちず異常値（error/broken_categories）として数えて続行 → PolicySharing.test_broken_categories_counted_as_anomaly
- categories が正常でも解釈不能な freshness_signal_at は signal_unparseable として分けて数える（categories を先に検証）
  → PolicySharing.test_unparseable_signal_counted_separately_from_broken_categories
- frontier 行が無い pending 判定の注記（件数＋該当キー。行がある場合・plan 用の行では注記しない）
  → MissingFrontier.test_orphan_pending_is_noted_with_count_and_keys / test_no_note_when_every_pending_has_a_frontier_row
- 公的機関らしい行の抽出と信号の記録（host_suffix/host_label/word/pattern の各信号種別と優先順位）
  → PublicSignals.test_each_signal_kind / test_signal_precedence / test_plan_collects_public_rows_in_key_order
- failed の原因分類（各カテゴリへの振り分け、last_error 優先、未知は other/unknown）
  → CauseClassification.test_each_cause / test_error_takes_precedence_over_status / test_status_fallback_and_unknown
- 再取得可能の判定（試行 2/3 回の境界、バックオフ明けの境界は --now 相当で固定、next_fetch_at 無しの扱い、上限はバックオフ中より優先）
  → Retryable.test_attempts_boundary / test_backoff_boundary / test_no_next_fetch_at_is_retryable / test_exhausted_beats_backing_off
- 再試行上限の複写（RETRY_MAX_ATTEMPTS）が正本 run.py の MAX_ATTEMPTS と一致 → RetryConstantSync.test_retry_max_attempts_matches_run_py
- deferred の集計（reject_reason 別・NULL は '-'、行単位の一覧は作らず再判定しない前提と矛盾しない）
  → Deferred.test_deferred_counted_by_reason_only
- サンプル抽出（key 順・等間隔・決定的・件数が母数を超える場合・母数で割り切れない場合）
  → Sampling.test_evenly_spaced / test_sample_larger_than_population / test_remainder_population_spans_whole_population / test_deterministic_and_sample_one
- --now の検証と正規化（日付だけ・オフセット形は UTC 秒精度の正規形に直し、不正値は終了コード1）
  → NowParsing.test_bare_date_is_normalized_and_matches_run_py / test_offset_form_is_converted_to_utc / test_invalid_now_is_an_error
- 自由文字列セルのエスケープ（'|'・改行を含む spam_kind / reject_reason 等でも表が崩れない） → CellEscaping.test_free_text_cells_are_escaped_everywhere
- 台帳なし（終了コード1）・空台帳・必須テーブル/列が欠けた台帳 → LedgerErrors.test_missing_ledger / test_empty_ledger / test_missing_table / test_missing_column
- レポート出力先への書き込み（--report）と標準出力の関係（標準出力は要約のみ、本文はファイル）
  → ReportOutput.test_report_written_to_given_path_and_stdout_is_summary_only / test_report_parent_dir_is_created
- 読み取り専用であること（台帳ファイルを変更しない、副ファイルも残らない） → ReportOutput.test_main_leaves_the_ledger_untouched
- --sample 0 はエラーで終了コード1 → ReportOutput.test_sample_zero_is_an_error
"""
import collections
import hashlib
import io
import json
import sqlite3
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / 'scripts' / 'llm'))
sys.path.insert(0, str(ROOT / 'scripts' / 'pipeline'))
import approve_policy as ap
import frontier
import leftovers_report as lr

NOW = '2026-11-18T00:00:00+00:00'   # バックオフ境界の基準（--now で固定するのと同じ文字列比較）
PAST = '2026-11-17T00:00:00+00:00'
FUTURE = '2026-11-19T00:00:00+00:00'


def prow(**kw):
    """plan() に直接渡す pending 行（既定は approve/ok になる行）。"""
    base = {'key': 'example.jp', 'host': 'example.jp', 'url': 'https://example.jp/', 'title': 'たろうの部屋',
            'spam_verdict': 'pass', 'spam_kind': 'none', 'confidence': 'high',
            'description_ja': '個人の趣味サイト。', 'description_en': 'A personal hobby site.',
            'categories': json.dumps(['astronomy']), 'site_kind': 'individual', 'freshness': 'active',
            'exempt': 'none', 'freshness_signal_at': '2026-05-01', 'freshness_source': 'header'}
    base.update(kw)
    return base


def frow(**kw):
    """plan() に直接渡す failed 行（既定は再取得可能）。"""
    base = {'key': 'failed.example.jp', 'host': 'failed.example.jp', 'url': 'https://failed.example.jp/',
            'fetch_attempts': 1, 'next_fetch_at': PAST, 'last_fetched_at': PAST,
            'last_http_status': None, 'last_error': 'dns', 'robots_status': None}
    base.update(kw)
    return base


def data(pending=(), failed=(), deferred=(), states=()):
    return {'pending': list(pending), 'failed': list(failed), 'deferred': list(deferred), 'states': list(states)}


def make_ledger(path, frontier_rows=(), judgement_rows=()):
    """合成台帳を作る。frontier_rows / judgement_rows は dict（prow/frow とは別に、台帳の列名で書く）。"""
    db = frontier.connect(str(path))
    try:
        for r in frontier_rows:
            db.execute(
                "INSERT INTO frontier (key,host,url,source,discovered_at,state,fetch_attempts,next_fetch_at,"
                "last_fetched_at,last_http_status,last_error,robots_status,reject_reason,title,"
                "freshness_signal_at,freshness_source) VALUES (?,?,?,'x','t',?,?,?,?,?,?,?,?,?,?,?)",
                (r['key'], r.get('host', r['key']), r.get('url', 'https://' + r['key']), r.get('state', 'fetched'),
                 r.get('fetch_attempts', 0), r.get('next_fetch_at'), r.get('last_fetched_at'),
                 r.get('last_http_status'), r.get('last_error'), r.get('robots_status'), r.get('reject_reason'),
                 r.get('title'), r.get('freshness_signal_at'), r.get('freshness_source')))
        for r in judgement_rows:
            db.execute(
                "INSERT INTO llm_judgement (key,input_hash,origin,model,judged_at,imported_at,spam_verdict,spam_kind,"
                "spam_reason,description_ja,description_en,categories,tags,adult,site_kind,site_kind_reason,site_scope,"
                "confidence,review_state,freshness,exempt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (r['key'], 'h' + r['key'], 'judge', 'm', 't', 't', r.get('spam_verdict', 'pass'),
                 r.get('spam_kind', 'none'), 'r', r.get('description_ja', '説明。'), r.get('description_en', 'Desc.'),
                 r.get('categories', json.dumps(['astronomy'])), '[]', 'no', r.get('site_kind', 'individual'),
                 'r', 'standalone', r.get('confidence', 'high'), r.get('review_state', 'pending'),
                 r.get('freshness', 'active'), r.get('exempt', 'none')))
        db.commit()
    finally:
        db.close()


def pending_pair(key, **kw):
    """frontier 行 + pending 判定の組（title / freshness は frontier 側に置く: load() の JOIN 元）。"""
    f = {'key': key, 'title': kw.pop('title', 'サイト'), 'freshness_signal_at': kw.pop('freshness_signal_at', '2026-05-01'),
         'freshness_source': kw.pop('freshness_source', 'header')}
    return f, dict(key=key, **kw)


class AggregationCounts(unittest.TestCase):
    """状態別・verdict×confidence 別・suspect 種別別の集計の正確さ（合成台帳 → load() → plan()）。"""

    def ledger(self, td, frontier_rows, judgement_rows):
        db_path = Path(td) / 'ledger.sqlite'
        make_ledger(db_path, frontier_rows, judgement_rows)
        return lr.load(str(db_path))

    def test_state_counts_match_ledger(self):
        with tempfile.TemporaryDirectory() as td:
            d = self.ledger(td,
                            [{'key': 'a.jp', 'state': 'candidate'}, {'key': 'b.jp', 'state': 'candidate'},
                             {'key': 'c.jp', 'state': 'failed'}, {'key': 'd.jp', 'state': 'deferred'},
                             {'key': 'e.jp', 'state': 'queued'}], [])
            self.assertEqual(dict(d['states']), {'candidate': 2, 'failed': 1, 'deferred': 1, 'queued': 1})
            report = lr.build_report(d, lr.plan(d, NOW), NOW, 'ledger.sqlite')
            for line in ('| candidate | 2 |', '| failed | 1 |', '| deferred | 1 |', '| queued | 1 |'):
                self.assertIn(line, report)

    def test_verdict_confidence_counts_only_pending(self):
        pairs = [pending_pair('p1.jp'), pending_pair('p2.jp'),
                 pending_pair('p3.jp', confidence='medium'),
                 pending_pair('s1.jp', spam_verdict='suspect', spam_kind='spam'),
                 pending_pair('done.jp', review_state='approved'),
                 pending_pair('no.jp', review_state='rejected')]
        with tempfile.TemporaryDirectory() as td:
            d = self.ledger(td, [f for f, _ in pairs], [j for _, j in pairs])
            self.assertEqual([r['key'] for r in d['pending']], ['p1.jp', 'p2.jp', 'p3.jp', 's1.jp'])   # key 順・pending のみ
            p = lr.plan(d, NOW)
            self.assertEqual(dict(p['by_verdict_conf']),
                             {('pass', 'high'): 2, ('pass', 'medium'): 1, ('suspect', 'high'): 1})
            report = lr.build_report(d, p, NOW, 'ledger.sqlite')
            self.assertIn("## pending（review_state='pending'）: 4 件", report)
            self.assertIn('| pass | high | 2 |', report)
            self.assertIn('| suspect | high | 1 |', report)

    def test_suspect_kinds_only_for_suspect(self):
        pairs = [pending_pair('spam.jp', spam_verdict='suspect', spam_kind='spam'),
                 pending_pair('park.jp', spam_verdict='suspect', spam_kind='parking'),
                 pending_pair('spam2.jp', spam_verdict='suspect', spam_kind='spam'),
                 pending_pair('pass.jp', spam_verdict='pass', spam_kind='spam')]   # verdict が pass なら kind は数えない
        with tempfile.TemporaryDirectory() as td:
            d = self.ledger(td, [f for f, _ in pairs], [j for _, j in pairs])
            p = lr.plan(d, NOW)
            self.assertEqual(dict(p['suspect_kinds']), {'spam': 2, 'parking': 1})
            report = lr.build_report(d, p, NOW, 'ledger.sqlite')
            self.assertIn('| spam | 2 |', report)
            self.assertIn('| parking | 1 |', report)


class PolicySharing(unittest.TestCase):
    """decision/reason 集計は approve_policy.explain() の共用であり、壊れた categories は異常値として数える。"""

    ROWS = [prow(key='ok.jp'),
            prow(key='spam.jp', spam_verdict='suspect', spam_kind='spam'),
            prow(key='parking.jp', spam_verdict='suspect', spam_kind='parking'),
            prow(key='old-verdict.jp', spam_verdict='deferred'),
            prow(key='nodesc.jp', description_en=None),
            prow(key='nocat.jp', categories='[]'),
            prow(key='stale.jp', freshness='stale', freshness_signal_at='2019-01-01')]

    def test_policy_counter_matches_explain(self):
        p = lr.plan(data(pending=self.ROWS), NOW)
        expected = collections.Counter(ap.explain(r) for r in self.ROWS)
        self.assertEqual(p['policy'], expected)
        self.assertEqual(dict(p['policy']),
                         {('approve', 'ok'): 1, ('hold', 'suspect_spam'): 1, ('hold', 'suspect_parking'): 1,
                          ('hold', 'not_pass'): 1, ('hold', 'no_description'): 1, ('hold', 'no_valid_category'): 1,
                          ('reject_stale', 'stale_individual'): 1})
        self.assertEqual(sum(p['policy'].values()), len(self.ROWS))

    def test_unparseable_signal_counted_separately_from_broken_categories(self):
        # categories が正常でも、stale 規則が届く行の freshness_signal_at が日付として解釈不能なら
        # broken_categories ではなく signal_unparseable（recheck_stale.py の分け方と同じ）
        stale_bad = prow(key='stale-bad.jp', freshness='stale', freshness_signal_at='not-a-date')
        both_bad = prow(key='both-bad.jp', freshness='stale', freshness_signal_at='not-a-date', categories='[broken')
        not_reached = prow(key='active-bad.jp', freshness='active', freshness_signal_at='not-a-date')   # stale 規則が届かない行は解釈されない
        rows = self.ROWS + [stale_bad, both_bad, not_reached]
        p = lr.plan(data(pending=rows), NOW)   # 例外で全体が落ちないこと
        self.assertEqual(p['policy'][('error', 'signal_unparseable')], 1)
        self.assertEqual(p['policy'][('error', 'broken_categories')], 1)   # categories を先に見るので両方壊れた行はこちら
        self.assertEqual(p['policy'][('approve', 'ok')], 2)   # ok.jp と、解釈不能な日付を持っても規則が届かない行
        self.assertEqual(sum(p['policy'].values()), len(rows))
        report = lr.build_report(data(pending=rows), p, NOW, 'ledger.sqlite')
        self.assertIn('| error | signal_unparseable | 1 |', report)
        self.assertIn('| error | broken_categories | 1 |', report)

    def test_broken_categories_counted_as_anomaly(self):
        rows = self.ROWS + [prow(key='broken.jp', categories='[broken'),
                            prow(key='number.jp', categories='123')]
        p = lr.plan(data(pending=rows), NOW)   # 例外で全体が落ちないこと
        self.assertEqual(p['policy'][('error', 'broken_categories')], 2)
        self.assertEqual(sum(p['policy'].values()), len(rows))
        report = lr.build_report(data(pending=rows), p, NOW, 'ledger.sqlite')
        self.assertIn('| error | broken_categories | 2 |', report)


class MissingFrontier(unittest.TestCase):
    """frontier 行が無い pending 判定（LEFT JOIN で title/URL が空）は、件数突き合わせの契機としてレポートに注記する。"""

    def test_orphan_pending_is_noted_with_count_and_keys(self):
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / 'ledger.sqlite'
            f, j = pending_pair('ok.jp')
            make_ledger(db_path, [f], [j, {'key': 'orphan.jp'}])   # orphan.jp は frontier 行が無い判定だけ
            d = lr.load(str(db_path))
            self.assertEqual([r['key'] for r in d['pending']], ['ok.jp', 'orphan.jp'])
            p = lr.plan(d, NOW)
            self.assertEqual(p['missing_frontier'], ['orphan.jp'])
            report = lr.build_report(d, p, NOW, 'ledger.sqlite')
            self.assertIn('frontier 行が無い pending 判定が 1 件ある', report)
            self.assertIn('orphan.jp', report.split('frontier 行が無い')[1].split('\n')[0])

    def test_no_note_when_every_pending_has_a_frontier_row(self):
        rows = [prow(key='a.jp'), prow(key='b.jp', frontier_state='candidate')]
        p = lr.plan(data(pending=rows), NOW)
        self.assertEqual(p['missing_frontier'], [])   # frontier 行がある行と、frontier_state キーが無い plan 用の行は数えない
        report = lr.build_report(data(pending=rows), p, NOW, 'ledger.sqlite')
        self.assertNotIn('frontier 行が無い', report)


class PublicSignals(unittest.TestCase):
    """public_looking() 共用の抽出と、当たった信号（host_suffix/host_label/word/pattern）の記録。"""

    def test_each_signal_kind(self):
        cases = [
            ({'key': 'example.lg.jp'}, 'host_suffix:.lg.jp'),
            ({'key': 'www.moj.go.jp'}, 'host_suffix:.go.jp'),   # 先頭 www. は落として判定する
            ({'key': 'school.ed.jp'}, 'host_suffix:.ed.jp'),
            ({'key': 'example.gov'}, 'host_suffix:.gov'),
            ({'key': 'example.pref.jp'}, 'host_suffix:.pref.jp'),
            ({'key': 'city.example.jp'}, 'host_label:city'),
            ({'key': 'town.example.jp'}, 'host_label:town'),
            ({'key': 'pref.example.jp'}, 'host_label:pref'),
            ({'key': 'plain.example.jp', 'title': '市立図書館のサイト'}, 'word:市立'),
            ({'key': 'plain.example.jp', 'title': '', 'description_ja': '町役場の案内。'}, 'word:役場'),   # PUBLIC_WORDS の並び順で先に当たる語
            ({'key': 'plain.example.jp', 'title': '市が運営する施設のサイト'}, 'pattern:' + ap.PUBLIC_PATTERNS[0].pattern),
            ({'key': 'plain.example.jp', 'title': '移住支援のサイト'}, 'pattern:' + ap.PUBLIC_PATTERNS[2].pattern),
        ]
        for kw, expected in cases:
            r = prow(**kw)
            self.assertTrue(ap.public_looking(r), kw)
            self.assertEqual(lr.public_reason(r), expected, kw)

    def test_no_signal_means_not_public(self):
        r = prow(key='plain.example.jp')
        self.assertFalse(ap.public_looking(r))
        self.assertEqual(lr.public_reason(r), '')

    def test_signal_precedence(self):
        # 接尾辞 > ホストラベル > 語 > 型（public_reason の記録順が public_looking の判定順と一致する）
        self.assertEqual(lr.public_reason(prow(key='city.lg.jp', title='市立図書館')), 'host_suffix:.lg.jp')
        self.assertEqual(lr.public_reason(prow(key='city.example.jp', title='市立図書館')), 'host_label:city')
        self.assertEqual(lr.public_reason(prow(key='plain.example.jp', title='市立で市が運営するサイト')), 'word:市立')

    def test_plan_collects_public_rows_in_key_order(self):
        rows = [prow(key='city.b.example.jp'), prow(key='a.lg.jp'), prow(key='c-plain.example.jp')]
        p = lr.plan(data(pending=rows), NOW)
        self.assertEqual([r['key'] for r in p['public_rows']], ['city.b.example.jp', 'a.lg.jp'])
        self.assertEqual([r['public_reason'] for r in p['public_rows']], ['host_label:city', 'host_suffix:.lg.jp'])
        report = lr.build_report(data(pending=rows), p, NOW, 'ledger.sqlite')
        self.assertIn('## 公的機関らしい pending: 2 件', report)
        self.assertIn('| 出典1 | 出典2 | 到達確認 |', report)   # 裏取りの記録列（空欄）が付く
        self.assertNotIn('c-plain.example.jp', report.split('## 公的機関らしい')[1].split('## failed')[0])


class CauseClassification(unittest.TestCase):
    """failed の原因分類: last_error が優先、解釈できないものは other、記録が無ければ status フォールバック / unknown。"""

    def test_each_cause(self):
        cases = [('dns', 'dns'), ('connect', 'connect'), ('robots_unavailable', 'robots_unavailable'),
                 ('protocol', 'protocol'), ('too_many_redirects', 'too_many_redirects'), ('no_response', 'no_response'),
                 ('http_500', 'http_5xx'), ('http_503', 'http_5xx'), ('http_429', 'http_5xx'),
                 ('http_404', 'http_other'), ('http_301', 'http_other'), ('http_abc', 'http_other'), ('http_', 'http_other'),
                 ('exception: boom', 'exception'), ('exception_timeout', 'exception'),
                 ('something unexpected', 'other'), (' dns ', 'dns')]
        for err, expected in cases:
            self.assertEqual(lr.cause_of({'last_error': err, 'last_http_status': None}), expected, err)
        # CAUSES の全カテゴリ（unknown を除く）が上のケースで到達可能であること
        self.assertEqual({lr.CAUSES[i][0] for i in range(len(lr.CAUSES))} - {'unknown'},
                         {expected for _, expected in cases})

    def test_error_takes_precedence_over_status(self):
        self.assertEqual(lr.cause_of({'last_error': 'dns', 'last_http_status': 500}), 'dns')
        self.assertEqual(lr.cause_of({'last_error': 'http_404', 'last_http_status': 500}), 'http_other')

    def test_status_fallback_and_unknown(self):
        for status, expected in [(500, 'http_5xx'), (503, 'http_5xx'), (429, 'http_5xx'), (404, 'http_other'), (200, 'http_other')]:
            for err in (None, '', '   '):
                self.assertEqual(lr.cause_of({'last_error': err, 'last_http_status': status}), expected, (err, status))
        self.assertEqual(lr.cause_of({'last_error': None, 'last_http_status': None}), 'unknown')
        self.assertEqual(lr.cause_of({'last_error': '', 'last_http_status': None}), 'unknown')

    def test_causes_counted_in_plan_and_report(self):
        failed = [frow(key='a.jp', last_error='dns'), frow(key='b.jp', last_error='http_500'),
                  frow(key='c.jp', last_error='http_500'), frow(key='d.jp', last_error=None, last_http_status=None)]
        p = lr.plan(data(failed=failed), NOW)
        self.assertEqual(dict(p['causes']), {'dns': 1, 'http_5xx': 2, 'unknown': 1})
        report = lr.build_report(data(failed=failed), p, NOW, 'ledger.sqlite')
        self.assertIn('## failed（frontier.state=\'failed\'）: 4 件', report)
        self.assertIn('| DNS（名前解決できない）（dns） | 1 |', report)
        self.assertIn('（http_5xx） | 2 |', report)
        self.assertIn('（unknown） | 1 |', report)
        self.assertNotIn('（connect）', report)   # 0 件の原因は表に出ない


class Retryable(unittest.TestCase):
    """再取得可能の判定: run.py fetch の選択（試行 < 3 かつ next_fetch_at が基準時刻以下）との一致。"""

    def split(self, rows):
        p = lr.plan(data(failed=rows), NOW)
        return [r['key'] for r in p['retryable']], p['backing_off'], p['exhausted']

    def test_attempts_boundary(self):
        keys, off, exh = self.split([frow(key='two.jp', fetch_attempts=2), frow(key='three.jp', fetch_attempts=3),
                                     frow(key='nine.jp', fetch_attempts=9)])
        self.assertEqual(keys, ['two.jp'])   # 2 回は再取得可能、3 回（上限）からは拾わない
        self.assertEqual((off, exh), (0, 2))

    def test_backoff_boundary(self):
        keys, off, exh = self.split([frow(key='past.jp', next_fetch_at=PAST),
                                     frow(key='exact.jp', next_fetch_at=NOW),   # ちょうど基準時刻は「明けた」側
                                     frow(key='future.jp', next_fetch_at=FUTURE)])
        self.assertEqual(keys, ['past.jp', 'exact.jp'])
        self.assertEqual((off, exh), (1, 0))

    def test_no_next_fetch_at_is_retryable(self):
        keys, off, exh = self.split([frow(key='none.jp', next_fetch_at=None), frow(key='empty.jp', next_fetch_at=''),
                                     frow(key='zero.jp', fetch_attempts=None, next_fetch_at=None)])
        self.assertEqual(keys, ['none.jp', 'empty.jp', 'zero.jp'])
        self.assertEqual((off, exh), (0, 0))

    def test_exhausted_beats_backing_off(self):
        # 試行上限の行は、バックオフ中でも「上限」側に数える（run.py はどちらにせよ拾わない）
        keys, off, exh = self.split([frow(key='max-future.jp', fetch_attempts=3, next_fetch_at=FUTURE)])
        self.assertEqual((keys, off, exh), ([], 0, 1))

    def test_retryable_rows_carry_their_cause(self):
        row = frow(key='a.jp', url='https://a.jp/', last_error='http_503')
        p = lr.plan(data(failed=[row]), NOW)
        self.assertEqual([(r['key'], r['cause']) for r in p['retryable']], [('a.jp', 'http_5xx')])
        report = lr.build_report(data(failed=[row]), p, NOW, 'ledger.sqlite')
        self.assertIn('再取得可能（試行 3 回未満でバックオフ明け）: 1 件', report)
        self.assertIn('| a.jp | https://a.jp/ | http_5xx | 1 |', report)


class RetryConstantSync(unittest.TestCase):
    """RETRY_MAX_ATTEMPTS は run.py の MAX_ATTEMPTS の複写なので、正本と一致することを機械的に担保する。"""

    def test_retry_max_attempts_matches_run_py(self):
        import run as pipeline_run   # scripts/pipeline/run.py（正本）
        self.assertEqual(lr.RETRY_MAX_ATTEMPTS, pipeline_run.MAX_ATTEMPTS)


class Deferred(unittest.TestCase):
    """deferred は reject_reason 別の件数だけ。再判定しない前提なので行単位の一覧は作らない。"""

    def test_deferred_counted_by_reason_only(self):
        rows = [{'key': 'd1.jp', 'state': 'deferred', 'reject_reason': 'shared_service'},
                {'key': 'd2.jp', 'state': 'deferred', 'reject_reason': 'shared_service'},
                {'key': 'd3.jp', 'state': 'deferred', 'reject_reason': 'duplicate'},
                {'key': 'd4.jp', 'state': 'deferred', 'reject_reason': None}]
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / 'ledger.sqlite'
            make_ledger(db_path, rows, [])
            d = lr.load(str(db_path))
            self.assertEqual(d['deferred'], [('shared_service', 2), ('-', 1), ('duplicate', 1)])   # NULL 理由は '-'
            p = lr.plan(d, NOW)
            self.assertNotIn('deferred', p)   # plan は deferred を行単位に展開しない（集計は load の GROUP BY だけ）
            report = lr.build_report(d, p, NOW, 'ledger.sqlite')
            self.assertIn("## deferred（frontier.state='deferred'）: 4 件", report)
            self.assertIn('再判定しない', report)
            self.assertIn('| shared_service | 2 |', report)
            self.assertIn('| - | 1 |', report)
            section = report.split("## deferred")[1].split('## サンプル')[0]
            for r in rows:
                self.assertNotIn(r['key'], section)   # deferred の行キーはレポートのどこにも一覧化されない


class Sampling(unittest.TestCase):
    """サンプル抽出: key 順（load の並び）の等間隔・決定的。score 順は使わない。"""

    def keys(self, n, sample=20):
        rows = [prow(key=f'k{i:03d}.jp') for i in range(n)]
        return [r['key'] for r in lr.plan(data(pending=rows), NOW, sample)['sample_rows']]

    def test_evenly_spaced(self):
        # 100 件・20 枠: round(i * 99 / 19) で先頭 k000 から末尾 k099 まで全体に行き渡る
        idx = [0, 5, 10, 16, 21, 26, 31, 36, 42, 47, 52, 57, 63, 68, 73, 78, 83, 89, 94, 99]
        self.assertEqual(self.keys(100, 20), [f'k{i:03d}.jp' for i in idx])

    def test_sample_larger_than_population(self):
        self.assertEqual(self.keys(5, 20), [f'k{i:03d}.jp' for i in range(5)])   # 母数を超えても全件・重複なし
        self.assertEqual(self.keys(20, 20), [f'k{i:03d}.jp' for i in range(20)])

    def test_remainder_population_spans_whole_population(self):
        # 割り切れない母数でも末尾が系統的に落ちないこと（旧方式 step=len//sample の切り捨てでは
        # 88 件・20 枠で末尾 11 件、30 枠では末尾約 1/3 が原理的に選ばれなかった）
        for n, sample in ((88, 20), (88, 30), (41, 20), (39, 20)):
            got = self.keys(n, sample)
            self.assertEqual(len(got), sample, (n, sample))
            self.assertEqual(len(set(got)), sample, (n, sample))   # 重複なし
            self.assertEqual(got[0], 'k000.jp', (n, sample))        # 先頭が選ばれる
            self.assertEqual(got[-1], f'k{n - 1:03d}.jp', (n, sample))   # 末尾が選ばれる
            idx = [int(k[1:4]) for k in got]
            self.assertTrue(any(n // 3 <= i < 2 * n // 3 for i in idx), (n, sample, idx))   # 中間帯も選ばれる
            self.assertEqual(idx, sorted(idx), (n, sample))   # key 順のまま

    def test_deterministic_and_sample_one(self):
        self.assertEqual(self.keys(50, 7), self.keys(50, 7))
        self.assertEqual(self.keys(50, 1), ['k000.jp'])
        self.assertEqual(lr.plan(data(), NOW, 20)['sample_rows'], [])   # pending が無ければ空

    def test_sample_table_has_blank_record_columns(self):
        rows = [prow(key='a.jp'), prow(key='b.jp')]
        p = lr.plan(data(pending=rows), NOW, 20)
        report = lr.build_report(data(pending=rows), p, NOW, 'ledger.sqlite')
        self.assertIn('## サンプル確認の記録（pending から等間隔で 2 件）', report)
        self.assertIn('| 判定 | メモ |', report)
        line = [ln for ln in report.splitlines() if ln.startswith('| a.jp |')][0]
        self.assertTrue(line.endswith('|  |  |'))   # 判定・メモは空欄（人が記入する）


class NowParsing(unittest.TestCase):
    """--now は fromisoformat で検証し、正規形（UTC・秒精度）に直してから文字列比較する（recheck_stale.py の --today と同じ流儀）。"""

    def run_main(self, td, now_arg, next_fetch_at='2026-12-05T00:00:00+00:00'):
        td = Path(td)
        db_path = td / 'ledger.sqlite'
        make_ledger(db_path, [{'key': 'fail.jp', 'state': 'failed', 'fetch_attempts': 1,
                               'next_fetch_at': next_fetch_at, 'last_error': 'dns'}], [])
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            rc = lr.main(['--db', str(db_path), '--now', now_arg, '--report', str(td / 'r.md')])
        return rc, out.getvalue(), err.getvalue(), td

    def test_bare_date_is_normalized_and_matches_run_py(self):
        # next_fetch_at が 2026-12-05T00:00:00+00:00 の行に --now 2026-12-05（日付だけ）を渡しても
        # 「バックオフ中」にならない（正規化後はちょうど基準時刻＝明けた側。run.py の next_fetch_at<=now と一致）
        with tempfile.TemporaryDirectory() as td:
            rc, out, _, td = self.run_main(td, '2026-12-05')
            self.assertEqual(rc, 0)
            self.assertIn('retryable=1', out)
            self.assertIn('実行時刻: 2026-12-05T00:00:00+00:00', (td / 'r.md').read_text(encoding='utf-8'))

    def test_offset_form_is_converted_to_utc(self):
        with tempfile.TemporaryDirectory() as td:
            rc, out, _, td = self.run_main(td, '2026-12-05T09:00:00+09:00')
            self.assertEqual(rc, 0)
            self.assertIn('retryable=1', out)
            self.assertIn('実行時刻: 2026-12-05T00:00:00+00:00', (td / 'r.md').read_text(encoding='utf-8'))

    def test_invalid_now_is_an_error(self):
        for bad in ('not-a-date', '2026-13-40', '2026-12-05 25:00'):
            with tempfile.TemporaryDirectory() as td:
                rc, _, err, td = self.run_main(td, bad)
                self.assertEqual(rc, 1, bad)
                self.assertIn('invalid --now', err)
                self.assertFalse((td / 'r.md').exists())


class CellEscaping(unittest.TestCase):
    """自由文字列のセルは全て _cell() を通す: '|' や改行を含む値でも表が崩れない。"""

    def test_free_text_cells_are_escaped_everywhere(self):
        rows = [prow(key='a.jp', spam_verdict='suspect', spam_kind='sp|am\nkind', confidence='hi|gh')]
        d = data(pending=rows, deferred=[('bad|reason\nx', 3)])
        report = lr.build_report(d, lr.plan(d, NOW), NOW, 'ledger.sqlite')
        self.assertIn('| sp\\|am kind | 1 |', report)          # suspect 種別表
        p2 = lr.plan(d, NOW)
        p2['policy'] = collections.Counter({('hold', 'bad|why\nx'): 1})
        self.assertIn('| hold | bad\\|why x | 1 |', lr.build_report(d, p2, NOW, 'ledger.sqlite'))   # ポリシー内訳の reason
        self.assertIn('| bad\\|reason x | 3 |', report)        # deferred の reject_reason
        sample_line = [ln for ln in report.splitlines() if ln.startswith('| a.jp |')][0]
        self.assertIn('| suspect | sp\\|am kind | hi\\|gh |', sample_line)   # サンプル表の verdict 以外の自由文字列
        for ln in report.splitlines():
            if ln.startswith('|'):
                self.assertNotIn('sp|am', ln.replace('\\|', ''), ln)   # エスケープされていない '|' が残らない


class LedgerErrors(unittest.TestCase):
    """台帳なし・空台帳・必須テーブル/列が欠けた台帳での振る舞い。"""

    def run_main(self, args):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            rc = lr.main(args)
        return rc, out.getvalue(), err.getvalue()

    def test_missing_ledger(self):
        with tempfile.TemporaryDirectory() as td:
            missing = str(Path(td) / 'no-such.sqlite')
            rc, _, err = self.run_main(['--db', missing, '--report', str(Path(td) / 'r.md')])
            self.assertEqual(rc, 1)
            self.assertIn('no ledger at', err)
            self.assertIn(missing, err)
            self.assertEqual(list(Path(td).iterdir()), [])   # レポートは作らない

    def test_empty_ledger(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            db_path = td / 'ledger.sqlite'
            frontier.connect(str(db_path)).close()
            rc, out, _ = self.run_main(['--db', str(db_path), '--now', NOW, '--report', str(td / 'r.md')])
            self.assertEqual(rc, 0)
            self.assertIn('pending=0 public_looking=0 failed=0 retryable=0 deferred=0', out)
            report = (td / 'r.md').read_text(encoding='utf-8')
            self.assertIn("## pending（review_state='pending'）: 0 件", report)
            self.assertIn('該当は無い。', report)          # 公的機関らしい行なし
            self.assertIn('再取得可能な行は無い。', report)
            self.assertIn('| （deferred は無い） | 0 |', report)
            self.assertIn('pending は無い。', report)      # サンプルなし

    def test_missing_table(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            db_path = td / 'ledger.sqlite'
            con = sqlite3.connect(str(db_path))
            con.execute("CREATE TABLE unrelated (x TEXT)")
            con.commit(); con.close()
            rc, _, err = self.run_main(['--db', str(db_path), '--report', str(td / 'r.md')])
            self.assertEqual(rc, 1)
            self.assertIn('cannot read leftover rows', err)
            self.assertFalse((td / 'r.md').exists())

    def test_missing_column(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            db_path = td / 'ledger.sqlite'
            con = sqlite3.connect(str(db_path))
            con.executescript("CREATE TABLE llm_judgement (key TEXT, review_state TEXT);"
                              "CREATE TABLE frontier (key TEXT, state TEXT);")
            con.commit(); con.close()
            rc, _, err = self.run_main(['--db', str(db_path), '--report', str(td / 'r.md')])
            self.assertEqual(rc, 1)
            self.assertIn('cannot read leftover rows', err)
            self.assertFalse((td / 'r.md').exists())


class ReportOutput(unittest.TestCase):
    """--report への書き込みと標準出力の関係、および台帳の読み取り専用性。"""

    def build_ledger(self, td):
        db_path = Path(td) / 'ledger.sqlite'
        f, j = pending_pair('ok.jp', title='個人サイト')
        make_ledger(db_path,
                    [f, {'key': 'fail.jp', 'state': 'failed', 'fetch_attempts': 1, 'next_fetch_at': PAST,
                         'last_error': 'dns'}],
                    [j])
        return db_path

    def test_report_written_to_given_path_and_stdout_is_summary_only(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            db_path = self.build_ledger(td)
            report_path = td / 'out.md'
            out = io.StringIO()
            with redirect_stdout(out):
                rc = lr.main(['--db', str(db_path), '--now', NOW, '--report', str(report_path)])
            self.assertEqual(rc, 0)
            stdout = out.getvalue()
            self.assertIn('pending=1 public_looking=0 failed=1 retryable=1 deferred=0', stdout)
            self.assertIn('failed dns: 1', stdout)
            self.assertIn(f'-> {report_path}', stdout)
            self.assertNotIn('# 初回投入の残件整理', stdout)   # レポート本文は標準出力に出さない
            text = report_path.read_text(encoding='utf-8')
            self.assertTrue(text.startswith('# 初回投入の残件整理（#132）'))
            self.assertIn(f'実行時刻: {NOW}', text)   # --now がバックオフ判定の基準として記録される
            expected = lr.build_report(lr.load(str(db_path)), lr.plan(lr.load(str(db_path)), NOW, 20), NOW, str(db_path), 20)
            self.assertEqual(text, expected)

    def test_report_parent_dir_is_created(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            db_path = self.build_ledger(td)
            report_path = td / 'deep' / 'nested' / 'report.md'
            with redirect_stdout(io.StringIO()):
                rc = lr.main(['--db', str(db_path), '--now', NOW, '--report', str(report_path)])
            self.assertEqual(rc, 0)
            self.assertTrue(report_path.exists())

    def test_sample_zero_is_an_error(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            db_path = self.build_ledger(td)
            err = io.StringIO()
            with redirect_stderr(err), redirect_stdout(io.StringIO()):
                rc = lr.main(['--db', str(db_path), '--sample', '0', '--report', str(td / 'r.md')])
            self.assertEqual(rc, 1)
            self.assertIn('--sample must be >= 1', err.getvalue())
            self.assertFalse((td / 'r.md').exists())

    def test_main_leaves_the_ledger_untouched(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            db_path = self.build_ledger(td)
            before = hashlib.sha256(db_path.read_bytes()).hexdigest()
            with redirect_stdout(io.StringIO()):
                rc = lr.main(['--db', str(db_path), '--now', NOW, '--report', str(td / 'r.md')])
            self.assertEqual(rc, 0)
            self.assertEqual(hashlib.sha256(db_path.read_bytes()).hexdigest(), before)
            # 読み取りで WAL / ジャーナル等の副ファイルも残らない
            self.assertEqual(sorted(p.name for p in td.iterdir()), ['ledger.sqlite', 'r.md'])


if __name__ == '__main__':
    unittest.main()

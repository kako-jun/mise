"""Stage batch plumbing (#284): scripts/enrich/batch_stage.py (Message Batches: submit -> pending -> collect).

Fake D1 (in-memory SQLite, the repo's REAL migrations 0038 + 0044) + a fake batch transport
(submit / status / results, the injectable seam of batch_stage). Never calls the real API or Cloudflare.

観点表 (Issue #284 手順7 + 設計要点から導いた境界 -> 対応テスト)
  送信:                test_submit_then_pending_while_in_progress / test_submit_and_collect_in_one_call_when_already_ended
  回収:                test_collect_succeeded_settles_at_half_price
  順不同:              test_results_are_matched_by_custom_id_out_of_order
  一部失敗:            test_errored_result_releases_reservation_and_marks_failed /
                       test_other_results_in_the_list_do_not_settle_mine /
                       test_ended_without_my_result_stays_pending_and_reserved
  期限切れ:            test_expired_result_releases_and_resubmits_in_the_same_call /
                       test_canceled_result_releases_and_resubmits_in_the_same_call /
                       test_stuck_submitted_batch_is_expired_and_resubmitted_after_25h /
                       test_batch_younger_than_25h_is_not_expired /
                       test_new_submit_returning_expired_is_pending_not_the_internal_marker /
                       test_new_submit_returning_canceled_is_pending_not_the_internal_marker
                       (新規送信の初回 poll で expired / canceled が返っても内部マーカーは漏れず pending)
  二重送信なし:        test_second_call_while_pending_does_not_resubmit /
                       test_collected_result_is_reused_without_resubmit_or_recharge /
                       test_params_hash_is_order_insensitive_and_param_sensitive
  予算の予約/確定:     test_submit_then_pending_while_in_progress (半額見積りを mode='batch' で予約) /
                       test_collect_succeeded_settles_at_half_price (実費は usage_cost(batch=True)) /
                       test_budget_exceeded_at_reserve_submits_nothing
  上限:                test_open_batch_limit_blocks_a_new_submit / test_open_batch_limit_counts_distinct_batches /
                       test_submits_per_run_limit_blocks_a_new_submit
  settle 失敗の再試行: test_settle_failure_keeps_the_row_submitted_and_the_next_run_collects_without_resubmitting
  submit_unknown:      test_submit_unknown_keeps_row_and_reservation_and_never_resubmits /
                       test_submit_unknown_expires_after_25h_and_resubmits
  API の明示拒否:      test_submit_refused_releases_the_reservation_and_raises_batch_refused
  status/results 失敗: test_status_error_stays_pending_and_submitted / test_results_error_stays_pending_and_submitted
  stale reserve 除外:  test_stale_reserves_exclude_open_batches / test_stale_reserves_without_the_batches_table_fall_back
  migration 0044:      test_migration_0044_applies_to_an_empty_db_and_is_idempotent
  段との配線:          test_judge_stage_call_uses_the_batch_path_when_batch_api_is_set
  (1巡目対応で追加した観点)
  chunk ずれ:          test_changed_chunk_does_not_resend_a_row_already_in_an_open_batch /
                       test_open_row_of_another_stage_with_the_same_keys_does_not_block
  孤児の掃除(sweep):   test_orphan_open_row_is_swept_by_an_unrelated_call_after_25h /
                       test_sweep_frees_the_open_batch_cap_so_the_stage_cannot_jam /
                       test_sweep_leaves_young_open_rows_alone
  fresh / superseded:  test_fresh_call_supersedes_the_collected_answer_and_submits_anew /
                       test_normal_call_after_a_supersede_reuses_the_new_answer /
                       test_fresh_call_never_supersedes_an_open_row /
                       test_deliberate_ask_retry_gets_a_new_answer_on_the_batch_path
  run 単位の送信上限:  test_submits_per_run_counts_all_sessions_of_the_run
  submit 直後の落下:   test_crash_between_submit_success_and_id_update_leaves_submit_unknown
  APIキー未設定:       test_missing_api_key_is_not_reported_as_an_api_refusal
  25時間の境界:        test_expiry_boundary_is_strictly_older_than_25h
  前提チェックの範囲:  test_preflight_skips_the_batches_check_on_the_sync_path /
                       test_preflight_refuses_a_batch_run_without_llm_batches /
                       test_stale_reserves_reraises_errors_that_are_not_a_missing_table
  未知の result type:  test_unknown_result_type_releases_nothing_and_stays_pending
  errored 後の再送:    test_errored_row_can_be_resubmitted_with_the_same_params
  APIエラー(SystemExit): test_status_api_error_stays_pending_and_submitted / test_results_api_error_stays_pending_and_submitted
  段との配線(合議/是正): test_deliberate_cats_batch_pending_gives_the_claim_back /
                       test_deliberate_describe_after_approve_batch_pending /
                       test_requalify_batch_pending_counts_no_attempt
  (2巡目対応で追加した観点)
  chunk ずれ・位置対応: test_changed_chunk_collects_the_old_batch_but_never_hands_its_answer_to_the_new_chunk /
                       test_reordered_chunk_does_not_receive_the_old_batch_answer /
                       test_same_keys_in_the_same_order_do_collect_the_old_batch_answer /
                       test_shifted_chunk_waits_and_is_then_judged_on_its_own_answer (段レベル: run_stage 経由)
  判定段の fresh 再試行: test_run_stage_retry_with_unchanged_params_gets_a_new_answer /
                       test_run_stage_retry_is_bounded_to_one_fresh_retry /
                       test_describe_row_retry_gets_a_new_answer
  停止理由の接頭辞:    test_judge_stage_stop_reason_for_a_missing_key_is_not_api_refused /
                       test_deliberate_stage_stop_reason_for_a_missing_key_is_not_api_refused
"""
import json
import os
import re
import sqlite3
import sys
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / 'scripts' / 'enrich'))
sys.path.insert(0, str(ROOT / 'scripts'))
import batch_stage as bs  # noqa: E402
import deliberate_stage as ds  # noqa: E402
import judge  # noqa: E402
import judge_stage as js  # noqa: E402
import enrich_online as eo  # noqa: E402

MODEL = judge.MODELS['haiku']
USAGE = {'input_tokens': 1000, 'output_tokens': 200}
WORST = 0.01


class FakeD1:
    """client.query over SQLite; applies the real migrations; can be told to fail the ledger settle UPDATE once."""

    def __init__(self, with_batches=True):
        self.db = sqlite3.connect(':memory:', check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.lock = threading.RLock()
        self.fail_settle = False
        self.db.executescript((ROOT / 'migrations' / '0038_llm_ledger.sql').read_text(encoding='utf-8'))
        if with_batches:
            self.db.executescript((ROOT / 'migrations' / '0044_llm_batches.sql').read_text(encoding='utf-8'))

    def query(self, sql, params=()):
        assert len(list(params)) <= 100, 'more than 100 bound parameters'
        with self.lock:
            if self.fail_settle and sql.startswith("UPDATE llm_ledger SET kind='call'"):
                self.fail_settle = False
                raise RuntimeError('d1 down')
            cur = self.db.execute(sql, list(params))
            rows = [dict(r) for r in cur.fetchall()] if cur.description else []
            self.db.commit()
            return rows

    def batch_rows(self):
        return self.query('SELECT * FROM llm_batches ORDER BY rowid')

    def ledger_rows(self):
        return self.query('SELECT * FROM llm_ledger ORDER BY ts, id')


def succeeded(custom_id, marker='ok'):
    return {'custom_id': custom_id,
            'result': {'type': 'succeeded',
                       'message': {'content': [{'type': 'text', 'text': marker}], 'usage': dict(USAGE)}}}


class FakeBatchAPI:
    """The transport seam: submit / status / results. Batches start 'in_progress'; tests end them explicitly
    (or set auto_end). results are returned in the order the test set them, NOT the submit order."""

    def __init__(self):
        self.submits = []          # [requests] per submit call
        self.status_calls = []
        self.results_calls = []
        self.batches = {}          # batch_id -> {'status': str, 'results': list | None, 'custom_id': str}
        self.submit_errors = []    # exceptions raised by the next submits, in order
        self.status_error = None
        self.results_error = None
        self.auto_end = False
        self.n = 0

    def submit(self, requests):
        self.submits.append(requests)
        if self.submit_errors:
            raise self.submit_errors.pop(0)
        self.n += 1
        bid = f'msgbatch_{self.n}'
        self.batches[bid] = {'status': 'ended' if self.auto_end else 'in_progress',
                             'results': None, 'custom_id': requests[0]['custom_id']}
        return {'id': bid}

    def status(self, batch_id):
        self.status_calls.append(batch_id)
        if self.status_error is not None:
            raise self.status_error
        return {'id': batch_id, 'processing_status': self.batches[batch_id]['status'],
                'results_url': f'fake://{batch_id}/results'}

    def results(self, batch_id, batch):
        self.results_calls.append(batch_id)
        if self.results_error is not None:
            raise self.results_error
        b = self.batches[batch_id]
        if b['results'] is not None:
            return b['results']
        return [succeeded(b['custom_id'])]

    def end(self, batch_id, results=None):
        self.batches[batch_id]['status'] = 'ended'
        if results is not None:
            self.batches[batch_id]['results'] = results


def params(marker):
    return {'model': MODEL, 'max_tokens': 100,
            'messages': [{'role': 'user', 'content': marker}]}


class Base(unittest.TestCase):
    def setUp(self):
        self.d1 = FakeD1()
        self.api = FakeBatchAPI()
        self.logs = []
        self.ledger = js.Ledger(self.d1, 'run-284')
        self.session = bs.BatchSession(self.d1, self.ledger, self.api, self.logs.append)

    def call(self, marker='a', session=None, **kw):
        kw.setdefault('stage', 'triage')
        kw.setdefault('identity_keys', [f'{marker}.example/'])
        kw.setdefault('params', params(marker))
        kw.setdefault('model', MODEL)
        kw.setdefault('worst_usd', WORST)
        kw.setdefault('note', 'triagex1')
        return (session or self.session).call(**kw)

    def new_session(self):
        return bs.BatchSession(self.d1, js.Ledger(self.d1, 'run-next'), self.api, self.logs.append)

    def row(self, status=None):
        rows = self.d1.batch_rows()
        if status is not None:
            rows = [r for r in rows if r['status'] == status]
        self.assertEqual(len(rows), 1, rows)
        return rows[0]

    def age_batches(self, hours):
        self.d1.query("UPDATE llm_batches SET created_at=strftime('%Y-%m-%dT%H:%M:%SZ','now',?)",
                      [f'-{hours} hours'])


class SubmitCollectTests(Base):
    def test_submit_then_pending_while_in_progress(self):
        msg, problem = self.call()
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.api.submits), 1)
        req = self.api.submits[0]
        self.assertEqual(len(req), 1)
        self.assertEqual(req[0]['params'], params('a'))
        row = self.row('submitted')
        self.assertEqual(req[0]['custom_id'], row['custom_id'])
        self.assertEqual(row['batch_id'], 'msgbatch_1')                    # the local: placeholder was replaced
        self.assertEqual((row['stage'], row['run']), ('triage', 'run-284'))
        self.assertEqual(json.loads(row['identity_keys']), ['a.example/'])
        self.assertEqual(row['input_hash'], bs.params_hash(params('a')))
        self.assertEqual((row['model'], row['reserved_usd']), (MODEL, WORST))
        led = self.d1.ledger_rows()
        self.assertEqual(len(led), 1)
        self.assertEqual((led[0]['kind'], led[0]['mode'], led[0]['cost_usd']), ('reserve', 'batch', WORST))
        self.assertEqual(row['ledger_id'], led[0]['id'])

    def test_second_call_while_pending_does_not_resubmit(self):
        self.call()
        msg, problem = self.call(session=self.new_session())               # a later run, same params
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.api.submits), 1)                         # no double submit
        self.assertEqual(len(self.d1.ledger_rows()), 1)                    # no second reservation
        self.assertEqual(self.api.status_calls, ['msgbatch_1', 'msgbatch_1'])

    def test_submit_and_collect_in_one_call_when_already_ended(self):
        self.api.auto_end = True
        msg, problem = self.call()
        self.assertIsNone(problem)
        self.assertEqual(msg['content'][0]['text'], 'ok')
        self.assertEqual(self.row('collected')['batch_id'], 'msgbatch_1')
        self.assertEqual(self.d1.ledger_rows()[0]['kind'], 'call')

    def test_collect_succeeded_settles_at_half_price(self):
        self.call()
        self.api.end('msgbatch_1')
        msg, problem = self.call(session=self.new_session())
        self.assertIsNone(problem)
        self.assertEqual(msg['usage'], USAGE)
        row = self.row('collected')
        self.assertEqual(json.loads(row['result_json']), msg)
        led = self.d1.ledger_rows()
        self.assertEqual(len(led), 1)
        expect = judge.usage_cost(MODEL, USAGE, batch=True)
        self.assertAlmostEqual(expect, judge.usage_cost(MODEL, USAGE) / 2, places=9)   # batch = half price
        self.assertEqual((led[0]['kind'], led[0]['mode']), ('call', 'batch'))
        self.assertAlmostEqual(led[0]['cost_usd'], expect, places=6)
        self.assertEqual((led[0]['input_tokens'], led[0]['output_tokens']), (1000, 200))

    def test_collected_result_is_reused_without_resubmit_or_recharge(self):
        self.call()
        self.api.end('msgbatch_1')
        msg1, _ = self.call(session=self.new_session())
        counts = (len(self.api.submits), len(self.api.status_calls), len(self.api.results_calls),
                  len(self.d1.ledger_rows()))
        msg2, problem = self.call(session=self.new_session())              # yet another run, same params
        self.assertEqual((msg2, problem), (msg1, None))
        self.assertEqual((len(self.api.submits), len(self.api.status_calls), len(self.api.results_calls),
                          len(self.d1.ledger_rows())), counts)             # nothing re-sent, nothing re-billed

    def test_results_are_matched_by_custom_id_out_of_order(self):
        self.call('a')
        self.call('b')
        ra, rb = self.d1.batch_rows()
        # each batch's results come back reversed / interleaved with other requests' rows
        self.api.end('msgbatch_1', [succeeded('someone-else', 'other'), succeeded(ra['custom_id'], 'mine-a')])
        self.api.end('msgbatch_2', [succeeded(rb['custom_id'], 'mine-b'), succeeded('someone-else', 'other')])
        msg_a, pa = self.call('a', session=self.new_session())
        msg_b, pb = self.call('b', session=self.new_session())
        self.assertEqual((pa, pb), (None, None))
        self.assertEqual(msg_a['content'][0]['text'], 'mine-a')
        self.assertEqual(msg_b['content'][0]['text'], 'mine-b')

    def test_params_hash_is_order_insensitive_and_param_sensitive(self):
        self.assertEqual(bs.params_hash({'a': 1, 'b': {'x': 1, 'y': 2}}),
                         bs.params_hash({'b': {'y': 2, 'x': 1}, 'a': 1}))
        self.assertNotEqual(bs.params_hash(params('a')), bs.params_hash(params('b')))
        self.call('a')
        self.call('b')                                                     # different params: a separate submit
        self.assertEqual(len(self.api.submits), 2)


class PartialFailureTests(Base):
    def test_errored_result_releases_reservation_and_marks_failed(self):
        self.call()
        cid = self.row('submitted')['custom_id']
        self.api.end('msgbatch_1', [{'custom_id': cid, 'result': {'type': 'errored',
                     'error': {'type': 'invalid_request_error', 'message': 'too long'}}}])
        msg, problem = self.call(session=self.new_session())
        self.assertIsNone(msg)
        self.assertIn('batch errored', problem)
        self.assertIn('too long', problem)
        row = self.row('failed')
        self.assertIn('too long', row['error'])
        led = self.d1.ledger_rows()
        self.assertEqual((led[0]['kind'], led[0]['cost_usd']), ('release', 0))   # errored is not billed

    def test_errored_row_can_be_resubmitted_with_the_same_params(self):
        self.call()
        cid = self.row('submitted')['custom_id']
        self.api.end('msgbatch_1', [{'custom_id': cid, 'result': {'type': 'errored',
                     'error': {'type': 'overloaded_error', 'message': 'busy'}}}])
        self.call(session=self.new_session())
        msg, problem = self.call(session=self.new_session())
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.api.submits), 2)                         # 'failed' does not block a resend
        self.assertEqual(len(self.d1.batch_rows()), 2)

    def test_other_results_in_the_list_do_not_settle_mine(self):
        self.call()
        cid = self.row('submitted')['custom_id']
        self.api.end('msgbatch_1', [succeeded('someone-else'),
                                    {'custom_id': cid, 'result': {'type': 'errored',
                                     'error': {'type': 'api_error', 'message': 'boom'}}}])
        msg, problem = self.call(session=self.new_session())
        self.assertIsNone(msg)
        self.assertIn('boom', problem)
        self.assertEqual(self.row('failed')['custom_id'], cid)
        self.assertEqual(self.d1.ledger_rows()[0]['kind'], 'release')      # only my reservation was released

    def test_ended_without_my_result_stays_pending_and_reserved(self):
        self.call()
        self.api.end('msgbatch_1', [succeeded('someone-else')])
        msg, problem = self.call(session=self.new_session())
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(self.row('submitted')['custom_id'], self.d1.batch_rows()[0]['custom_id'])
        self.assertEqual(self.d1.ledger_rows()[0]['kind'], 'reserve')      # not settled, not released

    def test_status_error_stays_pending_and_submitted(self):
        self.call()
        self.api.status_error = ConnectionError('down')
        msg, problem = self.call(session=self.new_session())
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.d1.batch_rows()), 1)
        self.assertEqual(self.d1.batch_rows()[0]['status'], 'submitted')
        self.assertEqual(self.d1.ledger_rows()[0]['kind'], 'reserve')

    def test_status_api_error_stays_pending_and_submitted(self):
        """judge.http answers an API error with a plain SystemExit (its documented convention, see
        judge.answered_with_error): a status check is a read, so it must be treated like any other
        status failure -- pending, the row stays 'submitted', the reservation is kept."""
        self.call()
        self.api.status_error = SystemExit('API error 500 on batches/msgbatch_1: overloaded')
        msg, problem = self.call(session=self.new_session())
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(self.d1.batch_rows()[0]['status'], 'submitted')
        self.assertEqual(self.d1.ledger_rows()[0]['kind'], 'reserve')

    def test_results_api_error_stays_pending_and_submitted(self):
        """#284 review N3: the results read failing with judge.http's plain SystemExit (an API error) is the
        same 'collect next run' case as a connection error (the status side already had this test)."""
        self.call()
        self.api.end('msgbatch_1')
        self.api.results_error = SystemExit('API error 500 on batches/msgbatch_1/results: overloaded')
        msg, problem = self.call(session=self.new_session())
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(self.d1.batch_rows()[0]['status'], 'submitted')
        self.assertEqual(self.d1.ledger_rows()[0]['kind'], 'reserve')

    def test_unknown_result_type_releases_nothing_and_stays_pending(self):
        """#284 review N5: an unexpected (or missing) result type is not 'errored' -- what was billed is
        unknowable, so the reservation is kept and the row stays open (the 25h sweep frees it eventually)."""
        for res in ({'type': 'mystery'}, {}):
            d1, api = FakeD1(), FakeBatchAPI()
            session = bs.BatchSession(d1, js.Ledger(d1, 'run-x'), api, self.logs.append)
            session.call(stage='triage', identity_keys=['a.example/'], params=params('a'), model=MODEL,
                         worst_usd=WORST, note='triagex1')
            cid = d1.batch_rows()[0]['custom_id']
            api.end('msgbatch_1', [{'custom_id': cid, 'result': res}])
            msg, problem = bs.BatchSession(d1, js.Ledger(d1, 'run-y'), api, self.logs.append).call(
                stage='triage', identity_keys=['a.example/'], params=params('a'), model=MODEL,
                worst_usd=WORST, note='triagex1')
            self.assertEqual((msg, problem), (None, bs.BATCH_PENDING), res)
            self.assertEqual(d1.batch_rows()[0]['status'], 'submitted')
            self.assertEqual(d1.ledger_rows()[0]['kind'], 'reserve')       # NOT released

    def test_results_error_stays_pending_and_submitted_then_collects(self):
        self.call()
        self.api.end('msgbatch_1')
        self.api.results_error = ConnectionError('down')
        msg, problem = self.call(session=self.new_session())
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(self.d1.batch_rows()[0]['status'], 'submitted')
        self.api.results_error = None
        msg, problem = self.call(session=self.new_session())
        self.assertIsNone(problem)
        self.assertIsNotNone(msg)
        self.assertEqual(len(self.api.submits), 1)                         # collected later, never re-submitted


class ExpiryTests(Base):
    def _end_with(self, rtype):
        self.call()
        cid = self.row('submitted')['custom_id']
        self.api.end('msgbatch_1', [{'custom_id': cid, 'result': {'type': rtype}}])
        return self.call(session=self.new_session())

    def test_expired_result_releases_and_resubmits_in_the_same_call(self):
        msg, problem = self._end_with('expired')
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))         # the resend is still running
        self.assertEqual(len(self.api.submits), 2)
        rows = self.d1.batch_rows()
        self.assertEqual([r['status'] for r in rows], ['expired', 'submitted'])
        self.assertNotEqual(rows[0]['custom_id'], rows[1]['custom_id'])
        led = {r['id']: r for r in self.d1.ledger_rows()}
        self.assertEqual(led[rows[0]['ledger_id']]['kind'], 'release')    # expired is not billed
        self.assertEqual(led[rows[1]['ledger_id']]['kind'], 'reserve')    # the resend reserved again

    def test_canceled_result_releases_and_resubmits_in_the_same_call(self):
        msg, problem = self._end_with('canceled')
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.api.submits), 2)
        self.assertEqual([r['status'] for r in self.d1.batch_rows()], ['expired', 'submitted'])
        self.assertEqual(sorted(r['kind'] for r in self.d1.ledger_rows()), ['release', 'reserve'])

    def _submit_ends_with(self, rtype):
        """A transport whose batches are already ended at the FIRST poll (inside the submit call itself),
        with a result of the given type: the submit -> poll path inside _submit sees the expiry directly."""
        class EndsAtOnce(FakeBatchAPI):
            def results(self, batch_id, batch):
                b = self.batches[batch_id]
                return [{'custom_id': b['custom_id'], 'result': {'type': rtype}}]
        api = EndsAtOnce()
        api.auto_end = True
        return api

    def _new_submit_ending(self, rtype):
        api = self._submit_ends_with(rtype)
        session = bs.BatchSession(self.d1, self.ledger, api, self.logs.append)
        msg, problem = self.call(session=session)
        # BATCH_EXPIRED is an internal marker and must not leak: callers only know BATCH_PENDING as the
        # not-a-failure marker, so the caller sees pending (the reservation is already released, and THIS
        # call does not resend -- the resend loop only covers rows that were open at entry).
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(api.submits), 1)
        self.assertEqual([r['status'] for r in self.d1.batch_rows()], ['expired'])
        led = {r['id']: r for r in self.d1.ledger_rows()}
        self.assertEqual(led[self.d1.batch_rows()[0]['ledger_id']]['kind'], 'release')    # expired is not billed
        # the NEXT call submits the request again (and folds the same way)
        session2 = bs.BatchSession(self.d1, js.Ledger(self.d1, 'run-next'), api, self.logs.append)
        msg, problem = self.call(session=session2)
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(api.submits), 2)
        self.assertEqual([r['status'] for r in self.d1.batch_rows()], ['expired', 'expired'])

    def test_new_submit_returning_expired_is_pending_not_the_internal_marker(self):
        self._new_submit_ending('expired')

    def test_new_submit_returning_canceled_is_pending_not_the_internal_marker(self):
        self._new_submit_ending('canceled')

    def test_stuck_submitted_batch_is_expired_and_resubmitted_after_25h(self):
        self.call()
        self.age_batches(26)
        msg, problem = self.call(session=self.new_session())
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.api.submits), 2)
        self.assertEqual([r['status'] for r in self.d1.batch_rows()], ['expired', 'submitted'])
        self.assertEqual(sorted(r['kind'] for r in self.d1.ledger_rows()), ['release', 'reserve'])

    def test_batch_younger_than_25h_is_not_expired(self):
        self.call()
        self.age_batches(24)
        msg, problem = self.call(session=self.new_session())
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.api.submits), 1)                         # still waiting, no resend
        self.assertEqual(self.d1.batch_rows()[0]['status'], 'submitted')
        self.assertEqual(self.d1.ledger_rows()[0]['kind'], 'reserve')

    def test_expiry_boundary_is_strictly_older_than_25h(self):
        """#284 review N2: _stuck is created_at < now-25h (strict). Just inside the boundary the row still
        waits; just outside it, it is expired and resent. Absolute timestamps keep the boundary exact."""
        import datetime
        fmt = '%Y-%m-%dT%H:%M:%SZ'
        for delta_seconds, expect_resubmit in ((-120, False), (120, True)):
            d1, api = FakeD1(), FakeBatchAPI()
            session = bs.BatchSession(d1, js.Ledger(d1, 'run-b'), api, self.logs.append)
            session.call(stage='triage', identity_keys=['a.example/'], params=params('a'), model=MODEL,
                         worst_usd=WORST, note='triagex1')
            edge = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=bs.EXPIRY_HOURS, seconds=delta_seconds)
            d1.query('UPDATE llm_batches SET created_at=?', [edge.strftime(fmt)])
            msg, problem = bs.BatchSession(d1, js.Ledger(d1, 'run-b2'), api, self.logs.append).call(
                stage='triage', identity_keys=['a.example/'], params=params('a'), model=MODEL,
                worst_usd=WORST, note='triagex1')
            self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
            self.assertEqual(len(api.submits), 2 if expect_resubmit else 1, delta_seconds)
            self.assertEqual(d1.batch_rows()[0]['status'], 'expired' if expect_resubmit else 'submitted')


class SubmitUnknownAndRefusedTests(Base):
    def test_submit_unknown_keeps_row_and_reservation_and_never_resubmits(self):
        self.api.submit_errors = [judge.AmbiguousRequest('network error on POST batches')]
        msg, problem = self.call()
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        row = self.row('submit_unknown')
        self.assertTrue(row['batch_id'].startswith('local:'))              # no real batch id was ever learned
        self.assertEqual(self.d1.ledger_rows()[0]['kind'], 'reserve')      # it may have been queued: keep the money
        msg, problem = self.call(session=self.new_session())
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.api.submits), 1)                         # never re-sent while unknown
        self.assertEqual(self.api.status_calls, [])                        # and never polled (there is no id to poll)

    def test_submit_unknown_expires_after_25h_and_resubmits(self):
        self.api.submit_errors = [judge.AmbiguousRequest('network error on POST batches')]
        self.call()
        self.age_batches(26)
        msg, problem = self.call(session=self.new_session())
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.api.submits), 2)
        self.assertEqual([r['status'] for r in self.d1.batch_rows()], ['expired', 'submitted'])
        self.assertEqual(sorted(r['kind'] for r in self.d1.ledger_rows()), ['call', 'reserve'])   # may have been billed: counted
        self.assertEqual(sorted(r['cost_usd'] for r in self.d1.ledger_rows()), [WORST, WORST])

    def test_crash_between_submit_success_and_id_update_leaves_submit_unknown(self):
        """#284 review S3: the row is INSERTed as submit_unknown and only becomes 'submitted' together with the
        real batch id. Dying in between must not leave a 'submitted' row with a placeholder id."""
        class CrashD1(FakeD1):
            def query(self, sql, params=()):
                if 'SET batch_id=?' in sql:
                    raise RuntimeError('died after the API accepted the submit')
                return super().query(sql, params)
        d1 = CrashD1()
        session = bs.BatchSession(d1, js.Ledger(d1, 'run-crash'), self.api, self.logs.append)
        with self.assertRaises(RuntimeError):
            session.call(stage='triage', identity_keys=['a.example/'], params=params('a'), model=MODEL,
                         worst_usd=WORST, note='triagex1')
        self.assertEqual(len(self.api.submits), 1)                         # the API did accept it...
        row = d1.batch_rows()[0]
        self.assertEqual(row['status'], 'submit_unknown')                  # ...but the row honestly says unknown
        self.assertTrue(row['batch_id'].startswith('local:'))
        self.assertEqual(d1.ledger_rows()[0]['kind'], 'reserve')           # and the reservation is kept

    def test_submit_refused_releases_the_reservation_and_raises_batch_refused(self):
        self.api.submit_errors = [SystemExit('API error 401 on batches: invalid x-api-key')]
        with self.assertRaises(bs.BatchRefused) as cm:
            self.call()
        self.assertFalse(cm.exception.local)                               # a real API answer: not a local error (N2)
        self.assertTrue(bs.stop_reason_for_refusal(cm.exception).startswith('API refused the request:'))
        self.assertIn('invalid x-api-key', str(cm.exception))              # the refusal carries its cause (S6)
        row = self.row('failed')
        self.assertIn('refused', row['error'])
        self.assertIn('invalid x-api-key', row['error'])                   # and the row keeps the original message
        led = self.d1.ledger_rows()
        self.assertEqual((led[0]['kind'], led[0]['cost_usd']), ('release', 0))   # the API refused: nothing billed

    def test_missing_api_key_is_not_reported_as_an_api_refusal(self):
        """#284 review S6: judge.http's _headers raises a plain SystemExit for an unset ANTHROPIC_API_KEY, which
        answered_with_error() would classify as an API answer. It is a local configuration error (the API was
        never called): the stop reason must say so, with the original message kept."""
        self.api.submit_errors = [SystemExit('ANTHROPIC_API_KEY is not set (load it from the env file; see docs)')]
        with self.assertRaises(bs.BatchRefused) as cm:
            self.call()
        self.assertTrue(cm.exception.local)                                # marked as a local error (N2)...
        self.assertFalse(bs.stop_reason_for_refusal(cm.exception).startswith('API refused'))   # ...so no stage may prefix it so
        self.assertIn('not an API refusal', str(cm.exception))
        self.assertIn('ANTHROPIC_API_KEY is not set', str(cm.exception))
        row = self.row('failed')
        self.assertIn('ANTHROPIC_API_KEY is not set', row['error'])
        self.assertEqual(self.d1.ledger_rows()[0]['kind'], 'release')      # nothing was sent: releasing is right


class LimitAndBudgetTests(Base):
    def _insert_open(self, batch_id, custom_id):
        self.d1.query(
            "INSERT INTO llm_batches (batch_id,custom_id,stage,run,identity_keys,input_hash,model,ledger_id,"
            "reserved_usd,status,created_at,updated_at) VALUES (?,?, 'triage','other','[]',?, ?, NULL, 0, 'submitted',"
            "strftime('%Y-%m-%dT%H:%M:%SZ','now'), strftime('%Y-%m-%dT%H:%M:%SZ','now'))",
            [batch_id, custom_id, bs.params_hash({'other': custom_id}), MODEL])

    def test_open_batch_limit_blocks_a_new_submit(self):
        for i in range(bs.MAX_OPEN_BATCHES):
            self._insert_open(f'other-{i}', f'c{i}')
        msg, problem = self.call()
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(self.api.submits, [])                             # nothing submitted
        self.assertEqual(self.d1.ledger_rows(), [])                        # nothing reserved either
        self.assertEqual(len(self.d1.batch_rows()), bs.MAX_OPEN_BATCHES)

    def test_judge_side_stops_before_the_slots_reserved_for_deliberate(self):
        """#428: 12 open triage batches fill the judge side's share; a 13th triage / describe is not sent, a cat's request still is."""
        judge_cap = bs.MAX_OPEN_BATCHES - bs.DELIBERATE_RESERVED_BATCHES
        for i in range(judge_cap):
            self._insert_open(f'other-{i}', f'c{i}')
        msg, problem = self.call()
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(self.api.submits, [])
        self.assertEqual(self.d1.ledger_rows(), [])
        msg, problem = self.call(marker='cat', stage='deliberate:shiro', note='deliberate:shiro')
        self.assertEqual(problem, bs.BATCH_PENDING)                        # submitted, in progress
        self.assertEqual(len(self.api.submits), 1)

    def test_deliberate_still_obeys_the_total_cap(self):
        for i in range(bs.MAX_OPEN_BATCHES):
            self._insert_open(f'other-{i}', f'c{i}')
        self.call(marker='cat', stage='deliberate:kuro', note='deliberate:kuro')
        self.assertEqual(self.api.submits, [])

    def test_deliberate_batches_do_not_count_against_the_judge_share(self):
        for i in range(bs.DELIBERATE_RESERVED_BATCHES):
            self.d1.query(
                "INSERT INTO llm_batches (batch_id,custom_id,stage,run,identity_keys,input_hash,model,ledger_id,"
                "reserved_usd,status,created_at,updated_at) VALUES (?,?, 'deliberate:yomogi','other','[]',?, ?, NULL, 0, 'submitted',"
                "strftime('%Y-%m-%dT%H:%M:%SZ','now'), strftime('%Y-%m-%dT%H:%M:%SZ','now'))",
                [f'd-{i}', f'd{i}', bs.params_hash({'d': i}), MODEL])
        self.call()                                                        # a triage request is still sent
        self.assertEqual(len(self.api.submits), 1)

    def test_open_batch_limit_counts_distinct_batches(self):
        for i in range(bs.MAX_OPEN_BATCHES):                               # many requests, ONE batch id
            self._insert_open('one-batch', f'c{i}')
        msg, problem = self.call()
        self.assertEqual(problem, bs.BATCH_PENDING)                        # pending because it is in progress...
        self.assertEqual(len(self.api.submits), 1)                         # ...but the cap did not block the submit

    def test_submits_per_run_limit_blocks_a_new_submit(self):
        self.session.submits = bs.MAX_SUBMITS_PER_RUN
        msg, problem = self.call()
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(self.api.submits, [])
        self.assertEqual(self.d1.ledger_rows(), [])
        self.assertEqual(self.d1.batch_rows(), [])
        # a fresh session (the next run) may submit again
        msg, problem = self.call(session=self.new_session())
        self.assertEqual(problem, bs.BATCH_PENDING)
        self.assertEqual(len(self.api.submits), 1)

    def test_submits_per_run_counts_all_sessions_of_the_run(self):
        """#284 review S2: the cap is per stage RUN, not per BatchSession. The deliberation stage runs two
        sessions (cats + describe) on ledgers that share one run id, so their submits add up to the same cap."""
        from unittest import mock
        with mock.patch.object(bs, 'MAX_SUBMITS_PER_RUN', 2):
            led_a = js.Ledger(self.d1, 'run-shared')
            led_b = js.Ledger(self.d1, 'run-shared')                        # the describe ledger of the same stage run
            sa = bs.BatchSession(self.d1, led_a, self.api, self.logs.append)
            sb = bs.BatchSession(self.d1, led_b, self.api, self.logs.append)
            self.call('s1', session=sa)
            self.call('s2', session=sb)
            self.assertEqual(len(self.api.submits), 2)
            msg, problem = self.call('s3', session=sa)                     # a third submit by EITHER session is over the run's cap
            self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
            msg, problem = self.call('s4', session=sb)
            self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
            self.assertEqual(len(self.api.submits), 2)
            self.call('s5', session=self.new_session())                    # a different run ('run-next') has its own cap
            self.assertEqual(len(self.api.submits), 3)

    def test_budget_exceeded_at_reserve_submits_nothing(self):
        poor = js.Ledger(self.d1, 'run-poor', cap=WORST / 2)
        session = bs.BatchSession(self.d1, poor, self.api, self.logs.append)
        with self.assertRaises(js.BudgetExceeded):
            self.call(session=session)
        self.assertEqual(self.api.submits, [])
        self.assertEqual(self.d1.batch_rows(), [])                         # reserve comes before the row insert


class SettleFailureTests(Base):
    def test_settle_failure_keeps_the_row_submitted_and_the_next_run_collects_without_resubmitting(self):
        self.call()
        self.api.end('msgbatch_1')
        self.d1.fail_settle = True
        with self.assertRaises(js.LedgerSettleError):
            self.call(session=self.new_session())
        row = self.row('submitted')                                        # NOT collected: the cost is not lost
        self.assertIsNone(row['result_json'])
        self.assertEqual(self.d1.ledger_rows()[0]['kind'], 'reserve')
        msg, problem = self.call(session=self.new_session())               # retry: collect + settle again
        self.assertIsNone(problem)
        self.assertIsNotNone(msg)
        self.assertEqual(len(self.api.submits), 1)                         # still no second submit / charge
        led = self.d1.ledger_rows()
        self.assertEqual(len(led), 1)
        self.assertEqual(led[0]['kind'], 'call')
        self.assertAlmostEqual(led[0]['cost_usd'], judge.usage_cost(MODEL, USAGE, batch=True), places=6)


class StaleReserveTests(Base):
    def _old_reserve(self, rid, hours=7):
        self.d1.query("INSERT INTO llm_ledger (id,ts,kind,model,mode,cost_usd) "
                      "VALUES (?, strftime('%Y-%m-%dT%H:%M:%SZ','now',?), 'reserve', ?, 'batch', 0.01)",
                      [rid, f'-{hours} hours', MODEL])

    def _link(self, rid, status):
        self.d1.query("INSERT INTO llm_batches (batch_id,custom_id,stage,run,identity_keys,input_hash,model,ledger_id,"
                      "reserved_usd,status,created_at,updated_at) VALUES (?, ?, 'triage','r','[]',?, ?, ?, 0.01, ?,"
                      "strftime('%Y-%m-%dT%H:%M:%SZ','now'), strftime('%Y-%m-%dT%H:%M:%SZ','now'))",
                      [f'b-{rid}', f'c-{rid}', bs.params_hash({'k': rid}), MODEL, rid, status])

    def test_stale_reserves_exclude_open_batches(self):
        self._old_reserve('plain')                                         # no batch: stale
        self._old_reserve('open-submitted'); self._link('open-submitted', 'submitted')
        self._old_reserve('open-unknown'); self._link('open-unknown', 'submit_unknown')
        self._old_reserve('done'); self._link('done', 'collected')         # batch over: stale again
        self._old_reserve('young', hours=1)                                # too young either way
        self.assertEqual(eo.stale_reserves(self.d1), 2)                    # plain + done

    def test_stale_reserves_without_the_batches_table_fall_back(self):
        d1 = FakeD1(with_batches=False)                                    # migration 0044 not applied yet
        d1.query("INSERT INTO llm_ledger (id,ts,kind,model,mode,cost_usd) "
                 "VALUES ('x', strftime('%Y-%m-%dT%H:%M:%SZ','now','-7 hours'), 'reserve', ?, 'batch', 0.01)", [MODEL])
        self.assertEqual(eo.stale_reserves(d1), 1)

    def test_stale_reserves_reraises_errors_that_are_not_a_missing_table(self):
        """#284 review N6: the fallback is only for 'llm_batches does not exist'. A real SQL failure must
        surface, not be misread as 'migration not applied'."""
        class Broken:
            def query(self, sql, params=()):
                raise RuntimeError('near "WHERE": syntax error')
        with self.assertRaises(RuntimeError):
            eo.stale_reserves(Broken())


class PreflightBatchGateTests(unittest.TestCase):
    """#284 review N7: the llm_batches preflight gate applies only to runs that actually use the batch path.
    A run with an injected llm= (the synchronous path) must not exit 1 over a missing llm_batches."""

    def _d1_without_batches(self):
        sys.path.insert(0, str(ROOT / 'tests'))
        from test_enrich_publish_stage import FakeD1 as FullD1
        d1 = FullD1()
        d1.db.execute('DROP TABLE llm_batches')
        return d1

    def test_preflight_skips_the_batches_check_on_the_sync_path(self):
        out = []
        eo.preflight(self._d1_without_batches(), True, lambda c: 'bm', out.append,
                     judge_active=False, llm_active=True, batch_active=False)
        self.assertFalse(any('llm_batches' in line for line in out))

    def test_preflight_refuses_a_batch_run_without_llm_batches(self):
        out = []
        with self.assertRaises(eo.Stop) as cm:
            eo.preflight(self._d1_without_batches(), True, lambda c: 'bm', out.append,
                         judge_active=False, llm_active=True, batch_active=True)
        self.assertEqual(cm.exception.code, 1)
        self.assertIn('llm_batches', cm.exception.message)


class MigrationTests(unittest.TestCase):
    def test_migration_0044_applies_to_an_empty_db_and_is_idempotent(self):
        sql = (ROOT / 'migrations' / '0044_llm_batches.sql').read_text(encoding='utf-8')
        db = sqlite3.connect(':memory:')
        db.executescript(sql)
        db.executescript(sql)                                              # second apply: no error, nothing lost
        cols = {r[1] for r in db.execute('PRAGMA table_info(llm_batches)')}
        self.assertEqual(cols, {'batch_id', 'custom_id', 'stage', 'run', 'identity_keys', 'input_hash', 'model',
                                'ledger_id', 'reserved_usd', 'status', 'result_json', 'error', 'created_at', 'updated_at'})
        idx = {r[1] for r in db.execute('PRAGMA index_list(llm_batches)')}
        self.assertTrue({'idx_llm_batches_batch_custom', 'idx_llm_batches_input_hash',
                         'idx_llm_batches_status', 'idx_llm_batches_ledger'} <= idx)
        ins = ("INSERT INTO llm_batches (batch_id,custom_id,stage,identity_keys,input_hash,reserved_usd,status,"
               "created_at,updated_at) VALUES ('b','c','triage','[]','h',0,'submitted','t','t')")
        db.execute(ins)
        with self.assertRaises(sqlite3.IntegrityError):
            db.execute(ins)                                                # (batch_id, custom_id) is unique
        with self.assertRaises(sqlite3.IntegrityError):
            db.execute("INSERT INTO llm_batches (batch_id,custom_id,stage,identity_keys,input_hash,status,"
                       "created_at,updated_at) VALUES ('b2','c2','triage','[]','h','bogus','t','t')")   # CHECK on status
        db.close()


class ChunkDriftAndSweepTests(Base):
    """#284 review M1: the judge chunk is built from the fetch order of the moment, so its composition can drift
    between runs. A row already sent must not be sent again under a different params hash, and an open row nobody
    ever re-enters must still be freed (otherwise open rows pile up to MAX_OPEN_BATCHES and jam the stage)."""

    def test_changed_chunk_does_not_resend_a_row_already_in_an_open_batch(self):
        keys1 = [f'k{i}.example/' for i in range(1, 6)]
        msg, problem = self.session.call(stage='triage', identity_keys=keys1, params=params('chunk-1'),
                                         model=MODEL, worst_usd=WORST, note='triagex5')
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        # the next run builds a DIFFERENT chunk (different params / hash) that shares rows k3..k5 with the open batch
        keys2 = [f'k{i}.example/' for i in range(3, 8)]
        msg, problem = self.new_session().call(stage='triage', identity_keys=keys2, params=params('chunk-2'),
                                               model=MODEL, worst_usd=WORST, note='triagex5')
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))         # the whole new chunk waits for the old batch
        self.assertEqual(len(self.api.submits), 1)                         # nothing was sent twice
        self.assertEqual(len(self.d1.ledger_rows()), 1)                    # and nothing reserved twice
        self.assertEqual(len(self.d1.batch_rows()), 1)

    def test_changed_chunk_collects_the_old_batch_but_never_hands_its_answer_to_the_new_chunk(self):
        """#284 review round 2 (M1): the old batch IS collected / settled by the shifted chunk's call, but its
        answer is NOT returned to that caller -- judge_stage maps a response's items onto the current chunk by
        position, so the old answer would be written onto different rows. The caller gets BATCH_PENDING, and
        only the NEXT call (the old row now collected) submits the new chunk properly."""
        keys1 = [f'k{i}.example/' for i in range(1, 6)]
        self.session.call(stage='triage', identity_keys=keys1, params=params('chunk-1'),
                          model=MODEL, worst_usd=WORST, note='triagex5')
        self.api.end('msgbatch_1')
        keys2 = [f'k{i}.example/' for i in range(3, 8)]                    # partial overlap, shifted (k3..k5 shared)
        msg, problem = self.new_session().call(stage='triage', identity_keys=keys2, params=params('chunk-2'),
                                               model=MODEL, worst_usd=WORST, note='triagex5')
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))         # NOT the old chunk's answer
        self.assertEqual(len(self.api.submits), 1)                         # and the new chunk was not submitted either
        self.assertEqual(self.row('collected')['batch_id'], 'msgbatch_1')  # the old row was collected / settled
        self.assertEqual(self.d1.ledger_rows()[0]['kind'], 'call')
        msg, problem = self.new_session().call(stage='triage', identity_keys=keys2, params=params('chunk-2'),
                                               model=MODEL, worst_usd=WORST, note='triagex5')
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))         # the new chunk is now in progress...
        self.assertEqual(len(self.api.submits), 2)                         # ...submitted properly on this next call
        self.assertEqual(len(self.d1.batch_rows()), 2)

    def test_reordered_chunk_does_not_receive_the_old_batch_answer(self):
        """#284 review round 2 (M1): the same SET of keys in a DIFFERENT order is not an exact match either --
        position i of the old answer belongs to a different row in the reordered chunk."""
        keys1 = [f'k{i}.example/' for i in range(1, 6)]
        self.session.call(stage='triage', identity_keys=keys1, params=params('chunk-1'),
                          model=MODEL, worst_usd=WORST, note='triagex5')
        self.api.end('msgbatch_1')
        keys2 = list(reversed(keys1))
        msg, problem = self.new_session().call(stage='triage', identity_keys=keys2, params=params('chunk-2'),
                                               model=MODEL, worst_usd=WORST, note='triagex5')
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.api.submits), 1)
        self.assertEqual(self.row('collected')['batch_id'], 'msgbatch_1')  # collected, just not handed out
        msg, problem = self.new_session().call(stage='triage', identity_keys=keys2, params=params('chunk-2'),
                                               model=MODEL, worst_usd=WORST, note='triagex5')
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.api.submits), 2)                         # the reordered chunk is submitted as its own request

    def test_same_keys_in_the_same_order_do_collect_the_old_batch_answer(self):
        """#284 review round 2 (M1): exact match = the same identity_keys in the same order. Even when the params
        differ (a different hash, so the hash lookup missed), that row's answer IS this chunk's answer."""
        keys = [f'k{i}.example/' for i in range(1, 6)]
        self.session.call(stage='triage', identity_keys=keys, params=params('chunk-1'),
                          model=MODEL, worst_usd=WORST, note='triagex5')
        self.api.end('msgbatch_1')
        msg, problem = self.new_session().call(stage='triage', identity_keys=list(keys), params=params('chunk-2'),
                                               model=MODEL, worst_usd=WORST, note='triagex5')
        self.assertIsNone(problem)
        self.assertIsNotNone(msg)                                          # handed out: positions line up exactly
        self.assertEqual(len(self.api.submits), 1)                         # collected instead of submitting the new params
        self.assertEqual(self.row('collected')['batch_id'], 'msgbatch_1')

    def test_open_row_of_another_stage_with_the_same_keys_does_not_block(self):
        self.session.call(stage='triage', identity_keys=['k1.example/'], params=params('t'),
                          model=MODEL, worst_usd=WORST, note='triagex1')
        msg, problem = self.new_session().call(stage='describe', identity_keys=['k1.example/'], params=params('d'),
                                               model=MODEL, worst_usd=WORST, note='describex1')
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.api.submits), 2)                         # a different stage is a different request

    def test_orphan_open_row_is_swept_by_an_unrelated_call_after_25h(self):
        self.session.call(stage='triage', identity_keys=['orphan.example/'], params=params('orphan'),
                          model=MODEL, worst_usd=WORST, note='triagex1')
        self.age_batches(26)
        # no call ever re-enters the orphan's hash or keys again; an unrelated call's session sweep must free it
        msg, problem = self.new_session().call(stage='triage', identity_keys=['new.example/'], params=params('new'),
                                               model=MODEL, worst_usd=WORST, note='triagex1')
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.api.submits), 2)
        rows = self.d1.batch_rows()
        self.assertEqual([r['status'] for r in rows], ['expired', 'submitted'])
        led = {r['id']: r for r in self.d1.ledger_rows()}
        self.assertEqual(led[rows[0]['ledger_id']]['kind'], 'release')    # the orphan's reservation was released

    def test_sweep_frees_the_open_batch_cap_so_the_stage_cannot_jam(self):
        for i in range(bs.MAX_OPEN_BATCHES):
            self.d1.query(
                "INSERT INTO llm_batches (batch_id,custom_id,stage,run,identity_keys,input_hash,model,ledger_id,"
                "reserved_usd,status,created_at,updated_at) VALUES (?,?, 'triage','old','[]',?, ?, NULL, 0,"
                "'submit_unknown', strftime('%Y-%m-%dT%H:%M:%SZ','now','-26 hours'), strftime('%Y-%m-%dT%H:%M:%SZ','now'))",
                [f'stale-{i}', f'sc{i}', bs.params_hash({'stale': i}), MODEL])
        self.assertEqual(bs.open_batch_count(self.d1), bs.MAX_OPEN_BATCHES)
        msg, problem = self.call()                                         # the sweep runs before the cap is checked
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.api.submits), 1)                         # submitted: the cap was freed, no jam
        self.assertEqual(len([r for r in self.d1.batch_rows() if r['status'] == 'expired']), bs.MAX_OPEN_BATCHES)

    def test_sweep_leaves_young_open_rows_alone(self):
        self.session.call(stage='triage', identity_keys=['young.example/'], params=params('young'),
                          model=MODEL, worst_usd=WORST, note='triagex1')
        self.age_batches(24)
        self.new_session().call(stage='triage', identity_keys=['other.example/'], params=params('other'),
                                model=MODEL, worst_usd=WORST, note='triagex1')
        rows = self.d1.batch_rows()
        self.assertEqual([r['status'] for r in rows], ['submitted', 'submitted'])
        self.assertTrue(all(r['kind'] == 'reserve' for r in self.d1.ledger_rows()))


class ChunkBatchAPI(FakeBatchAPI):
    """Triage answers generated from the SUBMITTED chunk itself: one item per candidate, in submit order;
    a candidate whose url contains 'spam' is rejected, the rest pass. Because the verdict follows the url,
    a positional mix-up between two chunks is visible in the parsed outputs."""

    def submit(self, requests):
        out = super().submit(requests)
        content = requests[0]['params']['messages'][0]['content']
        self.batches[out['id']]['urls'] = re.findall(r'url: (\S+)', content)
        return out

    def results(self, batch_id, batch):
        self.results_calls.append(batch_id)
        b = self.batches[batch_id]
        items = []
        for n, u in enumerate(b['urls'], 1):
            if 'spam' in u:
                items.append({'i': n, 'v': 'r', 'kd': 'spam', 'sk': 'b', 'ad': 'n', 'aq': None, 'sc': 's',
                              'fr': 'a', 'ex': '-', 'rt': 'c', 'rq': None, 'cf': 'h', 'cat': ['libraries'], 'r': 'because'})
            else:
                items.append({'i': n, 'v': 'p', 'kd': '-', 'sk': 'i', 'ad': 'n', 'aq': None, 'sc': 's',
                              'fr': 'a', 'ex': '-', 'rt': 'c', 'rq': None, 'cf': 'h', 'cat': ['libraries'], 'r': ''})
        return [succeeded(b['custom_id'], json.dumps({'r': items}))]


class JudgeChunkDriftStageTests(Base):
    """#284 review round 2 (M1), stage level: run_stage maps a response onto the CURRENT chunk by position.
    A shifted chunk must never receive the previous chunk's answer -- it waits (BATCH_PENDING), the old batch
    is collected, and only then is the new chunk submitted and judged on its own answer."""

    def _cand(self, key):
        return {'id': key, 'url': 'https://' + key, 'title': 't', 'meta_description': 'm', 'lang': 'ja',
                'body_excerpt': '小さな工房の紹介ページです。作品を公開しています。', 'features': {}}

    def _run_triage(self, ctx, keys):
        work = [(self._cand(k), None, None) for k in keys]
        return js.run_stage(ctx, 'triage', js.TRIAGE_MODEL, work)

    def test_shifted_chunk_waits_and_is_then_judged_on_its_own_answer(self):
        api = ChunkBatchAPI()

        def sync_llm(params):
            raise AssertionError('the synchronous LLM must not be called on the batch path')
        ctx = js.Ctx(sync_llm, self.ledger, self.logs.append, judge.load_categories(), batch_api=api)
        chunk_a = ['spam.example/', 'k2.example/', 'k3.example/']          # position 1 of A is a REJECT
        out = self._run_triage(ctx, chunk_a)
        self.assertEqual([p for _o, p in out], [bs.BATCH_PENDING] * 3)
        api.end('msgbatch_1')
        chunk_b = ['k2.example/', 'k3.example/', 'k4.example/']            # shifted: A's position 1 is not in B at all
        out = self._run_triage(ctx, chunk_b)
        # if A's answer were mapped onto B by position, k2 would come back 'reject'; instead B only waits
        self.assertEqual([p for _o, p in out], [bs.BATCH_PENDING] * 3)
        self.assertTrue(all(o is None for o, _p in out))
        self.assertEqual(len(api.submits), 1)                              # B was not submitted yet either
        self.assertEqual(self.row('collected')['batch_id'], 'msgbatch_1')  # A was collected by B's call
        out = self._run_triage(ctx, chunk_b)                               # the next call submits B properly
        self.assertEqual([p for _o, p in out], [bs.BATCH_PENDING] * 3)
        self.assertEqual(len(api.submits), 2)
        api.end('msgbatch_2')
        out = self._run_triage(ctx, chunk_b)
        self.assertEqual([p for _o, p in out], [None] * 3)
        self.assertEqual([o['spam']['verdict'] for o, _p in out], ['pass'] * 3)   # B's OWN answer: no reject leaked in


class ScriptedBatchAPI(FakeBatchAPI):
    """auto_end, and each results() call hands out the next scripted message text."""

    def __init__(self, texts):
        super().__init__()
        self.auto_end = True
        self.texts = list(texts)

    def results(self, batch_id, batch):
        self.results_calls.append(batch_id)
        return [succeeded(self.batches[batch_id]['custom_id'], self.texts.pop(0))]


class FreshRetryTests(Base):
    """#284 review S1: a validation retry must get a NEW answer on the batch path too. The collected answer it
    rejected is superseded (its ledger row stays settled -- it WAS billed), never handed out again; an open
    (unfinished) row is never superseded, so the normal path's no-double-submit guard is unchanged."""

    def test_fresh_call_supersedes_the_collected_answer_and_submits_anew(self):
        self.api.auto_end = True
        msg1, _ = self.call()
        msg2, problem = self.call(fresh=True)
        self.assertIsNone(problem)
        self.assertIsNotNone(msg2)
        self.assertEqual(len(self.api.submits), 2)                         # a new request was submitted
        rows = self.d1.batch_rows()
        self.assertEqual([r['status'] for r in rows], ['superseded', 'collected'])
        self.assertIsNotNone(rows[0]['result_json'])                       # the old answer is kept for audit
        led = self.d1.ledger_rows()
        self.assertEqual([r['kind'] for r in led], ['call', 'call'])       # the superseded row's cost stays settled (not released)

    def test_normal_call_after_a_supersede_reuses_the_new_answer(self):
        self.api.auto_end = True
        self.call()
        self.call(fresh=True)
        n = len(self.api.submits)
        msg, problem = self.call(session=self.new_session())
        self.assertIsNone(problem)
        self.assertIsNotNone(msg)
        self.assertEqual(len(self.api.submits), n)                         # the replacement is reused, not a third submit

    def test_fresh_call_never_supersedes_an_open_row(self):
        self.call()                                                        # in progress, not collected
        msg, problem = self.call(fresh=True)
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.api.submits), 1)                         # still one request: it may yet be billed
        self.assertEqual(self.d1.batch_rows()[0]['status'], 'submitted')

    def test_deliberate_ask_retry_gets_a_new_answer_on_the_batch_path(self):
        bad = json.dumps({'vote': 'bogus', 'reason': 'だめな票です。', 'evidence_quote': None})
        good = json.dumps({'vote': 'approve', 'reason': '事実に基づく短い理由です。', 'evidence_quote': None}, ensure_ascii=False)
        api = ScriptedBatchAPI([bad, good])

        def sync_llm(params):
            raise AssertionError('the synchronous LLM must not be called on the batch path')
        ctx = ds.Ctx(sync_llm, self.ledger, self.logs.append, batch_api=api)
        vote, problem = ds.ask(ctx, 'shiro', '候補の本文です。', '候補の本文です。', {'identity_key': 'a.example/'})
        self.assertIsNone(problem)
        self.assertEqual(vote['vote'], 'approve')                          # the SECOND (new) answer, not the rejected one
        self.assertEqual(len(api.submits), 2)
        self.assertEqual([r['status'] for r in self.d1.batch_rows()], ['superseded', 'collected'])
        self.assertEqual([r['stage'] for r in self.d1.batch_rows()], ['deliberate:shiro'] * 2)


TRIAGE_OK = json.dumps({'r': [{'i': 1, 'v': 'p', 'kd': '-', 'sk': 'i', 'ad': 'n', 'aq': None, 'sc': 's',
                                'fr': 'a', 'ex': '-', 'rt': 'c', 'rq': None, 'cf': 'h', 'cat': ['libraries'], 'r': ''}]})
DESCRIBE_OK = json.dumps({'r': [{'i': 1, 'dj': '小さな工房のサイト。', 'de': 'A small workshop site.', 'lj': None,
                                 'le': None, 'ev': [], 'tg': ['工芸|craft'], 'cc': None, 'rc': None, 'q': None}]},
                         ensure_ascii=False)
MISSING = json.dumps({'r': []})          # a well-formed answer with NO item for the candidate: 'missing from response'


class JudgeFreshRetryTests(Base):
    """#284 review round 2 (S1): judge_stage.run_stage's retry had no fresh concept, so for a 1-item chunk whose
    retry params are unchanged (not truncated, not quality -- e.g. a missing / invalid item) the batch path handed
    the SAME collected answer back and the retry was a no-op. describe_row is always 1 item, so every describe /
    describe-after-approve / requalify retry hit this. The retry now submits fresh, like deliberate_stage.ask,
    and stays exactly one retry per item."""

    def _ctx(self, api):
        def sync_llm(params):
            raise AssertionError('the synchronous LLM must not be called on the batch path')
        return js.Ctx(sync_llm, self.ledger, self.logs.append, judge.load_categories(), batch_api=api)

    def _cand(self, key='a.example/'):
        return {'id': key, 'url': 'https://' + key, 'title': 't', 'meta_description': 'm', 'lang': 'ja',
                'body_excerpt': '小さな工房の紹介ページです。作品を公開しています。', 'features': {}}

    def test_run_stage_retry_with_unchanged_params_gets_a_new_answer(self):
        api = ScriptedBatchAPI([MISSING, TRIAGE_OK])
        ctx = self._ctx(api)
        out = js.run_stage(ctx, 'triage', js.TRIAGE_MODEL, [(self._cand(), None, None)])
        self.assertIsNone(out[0][1])
        self.assertEqual(out[0][0]['spam']['verdict'], 'pass')             # the SECOND (new) answer was used
        self.assertEqual(len(api.submits), 2)
        self.assertEqual([r['status'] for r in self.d1.batch_rows()], ['superseded', 'collected'])

    def test_run_stage_retry_is_bounded_to_one_fresh_retry(self):
        api = ScriptedBatchAPI([MISSING, MISSING, MISSING])
        ctx = self._ctx(api)
        out = js.run_stage(ctx, 'triage', js.TRIAGE_MODEL, [(self._cand(), None, None)])
        self.assertEqual(out[0], (None, 'missing from response'))          # the retry's failure is the result...
        self.assertEqual(len(api.submits), 2)                              # ...and there is no third submit (no loop)
        self.assertEqual(len(api.texts), 1)                                # the third scripted answer was never fetched

    def test_describe_row_retry_gets_a_new_answer(self):
        api = ScriptedBatchAPI([MISSING, DESCRIBE_OK])
        ctx = self._ctx(api)
        row = {'identity_key': 'a.example/', 'url': 'https://a.example/', 'final_url': None, 'title': '工房',
               'description': 'about', 'lang': 'ja', 'text_head': '小さな工房の紹介ページです。作品を公開しています。',
               'flags': '{}', 'spam_verdict': 'pass', 'spam_kind': 'none', 'spam_reason': 'ok',
               'categories': json.dumps(['libraries']), 'adult': 'no', 'site_scope': 'standalone',
               'site_kind': 'business', 'site_kind_reason': 'stored', 'freshness': 'active', 'exempt': 'none',
               'confidence': 'high'}
        out, problem = js.describe_row(ctx, row)
        self.assertIsNone(problem)
        self.assertIsNotNone(out)
        self.assertEqual(out['description_ja'], '小さな工房のサイト。')    # the fresh second answer, not the missing first
        self.assertEqual(len(api.submits), 2)
        self.assertEqual([r['status'] for r in self.d1.batch_rows()], ['superseded', 'collected'])
        self.assertTrue(all(r['stage'] == 'describe' for r in self.d1.batch_rows()))


class JudgeStageWiringTests(Base):
    def test_judge_stage_call_uses_the_batch_path_when_batch_api_is_set(self):
        def sync_llm(params):
            raise AssertionError('the synchronous LLM must not be called on the batch path')
        ctx = js.Ctx(sync_llm, self.ledger, self.logs.append, judge.load_categories(), batch_api=self.api)
        cand = {'id': 'a.example/', 'url': 'https://a.example/', 'title': 't', 'meta_description': 'm',
                'lang': 'ja', 'body_excerpt': '小さな工房の紹介ページです。作品を公開しています。', 'features': {}}
        msg, problem = js.call(ctx, 'triage', js.TRIAGE_MODEL, [(cand, None)])
        self.assertEqual((msg, problem), (None, bs.BATCH_PENDING))
        self.assertEqual(len(self.api.submits), 1)
        self.assertIsNotNone(ctx.batch_session)
        led = self.d1.ledger_rows()
        self.assertEqual((led[0]['kind'], led[0]['mode']), ('reserve', 'batch'))   # reserved on the batch (half-price) terms
        self.assertGreater(led[0]['cost_usd'], 0)
        row = self.row('submitted')
        self.assertEqual(json.loads(row['identity_keys']), ['a.example/'])

    def test_judge_stage_stop_reason_for_a_missing_key_is_not_api_refused(self):
        """#284 review round 2 (N2): judge_stage wrapped every BatchRefused as 'API refused the request: ...',
        so a missing API key stopped the run with the self-contradictory 'API refused: not an API refusal'."""
        def sync_llm(params):
            raise AssertionError('the synchronous LLM must not be called on the batch path')
        self.api.submit_errors = [SystemExit('ANTHROPIC_API_KEY is not set (load it from the env file; see docs)')]
        ctx = js.Ctx(sync_llm, self.ledger, self.logs.append, judge.load_categories(), batch_api=self.api)
        cand = {'id': 'a.example/', 'url': 'https://a.example/', 'title': 't', 'meta_description': 'm',
                'lang': 'ja', 'body_excerpt': '小さな工房の紹介ページです。作品を公開しています。', 'features': {}}
        with self.assertRaises(js.BudgetExceeded):
            js.call(ctx, 'triage', js.TRIAGE_MODEL, [(cand, None)])
        self.assertFalse(ctx.stop.startswith('API refused'), ctx.stop)
        self.assertIn('local configuration error', ctx.stop)
        self.assertFalse(js.llm_unavailable(ctx.stop))                     # not an API-side unavailability either (#308)

    def test_deliberate_stage_stop_reason_for_a_missing_key_is_not_api_refused(self):
        """#284 review round 2 (N2): deliberate_stage.one_call had the same uniform 'API refused' wrapping."""
        def sync_llm(params):
            raise AssertionError('the synchronous LLM must not be called on the batch path')
        self.api.submit_errors = [SystemExit('ANTHROPIC_API_KEY is not set (load it from the env file; see docs)')]
        ctx = ds.Ctx(sync_llm, self.ledger, self.logs.append, batch_api=self.api)
        with self.assertRaises(js.BudgetExceeded):
            ds.one_call(ctx, 'shiro', '候補の本文です。', 'deliberate:shiro')
        self.assertFalse(ctx.stop.startswith('API refused'), ctx.stop)
        self.assertIn('local configuration error', ctx.stop)


class StageAPI:
    """A batch transport for the full-stage wiring tests (#284 review S4): cats vote approve, triage passes with
    the leaf category, describe answers a valid description. Which kinds of batch have 'ended' is configurable,
    so a test can hold exactly one kind (the cats / the describe) in progress."""

    def __init__(self, ended=('cat', 'triage', 'describe')):
        self.submits, self.batches, self.n = [], {}, 0
        self.ended = set(ended)

    @staticmethod
    def _kind(params):
        sysm = params['system'][0]['text']
        if '白猫' in sysm or '黒猫' in sysm or 'よもぎ猫' in sysm:
            return 'cat'
        return 'triage' if 'STAGE 1' in sysm else 'describe'

    def submit(self, requests):
        self.submits.append(requests)
        self.n += 1
        bid = f'msgbatch_{self.n}'
        self.batches[bid] = (self._kind(requests[0]['params']), requests[0]['custom_id'])
        return {'id': bid}

    def status(self, batch_id):
        kind, _cid = self.batches[batch_id]
        return {'id': batch_id, 'processing_status': 'ended' if kind in self.ended else 'in_progress',
                'results_url': 'fake://results'}

    def results(self, batch_id, batch):
        kind, cid = self.batches[batch_id]
        if kind == 'cat':
            text = json.dumps({'vote': 'approve', 'reason': '事実に基づく短い理由です。', 'evidence_quote': None}, ensure_ascii=False)
        elif kind == 'triage':
            text = json.dumps({'r': [{'i': 1, 'v': 'p', 'kd': '-', 'sk': 'i', 'ad': 'n', 'aq': None, 'sc': 's',
                                      'fr': 'a', 'ex': '-', 'rt': 'c', 'rq': None, 'cf': 'h', 'cat': ['libraries'], 'r': ''}]})
        else:
            text = json.dumps({'r': [{'i': 1, 'dj': '小さな工房のサイト。', 'de': 'A small workshop site.', 'lj': None,
                                      'le': None, 'ev': [], 'tg': ['工芸|craft'], 'cc': None, 'rc': None, 'q': None}]},
                              ensure_ascii=False)
        return [{'custom_id': cid, 'result': {'type': 'succeeded',
                                              'message': {'content': [{'type': 'text', 'text': text}],
                                                          'usage': {'input_tokens': 1000, 'output_tokens': 100}}}}]

    def kinds(self):
        return [self._kind(r[0]['params']) for r in self.submits]


class StageWiringTests(unittest.TestCase):
    """#284 review S4: the batch_pending wiring of the paths beyond judge_stage.call -- the deliberation cats
    (one_call / ask), describe-after-approve, and requalify -- on the full production-shaped FakeD1."""

    def setUp(self):
        sys.path.insert(0, str(ROOT / 'tests'))
        from test_enrich_publish_stage import FakeD1 as FullD1, add_candidate
        self.FullD1, self.add_candidate = FullD1, add_candidate
        self.d1, self.logs = FullD1(), []

        def sync_llm(params):
            raise AssertionError('the synchronous LLM must not be called on the batch path')
        self.llm = sync_llm

    def add(self, key, **kw):
        kw.setdefault('review_state', 'pending')
        kw.setdefault('input_hash', 'h-' + key)
        kw.setdefault('text_head', '小さな工房の紹介ページです。作品を公開しています。')
        kw.setdefault('flags', '{}')
        self.add_candidate(self.d1, key, **kw)

    def batch_stages(self):
        return [r[0] for r in self.d1.db.execute('SELECT stage FROM llm_batches ORDER BY rowid')]

    def test_deliberate_cats_batch_pending_gives_the_claim_back(self):
        self.add('a.example.jp', state='candidate', review_reason='not_pass')
        api = StageAPI(ended=())                                           # no batch ever ends
        s = ds.run(self.d1, limit=10, apply=True, log=self.logs.append, llm=self.llm, batch_api=api)
        self.assertEqual((s['batch_pending'], s['deliberated'], s['batch_submits']), (1, 0, 1))
        self.assertEqual(api.kinds(), ['cat'])                             # only the first cat was submitted, then the row waited
        self.assertEqual(self.batch_stages(), ['deliberate:shiro'])
        self.assertEqual(self.d1.db.execute('SELECT COUNT(*) FROM deliberations').fetchone()[0], 0)   # claim given back
        self.assertEqual(self.d1.one('SELECT state FROM url_progress WHERE identity_key=?', ('a.example.jp/',))[0], 'candidate')

    def test_deliberate_describe_after_approve_batch_pending(self):
        self.add('nodesc.example.jp', state='candidate', review_reason='no_description',
                 description_ja=None, description_en=None)
        api = StageAPI(ended=('cat', 'triage'))                            # the cats finish; the describe does not
        s = ds.run(self.d1, limit=10, apply=True, log=self.logs.append, llm=self.llm, batch_api=api)
        self.assertEqual(api.kinds(), ['cat', 'cat', 'cat', 'describe'])
        self.assertEqual(self.batch_stages(), ['deliberate:shiro', 'deliberate:kuro', 'deliberate:yomogi', 'describe'])
        self.assertEqual((s['deliberated'], s['described'], s['batch_submits']), (0, 0, 4))   # S5: both sessions counted
        self.assertEqual(self.d1.db.execute('SELECT COUNT(*) FROM deliberations').fetchone()[0], 0)   # claim given back, voted again later
        r = self.d1.one('SELECT state FROM url_progress WHERE identity_key=?', ('nodesc.example.jp/',))
        self.assertEqual(r[0], 'candidate')

    def test_requalify_batch_pending_counts_no_attempt(self):
        self.add('a.example.jp', state='candidate', review_reason='gate:quality_tags', tags=json.dumps(['craft']))
        api = StageAPI(ended=())
        s = js.requalify(self.d1, limit=5, apply=True, log=self.logs.append, llm=self.llm, batch_api=api)
        self.assertEqual((s['selected'], s['batch_pending'], s['batch_submits']), (1, 1, 1))   # S5: requalify reports it too
        self.assertEqual(api.kinds(), ['describe'])
        self.assertEqual(self.batch_stages(), ['describe'])
        notes = self.d1.one('SELECT notes FROM url_candidates WHERE identity_key=?', ('a.example.jp/',))[0]
        self.assertNotIn('requalify_attempts', notes or '')                # a pending batch is not an attempt
        self.assertEqual(self.d1.one('SELECT state FROM url_progress WHERE identity_key=?', ('a.example.jp/',))[0], 'candidate')


if __name__ == '__main__':
    unittest.main()

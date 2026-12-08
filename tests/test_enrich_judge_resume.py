"""#393: the judge stage on the batch path keeps a 'reviewing' claim only while a request is in flight, collects its own
batches on a later run, and the runner's pre-flight lets that run start. Fake D1 (the repo's real migrations) and a fake
batch transport; no network, no production D1."""
import datetime
import json
import re
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT / 'tests'))
import enrich_online as eo
from enrich import judge_stage as js
from test_enrich_judge_stage import FakeLLM
from test_enrich_publish_stage import FakeD1, add_candidate

bs = js.batch_stage
REAL_TODAY = datetime.date.today()


class API:
    """Batch transport answering with FakeLLM. `held` = predicate (stage, urls) of batches that stay in progress."""

    def __init__(self):
        self.llm, self.batches, self.sent = FakeLLM(), {}, []
        self.held = lambda stage, urls: False
        self.omit = set()          # urls left out of a multi-item triage answer
        self.lost = set()          # (stage, url) left out of every answer, single-item ones included
        self.down = None           # 'status' / 'results': that call raises self.error
        self.error = SystemExit('API error 529 on GET batches: overloaded')

    def submit(self, requests):
        params = requests[0]['params']
        stage = 'triage' if 'STAGE 1' in params['system'][0]['text'] else 'describe'
        urls = tuple(re.findall(r'url: (\S+)', params['messages'][0]['content']))
        bid = f'msgbatch_{len(self.batches) + 1}'
        self.batches[bid] = (stage, urls, requests[0]['custom_id'], params)
        self.sent.append((stage, urls))
        return {'id': bid}

    def status(self, batch_id):
        if self.down == 'status':
            raise self.error
        stage, urls, _cid, _params = self.batches[batch_id]
        return {'id': batch_id, 'processing_status': 'in_progress' if self.held(stage, urls) else 'ended'}

    def results(self, batch_id, batch):
        stage, urls, cid, params = self.batches[batch_id]
        if self.down == 'results':
            raise self.error
        msg = self.llm(params)
        omit = self.omit if stage == 'triage' and len(urls) > 1 else set()
        omit = omit | {u for s, u in self.lost if s == stage}
        if omit:
            body = json.loads(msg['content'][0]['text'])
            body['r'] = [it for it, u in zip(body['r'], urls) if u not in omit]
            msg['content'][0]['text'] = json.dumps(body)
        return [{'custom_id': cid, 'result': {'type': 'succeeded', 'message': msg}}]


def url(host):
    return f'https://{host}.example.jp/'


class Base(unittest.TestCase):
    def setUp(self):
        self.d1, self.api, self.logs = FakeD1(), API(), []

    def add(self, *hosts, state='fetched'):
        for h in hosts:
            add_candidate(self.d1, f'{h}.example.jp', state=state, review_state=None, description_ja=None, description_en=None,
                          spam_verdict=None, categories=None, tags=None, title=f'{h} の部屋', description='about', lang='ja',
                          text_head='小さな工房の紹介ページです。作品を公開しています。', flags='{}')

    def run_judge(self, limit=100):
        return js.run(self.d1, limit=limit, apply=True, log=self.logs.append, llm=self.api.llm, batch_api=self.api)

    def age(self):
        """31 minutes pass: the rows and the judge's claim marks keep their relation."""
        self.d1.db.execute("UPDATE url_progress SET updated_at=datetime(updated_at,'-31 minutes')")
        self.d1.db.execute("UPDATE discovery_cursors SET cursor_value=datetime(cursor_value,'-31 minutes') WHERE source='judge-claim'")
        self.d1.db.execute("UPDATE url_candidates SET updated_at=datetime(updated_at,'-31 minutes')")
        self.d1.db.execute("UPDATE llm_batches SET created_at=strftime('%Y-%m-%dT%H:%M:%SZ',created_at,'-31 minutes')")

    def count(self, state):
        return self.d1.one('SELECT COUNT(*) FROM url_progress WHERE state=? AND identity_key LIKE ?', (state, '%.example.jp/'))[0]

    def state(self, host):
        return self.d1.one('SELECT state FROM url_progress WHERE identity_key=?', (f'{host}.example.jp/',))[0]

    def sent(self, stage):
        return [u for s, u in self.api.sent if s == stage]

    def open_reserves(self):
        return self.d1.one("SELECT COUNT(*) FROM llm_ledger WHERE kind='reserve'")[0]


class ClaimTests(Base):
    def test_rows_that_cannot_be_sent_are_never_left_claimed(self):
        self.add(*[f'r{i:02d}' for i in range(15)])
        self.api.held = lambda stage, urls: True
        with mock.patch.object(bs, 'MAX_OPEN_BATCHES', 1):
            s = self.run_judge()
        self.assertEqual((self.count('reviewing'), self.count('fetched')), (5, 10))
        self.assertEqual((s['batch_pending'], s['batch_deferred'], len(self.api.sent)), (5, 10, 1))

    def test_describe_blocked_by_the_cap_gives_the_claim_back_and_reuses_the_paid_triage(self):
        self.add('a', 'b', 'c', 'd', 'e')
        self.api.held = lambda stage, urls: True
        self.run_judge()
        self.d1.db.execute("INSERT INTO llm_batches (batch_id,custom_id,stage,run,identity_keys,input_hash,model,status,created_at,updated_at) "
                           "VALUES ('other','other','deliberate:shiro','x','[]','x','m','submitted',"
                           "strftime('%Y-%m-%dT%H:%M:%SZ','now'),strftime('%Y-%m-%dT%H:%M:%SZ','now'))")
        self.api.held = lambda stage, urls: False
        self.age()
        with mock.patch.object(bs, 'MAX_OPEN_BATCHES', 1):
            s = self.run_judge()
        self.assertEqual((s['batch_unsent'], self.count('fetched'), self.count('reviewing')), (5, 5, 0))
        self.add('0new')                                    # sorts first: the old chunk boundary would move
        s = self.run_judge()
        self.assertEqual(self.count('approved'), 6)
        self.assertEqual([len(u) for u in self.sent('triage')], [5, 1])   # the 5-row triage was not sent again
        self.assertEqual(s['selected'], 6)


class ResumeTests(Base):
    def test_waiting_batch_is_collected_first_even_when_new_rows_sort_before_it(self):
        self.add('m1', 'm2', 'm3', 'm4', 'm5')
        self.api.held = lambda stage, urls: True
        self.run_judge(limit=5)
        self.add('a1', 'a2', 'a3', 'a4', 'a5')
        self.api.held = lambda stage, urls: url('a1') in urls
        self.age()
        self.run_judge(limit=5)
        self.assertEqual([self.state(h) for h in ('m1', 'm5', 'a1')], ['approved', 'approved', 'fetched'])
        self.assertEqual(len(self.sent('triage')), 1)

    def test_retry_of_one_item_is_sent_once_however_many_runs_it_takes(self):
        self.add('a', 'b', 'c', 'd', 'e')
        self.api.omit = {url('b'), url('d')}
        self.api.held = lambda stage, urls: urls == (url('d'),)     # b's retry ends, d's stays in flight
        self.run_judge()
        for _ in range(3):
            self.age()
            self.run_judge()
        self.assertEqual(self.count('reviewing'), 5)
        self.assertEqual((self.sent('triage').count((url('b'),)), self.sent('triage').count((url('d'),))), (1, 1))
        self.api.held = lambda stage, urls: False
        self.age()
        self.run_judge()
        self.assertEqual(self.count('approved'), 5)
        self.assertEqual(self.open_reserves(), 0)

    def test_chunk_with_an_already_written_row_is_resumed_without_rewriting_it(self):
        self.add('a', 'b', 'c', 'spam1', 'd')
        self.api.held = lambda stage, urls: stage == 'describe'
        self.run_judge()
        self.assertEqual((self.state('spam1'), self.count('reviewing')), ('rejected', 4))
        self.api.held = lambda stage, urls: False
        self.age()
        before = dict(self.d1.one("SELECT * FROM url_candidates WHERE identity_key='spam1.example.jp/'"))
        s = self.run_judge()
        self.assertEqual((self.count('approved'), s['judged'], len(self.api.sent)), (4, 4, 2))
        self.assertEqual(dict(self.d1.one("SELECT * FROM url_candidates WHERE identity_key='spam1.example.jp/'")), before)

    def test_batch_that_ended_while_the_runner_was_off_for_days_is_collected_not_discarded(self):
        self.add('a', 'b', 'c', 'd', 'e')
        self.api.held = lambda stage, urls: True
        self.run_judge()
        self.d1.db.execute("UPDATE llm_batches SET created_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','-48 hours')")
        self.api.held = lambda stage, urls: False
        self.age()
        self.run_judge()
        self.assertEqual(self.count('approved'), 5)
        self.assertEqual(len(self.sent('triage')), 1)
        self.assertEqual(self.d1.one("SELECT COUNT(*) FROM llm_batches WHERE status='expired'")[0], 0)
        self.assertEqual(self.open_reserves(), 0)


class SingleItemRetryTests(Base):
    def test_invalid_retry_collected_by_a_later_run_is_not_resent_for_ever(self):
        self.add('bad1')                                            # FakeLLM answers garbage for 'bad'
        self.api.held = lambda stage, urls: True
        self.run_judge()
        self.api.held = lambda stage, urls: False
        for _ in range(2):
            real = self.api.submit
            fresh = []

            def submit(requests, real=real):                        # a request sent now only ends on the next run
                out = real(requests)
                fresh.append(out['id'])
                return out
            status = self.api.status
            with mock.patch.object(self.api, 'submit', submit), mock.patch.object(
                    self.api, 'status', lambda b, status=status: {'processing_status': 'in_progress'} if b in fresh else status(b)):
                self.age()
                self.run_judge()
        self.assertEqual(len(self.api.sent), 2)
        self.assertEqual(self.d1.one("SELECT notes FROM url_candidates WHERE identity_key='bad1.example.jp/'")[0].split(';')[0], 'judge_attempts=1')


def days_later(n):
    """The runner's clock n days on (the date is part of the system prompt)."""
    class Later(datetime.date):
        @classmethod
        def today(cls):
            return REAL_TODAY + datetime.timedelta(days=n)
    fake = types.SimpleNamespace(date=Later, datetime=datetime.datetime, timezone=datetime.timezone, timedelta=datetime.timedelta)
    return mock.patch.object(js.judge, 'datetime', fake)


class NextDayTests(Base):
    def test_requests_sent_on_an_earlier_day_are_collected_not_sent_again(self):
        self.add('a', 'b', 'c', 'd', 'e')
        self.api.omit = {url('b')}
        self.api.held = lambda stage, urls: True
        self.run_judge()                                            # triage in flight
        self.api.held = lambda stage, urls: len(urls) == 1          # then the retry of b
        self.age()
        with days_later(1):
            self.run_judge()
        self.api.held = lambda stage, urls: stage == 'describe'
        self.age()
        with days_later(2):
            self.run_judge()
        self.api.held = lambda stage, urls: False
        self.age()
        with days_later(3):
            self.run_judge()
        self.assertEqual(self.count('approved'), 5)
        self.assertEqual([(s, len(u)) for s, u in self.api.sent], [('triage', 5), ('triage', 1), ('describe', 5)])


class Off(BaseException):
    """The machine is switched off: nothing after this point runs (not an Exception: no cleanup path catches it)."""


class SwitchedOffTests(Base):
    def go(self):
        out = []
        code, _s, _e = eo.run_pipeline(self.d1, stages=('judge',), apply=True, rounds=1, out=out.append, llm=self.api.llm,
                                       batch_api=self.api, bookmark_fn=lambda c: 'bm')
        return code, '\n'.join(map(str, out))

    def die_at(self, marker):
        """Run until the first statement containing `marker`, then drop dead."""
        real = self.d1.query

        def query(sql, params=()):
            if marker in sql:
                raise Off()
            return real(sql, params)
        with mock.patch.object(self.d1, 'query', query), self.assertRaises(Off):
            self.run_judge()
        self.age()

    def ledger(self):
        return sorted(r[0] for r in self.d1.db.execute('SELECT kind FROM llm_ledger'))

    def old_ledger(self):
        self.d1.db.execute("UPDATE llm_ledger SET ts=strftime('%Y-%m-%dT%H:%M:%SZ','now','-7 hours')")

    def test_off_between_claim_and_send_recovers_by_itself(self):
        self.add('a', 'b', 'c', 'd', 'e')
        self.die_at('INSERT INTO llm_ledger')
        self.assertEqual((self.count('reviewing'), len(self.api.sent)), (5, 0))
        code, text = self.go()
        self.assertEqual(code, 0, text)
        self.assertIn('claim 5 件を fetched に戻した', text)
        self.assertEqual(self.count('approved'), 5)

    def test_reviewing_without_the_judge_mark_still_stops_the_run(self):
        self.add('a', 'b', 'c', 'd', 'e')
        self.die_at('INSERT INTO llm_ledger')
        # something else rewrote one row afterwards (the old export): its mark no longer fits
        self.d1.db.execute("UPDATE url_progress SET updated_at='2000-01-01 00:00:00' WHERE identity_key='a.example.jp/'")
        self.add('old', state='reviewing')
        self.age_only('old')
        code, text = self.go()
        self.assertEqual(code, 1, text)
        self.assertEqual(eo.stale_reviewing(self.d1), ['a.example.jp/', 'old.example.jp/'])
        self.assertEqual((self.count('reviewing'), len(self.api.sent)), (6, 0))   # a stopped run writes nothing

    def age_only(self, host):
        self.d1.db.execute("UPDATE url_progress SET updated_at='2000-01-01 00:00:00' WHERE identity_key=?", (f'{host}.example.jp/',))

    def test_off_between_reserve_and_batch_row_counts_the_money_and_goes_on(self):
        self.add('a', 'b', 'c', 'd', 'e')
        self.die_at('INSERT INTO llm_batches')
        self.assertEqual((self.ledger(), len(self.api.sent)), (['reserve'], 0))
        self.old_ledger()
        code, text = self.go()
        self.assertEqual(code, 0, text)
        self.assertEqual(self.count('approved'), 5)
        self.assertNotIn('release', self.ledger())
        self.assertNotIn('reserve', self.ledger())

    def test_off_while_the_submit_is_unanswered_is_counted_as_spent_after_25h(self):
        self.add('a', 'b', 'c', 'd', 'e')
        self.die_at('SET batch_id=?')                          # the API took it; the id was never stored
        self.d1.db.execute("UPDATE llm_batches SET created_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','-26 hours')")
        self.old_ledger()
        code, text = self.go()
        self.assertEqual(code, 0, text)
        self.assertEqual(self.count('approved'), 5)
        self.assertNotIn('release', self.ledger())
        self.assertNotIn('reserve', self.ledger())

    def test_off_between_the_ledger_write_and_the_batch_row_does_not_jam(self):
        self.add('a', 'b', 'c', 'd', 'e')
        self.api.held = lambda stage, urls: True
        self.run_judge()
        # the sweep counted the money, then the machine went off before closing the row; next time the API says expired
        self.d1.db.execute("UPDATE llm_ledger SET kind='call'")
        real = self.api.results
        self.api.held = lambda stage, urls: False
        self.age()
        with mock.patch.object(self.api, 'results', lambda b, batch: [dict(real(b, batch)[0], result={'type': 'expired'})]
                               if b == 'msgbatch_1' else real(b, batch)):
            code, text = self.go()
        self.assertEqual(code, 0, text)
        self.assertEqual(self.count('approved'), 5)

    def test_finished_rows_leave_no_marks_behind(self):
        self.add('a', 'b')
        self.run_judge()
        self.go()
        self.assertEqual(self.d1.one("SELECT COUNT(*) FROM discovery_cursors WHERE source='judge-claim'")[0], 0)


class FailedRowTests(Base):
    """A row that failed once must really ask again, and its new request is the one that gets read."""

    def attempts(self, host):
        return js.attempts_of(self.d1.one('SELECT notes FROM url_candidates WHERE identity_key=?', (f'{host}.example.jp/',))[0])

    def asked(self, stage, host):
        return sum(1 for s, u in self.api.sent if s == stage and url(host) in u)

    def test_new_request_of_a_failed_row_is_read_instead_of_its_parent_chunk(self):
        self.add('a', 'b', 'c', 'd', 'e')
        self.api.lost = {('describe', url('b'))}
        self.run_judge()
        self.assertEqual((self.state('b'), self.attempts('b'), self.count('approved')), ('fetched', 1, 4))
        self.api.lost = set()
        self.api.held = lambda stage, urls: True
        self.age()
        with days_later(3):
            self.run_judge()                                        # b alone, sent with that day's prompt
        newest = list(self.api.batches.values())[-1]
        self.assertIn(f'Today is {REAL_TODAY + datetime.timedelta(days=3)}.', newest[3]['system'][0]['text'])
        self.assertEqual(self.asked('triage', 'b'), 2)
        self.api.held = lambda stage, urls: False
        self.d1.db.execute("UPDATE llm_batches SET created_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','+3 days') WHERE status='submitted'")
        self.d1.db.execute("UPDATE url_progress SET updated_at=datetime(updated_at,'-31 minutes')")
        with days_later(3):
            self.run_judge()
        self.assertEqual(self.state('b'), 'approved')
        self.assertEqual((self.asked('triage', 'b'), self.asked('describe', 'b')), (2, 3))   # its describe was asked anew

    def test_every_attempt_of_a_failing_row_sends_new_requests(self):
        self.add('a', 'b', 'c', 'd', 'e')
        self.api.lost = {('triage', url('b'))}
        sent = []
        for _ in range(3):
            before = self.asked('triage', 'b')
            self.run_judge()
            sent.append(self.asked('triage', 'b') - before)
            self.age()
        self.assertEqual((self.state('b'), self.attempts('b')), ('failed', 3))
        self.assertEqual(sent, [2, 2, 2])                           # a request and its one retry, every time


class UnreachableSweepTests(Base):
    def off_for_two_days(self):
        self.add('a', 'b', 'c', 'd', 'e')
        self.api.held = lambda stage, urls: True
        self.run_judge()
        self.api.held = lambda stage, urls: False
        self.age()
        self.d1.db.execute("UPDATE llm_batches SET created_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','-48 hours')")

    def statuses(self):
        return sorted(r[0] for r in self.d1.db.execute('SELECT status FROM llm_batches'))

    def test_a_temporary_api_failure_keeps_the_paid_batch_for_the_next_run(self):
        for down in ('status', 'results'):
            with self.subTest(down):
                self.setUp()
                self.off_for_two_days()
                self.api.down = down
                self.run_judge()
                self.assertEqual((self.statuses(), len(self.api.sent), self.count('reviewing')), (['submitted'], 1, 5))
                self.api.down = None
                self.age()
                self.run_judge()
                self.assertEqual(self.count('approved'), 5)
                self.assertEqual(len(self.sent('triage')), 1)

    def test_gone_or_past_retention_is_closed_and_counted(self):
        for error, hours in ((SystemExit('API error 404 on GET batches: not_found_error'), 48), (None, 31 * 24)):
            with self.subTest(hours=hours):
                self.setUp()
                self.off_for_two_days()
                self.d1.db.execute(f"UPDATE llm_batches SET created_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','-{hours} hours')")
                self.api.down, self.api.error = 'status', error or self.api.error
                self.run_judge()
                self.assertIn('expired', self.statuses())
                self.assertEqual(self.d1.one("SELECT COUNT(*) FROM llm_ledger WHERE kind='release'")[0], 0)

    def test_released_then_succeeded_is_billed_not_stuck(self):
        self.add('a', 'b', 'c', 'd', 'e')
        self.api.held = lambda stage, urls: True
        self.run_judge()
        self.d1.db.execute("UPDATE llm_ledger SET kind='release', cost_usd=0")   # switched off before the row was closed
        self.api.held = lambda stage, urls: False
        self.age()
        self.run_judge()
        self.assertEqual(self.count('approved'), 5)
        self.assertEqual(self.d1.one("SELECT COUNT(*) FROM llm_ledger WHERE kind='release'")[0], 0)


class PreflightTests(Base):
    def stale_state(self):
        """Production shape of #393: one chunk really waiting, other rows claimed although nothing was sent."""
        self.add('a', 'b', 'c', 'd', 'e')
        self.api.held = lambda stage, urls: True
        self.run_judge()
        self.add('u1', 'u2', state='reviewing')
        self.age()

    def go(self):
        out = []
        code, _s, _e = eo.run_pipeline(self.d1, stages=('judge',), apply=True, rounds=1, out=out.append, llm=self.api.llm,
                                       batch_api=self.api, bookmark_fn=lambda c: 'bm')
        return code, '\n'.join(map(str, out))

    def test_a_run_that_does_not_start_leaves_the_ledger_alone(self):
        self.stale_state()
        self.d1.db.execute("INSERT INTO llm_ledger(id,ts,kind,cost_usd) VALUES('old', strftime('%Y-%m-%dT%H:%M:%SZ','now','-7 hours'), 'reserve', 0.5)")
        self.assertEqual(self.go()[0], 1)
        self.assertEqual(self.d1.one("SELECT kind FROM llm_ledger WHERE id='old'")[0], 'reserve')

    def test_unsent_old_claims_still_stop_the_run_but_sent_ones_do_not(self):
        self.stale_state()
        self.assertEqual(eo.stale_reviewing(self.d1), ['u1.example.jp/', 'u2.example.jp/'])
        self.assertEqual(self.go()[0], 1)

    def test_documented_recovery_sql_frees_only_unsent_rows_and_the_next_run_collects(self):
        self.stale_state()
        doc = (ROOT / 'docs' / 'operations' / 'enrich.md').read_text(encoding='utf-8')
        sql = [b for b in re.findall(r'```sql\n(.*?)```', doc, re.S) if 'llm_batches' in b]
        self.assertEqual(len(sql), 1)
        ledger = [tuple(r) for r in self.d1.db.execute('SELECT * FROM llm_ledger')]
        self.d1.db.execute(sql[0])
        self.assertEqual((self.count('reviewing'), self.count('fetched')), (5, 2))
        self.assertEqual([tuple(r) for r in self.d1.db.execute('SELECT * FROM llm_ledger')], ledger)
        self.api.held = lambda stage, urls: False
        code, text = self.go()
        self.assertEqual(code, 0, text)
        self.assertEqual(self.count('approved'), 7)
        self.assertEqual([len(u) for u in self.sent('triage')], [5, 2])


if __name__ == '__main__':
    unittest.main()

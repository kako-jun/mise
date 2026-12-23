"""Common Message Batches plumbing for the online enrichment pipeline (#284): submit -> (other rows go on) -> collect.

Used by judge_stage.call (triage / describe / requalify, which is describe_row) and deliberate_stage.one_call (the three cats).
State lives ONLY in production D1: one llm_batches row per request (migration 0044) plus the usual llm_ledger reservation.
No local file is read or written. The batch transport is an injectable seam (submit / status / results), so tests use a fake
batch API and a fake D1; the default transport is AnthropicBatchClient (judge.http, the repo's own HTTP).

Money: the caller computes the worst case with judge.worst_case(..., batch=True) (half price) and this module reserves it
(mode='batch') BEFORE submitting, then settles the same ledger row with judge.usage_cost(..., batch=True) when the result is
collected. errored / expired / canceled requests are not billed by the API, so their reservation is released. A settle that
fails raises the ledger's LedgerSettleError unchanged (the reservation stays; the runner stops with exit 5).

No double submit: before submitting, an unfinished llm_batches row with the same input_hash (the hash of the exact params)
is collected / polled instead. The params hash alone is NOT enough (#284 review): the judge chunk is built from the fetch
order of the moment, so the same candidate row can land in a differently composed chunk (different params, different hash)
on a later run. call() therefore ALSO looks up an unfinished row of the same stage whose identity_keys overlap the
caller's: if one exists it is polled / collected instead of submitting anything new, so a row that was already sent is
never sent twice just because the chunk boundary moved. The collected answer of that row is handed to the caller ONLY
when its identity_keys are exactly the caller's, in the same order (#284 review round 2, M1): the judge stage maps a
response's items onto the current chunk BY POSITION (no custom_id matching), so an answer to a shifted or reordered
chunk would be written onto the wrong rows. An overlapping-but-different row is only collected / settled, and the
caller gets BATCH_PENDING; once it is collected, the next call submits the caller's own chunk properly. A batch that
is not ended yet yields the problem BATCH_PENDING:
the caller leaves its rows claimed ('reviewing' / the deliberation lease) and moves on to other rows; a later run
re-enters the same call, finds the llm_batches row and collects it then. Resend condition: the API reports the request
expired / canceled, or a row stays 'submitted' / 'submit_unknown' for more than EXPIRY_HOURS (the API's own limit is 24h,
+1h grace) -- then the row is marked 'expired' and the request may be submitted again. The reservation of a request that
may or may not have been billed ('submit_unknown', or a sweep that cannot learn the outcome) is counted as spent, never
released (#393: a runner that is switched off must not make the ledger say less than the bill).

Orphan sweep: an unfinished row whose params are never built again (the chunk moved on, the row left the queue) would
otherwise sit open forever -- its reservation is excluded from the runner's stale-reserve guard, so nothing would ever
free it and open rows could pile up to MAX_OPEN_BATCHES and jam the stage for good. Every BatchSession therefore sweeps
llm_batches ONCE (the judge stage: when it starts; otherwise on the first call): every open row older than EXPIRY_HOURS
is collected or expired, whether or not any later call would have re-entered its hash. The sweep is what guarantees a row
is closed even when the same request is never asked for again.
"""
import hashlib
import json
import os
import sys
import uuid

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
for _sub in ("scripts/pipeline", "scripts/llm"):
    _p = os.path.join(ROOT, _sub)
    if _p not in sys.path:
        sys.path.insert(0, _p)
import judge  # noqa: E402

BATCH_PENDING = "batch:pending"          # problem marker: submitted (or still running); not a failure, no attempt is counted
BATCH_EXPIRED = "batch:expired"          # internal marker: the request may be submitted again (reservation already released)
MAX_OPEN_BATCHES = 20                    # distinct unfinished batch ids in D1, across runs (bounds API queue + reserved money)
DELIBERATE_RESERVED_BATCHES = 8          # of those 20, slots only the deliberation (3 cats) may use: triage / describe stop at 20 - 8 (#428)
DELIBERATE_STAGE_PREFIX = "deliberate:"  # llm_batches.stage of a cat's request ("deliberate:shiro" ...)
MAX_SUBMITS_PER_RUN = 100                # new batches ONE STAGE RUN may submit in total (counted in D1 by llm_batches.run, see _submit)
EXPIRY_HOURS = 25                        # API batches end within 24h; +1h grace before a stuck row is treated as expired
RETENTION_DAYS = 29                      # the API keeps results this long: after that an unreachable batch is given up
OPEN_STATUSES = ("submitted", "submit_unknown")
D1_NOW = "strftime('%Y-%m-%dT%H:%M:%SZ','now')"


class BatchRefused(Exception):
    """The submit was not queued: nothing was billed and the reservation has been released.
    local=True marks a LOCAL configuration error (e.g. ANTHROPIC_API_KEY not set): the API was never called,
    so callers must not report it as an API refusal (#284 review S6 / round 2, N2)."""

    def __init__(self, message, local=False):
        super().__init__(message)
        self.local = local


def stop_reason_for_refusal(e):
    """The stage stop reason for a BatchRefused: an API refusal keeps the 'API refused the request:' prefix
    (judge_stage.llm_unavailable matches on it, #308); a local configuration error is reported as itself,
    never under that prefix -- 'API refused: not an API refusal' would contradict itself."""
    return str(e)[:300] if getattr(e, "local", False) else f"API refused the request: {e}"


class BatchLimit(Exception):
    """A configured cap (open batches / submits per run) is reached: submit nothing more this run."""


# ------------------------------------------------------------------ transport (the injectable seam)
class AnthropicBatchClient:
    """The real Message Batches transport, on judge.http (API key from the environment, never printed).

    submit(requests) -> the created batch dict; status(batch_id) -> the batch dict; results(batch_id, batch) -> the parsed
    JSONL result rows ([{custom_id, result}, ...], in the API's own order, which is NOT the submit order).
    judge.http re-sends only idempotent requests (GET) and 429/5xx answers; a POST that gets no answer raises
    judge.AmbiguousRequest, which the caller treats as 'submit_unknown'."""

    def submit(self, requests):
        return judge.http("POST", judge.API + "/batches", {"requests": requests})

    def status(self, batch_id):
        return judge.http("GET", f"{judge.API}/batches/{batch_id}")

    def results(self, batch_id, batch):
        url = (batch or {}).get("results_url") or f"{judge.API}/batches/{batch_id}/results"
        raw = judge.http("GET", url, raw=True)
        return [json.loads(line) for line in raw.splitlines() if line.strip()]


def default_batch_api():
    return AnthropicBatchClient()


def params_hash(params):
    return hashlib.sha256(json.dumps(params, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def open_keys(client):
    """identity_keys carried by an unfinished judge-stage (triage / describe) request: the rows really in flight."""
    rows = client.query("SELECT identity_keys FROM llm_batches WHERE stage IN ('triage','describe') AND status IN ('submitted','submit_unknown')")
    return {k for r in rows for k in BatchSession._row_keys(r)}


def open_batch_count(client, *, without_deliberate=False):
    sql = "SELECT COUNT(DISTINCT batch_id) AS n FROM llm_batches WHERE status IN ('submitted','submit_unknown')"
    if without_deliberate:
        sql += " AND stage NOT LIKE 'deliberate:%'"
    rows = client.query(sql)
    return int(rows[0]["n"]) if rows else 0


def open_limit_reached(client, stage):
    """True when a new request of `stage` may not be submitted now (#428). The total is capped at MAX_OPEN_BATCHES for every stage;
    in addition the judge-side stages (triage / describe / ...) may hold at most MAX_OPEN_BATCHES - DELIBERATE_RESERVED_BATCHES of them,
    so a backlog of judge batches can never take every slot and starve the deliberation (their batches stay open ~30 min, until the
    judge's claim is old enough to be collected, so without the reservation they filled all 20 slots for hours)."""
    if open_batch_count(client) >= MAX_OPEN_BATCHES:
        return True
    if stage.startswith(DELIBERATE_STAGE_PREFIX):
        return False
    reserved = min(DELIBERATE_RESERVED_BATCHES, MAX_OPEN_BATCHES // 2)   # never more than half, so a small cap (tests) still lets the judge side submit
    return open_batch_count(client, without_deliberate=True) >= MAX_OPEN_BATCHES - reserved


# ------------------------------------------------------------------ session (one stage run's submit / collect)
class BatchSession:
    """ledger: judge_stage.Ledger (reserve / settle / release, duck-typed so this module never imports judge_stage).
    Its BudgetExceeded / LedgerSettleError propagate unchanged.

    NOT thread-safe (#284 review N4): the judge stage shares one session across --judge-concurrency (up to 4)
    worker threads. The plain counters (self.submits, self._swept) and the check-then-act sequences (the run
    submit count / the open batch count, read in D1 and then acted on by an INSERT) can interleave, so under
    concurrency the caps can overshoot by a few in-flight submits and the sweep can run twice (it is idempotent:
    the second pass finds the rows already expired). The money itself cannot overshoot: Ledger.reserve is one
    atomic INSERT ... WHERE against the month cap in D1, independent of this object."""

    def __init__(self, client, ledger, api, log=print):
        self.client, self.ledger, self.api, self.log = client, ledger, api, log
        self.submits = 0
        self._swept = False
        self._unreachable = False   # the last _poll could not ask the API (as opposed to: asked, nothing to collect yet)

    # -- bookkeeping rows
    def _insert(self, row):
        # INSERTed as 'submit_unknown' (#284 review S3): until the API answers the submit with a real batch id, the
        # truth is that the submit result is unknown. _submit moves the row to 'submitted' together with the real id;
        # a crash in between leaves an honest 'submit_unknown' (polled never, expired after EXPIRY_HOURS), not a
        # 'submitted' row carrying a placeholder id that pretends the batch exists.
        self.client.query(
            f"INSERT INTO llm_batches (batch_id,custom_id,stage,run,identity_keys,input_hash,model,ledger_id,reserved_usd,status,created_at,updated_at) "
            f"VALUES (?,?,?,?,?,?,?,?,?,'submit_unknown',{D1_NOW},{D1_NOW})",
            [row["batch_id"], row["custom_id"], row["stage"], row["run"], json.dumps(row["identity_keys"], ensure_ascii=False),
             row["input_hash"], row["model"], row["ledger_id"], row["reserved_usd"]])

    def _mark(self, row, status, error=None, result_json=None):
        self.client.query(f"UPDATE llm_batches SET status=?, error=?, result_json=?, updated_at={D1_NOW} WHERE batch_id=? AND custom_id=?",
                          [status, (error or "")[:200] or None, result_json, row["batch_id"], row["custom_id"]])

    def _pending_row(self, input_hash, not_before=""):
        rows = self.client.query(
            "SELECT * FROM llm_batches WHERE input_hash=? AND status IN ('submitted','submit_unknown','collected') "
            "ORDER BY created_at DESC LIMIT 1", [input_hash])
        if rows and rows[0]["status"] == "collected" and rows[0]["created_at"] <= not_before:
            return None   # an answer from before the caller's last failed attempt is used up: ask again
        return rows[0] if rows else None

    @staticmethod
    def _row_keys(row):
        try:
            keys = json.loads(row.get("identity_keys") or "[]")
        except ValueError:
            return []
        return keys if isinstance(keys, list) else []

    def _open_row_for_keys(self, stage, identity_keys):
        """The oldest unfinished row of this stage whose sent rows overlap identity_keys (chunk-boundary drift, #284):
        its batch already carries (some of) these rows, so it must be collected, never duplicated by a new submit."""
        want = set(identity_keys)
        if not want:
            return None
        rows = self.client.query(
            "SELECT * FROM llm_batches WHERE stage=? AND status IN ('submitted','submit_unknown') ORDER BY created_at, custom_id",
            [stage])
        for r in rows:
            if want & set(self._row_keys(r)):
                return r
        return None

    def sweep_stale(self):
        """Close EVERY open row older than EXPIRY_HOURS, not only the one a call re-enters. A batch that has ended
        meanwhile (the runner was off for a day) is collected and settled; the rest is expired, except a row the API
        could not be asked about (overload, auth, network): that stays open for a later run, so a paid result is not
        thrown away and sent again (up to RETENTION_DAYS). -> the number closed. A settle / release that fails raises
        LedgerSettleError (exit 5)."""
        rows = self.client.query(
            "SELECT * FROM llm_batches WHERE status IN ('submitted','submit_unknown') "
            f"AND created_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-{EXPIRY_HOURS} hours') ORDER BY created_at")
        closed = 0
        for r in rows:
            if self._poll(r, "swept")[1] == BATCH_PENDING:   # still open after a look
                if self._unreachable and not self.client.query(
                        "SELECT 1 AS x FROM llm_batches WHERE batch_id=? AND custom_id=? AND created_at < "
                        f"strftime('%Y-%m-%dT%H:%M:%SZ','now','-{RETENTION_DAYS} days')", [r["batch_id"], r["custom_id"]]):
                    continue
                self._expire(r, f"open for over {EXPIRY_HOURS}h; swept, outcome unknown", spent=True)
            closed += 1
        if closed:
            self.log(f"batch: swept {closed} stale open batch row(s) older than {EXPIRY_HOURS}h")
        return closed

    def sweep_once(self):
        if not self._swept:
            self._swept = True
            self.sweep_stale()

    def _stuck(self, row):
        rows = self.client.query("SELECT 1 AS x FROM llm_batches WHERE batch_id=? AND custom_id=? "
                                 f"AND created_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-{EXPIRY_HOURS} hours')",
                                 [row["batch_id"], row["custom_id"]])
        return bool(rows)

    def _close_reservation(self, row, note, spent=False):
        """Release (not billed) or count as spent (unknown). A reservation already resolved -- the runner was switched
        off between the ledger write and the batch row update -- is left as it is, so the row can still be closed."""
        rid = row.get("ledger_id")
        if not rid:
            return
        cur = self.client.query("SELECT kind FROM llm_ledger WHERE id=?", [rid])
        if cur and cur[0]["kind"] != "reserve":
            return
        (self.ledger.assume_spent if spent else self.ledger.release)(rid, note)

    def _expire(self, row, why, spent=False):
        """Close the request and free it for a resend. spent=False: not billed, the reservation is released.
        A ledger write that fails raises LedgerSettleError (the reservation stays; exit 5) -- never silently dropped."""
        self._close_reservation(row, f"batch {why}", spent)
        self._mark(row, "expired", why)

    def _was_resent(self, input_hash, not_before=""):
        """A superseded row exists: the collected row under this hash already IS the retry's answer (#393: collected in
        a later run, it would otherwise be superseded and resent on every run and the row would never finish)."""
        return bool(self.client.query("SELECT 1 AS x FROM llm_batches WHERE input_hash=? AND status='superseded' AND created_at > ? LIMIT 1",
                                      [input_hash, not_before]))

    def _supersede(self, row):
        """A collected row replaced by a fresh retry (#284 review S1): the answer was collected and its ledger row is
        already settled, so nothing is released -- the row is only closed as 'superseded' (result_json kept for audit)
        so the hash / keys lookups never hand the rejected answer out again, and the retry submits a NEW request."""
        self._mark(row, "superseded", "superseded by a fresh retry: the collected answer failed validation",
                   result_json=row.get("result_json"))

    # -- one request, submit or collect
    def call(self, *, stage, identity_keys, params, model, worst_usd, note, fresh=False, not_before=""):
        """-> (msg | None, problem | None). problem == BATCH_PENDING when the batch has not ended yet.
        fresh=True (a caller's validation retry: deliberate_stage.ask and judge_stage's run_stage retry alike): a
        COLLECTED answer for the same params is not reused -- it is superseded and a new request is submitted,
        matching the synchronous path where a retry is a new call. An OPEN row is never superseded (it may still
        be billed): it is polled as usual, so the no-double-submit / no-double-billing guard of the normal path
        is unchanged.
        not_before (llm_batches.created_at format): the caller's last failed attempt; a collected answer to a request
        made before it is not reused."""
        ih = params_hash(params)
        self.sweep_once()              # orphan rows are freed even if nobody ever re-enters their hash again
        for _attempt in range(2):      # at most one resend per call (after an expiry)
            row = self._pending_row(ih, not_before)
            if row is not None and fresh and row["status"] == "collected" and not self._was_resent(ih, not_before):
                self._supersede(row)   # the caller rejected this answer and asks again: close it and submit anew below
                row = None
            if row is not None:
                if row["status"] == "collected" and row.get("result_json"):
                    return json.loads(row["result_json"]), None   # already collected and settled: never submit (or bill) twice
                msg, problem = self._poll(row, note)
                if problem != BATCH_EXPIRED:
                    return msg, problem
                continue               # expired: fall through and submit again
            other = self._open_row_for_keys(stage, identity_keys)
            if other is not None:      # the chunk moved, but these rows are already in an unfinished batch: collect it, do not resend
                exact = self._row_keys(other) == list(identity_keys)   # same rows, same order: only then is its answer this caller's answer
                msg, problem = self._poll(other, note)
                if problem != BATCH_EXPIRED:
                    if exact:
                        return msg, problem
                    # Overlapping but NOT identical (#284 review round 2, M1): the old row was collected / settled
                    # above, but its answer (and even its error) belongs to the OLD chunk -- the caller maps answers
                    # by position, so handing either out would judge the wrong rows. The caller waits as pending;
                    # with the old row collected, its next call submits its own chunk properly.
                    return None, BATCH_PENDING
                continue               # expired: the old request is gone, so this caller's chunk may be submitted below
            msg, problem = self._submit(stage, identity_keys, params, model, worst_usd, note, ih)
            # A batch submitted by THIS call can already be over at its first poll, with an expired / canceled
            # result: _submit's poll then returns the internal BATCH_EXPIRED marker. The reservation is already
            # released and the request may be sent again -- by a LATER call, not this one (the resend loop above
            # covers rows that were open at entry). BATCH_EXPIRED must never leak to a caller: callers only know
            # BATCH_PENDING as the not-a-failure marker, so fold it into BATCH_PENDING here.
            return msg, BATCH_PENDING if problem == BATCH_EXPIRED else problem
        return None, BATCH_PENDING

    def _run_submit_count(self):
        """New submits of this stage RUN so far, counted in D1 by the shared run id (llm_batches.run = ledger.run_id).
        One stage run can hold several BatchSessions -- the deliberation stage has two (the cats' ctx and the
        describe ctx, on ledgers that share one run id) -- so a per-session counter would double the cap (#284
        review S2). Counting the rows makes the cap a property of the run, not of the session object."""
        rows = self.client.query("SELECT COUNT(*) AS n FROM llm_batches WHERE run=?", [self.ledger.run_id])
        return int(rows[0]["n"]) if rows else 0

    def _submit(self, stage, identity_keys, params, model, worst_usd, note, ih):
        if self.submits >= MAX_SUBMITS_PER_RUN or self._run_submit_count() >= MAX_SUBMITS_PER_RUN:
            return None, BATCH_PENDING
        if open_limit_reached(self.client, stage):
            self.log(f"batch: open batches at the cap for {stage} (total {MAX_OPEN_BATCHES}, {DELIBERATE_RESERVED_BATCHES} reserved for deliberate); submitting nothing more this run")
            return None, BATCH_PENDING
        rid = self.ledger.reserve(worst_usd, model, note, mode="batch")
        custom_id = uuid.uuid4().hex
        row = {"batch_id": "local:" + custom_id, "custom_id": custom_id, "stage": stage, "run": self.ledger.run_id,
               "identity_keys": list(identity_keys), "input_hash": ih, "model": model, "ledger_id": rid,
               "reserved_usd": round(worst_usd, 6), "status": "submit_unknown"}
        self._insert(row)
        self.submits += 1
        try:
            batch = self.api.submit([{"custom_id": custom_id, "params": params}])
        except (Exception, SystemExit) as e:  # noqa: BLE001 - judge.http raises a plain SystemExit on an API error and AmbiguousRequest (a SystemExit subclass) on no answer; answered_with_error separates the two
            if isinstance(e, SystemExit) and "ANTHROPIC_API_KEY" in str(e):
                # judge.http's _headers raises a plain SystemExit when the key is not set, which answered_with_error
                # would read as an API refusal (#284 review S6). It is a LOCAL configuration error: the API was never
                # called, nothing was queued or billed, so releasing is right -- but the stop reason must not say
                # "API refused". The original message is kept on the row and in the exception.
                self.ledger.release(rid, f"batch not sent (local configuration): {e}"[:200])
                self._mark(row, "failed", f"not sent (local configuration): {e}")
                raise BatchRefused(f"not an API refusal (local configuration error; the API was never called): {e}"[:300], local=True) from None
            if judge.answered_with_error(e):               # the API itself refused: nothing queued, nothing billed
                self.ledger.release(rid, f"batch refused: {e}"[:200])
                self._mark(row, "failed", f"refused: {e}")
                raise BatchRefused(str(e)[:300]) from None
            self._mark(row, "submit_unknown", type(e).__name__)
            self.log(f"batch: submit of {custom_id} got no answer ({type(e).__name__}); llm_batches row kept as submit_unknown")
            return None, BATCH_PENDING
        row["batch_id"] = batch["id"]
        row["status"] = "submitted"     # the real id is known: the submit is confirmed, so the state may say so
        self.client.query(f"UPDATE llm_batches SET batch_id=?, status='submitted', updated_at={D1_NOW} WHERE batch_id=? AND custom_id=?",
                          [batch["id"], "local:" + custom_id, custom_id])
        return self._poll(row, note)

    def _poll(self, row, note):
        """Collect / check one llm_batches row. -> (msg | None, problem | None | BATCH_PENDING | BATCH_EXPIRED)."""
        self._unreachable = False
        if row["batch_id"].startswith("local:") or row["status"] == "submit_unknown":
            if self._stuck(row):
                self._expire(row, "submit result unknown for over 24h; counted as spent", spent=True)
                return None, BATCH_EXPIRED
            return None, BATCH_PENDING
        try:
            batch = self.api.status(row["batch_id"])
        except (Exception, SystemExit) as e:  # noqa: BLE001 - a status check is a read; a failure now (API error SystemExit included) is retried next run
            self.log(f"batch: status of {row['batch_id']} failed ({type(e).__name__}: {str(e)[:120]}); left submitted")
            self._unreachable = "API error 404" not in str(e)   # 404: the API did answer, the batch is gone
            return None, BATCH_PENDING
        status = batch.get("processing_status")
        if status != "ended":
            if self._stuck(row):   # past the API's own 24h (+ grace) a batch can no longer end normally: treat as expired
                self._expire(row, f"batch still '{status}' after {EXPIRY_HOURS}h")
                return None, BATCH_EXPIRED
            return None, BATCH_PENDING
        try:
            results = self.api.results(row["batch_id"], batch)
        except (Exception, SystemExit) as e:  # noqa: BLE001 - ended but unreadable now (API error SystemExit included): collect next run
            self.log(f"batch: results of {row['batch_id']} failed ({type(e).__name__}: {str(e)[:120]}); left submitted")
            self._unreachable = "API error 404" not in str(e)
            return None, BATCH_PENDING
        mine = next((r for r in results if r.get("custom_id") == row["custom_id"]), None)
        if mine is None:
            self.log(f"batch: {row['batch_id']} ended without a result for {row['custom_id']}; left submitted")
            return None, BATCH_PENDING
        res = mine.get("result") or {}
        rtype = res.get("type")
        if rtype == "succeeded":
            msg = res.get("message") or {}
            usage = msg.get("usage", {}) or {}
            # settle BEFORE marking collected: a settle failure raises LedgerSettleError and the row stays
            # 'submitted', so the next run collects (and settles) it again instead of losing the cost.
            self.ledger.settle(row["ledger_id"], usage, judge.usage_cost(row["model"], usage, batch=True), note)
            self._mark(row, "collected", result_json=json.dumps(msg, ensure_ascii=False))
            return msg, None
        if rtype == "expired" or rtype == "canceled":
            self._expire(row, f"batch result {rtype}")
            return None, BATCH_EXPIRED
        if rtype == "errored":   # errored: not billed
            err = res.get("error") or {}
            msg = f"batch errored: {err.get('type', 'error')}: {err.get('message', '')}"[:200]
            self._close_reservation(row, msg)
            self._mark(row, "failed", msg)
            return None, msg
        # An unknown or missing result type (#284 review N5): what the API billed for it is unknowable, so the
        # safe side is to release NOTHING and leave the row open (pending) -- the 25h sweep counts it as spent.
        self.log(f"batch: {row['batch_id']} returned an unexpected result type ({rtype!r}); left submitted, reservation kept")
        return None, BATCH_PENDING

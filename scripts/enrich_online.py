#!/usr/bin/env python3
"""オンライン補強ランナー: 取得 -> 取得しない段(#305) -> 判定 -> 合議 -> 掲載 -> 審議コーナーの公開投影(#53)を本番 D1 だけを正本にして回す(scripts/enrich/ の段を束ねる)。

ローカルに状態を持たない(ファイル・チェックポイント・ログを作らない)。出力は標準出力だけ。
続きの位置は url_progress の状態そのもの、排他は D1 discovery_cursors のリース(source='lease', cursor_key='enrich')。

  uv run python scripts/enrich_online.py [--stages fetch,nofetch,judge,deliberate,requalify,publish,council] [--limit N | --fetch-limit/--nofetch-limit/--judge-limit/--deliberate-limit/--publish-limit N]
                                         [--rounds N] [--max-seconds S] [--budget-month USD] [--judge-concurrency 1..4] [--priority leaf|none] [--dry-run | --apply]

既定は --dry-run(読むだけ。1 回だけ回し、各段の対象件数を出す)。--apply で書く。--rounds 0 は「残りが無くなるか停止条件まで」。
終了コード: 0 正常(残り無し・予算切れ・--max-seconds・--rounds 到達・日次の掲載上限) / 1 検証不一致・整合チェック違反・異常ガード・
            前提チェック不合格・判定段が止まった・判定の費用ガード / 2 リースが取れない・引数不正 / 3 レート制限(429) /
            4 実行中にリースを失った / 5 費用台帳を確定できない(スケジューラは直後に再試行しない) /
6 LLM が使えない(API の残高不足・利用上限、または月の予算上限)。LLM を使う段(判定・合議・再資格化)だけを止め、取得・掲載と
LLM 無しの移動は最後まで実行した正常終了。次の実行がまた LLM を試すので、再開に人の操作は要らない(間隔を空けて再実行する)。
"""
import argparse
import re
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import discover_online as do
from enrich import council_stage, deliberate_stage, fetch_stage, judge_stage, nofetch_stage, priority as prio, publish_stage

STAGES = ('fetch', 'nofetch', 'judge', 'deliberate', 'requalify', 'publish', 'council')
DEFAULT_LIMITS = {'fetch': 60, 'nofetch': 30, 'judge': 30, 'deliberate': 20, 'requalify': 20, 'publish': 60}   # council は全件投影(消えた行の削除まで含む)ため件数上限を持たない(--<段>-limit の生成対象にもしない)
STATES = ('discovered', 'queued', 'fetched', 'reviewing', 'candidate', 'approved', 'rejected', 'failed', 'blocked', 'published')
LEASE_KEY = 'enrich'
LEASE_TTL = 1800
HEARTBEAT_SECONDS = 120         # 段の内部(判定・取得・掲載)でリースを更新する間隔
MAX_LIMIT = 200                 # 1 段・1 回あたりの件数の上限(これを超える指定は引数エラー。リース TTL に収める)
LEDGER_EXIT = 5
LLM_UNAVAILABLE_EXIT = 6
LLM_RETRY_SECONDS = 1800        # 長い 1 回の実行の中でも、この間隔で LLM をもう一度試す(拒否された呼び出しは課金されない)
REQUEST_INTERVAL = 0.3

# --- 異常ガード(旧 nightly.py の「前日比の異常で本番反映を止める」の代わり。単純な定数) ---
PUBLISH_MAX_ERRORS = 5          # 1 回の掲載段のバッチ失敗数がこれ以上なら止める
PUBLISH_MAX_ERROR_RATIO = 0.5   # 選んだ行のうちバッチ失敗がこの割合を超えたら止める(選択 4 件以上)
PUBLISH_MAX_HELD_RATIO = 0.5    # 選んだ行のうちゲート保留がこの割合を超えたら止める(選択 10 件以上)
JUDGE_GUARD_WINDOW = 100        # 判定の費用ガード: 直近 JUDGE_GUARD_HOURS 時間の判定がこの件数以上あり approved が 0 件なら、LLM を呼ばない(掲載・取得・LLM 無しの移動は続ける)
JUDGE_GUARD_HOURS = 6           # 窓の長さ。この時間たつと窓が空になり自然に再開する
DELIB_GUARD_MIN_ROWS = 10      # 合議段の異常ガード: 選んだ行がこれ以上で、猫の失敗(会議中に落ちた行のうち失敗が原因のもの)が半分を超えたら止める
DELIB_GUARD_FAIL_RATIO = 0.5
STALE_RESERVE_HOURS = 6         # これより古い llm_ledger の reserve 行(未完了バッチに紐づかないもの)は、--apply の開始時に支払い済みとして確定する
HEARTBEAT_MAX_FAILS = 3         # heartbeat の更新が(リース喪失ではなく)D1 の一時エラーで連続この回数失敗したらリース喪失扱い
MAX_PUBLISH_PER_DAY = 5000      # 既定。直近 24 時間に作られた sites(D1 から数える)がこの件数に達したら掲載しない(正常終了。残りは翌日以降)。--max-publish-per-day で変更
STALE_REVIEWING_MINUTES = 30    # docs/operations/enrich.md の前提チェックと同じ


class Stop(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code, self.message = code, message


def is_rate_limit(e):
    """例外(と原因の連鎖)が HTTP ステータス 429 を持てばそれ。無ければ文言 'HTTP 429' / 'API 429' / 'rate limit' だけ。"""
    seen = set()
    while e is not None and id(e) not in seen:
        seen.add(id(e))
        for attr in ('code', 'status', 'status_code'):
            if getattr(e, attr, None) == 429:
                return True
        if re.search(r'HTTP 429|API 429|rate.?limit', str(e), re.I):
            return True
        e = e.__cause__ or e.__context__
    return False


class Heartbeat:
    """段の内部から呼ばれる。HEARTBEAT_SECONDS ごとにリースを更新し、失っていれば LeaseLost を上げる(スレッドから呼ばれうる)。"""
    def __init__(self, lease, clock, interval=HEARTBEAT_SECONDS):
        self.lease, self.clock, self.interval = lease, clock, interval
        self.last = clock()
        self.fails = 0
        self.lock = threading.Lock()

    def _renew(self):
        try:
            self.lease.renew()
        except do.LeaseLost:
            raise
        except Exception:   # D1 の一時エラー: 次の拍で再試行し、連続で失敗したときだけリース喪失扱い
            self.fails += 1
            if self.fails >= HEARTBEAT_MAX_FAILS:
                raise do.LeaseLost(f'リースを {self.fails} 回連続で更新できなかった')
            return
        self.fails = 0
        self.last = self.clock()

    def __call__(self):
        with self.lock:
            if self.clock() - self.last >= self.interval:
                self._renew()

    def now(self):
        with self.lock:
            self._renew()


def published_last_day(client):
    return int(client.query("SELECT COUNT(*) AS n FROM sites WHERE registered_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 day')")[0]['n'])


def judge_unapproved_window(client):
    """直近 JUDGE_GUARD_HOURS 時間(D1 時刻)の判定が JUDGE_GUARD_WINDOW 件以上あり、approved が 0 件か。"""
    r = client.query("SELECT COUNT(*) AS n, COALESCE(SUM(review_state='approved'),0) AS ok FROM url_candidates "
                     f"WHERE judged_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now','-{int(JUDGE_GUARD_HOURS)} hours')")[0]
    return int(r['n']) >= JUDGE_GUARD_WINDOW and int(r['ok']) == 0


def _with_batches(client, sql, without):
    """llm_batches を参照する SQL を実行する。表が無い D1(migration 0044 未適用)だけ without に落とす。
    それ以外のエラーはそのまま上げる(#284 レビュー N6: SQL の不具合まで「未適用」と誤認して握らない)。"""
    try:
        return client.query(sql)
    except Exception as e:
        if 'no such table' not in str(e) or 'llm_batches' not in str(e):
            raise
        return client.query(without)


STALE_RESERVE_WHERE = f"kind='reserve' AND ts < strftime('%Y-%m-%dT%H:%M:%SZ','now','-{int(STALE_RESERVE_HOURS)} hours') "
NOT_IN_OPEN_BATCH = ("AND NOT EXISTS (SELECT 1 FROM llm_batches b WHERE b.ledger_id=llm_ledger.id "
                     "AND b.status IN ('submitted','submit_unknown'))")


def stale_reserves(client):
    """古い reserve の件数。ただし Message Batches の未完了バッチに紐づく reserve は数えない(#284: バッチは最長 24 時間
    かかり、その間 reserve が残るのは正常。バッチ側の期限切れ処理が 25 時間で閉じる)。"""
    head = "SELECT COUNT(*) AS n FROM llm_ledger WHERE " + STALE_RESERVE_WHERE
    return int(_with_batches(client, head + NOT_IN_OPEN_BATCH, head)[0]['n'])


def settle_orphan_reserves(client):
    """stale_reserves が数える行(予約の直後に電源が切れた等)を、送ったか分からないので予約額のまま支払い済み(call)にする(#393)。
    解放しないので台帳は実際の請求より少なくならない。-> (件数, 合計 USD)"""
    head = ("UPDATE llm_ledger SET kind='call', note=substr('auto: stale reserve counted as spent; ' || COALESCE(note,''),1,200) "
            "WHERE " + STALE_RESERVE_WHERE)
    rows = _with_batches(client, head + NOT_IN_OPEN_BATCH + " RETURNING cost_usd", head + "RETURNING cost_usd")
    return len(rows), sum(float(r['cost_usd']) for r in rows)


def progress_counts(client):
    rows = client.query('SELECT state, COUNT(*) AS n FROM url_progress GROUP BY state')
    out = {s: 0 for s in STATES}
    for r in rows:
        out[r['state']] = out.get(r['state'], 0) + int(r['n'])
    return out


def month_spent(client):
    rows = client.query(f'SELECT COALESCE(SUM(cost_usd),0) AS usd FROM llm_ledger WHERE {judge_stage.MONTH_WHERE}')
    return float(rows[0]['usd']) if rows else 0.0


OLD_UNJUDGED_REVIEWING = (f"p.state='reviewing' AND p.updated_at < datetime('now','-{STALE_REVIEWING_MINUTES} minutes') "
                          "AND (c.review_state IS NULL OR c.review_state='') ")
NEVER_SENT = ("AND p.identity_key NOT IN (SELECT k.value FROM llm_batches b, json_each(b.identity_keys) k "
              "WHERE b.stage IN ('triage','describe')) ")
JUDGE_CLAIM_MARK = (f"EXISTS (SELECT 1 FROM discovery_cursors m WHERE m.source='{judge_stage.CLAIM_MARK_SOURCE}' "
                    "AND m.cursor_key=p.identity_key AND m.cursor_value=p.updated_at) ")


def stale_reviewing(client):
    """docs/operations/enrich.md の前提: reviewing かつ review_state が空(旧 export の写像が作った行)。判定段自身が作る reviewing も
    review_state は空なので、30 分以内の行、判定段が送った記録(llm_batches)のある行(バッチ結果待ち。次の実行が回収する)、
    判定段の claim の印がある行(送る前に電源が切れた跡。release_dead_claims が戻す)は数えない(#393)。
    残るのは出どころの分からない古い reviewing で、あれば止まる。"""
    head = ("SELECT p.identity_key FROM url_progress p JOIN url_candidates c USING(identity_key) WHERE " + OLD_UNJUDGED_REVIEWING
            + "AND NOT " + JUDGE_CLAIM_MARK)
    tail = "ORDER BY p.identity_key LIMIT 50"
    return [r['identity_key'] for r in _with_batches(client, head + NEVER_SENT + tail, head + tail)]


def release_dead_claims(client):
    """判定段の claim の印があり、一度も送られていない古い reviewing を fetched に戻す(リースを持つ実行だけが呼ぶ)。
    戻した後、reviewing でなくなった行の印を消す。-> 戻した件数"""
    head = ("UPDATE url_progress AS p SET state='fetched', updated_at=datetime('now') WHERE " + JUDGE_CLAIM_MARK
            + f"AND p.state='reviewing' AND p.updated_at < datetime('now','-{STALE_REVIEWING_MINUTES} minutes') "
            "AND p.identity_key IN (SELECT identity_key FROM url_candidates WHERE review_state IS NULL OR review_state='') ")
    tail = "RETURNING identity_key"
    n = len(_with_batches(client, head + NEVER_SENT + tail, head + tail))
    client.query(f"DELETE FROM discovery_cursors WHERE source='{judge_stage.CLAIM_MARK_SOURCE}' AND NOT EXISTS "
                 "(SELECT 1 FROM url_progress p WHERE p.identity_key=discovery_cursors.cursor_key AND p.state='reviewing')")
    return n


def time_travel_bookmark(client):
    """Cloudflare REST: GET .../d1/database/{db}/time_travel/bookmark。-> bookmark 文字列。失敗は例外。"""
    url = f'https://api.cloudflare.com/client/v4/accounts/{client.account}/d1/database/{client.database}/time_travel/bookmark'
    res = client._request(url)
    bm = (res.get('result') or {}).get('bookmark')
    if not bm:
        raise RuntimeError('response has no bookmark')
    return bm


def table(title, stats, out):
    out(f'--- {title} ---')
    for k, v in stats.items():
        if isinstance(v, (dict, list)) and not v:
            continue
        out(f'  {k:<22} {v}')


def fmt_summary(start, end, out):
    out('--- url_progress ---')
    out(f'  {"state":<12}{"start":>9}{"end":>9}{"delta":>9}')
    for s in sorted(set(start) | set(end), key=lambda x: STATES.index(x) if x in STATES else 99):
        a, b = start.get(s, 0), end.get(s, 0)
        out(f'  {s:<12}{a:>9}{b:>9}{b - a:>+9}')


def preflight(client, apply, bookmark_fn, out, judge_active=True, llm_active=None, nofetch_active=False, batch_active=None, council_active=False):
    llm_active = judge_active if llm_active is None else llm_active   # reserve 行の検査は LLM を使う段(判定・合議)があるとき
    batch_active = llm_active if batch_active is None else batch_active   # llm_batches の検査はバッチ経路を使う実行だけ(#284 レビュー N7: llm= 差し込みの同期経路では要らない)
    counts = progress_counts(client)
    sites = client.query('SELECT COUNT(*) AS n FROM sites')[0]['n']
    out('pre-flight: ' + ', '.join(f'{k}={v}' for k, v in counts.items() if v) + f', sites={sites}')
    out(f'pre-flight: LLM spend this month (UTC) = ${month_spent(client):.4f} (cap ${judge_stage.MONTHLY_CAP_USD:.2f})')
    odd = client.query("SELECT COUNT(*) AS n FROM url_progress p JOIN url_candidates c USING(identity_key) WHERE p.state='approved' "
                       "AND COALESCE(c.review_state,'')<>'approved'")[0]['n']
    out(f'pre-flight: url_progress.state=approved なのに review_state が approved でない行 = {odd}(掲載段は選ばない)')
    if llm_active and not apply:
        n_res = stale_reserves(client)
        if n_res:
            out(f'WARNING pre-flight: {STALE_RESERVE_HOURS} 時間より古い reserve 行が {n_res} 件ある。--apply の開始時に支払い済みとして確定する')
    bad = stale_reviewing(client) if judge_active else []   # 判定段を含む実行のときだけ
    if bad:
        msg = (f'pre-flight: 判定を持たない古い reviewing が {len(bad)}+ 件ある(旧データを LLM に送ってしまうため開始しない)。'
               f'docs/operations/enrich.md「実行と排他」の前提を確認: {bad[:10]}')
        if apply:
            raise Stop(1, msg)
        out('WARNING ' + msg)
    cols = {r['name'] for r in client.query('PRAGMA table_info(url_candidates)')}
    if 'site_name' not in cols:
        msg = 'pre-flight: url_candidates.site_name が無い。migration 0040 を先に本番へ適用してから実行する'
        if apply:
            raise Stop(1, msg)
        out('WARNING ' + msg)
    if nofetch_active and 'material_source' not in cols:
        msg = 'pre-flight: url_candidates.material_source が無い。migration 0045 を先に本番へ適用してから実行する'
        if apply:
            raise Stop(1, msg)
        out('WARNING ' + msg)
    if batch_active and not client.query("SELECT name FROM sqlite_master WHERE type='table' AND name='llm_batches'"):
        msg = 'pre-flight: llm_batches が無い。migration 0044 を先に本番へ適用してから実行する(#284 のバッチ管理表)'
        if apply:
            raise Stop(1, msg)
        out('WARNING ' + msg)
    if council_active and not client.query("SELECT name FROM sqlite_master WHERE type='table' AND name='council_posts'"):
        msg = 'pre-flight: council_posts が無い。migration 0046 を先に本番へ適用してから実行する'
        if apply:
            raise Stop(1, msg)
        out('WARNING ' + msg)
    if apply:
        try:
            out(f'pre-flight: Time Travel bookmark = {bookmark_fn(client)}')
        except Exception as e:  # 取れなくても続ける(判断は実行する人)
            out(f'WARNING pre-flight: Time Travel bookmark を取得できなかった({type(e).__name__}: {str(e)[:120]})。復元点なしで続行')
        if llm_active:   # 書き込みは、前提チェックを通り bookmark を取った後
            n_orphan, usd = settle_orphan_reserves(client)
            if n_orphan:
                out(f'pre-flight: {STALE_RESERVE_HOURS} 時間より古い reserve 行 {n_orphan} 件(${usd:.4f})を支払い済みとして確定した(送ったか不明なため)')
            n_res = stale_reserves(client)
            if n_res:
                raise Stop(LEDGER_EXIT, f'pre-flight: {STALE_RESERVE_HOURS} 時間より古い reserve 行 {n_res} 件を確定できなかった。'
                           'docs/operations/enrich.md「残った reserve 行」を確認')
        if judge_active:
            n_dead = release_dead_claims(client)
            if n_dead:
                out(f'pre-flight: 送る前に中断した判定段の claim {n_dead} 件を fetched に戻した')
                counts = progress_counts(client)
    return counts


def integrity_stop(p):
    """整合チェック違反の Stop(違反の種類と行、この回に掲載した id を出す。例外型名ではなく id)。"""
    integ = dict(p.get('integrity') or {})
    failed = integ.pop('post_check_failed', None)
    ids = list(p.get('ids') or [])
    parts = []
    if failed:
        parts.append(f'整合チェック自体が失敗({failed[0][1] if failed and len(failed[0]) > 1 else failed})。この回に掲載した id を確認')
    for name, rows in integ.items():
        parts.append(f'{name}: {[list(map(str, r)) for r in rows[:3]]}')
    return Stop(1, f'publish: 整合チェック違反 {"; ".join(parts)} / この回に掲載した id: {ids[:20]}(Time Travel の bookmark で復元を検討)')


def note_llm(stage, s, state, clock, out):
    """LLM を使う段の結果を見る。-> True なら「LLM が使えない」ので止めた(実行は続ける)。LLM が実際に応答していれば解除する。"""
    if judge_stage.llm_unavailable(s.get('stopped')):
        state['llm_down'] = str(s['stopped'])
        state['llm_retry_at'] = clock() + LLM_RETRY_SECONDS
        out(f'LLM 利用不可: {stage} 段が停止({state["llm_down"]})。判定・合議・再資格化を止め、取得・掲載と LLM 無しの移動は続ける')
        return True
    if s.get('cost_usd'):
        state['llm_down'] = None
    return False


def run_round(client, n, active, limits, apply, out, *, budget_month, concurrency, max_publish_per_day, fetch, llm, lease, hb, state, clock, batch_api=None):
    """1 回分。-> (その回の各段の stats, 何か選ばれたか)。止める時は Stop。state['final'] は最後に返す終了コード(判定の費用ガード)。"""
    res, selected = {}, 0

    def guard_lease():
        if apply:
            hb.now()   # LeaseLost は呼び出し側で exit 4

    beat = hb if apply else None
    if 'fetch' in active:
        guard_lease()
        res['fetch'] = fetch_stage.run(client, limit=limits['fetch'], apply=apply, log=out, fetch=fetch, workers=fetch_stage.WORKERS, heartbeat=beat,
                                    priority=state['sel']['fetch'])
        selected += res['fetch'].get('selected', 0)
        if res['fetch'].get('verify_failed'):
            raise Stop(1, f'fetch: 読み戻し検証が {res["fetch"]["verify_failed"]} 件不一致(ログの verify failed の行を確認)')
    if 'nofetch' in active:
        guard_lease()
        res['nofetch'] = nofetch_stage.run(client, limit=limits['nofetch'], apply=apply, log=out, heartbeat=beat)
        selected += res['nofetch'].get('moved', 0)   # 保留(held)は状態が動かないので進捗に数えない
        # verify_failed を stopped より先に見る: 中断以前の行で読み戻し検証が不一致だった場合、データ不整合の
        # 合図(exit 1)をレート制限(exit 3)に隠さない(取得段の verify_failed も段の停止より先に判定する流儀)
        if res['nofetch'].get('verify_failed'):
            raise Stop(1, f'nofetch: 読み戻し検証が {res["nofetch"]["verify_failed"]} 件不一致(ログの verify failed の行を確認)')
        if res['nofetch'].get('stopped'):
            raise Stop(3, f'nofetch: Wikidata のレート制限で止まった: {res["nofetch"]["stopped"]}(制限中と完了をスケジューラが区別できるよう、取得・判定段の 429 と同じ exit 3)')
    guard_on = True
    if ({'judge', 'deliberate'} & active) and apply and judge_unapproved_window(client):
        guard_on = False
        if not state.get('guard_said'):
            state['guard_said'] = True
            out(f'停止(最後に exit 1): judge: 直近 {JUDGE_GUARD_HOURS} 時間の判定が {JUDGE_GUARD_WINDOW} 件以上あり approved が 0 件。'
                'LLM を呼ばない(費用を使い続けないため。LLM を使わない移動・取得・掲載は続ける)。判定の内容を確認')
        state['final'] = 1
    def llm_blocked():   # 拒否されてから LLM_RETRY_SECONDS の間は呼ばない。過ぎたら自動でもう一度試す
        return bool(state['llm_down']) and clock() < state['llm_retry_at']

    if 'judge' in active:
        guard_lease()
        llm_on = guard_on and not llm_blocked()
        s = judge_stage.run(client, limit=limits['judge'], apply=apply, log=out, llm=llm, budget_month=budget_month, concurrency=concurrency,
                            heartbeat=beat, llm_enabled=llm_on, priority=state['sel']['judge'], batch_api=batch_api)
        res['judge'] = s
        down = note_llm('judge', s, state, clock, out)
        if s.get('stopped') and not down:
            raise Stop(3 if is_rate_limit(RuntimeError(str(s['stopped']))) else 1, f'judge が止まった: {s["stopped"]}')
        if llm_on and not down:
            selected += s.get('selected', 0)
        else:   # LLM 無しで実際に動いた行だけを数える(未判定の滞留は「対象」にしない)
            selected += s.get('judged', 0) + s.get('moved_without_llm', 0) + s.get('empty_rejected', 0)
    if 'deliberate' in active and not llm_blocked():
        guard_lease()
        d = deliberate_stage.run(client, limit=limits['deliberate'], apply=apply, log=out, llm=llm, budget_month=budget_month, concurrency=concurrency,
                                 heartbeat=beat, llm_enabled=guard_on, batch_api=batch_api)
        res['deliberate'] = d
        down = note_llm('deliberate', d, state, clock, out)
        selected += (d.get('deliberated', 0) if down else d.get('selected', 0)) if guard_on else 0
        state['delib_progress'] = bool(d.get('deliberated'))   # 会議中だけの回は url_progress が動かない。それは進捗として数える
        if d.get('stopped') and not down:
            raise Stop(3 if is_rate_limit(RuntimeError(str(d['stopped']))) else 1, f'deliberate が止まった: {d["stopped"]}')
        if apply and not down and d.get('selected', 0) >= DELIB_GUARD_MIN_ROWS and d.get('cat_failed', 0) / d['selected'] > DELIB_GUARD_FAIL_RATIO:
            raise Stop(1, f'deliberate: 猫の失敗が異常({d.get("cat_failed")}/{d["selected"]})。ログの理由を確認')
    else:
        state['delib_progress'] = False
    if 'requalify' in active and not llm_blocked():
        guard_lease()
        rq = judge_stage.requalify(client, limit=limits['requalify'], apply=apply, log=out, llm=llm, budget_month=budget_month, heartbeat=beat, llm_enabled=guard_on, batch_api=batch_api)
        res['requalify'] = rq
        down = note_llm('requalify', rq, state, clock, out)
        selected += (rq.get('requalified', 0) + rq.get('still_held', 0) if down else rq.get('selected', 0)) if guard_on else 0
        if rq.get('stopped') and not down:
            raise Stop(3 if is_rate_limit(RuntimeError(str(rq['stopped']))) else 1, f'requalify が止まった: {rq["stopped"]}')
    if 'publish' in active:
        guard_lease()
        limit = limits['publish']
        if apply:
            room = max_publish_per_day - published_last_day(client)
            limit = min(limit, max(0, room))
            if limit <= 0:
                out(f'掲載しない: 直近 24 時間に作られた sites が日次上限 {max_publish_per_day} 件に達した')
                state['daily_cap'] = True
        if limit > 0:
            try:
                p = publish_stage.run(client, limit=limit, apply=apply, log=out, heartbeat=beat)
            except do.LeaseLost:
                raise
            except Exception as e:
                part = getattr(e, 'result', None)
                if part and part.get('integrity'):
                    out(f'publish が例外で中断: {type(e).__name__}')
                    raise integrity_stop(part) from e
                raise
        else:
            p = {'selected': 0, 'published': 0, 'ids': [], 'integrity': {}, 'verify_problems': {}}
        res['publish'] = p
        if limit > 0:
            selected += p.get('selected', 0)
        if p.get('verify_problems') or p.get('stopped'):
            raise Stop(1, f'publish: 読み戻し検証の不一致 {p.get("verify_problems")}')
        if p.get('integrity'):
            raise integrity_stop(p)
        sel, err, held = p.get('selected', 0), p.get('errors', 0), p.get('held', 0)
        held -= sum(v for k, v in (p.get('held_reasons') or {}).items() if k.startswith('gate:quality_'))   # 品質の保留は requalify 段が直す。異常の比率に数えない
        if apply and (err >= PUBLISH_MAX_ERRORS or (sel >= 4 and err / sel > PUBLISH_MAX_ERROR_RATIO)):
            raise Stop(1, f'publish: バッチ失敗が異常({err}/{sel})')
        if apply and sel >= 10 and held / sel > PUBLISH_MAX_HELD_RATIO:
            raise Stop(1, f'publish: ゲート保留が異常({held}/{sel} > {PUBLISH_MAX_HELD_RATIO:.0%})。保留理由を確認')
    if 'council' in active:
        guard_lease()
        res['council'] = council_stage.run(client, apply=apply, log=out)
    for k, v in res.items():
        table(f'round {n} {k}', {a: b for a, b in v.items() if a != 'ids'}, out)
    return res, selected


def run_pipeline(client, *, stages=STAGES, limits=None, rounds=0, max_seconds=None, apply=False, budget_month=judge_stage.MONTHLY_CAP_USD,
                 concurrency=1, max_publish_per_day=None, out=print, fetch=None, llm=None, lease=None, clock=time.monotonic, bookmark_fn=time_travel_bookmark, priority='none',
                 tag_vocab_in_prompt=False, batch_api=None):   # 既定 none = 関数を直接呼ぶ側(テスト等)の挙動を変えない。CLI の既定は leaf
    """-> (終了コード, 最初と最後の状態別件数)。テストは fetch / llm / lease / clock / bookmark_fn / batch_api を差し込む。"""
    judge_stage.TAG_VOCAB_IN_PROMPT = bool(tag_vocab_in_prompt)
    if batch_api is None and llm is None and apply:
        batch_api = judge_stage.batch_stage.default_batch_api()   # 本番経路(#284): LLM を差し込まない実行は Message Batches で送る
    limits = {**DEFAULT_LIMITS, **(limits or {})}
    if any(not 1 <= v <= MAX_LIMIT for v in limits.values()):
        raise ValueError(f'各段の limit は 1〜{MAX_LIMIT}')
    if max_publish_per_day is None:
        max_publish_per_day = MAX_PUBLISH_PER_DAY
    if max_publish_per_day < 1:
        raise ValueError('max_publish_per_day は 1 以上')
    active = {s for s in STAGES if s in stages}
    lease = lease or do.Lease(client, ttl=LEASE_TTL, key=LEASE_KEY)
    if not apply:
        rounds = 1   # dry-run は状態が変わらないので繰り返さない
    if apply and not lease.acquire():
        out('lease: 別の実行が動いている。何もせず終了')
        return 2, None, None
    started, start, end, code = clock(), None, None, 0
    state = {'final': 0, 'daily_cap': False, 'delib_progress': False, 'llm_down': None, 'llm_retry_at': 0, 'sel': {s: prio.Selector(priority) for s in ('fetch', 'judge')}}
    hb = Heartbeat(lease, clock)
    try:
        start = preflight(client, apply, bookmark_fn, out, judge_active='judge' in active, llm_active=bool({'judge', 'deliberate', 'requalify'} & active),
                          nofetch_active='nofetch' in active, council_active='council' in active,
                          batch_active=bool({'judge', 'deliberate', 'requalify'} & active) and (batch_api is not None or (llm is None and apply)))
        n, prev = 0, start
        while True:
            n += 1
            res, selected = run_round(client, n, active, limits, apply, out, budget_month=budget_month, concurrency=concurrency,
                                      max_publish_per_day=max_publish_per_day, fetch=fetch, llm=llm, lease=lease, hb=hb, state=state, clock=clock, batch_api=batch_api)
            cur = progress_counts(client)
            if apply and cur == prev and selected and not state.get('delib_progress'):
                out('WARNING 停止: この回で url_progress が 1 件も動かなかった(対象はあるが進まない。ログを確認)。終了コードは 0')
                break
            prev = cur
            if not apply:
                break
            if state['daily_cap']:
                out(f'停止: 日次の掲載上限 {max_publish_per_day} 件(残りは翌日以降)')
                break
            if not selected:
                out('残りなし: 全段で対象が 0 件')
                break
            if rounds and n >= rounds:
                out(f'停止: --rounds {rounds} に到達')
                break
            if max_seconds is not None and clock() - started >= max_seconds:
                out(f'停止: --max-seconds {max_seconds} に到達')
                break
            if not active:
                out('残りなし: 動かせる段が無い')
                break
        code = state['final']
        if state['llm_down']:
            waiting = progress_counts(client)
            out(f'LLM 利用不可のまま終了: {state["llm_down"]} / LLM 待ち: 未判定(fetched)={waiting["fetched"]}、判定済みの保留(candidate)={waiting["candidate"]}。'
                f'取得・掲載は実行した。次の実行が自動で LLM を再試行する(終了コード {code or LLM_UNAVAILABLE_EXIT})')
            code = code or LLM_UNAVAILABLE_EXIT
    except do.LeaseLost as e:
        out(f'lease lost: {e}')
        code = do.LEASE_LOST_EXIT
    except judge_stage.LedgerSettleError as e:
        out(f'停止(exit {LEDGER_EXIT}・直後に再試行しない): 費用台帳を確定できなかった。予約(reserve)はそのまま残っている: {e}。'
            'docs/operations/enrich.md「残った reserve 行」')
        code = LEDGER_EXIT
    except Stop as e:
        out(f'停止(exit {e.code}): {e.message}')
        code = e.code
    except Exception as e:
        if is_rate_limit(e):
            out(f'停止: レート制限({type(e).__name__}: {str(e)[:200]})。間隔を空けて再実行')
            code = 3
        else:
            raise
    finally:
        if apply:
            try:
                lease.release()
            except Exception as e:  # 解放の失敗で元のエラーを隠さない
                out(f'lease release failed: {e}')
        try:
            if start is not None:
                end = progress_counts(client)
                fmt_summary(start, end, out)
        except Exception as e:
            out(f'summary failed: {e}')
    return code, start, end


def one_shot(fn, client, apply, lease=None, out=print):
    """--backfill-empty / --reopen-empty: 1 回だけ実行して終了する(--apply のときだけ書き、リースを取る。途中のハートビートは無く、リース TTL に収まる件数の前提)。"""
    lease = lease or do.Lease(client, ttl=LEASE_TTL, key=LEASE_KEY)
    if apply and not lease.acquire():
        out('lease: 別の実行が動いている。何もせず終了')
        return 2
    try:
        fn(client, apply, log=out)
    finally:
        if apply:
            try:
                lease.release()
            except Exception as e:
                out(f'lease release failed: {e}')
    return 0


def main(argv=None, *, client=None, **inject):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--stages', default=','.join(STAGES), help='fetch,nofetch,judge,deliberate,requalify,publish,council のうち回す段(カンマ区切り。council は審議コーナーの公開投影で件数上限を使わない)')
    ap.add_argument('--limit', type=int, default=None, help='全段共通の 1 回あたりの件数(段別指定が優先)')
    for s in DEFAULT_LIMITS:   # 件数上限を持つ段だけ(DEFAULT_LIMITS に無い council は --council-limit を作らない)
        ap.add_argument(f'--{s}-limit', type=int, default=None, help=f'{s} 段の 1 回あたりの件数(既定 {DEFAULT_LIMITS[s]})')
    ap.add_argument('--rounds', type=int, default=0, help='回数。0 = 残りが無くなるか停止条件まで')
    ap.add_argument('--max-seconds', type=float, default=None, help='この秒数を超えたら次の回に入らず終了')
    ap.add_argument('--budget-month', type=float, default=judge_stage.MONTHLY_CAP_USD, help='月の LLM 費用の上限(USD)')
    ap.add_argument('--max-publish-per-day', type=int, default=MAX_PUBLISH_PER_DAY, help=f'直近 24 時間に作られた sites の日次上限(1 以上。既定 {MAX_PUBLISH_PER_DAY})')
    ap.add_argument('--judge-concurrency', type=int, default=1, help='判定段の並列数(1〜4)')
    ap.add_argument('--priority', choices=prio.MODES, default='leaf', help='取得・判定の行の選び方。leaf = 掲載数が目標未満の葉を埋める行を先に(機械順。既定)、none = identity_key 順')
    ap.add_argument('--tag-vocab-in-prompt', action='store_true', help='describe の指示文(キャッシュされる)に、既存タグの上位 150 件(ja|en)を足す。既定オフ(タグの再利用は決定的な正規化だけで行い、LLM のトークンを増やさない)')
    ap.add_argument('--backfill-empty', action='store_true', help='1 回だけ実行して終了: 判定済み(candidate/pending)で本文がほぼ空(text_len<80)・説明なしの行を empty_content で却下する(LLM 無し。既定 dry-run は件数だけ)')
    ap.add_argument('--reopen-empty', action='store_true', help='1 回だけ実行して終了: next_fetch_at が過ぎた empty_content の行を取得段へ戻す(next_fetch_at は印にすぎず自動では再開しない。既定 dry-run は件数だけ)')
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', action='store_true', help='既定。何も書かない')
    mode.add_argument('--apply', action='store_true', help='本番 D1 へ書く')
    a = ap.parse_args(argv)
    stages = [s.strip() for s in a.stages.split(',') if s.strip()]
    if not stages or any(s not in STAGES for s in stages):
        ap.error(f'--stages は {",".join(STAGES)} のカンマ区切り')
    limits = {}
    for s in DEFAULT_LIMITS:
        v = getattr(a, f'{s}_limit')
        v = a.limit if v is None else v
        limits[s] = DEFAULT_LIMITS[s] if v is None else v
    if min(limits.values()) < 1 or max(limits.values()) > MAX_LIMIT or a.rounds < 0 or (a.max_seconds is not None and a.max_seconds <= 0) or not 1 <= a.judge_concurrency <= 4 or a.budget_month <= 0 or a.max_publish_per_day < 1:
        ap.error(f'--limit は 1〜{MAX_LIMIT}、--rounds は 0 以上、--max-seconds は正、--judge-concurrency は 1〜4、--budget-month は正、--max-publish-per-day は 1 以上')
    if client is None:
        import media_online
        client = media_online.Cloudflare(min_request_interval=REQUEST_INTERVAL)
    if a.backfill_empty and a.reopen_empty:
        ap.error('--backfill-empty と --reopen-empty は同時に指定できない')
    if a.backfill_empty or a.reopen_empty:
        return one_shot(judge_stage.backfill_empty_content if a.backfill_empty else judge_stage.reopen_empty_content, client, a.apply,
                        lease=inject.get('lease'), out=inject.get('out', print))
    code, _, _ = run_pipeline(client, stages=stages, limits=limits, rounds=a.rounds, max_seconds=a.max_seconds, apply=a.apply,
                              budget_month=a.budget_month, concurrency=a.judge_concurrency, max_publish_per_day=a.max_publish_per_day, priority=a.priority, tag_vocab_in_prompt=a.tag_vocab_in_prompt, **inject)
    return code


if __name__ == '__main__':
    sys.exit(main())

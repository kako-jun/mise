#!/usr/bin/env python3
"""止まっている既存行を、緩めた基準(#306)で掲載の流れへ戻す。#304 の状態の食い違いも直す。本番 D1 に直接作用する。

  uv run python3 scripts/relax_requeue.py                     # 既定 dry-run: 何も書かない。理由別の件数・例・LLM 費用の見積り
  uv run python3 scripts/relax_requeue.py --apply [--limit N]  # 書く(リース・bookmark・小さいバッチ・読み戻し照合)

ローカルに状態を持たない(ファイルを作らない)。対象は毎回 D1 から導き直す。LLM 費用や取得の枠を使う戻し(refetch / rejudge / requalify)は
1 行につき 1 回だけ: 動かした行は discovery_cursors(source='relax')に印(動かす前の review_reason / reject_reason / notes)を同じバッチで
残し、取得や判定を挟んで同じ形に戻ってきても選ばない(already_requeued。何度実行しても再課金せず、--limit の枠も使わない)。
LLM が答えられなかった行(judge_refused)も戻さない。ドメイン名の形だけ(spam_like_name)は止める理由にせず、旧い却下は取得し直す。
`--exclude ホスト名か identity_key`(繰り返し・カンマ区切り可)で指定した行は、どの種類でも動かさない。
行の移し先(url_progress と url_candidates の両方を 1 つのバッチ = 1 トランザクションでそろえる):

  refetch   取得段の却下のうち #306 で理由にしなくなったもの(thin_content / not_japanese / no_title / ad_heavy / government /
            public_body_other_pipeline / redirect_offsite / spam_like_name)と、robots 拒否(#304 の判定器の修正後に引き直す)
            -> url_progress 'discovered'、url_candidates は state='discovered'・reject_reason/next_fetch_at/fetch_attempts を空に。
            取得段が取り直し、判定段が新しい基準で判定する(取得はネットワークのみ。LLM 費用は判定段で発生する)
  approve   判定済みの保留(candidate / pending)で、新しい承認ポリシーが承認し、掲載段のゲートも通る行
            -> review_state 'approved'(review_reason='relaxed:approve')、url_progress 'approved'(掲載段が拾う。LLM 無し)
  rejudge   新しいポリシーで説明・カテゴリが無いために止まる行と、旧い 'deferred' 判定の行(本文の材料はある)
            -> 判定をやり直す: review_state/review_reason/reviewed_at/notes を空に、url_progress 'fetched'(判定段が triage+describe)
  requalify 新しいポリシーは承認するが、掲載段の品質ゲート(gate:quality_tags / _name / _description / _categories)に落ちる行
            (旧い経路の英語だけのタグなど) -> review_reason を掲載段と同じ 'gate:quality_*' にする(状態は candidate / pending のまま)。
            requalify 段が describe を 1 回やり直し、ゲートを通れば承認する
  progress  #304: review_state が 'approved' なのに url_progress が candidate / discovered / fetched で、未掲載かつ掲載段のゲートを通る行
            -> url_progress 'approved'(掲載段が拾う。LLM 無し)
  progress_gate  同じ食い違いで未掲載だが、品質ゲートに落ちる行 -> url_progress 'approved'(掲載段 / requalify 段が直す。LLM 待ち)
  listed    掲載済みの URL の別表記(#304 の食い違い、または approve / rejudge / requalify になるはずの保留)
            -> review_state 'approved'、url_progress 'published'(sites は変えない。LLM 無し)。掲載段は掲載済みかより先に品質ゲートを
            見るので、'approved' に戻すと保留になり、掲載済みのサイトに requalify の LLM 費用がかかる

戻さないもの(理由別に数えるだけ): 人の決定(human:*)、合議で白猫が承認しなかった・却下票のある行(新しい指示文の合議 v2 で
投票し直す)、合議の実行中、掲載段のゲート・品質の保留(gate:* / quality:*。requalify 段の仕事)、新しいポリシーでも保留の行
(suspect_spam / suspect_parking / rights_suspect(#427: 権利の兆候は人・合議が見る))、取り下げ申請・blocklist、取得段の却下のうち掲載済みの URL の別表記(重複)、本文・title・meta のどれも無い行(no_material: 内容を推測で作らない)。スパム・駐車の reject、
noindex、empty_content、不達(failed)、ssrf_blocked、platform_page はそもそも選ばない。

LLM が使えない間(#308): `--no-llm` は LLM 無しで終わる approve / progress / listed だけを動かす。報告は「LLM 無しで掲載へ」
(approve + progress)・「掲載済みの状態合わせ」(listed)・「取得のあと判定で LLM 待ち」(refetch)・「LLM 待ち」
(rejudge + requalify + progress_gate)に分けて件数を出す。

終了コード: 0 正常 / 1 読み戻し不一致・bookmark が取れない / 2 リースが取れない。
"""
import argparse
import collections
import datetime
import json
import os
import sys
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
for _sub in ("enrich", "llm", "requests", "pipeline"):
    sys.path.insert(0, os.path.join(HERE, _sub))
import approve_policy  # noqa: E402
import hostnames  # noqa: E402
import import_requests  # noqa: E402
from progress_identity import progress_identity_key  # noqa: E402
from enrich import publish_stage  # noqa: E402

REFETCH_REASONS = ("thin_content", "not_japanese", "no_title", "ad_heavy", "government", "public_body_other_pipeline", "redirect_offsite",
                   "spam_like_name")
ROBOTS_REASONS = ("robots", "robots_disallowed")
REJUDGE_HOLDS = ("not_pass", "no_description", "no_valid_category")   # policy holds that a new judgement can resolve (not suspect_spam/parking)
REJUDGE_GATES = ("gate:no_description", "gate:no_valid_category", "gate:bad_categories_json", "gate:bad_tags_json")
PAGE = 300            # rows per read
ROWS_PER_BATCH = 10   # rows per client.batch (<= 3 statements per row)
MAX_PARAMS = 100
DEFAULT_LIMIT = 500
MAX_LIMIT = 2000
LEASE_KEY = "enrich"  # the runner's lease: never write while the enrichment runner is moving the same rows
LEASE_TTL = 1800
APPROVE_REASON = "relaxed:approve"
LISTED_REASON = "relaxed:already_listed"
MARK_SOURCE = "relax"   # discovery_cursors.source of the one-time marks
ONCE_KINDS = ("refetch", "rejudge", "requalify")   # these spend a fetch slot and / or LLM money: once per row
NO_LLM_KINDS = ("approve", "progress", "listed")
# LLM cost per row measured on production in 2026-11 (llm_ledger: describe 6,590 rows US$44.41 / triage 10,393 rows US$1.78 /
# deliberation 3 cats ~1,520 rows US$3.97). Used only for the dry-run estimate.
COST_TRIAGE = 0.00017
COST_DESCRIBE = 0.0067
COST_DELIBERATE = 0.0026
NOW = "strftime('%Y-%m-%dT%H:%M:%SZ','now')"


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def chunks(xs, n):
    for i in range(0, len(xs), n):
        yield xs[i:i + n]


# ------------------------------------------------------------------ in-memory indexes (read once)
class Listed:
    """Normalized URLs / top keys / progress keys of every listed site: the same "same site" rules as the publish stage."""
    def __init__(self, client, page=2000):
        self.norm, self.tops, self.pkeys, self.urls = set(), set(), set(), {}   # urls: site id -> url
        self.below = set()   # hosts with a listed page below their top that stands for them (publish_stage.listed_below)
        last = ""
        while True:
            rows = client.query("SELECT id, url, progress_key FROM sites WHERE id > ? ORDER BY id LIMIT ?", [last, page])
            if not rows:
                break
            last = rows[-1]["id"]
            for r in rows:
                self.urls[r["id"]] = r.get("url") or ""
                if r.get("url"):
                    self.norm.add(publish_stage.norm_url(r["url"]))
                    self.tops.add(publish_stage.top_key(r["url"]))
                    self.below.add(publish_stage.listed_below(r["id"], r["url"]))
                if r.get("progress_key"):
                    self.pkeys.add(r["progress_key"])
        self.count = len(self.pkeys)

    def has(self, row):
        key, cands, tops = publish_stage.dup_identity(row)
        if self.tops.intersection(tops) or self.below.intersection(tops):
            return True
        held = self.urls.get(publish_stage.site_id(key))
        if held is not None and not publish_stage.held_by_another_page(tops, held):
            return True
        for u in cands:
            try:
                if set(publish_stage.url_keys([u])) & self.norm or progress_identity_key(u) in self.pkeys:
                    return True
            except ValueError:
                pass
        return False


def hosts_of(row):
    out = set()
    for u in (row.get("url"), row.get("final_url")):
        try:
            h = (urllib.parse.urlsplit(u or "").hostname or "").rstrip(".").lower()
        except ValueError:
            continue
        if h:
            out.add(h)
    return out


def excluded(row, exclude):
    """exclude: lower-case host names (www ignored) or identity keys (trailing slash ignored)."""
    if not exclude:
        return False
    names = {hostnames.host_key(h) for h in hosts_of(row)} | {(row.get("identity_key") or "").rstrip("/").lower()}
    return bool(names & {hostnames.host_key(x.strip().lower().rstrip("/")) for x in exclude})


def load_marks(client, page=2000):
    out, last = set(), ""
    while True:
        rows = client.query("SELECT cursor_key FROM discovery_cursors WHERE source=? AND cursor_key > ? ORDER BY cursor_key LIMIT ?",
                            [MARK_SOURCE, last, page])
        if not rows:
            return out
        last = rows[-1]["cursor_key"]
        out.update(r["cursor_key"] for r in rows)


class Guards:
    """blocked_hosts and requests (removal approved / addition rejected), the same rules as the publish stage's INSERT guards."""
    def __init__(self, client):
        self.blocked = client.query("SELECT host, path_prefix FROM blocked_hosts")
        self.off = {r["normalized_key"] for r in client.query(
            "SELECT normalized_key FROM requests WHERE (type='add' AND status='rejected') OR (type='remove' AND status='approved')")}

    def stops(self, row):
        for u in [x for x in (row.get("final_url"), row.get("url")) if x]:
            try:
                key = import_requests.key_of(u)
            except Exception:  # noqa: BLE001
                continue
            if key in self.off or (self.blocked and import_requests.is_blocked(key, self.blocked)):
                return True
        return False


# ------------------------------------------------------------------ classification (no writes)
def has_material(row):
    return any((row.get(k) or "").strip() for k in ("title", "description", "text_head"))


def deliberation_concern(row):
    """A finished deliberation where the safety cat did not approve or any cat voted reject: the cats vote again (v2), not this tool."""
    if not row.get("d_status"):
        return None
    if row["d_status"] == "running" and (row.get("d_lease") or "") >= now_iso():
        return "deliberation_running"
    if row["d_status"] in ("meeting", "decided") and (row.get("shiro_vote") != "approve" or "reject" in (row.get("kuro_vote"), row.get("yomogi_vote"))):
        return "deliberation_concern"
    return None


def classify_pending(row):
    """A candidate / pending row -> (action | None, reason)."""
    why = row.get("review_reason") or ""
    if why.startswith("human:"):
        return None, "human"
    if why == "judge_refused":
        return None, "judge_refused"      # the model would not answer: asking again only pays again
    if why.startswith("quality:"):
        return None, "quality_hold"
    c = deliberation_concern(row)
    if c:
        return None, c
    if why.startswith("gate:") and why not in REJUDGE_GATES:
        return None, "gate_hold"
    if row.get("spam_verdict") == "reject":
        return None, "spam_reject"
    d, reason = approve_policy.explain(row)
    if d == approve_policy.APPROVE:
        gate = publish_stage.gate_reason(row)
        if gate is None:
            return "approve", "policy_ok"
        if gate in REJUDGE_GATES:
            d, reason = approve_policy.HOLD, gate
        elif gate.startswith("gate:quality_"):
            return "requalify", gate
        else:
            return None, gate
    if d == approve_policy.REJECT_STALE:
        return None, "stale_individual"
    if reason in REJUDGE_HOLDS or reason in REJUDGE_GATES:
        if row.get("spam_verdict") == "suspect" and row.get("spam_kind") in approve_policy.HOLD_KINDS:
            return None, "suspect_" + row["spam_kind"]
        if not has_material(row):
            return None, "no_material"
        return "rejudge", reason
    return None, reason


def classify(row, listed, guards, marks=frozenset(), exclude=()):
    """-> (action | None, reason). row: url_progress (p_state, p_updated) joined to url_candidates (c.*) and deliberations (d_*)."""
    if excluded(row, exclude):
        return None, "excluded"
    action, reason = classify_row(row, listed, guards)
    if action in ONCE_KINDS and row["identity_key"] in marks:
        return None, "already_requeued"
    return action, reason


def classify_row(row, listed, guards):
    ps = row["p_state"]
    if guards.stops(row):
        return None, "blocked_or_removed"
    if row.get("review_state") == "approved" and ps in ("candidate", "discovered", "fetched"):
        if listed.has(row):
            return "listed", "approved_not_in_progress"
        gate = publish_stage.gate_reason(row)
        if gate is None:
            return "progress", "approved_not_in_progress"
        return "progress_gate", gate
    if ps in ("rejected", "blocked") and not (row.get("review_state") or ""):
        rr = row.get("reject_reason") or ""
        if (ps == "rejected" and rr in REFETCH_REASONS) or (ps == "blocked" and rr in ROBOTS_REASONS):
            if listed.has(row):
                return None, "duplicate"
            return "refetch", rr
        return None, "other_reject"
    if ps == "candidate" and row.get("review_state") == "pending":
        action, reason = classify_pending(row)
        if action and listed.has(row):
            return "listed", "pending_" + action
        return action, reason
    return None, "other"


SELECT = ("SELECT p.identity_key AS identity_key, p.state AS p_state, p.updated_at AS p_updated, c.*, "
          "d.status AS d_status, d.lease_until AS d_lease, d.shiro_vote AS shiro_vote, d.kuro_vote AS kuro_vote, d.yomogi_vote AS yomogi_vote "
          "FROM url_progress p JOIN url_candidates c ON c.identity_key=p.identity_key LEFT JOIN deliberations d ON d.identity_key=p.identity_key "
          "WHERE p.identity_key > ? AND ("
          "(p.state='rejected' AND COALESCE(c.review_state,'')='' AND c.reject_reason IN (" + ",".join("?" * len(REFETCH_REASONS)) + ")) "
          "OR (p.state='blocked' AND COALESCE(c.review_state,'')='' AND c.reject_reason IN (" + ",".join("?" * len(ROBOTS_REASONS)) + ")) "
          "OR (p.state='candidate' AND c.review_state='pending') "
          "OR (p.state IN ('candidate','discovered','fetched') AND c.review_state='approved')) "
          "ORDER BY p.identity_key LIMIT ?")


def scan(client, listed, guards, page=PAGE, exclude=()):
    """-> (plan [(action, reason, row)], Counter((action|'keep', reason)))."""
    plan, counts, last = [], collections.Counter(), ""
    marks = load_marks(client)
    while True:
        rows = client.query(SELECT, [last, *REFETCH_REASONS, *ROBOTS_REASONS, int(page)])
        if not rows:
            break
        last = rows[-1]["identity_key"]
        for r in rows:
            r = dict(r)
            r["key"] = r["identity_key"]
            action, reason = classify(r, listed, guards, marks, exclude)
            if action == "requalify":
                r["_gate"] = reason
            counts[(action or "keep", reason)] += 1
            if action:
                plan.append((action, reason, r))
    return plan, counts


# ------------------------------------------------------------------ writes (one batch = one transaction per few rows)
def mark_statement(action, row, stamp):
    """Written in the same batch, only when the move above took effect."""
    k = row["identity_key"]
    value = json.dumps({"action": action, "at": stamp, "review_reason": row.get("review_reason"),
                        "reject_reason": row.get("reject_reason"), "notes": (row.get("notes") or "")[:1000]}, ensure_ascii=False)
    cond, extra = {"refetch": ("p.state='discovered' AND c.state='discovered' AND c.reject_reason IS NULL", []),
                   "rejudge": ("p.state='fetched' AND c.review_state IS NULL", []),
                   "requalify": ("p.state='candidate' AND c.review_reason=?", [row.get("_gate")])}[action]
    return ("INSERT OR IGNORE INTO discovery_cursors (source,cursor_key,cursor_value,updated_at) SELECT ?,?,?,datetime('now') "
            "WHERE EXISTS (SELECT 1 FROM url_progress p JOIN url_candidates c ON c.identity_key=p.identity_key "
            f"WHERE p.identity_key=? AND {cond})", [MARK_SOURCE, k, value, k] + extra)


def statements(action, row, stamp):
    """-> [(sql, params)] that move one row; every statement is guarded by the state that was read (compare-and-set)."""
    out = move_statements(action, row, stamp)
    return out + [mark_statement(action, row, stamp)] if action in ONCE_KINDS else out


def move_statements(action, row, stamp):
    k = row["identity_key"]
    if action == "refetch":
        return [("UPDATE url_candidates SET state='discovered', reject_reason=NULL, next_fetch_at=NULL, fetch_attempts=0, last_error=NULL, "
                 "updated_at=datetime('now') WHERE identity_key=? AND COALESCE(state,'')=? AND reject_reason=? AND COALESCE(review_state,'')=''",
                 [k, row.get("state") or "", row["reject_reason"]]),
                ("UPDATE url_progress SET state='discovered', reason_code=NULL, reason_text=NULL, updated_at=datetime('now') WHERE identity_key=? AND state=? AND EXISTS "
                 "(SELECT 1 FROM url_candidates WHERE identity_key=? AND state='discovered' AND reject_reason IS NULL)", [k, row["p_state"], k])]
    running = ("NOT EXISTS (SELECT 1 FROM deliberations WHERE identity_key=? AND status='running' AND lease_until >= " + NOW + ")")
    if action == "approve":
        return [("UPDATE url_candidates SET review_state='approved', review_reason=?, reviewed_at=?, updated_at=datetime('now') "
                 "WHERE identity_key=? AND review_state='pending' AND COALESCE(review_reason,'')=? AND " + running,
                 [APPROVE_REASON, stamp, k, row.get("review_reason") or "", k]),
                ("UPDATE url_progress SET state='approved', reason_code=NULL, reason_text=NULL, updated_at=datetime('now') WHERE identity_key=? AND state='candidate' AND EXISTS "
                 "(SELECT 1 FROM url_candidates WHERE identity_key=? AND review_state='approved' AND review_reason=?)", [k, k, APPROVE_REASON])]
    if action == "rejudge":
        return [("UPDATE url_candidates SET review_state=NULL, review_reason=NULL, reviewed_at=NULL, updated_at=datetime('now') "
                 "WHERE identity_key=? AND review_state='pending' AND COALESCE(review_reason,'')=? AND COALESCE(spam_verdict,'')=? AND " + running,
                 [k, row.get("review_reason") or "", row.get("spam_verdict") or "", k]),
                ("UPDATE url_progress SET state='fetched', reason_code=NULL, reason_text=NULL, updated_at=datetime('now') WHERE identity_key=? AND state='candidate' AND EXISTS "
                 "(SELECT 1 FROM url_candidates WHERE identity_key=? AND review_state IS NULL)", [k, k])]
    if action == "requalify":
        return [("UPDATE url_candidates SET review_reason=?, updated_at=datetime('now') WHERE identity_key=? AND review_state='pending' "
                 "AND COALESCE(review_reason,'')=? AND EXISTS (SELECT 1 FROM url_progress WHERE identity_key=? AND state='candidate') AND " + running,
                 [row["_gate"], k, row.get("review_reason") or "", k, k])]
    if action == "listed":
        stmts = []
        if row.get("review_state") != "approved":
            stmts.append(("UPDATE url_candidates SET review_state='approved', review_reason=?, reviewed_at=?, updated_at=datetime('now') "
                          "WHERE identity_key=? AND review_state='pending' AND COALESCE(review_reason,'')=? AND " + running,
                          [LISTED_REASON, stamp, k, row.get("review_reason") or "", k]))
        stmts.append(("UPDATE url_progress SET state='published', reason_code=NULL, reason_text=NULL, updated_at=datetime('now') WHERE identity_key=? AND state=? AND EXISTS "
                      "(SELECT 1 FROM url_candidates WHERE identity_key=? AND review_state='approved')", [k, row["p_state"], k]))
        return stmts
    if action in ("progress", "progress_gate"):
        return [("UPDATE url_progress SET state='approved', reason_code=NULL, reason_text=NULL, updated_at=datetime('now') WHERE identity_key=? AND state=? AND EXISTS "
                 "(SELECT 1 FROM url_candidates WHERE identity_key=? AND review_state='approved')", [k, row["p_state"], k])]
    raise ValueError(action)


EXPECT = {"refetch": ("discovered", lambda c: c["c_state"] == "discovered" and c["reject_reason"] is None),
          "approve": ("approved", lambda c: c["review_state"] == "approved" and c["review_reason"] == APPROVE_REASON),
          "rejudge": ("fetched", lambda c: c["review_state"] is None),
          "requalify": ("candidate", lambda c: (c["review_reason"] or "").startswith("gate:quality_")),
          "progress": ("approved", lambda c: c["review_state"] == "approved"),
          "progress_gate": ("approved", lambda c: c["review_state"] == "approved"),
          "listed": ("published", lambda c: c["review_state"] == "approved")}
STATE_ONLY = ("progress", "progress_gate")   # writes url_progress only


def read_back(client, keys):
    out = {}
    for part in chunks(keys, 90):
        for r in client.query("SELECT p.identity_key AS k, p.state AS p_state, c.state AS c_state, c.reject_reason, c.review_state, c.review_reason "
                              "FROM url_progress p JOIN url_candidates c ON c.identity_key=p.identity_key "
                              f"WHERE p.identity_key IN ({','.join('?' * len(part))})", part):
            out[r["k"]] = r
    return out


def apply_plan(client, plan, stats, out, heartbeat=None):
    """Writes ROWS_PER_BATCH rows per client.batch and reads every row back. A row nobody else touched must be fully moved
    (both tables) or not at all; a half move is verify_mismatch (exit 1). A row someone changed after the read is skipped_changed."""
    for group in chunks(plan, ROWS_PER_BATCH):
        if heartbeat:
            heartbeat()
        stamp = now_iso()
        stmts = [s for action, _, row in group for s in statements(action, row, stamp)]
        assert all(len(p) <= MAX_PARAMS for _, p in stmts)
        client.batch(stmts)
        back = read_back(client, [row["identity_key"] for _, _, row in group])
        for action, reason, row in group:
            b = back.get(row["identity_key"])
            want_p, cand_ok = EXPECT[action]
            moved_p = bool(b) and b["p_state"] == want_p
            moved_c = bool(b) and (action in STATE_ONLY or cand_ok(b))
            if moved_p and moved_c:
                stats["moved"][action] += 1
            elif not b or (action == "requalify" and not moved_c) or (not moved_p and (action in STATE_ONLY or not cand_ok(b))):
                stats["skipped_changed"] += 1   # someone else changed it after the read: the guards wrote nothing of ours
            else:
                stats["verify_mismatch"] += 1
                out(f"verify mismatch {row['identity_key']} ({action}): {dict(b) if b else None}")


# ------------------------------------------------------------------ report
def estimate(counts, plan, meeting_v2):
    n = collections.Counter(a for a, _, _ in plan)
    return {"rejudge_usd": round(n["rejudge"] * (COST_TRIAGE + COST_DESCRIBE), 2),
            "refetch_usd_max": round(n["refetch"] * (COST_TRIAGE + COST_DESCRIBE), 2),   # upper bound: every refetched row described
            "deliberation_v2_rows": meeting_v2, "deliberation_v2_usd": round(meeting_v2 * COST_DELIBERATE, 2),
            "requalify_usd": round((n["requalify"] + n["progress_gate"]) * COST_DESCRIBE, 2), "approve_usd": 0.0, "progress_usd": 0.0,
            "listed_usd": 0.0}


def meeting_v2_count(client):
    """Finished deliberations of rows still pending: the v2 prompt changes the version tag, so the deliberate stage votes them again."""
    r = client.query("SELECT COUNT(*) AS n FROM deliberations d JOIN url_candidates c ON c.identity_key=d.identity_key "
                     "JOIN url_progress p ON p.identity_key=d.identity_key WHERE d.status IN ('meeting','decided') AND c.review_state='pending' "
                     "AND p.state='candidate' AND COALESCE(c.review_reason,'') NOT LIKE 'gate:%'")
    return int(r[0]["n"]) if r else 0


def report(counts, plan, est, out, examples=3, month=None, cap=None):
    by_action = collections.Counter()
    for (a, _), n in counts.items():
        by_action[a] += n
    out("対象の内訳(action / reason / 件数):")
    for (a, why), n in sorted(counts.items(), key=lambda kv: (kv[0][0] == "keep", kv[0][0], -kv[1])):
        out(f"  {a:9} {why:40} {n}")
    out("合計: " + ", ".join(f"{a}={by_action[a]}" for a in (*EXPECT, "keep")))
    out(f"LLM 無しで掲載へ(approve+progress)={by_action['approve'] + by_action['progress']}  "
        f"掲載済みの状態合わせ(listed)={by_action['listed']}  取得のあと判定で LLM 待ち(refetch)={by_action['refetch']}  "
        f"LLM 待ち(rejudge+requalify+progress_gate)={by_action['rejudge'] + by_action['requalify'] + by_action['progress_gate']}")
    shown = collections.Counter()
    for a, why, r in plan:
        if shown[a] < examples:
            shown[a] += 1
            out(f"  例 {a:8} {why:28} {r['identity_key'][:70]}  {(r.get('title') or '')[:40]}")
    out("LLM 費用の見積り(US$。2026-11 の実測単価。月の上限は変えない): " + ", ".join(f"{k}={v}" for k, v in est.items()))
    if month is not None:
        out(f"当月の LLM 費用 {month:.2f} / 上限 {cap:.2f}")


def main(argv=None, *, client=None, lease=None, out=print, bookmark=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="既定。何も書かない")
    mode.add_argument("--apply", action="store_true", help="本番 D1 へ書く")
    ap.add_argument("--limit", type=int, default=DEFAULT_LIMIT, help=f"1 回に動かす行数(既定 {DEFAULT_LIMIT}、最大 {MAX_LIMIT})")
    ap.add_argument("--kinds", default=",".join(EXPECT), help="動かす種類(カンマ区切り)")
    ap.add_argument("--no-llm", action="store_true", help="LLM 無しで終わる行だけ(approve,progress,listed)。LLM が使えない間の既定の使い方(#308)")
    ap.add_argument("--allow-no-bookmark", action="store_true", help="Time Travel の bookmark が取れなくても書く")
    ap.add_argument("--exclude", action="append", default=[], metavar="HOST|IDENTITY_KEY",
                    help="動かさない行(ホスト名か identity_key。繰り返し・カンマ区切り可)")
    ap.add_argument("--examples", type=int, default=3)
    a = ap.parse_args(argv)
    kinds = {k.strip() for k in a.kinds.split(",") if k.strip()}
    known = kinds <= set(EXPECT)
    if a.no_llm:
        kinds &= set(NO_LLM_KINDS)
    if not known or not kinds or not 1 <= a.limit <= MAX_LIMIT:
        ap.error(f"--kinds は {','.join(EXPECT)} から、--limit は 1〜{MAX_LIMIT}")
    if client is None:
        import media_online
        client = media_online.Cloudflare(min_request_interval=0.3)
    import discover_online as do
    import enrich_online as eo
    lease = lease or do.Lease(client, ttl=LEASE_TTL, key=LEASE_KEY)
    if a.apply and not lease.acquire():
        out("lease: 補強ランナーが動いている。何もせず終了")
        return 2
    try:
        listed, guards = Listed(client), Guards(client)
        exclude = [x for v in a.exclude for x in v.split(",") if x.strip()]
        plan, counts = scan(client, listed, guards, exclude=exclude)
        est = estimate(counts, plan, meeting_v2_count(client))
        try:
            month = eo.month_spent(client)
        except Exception:  # noqa: BLE001
            month = None
        report(counts, plan, est, out, a.examples, month, eo.judge_stage.MONTHLY_CAP_USD)
        if not a.apply:
            out(f"dry-run: 何も書いていない(掲載済み {listed.count} 件を重複の判定に使用)")
            return 0
        todo = [x for x in plan if x[0] in kinds][:a.limit]
        try:
            out(f"pre-flight: Time Travel bookmark = {(bookmark or eo.time_travel_bookmark)(client)}")
        except Exception as e:  # noqa: BLE001
            if not a.allow_no_bookmark:
                out(f"停止(exit 1): Time Travel bookmark を取得できなかった({type(e).__name__})。--allow-no-bookmark で続行")
                return 1
            out("WARNING: bookmark なしで続行")
        stats = {"moved": collections.Counter(), "skipped_changed": 0, "verify_mismatch": 0}
        apply_plan(client, todo, stats, out, heartbeat=lease.renew if hasattr(lease, "renew") else None)
        out(f"applied: moved={dict(stats['moved'])} skipped_changed={stats['skipped_changed']} verify_mismatch={stats['verify_mismatch']} "
            f"(残り {len(plan) - len(todo)} 行は次の実行で)")
        return 1 if stats["verify_mismatch"] else 0
    finally:
        if a.apply:
            try:
                lease.release()
            except Exception as e:  # noqa: BLE001
                out(f"lease release failed: {e}")


if __name__ == "__main__":
    sys.exit(main())

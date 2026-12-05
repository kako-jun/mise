#!/usr/bin/env python3
"""Recheck already-listed sites against the stale-individual rule and write a human-review report + candidate SQL. Issue #129 (item 4).

  uv run python3 scripts/llm/recheck_stale.py [--db var/frontier.sqlite] [--today YYYY-MM-DD]
                                               [--report var/recheck-stale/report.md] [--sql var/recheck-stale/delist-candidates.sql]

The core of #129 (deterministic freshness signals, the LLM freshness / exempt judgement, the auto approve / reject policy)
only ever looked at rows still pending. This script is the other half: it re-reads the rows that were already approved
(= already listed; export_approved_sql.py turns them into the fr- sites) and lists the ones that NOW meet every condition
of the delisting candidate rule in docs/concept/listing-criteria.md:

  site_kind = individual (LLM judgement), freshness = stale, confidence = high, exempt = none, AND a deterministic
  freshness_signal_at that is STALE_YEARS (3) or more years old and is not only a copyright year
  (freshness_source = footer_copyright is weak evidence and never counts on its own).

The check itself is approve_policy.stale_evidence(), the same function the auto-reject path uses, so the recheck can
never drift from the listing criteria. Anything with no signal, a weak signal, an unknown freshness, a non-high
confidence or an exemption is NOT a candidate: a missing / weak sign is not evidence that a site stopped.

Read-only on the ledger (SQLite read-only mode); no network, no API, and it never touches production D1. The outputs
are derived files under var/ (git-ignored):
  - the report: totals, a breakdown of why the other listed rows are not candidates, and per candidate the evidence
    (key, listed site id, URL, the deterministic date and its source, freshness / exempt / confidence).
  - the candidate SQL: one guarded DELETE set per candidate (site_tags / site_categories / sites, in that order).
    It is a proposal for a human to review and apply through the normal D1 workflow; this script never applies it.
    Re-running it after a site is already gone changes nothing (DELETE of a missing row is a no-op).
"""
import argparse
import collections
import datetime
import os
import sqlite3
import sys
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(ROOT, "scripts", "pipeline"))
import approve_policy  # noqa: E402  (stale_evidence / stale_cutoff / WEAK_SOURCES / STALE_YEARS: the one definition of the rule)
import export_approved_sql  # noqa: E402  (site_id / q: the same fr- id and quoting as the listing export)

# Why a listed row is not a candidate, in the order the conditions of stale_evidence() are checked.
# The first failing condition wins, so the breakdown adds up to the number of non-candidate rows.
NOT_CANDIDATE_REASONS = (
    ("not_individual", "個人サイトでない（site_kind が individual でない）"),
    ("exempt", "例外あり（exempt が rare_genre / notable）"),
    ("exempt_unknown", "例外が未判定（exempt が NULL）"),
    ("freshness_not_stale", "LLM が停止と判定していない（freshness が active / unknown / 未判定）"),
    ("confidence_not_high", "信頼度が high でない"),
    ("no_signal", "決定論の日付が無い（freshness_signal_at が NULL）"),
    ("signal_copyright_only", "兆候が © の年だけ（弱い兆候は証拠にしない）"),
    ("signal_recent", "決定論の日付が 3 年未満（まだ新しい）"),
)


def not_candidate_reason(row, today=None):
    """The first condition of the candidate rule this row fails (None = it is a candidate). Mirrors stale_evidence()."""
    if row.get("site_kind") != "individual":
        return "not_individual"
    if row.get("exempt") in ("rare_genre", "notable"):
        return "exempt"
    if row.get("exempt") != "none":
        return "exempt_unknown"
    if row.get("freshness") != "stale":
        return "freshness_not_stale"
    if row.get("confidence") != "high":
        return "confidence_not_high"
    if not row.get("freshness_signal_at"):
        return "no_signal"
    if row.get("freshness_source") in approve_policy.WEAK_SOURCES:
        return "signal_copyright_only"
    if not approve_policy.signal_is_stale(row["freshness_signal_at"], today):
        return "signal_recent"
    return None


def load_listed(db_path):
    """Approved judgement rows (= already listed) joined with their frontier row, read-only."""
    uri = "file:" + urllib.parse.quote(os.path.abspath(db_path)) + "?mode=ro"
    con = sqlite3.connect(uri, uri=True)
    con.row_factory = sqlite3.Row
    try:
        return con.execute(
            "SELECT j.key, j.site_kind, j.freshness, j.exempt, j.confidence, j.reviewed_at, "
            "f.host, f.url, f.final_url, f.title, f.freshness_signal_at, f.freshness_source "
            "FROM llm_judgement j JOIN frontier f ON f.key = j.key "
            "WHERE j.review_state='approved' ORDER BY j.key").fetchall()
    finally:
        con.close()


def plan(rows, today=None):
    """-> (candidates [dict], Counter of not-candidate reasons). A row is a candidate only if stale_evidence() holds."""
    candidates, reasons = [], collections.Counter()
    for r in rows:
        row = dict(r)
        why = not_candidate_reason(row, today)
        if why is None:
            assert approve_policy.stale_evidence(row, today)  # the two readings of the rule must agree
            candidates.append(row)
        else:
            reasons[why] += 1
    return candidates, reasons


def delist_statements(row):
    """DELETE set for one candidate site (children first, as in public_bodies_sql.py). Idempotent."""
    sid = export_approved_sql.q(export_approved_sql.site_id(row["key"]))
    return [f"DELETE FROM site_tags WHERE site_id={sid};",
            f"DELETE FROM site_categories WHERE site_id={sid};",
            f"DELETE FROM sites WHERE id={sid};"]


def build_sql(candidates, today):
    head = ["-- Delisting candidates from the stale recheck of listed sites (scripts/llm/recheck_stale.py). Derived file: do not edit.",
            "-- PROPOSAL ONLY: a human reviews the matching report first. Never apply unreviewed; this file was NOT applied anywhere.",
            f"-- Rule (#129): individual + freshness=stale + confidence=high + exempt=none + deterministic signal on or before "
            f"{approve_policy.stale_cutoff(today).isoformat()} (not a copyright year only).",
            f"-- {len(candidates)} site(s). Idempotent: deleting a site that is already gone changes nothing."]
    body = []
    for row in candidates:
        body.append(f"-- {row['key']} signal {row['freshness_signal_at']} ({row['freshness_source']})")
        body += delist_statements(row)
    return "\n".join(head + body) + "\n"


def build_report(rows, candidates, reasons, today, db_label):
    cutoff = approve_policy.stale_cutoff(today).isoformat()
    lines = [f"# 既掲載サイトの再点検（#129 項目4）",
             "",
             f"- 実行日: {today.isoformat()}（基準日。この日付で 3 年判定をする）",
             f"- 台帳: {db_label}（読み取り専用。本番 D1 には接続していない）",
             f"- 対象: 台帳で承認済み（= 既掲載、`fr-` として書き出される行） {len(rows)} 件",
             f"- 基準: 個人サイト（site_kind=individual）・LLM が停止と判定（freshness=stale、信頼度 high）・"
             f"決定論の日付が {cutoff} 以前（3 年以上前。© の年だけは証拠にしない）・例外（exempt）なし。"
             f"判定は approve_policy.stale_evidence() をそのまま使う",
             "",
             f"## 結果",
             "",
             f"- **非掲載化の候補: {len(candidates)} 件**",
             f"- 候補でない既掲載: {len(rows) - len(candidates)} 件（内訳は下記。兆候が無い・弱い・不明なものは停止の証拠ではないので候補にしない）",
             "",
             "| 候補でない理由 | 件数 |",
             "|---|---:|"]
    label = dict(NOT_CANDIDATE_REASONS)
    for why, n in reasons.most_common():
        lines.append(f"| {label[why]} | {n} |")
    lines += ["", "## 候補一覧", ""]
    if not candidates:
        lines.append("候補は無い。")
    else:
        lines += ["| key | 掲載サイト id | URL | 決定論の日付 | 兆候の出所 | freshness | exempt | 信頼度 |",
                  "|---|---|---|---|---|---|---|---|"]
        for row in candidates:
            url = row["final_url"] or row["url"]
            lines.append(f"| {row['key']} | {export_approved_sql.site_id(row['key'])} | {url} | "
                         f"{row['freshness_signal_at']} | {row['freshness_source']} | {row['freshness']} | "
                         f"{row['exempt']} | {row['confidence']} |")
    lines += ["", "候補 SQL（このレポートと対のファイル）は人が内容を確認してから通常の D1 手順で適用する。"
              "この再点検では台帳も D1 も変更していない。", ""]
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", default=os.path.join(ROOT, "var", "frontier.sqlite"), help="frontier sqlite (read-only)")
    ap.add_argument("--today", help="基準日 YYYY-MM-DD（既定は今日。3 年判定とレポートの日付に使う）")
    ap.add_argument("--report", default=None, help="default var/recheck-stale/report.md")
    ap.add_argument("--sql", default=None, help="default var/recheck-stale/delist-candidates.sql")
    a = ap.parse_args(argv)
    if not os.path.exists(a.db):
        print(f"no ledger at {a.db}", file=sys.stderr)
        return 1
    today = datetime.date.fromisoformat(a.today) if a.today else datetime.date.today()
    try:
        rows = load_listed(a.db)
    except sqlite3.OperationalError as e:
        print(f"cannot read listed rows from {a.db}: {e}", file=sys.stderr)
        return 1
    candidates, reasons = plan(rows, today)
    report = build_report(rows, candidates, reasons, today, a.db)
    sql = build_sql(candidates, today)
    out_dir = os.path.join(ROOT, "var", "recheck-stale")
    report_path = a.report or os.path.join(out_dir, "report.md")
    sql_path = a.sql or os.path.join(out_dir, "delist-candidates.sql")
    for path, text in ((report_path, report), (sql_path, sql)):
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
    print(f"listed={len(rows)} candidates={len(candidates)}")
    for why, n in reasons.most_common():
        print(f"  not_candidate {why}: {n}")
    print(f"  -> {report_path}")
    print(f"  -> {sql_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Recheck already-listed sites against the stale-individual rule and write a human-review report + candidate SQL. Issue #129 (item 4).

  uv run python3 scripts/llm/recheck_stale.py [--db var/frontier.sqlite] [--today YYYY-MM-DD]
                                               [--report var/recheck-stale/report.md] [--sql var/recheck-stale/delist-candidates.sql]

The core of #129 (deterministic freshness signals, the LLM freshness / exempt judgement, the auto approve / reject policy)
only ever looked at rows still pending. This script is the other half: it re-reads the rows that are already listed
and lists the ones that NOW meet every condition of the delisting candidate rule in docs/concept/listing-criteria.md:

"Already listed" means exactly what export_approved_sql.build() would write out as an fr- site, not just
review_state='approved': the frontier row is still state='candidate', the verdict is pass / suspect, both descriptions
exist, the judgement has a valid category, and the row is not a duplicate of an earlier exported row (build() dedups
by the normalized URL key, import_requests.key_of(final_url or url)). The dedup is part of the scope on purpose: a
dedup-skipped row's fr- id is never inserted into D1, so counting it as listed would emit a DELETE for a site id that
does not exist while the twin row that WAS listed is judged on its own. Approved rows that fail any of these checks are
counted in the report as not listed (with the reason), never as candidates. Approved judgements with no frontier row
at all fall out of the INNER JOIN, so they are neither listed nor not-listed; the report still counts them in the
approved total and notes how many there were (a ledger inconsistency worth reconciling against the real ledger,
not a delisting target).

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

# Why an approved row is not "already listed" at all (the export_approved_sql.build() scope, checked in build()'s
# order after the frontier state). These rows are counted separately in the report; they are never candidates.
NOT_LISTED_REASONS = (
    ("state_not_candidate", "frontier の状態が candidate でない（掲載後に rejected / deferred 等へ移った）"),
    ("verdict_not_exportable", "spam_verdict が pass / suspect でない（書き出し対象外）"),
    ("no_description", "紹介文が欠ける（日英どちらか、または両方）"),
    ("no_valid_category", "有効なカテゴリが無い（壊れた値を含む）"),
    ("duplicate_url", "正規化 URL が先行する承認済み行と重複する（書き出しで先行行だけが載る）"),
)

# Why a listed row is not a candidate, in the order the conditions of stale_evidence() are checked.
# The first failing condition wins, so the breakdown adds up to the number of non-candidate rows.
NOT_CANDIDATE_REASONS = (
    ("not_individual", "個人サイトでない（site_kind が individual でない）"),
    ("exempt", "例外あり（exempt が rare_genre / notable）"),
    ("exempt_unknown", "例外が未判定（exempt が NULL）"),
    ("freshness_not_stale", "LLM が停止と判定していない（freshness が active / unknown / 未判定）"),
    ("confidence_not_high", "信頼度が high でない"),
    ("no_signal", "決定論の日付が無い（freshness_signal_at が NULL）"),
    ("signal_unparseable", "決定論の日付が日付として解釈できない（台帳の異常値）"),
    ("signal_copyright_only", "兆候が © の年だけ（弱い兆候は証拠にしない）"),
    ("signal_recent", "決定論の日付が 3 年未満（まだ新しい）"),
)


def not_candidate_reason(row, today=None):
    """The first condition of the candidate rule this row fails (None = it is a candidate). Mirrors stale_evidence(),
    except that an unparseable signal date gets its own reason instead of raising (stale_evidence() would raise)."""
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
    try:
        datetime.date.fromisoformat(str(row["freshness_signal_at"])[:10])
    except ValueError:
        return "signal_unparseable"  # a broken ledger value is not evidence of anything; count it and move on
    if row.get("freshness_source") in approve_policy.WEAK_SOURCES:
        return "signal_copyright_only"
    if not approve_policy.signal_is_stale(row["freshness_signal_at"], today):
        return "signal_recent"
    return None


def not_listed_reason(row, seen_url_keys):
    """The first export-scope condition this approved row fails (None = it is listed). Mirrors export_approved_sql.build():
    frontier state, verdict, both descriptions, a valid category, then the normalized-URL dedup (a row that passes
    every check claims its URL key in seen_url_keys, like build() does)."""
    if row.get("state") != "candidate":
        return "state_not_candidate"
    if row.get("spam_verdict") not in ("pass", "suspect"):
        return "verdict_not_exportable"
    if not (row.get("description_ja") and row.get("description_en")):
        return "no_description"
    try:
        has_category = bool(approve_policy.valid_categories(row.get("categories")))
    except (ValueError, TypeError):
        has_category = False  # a broken categories value (e.g. invalid JSON) is a ledger anomaly, not a valid category: count it and move on (like an unparseable signal date)
    if not has_category:
        return "no_valid_category"
    url_key = export_approved_sql.import_requests.key_of(row.get("final_url") or row.get("url") or "")
    if url_key in seen_url_keys:
        return "duplicate_url"
    seen_url_keys.add(url_key)
    return None


def load_scope(db_path):
    """-> (listed rows, Counter of not-listed reasons, count of approved judgements with no frontier row). Read-only.
    Listed = approved rows export_approved_sql.build() would write out (see the module docstring)."""
    uri = "file:" + urllib.parse.quote(os.path.abspath(db_path)) + "?mode=ro"
    con = sqlite3.connect(uri, uri=True)
    con.row_factory = sqlite3.Row
    try:
        rows = con.execute(
            "SELECT j.key, j.site_kind, j.freshness, j.exempt, j.confidence, j.reviewed_at, "
            "j.spam_verdict, j.description_ja, j.description_en, j.categories, "
            "f.host, f.url, f.final_url, f.title, f.state, f.freshness_signal_at, f.freshness_source "
            "FROM llm_judgement j JOIN frontier f ON f.key = j.key "
            "WHERE j.review_state='approved' ORDER BY j.key").fetchall()
        orphans = con.execute(
            "SELECT COUNT(*) FROM llm_judgement j LEFT JOIN frontier f ON f.key = j.key "
            "WHERE j.review_state='approved' AND f.key IS NULL").fetchone()[0]
    finally:
        con.close()
    listed, skipped, seen = [], collections.Counter(), set()
    for r in rows:
        why = not_listed_reason(dict(r), seen)
        if why is None:
            listed.append(r)
        else:
            skipped[why] += 1
    return listed, skipped, orphans


def load_listed(db_path):
    """The already-listed rows only (see load_scope)."""
    return load_scope(db_path)[0]


def plan(rows, today=None):
    """-> (candidates [dict], Counter of not-candidate reasons). A row is a candidate only if stale_evidence() holds."""
    candidates, reasons = [], collections.Counter()
    for r in rows:
        row = dict(r)
        why = not_candidate_reason(row, today)
        if why is None:
            # The two readings of the rule must agree. Checked explicitly, not with assert (python -O drops asserts).
            if not approve_policy.stale_evidence(row, today):
                raise ValueError(f"not_candidate_reason and stale_evidence disagree for {row.get('key')!r}")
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


def _flat(text):
    """One line, for SQL comments: a newline inside a value must not leak extra lines into the file."""
    return " ".join(str(text if text is not None else "").splitlines())


def _cell(text):
    """One Markdown table cell: newlines flattened, '|' escaped."""
    return _flat(text).replace("|", "\\|")


def build_sql(candidates, today):
    head = ["-- Delisting candidates from the stale recheck of listed sites (scripts/llm/recheck_stale.py). Derived file: do not edit.",
            "-- PROPOSAL ONLY: a human reviews the matching report first. Never apply unreviewed; this file was NOT applied anywhere.",
            f"-- Rule (#129): individual + freshness=stale + confidence=high + exempt=none + deterministic signal on or before "
            f"{approve_policy.stale_cutoff(today).isoformat()} (not a copyright year only).",
            f"-- {len(candidates)} site(s). Idempotent: deleting a site that is already gone changes nothing."]
    body = []
    for row in candidates:
        body.append(f"-- {_flat(row['key'])} signal {_flat(row['freshness_signal_at'])} ({_flat(row['freshness_source'])})")
        body += delist_statements(row)
    return "\n".join(head + body) + "\n"


def build_report(rows, candidates, reasons, today, db_label, skipped=None, orphans=0):
    skipped = skipped or collections.Counter()
    approved = len(rows) + sum(skipped.values())
    cutoff = approve_policy.stale_cutoff(today).isoformat()
    lines = [f"# 既掲載サイトの再点検（#129 項目4）",
             "",
             f"- 実行日: {today.isoformat()}（基準日。この日付で 3 年判定をする）",
             f"- 台帳: {db_label}（読み取り専用。本番 D1 には接続していない）",
             f"- 対象: 台帳で承認済み {approved + orphans} 件のうち、掲載書き出し（export_approved_sql.py）の条件を満たし"
             f"実際に `fr-` として書き出される行（既掲載） {len(rows)} 件",
             f"- 基準: 個人サイト（site_kind=individual）・LLM が停止と判定（freshness=stale、信頼度 high）・"
             f"決定論の日付が {cutoff} 以前（3 年以上前。© の年だけは証拠にしない）・例外（exempt）なし。"
             f"判定は approve_policy.stale_evidence() をそのまま使う"]
    if orphans:
        lines.append(f"- 注意: frontier 行が無い承認済み判定が {orphans} 件ある（台帳の不整合。承認済みの総数には含めたが、"
                     f"対象の件数には含めていない。実台帳での件数突き合わせ時に確認すること）")
    if skipped:
        lines += ["",
                  f"承認済みだが既掲載でない行: {sum(skipped.values())} 件（候補にはしない。内訳は下記）",
                  "",
                  "| 既掲載でない理由 | 件数 |",
                  "|---|---:|"]
        label = dict(NOT_LISTED_REASONS)
        for why, n in skipped.most_common():
            lines.append(f"| {label[why]} | {n} |")
    lines += ["",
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
        lines += ["| key | サイト名 | 掲載サイト id | URL | 決定論の日付 | 兆候の出所 | freshness | exempt | 信頼度 |",
                  "|---|---|---|---|---|---|---|---|---|"]
        for row in candidates:
            url = row["final_url"] or row["url"]
            lines.append(f"| {_cell(row['key'])} | {_cell(row.get('title'))} | {export_approved_sql.site_id(row['key'])} | {_cell(url)} | "
                         f"{_cell(row['freshness_signal_at'])} | {_cell(row['freshness_source'])} | {_cell(row['freshness'])} | "
                         f"{_cell(row['exempt'])} | {_cell(row['confidence'])} |")
    lines += ["", "候補 SQL（このレポートと対のファイル）は人が内容を確認してから通常の D1 手順で適用する。"
              "この再点検では台帳も D1 も変更していない。",
              "注意: 候補 SQL が消すのは候補行の `fr-` id だけ。同じサイトが別の id（`pb-` や手動登録など）で"
              "掲載されている場合はこの SQL では消えないので、適用時に確認すること。", ""]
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
    if a.today:
        try:
            today = datetime.date.fromisoformat(a.today)
        except ValueError:
            print(f"invalid --today {a.today!r}: expected a date as YYYY-MM-DD", file=sys.stderr)
            return 1
    else:
        today = datetime.date.today()
    try:
        rows, skipped, orphans = load_scope(a.db)
    except sqlite3.OperationalError as e:
        print(f"cannot read listed rows from {a.db}: {e}", file=sys.stderr)
        return 1
    candidates, reasons = plan(rows, today)
    report = build_report(rows, candidates, reasons, today, a.db, skipped, orphans)
    sql = build_sql(candidates, today)
    out_dir = os.path.join(ROOT, "var", "recheck-stale")
    report_path = a.report or os.path.join(out_dir, "report.md")
    sql_path = a.sql or os.path.join(out_dir, "delist-candidates.sql")
    for path, text in ((report_path, report), (sql_path, sql)):
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
    print(f"listed={len(rows)} candidates={len(candidates)}")
    for why, n in skipped.most_common():
        print(f"  not_listed {why}: {n}")
    if orphans:
        print(f"  approved_without_frontier_row: {orphans}")
    for why, n in reasons.most_common():
        print(f"  not_candidate {why}: {n}")
    print(f"  -> {report_path}")
    print(f"  -> {sql_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

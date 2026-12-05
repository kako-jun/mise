#!/usr/bin/env python3
"""Report the leftovers of the first load (#48): pending judgements, failed fetches and public-body-looking rows. Issue #132.

  uv run python3 scripts/llm/leftovers_report.py [--db var/frontier.sqlite] [--now ISO8601] [--sample 20]
                                                 [--report var/leftovers/report.md]

This is the counting / listing half of #132 only. It never decides anything: the approval / rejection of a pending
row (approve_policy.py / review_state.py), the re-fetch of a failed row (scripts/pipeline/run.py fetch) and the
verification of a public body (docs/collection/public-bodies.md: two independent sources + the reachability check)
stay separate steps a human runs afterwards, and the criteria themselves (#124 / #129 / #50) are not changed here.

Read-only on the ledger (SQLite read-only mode); no network, no API, and it never touches production D1.
The one output is a Markdown report under var/ (git-ignored), shaped so it can be pasted into Issue #132:

  - pending (llm_judgement.review_state='pending'): counts by verdict x confidence, suspect rows by spam_kind, and
    the approve_policy.py decision / reason for every row (the same explain() the auto-approval uses, so the report
    can never drift from the policy). Rows whose categories value is broken JSON are counted as an anomaly
    (decision 'error', reason broken_categories) instead of aborting the report, and so are rows the stale rule
    reaches whose freshness_signal_at is not a parseable date (reason signal_unparseable). Pending judgements
    with no frontier row (the LEFT JOIN leaves title / URL empty) are noted in the report as a ledger
    inconsistency, with their count and keys.
  - public-body-looking pending rows: approve_policy.public_looking() (the one definition) plus the concrete
    signal that matched (host suffix / host label / wording / pattern), as a hand-off list for the public-bodies
    verification route. Being listed here is not a judgement: since #306 a public body is listed like any other
    site, so this section only routes the rows the first load held back for a second look.
  - failed (frontier.state='failed'): counts by cause, derived from last_error / last_http_status (dns / connect /
    robots_unavailable / http_5xx / http_other / protocol / too_many_redirects / no_response / exception / other / unknown),
    and the rows a re-fetch would pick up now: exactly the failed half of scripts/pipeline/run.py fetch's
    selection (fetch_attempts < MAX_ATTEMPTS and the backoff in next_fetch_at has passed). Rows still backing off
    and rows that used up their attempts are counted separately. This script never re-fetches.
  - deferred (frontier.state='deferred'): counted by reject_reason only. Per the #50 policy these rows (pages
    under shared services) are not re-judged, so there is no per-row list.
  - a sample table of pending rows (key order, evenly spaced over the whole population with the first and
    last rows included, never score order) with empty
    verdict / note columns: the form in which a human records the sample check in Issue #132.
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
import approve_policy  # noqa: E402  (explain / public_looking / PUBLIC_*: the one definitions of the policy and the public-body signals)
import frontier  # noqa: E402  (now(): the ledger's timestamp format)

# scripts/pipeline/run.py fetch: a failed row is re-fetched while its total attempts stay under MAX_ATTEMPTS,
# once next_fetch_at has passed (BACKOFF_DAYS = 1 day x 2^(attempts-1)). Mirrored here so the report can name
# the rows that selection would pick; run.py stays the only place that actually fetches.
RETRY_MAX_ATTEMPTS = 3

# Cause of a failed fetch, in report order. The first matching rule wins.
CAUSES = (
    ("dns", "DNS（名前解決できない）"),
    ("connect", "接続できない（タイムアウト含む）"),
    ("robots_unavailable", "robots.txt が取れない"),
    ("http_5xx", "HTTP 5xx / 429 / 503"),
    ("http_other", "その他の HTTP 状態"),
    ("protocol", "プロトコル異常"),
    ("too_many_redirects", "リダイレクト過多"),
    ("no_response", "応答なし"),
    ("exception", "想定外の例外"),
    ("other", "その他"),
    ("unknown", "記録なし（last_error が空）"),
)


def cause_of(row):
    """The cause bucket of one failed frontier row, from last_error / last_http_status only (no network)."""
    err = (row.get("last_error") or "").strip()
    if err.startswith("http_"):
        try:
            code = int(err[5:])
        except ValueError:
            return "http_other"
        return "http_5xx" if code >= 500 or code in (429, 503) else "http_other"
    if err in ("dns", "connect", "robots_unavailable", "protocol", "too_many_redirects", "no_response"):
        return err
    if err.startswith("exception"):
        return "exception"
    if err:
        return "other"
    status = row.get("last_http_status")
    if status is not None:
        return "http_5xx" if status >= 500 or status in (429, 503) else "http_other"
    return "unknown"


def public_reason(row):
    """Why approve_policy.public_looking() matched, spelled out for the hand-off list (same constants, no second rule)."""
    host = (row.get("key") or row.get("host") or "").lower().split("/")[0].removeprefix("www.")
    for s in approve_policy.PUBLIC_HOST_SUFFIXES:
        if host.endswith(s):
            return f"host_suffix:{s}"
    if host.endswith(".jp") and host.split(".")[0] in approve_policy.PUBLIC_HOST_LABELS:
        return f"host_label:{host.split('.')[0]}"
    text = (row.get("title") or "") + (row.get("description_ja") or "")
    for w in approve_policy.PUBLIC_WORDS:
        if w in text:
            return f"word:{w}"
    for r in approve_policy.PUBLIC_PATTERNS:
        if r.search(text):
            return f"pattern:{r.pattern}"
    return ""  # public_looking() said no


def _policy(row):
    """approve_policy.explain(), with a broken ledger value counted as an anomaly (by its actual cause) instead of aborting.

    categories is checked first on its own: only a failure there is broken_categories. Once categories is known
    to parse, the remaining raise inside explain() is stale_evidence()'s date parsing of freshness_signal_at
    (date.fromisoformat), so that failure is named signal_unparseable, the same split recheck_stale.py makes.
    A signal date on a row the stale rule does not reach is never parsed by explain(), so it is not an anomaly here."""
    try:
        approve_policy.valid_categories(row.get("categories"))
    except (ValueError, TypeError):
        return "error", "broken_categories"
    try:
        return approve_policy.explain(row)
    except (ValueError, TypeError):
        return "error", "signal_unparseable"


def load(db_path):
    """-> dict of the raw row sets. Read-only; raises sqlite3.OperationalError on a missing / old ledger."""
    uri = "file:" + urllib.parse.quote(os.path.abspath(db_path)) + "?mode=ro"
    con = sqlite3.connect(uri, uri=True)
    con.row_factory = sqlite3.Row
    try:
        pending = con.execute(
            "SELECT j.key, j.spam_verdict, j.spam_kind, j.confidence, j.site_kind, j.freshness, j.exempt, "
            "j.description_ja, j.description_en, j.categories, f.freshness_signal_at, f.freshness_source, "
            "f.host, f.url, f.title, f.state AS frontier_state "
            "FROM llm_judgement j LEFT JOIN frontier f ON f.key = j.key "
            "WHERE j.review_state='pending' ORDER BY j.key").fetchall()
        failed = con.execute(
            "SELECT key, host, url, fetch_attempts, next_fetch_at, last_fetched_at, last_http_status, last_error, robots_status "
            "FROM frontier WHERE state='failed' ORDER BY key").fetchall()
        deferred = con.execute(
            "SELECT COALESCE(reject_reason, '-') AS reason, COUNT(*) AS n FROM frontier "
            "WHERE state='deferred' GROUP BY 1 ORDER BY 2 DESC, 1").fetchall()
        states = con.execute("SELECT state, COUNT(*) AS n FROM frontier GROUP BY 1 ORDER BY 2 DESC, 1").fetchall()
    finally:
        con.close()
    return {"pending": [dict(r) for r in pending], "failed": [dict(r) for r in failed],
            "deferred": [(r["reason"], r["n"]) for r in deferred],
            "states": [(r["state"], r["n"]) for r in states]}


def plan(data, now, sample=20):
    """-> the report's structured content (pure: no I/O, `now` is the ledger-format timestamp string)."""
    pending = data["pending"]
    by_verdict_conf = collections.Counter((r["spam_verdict"], r["confidence"]) for r in pending)
    suspect_kinds = collections.Counter(r["spam_kind"] for r in pending if r["spam_verdict"] == "suspect")
    policy = collections.Counter()
    public_rows = []
    for r in pending:
        policy[_policy(r)] += 1
        if approve_policy.public_looking(r):
            public_rows.append({**r, "public_reason": public_reason(r)})
    # Pending judgements whose LEFT JOIN found no frontier row (title / URL stay empty): a ledger inconsistency
    # worth reconciling, noted in the report like recheck_stale.py notes approved rows with no frontier row.
    # Only rows that actually went through load() carry the frontier_state key; plan()-only rows are not counted.
    missing_frontier = [r["key"] for r in pending if "frontier_state" in r and r["frontier_state"] is None]
    causes = collections.Counter(cause_of(r) for r in data["failed"])
    retryable, backing_off, exhausted = [], 0, 0
    for r in data["failed"]:
        if int(r["fetch_attempts"] or 0) >= RETRY_MAX_ATTEMPTS:
            exhausted += 1
        elif r["next_fetch_at"] and r["next_fetch_at"] > now:
            backing_off += 1
        else:
            retryable.append({**r, "cause": cause_of(r)})
    return {"by_verdict_conf": by_verdict_conf, "suspect_kinds": suspect_kinds, "policy": policy,
            "missing_frontier": missing_frontier,
            "public_rows": public_rows, "causes": causes, "retryable": retryable,
            "backing_off": backing_off, "exhausted": exhausted,
            "sample_rows": sample_rows(pending, sample)}


def sample_rows(rows, sample):
    """Evenly spaced over the whole population, first and last row included (never a fixed integer step:
    pending[::step] with step = len // sample systematically drops the tail whenever len % sample != 0,
    and the sample check feeds the criteria decision, so a systematic bias is not acceptable).
    Index i is round(i * (n - 1) / (sample - 1)), so the picks always span the full key-ordered list."""
    n = len(rows)
    if n == 0 or sample < 1:
        return []
    if sample >= n:
        return list(rows)
    if sample == 1:
        return [rows[0]]
    return [rows[round(i * (n - 1) / (sample - 1))] for i in range(sample)]


def _cell(text):
    """One Markdown table cell: newlines flattened, '|' escaped (same rule as recheck_stale.py)."""
    return " ".join(str(text if text is not None else "").splitlines()).replace("|", "\\|")


def build_report(data, p, now, db_label, sample=20):
    pending, failed = data["pending"], data["failed"]
    lines = ["# 初回投入の残件整理（#132）",
             "",
             f"- 実行時刻: {now}（バックオフ判定の基準。この時刻で next_fetch_at と比べる）",
             f"- 台帳: {db_label}（読み取り専用。本番 D1 には接続していない）",
             "- このレポートは集計と一覧化だけを行う。承認 / 却下の適用（approve_policy.py / review_state.py）、"
             "failed の再取得（scripts/pipeline/run.py fetch）、公的機関らしい行の裏取り"
             "（docs/collection/public-bodies.md の 2 出典 + 到達確認）は、それぞれ人が別途実行する運用作業。",
             "",
             "## 台帳の状態別件数",
             "",
             "| frontier.state | 件数 |",
             "|---|---:|"]
    for state, n in data["states"]:
        lines.append(f"| {_cell(state)} | {n} |")
    lines += ["",
              f"## pending（review_state='pending'）: {len(pending)} 件",
              ""]
    if p.get("missing_frontier"):
        lines.append(f"- 注意: frontier 行が無い pending 判定が {len(p['missing_frontier'])} 件ある（台帳の不整合。"
                     f"title / URL は空になる。実台帳での件数突き合わせ時に確認すること）: "
                     + ", ".join(_cell(k) for k in p["missing_frontier"]))
        lines.append("")
    lines += [
              "| verdict | confidence | 件数 |",
              "|---|---|---:|"]
    for (v, c), n in sorted(p["by_verdict_conf"].items(), key=lambda kv: (kv[0][0], kv[0][1])):
        lines.append(f"| {_cell(v)} | {_cell(c)} | {n} |")
    lines += ["", "### suspect の種別（spam_kind）", "", "| spam_kind | 件数 |", "|---|---:|"]
    for kind, n in p["suspect_kinds"].most_common():
        lines.append(f"| {_cell(kind)} | {n} |")
    if not p["suspect_kinds"]:
        lines.append("| （suspect は無い） | 0 |")
    lines += ["", "### 現在の承認ポリシー（approve_policy.py）での内訳", "",
              "基準そのものは変えていない。サンプル確認の結果を受けて基準を調整するかどうかは、この表を見て人が決める。",
              "", "| decision | reason | 件数 |", "|---|---|---:|"]
    for (d, why), n in sorted(p["policy"].items(), key=lambda kv: (kv[0][0], -kv[1])):
        lines.append(f"| {_cell(d)} | {_cell(why)} | {n} |")
    lines += ["",
              f"## 公的機関らしい pending: {len(p['public_rows'])} 件（裏取り経路への振り分け）",
              "",
              "判定は approve_policy.public_looking()（ホストの接尾辞・ラベル、題名 / 紹介文の語と型）。"
              "ここに挙がることは掲載可否の判定ではない（#306 で公的機関も掲載対象）。"
              "裏取りは public-bodies の流儀（2 つ以上の独立した出典でホスト一致 + 到達確認）で行い、"
              "出典が揃わないものは却下する。結果は下の表の列に記録する。",
              ""]
    if not p["public_rows"]:
        lines.append("該当は無い。")
    else:
        lines += ["| key | URL | title | verdict / confidence | 当たった信号 | 出典1 | 出典2 | 到達確認 | 扱い（裏取りへ / 却下） |",
                  "|---|---|---|---|---|---|---|---|---|"]
        for r in p["public_rows"]:
            url = r.get("url") or ""
            lines.append(f"| {_cell(r['key'])} | {_cell(url)} | {_cell(r.get('title'))} | {_cell(r['spam_verdict'])} / {_cell(r['confidence'])} | "
                         f"{_cell(r['public_reason'])} |  |  |  |  |")
    lines += ["",
              f"## failed（frontier.state='failed'）: {len(failed)} 件",
              "",
              "| 原因 | 件数 |",
              "|---|---:|"]
    label = dict(CAUSES)
    for cause, _ in CAUSES:
        if p["causes"].get(cause):
            lines.append(f"| {_cell(label[cause])}（{_cell(cause)}） | {p['causes'][cause]} |")
    lines += ["",
              f"- 再取得可能（試行 {RETRY_MAX_ATTEMPTS} 回未満でバックオフ明け）: {len(p['retryable'])} 件（下の一覧）",
              f"- バックオフ中（next_fetch_at が未来）: {p['backing_off']} 件",
              f"- 試行上限に達したもの: {p['exhausted']} 件（run.py fetch は拾わない。戻すかどうかは人が決める）",
              ""]
    if not p["retryable"]:
        lines.append("再取得可能な行は無い。")
    else:
        lines += ["| key | URL | 原因 | 試行 | next_fetch_at | 最終取得 |",
                  "|---|---|---|---:|---|---|"]
        for r in p["retryable"]:
            lines.append(f"| {_cell(r['key'])} | {_cell(r.get('url'))} | {_cell(r['cause'])} | {int(r['fetch_attempts'] or 0)} | "
                         f"{_cell(r.get('next_fetch_at'))} | {_cell(r.get('last_fetched_at'))} |")
    lines += ["",
              f"## deferred（frontier.state='deferred'）: {sum(n for _, n in data['deferred'])} 件",
              "",
              "#50 の方針（共有サービス配下は当面載せない）に従い再判定しない。件数の確認だけを行う。",
              "", "| reject_reason | 件数 |", "|---|---:|"]
    for reason, n in data["deferred"]:
        lines.append(f"| {_cell(reason)} | {n} |")
    if not data["deferred"]:
        lines.append("| （deferred は無い） | 0 |")
    lines += ["",
              f"## サンプル確認の記録（pending から等間隔で {len(p['sample_rows'])} 件）",
              "",
              "key 順に、母集団全体へ行き渡る等間隔（先頭と末尾を含む）で抜く（score 順は使わない）。中身を見た結果を「判定」「メモ」に記入し、"
              "この表を Issue #132 に貼る。判定の値は 承認 / 却下 / 裏取りへ のいずれか。",
              ""]
    if not p["sample_rows"]:
        lines.append("pending は無い。")
    else:
        lines += ["| key | title | verdict | spam_kind | confidence | ポリシーの decision / reason | 公的機関らしい | 判定 | メモ |",
                  "|---|---|---|---|---|---|---|---|---|"]
        for r in p["sample_rows"]:
            d, why = _policy(r)
            pub = public_reason(r) if approve_policy.public_looking(r) else ""
            lines.append(f"| {_cell(r['key'])} | {_cell(r.get('title'))} | {_cell(r['spam_verdict'])} | {_cell(r['spam_kind'])} | {_cell(r['confidence'])} | "
                         f"{_cell(d)} / {_cell(why)} | {_cell(pub)} |  |  |")
    lines.append("")
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", default=os.path.join(ROOT, "var", "frontier.sqlite"), help="frontier sqlite (read-only)")
    ap.add_argument("--now", default=None, help="backoff reference time, ISO 8601 (normalized to the ledger format UTC/seconds; default: frontier.now())")
    ap.add_argument("--sample", type=int, default=20, help="pending sample size for the check table")
    ap.add_argument("--report", default=None, help="default var/leftovers/report.md")
    a = ap.parse_args(argv)
    if not os.path.exists(a.db):
        print(f"no ledger at {a.db}", file=sys.stderr)
        return 1
    if a.sample < 1:
        print("--sample must be >= 1", file=sys.stderr)
        return 1
    if a.now:
        # --now is compared against next_fetch_at as a string, so parse and re-emit it in the ledger format
        # (UTC, seconds) first: a bare date or an offset form would otherwise compare differently from run.py,
        # which compares against frontier.now(). An unparseable value is an error, like recheck_stale.py --today.
        try:
            parsed = datetime.datetime.fromisoformat(a.now)
        except ValueError:
            print(f"invalid --now {a.now!r}: expected an ISO 8601 datetime (e.g. 2026-12-05T00:00:00+00:00)", file=sys.stderr)
            return 1
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=datetime.timezone.utc)
        now = parsed.astimezone(datetime.timezone.utc).isoformat(timespec="seconds")
    else:
        now = frontier.now()
    try:
        data = load(a.db)
    except sqlite3.OperationalError as e:
        print(f"cannot read leftover rows from {a.db}: {e}", file=sys.stderr)
        return 1
    p = plan(data, now, a.sample)
    report_path = a.report or os.path.join(ROOT, "var", "leftovers", "report.md")
    os.makedirs(os.path.dirname(os.path.abspath(report_path)), exist_ok=True)
    with open(report_path, "w", encoding="utf-8") as f:
        f.write(build_report(data, p, now, a.db, a.sample))
    print(f"pending={len(data['pending'])} public_looking={len(p['public_rows'])} "
          f"failed={len(data['failed'])} retryable={len(p['retryable'])} "
          f"deferred={sum(n for _, n in data['deferred'])}")
    for cause, _ in CAUSES:
        if p["causes"].get(cause):
            print(f"  failed {cause}: {p['causes'][cause]}")
    print(f"  -> {report_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

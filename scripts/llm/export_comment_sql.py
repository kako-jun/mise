#!/usr/bin/env python3
"""Write cat-comment results (scripts/llm/cat_comments.py) as an idempotent SQL file for site_comments (#307, 0047).

  uv run python3 scripts/llm/export_comment_sql.py [--results var/cat-comment-results.json] [--out var/site-comments.sql] [--current DB]

Read-only on the results; no network, no API. The SQL is a derived file under var/ (git-ignored). One
INSERT per (site, cat) with a non-empty line, guarded by the input hash: re-running the same export
changes nothing, and a regenerated comment (different input_hash) replaces the old row. A cat with no
line produces NO statement, so a partial regeneration never deletes another cat's existing comment --
deletion, if ever wanted, is a deliberate separate operation.

--current DB (a sqlite file of the target, e.g. a local D1 export): rows whose stored input_hash
already matches are left out of the SQL and counted as unchanged. Without it the SQL still guards
itself (the ON CONFLICT ... WHERE), the summary just cannot say what will actually change.
Applying the SQL to production D1 is a separate, approved step (docs/collection/cat-comments.md).
"""
import argparse
import json
import os
import sqlite3
import sys
import urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "scripts", "llm"))
import cat_comments  # noqa: E402  (CATS order)
import export_approved_sql  # noqa: E402  (q(): the one SQL quoting definition)


def q(v):
    return export_approved_sql.q(v)


def statements(site_id, comments, input_hash, model, generated_at):
    out = []
    for cat in cat_comments.CATS:
        text = comments.get(cat)
        if not text:
            continue
        out.append(
            f"INSERT INTO site_comments (site_id, cat, text_ja, text_en, input_hash, model, generated_at) "
            f"VALUES ({q(site_id)}, {q(cat)}, {q(text)}, NULL, {q(input_hash)}, {q(model)}, {q(generated_at)}) "
            f"ON CONFLICT(site_id, cat) DO UPDATE SET text_ja=excluded.text_ja, text_en=excluded.text_en, "
            f"input_hash=excluded.input_hash, model=excluded.model, generated_at=excluded.generated_at "
            f"WHERE site_comments.input_hash IS NOT excluded.input_hash;")
    return out


def read_current(path):
    """-> {(site_id, cat): input_hash} from a sqlite file of the target, read-only."""
    con = sqlite3.connect("file:" + urllib.parse.quote(os.path.abspath(path)) + "?mode=ro", uri=True)
    try:
        return {(r[0], r[1]): r[2] for r in con.execute("SELECT site_id, cat, input_hash FROM site_comments")}
    finally:
        con.close()


def build(results, current=None):
    """-> (sql text, stats). results: the parsed cat-comment-results.json list."""
    stats = {"results": len(results), "invalid": 0, "no_comments": 0, "rows": 0, "unchanged": 0, "sites": 0}
    body = []
    for r in results:
        if r.get("error") or r.get("skipped"):
            if r.get("error"):
                stats["invalid"] += 1
            continue
        comments = r.get("comments") or {}
        if not comments:
            stats["no_comments"] += 1
            continue
        rows = []
        for cat in cat_comments.CATS:
            if not comments.get(cat):
                continue
            if current is not None and current.get((r["id"], cat)) == r.get("input_hash"):
                stats["unchanged"] += 1
                continue
            rows.append(cat)
        if not rows:
            continue
        stats["sites"] += 1
        body.append(f"-- {r['id']}")
        body += statements(r["id"], {c: comments[c] for c in rows},
                           r.get("input_hash"), r.get("model"), r.get("generated_at"))
        stats["rows"] += len(rows)
    head = ["-- Cat comments from the #307 generation cycle (scripts/llm/export_comment_sql.py). Derived file: do not edit.",
            "-- Idempotent: every INSERT is guarded by input_hash; re-running changes nothing, a new input_hash replaces the row.",
            f"-- {stats['rows']} comment(s) for {stats['sites']} site(s)."]
    return "\n".join(head + body) + "\n", stats


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--results", default=os.path.join(ROOT, "var", "cat-comment-results.json"))
    ap.add_argument("--out", default=os.path.join(ROOT, "var", "site-comments.sql"))
    ap.add_argument("--current", help="sqlite file of the target (local D1) to read the present site_comments")
    ap.add_argument("--dry-run", action="store_true", help="print the summary only, write no SQL")
    a = ap.parse_args(argv)
    if not os.path.exists(a.results):
        print(f"no results at {a.results} (run scripts/llm/cat_comments.py first)", file=sys.stderr)
        return 1
    with open(a.results, encoding="utf-8") as f:
        results = json.load(f)
    current = None
    if a.current:
        try:
            current = read_current(a.current)
        except sqlite3.OperationalError as e:
            print(f"cannot read site_comments from {a.current}: {e}", file=sys.stderr)
            return 1
    sql, stats = build(results, current)
    print(", ".join(f"{k}={v}" for k, v in stats.items())
          + ("" if current is not None else " (no --current: unchanged rows are counted by the SQL guard, not here)"),
          file=sys.stderr)
    if not a.dry_run:
        os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
        with open(a.out, "w", encoding="utf-8") as f:
            f.write(sql)
        print(f"-> {a.out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())

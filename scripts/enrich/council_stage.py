"""Stage "council": project finished deliberations into council_posts, the public layer of the
deliberation corner (#53).

deliberations (0039) stays private: the public API / SSR never select it (tests scan src/).
This stage is the only bridge. It copies ONLY the publishable fields of decided / meeting rows
-- display name, host, the three cats' votes and factual reasons, the decision, and adult as a
bare attribute -- into council_posts (0046), which is what GET /api/council reads. Model names,
requester data and internal notes never cross over. Removal requests are not projected here
(their public form is counts / states / general reasons only, handled separately).

Idempotent and cheap (no LLM, no files): a post is rewritten only when the fingerprint of its
source fields changes, and posts whose source is no longer decided / meeting (re-deliberation
claimed it back, or the row vanished) are deleted. Dry-run (apply=False) only reports counts.
"""
import datetime
import hashlib
import json
import os
import sys
from urllib.parse import urlsplit

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

CATS = ("shiro", "kuro", "yomogi")

SOURCE_SQL = (
    "SELECT d.identity_key, d.status, d.decision, d.decided_at, "
    "d.shiro_vote, d.shiro_reason, d.kuro_vote, d.kuro_reason, d.yomogi_vote, d.yomogi_reason, "
    "p.url AS url, s.name AS site_name, c.site_name AS candidate_name, c.adult AS adult "
    "FROM deliberations d "
    "JOIN url_progress p ON p.identity_key = d.identity_key "
    "LEFT JOIN sites s ON s.id = (SELECT s2.id FROM sites s2 WHERE s2.progress_key = d.identity_key "
    "ORDER BY s2.registered_at DESC LIMIT 1) "
    "LEFT JOIN url_candidates c ON c.identity_key = d.identity_key "
    "WHERE d.status IN ('decided','meeting') ORDER BY d.identity_key"
)

EXISTING_SQL = "SELECT identity_key, source_hash FROM council_posts"

UPSERT_SQL = (
    "INSERT INTO council_posts (identity_key, url, host, name, status, decision, "
    "shiro_vote, shiro_reason, kuro_vote, kuro_reason, yomogi_vote, yomogi_reason, "
    "adult, decided_at, source_hash, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
    "ON CONFLICT(identity_key) DO UPDATE SET url=excluded.url, host=excluded.host, name=excluded.name, "
    "status=excluded.status, decision=excluded.decision, shiro_vote=excluded.shiro_vote, "
    "shiro_reason=excluded.shiro_reason, kuro_vote=excluded.kuro_vote, kuro_reason=excluded.kuro_reason, "
    "yomogi_vote=excluded.yomogi_vote, yomogi_reason=excluded.yomogi_reason, adult=excluded.adult, "
    "decided_at=excluded.decided_at, source_hash=excluded.source_hash, updated_at=excluded.updated_at"
)

DELETE_SQL = "DELETE FROM council_posts WHERE identity_key=?"


def host_of(url):
    """Display host for a URL: lowercased hostname (port dropped). '' when unparseable."""
    try:
        return (urlsplit(url).hostname or "").lower()
    except ValueError:
        return ""


def project(row):
    """One deliberations row (joined) -> one council_posts row (dict), or None if not publishable."""
    if row.get("status") not in ("decided", "meeting"):
        return None
    post = {
        "identity_key": row["identity_key"],
        "url": row.get("url") or "",
        "host": host_of(row.get("url") or ""),
        "name": row.get("site_name") or row.get("candidate_name"),
        "status": row["status"],
        "decision": row.get("decision"),
        "adult": row.get("adult"),
        "decided_at": row.get("decided_at"),
    }
    for cat in CATS:
        post[f"{cat}_vote"] = row.get(f"{cat}_vote")
        post[f"{cat}_reason"] = row.get(f"{cat}_reason")
    post["source_hash"] = fingerprint(post)
    return post


def fingerprint(post):
    """Stable fingerprint of every projected field except the fingerprint itself."""
    payload = {k: v for k, v in post.items() if k != "source_hash"}
    return hashlib.sha256(json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()


def plan(source_rows, existing):
    """-> (upserts, deletes): posts to write (new or changed) and identity_keys to remove.

    existing: {identity_key: source_hash} of the current council_posts."""
    upserts, seen = [], set()
    for row in source_rows:
        post = project(row)
        if post is None:
            continue
        seen.add(post["identity_key"])
        if existing.get(post["identity_key"]) != post["source_hash"]:
            upserts.append(post)
    deletes = [key for key in existing if key not in seen]
    return upserts, deletes


def run(client, apply=False, log=print):
    source_rows = client.query(SOURCE_SQL)
    existing = {r["identity_key"]: r["source_hash"] for r in client.query(EXISTING_SQL)}
    upserts, deletes = plan(source_rows, existing)
    stats = {
        "selected": len(source_rows),
        "projected": len(upserts),
        "removed": len(deletes),
        "unchanged": len(source_rows) - len(upserts),
    }
    if not apply:
        log(f"council: dry-run: 公開 {stats['selected']} 件中 書く {stats['projected']} 件・消す {stats['removed']} 件")
        return stats
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    stmts = []
    for post in upserts:
        stmts.append((UPSERT_SQL, [
            post["identity_key"], post["url"], post["host"], post["name"], post["status"], post["decision"],
            post["shiro_vote"], post["shiro_reason"], post["kuro_vote"], post["kuro_reason"],
            post["yomogi_vote"], post["yomogi_reason"], post["adult"], post["decided_at"],
            post["source_hash"], now,
        ]))
    for key in deletes:
        stmts.append((DELETE_SQL, [key]))
    if stmts:
        client.batch(stmts)
    back = {r["identity_key"]: r["source_hash"] for r in client.query(EXISTING_SQL)}
    expected = {p["identity_key"]: p["source_hash"] for p in (project(r) for r in source_rows) if p}
    if back != expected:
        raise RuntimeError("council: 読み戻し検証が一致しない")
    log(f"council: 公開 {stats['selected']} 件(書いた {stats['projected']} 件・消した {stats['removed']} 件)")
    return stats

#!/usr/bin/env python3
"""Auto-approval policy for LLM judgements. Issue #129, relaxed by #306 (decisions: docs/decisions.md 2026-11-18, 2026-11-20, 2026-11-26).

  uv run python3 scripts/llm/approve_policy.py --db var/frontier.sqlite --dry-run     # counts only (old local ledger)
  uv run python3 scripts/llm/approve_policy.py --db var/frontier.sqlite --apply       # update review_state

decide(row) -> "approve" | "hold" | "reject_stale"  (explain(row) also returns the reason).

Within this auto-approval policy, only spam / parking / an empty page / an unreachable site / noindex / a removal request keep a site out, apart from the one deterministic exception below (reject_stale). The full criteria are in docs/concept/listing-criteria.md; the rights-infringement exclusion added by #414 is enforced here as a hold on rows the judge flagged with a rights sign (rights_suspect, #427).
Everything that is not a reason to stop is approved here (#306): low confidence, a public body, a site on a shared service, a site whose
freshness is unknown or doubtful, a suspect of kind advertising / affiliate / mass_produced / other / insufficient_input.

- approve: spam_verdict pass or suspect (not of kind spam / parking), both descriptions, a valid category.
- reject_stale: site_kind individual, freshness stale, exempt none, confidence high, AND a deterministic date (freshness_signal_at)
  exists, is STALE_YEARS or more old, and is not only a copyright year (freshness_source footer_copyright is weak). Every doubt
  ("unknown", a missing / weak / recent date, medium confidence) is no longer a hold: such a row goes on to the approve rules.
  review_state=rejected, review_reason=stale_individual. Reversible: review_state.py pending HOST.
- hold (the cats / a human look): a verdict that is not pass / suspect (deferred = old records, re-judged), a suspect of kind spam /
  parking (suspect_spam / suspect_parking), a rights sign (rights_suspect, #427: the judge flagged possible unlicensed distribution of
  copyrighted works; never auto-rejected, because whether a license exists cannot be decided mechanically), no description
  (no_description: described again), no valid category (no_valid_category).
Only review_state=pending rows are touched; a row a human approved / rejected is never changed. No network.
"""
import argparse
import collections
import datetime
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(ROOT, "scripts", "pipeline"))
import judge  # noqa: E402
import frontier  # noqa: E402

STALE_YEARS = 3  # an individual site whose newest sign of life is this many years old or older is "stale" (the one place for this number)
HOLD_KINDS = ("spam", "parking")  # a suspect of these kinds is held (the cats vote); any other suspect kind is not a reason to stop (#306)

# Public-body-like wording (title / description_ja) and host suffixes. Since #306 a public body is listed like any other site (a site that
# the public-bodies pipeline already listed is a duplicate: the publish stage counts it as already listed). Kept as an attribute check.
PUBLIC_WORDS = ("市立", "県立", "府立", "都立", "道立", "区立", "町立", "村立", "広域連合", "消防", "役場", "市役所", "区役所", "町役場", "村役場",
                "県庁", "都庁", "自治体", "教育委員会", "警察", "保健所", "公民館", "図書館", "議会", "水道局", "広域組合", "一部事務組合")
# 自治体が運営する/設置するサイトを、名前や説明の言い回しで拾う(市立などの語では拾えないもの。
# 例: 「都道府県が設置する若年者向け就職支援施設」「宮崎県日向市への移住を検討する人向けの移住情報サイト」)。
PUBLIC_PATTERNS = (re.compile(r"(都道府県|府|県|市|区|町|村)が(設置|運営|開設|管理)(する|している|した)"),
                   re.compile(r"(市|区|町|村)への(移住|定住)"), re.compile(r"移住(・定住)?(支援|情報|促進)"))
PUBLIC_HOST_SUFFIXES = (".lg.jp", ".go.jp", ".ed.jp", ".gov", ".gov.jp", ".pref.jp")
PUBLIC_HOST_LABELS = ("city", "town", "village", "pref", "vill")  # city.xxx.jp / town.xxx.jp / pref.xxx.jp

APPROVE, HOLD, REJECT_STALE = "approve", "hold", "reject_stale"


def stale_cutoff(today=None, years=STALE_YEARS):
    t = today or datetime.date.today()
    try:
        return t.replace(year=t.year - years)
    except ValueError:  # Feb 29
        return t.replace(year=t.year - years, day=28)


def signal_is_stale(signal_at, today=None):
    """True when the date is exactly STALE_YEARS ago or older (the boundary counts as stale)."""
    return datetime.date.fromisoformat(signal_at[:10]) <= stale_cutoff(today)


def public_looking(row):
    host = (row.get("key") or row.get("host") or "").lower().split("/")[0].removeprefix("www.")
    if any(host.endswith(s) for s in PUBLIC_HOST_SUFFIXES):
        return True
    if host.endswith(".jp") and host.split(".")[0] in PUBLIC_HOST_LABELS:
        return True
    text = (row.get("title") or "") + (row.get("description_ja") or "")
    return any(w in text for w in PUBLIC_WORDS) or any(r.search(text) for r in PUBLIC_PATTERNS)


_VALID = None


def valid_categories(raw):
    global _VALID
    if _VALID is None:
        _VALID = (set(judge.category_ids(judge.load_categories())), judge.load_legacy_map())
    ids = json.loads(raw) if isinstance(raw, str) else (raw or [])
    return bool(judge.modernize_categories(ids, _VALID[0], _VALID[1]))


WEAK_SOURCES = ("footer_copyright",)  # a copyright year alone is weak: it is often left unchanged on a living site


def stale_evidence(row, today=None):
    """True only with evidence that an individual site stopped (#129): every condition of reject_stale holds."""
    sig, src = row.get("freshness_signal_at"), row.get("freshness_source")
    return (row.get("site_kind") == "individual" and row.get("freshness") == "stale" and row.get("exempt") == "none"
            and row.get("confidence") == "high" and bool(sig) and signal_is_stale(sig, today) and src not in WEAK_SOURCES)


def explain(row, today=None):
    """-> (decision, reason). row: a llm_judgement row (dict-like) plus optional title / freshness_signal_at / freshness_source from frontier."""
    row = dict(row)
    v = row.get("spam_verdict")
    if v not in ("pass", "suspect"):
        return HOLD, "not_pass"          # deferred (old records only) / missing: judged again, never listed as it is
    if v == "suspect" and row.get("spam_kind") in HOLD_KINDS:
        return HOLD, "suspect_" + row["spam_kind"]
    if row.get("rights") == "suspect":
        return HOLD, "rights_suspect"   # #427: 権利の兆候がある行は自動承認も自動却下もしない（許諾の有無は機械判定できない。人・合議が見る）
    if stale_evidence(row, today):
        return REJECT_STALE, "stale_individual"
    if not (row.get("description_ja") and row.get("description_en")):
        return HOLD, "no_description"
    if not valid_categories(row.get("categories")):
        return HOLD, "no_valid_category"
    return APPROVE, "ok"


def decide(row, today=None):
    return explain(row, today)[0]


def load_rows(db):
    return db.execute(
        "SELECT j.*, f.title AS title, f.freshness_signal_at AS freshness_signal_at, f.freshness_source AS freshness_source "
        "FROM llm_judgement j LEFT JOIN frontier f ON f.key = j.key WHERE j.review_state='pending' ORDER BY j.key").fetchall()


def run(db, apply=False, today=None):
    """Returns (Counter of (decision, reason), [(key, decision, reason)]). Writes only with apply=True."""
    counts, plan = collections.Counter(), []
    for r in load_rows(db):
        d, why = explain(dict(r), today)
        counts[(d, why)] += 1
        plan.append((r["key"], d, why))
    if apply:
        now = frontier.now()
        for key, d, why in plan:
            if d == APPROVE:
                db.execute("UPDATE llm_judgement SET review_state='approved', reviewed_at=?, review_reason='auto_approved' WHERE key=? AND review_state='pending'", (now, key))
            elif d == REJECT_STALE:
                db.execute("UPDATE llm_judgement SET review_state='rejected', reviewed_at=?, review_reason=? WHERE key=? AND review_state='pending'", (now, why, key))
        db.commit()
    return counts, plan


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", default=None, help="frontier sqlite (default var/frontier.sqlite)")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--dry-run", action="store_true")
    g.add_argument("--apply", action="store_true")
    a = ap.parse_args(argv)
    db = frontier.connect(a.db)
    try:
        counts, plan = run(db, apply=a.apply)
    finally:
        db.close()
    total = collections.Counter()
    for (d, _), n in counts.items():
        total[d] += n
    print(f"{'applied' if a.apply else 'dry-run'}: " + ", ".join(f"{d}={total[d]}" for d in (APPROVE, HOLD, REJECT_STALE)))
    for (d, why), n in sorted(counts.items(), key=lambda kv: (kv[0][0], -kv[1])):
        print(f"  {d:13} {why:26} {n}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

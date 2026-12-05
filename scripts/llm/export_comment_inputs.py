#!/usr/bin/env python3
"""Build the input JSONL for the cat-comment generation cycle (#307, scripts/llm/cat_comments.py).

Base: export_sites.py's two products -- the candidates (fetched title / meta description; the body is
empty there) and the reference (the human-written name and descriptions). For judging, the human
descriptions are kept OUT of the candidate so they cannot leak the answer; for comments the opposite
holds: the model must SEE the listed description so it can say something that does not repeat it, so
this export merges name + description_ja / description_en from the reference into every record.

Body text: pass --about with a fetch_about.py output JSONL (top page + up to 2 About-type pages,
"--- page: URL ---" sections) and its body_excerpt replaces the empty one, keyed by site id. Sites
without an --about row keep an empty body; whether the remaining material (name / title / meta
description) is enough to say anything is the generation step's call (cat_comments.has_material).
No network access here: everything comes from export_sites (in-memory) and the files given.
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import export_sites  # noqa: E402

ROOT = export_sites.ROOT


def read_jsonl(path):
    out = {}
    with open(path, encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            line = line.strip()
            if not line:
                continue
            d = json.loads(line)
            if not d.get("id"):
                raise SystemExit(f"{path}:{n}: id is required")
            if d["id"] in out:
                raise SystemExit(f"{path}:{n}: duplicate id {d['id']}")
            out[d["id"]] = d
    return out


def build(cands, refs, about=None):
    """-> comment-input records, in candidate order. about: {site id: fetch_about record} or None."""
    by_id = {r["id"]: r for r in refs}
    out = []
    for c in cands:
        ref = by_id.get(c["id"], {})
        body = c.get("body_excerpt") or ""
        if about and c["id"] in about:
            body = about[c["id"]].get("body_excerpt") or body
        out.append({"id": c["id"], "url": c["url"],
                    "name": ref.get("name") or c.get("title") or "",
                    "description_ja": ref.get("description_ja"), "description_en": ref.get("description_en"),
                    "title": c.get("title"), "meta_description": c.get("meta_description"),
                    "lang": c.get("lang"), "body_excerpt": body,
                    "features": c.get("features") or {}})
    return out


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--candidates", help="export_sites candidates JSONL (default: build in memory with export_sites)")
    p.add_argument("--reference", help="export_sites reference JSON (default: build in memory with export_sites)")
    p.add_argument("--about", help="fetch_about.py output JSONL: fills body_excerpt (top + About-type pages)")
    p.add_argument("--out", default=os.path.join(ROOT, "var", "cat-comment-inputs.jsonl"))
    a = p.parse_args(argv)
    if bool(a.candidates) != bool(a.reference):
        print("--candidates and --reference come as a pair (both from the same export_sites run)", file=sys.stderr)
        return 1
    if a.candidates:
        cands = list(read_jsonl(a.candidates).values())
        with open(a.reference, encoding="utf-8") as f:
            refs = json.load(f)
    else:
        cands, refs = export_sites.export(ROOT)
    about = read_jsonl(a.about) if a.about else None
    records = build(cands, refs, about)
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "w", encoding="utf-8") as f:
        for r in records:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    with_body = sum(1 for r in records if (r["body_excerpt"] or "").strip())
    print(f"{len(records)} sites ({with_body} with body text) -> {a.out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())

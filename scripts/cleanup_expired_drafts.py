#!/usr/bin/env python3
"""One-shot cleanup: export + delete expired Review-queue drafts (run 2026-11-30).

Owner request: the Review queue carried notices from 2024/2025 (and 2026 rows
whose last-date passed) that slipped in through monitor-driven ingests. This
script (a) exports every status=draft row with last_date_to_apply < today,
(b) exports a full draft census to _cleanup/report.json for attribution, and
(c) deletes the expired drafts after an owner-configured DRY_RUN check.

Deleted rows stay recoverable from the report file (full row snapshots are
written first) until the Supabase restore point / 24 h PITR window lapses.

Delete rule (owner-specified): only status=draft AND last_date_to_apply strictly
before today (IST midnight, same convention as the admin quick-chips). Drafts
with no last date are NOT touched — the owner can triage those by hand.
Rejected rows, approved rows and the Updates queue are untouched.
"""

import json
import os
import sys
import urllib.error
import urllib.request
from datetime import date

SUPABASE_URL = os.environ["SUPABASE_URL"].rstrip("/")
KEY = os.environ["SUPABASE_SERVICE_ROLE_KEY"]

DRY_RUN = os.environ.get("CLEANUP_DRAFTS_DRY_RUN", "1") == "1"
TODAY = date.fromisoformat(os.environ.get("CLEANUP_TODAY") or date.today().isoformat())

EXPORT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_cleanup")
os.makedirs(EXPORT_DIR, exist_ok=True)


def rest(path: str, method: str = "GET", body: bytes | None = None):
    req = urllib.request.Request(
        f"{SUPABASE_URL}/rest/v1{path}",
        data=body,
        method=method,
        headers={
            "apikey": KEY,
            "Authorization": f"Bearer {KEY}",
            "Prefer": "return=representation,resolution=merge-duplicates",
        },
    )
    if body is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            raw = r.read()
    except urllib.error.HTTPError as e:
        raise SystemExit(f"REST {method} {path} -> {e.code}: {e.read(400)!r}")
    return json.loads(raw) if raw else []


def ymd(v) -> str | None:
    s = str(v or "").strip()[:10]
    try:
        return date.fromisoformat(s).isoformat()
    except ValueError:
        return None


# ---- 1. Full draft census (read-only, always) --------------------------------
census: list[dict] = []
offset = 0
while True:
    page = rest(f"/vacancies?status=eq.draft&select=*&offset={offset}&limit=1000&order=created_at.asc")
    census.extend(page)
    if len(page) < 1000:
        break
    offset += 1000

today_s = TODAY.isoformat()
expired = [r for r in census if (lambda d: d is not None and d < today_s)(ymd(r.get("last_date_to_apply")))]
report = {
    "run_date": today_s,
    "dry_run": DRY_RUN,
    "draft_total": len(census),
    "expired_count": len(expired),
    "expired_by_source_type": {},
    "expired_by_created_month": {},
    "expired_rows": [
        {
            "id": r["id"],
            "vacancy_id": r.get("vacancy_id"),
            "post_name": r.get("post_name"),
            "organisation": r.get("organisation"),
            "level_text": r.get("level_text"),
            "last_date_to_apply": r.get("last_date_to_apply"),
            "notification_date": r.get("notification_date"),
            "source_type": r.get("source_type"),
            "source_category": r.get("source_category"),
            "ingest_job_id": r.get("ingest_job_id"),
            "created_at": r.get("created_at"),
            "updated_at": r.get("updated_at"),
            "full_row": r,
        }
        for r in expired
    ],
}
for r in expired:
    st = r.get("source_type") or "unknown"
    report["expired_by_source_type"][st] = report["expired_by_source_type"].get(st, 0) + 1
    m = str(r.get("created_at") or "?")[:7]
    report["expired_by_created_month"][m] = report["expired_by_created_month"].get(m, 0) + 1

with open(os.path.join(EXPORT_DIR, "report.json"), "w", encoding="utf-8") as f:
    json.dump(report, f, indent=1, default=str)
print(f"[cleanup] drafts={report['draft_total']} expired={report['expired_count']} dry_run={DRY_RUN}")
print(f"[cleanup] by source_type: {report['expired_by_source_type']}")
print(f"[cleanup] by created_month: {report['expired_by_created_month']}")

if not expired:
    print("[cleanup] nothing expired — nothing to delete")
    sys.exit(0)

if DRY_RUN:
    print("[cleanup] DRY_RUN: export written to scripts/_cleanup/report.json — set CLEANUP_DRAFTS_DRY_RUN=0 to delete")
    sys.exit(0)

# ---- 2. Delete expired drafts (owner-confirmed run) --------------------------
ids = [r["id"] for r in expired]
deleted = 0
for i in range(0, len(ids), 100):
    chunk = ids[i : i + 100]
    # PostgREST: DELETE takes its filter in the query string, not a JSON body.
    q = f"/vacancies?select=id&id=in.({','.join(chunk)})"
    out = rest(q, method="DELETE")
    deleted += len(out)
    print(f"[cleanup] deleted {deleted}/{len(ids)}")

# ---- 3. Post-delete verification ----------------------------------------------
remaining = rest(f"/vacancies?status=eq.draft&select=id&limit=1000")
print(f"[cleanup] verify: drafts remaining after delete = {len(remaining)}")
if len(remaining) > report["draft_total"] - deleted:
    raise SystemExit("verify failed: more drafts than expected survived")
print("[cleanup] OK")

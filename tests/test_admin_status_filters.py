"""Regression: the Live/Expired Status selectors on the Review queue + Monitor tab.

Owner's rule: every admin tab defaults to Live-only, and the shared
``statusFilterRows()`` helper is the single source of truth for "live".

"Live" mirrors the PUBLIC site's own Active definition (app.js recomputeStatus,
build_data.py, india-map-data.js#isActive): a row is live when its last date to
apply is today-or-later, OR it has no last date but a RECENT notification
(within UNDATED_ACTIVE_DAYS=60 — deputation calls allow 45–60 days to apply, so
an older undated notice is almost certainly closed). This is the fix that stopped
the Verify tab counting every no-last-date row as live (579 → ~live-only).

Note it deliberately differs from the user-toggle "active" quick chip, which
keeps ALL undated rows visible; that chip's semantics are untouched.

The admin app boots headless by seeding a valid session in localStorage
(``dep_admin_sess_v1``) and stubbing the REST reads ``boot()`` performs.
"""
from __future__ import annotations

import json
import re
import time
from datetime import date, timedelta


def _seed_admin_session(page, base_url: str, *, with_draft_rows: bool) -> None:
    """Get past the login card: valid session + admin allow-list row + drafts."""
    expires_at = int(time.time()) + 3600
    future = (date.today() + timedelta(days=30)).isoformat()
    past = (date.today() - timedelta(days=30)).isoformat()
    # Four drafts covering every live/expired case under the public rule:
    drafts = [
        {   # future deadline -> live
            "id": "d-live", "status": "draft", "confidence": "high",
            "post_name": "Live Post", "last_date_to_apply": future,
            "notification_date": (date.today() - timedelta(days=5)).isoformat(),
            "created_at": "2026-01-01T00:00:00Z", "source_type": "notification",
        },
        {   # no deadline but a recent notification -> live
            "id": "d-recent-nodate", "status": "draft", "confidence": "high",
            "post_name": "Recent No-Date Post", "last_date_to_apply": "",
            "notification_date": (date.today() - timedelta(days=10)).isoformat(),
            "created_at": "2026-01-02T00:00:00Z", "source_type": "notification",
        },
        {   # past deadline -> expired
            "id": "d-expired", "status": "draft", "confidence": "high",
            "post_name": "Expired Post", "last_date_to_apply": past,
            "notification_date": (date.today() - timedelta(days=90)).isoformat(),
            "created_at": "2026-01-03T00:00:00Z", "source_type": "notification",
        },
        {   # no deadline AND an old notification -> not live (expired)
            "id": "d-old-nodate", "status": "draft", "confidence": "high",
            "post_name": "Old No-Date Post", "last_date_to_apply": "",
            "notification_date": (date.today() - timedelta(days=120)).isoformat(),
            "created_at": "2026-01-04T00:00:00Z", "source_type": "notification",
        },
    ]

    def rest_handler(route):
        url = route.request.url
        if "/rest/v1/admins" in url:
            route.fulfill(
                status=200,
                headers={"Access-Control-Allow-Origin": "*", "Content-Type": "application/json"},
                body=json.dumps([{"email": "admin@example.dev"}]),
            )
        elif "/rest/v1/vacancies" in url:
            # with_draft_rows=True: serve the four fixture rows once, then the
            # 1000-row pages come back empty so fetchAll() terminates.
            body = drafts if with_draft_rows else []
            if re.search(r"offset=1000", url):
                body = []
            route.fulfill(
                status=200,
                headers={"Access-Control-Allow-Origin": "*", "Content-Type": "application/json"},
                body=json.dumps(body),
            )
        else:
            route.fulfill(
                status=200,
                headers={"Access-Control-Allow-Origin": "*", "Content-Type": "application/json"},
                body=json.dumps([]),
            )

    page.route("**/*.supabase.co/rest/v1/**", rest_handler)
    # Seed localStorage before the page scripts run: a valid, unexpired admin
    # session so boot() clears the login card without hitting the refresh API.
    page.add_init_script(
        f"""
        try {{ localStorage.setItem('dep_admin_sess_v1', JSON.stringify({json.dumps({
            'access_token': 'test', 'refresh_token': 'test',
            'expires_at': expires_at, 'email': 'admin@example.dev',
        })})); }} catch(e) {{}}
        """
    )
    page.goto(f"{base_url}/admin-ingest.html")
    page.wait_for_selector("#paneReview", state="attached", timeout=15000)


def _cards_visible(page) -> int:
    return page.evaluate("() => document.querySelectorAll('#draftList .draft').length")


def test_review_status_selector_defaults_to_live_and_filters(page, base_url: str):
    _seed_admin_session(page, base_url, with_draft_rows=True)
    # boot() lands on the Ingest tab; the Review toolbar's select is only
    # interactive while its pane is visible, so switch tabs first.
    page.locator("button[data-tab='review']").click()
    page.wait_for_function(
        "() => document.querySelectorAll('#draftList .draft').length >= 2", timeout=20000
    )
    sel = page.locator("#draftStatus")
    assert sel.count() == 1, "Review toolbar must carry the #draftStatus selector"
    # All four status options must be present, incl. the looser 'live_nodate'.
    opts = page.locator("#draftStatus option").all_inner_texts()
    assert any("No last date" in o for o in opts), "the 'Live + No last date' option must exist"
    assert sel.input_value() == "live", "the Live-only default is the owner's rule"
    # Live = future-deadline row + recent-undated row (public rule). The
    # past-deadline row and the old-undated row are hidden.
    assert _cards_visible(page) == 2, "live view shows the two live rows, hides the two expired"

    # Live + No last date = the live rows PLUS the old-undated row (4 of the 4
    # fixtures minus the one past-deadline row): the looser rule re-exposed.
    sel.select_option("live_nodate")
    page.wait_for_timeout(400)
    assert _cards_visible(page) == 3, "live_nodate shows live rows + no-last-date rows"
    assert page.get_by_text("Old No-Date Post", exact=False).count() >= 1, \
        "the old-undated row must be visible under live_nodate (hidden under plain live)"

    sel.select_option("expired")
    page.wait_for_timeout(400)
    assert _cards_visible(page) == 2, "expired-only view shows just the two non-live rows"
    assert page.get_by_text("Expired Post", exact=False).count() >= 1
    assert page.get_by_text("Old No-Date Post", exact=False).count() >= 1

    sel.select_option("all")
    page.wait_for_timeout(400)
    assert _cards_visible(page) == 4, "Live + Expired view shows every row"


def test_review_deadline_chips_cooperate_with_status_and_bulk_scope(page, base_url: str):
    _seed_admin_session(page, base_url, with_draft_rows=True)
    page.locator("button[data-tab='review']").click()
    page.wait_for_function("() => document.querySelectorAll('#draftList .draft').length === 2")
    sel = page.locator("#draftStatus")
    expired = page.locator('#draftQuick button[data-q="expired"]')
    active = page.locator('#draftQuick button[data-q="active"]')
    closing = page.locator('#draftQuick button[data-q="closing"]')
    reject = page.locator("#filtRejectBtn")
    bar = page.locator("#draftFilteredBar")

    sel.select_option("live_nodate")
    assert _cards_visible(page) == 3
    assert "(3)" in reject.inner_text()
    expired.click()
    assert sel.input_value() == "expired"
    assert _cards_visible(page) == 1
    assert "(1)" in reject.inner_text()
    assert page.get_by_text("Old No-Date Post", exact=False).count() == 0

    expired.click()  # status remains Expired only; now includes stale undated
    assert _cards_visible(page) == 2
    assert "(2)" in reject.inner_text()
    expired.click()
    sel.select_option("live")
    assert _cards_visible(page) == 2
    assert "on" not in (expired.get_attribute("class") or "").split()
    assert bar.is_hidden()

    active.click()
    closing.click()  # no matching deadline within seven days in this fixture
    assert _cards_visible(page) == 0
    assert bar.is_hidden()
    expired.click()
    assert _cards_visible(page) == 1
    assert sel.input_value() == "expired"
    assert "on" not in (active.get_attribute("class") or "").split()
    assert "on" not in (closing.get_attribute("class") or "").split()
    active.click()
    assert sel.input_value() == "live"
    assert _cards_visible(page) == 2
    assert "on" not in (expired.get_attribute("class") or "").split()


def test_status_filter_helper_is_the_single_source_of_truth(page, base_url: str):
    _seed_admin_session(page, base_url, with_draft_rows=False)
    rows = [
        # future deadline -> live
        {"last_date_to_apply": (date.today() + timedelta(days=5)).isoformat()},
        # past deadline -> expired
        {"last_date_to_apply": (date.today() - timedelta(days=5)).isoformat()},
        # no deadline, recent notification -> live (public 60-day rule)
        {"last_date_to_apply": "", "notification_date": (date.today() - timedelta(days=10)).isoformat()},
        # no deadline, old notification -> NOT live
        {"last_date_to_apply": "", "notification_date": (date.today() - timedelta(days=100)).isoformat()},
        # far-future deadline -> live
        {"last_date_to_apply": "2099-01-01"},
    ]
    out = page.evaluate(
        """(rows) => ({
          live: statusFilterRows(rows, 'live').length,
          liveNodate: statusFilterRows(rows, 'live_nodate').length,
          expired: statusFilterRows(rows, 'expired').length,
          all: statusFilterRows(rows, 'all').length,
          bad: statusFilterRows(rows, STATUS_FILTERS.includes('bogus') ? 'bogus' : 'live').length,
        })""",
        rows,
    )
    assert out["live"] == 3, "two future-deadline + one recent-undated row are live"
    # live_nodate = live rows (3: future-deadline, recent-undated, far-future)
    # PLUS every no-last-date row (the two undated rows: recent + old) = 4.
    # The old-undated row is not live on its own but is kept here because it
    # has no last date — that's the looser rule this option re-exposes.
    assert out["liveNodate"] == 4, "live + every no-last-date row (recent & old undated included)"
    assert out["expired"] == 2, "the past-deadline row and the old-undated row are expired"
    assert out["all"] == 5
    # A bad persisted value falls back to 'live' — the tab can never render an
    # unknown mode.
    assert out["bad"] == 3


def test_monitor_status_selector_present_with_live_default(page, base_url: str):
    _seed_admin_session(page, base_url, with_draft_rows=False)
    sel = page.locator("#monStatus")
    assert sel.count() == 1, "Monitor toolbar must carry the #monStatus selector"
    assert sel.input_value() == "live", "Monitor tab also defaults to Live-only"
    opts = page.locator("#monStatus option").all_inner_texts()
    assert any("Expired" in o for o in opts), "the Expired option must exist"
    # The Monitor tab must render its data (committed monitor files) without
    # the new lookup breaking it.
    page.locator("button[data-tab='monitor']").click()
    page.wait_for_selector("#monKpis", state="attached", timeout=15000)
    page.wait_for_function(
        "() => { const k = document.getElementById('monKpis');"
        " return k && k.textContent && !/Loading monitor/.test(k.textContent); }",
        timeout=20000,
    )

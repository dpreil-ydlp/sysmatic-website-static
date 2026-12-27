#!/usr/bin/env python3
"""Release-transition regression for retained hashed assets and legacy pages."""
import hashlib
import json
import os
import re
import select
import shutil
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

REPO = Path(__file__).resolve().parents[1]
LIVE_COMMIT = "0eecbdab3197f2c754765a8b4de002e918979a7f"


def launch_browser(playwright):
    channel = os.environ.get("PLAYWRIGHT_CHANNEL")
    if channel:
        return playwright.chromium.launch(channel=channel, headless=True)
    try:
        return playwright.chromium.launch(headless=True)
    except Exception:
        return playwright.chromium.launch(channel="chrome", headless=True)


def read_bound_url(child, timeout=10.0):
    deadline = time.monotonic() + timeout
    fd = child.stdout.fileno()
    buf = b""
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise RuntimeError(
                f"Timed out after {timeout:.1f}s waiting for serve-dist.mjs to bind "
                f"(stdout={buf.decode('utf-8', 'replace')!r})"
            )
        ready, _, _ = select.select([fd], [], [], remaining)
        if not ready:
            continue
        chunk = os.read(fd, 4096)
        if not chunk:
            break
        buf += chunk
        text = buf.decode("utf-8", "replace")
        match = re.search(r"Serving dist at (http://127\.0\.0\.1:\d+)/", text)
        if match:
            return match.group(1)
    stderr = child.stderr.read() if child.stderr else ""
    raise RuntimeError(
        f"Server failed to bind: stdout={buf.decode('utf-8', 'replace')!r} stderr={stderr!r}"
    )


def response(url):
    with urllib.request.urlopen(url) as result:
        return result.status, result.headers, result.read()


def copy_tree(source, target):
    shutil.copytree(source, target)


def merge(root, incoming, now):
    result = subprocess.run(
        ["node", str(root / "scripts/merge-assets.mjs"), str(incoming), "--now", now],
        cwd=root, text=True, capture_output=True,
    )
    assert result.returncode == 0, result.stderr or result.stdout
    return result


with tempfile.TemporaryDirectory(prefix="asset-retention-") as temp:
    root = Path(temp) / "repo"
    root.mkdir()
    copy_tree(REPO / "scripts", root / "scripts")
    copy_tree(REPO / "dist", root / "dist")
    shutil.copy2(REPO / "assets-manifest.json", root / "assets-manifest.json")
    legacy_payloads = {}
    for legacy in ("site.css", "site.js"):
        payload = subprocess.run(
            ["git", "show", LIVE_COMMIT + ":dist/assets/" + legacy], cwd=REPO,
            capture_output=True, check=True,
        ).stdout
        legacy_payloads["/assets/" + legacy] = payload
        (root / "dist/assets" / legacy).write_bytes(payload)
    child = subprocess.Popen(
        ["node", str(root / "scripts/serve-dist.mjs")], cwd=root,
        env={"PATH": os.environ["PATH"], "PORT": "0", "HOST": "127.0.0.1"},
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    try:
        base = read_bound_url(child)

        old_html = (root / "dist/case-studies/index.html").read_text()
        old_css = re.search(r'<link rel="stylesheet" href="([^"]+)"', old_html)[1]
        old_css_text = (root / "dist" / old_css.lstrip("/")).read_text()
        manifest_path = root / "assets-manifest.json"
        manifest = json.loads(manifest_path.read_text())
        old_first_released = manifest[old_css]["first_released"]
        assert old_first_released, "manifest entry missing first_released: " + str(manifest[old_css])
        manifest[old_css]["last_referenced"] = "2026-09-01"
        manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")

        # Simulate a CSS-only build with new content and a new content hash.
        forward = Path(temp) / "forward"
        copy_tree(root / "dist", forward)
        (forward / "logo.png").unlink()
        changed_css = old_css_text + "\n:root { --sol-release-canary: forward; }\n"
        new_name = "site." + hashlib.sha256(changed_css.encode()).hexdigest()[:8] + ".css"
        (forward / "assets" / new_name).write_text(changed_css)
        (forward / old_css.lstrip("/")).unlink()
        for html_file in forward.rglob("*.html"):
            html_file.write_text(html_file.read_text().replace(old_css, "/assets/" + new_name))
        merge(root, forward, "2026-11-26T12:00:00Z")
        assert (root / "dist/logo.png").exists(), "unhashed static file missing from new build was dropped"

        with sync_playwright() as playwright:
            browser = launch_browser(playwright)
            context = browser.new_context()
            page = context.new_page()
            css_responses = []
            page.on("response", lambda response: css_responses.append((response.url, response.status))
                    if response.url.endswith(".css") else None)
            cached_url = base + "/case-studies/"
            page.route(cached_url, lambda route: route.fulfill(
                status=200, content_type="text/html", body=old_html))
            page.goto(cached_url, wait_until="load")
            old_status = next((code for url, code in css_responses if url == base + old_css), None)
            assert old_status == 200, "cached HTML CSS returned " + str(old_status)
            refreshed = json.loads(manifest_path.read_text())[old_css]
            assert refreshed == {
                "first_released": old_first_released, "last_referenced": "2026-11-26"
            }, "current asset dates were not migrated and refreshed: " + str(refreshed)
            computed = page.evaluate(
                "({font:getComputedStyle(document.body).fontFamily,"
                "margin:getComputedStyle(document.body).margin})")
            assert "Times" not in computed["font"], "fallback font applied: " + str(computed)
            assert computed["margin"] != "8px", "browser default margin applied: " + str(computed)
            page.unroute(cached_url)
            next_response = page.goto(base + "/case-studies/", wait_until="load")
            new_canary = page.evaluate(
                "getComputedStyle(document.documentElement).getPropertyValue('--sol-release-canary').trim()")
            assert next_response.status == 200 and new_canary == "forward", (
                "new CSS was not applied on a fresh page load: " + str(new_canary))
            print("(a) PASS cached HTML kept styling with HTTP 200; next page applied new CSS")

            newer_html = (root / "dist/ideas/index.html").read_text()
            rollback = Path(temp) / "rollback"
            copy_tree(REPO / "dist", rollback)
            merge(root, rollback, "2026-10-26T12:05:00Z")
            rollback_page = context.new_page()
            newer_responses = []
            rollback_page.on("response", lambda response: newer_responses.append((response.url, response.status))
                             if re.search(r"\.(?:css|js|woff2)(?:$|\?)", response.url) else None)
            newer_url = base + "/ideas/"
            rollback_page.route(newer_url, lambda route: route.fulfill(
                status=200, content_type="text/html", body=newer_html))
            rollback_page.goto(newer_url, wait_until="load")
            rollback_page.evaluate("document.fonts.ready")
            required_types = {".css", ".js", ".woff2"}
            seen_types = {re.search(r"\.(?:css|js|woff2)(?:$|\?)", url).group(0).split("?")[0]
                          for url, code in newer_responses if code == 200}
            failures = [(url, code) for url, code in newer_responses if code != 200]
            assert not failures and required_types.issubset(seen_types), (
                "newer prefetched assets failed after rollback: "
                + str({"failures": failures, "types": sorted(seen_types)}))
            print("(b) PASS rollback retained newer CSS/JS/fonts: all returned HTTP 200")
            rollback_page.close()
            browser.close()

        legacy_html = subprocess.run(
            ["git", "show", LIVE_COMMIT + ":dist/index.html"], cwd=REPO,
            text=True, capture_output=True, check=True,
        ).stdout
        legacy_urls = ["/assets/site.css", "/assets/site.js"]
        assert all(url in legacy_html for url in legacy_urls), "live pre-speed HTML paths changed"
        legacy_statuses = {}
        for url in legacy_urls:
            code, headers, body = response(base + url)
            live_body = legacy_payloads[url]
            legacy_statuses[url] = code
            assert headers.get("cache-control") == "public, max-age=300", (url, headers.get("cache-control"))
            assert body == live_body, url + " differs from the live legacy file"
        assert all(code == 200 for code in legacy_statuses.values()), str(legacy_statuses)
        print("(c) PASS pre-speed HTML assets: " + str(legacy_statuses))

        manifest = json.loads(manifest_path.read_text())
        old_name, recent_name = "site.01234567.css", "site.89abcdef.css"
        for name in (old_name, recent_name):
            (root / "dist/assets" / name).write_text("body { color: black; }\n")
        manifest["/assets/" + old_name] = {
            "first_released": "2026-08-01", "last_referenced": "2026-09-01"
        }
        manifest["/assets/" + recent_name] = {
            "first_released": "2026-08-01", "last_referenced": "2026-11-01"
        }
        manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
        same = Path(temp) / "same-release"
        copy_tree(root / "dist", same)
        (same / "assets" / old_name).unlink()
        (same / "assets" / recent_name).unlink()
        merge(root, same, "2026-11-26T12:10:00Z")
        assert not (root / "dist/assets" / old_name).exists(), "asset older than 30 days was not pruned"
        assert (root / "dist/assets" / recent_name).exists(), "asset retired less than 30 days ago was pruned"
        print("(d) PASS fake-clock pruning: retired over 30 days ago removed; recent retirement retained")
    finally:
        child.terminate()
        child.wait(timeout=5)

# Sysmatic static site

## Release and rollback

Build the site, merge retained assets, and run the local checks before a release:

```sh
python3 /Users/davidpreil/.t3/scratch/2026-10-24-check-out-sysmatic-ai-and-7688c64f/tools/build.py /tmp/sysmatic-dist
node scripts/merge-assets.mjs /tmp/sysmatic-dist
npm test
HOST=0.0.0.0 PORT=58232 npm start
python3 /Users/davidpreil/.t3/scratch/2026-10-24-check-out-sysmatic-ai-and-7688c64f/tools/check.py dist http://localhost:58232 /Users/davidpreil/.t3/scratch/2026-10-24-check-out-sysmatic-ai-and-7688c64f/ref/pages
python3 /Users/davidpreil/.t3/scratch/2026-10-24-check-out-sysmatic-ai-and-7688c64f/tools/check_cases.py http://localhost:58232
CASE_LIST_URL=http://localhost:58232/case-studies/ python3 /Users/davidpreil/.t3/scratch/2026-10-24-check-out-sysmatic-ai-and-7688c64f/tools/check_case_list.py
python3 /Users/davidpreil/.t3/scratch/2026-10-24-check-out-sysmatic-ai-and-7688c64f/tools/check_reveal.py http://localhost:58232
```

Commit and push the release branch, then create a manual DigitalOcean deployment for the configured app.

To roll back, extract the previous release's HTML and files, merge that dist into the current checkout, then commit and deploy it:

```sh
mkdir -p /tmp/sysmatic-rollback
git archive <previous-release-commit> dist | tar -x -C /tmp/sysmatic-rollback
node scripts/merge-assets.mjs /tmp/sysmatic-rollback/dist
npm test
git add dist assets-manifest.json
git commit -m "Restore previous site HTML with retained assets"
git push origin main
```

Deploy the new commit through DigitalOcean's manual deployment action. This forward release keeps hashed assets for 30 days after their last reference; using DigitalOcean's older deployment can drop newer assets.

## Logging and retention

`scripts/serve-dist.mjs` emits structured single-line JSON logs via `scripts/logger.mjs` (while keeping the `Serving dist at http://...` startup ready line on `stdout`).

- **Format:** Each JSONL record contains `ts` (ISO-8601 UTC), `level` (`info` | `warn` | `error`), `service` (`sysmatic-website`), `event`, and safe structured metadata (`request_id`, `method`, `path`, `status`, `duration_ms`, `bytes`, `error_code`, `delivery_target`, `delivery_status`).
- **Dual sink:** All structured records are written consistently to `stdout` and appended to daily UTC-rotated files `app-YYYY-MM-DD.jsonl` under `LOG_DIR` (default `output/logs`). Set `LOG_TO_FILE=0` to disable file output; if `LOG_DIR` is unwritable, the server logs a `log_file_sink_disabled` warning and falls back to `stdout`-only without crashing.
- **Retention:** `LOG_RETENTION_DAYS` defaults to `30` (minimum enforced `30` days). On startup and UTC day rollover, rotated `app-YYYY-MM-DD.jsonl` files strictly older than `LOG_RETENTION_DAYS` (aged `>= 31` days at the default) are pruned while files aged `0..30` days and non-log files remain untouched.
- **PII and secret safety:** Request bodies, lead fields (`name`, `email`, `phone`, `company`, `bottleneck`), query strings (`?.*`), cookies, `Authorization` headers, and configured env secrets (`PIPEDRIVE_API_TOKEN`, `ASANA_ACCESS_TOKEN`, webhook/form URLs) are stripped or redacted before emission.
- **DigitalOcean App Platform production retention:** App Platform container filesystems are ephemeral across deploys and restarts, so local `output/logs/app-YYYY-MM-DD.jsonl` files do not survive redeployments. Because all structured JSONL records are emitted to `stdout`, configure DigitalOcean App Platform **Log Forwarding** (App → Settings → App-Level Log Forwarding) to a supported external log sink (e.g., Datadog, Better Stack / Logtail, OpenSearch, Mezmo / LogDNA, or an OpenTelemetry / HTTP collector) with a **>= 30-day retention policy** to satisfy production retention requirements.


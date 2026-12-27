import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createLogger,
  pruneLogFiles,
  resolveRetentionDays,
  sanitizePath,
  sanitizeText,
} from "./logger.mjs";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const serverScript = new URL("./serve-dist.mjs", import.meta.url);
const realLeadLogFile = path.join(projectRoot, "output", "audit-requests.jsonl");

function startServer(envOverrides = {}) {
  const child = spawn(process.execPath, [serverScript.pathname], {
    cwd: projectRoot,
    env: {
      PATH: process.env.PATH,
      HOST: "127.0.0.1",
      PORT: "0",
      ...envOverrides,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Server did not start. Exit code: ${child.exitCode}\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 5000);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
    };
    const onExit = () => {
      cleanup();
      reject(new Error(`Server exited early (${child.exitCode}): ${stderr.trim() || stdout.trim()}`));
    };
    const onData = (chunk) => {
      stdout += chunk;
      const match = stdout.match(/Serving dist at (http:\/\/127\.0\.0\.1:(\d+))\//);
      if (match) {
        cleanup();
        child.stdout.on("data", (more) => { stdout += more; });
        resolve({ baseUrl: match[1], port: Number(match[2]) });
      }
    };
    child.stdout.setEncoding("utf8").on("data", onData);
    child.once("exit", onExit);
  });

  async function stop() {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
    }
    return { stdout, stderr };
  }

  return { child, ready, stop, getOutput: () => ({ stdout, stderr }) };
}

function parseJsonLines(text) {
  const records = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Serving dist at http://")) continue;
    records.push(JSON.parse(line));
  }
  return records;
}

// 1. Unit tests for PII/secret sanitization and minimum 30-day retention enforcement.
{
  assert.equal(resolveRetentionDays(undefined), 30);
  assert.equal(resolveRetentionDays("7"), 30, "production retention floor must be >= 30 days");
  assert.equal(resolveRetentionDays("0"), 30);
  assert.equal(resolveRetentionDays("-5"), 30);
  assert.equal(resolveRetentionDays("45"), 45);
  assert.equal(resolveRetentionDays("7", { allowBelowMin: true }), 7);

  assert.equal(sanitizePath("/api/audit-requests?token=QUERY_SECRET&email=a@b.com"), "/api/audit-requests");
  assert.equal(sanitizePath("/%FF?secret=123#frag"), "/%FF");
  const redactedNormalPath = sanitizePath(
    "/users/path.unit@example.com/PIPE_UNIT_SECRET/Bearer%20UNIT_BEARER_TOK",
    ["PIPE_UNIT_SECRET"],
  );
  assert.ok(!redactedNormalPath.includes("path.unit@example.com"), `path email leaked: ${redactedNormalPath}`);
  assert.ok(!redactedNormalPath.includes("PIPE_UNIT_SECRET"), `path secret leaked: ${redactedNormalPath}`);
  assert.ok(!redactedNormalPath.includes("UNIT_BEARER_TOK"), `path bearer leaked: ${redactedNormalPath}`);
  const redactedMalformedPath = sanitizePath(
    "/%FF/malformed%40example.com/PIPE_UNIT_SECRET",
    ["PIPE_UNIT_SECRET"],
  );
  assert.ok(!redactedMalformedPath.includes("malformed%40example.com"), `encoded path email leaked: ${redactedMalformedPath}`);
  assert.ok(!redactedMalformedPath.includes("PIPE_UNIT_SECRET"), `malformed path secret leaked: ${redactedMalformedPath}`);

  const redactedEncodedDotEmail = sanitizePath("/users/alice%40example%2Ecom");
  assert.equal(redactedEncodedDotEmail, "/users/[REDACTED_EMAIL]");
  const redactedMalformedEncodedDotEmail = sanitizePath("/%FF/alice%40example%2Ecom");
  assert.equal(redactedMalformedEncodedDotEmail, "/%FF/[REDACTED_EMAIL]");
  const redactedLowerEncodedSecret = sanitizePath("/hook/demo%2ftoken%2b123", ["demo/token+123"]);
  assert.equal(redactedLowerEncodedSecret, "/hook/[REDACTED]");
  const redactedUpperEncodedSecret = sanitizePath("/hook/demo%2Ftoken%2B123", ["demo/token+123"]);
  assert.equal(redactedUpperEncodedSecret, "/hook/[REDACTED]");
  const redactedEncodedSecretInText = sanitizeText(
    "failed on demo%2ftoken%2b123 and demo%2Ftoken%2B123",
    ["demo/token+123"],
  );
  assert.ok(!redactedEncodedSecretInText.includes("demo%2ftoken%2b123"), `lowercase encoded secret leaked: ${redactedEncodedSecretInText}`);
  assert.ok(!redactedEncodedSecretInText.includes("demo%2Ftoken%2B123"), `uppercase encoded secret leaked: ${redactedEncodedSecretInText}`);

  const sanitized = sanitizeText(
    "Error calling https://user:pass@hooks.example.com/hook?token=ABC123 with Bearer TOP_SECRET for alice@example.com",
    ["TOP_SECRET"],
  );
  assert.ok(!sanitized.includes("ABC123"), `query token leaked: ${sanitized}`);
  assert.ok(!sanitized.includes("TOP_SECRET"), `bearer secret leaked: ${sanitized}`);
  assert.ok(!sanitized.includes("alice@example.com"), `email leaked: ${sanitized}`);
  assert.ok(!sanitized.includes("user:pass"), `URL credentials leaked: ${sanitized}`);

  let captured = "";
  const unitLogger = createLogger({
    env: { LOG_RETENTION_DAYS: "5", PIPEDRIVE_API_TOKEN: "PIPE_ENV_SECRET_999" },
    logToFile: false,
    stdout: { write(chunk) { captured += chunk; } },
  });
  assert.equal(unitLogger.retentionDays, 30);
  unitLogger.info("unit_check", {
    path: "/contact?token=SHOULD_STRIP",
    name: "ShouldDropName",
    email: "drop@example.com",
    bottleneck: "ShouldDropBottleneck",
    authorization: "Bearer DROP_ME",
    note: "Leaked PIPE_ENV_SECRET_999",
  });
  assert.ok(!captured.includes("ShouldDropName"));
  assert.ok(!captured.includes("drop@example.com"));
  assert.ok(!captured.includes("ShouldDropBottleneck"));
  assert.ok(!captured.includes("DROP_ME"));
  assert.ok(!captured.includes("SHOULD_STRIP"));
  assert.ok(!captured.includes("PIPE_ENV_SECRET_999"));
  console.log("PASS unit sanitization and 30-day minimum retention floor");
}

// 2. Deterministic 30-day retention pruning test.
{
  const retentionDir = mkdtempSync(path.join(os.tmpdir(), "sysmatic-log-retention-"));
  try {
    const fixedNow = new Date("2026-12-27T12:00:00.000Z");
    const dayFile = (ageDays) => {
      const date = new Date(Date.UTC(2026, 11, 27 - ageDays));
      return `app-${date.toISOString().slice(0, 10)}.jsonl`;
    };

    const seeded = {
      d0: dayFile(0),
      d29: dayFile(29),
      d30: dayFile(30),
      d31: dayFile(31),
      d45: dayFile(45),
    };
    for (const filename of Object.values(seeded)) {
      writeFileSync(path.join(retentionDir, filename), '{"event":"seed"}\n');
    }
    writeFileSync(path.join(retentionDir, "keep-me.txt"), "non-log file\n");
    writeFileSync(path.join(retentionDir, "app-2026-99-99.jsonl"), "invalid date\n");

    const result = pruneLogFiles({ logDir: retentionDir, retentionDays: 30, now: fixedNow });
    const remaining = readdirSync(retentionDir).sort();

    assert.deepEqual(result.retained, [seeded.d30, seeded.d29, seeded.d0].sort());
    assert.deepEqual(result.pruned, [seeded.d45, seeded.d31].sort());
    assert.ok(remaining.includes(seeded.d0), "0d file must be retained");
    assert.ok(remaining.includes(seeded.d29), "29d file must be retained");
    assert.ok(remaining.includes(seeded.d30), "30d file must be retained");
    assert.ok(!remaining.includes(seeded.d31), "31d file must be pruned");
    assert.ok(!remaining.includes(seeded.d45), "45d file must be pruned");
    assert.ok(remaining.includes("keep-me.txt"), "non-log files must remain untouched");
    assert.ok(remaining.includes("app-2026-99-99.jsonl"), "malformed date filenames must remain untouched");
    console.log("PASS deterministic 30-day retention pruning (0d/29d/30d retained; 31d/45d pruned; non-log untouched)");
  } finally {
    rmSync(retentionDir, { recursive: true, force: true });
  }
}

// 3. End-to-end server logging, JSONL rotation, and PII/secret redaction test.
{
  const logDir = mkdtempSync(path.join(os.tmpdir(), "sysmatic-log-e2e-"));
  const tempAuditLogFile = path.join(logDir, "audit-requests.jsonl");
  const realLeadLogBefore = existsSync(realLeadLogFile) ? readFileSync(realLeadLogFile, "utf8") : null;

  let webhookStatus = 200;
  const mockWebhook = createServer((req, res) => {
    req.resume();
    req.once("end", () => {
      res.writeHead(webhookStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ received: webhookStatus === 200 }));
    });
  });

  await new Promise((resolve) => mockWebhook.listen(0, "127.0.0.1", resolve));
  const mockPort = mockWebhook.address().port;

  const sentinels = [
    "SENTINEL_NAME_ADA",
    "sentinel.ada@example.com",
    "SENTINEL_BOTTLENECK_MANUAL_CSV_EXPORT",
    "SECRET_SENTINEL",
    "QUERY_SECRET",
    "COOKIE_SECRET_SENTINEL",
    "WEBHOOK_SECRET_SENTINEL",
    "BAD_REQ_SECRET",
    "path.leak@example.com",
    "path.malformed@example.com",
    "alice@example.com",
    "alice%40example%2Ecom",
    "demo/token+123",
    "demo%2ftoken%2b123",
    "demo%2Ftoken%2B123",
  ];

  const srv = startServer({
    LOG_DIR: logDir,
    LOG_RETENTION_DAYS: "30",
    AUDIT_REQUESTS_LOG_PATH: tempAuditLogFile,
    AUDIT_REQUEST_WEBHOOK_URL: `http://127.0.0.1:${mockPort}/hook?token=WEBHOOK_SECRET_SENTINEL`,
    ASANA_ACCESS_TOKEN: "demo/token+123",
  });

  try {
    const { baseUrl } = await srv.ready;

    // Normal static GET
    const homeRes = await fetch(`${baseUrl}/?utm_secret=QUERY_SECRET`);
    assert.equal(homeRes.status, 200);
    await homeRes.text();

    // Normal path containing email + configured secret token
    const pathLeakRes = await fetch(`${baseUrl}/users/path.leak@example.com/demo/token+123`);
    assert.equal(pathLeakRes.status, 404);
    await pathLeakRes.text();

    // Malformed URL containing email + configured secret token
    const badRes = await fetch(`${baseUrl}/%FF/path.malformed@example.com/demo/token+123?token=BAD_REQ_SECRET`);
    assert.equal(badRes.status, 400);
    await badRes.text();

    // Percent-encoded email with encoded dot (404 and 400)
    const encodedDotEmailRes = await fetch(`${baseUrl}/users/alice%40example%2Ecom`);
    assert.equal(encodedDotEmailRes.status, 404);
    await encodedDotEmailRes.text();

    const malformedEncodedDotEmailRes = await fetch(`${baseUrl}/%FF/alice%40example%2Ecom`);
    assert.equal(malformedEncodedDotEmailRes.status, 400);
    await malformedEncodedDotEmailRes.text();

    // Lowercase percent-encoded configured secret (demo/token+123)
    const encodedSecretRes = await fetch(`${baseUrl}/hook/demo%2ftoken%2b123`);
    assert.equal(encodedSecretRes.status, 404);
    await encodedSecretRes.text();

    // Honeypot rejection
    const honeyRes = await fetch(`${baseUrl}/api/audit-requests?token=QUERY_SECRET`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "SENTINEL_NAME_ADA",
        email: "sentinel.ada@example.com",
        bottleneck: "SENTINEL_BOTTLENECK_MANUAL_CSV_EXPORT",
        website: "https://spam.example.com",
      }),
    });
    assert.equal(honeyRes.status, 200);
    await honeyRes.text();

    // Validation rejection
    const invalidRes = await fetch(`${baseUrl}/api/audit-requests?token=QUERY_SECRET`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "SENTINEL_NAME_ADA",
        email: "not-an-email",
        bottleneck: "short",
      }),
    });
    assert.equal(invalidRes.status, 400);
    await invalidRes.text();

    // Valid audit request -> webhook 200
    const okRes = await fetch(`${baseUrl}/api/audit-requests?token=QUERY_SECRET`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer SECRET_SENTINEL",
        cookie: "session=COOKIE_SECRET_SENTINEL",
      },
      body: JSON.stringify({
        name: "SENTINEL_NAME_ADA",
        email: "sentinel.ada@example.com",
        bottleneck: "SENTINEL_BOTTLENECK_MANUAL_CSV_EXPORT",
      }),
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.ok(okJson.deliveries.includes("local-log"));
    assert.ok(okJson.deliveries.includes("webhook"));

    // Valid audit request -> webhook 502 error
    webhookStatus = 502;
    const failRes = await fetch(`${baseUrl}/api/audit-requests?token=QUERY_SECRET`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer SECRET_SENTINEL",
      },
      body: JSON.stringify({
        name: "SENTINEL_NAME_ADA",
        email: "sentinel.ada@example.com",
        bottleneck: "SENTINEL_BOTTLENECK_MANUAL_CSV_EXPORT",
      }),
    });
    assert.equal(failRes.status, 500);
    await failRes.text();

    const { stdout } = await srv.stop();
    const stdoutRecords = parseJsonLines(stdout);
    assert.ok(stdoutRecords.length >= 10, `expected structured stdout logs, got ${stdoutRecords.length}`);

    const todayFile = path.join(logDir, `app-${new Date().toISOString().slice(0, 10)}.jsonl`);
    assert.ok(existsSync(todayFile), `expected rotated log file ${todayFile}`);
    const fileContent = readFileSync(todayFile, "utf8");
    const fileRecords = parseJsonLines(fileContent);
    assert.equal(fileRecords.length, stdoutRecords.length, "file JSONL and stdout JSONL counts should match");

    for (const record of [...stdoutRecords, ...fileRecords]) {
      assert.match(record.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.ok(["info", "warn", "error"].includes(record.level));
      assert.equal(record.service, "sysmatic-website");
      assert.equal(typeof record.event, "string");
    }

    const events = new Set(fileRecords.map((r) => r.event));
    for (const expected of [
      "server_start",
      "http_request",
      "http_bad_request",
      "audit_intake_rejected",
      "audit_intake_received",
      "audit_forward_result",
      "audit_forward_error",
    ]) {
      assert.ok(events.has(expected), `missing expected event: ${expected}`);
    }

    const homeLog = fileRecords.find((r) => r.event === "http_request" && r.path === "/" && r.status === 200);
    assert.ok(homeLog, "expected http_request log for GET /");
    assert.equal(typeof homeLog.bytes, "number");
    assert.ok(homeLog.bytes > 0, `expected positive bytes on GET /, got ${homeLog.bytes}`);
    assert.equal(typeof homeLog.duration_ms, "number");

    for (const sentinel of sentinels) {
      assert.ok(!stdout.includes(sentinel), `sentinel leaked to stdout: ${sentinel}`);
      assert.ok(!fileContent.includes(sentinel), `sentinel leaked to log file: ${sentinel}`);
    }

    assert.ok(existsSync(tempAuditLogFile), "expected isolated temp audit-requests.jsonl to be written");
    const tempAuditLines = readFileSync(tempAuditLogFile, "utf8").trim().split("\n");
    assert.equal(tempAuditLines.length, 2, `expected 2 audit records in temp file, got ${tempAuditLines.length}`);
    const realLeadLogAfter = existsSync(realLeadLogFile) ? readFileSync(realLeadLogFile, "utf8") : null;
    assert.equal(realLeadLogAfter, realLeadLogBefore, "test must never mutate real output/audit-requests.jsonl");

    console.log("PASS valid JSONL on stdout and rotated app-YYYY-MM-DD.jsonl");
    console.log("PASS zero PII/secret leakage across stdout and rotated log file (including normal & malformed paths)");
    console.log("PASS isolated temp AUDIT_REQUESTS_LOG_PATH without mutating output/audit-requests.jsonl");
  } finally {
    await srv.stop();
    mockWebhook.closeAllConnections();
    await new Promise((resolve) => mockWebhook.close(resolve));
    rmSync(logDir, { recursive: true, force: true });
  }
}

// 4. Graceful fallback when LOG_DIR is unwritable.
{
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "sysmatic-log-unwritable-"));
  const blockerFile = path.join(tmpDir, "not-a-directory");
  writeFileSync(blockerFile, "blocker\n");
  const roDir = path.join(tmpDir, "readonly-dir");
  mkdirSync(roDir);
  chmodSync(roDir, 0o555);

  const testCases = [
    { label: "file-as-dir", logDir: blockerFile },
  ];
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    testCases.push({ label: "chmod-555-dir", logDir: roDir });
  }

  try {
    for (const tc of testCases) {
      const srv = startServer({ LOG_DIR: tc.logDir });
      try {
        const { baseUrl } = await srv.ready;
        const res = await fetch(`${baseUrl}/`);
        assert.equal(res.status, 200, `server should serve HTTP 200 with unwritable LOG_DIR (${tc.label})`);
        await res.text();
        assert.equal(srv.child.exitCode, null, `server should stay alive (${tc.label})`);
        const { stdout } = await srv.stop();
        const records = parseJsonLines(stdout);
        assert.ok(
          records.some((r) => r.event === "log_file_sink_disabled" && r.level === "warn"),
          `expected log_file_sink_disabled warning (${tc.label})`,
        );
      } finally {
        await srv.stop();
      }
    }
    console.log("PASS graceful stdout-only fallback when LOG_DIR is unwritable");
  } finally {
    chmodSync(roDir, 0o755);
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 5. Server survives broken stdout pipe (EPIPE) and continues serving HTTP + writing rotated logs.
{
  const epipeDir = mkdtempSync(path.join(os.tmpdir(), "sysmatic-log-epipe-"));
  const srv = startServer({
    LOG_DIR: epipeDir,
    AUDIT_REQUESTS_LOG_PATH: path.join(epipeDir, "audit-requests.jsonl"),
  });
  try {
    const { baseUrl } = await srv.ready;

    // Close the parent's read end of stdout so subsequent child stdout writes trigger EPIPE.
    srv.child.stdout.destroy();

    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(`${baseUrl}/`);
      assert.equal(res.status, 200, `expected HTTP 200 after broken stdout pipe (attempt ${i + 1})`);
      await res.text();
    }

    assert.equal(srv.child.exitCode, null, "server must not crash on broken stdout pipe (EPIPE)");
    assert.equal(srv.child.signalCode, null, "server must not die from signal on broken stdout pipe");

    await srv.stop();

    const todayFile = path.join(epipeDir, `app-${new Date().toISOString().slice(0, 10)}.jsonl`);
    assert.ok(existsSync(todayFile), `expected rotated log file after EPIPE: ${todayFile}`);
    const fileRecords = parseJsonLines(readFileSync(todayFile, "utf8"));
    const httpOkCount = fileRecords.filter((r) => r.event === "http_request" && r.status === 200).length;
    assert.equal(httpOkCount, 3, `expected 3 http_request logs written to file after EPIPE, got ${httpOkCount}`);
    console.log("PASS server survives broken stdout pipe (EPIPE) and keeps serving HTTP 200 + file logging");
  } finally {
    await srv.stop();
    rmSync(epipeDir, { recursive: true, force: true });
  }
}

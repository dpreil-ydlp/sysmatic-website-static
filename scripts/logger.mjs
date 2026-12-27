import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import path from "node:path";

export const DEFAULT_SERVICE = "sysmatic-website";
export const DEFAULT_RETENTION_DAYS = 30;
export const MIN_RETENTION_DAYS = 30;

const LOG_FILE_PATTERN = /^app-(\d{4})-(\d{2})-(\d{2})\.jsonl$/;
const MS_PER_DAY = 86_400_000;
const MAX_PATH_LENGTH = 256;
const MAX_STRING_LENGTH = 512;

const FORBIDDEN_KEYS = new Set([
  "name",
  "email",
  "phone",
  "company",
  "tools",
  "bottleneck",
  "body",
  "rawbody",
  "raw_body",
  "payload",
  "authorization",
  "cookie",
  "cookies",
  "set-cookie",
  "set_cookie",
  "token",
  "api_token",
  "apitoken",
  "api_key",
  "apikey",
  "access_token",
  "secret",
  "password",
  "x-api-token",
  "x_api_token",
  "query",
  "querystring",
  "query_string",
  "search",
  "url",
  "webhook_url",
  "form_endpoint",
  "_replyto",
  "notes",
  "website",
  "_honey",
]);

const DEFAULT_SECRET_ENV_KEYS = [
  "PIPEDRIVE_API_TOKEN",
  "ASANA_ACCESS_TOKEN",
  "AUDIT_REQUEST_WEBHOOK_URL",
  "AUDIT_REQUEST_FORM_ENDPOINT",
];

function utcDateKey(date) {
  return date.toISOString().slice(0, 10);
}

function utcMidnightMs(date) {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function parseLogFileDateMs(filename) {
  const match = LOG_FILE_PATTERN.exec(filename);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

export function resolveRetentionDays(rawValue, { allowBelowMin = false } = {}) {
  const parsed = Number.parseInt(String(rawValue ?? ""), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_RETENTION_DAYS;
  }
  if (!allowBelowMin && parsed < MIN_RETENTION_DAYS) {
    return MIN_RETENTION_DAYS;
  }
  return parsed;
}

export function sanitizePath(rawUrl) {
  let value = String(rawUrl ?? "/");
  // Strip CR/LF/control chars to prevent log injection.
  value = value.replace(/[\r\n\x00-\x1f\x7f]/g, "");
  // Strip query string and fragment before anything else.
  const cutIndex = value.search(/[?#]/);
  if (cutIndex !== -1) {
    value = value.slice(0, cutIndex);
  }
  // If a full URL with scheme was supplied, extract only its pathname.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    try {
      value = new URL(value).pathname;
    } catch {
      value = "/";
    }
  }
  if (!value.startsWith("/")) {
    value = "/" + value;
  }
  if (value.length > MAX_PATH_LENGTH) {
    value = value.slice(0, MAX_PATH_LENGTH);
  }
  return value || "/";
}

export function collectSecretsFromEnv(env = process.env, extraSecrets = []) {
  const secrets = [];
  for (const key of DEFAULT_SECRET_ENV_KEYS) {
    const val = env?.[key];
    if (typeof val === "string" && val.length >= 4) {
      secrets.push(val);
    }
  }
  for (const val of extraSecrets) {
    if (typeof val === "string" && val.length >= 4) {
      secrets.push(val);
    }
  }
  // Deduplicate and sort longest-first so longer tokens/URLs match before substrings.
  return [...new Set(secrets)].sort((a, b) => b.length - a.length);
}

export function sanitizeText(value, secrets = []) {
  let text = String(value ?? "");
  text = text.replace(/[\r\n\x00-\x1f\x7f]/g, " ");

  for (const secret of secrets) {
    if (secret && text.includes(secret)) {
      text = text.split(secret).join("[REDACTED]");
    }
  }

  // Redact URLs with embedded credentials or query strings.
  text = text.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (match) => {
    try {
      const parsed = new URL(match);
      const safeOrigin = `${parsed.protocol}//${parsed.host}`;
      return `${safeOrigin}${parsed.pathname}${parsed.search ? "?[REDACTED]" : ""}`;
    } catch {
      return "[REDACTED_URL]";
    }
  });

  // Redact Authorization-style credentials.
  text = text.replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]");

  // Redact key=value secret query/header patterns.
  text = text.replace(
    /\b(token|api[_-]?token|api[_-]?key|access[_-]?token|secret|password|auth|key)\s*([=:])\s*[^\s&;,)"']+/gi,
    "$1$2[REDACTED]",
  );

  // Redact email addresses.
  text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]");

  if (text.length > MAX_STRING_LENGTH) {
    text = text.slice(0, MAX_STRING_LENGTH) + "...";
  }
  return text;
}

export function sanitizeErrorCode(error, fallback = "UNKNOWN_ERROR") {
  if (!error) return fallback;
  const raw = typeof error === "object" && error !== null
    ? (error.code || error.name || fallback)
    : fallback;
  const cleaned = String(raw).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64);
  return cleaned || fallback;
}

function sanitizeFields(fields, secrets) {
  if (!fields || typeof fields !== "object") return {};
  const result = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const normalizedKey = key.toLowerCase();
    if (FORBIDDEN_KEYS.has(normalizedKey)) continue;
    if (value === null || typeof value === "number" || typeof value === "boolean") {
      if (typeof value === "number" && !Number.isFinite(value)) continue;
      result[key] = value;
    } else if (typeof value === "string") {
      result[key] = normalizedKey === "path"
        ? sanitizePath(value)
        : sanitizeText(value, secrets);
    } else if (Array.isArray(value)) {
      result[key] = value
        .filter((item) => item === null || ["string", "number", "boolean"].includes(typeof item))
        .slice(0, 20)
        .map((item) => (typeof item === "string" ? sanitizeText(item, secrets) : item));
    }
    // Nested arbitrary objects are intentionally dropped to prevent accidental PII/secret dumps.
  }
  return result;
}

export function pruneLogFiles({
  logDir,
  retentionDays = DEFAULT_RETENTION_DAYS,
  now = new Date(),
  allowBelowMin = false,
}) {
  const effectiveRetention = resolveRetentionDays(retentionDays, { allowBelowMin });
  const nowDate = typeof now === "function" ? now() : now;
  const todayMs = utcMidnightMs(nowDate);
  const retained = [];
  const pruned = [];

  let entries;
  try {
    entries = readdirSync(logDir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { retained, pruned, retentionDays: effectiveRetention };
    }
    throw error;
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fileMs = parseLogFileDateMs(entry.name);
    if (fileMs === null) continue;
    const ageDays = Math.floor((todayMs - fileMs) / MS_PER_DAY);
    if (ageDays > effectiveRetention) {
      unlinkSync(path.join(logDir, entry.name));
      pruned.push(entry.name);
    } else {
      retained.push(entry.name);
    }
  }

  retained.sort();
  pruned.sort();
  return { retained, pruned, retentionDays: effectiveRetention };
}

export function createLogger(options = {}) {
  const env = options.env || process.env;
  const service = options.service || DEFAULT_SERVICE;
  const now = typeof options.now === "function" ? options.now : () => new Date();
  const stdout = options.stdout || process.stdout;
  const secrets = collectSecretsFromEnv(env, options.secrets || []);

  const rawLogToFile = options.logToFile !== undefined ? options.logToFile : env.LOG_TO_FILE;
  let fileEnabled = rawLogToFile !== false && String(rawLogToFile ?? "1").toLowerCase() !== "0"
    && String(rawLogToFile ?? "1").toLowerCase() !== "false";

  const logDir = options.logDir
    || env.LOG_DIR
    || path.join(options.projectRoot || process.cwd(), "output", "logs");

  const retentionDays = resolveRetentionDays(
    options.retentionDays !== undefined ? options.retentionDays : env.LOG_RETENTION_DAYS,
    { allowBelowMin: Boolean(options.allowBelowMinRetention) },
  );

  let activeDateKey = null;
  let sinkWarningEmitted = false;

  function writeStdout(line) {
    try {
      stdout.write(line);
    } catch {
      // Never crash the server if stdout write fails (e.g. broken pipe).
    }
  }

  function disableFileSink(error, timestamp) {
    fileEnabled = false;
    if (sinkWarningEmitted) return;
    sinkWarningEmitted = true;
    const warningRecord = {
      ts: timestamp,
      level: "warn",
      service,
      event: "log_file_sink_disabled",
      error_code: sanitizeErrorCode(error, "LOG_DIR_UNWRITABLE"),
    };
    writeStdout(`${JSON.stringify(warningRecord)}\n`);
  }

  function ensureDayReady(currentDate, timestamp) {
    if (!fileEnabled) return null;
    const dateKey = utcDateKey(currentDate);
    if (dateKey !== activeDateKey) {
      try {
        mkdirSync(logDir, { recursive: true });
        pruneLogFiles({
          logDir,
          retentionDays,
          now: currentDate,
          allowBelowMin: Boolean(options.allowBelowMinRetention),
        });
        activeDateKey = dateKey;
      } catch (error) {
        disableFileSink(error, timestamp);
        return null;
      }
    }
    return path.join(logDir, `app-${dateKey}.jsonl`);
  }

  function emit(level, event, fields = {}) {
    const currentDate = now();
    const timestamp = currentDate.toISOString();
    const record = {
      ts: timestamp,
      level,
      service,
      event: sanitizeText(event, secrets),
      ...sanitizeFields(fields, secrets),
    };
    const line = `${JSON.stringify(record)}\n`;
    writeStdout(line);

    const filePath = ensureDayReady(currentDate, timestamp);
    if (filePath) {
      try {
        appendFileSync(filePath, line, "utf8");
      } catch (error) {
        disableFileSink(error, timestamp);
      }
    }
    return record;
  }

  // Initialize log directory & prune expired logs eagerly on startup when file sink is enabled.
  if (fileEnabled) {
    const currentDate = now();
    ensureDayReady(currentDate, currentDate.toISOString());
  }

  return {
    get logDir() {
      return fileEnabled ? logDir : null;
    },
    get fileEnabled() {
      return fileEnabled;
    },
    get retentionDays() {
      return retentionDays;
    },
    info(event, fields) {
      return emit("info", event, fields);
    },
    warn(event, fields) {
      return emit("warn", event, fields);
    },
    error(event, fields) {
      return emit("error", event, fields);
    },
    prune(overrideNow) {
      if (!fileEnabled) {
        return { retained: [], pruned: [], retentionDays };
      }
      return pruneLogFiles({
        logDir,
        retentionDays,
        now: overrideNow || now(),
        allowBelowMin: Boolean(options.allowBelowMinRetention),
      });
    },
  };
}

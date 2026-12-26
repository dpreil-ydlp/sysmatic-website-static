import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const serverScript = new URL("./serve-dist.mjs", import.meta.url);

const child = spawn(process.execPath, [serverScript.pathname], {
  cwd: projectRoot,
  env: { PATH: process.env.PATH, HOST: "127.0.0.1", PORT: "0" },
  stdio: ["ignore", "pipe", "pipe"],
});
let stdout = "";
let stderr = "";
child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });

function waitForListeningUrl() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`server did not start: ${stderr || stdout}`));
    }, 5000);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
    };
    const onExit = () => {
      cleanup();
      reject(new Error(`server exited early (${child.exitCode}): ${stderr || stdout}`));
    };
    const onData = (chunk) => {
      stdout += chunk;
      const match = stdout.match(/Serving dist at (http:\/\/127\.0\.0\.1:\d+)\//);
      if (match) {
        cleanup();
        child.stdout.on("data", (more) => { stdout += more; });
        resolve(match[1]);
      }
    };
    child.stdout.setEncoding("utf8").on("data", onData);
    child.once("exit", onExit);
  });
}

try {
  const baseUrl = await waitForListeningUrl();
  const response = await fetch(`${baseUrl}/case-studies/`);
  assert.equal(response?.status, 200, `server did not start: ${stderr || stdout}`);
  const html = await response.text();
  assert.equal(response.headers.get("cache-control"), "public, max-age=60, stale-while-revalidate=300");
  assert.equal(response.headers.get("x-sysmatic-content"), "deep-homepage-v4");

  const cssUrl = html.match(/<link rel="stylesheet" href="([^"]+\.([a-f0-9]{8})\.css)"/i)?.[1];
  assert.ok(cssUrl, "HTML must reference a content-hashed CSS asset");
  const [css, unhashed] = await Promise.all([
    fetch(new URL(cssUrl, baseUrl)),
    fetch(`${baseUrl}/assets/favicon.png`),
  ]);
  assert.equal(css.status, 200);
  assert.equal(css.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(unhashed.status, 200);
  assert.equal(unhashed.headers.get("cache-control"), "public, max-age=300");

  const ruleText = html.match(/<script type="speculationrules">(.*?)<\/script>/s)?.[1];
  assert.ok(ruleText, "HTML must include speculation rules");
  const rules = JSON.parse(ruleText);
  const prerender = rules.prerender?.[0];
  assert.equal(prerender?.source, "document");
  assert.equal(prerender?.eagerness, "moderate");
  assert.equal(prerender?.where?.and?.[0]?.href_matches, "/*");
  const excluded = prerender?.where?.and?.[1]?.not?.href_matches;
  assert.ok(excluded.includes("/contact/thanks*"), "thanks route must be excluded");
  assert.ok(excluded.includes("/api/*"), "API routes must be excluded");
  assert.ok(excluded.every((pattern) => pattern.startsWith("/")), "rules must not match external URLs");

  console.log("PASS HTML and asset cache headers");
  console.log("PASS content-hashed CSS reference");
  console.log("PASS speculation rules JSON and exclusions");
} catch (error) {
  throw new Error(`${error.message}\nServer stderr: ${stderr.trim() || "<empty>"}\nServer stdout: ${stdout.trim() || "<empty>"}`);
} finally {
  if (child.exitCode === null) {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }
}

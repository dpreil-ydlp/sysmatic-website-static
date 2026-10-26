import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const serverScript = new URL("./serve-dist.mjs", import.meta.url);

async function findFreePort() {
  for (let port = 49152; port <= 65535; port += 1) {
    const probe = createServer();
    try {
      await new Promise((resolve, reject) => {
        probe.once("error", reject);
        probe.listen(port, "127.0.0.1", resolve);
      });
      await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
      return port;
    } catch {
      probe.close();
    }
  }
  throw new Error("No free TCP port in 49152–65535");
}

const port = await findFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [serverScript.pathname], {
  cwd: projectRoot,
  env: { PATH: process.env.PATH, HOST: "127.0.0.1", PORT: String(port) },
  stdio: ["ignore", "pipe", "pipe"],
});
let stdout = "";
let stderr = "";
child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });

try {
  const deadline = Date.now() + 5000;
  let response;
  while (Date.now() < deadline && child.exitCode === null) {
    try {
      response = await fetch(`${baseUrl}/case-studies/`);
      if (response.status === 200) break;
    } catch {
      await delay(25);
    }
  }
  assert.equal(response?.status, 200, `server did not start: ${stderr || stdout}`);
  const html = await response.text();
  assert.equal(response.headers.get("cache-control"), "public, max-age=60, stale-while-revalidate=300");
  assert.equal(response.headers.get("x-sysmatic-content"), "deep-homepage-v4");

  const cssUrl = html.match(/<link rel="stylesheet" href="([^"]+\.([a-f0-9]{8})\.css)"/i)?.[1];
  assert.ok(cssUrl, "HTML must reference a content-hashed CSS asset");
  const css = await fetch(new URL(cssUrl, baseUrl));
  assert.equal(css.status, 200);
  assert.equal(css.headers.get("cache-control"), "public, max-age=31536000, immutable");

  const unhashed = await fetch(`${baseUrl}/assets/favicon.png`);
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

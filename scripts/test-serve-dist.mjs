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

async function waitForServer(child, baseUrl) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && child.exitCode === null) {
    try {
      const response = await fetch(baseUrl);
      if (response.status === 200) return;
    } catch {
      await delay(25);
    }
  }
  throw new Error(`Server did not start. Exit code: ${child.exitCode}`);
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
  await waitForServer(child, baseUrl);

  const paths = ["/%FF", "/%E0%A4%A", "/..%2F..%2Fetc%2Fpasswd"];
  const results = [];
  for (const requestPath of paths) {
    try {
      const response = await fetch(`${baseUrl}${requestPath}`);
      results.push({
        path: requestPath,
        status: response.status,
        contentType: response.headers.get("content-type"),
        body: await response.text(),
      });
    } catch (error) {
      results.push({ path: requestPath, error: error.message });
    }
    await delay(50);
  }

  let rootResult;
  try {
    const response = await fetch(baseUrl);
    rootResult = { status: response.status, body: await response.text() };
  } catch (error) {
    rootResult = { error: error.message };
  }

  const failures = [];
  for (const result of results) {
    if (![400, 404].includes(result.status)) failures.push(`${result.path}: expected 400 or 404; got ${result.status ?? result.error}`);
  }
  const malformed = results[0];
  if (malformed.status !== 400) failures.push(`/%FF: expected HTTP 400; got ${malformed.status ?? malformed.error}`);
  if (malformed.status === 400 && !/^text\/plain\b/i.test(malformed.contentType || "")) {
    failures.push(`/%FF: expected a plain-text content type`);
  }
  if (malformed.status === 400 && (malformed.body || "").length > 200) failures.push("/%FF: expected a short response body");
  if (rootResult.status !== 200) failures.push(`GET / after malformed requests: expected 200; got ${rootResult.status ?? rootResult.error}`);
  const notFoundResponse = await fetch(`${baseUrl}/missing-speed-contract-route/`);
  if (notFoundResponse.status !== 404) failures.push(`GET missing route: expected HTTP 404; got ${notFoundResponse.status}`);
  if (child.exitCode !== null) failures.push(`Server process exited with code ${child.exitCode}`);

  if (failures.length) {
    throw new Error([
      ...failures,
      `Requests: ${JSON.stringify(results)}`,
      `GET /: ${JSON.stringify(rootResult)}`,
      `Server alive: ${child.exitCode === null}`,
      `Server stderr: ${stderr.trim() || "<empty>"}`,
      `Server stdout: ${stdout.trim() || "<empty>"}`,
    ].join("\n"));
  }

  console.log(`PASS malformed request regression on port ${port}`);
  for (const result of results) console.log(`${result.status} ${result.path}`);
  console.log(`${rootResult.status} / after malformed requests`);
  console.log(`${notFoundResponse.status} missing route`);
  console.log(`Server alive: ${child.exitCode === null}`);
} finally {
  if (child.exitCode === null) {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }
}

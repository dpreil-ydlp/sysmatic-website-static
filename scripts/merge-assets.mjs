import { execFileSync } from "node:child_process";
import { access, cp, mkdir, readFile, rename, rm, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(repoRoot, "dist");
const args = process.argv.slice(2);
const incomingArg = args[0];
if (!incomingArg || incomingArg.startsWith("--")) {
  throw new Error("Usage: node scripts/merge-assets.mjs <new-dist> [--now <ISO-date>]");
}
const incoming = path.resolve(repoRoot, incomingArg);
const nowArg = args.indexOf("--now");
const now = nowArg === -1 ? new Date() : new Date(args[nowArg + 1]);
if (!Number.isFinite(now.getTime())) throw new Error("--now must be a valid date");
const today = now.toISOString().slice(0, 10);
const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
const cutoffDay = cutoff.toISOString().slice(0, 10);
const manifestPath = path.join(repoRoot, "assets-manifest.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const staged = path.join(repoRoot, ".dist-release-" + process.pid);
const oldDist = path.join(repoRoot, ".dist-previous-" + process.pid);

function isHashedAsset(name) {
  return /\.(?:css|js|woff2)$/i.test(name) && /[.-][a-f0-9]{8}[.-]/i.test(name);
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

let hasGitDir;
async function restoreFromHistory(relativePath) {
  if (hasGitDir === undefined) {
    hasGitDir = await exists(path.join(repoRoot, ".git"));
  }
  if (!hasGitDir) return null;
  for (const revision of ["HEAD", "0eecbdab3197f2c754765a8b4de002e918979a7f"]) {
    try {
      return execFileSync("git", ["show", revision + ":" + relativePath], {
        cwd: repoRoot, encoding: "buffer", stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      // Try the live source revision when the current tree no longer has the file.
    }
  }
  return null;
}

await rm(staged, { recursive: true, force: true });
await cp(incoming, staged, { recursive: true });

// Keep unrelated static files that the generator does not emit.
async function preserveStaticFiles(previousDir, relativeDir = "") {
  for (const entry of await readdir(previousDir, { withFileTypes: true })) {
    const relativePath = path.join(relativeDir, entry.name);
    const previous = path.join(previousDir, entry.name);
    if (entry.isDirectory()) {
      await preserveStaticFiles(previous, relativePath);
    } else if (entry.isFile() && !entry.name.endsWith(".html") && !isHashedAsset(entry.name)) {
      const target = path.join(staged, relativePath);
      if (!(await exists(target))) {
        await mkdir(path.dirname(target), { recursive: true });
        await cp(previous, target);
      }
    }
  }
}
await preserveStaticFiles(dist);

const nextManifest = {};
const incomingAssets = new Set();
async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(file);
    else if (entry.isFile() && isHashedAsset(entry.name)) {
      incomingAssets.add("/" + path.relative(staged, file).split(path.sep).join("/"));
    }
  }
}
await walk(staged);

const previouslyReferenced = new Set();
async function collectReferences(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectReferences(file);
    } else if (entry.isFile() && /\.(?:html|css|js)$/i.test(entry.name)) {
      const contents = await readFile(file, "utf8");
      for (const match of contents.matchAll(/(?:\/|(?:\.\.\/)+)assets\/[A-Za-z0-9_./-]+/g)) {
        const assetPath = match[0].startsWith("/") ? match[0] : "/" + match[0].replace(/^(?:\.\.\/)+/, "");
        if (isHashedAsset(assetPath)) previouslyReferenced.add(assetPath);
      }
    }
  }
}
await collectReferences(dist);

for (const assetPath of previouslyReferenced) {
  const metadata = manifest[assetPath];
  if (metadata) {
    manifest[assetPath] = {
      first_released: metadata.first_released || metadata.last_released || today,
      last_referenced: today,
    };
  }
}

for (const assetPath of Object.keys(manifest)) {
  const metadata = manifest[assetPath];
  const lastReferenced = metadata.last_referenced || metadata.last_released || metadata.first_released;
  const recent = lastReferenced >= cutoffDay;
  if (!recent && !incomingAssets.has(assetPath)) continue;

  const filename = path.join(staged, assetPath.replace(/^\/+/, ""));
  if (incomingAssets.has(assetPath)) {
    nextManifest[assetPath] = {
      first_released: metadata.first_released || today,
      last_referenced: today,
    };
    continue;
  }

  if (!(await exists(filename))) {
    const previous = path.join(dist, assetPath.replace(/^\/+/, ""));
    let bytes = await exists(previous) ? await readFile(previous) : null;
    if (!bytes) bytes = await restoreFromHistory("dist/" + assetPath.replace(/^\/+/, ""));
    if (bytes) {
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, bytes);
    }
  }
  if (await exists(filename)) {
    nextManifest[assetPath] = {
      first_released: metadata.first_released,
      last_referenced: lastReferenced,
    };
  }
}

for (const assetPath of incomingAssets) {
  const previous = manifest[assetPath];
  nextManifest[assetPath] = {
    first_released: previous?.first_released || today,
    last_referenced: today,
  };
}

// Preserve the live pre-speed filenames until all cached HTML has expired.
for (const legacyName of ["site.css", "site.js"]) {
  const relativePath = "assets/" + legacyName;
  const target = path.join(staged, relativePath);
  let bytes = await restoreFromHistory("dist/" + relativePath);
  if (!bytes) {
    const previous = path.join(dist, relativePath);
    bytes = await exists(previous) ? await readFile(previous) : null;
  }
  if (bytes) {
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
}

await rm(oldDist, { recursive: true, force: true });
await rename(dist, oldDist);
try {
  await rename(staged, dist);
  await writeFile(manifestPath, JSON.stringify(nextManifest, null, 2) + "\n");
  await rm(oldDist, { recursive: true, force: true });
} catch (error) {
  await rm(dist, { recursive: true, force: true });
  await rename(oldDist, dist);
  throw error;
}
console.log("Merged " + incomingAssets.size + " current hashed assets; retained "
  + (Object.keys(nextManifest).length - incomingAssets.size) + "; pruned expired assets.");

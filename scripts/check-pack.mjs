import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const tag = "v" + pkg.version;
assert.equal(pkg.name, "agent-passage");
assert.equal(pkg.name, lock.packages[""].name);
assert.equal(pkg.private ?? false, false);
assert.equal(pkg.publishConfig.access, "public");
assert.equal(pkg.publishConfig.registry, "https://registry.npmjs.org/");
assert.equal(pkg.license, "Apache-2.0");
assert.equal(pkg.version, lock.version);
assert.equal(pkg.version, lock.packages[""].version);
assert.ok(readFileSync("CHANGELOG.md", "utf8").split(/\r?\n/).includes("## " + pkg.version),
  "Missing version heading in CHANGELOG.md");
if (process.env.GITHUB_REF_TYPE === "tag") {
  assert.equal(process.env.GITHUB_REF_NAME, tag, "Git tag must match package.json");
}

const output = "release";
mkdirSync(output, { recursive: true });
const [pack] = JSON.parse(execFileSync(process.execPath, [
  process.env.npm_execpath, "pack", "--json", "--ignore-scripts", "--pack-destination", output,
], { encoding: "utf8" }));
const files = new Set(pack.files.map(entry => entry.path));
const documents = ["package.json", "LICENSE", "README.md", "README.zh-CN.md", "CHANGELOG.md",
  "docs/verification.md", "docs/integration.md", "docs/integration.zh-CN.md"];
for (const file of [...documents, "dist/index.js", "dist/index.d.ts", "dist/mcp/stdio.js"]) {
  assert.ok(files.has(file), "Missing package file: " + file);
}
for (const file of files) {
  assert.ok(documents.includes(file) || /^dist\/[\w/-]+\.(js|d\.ts)(\.map)?$/.test(file),
    "Unexpected package file: " + file);
}
const archive = join(output, pack.filename);
const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
writeFileSync(archive + ".sha256", digest + "  " + pack.filename + "\n");
console.log(archive, files.size, "files, sha256", digest);

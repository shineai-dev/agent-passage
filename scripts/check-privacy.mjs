import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

// Report locations only. Never echo a suspected secret or personal identifier.
const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
const sensitive = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.superpowers|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|auth\.json|credentials(?:\..*)?|[^/]+\.(?:p12|pfx|pem|key|jks|log|jsonl|sqlite3?|db|tgz|zip)(?:-(?:wal|shm|journal))?)(?:\/|$)/i;
const email = /[\w.+%-]+@([a-z0-9.-]+\.[a-z]{2,})\b/gi;
const localPath = /(?:[a-z]:[\\/]+Users|\/Users|\/home)[\\/]+[\w.-]+[\\/]/i;
const safeDomains = /^(?:users\.noreply\.github\.com|example\.(?:com|net|org|invalid)|.*\.test)$/i;
let count = 0;

function flag(reason, file, line) {
  count++;
  const path = file.replace(email, "[email]").replace(/[\x00-\x1f]/g, "?");
  console.error(JSON.stringify({ reason, path, line }));
}

for (const file of files) {
  if (sensitive.test(file) && !/(^|\/)\.env\.example$/.test(file)) flag("sensitive file", file);
  if (!lstatSync(file).isFile()) {
    flag("review non-regular file", file);
    continue;
  }
  const data = readFileSync(file);
  if (data.includes(0)) continue;
  const lines = data.toString("utf8").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (localPath.test(line)) flag("home path", file, index + 1);
    if (/(?:^|[^\w])(?:\+86[ -]?)?1[3-9]\d{9}(?!\w)/.test(line)) flag("possible phone number", file, index + 1);
    if ([...line.matchAll(email)].some(m => !safeDomains.test(m[1]))) flag("email", file, index + 1);
    if (!file.endsWith(".md")) continue;
    for (const match of line.matchAll(/\]\((\.{1,2}\/[^)]+)\)/g)) {
      const target = relative(process.cwd(), resolve(dirname(file), match[1]));
      if (target === ".." || target.startsWith(".." + sep) || isAbsolute(target)) {
        flag("link outside repository", file, index + 1);
      }
    }
  }
}
console.log(`Privacy scan checked ${files.length} tracked files, ${count} findings.`);
if (count) process.exitCode = 1;

/**
 * Refresh the vendored public OpenAPI specs in specs/ from docs.ditto.live and
 * report which operations were added or removed. A change here usually means
 * tests/unit/api-coverage.test.ts needs a new mapping (and the CLI a command).
 *
 *   npm run specs:sync            # write the files and print the diff
 *   npm run specs:sync -- --check # exit 1 if the vendored copies are stale
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const SPECS = [
  {
    file: "specs/ditto-server.openapi.json",
    url: "https://docs.ditto.live/cloud/http-api/api/openapi.json",
  },
  {
    file: "specs/operator.openapi.json",
    url: "https://docs.ditto.live/ditto-server/operator/operator-api-spec.json",
  },
];
const METHODS = ["get", "post", "put", "patch", "delete"];

function operations(spec: { paths?: Record<string, Record<string, unknown>> }): Set<string> {
  const ops = new Set<string>();
  for (const [p, item] of Object.entries(spec.paths ?? {})) {
    for (const m of Object.keys(item)) {
      if (METHODS.includes(m)) ops.add(`${m.toUpperCase()} ${p}`);
    }
  }
  return ops;
}

const check = process.argv.includes("--check");
let stale = false;
for (const { file, url } of SPECS) {
  const res = await fetch(url);
  if (!res.ok) {
    console.error(`${url}: HTTP ${res.status}`);
    process.exit(3);
  }
  const fresh = (await res.json()) as { paths?: Record<string, Record<string, unknown>> };
  const target = path.join(ROOT, file);
  const old = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, "utf8")) : {};
  const before = operations(old);
  const after = operations(fresh);
  const added = [...after].filter((o) => !before.has(o));
  const removed = [...before].filter((o) => !after.has(o));
  const text = `${JSON.stringify(fresh, null, 2)}\n`;
  const changed = !fs.existsSync(target) || fs.readFileSync(target, "utf8") !== text;
  console.log(`${file}: ${changed ? "changed" : "up to date"}`);
  for (const o of added) console.log(`  + ${o}`);
  for (const o of removed) console.log(`  - ${o}`);
  if (changed) {
    stale = true;
    if (!check) fs.writeFileSync(target, text);
  }
}
if (check && stale) process.exit(1);

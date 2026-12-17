#!/usr/bin/env node
// Checks that a release tag matches every version field before anything is published:
// package.json, server.json and the npm package entry inside server.json.
// Plain JavaScript so it runs on every supported Node version, without type stripping.
//
//   node scripts/check-release-version.mjs v0.4.0
import { readFile } from "node:fs/promises";

const TAG_PATTERN = /^v(\d+\.\d+\.\d+)$/;

const tag = process.argv[2] ?? "";
const match = TAG_PATTERN.exec(tag);
if (match === null) {
  console.error(`"${tag}" is not a release tag. Use v<major>.<minor>.<patch>, for example v0.4.0.`);
  process.exit(1);
}
const version = match[1];

const readJson = async (name) => JSON.parse(await readFile(new URL(`../${name}`, import.meta.url), "utf8"));
const pkg = await readJson("package.json");
const server = await readJson("server.json");
const npmEntry = (server.packages ?? []).find(
  (entry) => entry.registryType === "npm" && entry.identifier === pkg.name,
);

const fields = [
  ["package.json version", pkg.version],
  ["server.json version", server.version],
  [`server.json packages[npm ${pkg.name}].version`, npmEntry?.version],
];
const mismatches = fields.filter(([, value]) => value !== version);

if (mismatches.length > 0) {
  for (const [field, value] of mismatches) {
    console.error(`${field} is ${value ?? "missing"}, but the tag is ${tag}.`);
  }
  console.error("Bump every version field in one PR, merge it, then tag that commit.");
  process.exit(1);
}
console.error(`${tag} matches package.json and server.json.`);

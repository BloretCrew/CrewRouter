#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(pkgRoot, "..", "..");
const sdkRoot = path.join(repoRoot, "sdks", "node");
const destRoot = path.join(pkgRoot, "connector");

const FILES_TO_SYNC = [
  "local.js",
  "connector-host.js",
  "bin/blora-connector.js",
  "connector-cli/cli.js",
  "connector-cli/config.js",
  "connector-cli/ws-client.js",
];

const pkgJson = JSON.parse(readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
const runtimePkgJson = JSON.stringify(
  {
    name: "@bloret-crew/blora-agent-connector-runtime",
    version: pkgJson.version,
    private: true,
    type: "module",
  },
  null,
  2,
) + "\n";

const checkOnly = process.argv.includes("--check");

if (checkOnly) {
  if (!existsSync(sdkRoot)) {
    // Running outside the monorepo (e.g. unpacked tarball); verify bundled files exist.
    for (const rel of [...FILES_TO_SYNC, "package.json"]) {
      const target = path.join(destRoot, rel);
      if (!existsSync(target)) {
        console.error(`Missing bundled connector file: ${target}`);
        process.exit(1);
      }
    }
    process.exit(0);
  }

  let dirty = false;
  for (const rel of FILES_TO_SYNC) {
    const src = path.join(sdkRoot, rel);
    const dst = path.join(destRoot, rel);
    if (!existsSync(dst) || readFileSync(src, "utf8") !== readFileSync(dst, "utf8")) {
      console.error(`Out of sync: ${rel}`);
      dirty = true;
    }
  }
  const runtimePkgPath = path.join(destRoot, "package.json");
  if (!existsSync(runtimePkgPath) || readFileSync(runtimePkgPath, "utf8") !== runtimePkgJson) {
    console.error("Out of sync: connector/package.json");
    dirty = true;
  }
  if (dirty) {
    console.error("Run `npm run sync:connector` inside npm/blora-agent to update bundled connector files.");
    process.exit(1);
  }
  process.exit(0);
}

if (!existsSync(sdkRoot)) {
  console.error(`SDK source directory not found: ${sdkRoot}`);
  process.exit(1);
}

rmSync(destRoot, { recursive: true, force: true });
for (const rel of FILES_TO_SYNC) {
  const src = path.join(sdkRoot, rel);
  const dst = path.join(destRoot, rel);
  mkdirSync(path.dirname(dst), { recursive: true });
  cpSync(src, dst);
}
writeFileSync(path.join(destRoot, "package.json"), runtimePkgJson, "utf8");
console.log(`Synced ${FILES_TO_SYNC.length} connector files into ${destRoot}`);

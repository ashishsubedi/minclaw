#!/usr/bin/env bun
import { spawnSync } from "child_process";
import { readdirSync } from "fs";
import { join } from "path";

const isDarwin = process.platform === "darwin";

// Platform-dependent test files requiring macOS (Swift, Apple frameworks, TouchID)
const MAC_ONLY_TESTS = new Set([
  "voice-extension.test.ts",
  "security-phase2.test.ts",
  "security-phase3.test.ts",
]);

const rootDir = join(import.meta.dir, "..");
const testDir = join(rootDir, "test");
const allTests = readdirSync(testDir).filter((file) => file.endsWith(".test.ts"));

const testsToRun = isDarwin
  ? allTests
  : allTests.filter((file) => !MAC_ONLY_TESTS.has(file));

console.log(`Running ${testsToRun.length} test suite(s) on ${process.platform}...`);
if (!isDarwin) {
  console.log(`Skipping macOS-dependent test suite(s) on Linux/CI: ${Array.from(MAC_ONLY_TESTS).join(", ")}`);
}

// Run each suite in a fresh process: top-level mock.module()/Bun.spawn overrides
// in the fallback suites otherwise leak into unrelated files on Linux.
let hasFailures = false;
for (const file of testsToRun) {
  console.log(`\n▶ ${file}`);
  const res = spawnSync("bun", ["test", join("test", file)], {
    cwd: rootDir,
    stdio: "inherit",
  });
  if (res.status !== 0) hasFailures = true;
}

process.exit(hasFailures ? 1 : 0);

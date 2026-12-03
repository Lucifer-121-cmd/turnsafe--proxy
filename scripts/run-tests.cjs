#!/usr/bin/env node
'use strict';

// Cross-platform test runner.
//
// `node --test test/*.test.cjs` relies on the *shell* expanding the glob.
// That works in bash/zsh but not in cmd.exe or PowerShell, where Windows CI
// passes the literal string "test/*.test.cjs" to Node and the run fails with
// "Could not find 'D:\\...\\test\\*.test.cjs'". This script expands the list in
// Node instead, so `npm test` behaves identically on Linux, macOS and Windows.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const testDir = path.join(__dirname, '..', 'test');

let entries;
try {
  entries = fs.readdirSync(testDir, { withFileTypes: true });
} catch (error) {
  console.error(`Could not read the test directory ${testDir}: ${error.message}`);
  process.exit(1);
}

const files = entries
  .filter((entry) => entry.isFile() && /\.test\.(?:cjs|mjs|js)$/.test(entry.name))
  .map((entry) => path.join(testDir, entry.name))
  .sort();

if (files.length === 0) {
  console.error(`No *.test.cjs files found in ${testDir}`);
  process.exit(1);
}

// Optional pass-through, e.g. `npm test -- --test-name-pattern=folds`.
// Node only honours runner flags placed *before* the positional file paths.
const extra = process.argv.slice(2);
const args = ['--test', ...extra, ...files];

const result = spawnSync(process.execPath, args, { stdio: 'inherit' });

if (result.error) {
  console.error(`Failed to start the test runner: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status === null ? 1 : result.status);

import test from "node:test";
import assert from "node:assert/strict";
import {
  isCommandBlocked,
  isWrongOsCommand,
  isPureListingCommand,
  isNoMatchExit,
  server
} from "../index.js";

test("local_exec blocks destructive and privileged shell commands", () => {
  const dangerous = [
    "rm -rf /",
    "rm -fr ./dist",
    "sudo apt update",
    "git reset --hard HEAD~1",
    "git clean -fd",
    "dd if=/dev/zero of=/dev/sda"
  ];
  for (const cmd of dangerous) {
    assert.equal(isCommandBlocked(cmd), true, `Expected blocked: ${cmd}`);
  }
});

test("local_exec allows safe read and inspection commands", () => {
  const safe = [
    "ls -la",
    "git status -sb",
    "grep -rn 'TODO' ./src",
    "cat package.json"
  ];
  for (const cmd of safe) {
    assert.equal(isCommandBlocked(cmd), false, `Expected allowed: ${cmd}`);
  }
});

test("isWrongOsCommand blocks Linux package managers on macOS only", () => {
  assert.equal(isWrongOsCommand("apt-get update && apt-get install poppler-utils", "darwin"), true);
  assert.equal(isWrongOsCommand("apt install jq", "darwin"), true);
  assert.equal(isWrongOsCommand("brew list", "darwin"), false);
  assert.equal(isWrongOsCommand("apt-get update", "linux"), false);
});

test("isPureListingCommand detects simple listings for raw pass-through", () => {
  const pure = [
    "ls -1",
    "ls -la *.pdf",
    "find . -maxdepth 2 -name '*.pdf'",
    "git status -sb",
    "pwd"
  ];
  for (const cmd of pure) {
    assert.equal(isPureListingCommand(cmd), true, `Expected pure listing: ${cmd}`);
  }

  const nonPure = [
    "ls -la && git status -sb",
    "ls -1 *.pdf | wc -l",
    "find . -name '*.js' | xargs grep TODO",
    "grep -rn 'foo' ./src",
    "cat package.json"
  ];
  for (const cmd of nonPure) {
    assert.equal(isPureListingCommand(cmd), false, `Expected non-pure listing: ${cmd}`);
  }
});

test("isNoMatchExit distinguishes grep/rg exit code 1 from real errors", () => {
  assert.equal(isNoMatchExit("ls -1 *.pdf | grep -E '^8_'", { code: 1, stderr: "" }), true);
  assert.equal(isNoMatchExit("rg 'nonexistent' .", { code: 1, stderr: "   " }), true);
  assert.equal(isNoMatchExit("grep -E '[' file.txt", { code: 2, stderr: "invalid regex" }), false);
  assert.equal(isNoMatchExit("grep 'foo' missing.txt", { code: 1, stderr: "No such file" }), false);
  assert.equal(isNoMatchExit("ls nonexistent_dir", { code: 1, stderr: "" }), false);
});

test("registers local_exec tool on MCP server", () => {
  assert.ok(server, "MCP server should be defined");
  if (server._registeredTools) {
    assert.ok(server._registeredTools.local_exec, "local_exec tool should be registered");
  }
});
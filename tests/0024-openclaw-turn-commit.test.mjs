// tests/0024-openclaw-turn-commit.test.mjs
// Area: OpenClaw durable outbox contract (gateway src/context-engine/host-compat.ts "atomic-idempotent-v1"):
// commitTurn must acknowledge idempotently — "committed" on first sight of an advancement key,
// "duplicate" on every retry (both complete the outbox row; any other status re-queues it).
// Also: the in-process entry pins the doctor's bundle dir from its own module location (bundle-dir.ts),
// so D5 finds the release fixtures instead of the host's dist.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { recordTurnCommit, TURN_COMMIT_LEDGER_FILE, MAX_LEDGER_KEYS } from "../src/core/ops/turn-commit-ledger.ts";
import { ownBundleDir, pinOwnBundleDir, bundleDirOf } from "../src/core/ops/bundle-dir.ts";
import { BUNDLE_DIR_ENV, DATA_DIR_ENV } from "../src/core/contracts/constants.ts";
import openclawEntry from "../src/entries/openclaw.ts";

function scratchDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "cm-turn-commit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("recordTurnCommit: first sight committed, retry duplicate", (t) => {
  const dir = scratchDir(t);
  assert.equal(recordTurnCommit(dir, "adv-1"), "committed");
  assert.equal(recordTurnCommit(dir, "adv-1"), "duplicate");
  assert.equal(recordTurnCommit(dir, "adv-1"), "duplicate");
  // a different key commits independently
  assert.equal(recordTurnCommit(dir, "adv-2"), "committed");
  const ledger = JSON.parse(readFileSync(join(dir, TURN_COMMIT_LEDGER_FILE), "utf8"));
  assert.ok(Object.hasOwn(ledger, "adv-1") && Object.hasOwn(ledger, "adv-2"));
  assert.equal(typeof ledger["adv-1"].committedAt, "string");
});

test("recordTurnCommit: a corrupt ledger file degrades to a clean one (at worst one re-commit)", (t) => {
  const dir = scratchDir(t);
  assert.equal(recordTurnCommit(dir, "adv-1"), "committed");
  writeFileSync(join(dir, TURN_COMMIT_LEDGER_FILE), "{ not json");
  assert.equal(recordTurnCommit(dir, "adv-1"), "committed"); // the lost record costs exactly one re-commit
  assert.equal(recordTurnCommit(dir, "adv-1"), "duplicate");
});

test("recordTurnCommit: the map is pruned to the newest MAX_LEDGER_KEYS", (t) => {
  const dir = scratchDir(t);
  // seed MAX_LEDGER_KEYS + 1 entries, oldest first
  const file = join(dir, TURN_COMMIT_LEDGER_FILE);
  const seeded = {};
  for (let i = 0; i <= MAX_LEDGER_KEYS; i++) seeded[`key-${i}`] = { committedAt: new Date(0).toISOString() };
  writeFileSync(file, JSON.stringify(seeded));
  assert.equal(recordTurnCommit(dir, "newest"), "committed");
  const ledger = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(Object.keys(ledger).length, MAX_LEDGER_KEYS);
  assert.ok(!Object.hasOwn(ledger, "key-0")); // the oldest insertion was pruned
  assert.ok(Object.hasOwn(ledger, "newest"));
});

test("ownBundleDir: a pin set by the in-process entry wins over the argv-based fallback", () => {
  const before = ownBundleDir();
  pinOwnBundleDir("/some/bundle/root");
  assert.equal(ownBundleDir(), "/some/bundle/root");
  pinOwnBundleDir(before); // restore the host-derived answer for the rest of the process
  assert.equal(ownBundleDir(), before);
});

test("bundleDirOf: an argv dir without server.mjs falls back to the module walk-up", () => {
  const self = fileURLToPath(import.meta.url); // tests/ dir, no server.mjs above the repo root
  assert.equal(bundleDirOf("/nonexistent/host/dist/index.js", self), "/nonexistent/host/dist");
});

test("entry register: BUNDLE_DIR_ENV wins over the module walk (the OpenClaw gateway shim scenario)", (t) => {
  // The gateway's TS loader rewrites import.meta.url of the re-exported entry, so the walk-up finds no
  // server.mjs; the shim pins the bundle root via the env var instead. A dir without server.mjs is rejected.
  const bundle = mkdtempSync(join(tmpdir(), "cm-bundle-"));
  writeFileSync(join(bundle, "server.mjs"), "");
  const wrong = mkdtempSync(join(tmpdir(), "cm-bundle-wrong-"));
  const prevPinValue = ownBundleDir(); // the pin set by earlier tests in this file, or the argv-based answer
  const prevEnv = process.env[BUNDLE_DIR_ENV];
  const noop = { on() {}, registerHook() {}, registerTool() {}, registerContextEngine() {}, onDiagnosticEvent() {} };
  t.after(() => {
    rmSync(bundle, { recursive: true, force: true });
    rmSync(wrong, { recursive: true, force: true });
    pinOwnBundleDir(prevPinValue); // restore
    if (prevEnv === undefined) delete process.env[BUNDLE_DIR_ENV]; else process.env[BUNDLE_DIR_ENV] = prevEnv;
  });
  process.env[BUNDLE_DIR_ENV] = wrong; // no server.mjs there -> the env pin must be refused
  openclawEntry.register(noop);
  assert.equal(ownBundleDir(), prevPinValue); // walk-up from src/ pins nothing: the previous answer stands
  process.env[BUNDLE_DIR_ENV] = bundle; // valid: holds server.mjs
  openclawEntry.register(noop);
  assert.equal(ownBundleDir(), bundle);
});

test("entry commitTurn: a failed commit does not poison the chain for later keys", async (t) => {
  // The ledger path is occupied by a directory: readLedger swallows the EISDIR read and returns an empty
  // ledger, but atomicWriteFile cannot rename over a directory, so recordTurnCommit fails deterministically.
  const root = mkdtempSync(join(tmpdir(), "cm-poison-"));
  mkdirSync(join(root, TURN_COMMIT_LEDGER_FILE));
  const prevEnv = process.env[DATA_DIR_ENV];
  process.env[DATA_DIR_ENV] = root;
  t.after(() => {
    if (prevEnv === undefined) delete process.env[DATA_DIR_ENV];
    else process.env[DATA_DIR_ENV] = prevEnv;
    rmSync(root, { recursive: true, force: true });
  });
  let engineFactory;
  openclawEntry.register({
    on() {},
    registerHook() {},
    registerTool() {},
    onDiagnosticEvent() {},
    registerContextEngine(id, factory) { engineFactory = factory; },
  });
  const engine = engineFactory();
  const e1 = await engine.commitTurn({ advancementKey: "k1" }).catch((e) => e);
  const e2 = await engine.commitTurn({ advancementKey: "k2" }).catch((e) => e);
  assert.ok(e1 instanceof Error); // the first commit fails on the unwritable ledger
  assert.ok(e2 instanceof Error); // ...and so does the second
  // ...but with its own fresh error: a poisoned commitChain would replay the very same rejection.
  assert.notStrictEqual(e1, e2);
});

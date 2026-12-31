import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkSafePattern } from "../kernel/validate.js";
import { createEnvelope, replayLog, verifyLogIntegrity } from "../kernel/replay.js";
import { upcastTo } from "../kernel/upcast.js";
import { step as transcriptStep } from "../cells/transcript/core.js";
import { grade_submission } from "../shell/handlers/transcript/index.js";
import {
  generateEd25519KeyPair,
  loadOrCreateSignerKey,
  signTranscriptPayload,
  verifyTranscriptSignature,
} from "../shell/handlers/transcript/signer.js";
import { UNITS } from "../shell/wiring.gen.js";

test("phase 2: grader.js returns JSON error and exit 1 on oversized stdin", async () => {
  const res = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve("shell/handlers/transcript/grader.js")], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (c) => { stdout += c.toString("utf8"); });
    child.stdin.on("error", () => {});
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout: stdout.trim() }));
    child.stdin.end("x".repeat(32 * 1024));
  });
  assert.equal(res.code, 1);
  assert.match(JSON.parse(res.stdout).error, /size limit/i);
});

test("phase 2: signer refuses half-missing keys, silent ephemeral fallback, RSA keys, and bad base64url", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-p2-signer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.throws(() => loadOrCreateSignerKey(null), /ephemeral/i);
  const created = loadOrCreateSignerKey(dir);
  fs.unlinkSync(path.join(dir, "keys", "ed25519.public.pem"));
  assert.throws(() => loadOrCreateSignerKey(dir), /Incomplete Ed25519 key pair/i);

  const pair = generateEd25519KeyPair();
  const env = signTranscriptPayload({ artifactId: "quiz-1", attempt: 1, passed: true, score: 1 }, pair);
  assert.equal(verifyTranscriptSignature(env, pair.publicKeyPem), true);
  assert.equal(verifyTranscriptSignature({ ...env, signature: `${env.signature}===` }, pair.publicKeyPem), false);
  assert.equal(verifyTranscriptSignature({ ...env, keyId: "0000000000000000" }, pair.publicKeyPem), false);
  assert.equal(verifyTranscriptSignature({ ...env, payload: null }, pair.publicKeyPem), false);
  assert.equal(verifyTranscriptSignature({ ...env, issuedAt: "" }, pair.publicKeyPem), false);

  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const rsaPub = rsa.publicKey.export({ type: "spki", format: "pem" }).toString();
  assert.equal(verifyTranscriptSignature(env, rsaPub), false);
  assert.equal(verifyTranscriptSignature(env, "not-a-pem"), false);
  assert.ok(created.keyId.length === 16);
});

test("phase 2: transcript v3 rejects unknown artifactId, upcasts v2->v3 stripping answer, and keeps record_grade off HTTP routes", async () => {
  await assert.rejects(
    () => grade_submission({ artifactId: "unknown-id", choice: "a", attempt: 1, maxAttempts: 3 }, {
      idempotencyKey: "k", seq: 1, unitId: "transcript", attempt: 1,
    }),
    /Unknown artifactId/,
  );

  const upcasted = upcastTo("transcript", 2, 3, { type: "submit_attempt", artifactId: "q1", answer: "secret", choice: "a" });
  assert.deepEqual(upcasted, { type: "submit_attempt", artifactId: "q1", choice: "a" });
  assert.equal("answer" in upcasted, false);

  const contract = JSON.parse(fs.readFileSync(path.resolve("cells/transcript/contract.json"), "utf8"));
  assert.ok(!contract.routes.some((r) => r.eventType === "record_grade"));
});

test("phase 2: replay strictly checks envelope types/hashes/effects and checkSafePattern catches nested ReDoS", () => {
  assert.equal(checkSafePattern("((a+))+$").ok, false);
  assert.equal(checkSafePattern("(a|a)+$").ok, false);
  assert.equal(checkSafePattern("^[a-z0-9-]+$").ok, true);

  const badTs = verifyLogIntegrity([{
    seq: 1, unitId: "transcript", schemaVersion: 3, schemaHash: "h1",
    timestamp: "not-iso", event: { type: "reset" }, effects: [],
    prevHash: null, stateHash: "a".repeat(64), entryHash: "b".repeat(64),
  }]);
  assert.equal(badTs.ok, false);
  assert.match(badTs.error, /ISO-8601/i);

  const unit = UNITS.transcript;
  const tamperedEffects = createEnvelope({
    seq: 1,
    unitId: "transcript",
    schemaVersion: unit.version,
    schemaHash: unit.schemaHash,
    schemaDigest: unit.schemaDigest,
    timestamp: "2026-01-01T00:00:00.000Z",
    event: { type: "reset" },
    effects: [{ type: "sign_transcript", payload: { artifactId: "q1", attempt: 1, passed: true, score: 1 } }],
    prevHash: null,
    state: { status: "ok", attempts: 0, grade: "idle", passed: false, lastScore: 0 },
  });
  const replay = replayLog([tamperedEffects], UNITS);
  assert.equal(replay.ok, false);
  assert.match(replay.error, /effects mismatch/i);
});

test("phase 2 follow-up: sign_transcript refuses ephemeral key when NODE_ENV=production and EVENT_LOG_ENABLED=0", () => {
  const res = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import { sign_transcript } from "./shell/handlers/transcript/index.js"; sign_transcript({ artifactId: "quiz-1", attempt: 1, passed: true, score: 1 }, { idempotencyKey: "k1", seq: 1, unitId: "transcript", attempt: 1 });',
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "production", EVENT_LOG_ENABLED: "0" },
    },
  );
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Refusing silent ephemeral Ed25519 key fallback/i);
});

test("phase 2 follow-up: record_grade is a no-op when state.grade is not grading", () => {
  const settledStates = [
    { status: "ok", attempts: 0, grade: "idle", passed: false, lastScore: 0 },
    { status: "ok", attempts: 1, grade: "passed", passed: true, lastScore: 1 },
    { status: "ok", attempts: 2, grade: "failed", passed: false, lastScore: 0 },
    { status: "ok", attempts: 3, grade: "max_attempts", passed: false, lastScore: 0 },
  ];
  for (const state of settledStates) {
    const out = transcriptStep(
      state,
      { type: "record_grade", artifactId: "quiz-1", attempt: 99, passed: true, score: 1 },
      { available: {} },
    );
    assert.deepEqual(out.state, state);
    assert.deepEqual(out.effects, []);
  }
});

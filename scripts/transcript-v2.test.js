import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { grade_submission } from "../shell/handlers/transcript/index.js";
import { gradeSubmissionPure, runGraderProcess } from "../shell/handlers/transcript/grader.js";
import { generateEd25519KeyPair, signTranscriptPayload, verifyTranscriptSignature } from "../shell/handlers/transcript/signer.js";
import { assertEffectMetaShape, assertStoragePageShape, createStorage, drainOutbox } from "../shell/storage.js";
import { runDispatch } from "../shell/runtime.js";
import { UNITS } from "../shell/wiring.gen.js";

function invokeGraderCli(rawInput) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve("shell/handlers/transcript/grader.js")], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c.toString("utf8"); });
    child.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
    child.stdin.end(rawInput);
  });
}

test("grader.js preserves exact stdin/stdout JSON contract and exit codes", async () => {
  assert.deepEqual(
    gradeSubmissionPure({ artifact: { quiz: { answer: "b" } }, submission: { choice: "b" } }),
    { passed: true, score: 1 },
  );

  const passRes = await invokeGraderCli(JSON.stringify({
    artifact: { quiz: { answer: "a" } },
    submission: { choice: "a" },
  }));
  assert.equal(passRes.code, 0);
  assert.deepEqual(JSON.parse(passRes.stdout), { passed: true, score: 1 });

  const failRes = await invokeGraderCli(JSON.stringify({
    artifact: { quiz: { answer: "a" } },
    submission: { choice: "c" },
  }));
  assert.equal(failRes.code, 0);
  assert.deepEqual(JSON.parse(failRes.stdout), { passed: false, score: 0 });

  const badRes = await invokeGraderCli(JSON.stringify({ artifact: {}, submission: {} }));
  assert.equal(badRes.code, 1);
  assert.equal(typeof JSON.parse(badRes.stdout).error, "string");

  const corruptRes = await invokeGraderCli("{not-json");
  assert.equal(corruptRes.code, 1);
  assert.equal(typeof JSON.parse(corruptRes.stdout).error, "string");

  const viaRunner = await runGraderProcess({
    artifact: { quiz: { answer: "z" } },
    submission: { choice: "z" },
  });
  assert.deepEqual(viaRunner, { passed: true, score: 1 });
});

test("shell/handlers/transcript/index.js grade_submission translates richer v3 cell payload <-> grader.js contract", async () => {
  const meta = { idempotencyKey: "k1", seq: 1, unitId: "transcript", attempt: 1 };
  const passed = await grade_submission(
    { artifactId: "quiz-1", choice: "a", attempt: 1, maxAttempts: 3 },
    meta,
  );
  assert.equal(passed.ok, true);
  assert.equal(passed.passed, true);
  assert.equal(passed.score, 1);
  assert.equal(passed.attempt, 1);
  assert.match(passed.feedback, /Correct/);
  assert.deepEqual(passed.nextEvent, {
    type: "record_grade",
    artifactId: "quiz-1",
    attempt: 1,
    passed: true,
    score: 1,
  });
  assert.deepEqual(passed.meta, meta);

  const failed = await grade_submission(
    { artifactId: "quiz-1", choice: "b", attempt: 3, maxAttempts: 3 },
    meta,
  );
  assert.equal(failed.passed, false);
  assert.equal(failed.score, 0);
  assert.match(failed.feedback, /maximum attempts/i);
  assert.equal(failed.nextEvent.passed, false);
});

test("shell/handlers/transcript/signer.js signs and verifies transcripts with built-in node:crypto Ed25519", () => {
  const pair = generateEd25519KeyPair();
  const payload = { artifactId: "quiz-1", attempt: 2, passed: true, score: 1 };
  const envelope = signTranscriptPayload(payload, pair);

  assert.equal(envelope.algorithm, "Ed25519");
  assert.equal(envelope.keyId, pair.keyId);
  assert.equal(verifyTranscriptSignature(envelope, pair.publicKeyPem), true);

  const tampered = { ...envelope, payload: { ...payload, score: 0 } };
  assert.equal(verifyTranscriptSignature(tampered, pair.publicKeyPem), false);

  const otherPair = generateEd25519KeyPair();
  assert.equal(verifyTranscriptSignature(envelope, otherPair.publicKeyPem), false);
});

test("runtime seam checks reject renamed options, bad meta, and malformed storage pages", async () => {
  await assert.rejects(
    () => runDispatch("transcript", { type: "reset" }, { bogusOption: true }),
    /unexpected key "bogusOption"/,
  );
  assert.throws(
    () => createStorage({ backend: "ndjson", unknownFlag: 1 }),
    /unexpected key "unknownFlag"/,
  );
  assert.throws(
    () => assertStoragePageShape({ items: [] }),
    /missing key/,
  );
  assert.throws(
    () => assertEffectMetaShape({ idempotencyKey: "k", seq: 0, unitId: "transcript", attempt: 1 }),
    /expected >= 1/,
  );
  await assert.rejects(
    () => drainOutbox(null, {}, { maxAttempts: 0 }),
    /Invalid drainOutbox maxAttempts/,
  );
});

test("end-to-end transcript v2: HTTP body parsing, state hydration, outbox grader + Ed25519, and v1->v2 replay", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-transcript-v2-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  // Seed historical v1 event directly into the NDJSON store before starting the server.
  const store = createStorage({ backend: "ndjson", dataDir });
  store.append({
    unitId: "transcript",
    schemaVersion: 1,
    schemaHash: "6c2bfb87f9c3ade4",
    timestamp: "2026-01-01T00:00:00.000Z",
    event: { type: "transcript_ping" },
    effects: [],
    state: { status: "ok" },
  });
  store.close();

  const child = spawn(process.execPath, [path.resolve("shell/server.js")], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      EVENT_LOG_ENABLED: "1",
      STORAGE_BACKEND: "ndjson",
      DATA_DIR: dataDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGTERM"));

  const baseUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Server boot timeout: ${stderr}`)), 5000);
    child.stdout.on("data", (chunk) => {
      const m = chunk.toString("utf8").match(/http:\/\/127\.0\.0\.1:\d+/);
      if (m) {
        clearTimeout(timer);
        resolve(m[0]);
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}): ${stderr}`));
    });
  });

  const post = (route, body) => fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

  // Invalid JSON returns 400.
  const badJson = await post("/transcript/submit", "{bad");
  assert.equal(badJson.status, 400);

  // Oversized body returns 413.
  const huge = await post("/transcript/submit", JSON.stringify({ pad: "x".repeat(70_000) }));
  assert.equal(huge.status, 413);

  // Attempt 1 (forged answer rejected by strict v3 schema).
  const forged = await post("/transcript/submit", { artifactId: "q1", answer: "b", choice: "b" });
  assert.equal(forged.status, 400);

  // Attempt 1 (wrong) — server-side answer key decides grade.
  const r1 = await (await post("/transcript/submit", { artifactId: "q1", choice: "b" })).json();
  assert.equal(r1.state.attempts, 1);
  assert.equal(r1.state.grade, "failed");
  assert.equal(r1.outbox.completed, 1);

  // Attempt 2 (wrong) — proves state hydrated from store.
  const r2 = await (await post("/transcript/submit", { artifactId: "q1", choice: "c" })).json();
  assert.equal(r2.state.attempts, 2);
  assert.equal(r2.state.grade, "failed");

  // Attempt 3 (correct) — runs grader.js -> record_grade -> Ed25519 sign_transcript.
  const r3 = await (await post("/transcript/submit", { artifactId: "q1", choice: "a" })).json();
  assert.equal(r3.state.attempts, 3);
  assert.equal(r3.state.grade, "passed");
  assert.equal(r3.state.passed, true);
  assert.equal(r3.outbox.completed, 2);

  // Attempt 4 (blocked by MAX_ATTEMPTS = 3).
  const r4 = await (await post("/transcript/submit", { artifactId: "q1", choice: "a" })).json();
  assert.equal(r4.state.attempts, 3);
  assert.equal(r4.state.grade, "max_attempts");
  assert.equal(r4.outbox.processed, 0);

  // Verify v1 -> v2 -> v3 historical replay integrity via HTTP and direct store.
  // 1 seeded v1 + 3*(submit_attempt + record_grade) + 1 max_attempts = 8 envelopes.
  const verified = await (await fetch(`${baseUrl}/events/verify`)).json();
  assert.equal(verified.ok, true);
  assert.equal(verified.migrated, 1);
  assert.equal(verified.count, 8);
  assert.equal(verified.states.transcript.grade, "max_attempts");
  assert.equal(verified.states.transcript.attempts, 3);

  // Reset returns idle / attempts 0.
  const reset = await (await post("/transcript/reset", {})).json();
  assert.equal(reset.state.attempts, 0);
  assert.equal(reset.state.grade, "idle");

  // Verify direct store agrees with HTTP verification.
  const checkStore = createStorage({ backend: "ndjson", dataDir });
  const directVerify = checkStore.verify(UNITS);
  checkStore.close();
  assert.equal(directVerify.ok, true);
  assert.equal(directVerify.migrated, 1);
});

test("retiredUnits: store.verify passes for listed retired unit, fails when unlisted, and gen emits RETIRED_UNITS", async (t) => {
  const { planWiring } = await import("./gen.js");
  const { runCheck } = await import("./check.js");
  const { RETIRED_UNITS } = await import("../shell/wiring.gen.js");

  assert.deepEqual(RETIRED_UNITS, []);

  // Store with historical event for a deleted cell ("legacy-quiz").
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-retired-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = createStorage({ backend: "ndjson", dataDir });
  store.append({
    unitId: "legacy-quiz",
    schemaVersion: 1,
    schemaHash: "0123456789abcdef",
    timestamp: "2026-01-01T00:00:00.000Z",
    event: { type: "ping" },
    effects: [],
    state: { status: "ok" },
  });

  const withoutRetired = store.verify(UNITS, { retiredUnits: RETIRED_UNITS });
  assert.equal(withoutRetired.ok, false);
  assert.match(withoutRetired.error, /legacy-quiz/);

  const withRetired = store.verify(UNITS, { retiredUnits: ["legacy-quiz"] });
  assert.equal(withRetired.ok, true);
  assert.equal(withRetired.count, 1);
  store.close();

  // planWiring emits deduplicated, sorted RETIRED_UNITS from package.json charter.retiredUnits.
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-retired-gen-"));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repoDir, "shell"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "cells", "catalog", "fixtures"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({
    name: "retired-test",
    type: "module",
    charter: { retiredUnits: ["zeta", "alpha", "zeta"] },
  }));
  fs.writeFileSync(path.join(repoDir, "cells", "catalog", "contract.json"), JSON.stringify({
    id: "catalog",
    version: 1,
    in: { type: "object", additionalProperties: false, required: ["type"], properties: { type: { type: "string" } } },
    out: { type: "object", additionalProperties: false, required: ["status"], properties: { status: { type: "string", enum: ["ok"] } } },
    effects: [],
    deps: [],
  }));
  fs.writeFileSync(path.join(repoDir, "cells", "catalog", "core.js"), `export function step() { return { state: { status: "ok" }, effects: [] }; }\n`);
  const planned = planWiring(repoDir);
  assert.match(planned.source, /export const RETIRED_UNITS = Object\.freeze\(\["alpha","zeta"\]\);/);

  // Gate 5 rejects listing an active cell ID in charter.retiredUnits.
  fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({
    name: "retired-test",
    type: "module",
    charter: { retiredUnits: ["catalog"] },
  }));
  const badCheck = await runCheck(repoDir);
  assert.equal(badCheck.ok, false);
  assert.ok(badCheck.errors.some((e) => e.includes('charter.retiredUnits lists active cell "catalog"')));
});


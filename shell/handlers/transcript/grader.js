// Subprocess quiz grader preserving the exact transcript-poc stdin/stdout JSON contract:
//   stdin:  { artifact: { quiz: { answer } }, submission: { choice } }
//   stdout: { passed, score } (exit 0)  |  { error } (exit 1)
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertSchema } from "../../../kernel/validate.js";

const GRADER_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["artifact", "submission"],
  properties: {
    artifact: {
      type: "object",
      additionalProperties: false,
      required: ["quiz"],
      properties: {
        quiz: {
          type: "object",
          additionalProperties: false,
          required: ["answer"],
          properties: {
            answer: { type: "string", minLength: 1 },
          },
        },
      },
    },
    submission: {
      type: "object",
      additionalProperties: false,
      required: ["choice"],
      properties: {
        choice: { type: "string", minLength: 1 },
      },
    },
  },
};

const GRADER_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["passed", "score"],
  properties: {
    passed: { type: "boolean" },
    score: { type: "number", minimum: 0, maximum: 1 },
  },
};

const MAX_STDIO_BYTES = 16 * 1024;
const DEFAULT_TIMEOUT_MS = 5000;
const THIS_FILE = fileURLToPath(import.meta.url);

export function gradeSubmissionPure(input) {
  assertSchema(GRADER_INPUT_SCHEMA, input, "grader.input");
  const passed = input.submission.choice === input.artifact.quiz.answer;
  return { passed, score: passed ? 1 : 0 };
}

export function runGraderProcess(
  input,
  { scriptPath = THIS_FILE, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  assertSchema(GRADER_INPUT_SCHEMA, input, "grader.input");
  const payload = JSON.stringify(input);
  if (Buffer.byteLength(payload, "utf8") > MAX_STDIO_BYTES) {
    return Promise.reject(new Error(`grader input exceeds ${MAX_STDIO_BYTES} bytes`));
  }

  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    const child = spawn(process.execPath, [scriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`grader subprocess timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (Buffer.byteLength(stdout, "utf8") > MAX_STDIO_BYTES) {
        child.kill("SIGKILL");
        finish(new Error(`grader stdout exceeded ${MAX_STDIO_BYTES} bytes`));
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      if (Buffer.byteLength(stderr, "utf8") > MAX_STDIO_BYTES) {
        child.kill("SIGKILL");
        finish(new Error(`grader stderr exceeded ${MAX_STDIO_BYTES} bytes`));
      }
    });
    child.on("error", (err) => finish(err));
    child.on("close", (code) => {
      let parsed;
      try {
        parsed = JSON.parse(stdout.trim());
      } catch {
        finish(new Error(`grader produced invalid JSON (exit ${code}): ${stdout || stderr}`));
        return;
      }
      if (code !== 0) {
        finish(new Error(`grader failed (exit ${code}): ${parsed?.error ?? "unknown error"}`));
        return;
      }
      try {
        assertSchema(GRADER_OUTPUT_SCHEMA, parsed, "grader.output");
        finish(null, parsed);
      } catch (err) {
        finish(err);
      }
    });

    child.stdin.on("error", (err) => {
      if (err?.code !== "EPIPE") finish(err);
    });
    child.stdin.end(payload);
  });
}

function isMainModule(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(argv1)).href;
  } catch {
    return metaUrl === pathToFileURL(path.resolve(argv1)).href;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const chunks = [];
  let bytes = 0;
  let failed = false;
  const writeErrorAndExit = (message) => {
    if (failed) return;
    failed = true;
    process.stdout.write(`${JSON.stringify({ error: message })}\n`, () => process.exit(1));
  };
  process.stdin.on("data", (chunk) => {
    if (failed) return;
    bytes += chunk.length;
    if (bytes > MAX_STDIO_BYTES) {
      writeErrorAndExit("Input exceeds size limit");
      process.stdin.destroy();
      return;
    }
    chunks.push(chunk);
  });
  process.stdin.on("end", () => {
    if (failed) return;
    try {
      const raw = Buffer.concat(chunks).toString("utf8");
      const input = JSON.parse(raw);
      const result = gradeSubmissionPure(input);
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch (err) {
      writeErrorAndExit(err instanceof Error ? err.message : String(err));
    }
  });
}

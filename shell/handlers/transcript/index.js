// Feature-edge effect handlers for cells/transcript/.
// Auto-discovered and wired into shell/wiring.gen.js by `npm run gen`.
import { env } from "../../env.js";
import { runGraderProcess } from "./grader.js";
import { loadOrCreateSignerKey, signTranscriptPayload } from "./signer.js";

// Adapter boundary: translates richer v2 cell payload <-> exact grader.js stdin/stdout contract.
export async function grade_submission(payload, meta) {
  const graderInput = {
    artifact: { quiz: { answer: payload.answer } },
    submission: { choice: payload.choice },
  };
  const graded = await runGraderProcess(graderInput);
  const feedback = graded.passed
    ? "Correct answer recorded."
    : payload.attempt >= payload.maxAttempts
      ? "Incorrect; maximum attempts reached."
      : `Incorrect; attempt ${payload.attempt} of ${payload.maxAttempts}.`;
  return {
    ok: true,
    artifactId: payload.artifactId,
    attempt: payload.attempt,
    passed: graded.passed,
    score: graded.score,
    feedback,
    meta,
  };
}

export function sign_transcript(payload, meta) {
  const keyPair = loadOrCreateSignerKey(env.eventLogEnabled ? env.dataDir : null);
  const signed = signTranscriptPayload(payload, keyPair);
  return { ok: true, ...signed, meta };
}

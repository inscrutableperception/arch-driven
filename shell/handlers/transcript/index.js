// Feature-edge effect handlers for cells/transcript/.
// Auto-discovered and wired into shell/wiring.gen.js by `npm run gen`.
import { env } from "../../env.js";
import { runGraderProcess } from "./grader.js";
import { loadOrCreateSignerKey, signTranscriptPayload } from "./signer.js";

// Server-side answer keys keyed by artifactId. Answers never traverse client input or cell state.
const ANSWER_KEYS = Object.freeze({
  "quiz-1": "a",
  q1: "a",
});

// Adapter boundary: translates v3 cell payload (no answer) <-> exact grader.js stdin/stdout contract,
// then returns a follow-up internal record_grade event for conditional signing.
export async function grade_submission(payload, meta) {
  if (!Object.hasOwn(ANSWER_KEYS, payload.artifactId)) {
    throw new Error(`Unknown artifactId: ${payload.artifactId}`);
  }
  const answer = ANSWER_KEYS[payload.artifactId];
  const graderInput = {
    artifact: { quiz: { answer } },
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
    nextEvent: {
      type: "record_grade",
      artifactId: payload.artifactId,
      attempt: payload.attempt,
      passed: graded.passed,
      score: graded.score,
    },
  };
}

export function sign_transcript(payload, meta) {
  const keyPair = loadOrCreateSignerKey(
    env.eventLogEnabled ? env.dataDir : null,
    { ephemeral: !env.eventLogEnabled && !env.isProduction },
  );
  const signed = signTranscriptPayload(payload, keyPair);
  return { ok: true, ...signed, meta };
}

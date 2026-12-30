const MAX_ATTEMPTS = 3;

export function step(state, event, _context) {
  if (event.type === "reset") {
    return {
      state: { status: "ok", attempts: 0, grade: "idle", passed: false, lastScore: 0 },
      effects: [],
    };
  }

  const prevAttempts = Number.isInteger(state?.attempts) && state.attempts >= 0 ? state.attempts : 0;
  const prevPassed = Boolean(state?.passed);
  const prevScore = typeof state?.lastScore === "number" ? state.lastScore : 0;

  if (prevAttempts >= MAX_ATTEMPTS) {
    return {
      state: {
        status: "ok",
        attempts: prevAttempts,
        grade: "max_attempts",
        passed: prevPassed,
        lastScore: prevScore,
      },
      effects: [],
    };
  }

  const attempt = Math.min(prevAttempts + 1, 100);
  const artifactId = event.artifactId ?? "quiz-1";
  const answer = event.answer ?? "a";
  const choice = event.choice ?? "x";
  const passed = choice === answer;
  const score = passed ? 1 : 0;

  const effects = [
    {
      type: "grade_submission",
      payload: { artifactId, answer, choice, attempt, maxAttempts: MAX_ATTEMPTS },
    },
  ];
  if (passed) {
    effects.push({
      type: "sign_transcript",
      payload: { artifactId, attempt, passed: true, score: 1 },
    });
  }

  return {
    state: {
      status: "ok",
      attempts: attempt,
      grade: passed ? "passed" : "failed",
      passed,
      lastScore: score,
    },
    effects,
  };
}

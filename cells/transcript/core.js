const MAX_ATTEMPTS = 3;
const VALID_GRADES = new Set(["idle", "grading", "passed", "failed", "max_attempts"]);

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

  if (event.type === "record_grade") {
    if (state?.grade !== "grading") {
      return {
        state: {
          status: "ok",
          attempts: prevAttempts,
          grade: VALID_GRADES.has(state?.grade) ? state.grade : "idle",
          passed: prevPassed,
          lastScore: prevScore,
        },
        effects: [],
      };
    }
    const attempt = Math.min(Math.max(prevAttempts, event.attempt), 100);
    const passed = event.passed === true;
    return {
      state: {
        status: "ok",
        attempts: attempt,
        grade: passed ? "passed" : "failed",
        passed,
        lastScore: event.score,
      },
      effects: passed
        ? [
          {
            type: "sign_transcript",
            payload: { artifactId: event.artifactId, attempt, passed: true, score: event.score },
          },
        ]
        : [],
    };
  }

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
  return {
    state: {
      status: "ok",
      attempts: attempt,
      grade: "grading",
      passed: prevPassed,
      lastScore: prevScore,
    },
    effects: [
      {
        type: "grade_submission",
        payload: {
          artifactId: event.artifactId,
          choice: event.choice,
          attempt,
          maxAttempts: MAX_ATTEMPTS,
        },
      },
    ],
  };
}

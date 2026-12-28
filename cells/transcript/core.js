export function step(state, event, context) {
  return { state: { status: "ok" }, effects: [ "sign_transcript" ] };
}

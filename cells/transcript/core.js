export function step(state, event, context) {
  return { state: { status: "ok" }, effects: [{ type: "sign_transcript", payload: {} }] };
}

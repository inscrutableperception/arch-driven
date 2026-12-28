// TODO: Match event.type→contract.in, state.status→contract.out.enum, effects→shell/effects.js, deps→context.deps; return plain data only (no I/O or mutation).
export function step(state, event, context) {
  return { state: { status: "ok" }, effects: [] };
}

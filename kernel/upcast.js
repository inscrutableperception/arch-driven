// Pure event-schema upcaster. Add per-unit migrations here whenever a cell bumps past v1.
export function upcast(unitId, fromVersion, event) {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    throw new Error("upcast expects a plain event object");
  }
  if (unitId === "transcript" && fromVersion === 1) {
    if (event.type === "transcript_ping" || event.type === "ping") {
      return { type: "reset" };
    }
    return { ...event };
  }
  return { ...event };
}

export function upcastTo(unitId, fromVersion, targetVersion, event, upcastFn = upcast) {
  if (!Number.isInteger(fromVersion) || fromVersion < 1) {
    throw new Error(`${unitId}: invalid fromVersion ${fromVersion}`);
  }
  if (!Number.isInteger(targetVersion) || targetVersion < 1) {
    throw new Error(`${unitId}: invalid targetVersion ${targetVersion}`);
  }
  if (fromVersion > targetVersion) {
    throw new Error(`${unitId}: cannot downcast event from v${fromVersion} to v${targetVersion}`);
  }

  let current = structuredClone(event);
  for (let v = fromVersion; v < targetVersion; v++) {
    const next = upcastFn(unitId, v, current);
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      throw new Error(`${unitId}: upcast from v${v} must return a plain event object`);
    }
    current = next;
  }
  return current;
}

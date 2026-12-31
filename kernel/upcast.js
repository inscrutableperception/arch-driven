// Pure event-schema upcaster. Register per-unit migrations in UPCASTERS[unitId][fromVersion]
// whenever an existing cell breaks its schema past v1.
const UPCASTERS = Object.freeze({
  transcript: Object.freeze({
    1: (event) => (
      event.type === "transcript_ping" || event.type === "ping"
        ? { type: "reset" }
        : { ...event }
    ),
    2: (event) => {
      const rest = { ...event };
      delete rest.answer;
      return rest;
    },
  }),
});

export function upcast(unitId, fromVersion, event) {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    throw new Error("upcast expects a plain event object");
  }
  const unitMigrations = Object.hasOwn(UPCASTERS, unitId) ? UPCASTERS[unitId] : null;
  const migrate = unitMigrations && Object.hasOwn(unitMigrations, fromVersion)
    ? unitMigrations[fromVersion]
    : null;
  return migrate ? migrate(event) : { ...event };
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

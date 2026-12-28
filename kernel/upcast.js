export function upcast(record, targetVersion, steps = {}) {
  let current = record;
  const seen = new Set();

  while ((current?.version ?? 1) < targetVersion) {
    const ver = current?.version ?? 1;
    if (seen.has(ver)) {
      throw new Error(`Upcast loop at version ${ver}`);
    }
    seen.add(ver);

    const fn = Object.hasOwn(steps, ver) ? steps[ver] : null;
    if (typeof fn !== "function") {
      throw new Error(`Missing upcast from version ${ver} to ${ver + 1}`);
    }
    current = fn(current);
  }

  return current;
}

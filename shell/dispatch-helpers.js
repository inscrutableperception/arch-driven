// Shared pure dispatch validation and follow-up event helpers for shell/runtime.js.
import { assertSchema } from "../kernel/validate.js";

export function isValidNextEvent(ev) {
  return Boolean(ev && typeof ev === "object" && !Array.isArray(ev) && typeof ev.type === "string");
}

export function extractNextEvents(outcomes) {
  const events = [];
  for (const item of outcomes) {
    if (item?.status !== "completed") continue;
    const ev = item.result?.nextEvent;
    if (isValidNextEvent(ev)) events.push(ev);
  }
  return events;
}

export function mergeOutboxResults(first, rest) {
  if (!first) return rest[0]?.outbox ?? null;
  const merged = { ...first, outcomes: [...(first.outcomes ?? [])] };
  for (const item of rest) {
    if (!item?.outbox) continue;
    merged.processed += item.outbox.processed;
    merged.completed += item.outbox.completed;
    merged.failed += item.outbox.failed;
    merged.outcomes.push(...(item.outbox.outcomes ?? []));
  }
  return merged;
}

export function validateEmittedEffects(unitId, unit, emitted, allowedEffects, effectHandlers) {
  const unitEffects = new Set(unit.effects);
  for (const ef of emitted) {
    if (!ef || typeof ef !== "object" || Array.isArray(ef) || typeof ef.type !== "string") {
      throw new Error(`Cell "${unitId}" emitted invalid effect shape; expected { type, payload }`);
    }
    if (!unitEffects.has(ef.type)) {
      throw new Error(`Cell "${unitId}" emitted undeclared effect: ${ef.type}`);
    }
    if (!allowedEffects.has(ef.type) || !Object.hasOwn(effectHandlers, ef.type)) {
      throw new Error(`Missing or undeclared effect handler: ${ef.type}`);
    }
    const payloadSchema = unit.effectSchemas?.[ef.type];
    if (payloadSchema) assertSchema(payloadSchema, ef.payload, `${unitId}.effects.${ef.type}.payload`);
  }
}

export function resolveAvailableMap(unitId, overrides, units) {
  const unit = Object.hasOwn(units, unitId) ? units[unitId] : null;
  const map = {};
  for (const dep of unit?.deps ?? []) {
    map[dep] = Object.hasOwn(overrides, dep) ? Boolean(overrides[dep]) : Object.hasOwn(units, dep);
  }
  for (const [key, val] of Object.entries(overrides)) map[key] = Boolean(val);
  return Object.freeze(map);
}

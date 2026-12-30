import { validateSchema as checkSchema } from "../kernel/validate.js";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATE_PATTERN = "^\\d{4}-\\d{2}-\\d{2}$";
const ID_PATTERN = "^[a-z][a-z0-9-]*$";
const EFFECT_PATTERN = "^[a-z][a-z0-9_]*$";

export function isValidIsoDate(str) {
  if (typeof str !== "string" || !ISO_DATE_RE.test(str)) return false;
  const parsed = new Date(`${str}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === str;
}

function contractSchema(expectedId) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["id", "version", "in", "out", "effects", "deps"],
    properties: {
      id: { type: "string", pattern: ID_PATTERN, enum: [expectedId] },
      version: { type: "integer", minimum: 1 },
      in: { type: "object" },
      out: { type: "object" },
      effects: { type: "array", items: { type: "string", pattern: EFFECT_PATTERN } },
      effectSchemas: {
        type: "object",
        additionalProperties: { type: "object" },
      },
      deps: { type: "array", items: { type: "string", pattern: ID_PATTERN } },
      degradedWhenAbsent: {
        type: "object",
        additionalProperties: { type: "string", minLength: 1 },
      },
      routes: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["method", "path", "eventType"],
          properties: {
            method: { type: "string", enum: ["GET", "POST", "PUT", "DELETE"] },
            path: { type: "string", pattern: "^/[a-zA-Z0-9/_:-]*$" },
            eventType: { type: "string", minLength: 1 },
          },
        },
      },
      nav: {
        type: "object",
        additionalProperties: false,
        required: ["group", "order", "label"],
        properties: {
          group: { type: "string", minLength: 1 },
          order: { type: "number" },
          label: { type: "string", minLength: 1 },
        },
      },
      deprecated: {
        type: "object",
        additionalProperties: false,
        required: ["date", "reason"],
        properties: {
          date: { type: "string", pattern: ISO_DATE_PATTERN },
          disableDate: { type: "string", pattern: ISO_DATE_PATTERN },
          reason: { type: "string", minLength: 1 },
          replacement: { type: "string", pattern: ID_PATTERN },
        },
      },
    },
  };
}

export function validateSchema(schema, value, where, fail, code = "G2_CONTRACT_SCHEMA") {
  const errors = checkSchema(schema, value, where);
  for (const msg of errors) fail(2, msg, code);
  return errors.length === 0;
}

export function validateContract(doc, relPath, expectedId, fail) {
  return validateSchema(contractSchema(expectedId), doc, relPath, fail, "G2_CONTRACT_SCHEMA");
}

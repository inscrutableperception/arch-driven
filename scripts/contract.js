import { validateSchema as checkSchema } from "../kernel/validate.js";

const ID_PATTERN = "^[a-z][a-z0-9-]*$";
const EFFECT_PATTERN = "^[a-z][a-z0-9_]*$";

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
      deps: { type: "array", items: { type: "string", pattern: ID_PATTERN } },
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
    },
  };
}

export function validateSchema(schema, value, where, fail) {
  const errors = checkSchema(schema, value, where);
  for (const msg of errors) fail(2, msg);
  return errors.length === 0;
}

export function validateContract(doc, relPath, expectedId, fail) {
  return validateSchema(contractSchema(expectedId), doc, relPath, fail);
}

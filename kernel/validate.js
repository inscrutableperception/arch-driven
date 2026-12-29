export function validateSchema(schema, value, where = "value") {
  if (!schema || typeof schema !== "object") return [];
  const errs = [];
  if ("const" in schema && value !== schema.const) {
    errs.push(`${where}: expected const ${JSON.stringify(schema.const)}`);
    return errs;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errs.push(`${where}: value ${JSON.stringify(value)} not in enum`);
    return errs;
  }
  if (schema.type === "integer" && !Number.isInteger(value)) errs.push(`${where}: expected integer`);
  else if (schema.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
    errs.push(`${where}: expected number`);
  } else if (schema.type === "string" && typeof value !== "string") errs.push(`${where}: expected string`);
  else if (schema.type === "boolean" && typeof value !== "boolean") errs.push(`${where}: expected boolean`);
  else if (schema.type === "array") {
    if (!Array.isArray(value)) return [`${where}: expected array`];
    value.forEach((v, i) => errs.push(...validateSchema(schema.items, v, `${where}[${i}]`)));
  } else if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [`${where}: expected object`];
    for (const k of schema.required ?? []) {
      if (!(k in value)) errs.push(`${where}: missing key "${k}"`);
    }
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (k in props) errs.push(...validateSchema(props[k], v, `${where}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${where}: unexpected key "${k}"`);
    }
  }
  if (typeof value === "number" && typeof schema.minimum === "number" && value < schema.minimum) {
    errs.push(`${where}: expected >= ${schema.minimum}`);
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errs.push(`${where}: expected length >= ${schema.minLength}`);
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
      errs.push(`${where}: failed pattern ${schema.pattern}`);
    }
  }
  return errs;
}

export function assertSchema(schema, value, where) {
  const errs = validateSchema(schema, value, where);
  if (errs.length > 0) throw new Error(errs.join("; "));
  return value;
}

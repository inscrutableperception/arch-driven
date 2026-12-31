const MAX_PATTERN_CACHE = 256;
const MAX_PATTERN_LENGTH = 512;
const patternCache = new Map();

// Detects catastrophic backtracking shapes: nested quantifiers across arbitrarily nested groups
// (e.g. (a+)+, ((a+))+$) and quantified alternations with duplicate/overlapping branches (e.g. (a|a)+$).
function hasQuantifierAt(pattern, index) {
  const ch = pattern[index];
  if (ch === "+" || ch === "*") return true;
  if (ch !== "{") return false;
  let j = index + 1;
  while (j < pattern.length && /[0-9,]/.test(pattern[j])) j++;
  return j > index + 1 && pattern[j] === "}";
}

function hasDuplicateAlternation(groupBody) {
  if (!groupBody.includes("|")) return false;
  const parts = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < groupBody.length; i++) {
    const ch = groupBody[i];
    if (ch === "\\") { i++; continue; }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (!inClass && ch === "(") depth++;
    else if (!inClass && ch === ")") depth = Math.max(0, depth - 1);
    else if (!inClass && depth === 0 && ch === "|") {
      parts.push(groupBody.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(groupBody.slice(start));
  const seen = new Set();
  for (const part of parts) {
    if (part.length > 0 && seen.has(part)) return true;
    seen.add(part);
  }
  return false;
}

function hasUnsafeQuantifier(pattern) {
  const stack = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") { i++; continue; }
    if (ch === "[") { inClass = true; continue; }
    if (ch === "]") { inClass = false; continue; }
    if (inClass) continue;
    if (ch === "(") {
      stack.push({ start: i + 1, hasQuant: false });
      continue;
    }
    if (ch === ")" && stack.length > 0) {
      const top = stack.pop();
      const quantified = hasQuantifierAt(pattern, i + 1);
      const body = pattern.slice(top.start, i);
      if (quantified && (top.hasQuant || hasDuplicateAlternation(body))) return true;
      if (stack.length > 0 && (top.hasQuant || quantified)) {
        stack[stack.length - 1].hasQuant = true;
      }
      continue;
    }
    if (stack.length > 0 && hasQuantifierAt(pattern, i)) {
      stack[stack.length - 1].hasQuant = true;
    }
  }
  return false;
}

export function checkSafePattern(pattern) {
  if (typeof pattern !== "string") return { ok: false, error: "pattern must be a string" };
  if (pattern.length > MAX_PATTERN_LENGTH) {
    return { ok: false, error: `pattern exceeds max length ${MAX_PATTERN_LENGTH}` };
  }
  if (hasUnsafeQuantifier(pattern)) {
    return { ok: false, error: `unsafe regex pattern (nested quantifiers risk ReDoS): ${pattern}` };
  }
  const cached = patternCache.get(pattern);
  if (cached) return { ok: true, regex: cached };
  try {
    const regex = new RegExp(pattern);
    if (patternCache.size >= MAX_PATTERN_CACHE) {
      const oldest = patternCache.keys().next().value;
      patternCache.delete(oldest);
    }
    patternCache.set(pattern, regex);
    return { ok: true, regex };
  } catch (err) {
    return { ok: false, error: `invalid regex pattern ${JSON.stringify(pattern)}: ${err.message}` };
  }
}

export function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) {
    deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

export function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined || typeof item === "function" || typeof item === "symbol" ? "null" : canonicalJson(item))).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined && typeof value[k] !== "function" && typeof value[k] !== "symbol")
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function validateSchema(schema, value, where = "value") {
  if (!schema || typeof schema !== "object") return [];
  const errs = [];

  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((branch) => validateSchema(branch, value, where).length === 0).length;
    if (matches !== 1) {
      errs.push(`${where}: expected exactly 1 oneOf branch match (matched ${matches})`);
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.filter((branch) => validateSchema(branch, value, where).length === 0).length;
    if (matches < 1) {
      errs.push(`${where}: expected at least 1 anyOf branch match`);
    }
  }

  if ("const" in schema && value !== schema.const) {
    errs.push(`${where}: expected const ${JSON.stringify(schema.const)}`);
    return errs;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errs.push(`${where}: value ${JSON.stringify(value)} not in enum`);
    return errs;
  }

  if (schema.type === "null" && value !== null) errs.push(`${where}: expected null`);
  else if (schema.type === "integer" && !Number.isInteger(value)) errs.push(`${where}: expected integer`);
  else if (schema.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
    errs.push(`${where}: expected number`);
  } else if (schema.type === "string" && typeof value !== "string") errs.push(`${where}: expected string`);
  else if (schema.type === "boolean" && typeof value !== "boolean") errs.push(`${where}: expected boolean`);
  else if (schema.type === "array") {
    if (!Array.isArray(value)) {
      errs.push(`${where}: expected array`);
      return errs;
    }
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errs.push(`${where}: expected array length >= ${schema.minItems}`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errs.push(`${where}: expected array length <= ${schema.maxItems}`);
    }
    if (schema.uniqueItems === true) {
      const seen = new Set();
      for (const item of value) {
        const key = canonicalJson(item);
        if (seen.has(key)) {
          errs.push(`${where}: expected unique array items`);
          break;
        }
        seen.add(key);
      }
    }
    value.forEach((v, i) => errs.push(...validateSchema(schema.items, v, `${where}[${i}]`)));
  } else if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      errs.push(`${where}: expected object`);
      return errs;
    }
    for (const k of schema.required ?? []) {
      if (!Object.hasOwn(value, k)) errs.push(`${where}: missing key "${k}"`);
    }
    const props = schema.properties ?? {};
    const extraSchema =
      schema.additionalProperties && typeof schema.additionalProperties === "object"
        ? schema.additionalProperties
        : null;
    for (const [k, v] of Object.entries(value)) {
      if (Object.hasOwn(props, k)) {
        errs.push(...validateSchema(props[k], v, `${where}.${k}`));
      } else if (schema.additionalProperties === false) {
        errs.push(`${where}: unexpected key "${k}"`);
      } else if (extraSchema) {
        errs.push(...validateSchema(extraSchema, v, `${where}.${k}`));
      }
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errs.push(`${where}: expected >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errs.push(`${where}: expected <= ${schema.maximum}`);
    }
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errs.push(`${where}: expected length >= ${schema.minLength}`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errs.push(`${where}: expected length <= ${schema.maxLength}`);
    }
    if (typeof schema.pattern === "string") {
      const checked = checkSafePattern(schema.pattern);
      if (!checked.ok) errs.push(`${where}: ${checked.error}`);
      else if (!checked.regex.test(value)) errs.push(`${where}: failed pattern ${schema.pattern}`);
    }
  }
  return errs;
}

export function assertSchema(schema, value, where) {
  const errs = validateSchema(schema, value, where);
  if (errs.length > 0) throw new Error(errs.join("; "));
  return value;
}

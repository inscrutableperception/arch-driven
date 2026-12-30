// Zero-dependency ECMAScript-aware tokenizer and lightweight static analysis helpers for Gates 1 & 4.

const KEYWORDS = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger",
  "default", "delete", "do", "else", "enum", "export", "extends", "false",
  "finally", "for", "function", "if", "import", "in", "instanceof", "let",
  "new", "null", "of", "return", "super", "switch", "this", "throw", "true",
  "try", "typeof", "var", "void", "while", "with", "yield", "async", "from", "as",
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "throw", "case", "in", "of", "instanceof", "typeof",
  "void", "delete", "new", "do", "else", "await", "yield",
]);

const REGEX_PRECEDING_PUNCT = new Set([
  "(", "[", "{", ",", ";", ":", "?", "=", "==", "===", "!=", "!==",
  "<", "<=", ">", ">=", "+", "-", "*", "/", "%", "**", "&", "|", "^",
  "!", "~", "&&", "||", "??", "+=", "-=", "*=", "/=", "%=", "&=", "|=",
  "^=", "&&=", "||=", "??=", "=>", "...", "<<", ">>", ">>>",
]);

const MULTI_CHAR_PUNCT = [
  "===", "!==", ">>>", "...", "&&=", "||=", "??=",
  "==", "!=", "<=", ">=", "&&", "||", "??", "=>",
  "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=",
  "**", "<<", ">>", "?.",
];

const isIdentStart = (ch) => /[A-Za-z_$]/.test(ch);
const isIdentPart = (ch) => /[A-Za-z0-9_$]/.test(ch);
const isDigit = (ch) => /[0-9]/.test(ch);

function canStartRegex(prev) {
  if (!prev) return true;
  if (prev.kind === "keyword") return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  if (prev.kind === "punct") return REGEX_PRECEDING_PUNCT.has(prev.value);
  return false;
}

function readString(src, start, quote) {
  let i = start + 1;
  let value = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      const next = src[i + 1] ?? "";
      if (next === "n") value += "\n";
      else if (next === "r") value += "\r";
      else if (next === "t") value += "\t";
      else if (next === "u" && src[i + 2] === "{") {
        const endBrace = src.indexOf("}", i + 3);
        if (endBrace !== -1) {
          const cp = parseInt(src.slice(i + 3, endBrace), 16);
          if (Number.isFinite(cp)) value += String.fromCodePoint(cp);
          i = endBrace + 1;
          continue;
        }
        value += next;
      } else if (next === "u" && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
        value += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16));
        i += 6;
        continue;
      } else if (next === "x" && /^[0-9a-fA-F]{2}$/.test(src.slice(i + 2, i + 4))) {
        value += String.fromCharCode(parseInt(src.slice(i + 2, i + 4), 16));
        i += 4;
        continue;
      } else {
        value += next;
      }
      i += 2;
      continue;
    }
    if (ch === quote) {
      return { value, raw: src.slice(start, i + 1), end: i + 1 };
    }
    value += ch;
    i++;
  }
  return { value, raw: src.slice(start), end: src.length };
}

function readRegex(src, start) {
  let i = start + 1;
  let inClass = false;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      i++;
      while (i < src.length && /[a-z]/i.test(src[i])) i++;
      return { raw: src.slice(start, i), end: i };
    } else if (ch === "\n" || ch === "\r") {
      break;
    }
    i++;
  }
  return { raw: src.slice(start, start + 1), end: start + 1 };
}

export function tokenize(src) {
  const tokens = [];
  const templateBraceDepths = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const advance = (count) => {
    for (let k = 0; k < count; k++) {
      if (src[i + k] === "\n") {
        line++;
        col = 1;
      } else {
        col++;
      }
    }
    i += count;
  };

  function readTemplateChunk(startIdx, startLine, startCol, isHead) {
    let pos = startIdx;
    let value = "";
    while (pos < src.length) {
      const ch = src[pos];
      if (ch === "\\") {
        value += src[pos + 1] ?? "";
        pos += 2;
        continue;
      }
      if (ch === "`") {
        tokens.push({
          kind: "template",
          value,
          raw: src.slice(startIdx - (isHead ? 1 : 0), pos + 1),
          line: startLine,
          col: startCol,
          start: startIdx - (isHead ? 1 : 0),
          end: pos + 1,
        });
        advance(pos + 1 - i);
        return;
      }
      if (ch === "$" && src[pos + 1] === "{") {
        tokens.push({
          kind: "template",
          value,
          raw: src.slice(startIdx - (isHead ? 1 : 0), pos + 2),
          line: startLine,
          col: startCol,
          start: startIdx - (isHead ? 1 : 0),
          end: pos + 2,
          opensExpr: true,
        });
        advance(pos + 2 - i);
        templateBraceDepths.push(0);
        return;
      }
      value += ch;
      pos++;
    }
    advance(src.length - i);
  }

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      advance(1);
      continue;
    }

    if (ch === "/" && next === "/") {
      const nl = src.indexOf("\n", i + 2);
      advance(nl === -1 ? src.length - i : nl - i);
      continue;
    }

    if (ch === "/" && next === "*") {
      const close = src.indexOf("*/", i + 2);
      advance(close === -1 ? src.length - i : close + 2 - i);
      continue;
    }

    const start = i;
    const startLine = line;
    const startCol = col;

    if (ch === "'" || ch === '"') {
      const str = readString(src, i, ch);
      tokens.push({ kind: "string", value: str.value, raw: str.raw, line: startLine, col: startCol, start, end: str.end });
      advance(str.end - i);
      continue;
    }

    if (ch === "`") {
      readTemplateChunk(i + 1, startLine, startCol, true);
      continue;
    }

    if (ch === "/" && canStartRegex(tokens[tokens.length - 1])) {
      const re = readRegex(src, i);
      tokens.push({ kind: "regex", value: re.raw, raw: re.raw, line: startLine, col: startCol, start, end: re.end });
      advance(re.end - i);
      continue;
    }

    if (ch === "{" && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1]++;
    } else if (ch === "}" && templateBraceDepths.length > 0) {
      const top = templateBraceDepths[templateBraceDepths.length - 1];
      if (top === 0) {
        templateBraceDepths.pop();
        tokens.push({ kind: "punct", value: "}", raw: "}", line: startLine, col: startCol, start, end: i + 1, closesTemplateExpr: true });
        advance(1);
        readTemplateChunk(i, line, col, false);
        continue;
      }
      templateBraceDepths[templateBraceDepths.length - 1]--;
    }

    if (isDigit(ch)) {
      let end = i + 1;
      while (end < src.length && /[0-9a-fA-FxXoObBn._]/.test(src[end])) end++;
      const raw = src.slice(start, end);
      tokens.push({ kind: "number", value: raw, raw, line: startLine, col: startCol, start, end });
      advance(end - i);
      continue;
    }

    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < src.length && isIdentPart(src[end])) end++;
      const value = src.slice(start, end);
      const kind = KEYWORDS.has(value) ? "keyword" : "ident";
      tokens.push({ kind, value, raw: value, line: startLine, col: startCol, start, end });
      advance(end - i);
      continue;
    }

    const multi = MULTI_CHAR_PUNCT.find((op) => src.startsWith(op, i));
    const op = multi ?? ch;
    tokens.push({ kind: "punct", value: op, raw: op, line: startLine, col: startCol, start, end: i + op.length });
    advance(op.length);
  }

  return tokens;
}

export function extractImports(tokens) {
  const staticSpecs = [];
  const dynamicSpecs = [];
  const dynamicComputed = [];
  const importBindings = []; // { spec, kind: 'named'|'default'|'namespace', imported, local }
  const reExportBindings = []; // { spec, kind: 'named'|'namespace', imported, exported }

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];

    // Dynamic import(...)
    if (tok.kind === "keyword" && tok.value === "import" && tokens[i + 1]?.value === "(") {
      const arg = tokens[i + 2];
      const close = tokens[i + 3];
      if (arg?.kind === "string" && (close?.value === ")" || close?.value === ",")) {
        dynamicSpecs.push({ spec: arg.value, line: tok.line });
      } else {
        dynamicComputed.push({ line: tok.line });
      }
      continue;
    }

    // Static import / export ... from "spec"
    if (tok.kind === "keyword" && (tok.value === "import" || tok.value === "export")) {
      // Side-effect import "spec"
      if (tok.value === "import" && tokens[i + 1]?.kind === "string") {
        staticSpecs.push({ spec: tokens[i + 1].value, line: tok.line });
        continue;
      }
      let j = i + 1;
      const clause = [];
      while (j < tokens.length && !(tokens[j].kind === "punct" && tokens[j].value === ";")) {
        if (tokens[j].kind === "keyword" && tokens[j].value === "from" && tokens[j + 1]?.kind === "string") {
          const spec = tokens[j + 1].value;
          staticSpecs.push({ spec, line: tok.line });
          if (tok.value === "import") {
            let k = 0;
            while (k < clause.length) {
              const c = clause[k];
              if (c.kind === "punct" && c.value === "*" && clause[k + 1]?.value === "as" && clause[k + 2]?.kind === "ident") {
                importBindings.push({ spec, kind: "namespace", imported: "*", local: clause[k + 2].value });
                k += 3;
              } else if (c.kind === "punct" && c.value === "{") {
                k++;
                while (k < clause.length && clause[k].value !== "}") {
                  if (clause[k].kind === "ident") {
                    const imported = clause[k].value;
                    if (clause[k + 1]?.value === "as" && clause[k + 2]?.kind === "ident") {
                      importBindings.push({ spec, kind: "named", imported, local: clause[k + 2].value });
                      k += 3;
                    } else {
                      importBindings.push({ spec, kind: "named", imported, local: imported });
                      k += 1;
                    }
                  } else {
                    k++;
                  }
                }
                k++;
              } else if (c.kind === "ident") {
                importBindings.push({ spec, kind: "default", imported: "default", local: c.value });
                k++;
              } else {
                k++;
              }
            }
          } else {
            let k = 0;
            while (k < clause.length) {
              const c = clause[k];
              if (c.kind === "punct" && c.value === "*") {
                const exported = clause[k + 1]?.value === "as" && clause[k + 2]?.kind === "ident"
                  ? clause[k + 2].value
                  : "*";
                reExportBindings.push({ spec, kind: "namespace", imported: "*", exported });
                k += exported === "*" ? 1 : 3;
              } else if (c.kind === "punct" && c.value === "{") {
                k++;
                while (k < clause.length && clause[k].value !== "}") {
                  if (clause[k].kind === "ident") {
                    const imported = clause[k].value;
                    if (clause[k + 1]?.value === "as" && clause[k + 2]?.kind === "ident") {
                      reExportBindings.push({ spec, kind: "named", imported, exported: clause[k + 2].value });
                      k += 3;
                    } else {
                      reExportBindings.push({ spec, kind: "named", imported, exported: imported });
                      k += 1;
                    }
                  } else {
                    k++;
                  }
                }
                k++;
              } else {
                k++;
              }
            }
          }
          i = j + 1;
          break;
        }
        // Stop scanning if we hit an unrelated statement body for `export function/const/...`.
        if (tok.value === "export" && (clause.length === 0) &&
            (tokens[j].kind === "keyword" && ["function", "async", "const", "let", "var", "class", "default"].includes(tokens[j].value))) {
          break;
        }
        clause.push(tokens[j]);
        j++;
      }
    }
  }

  return { staticSpecs, dynamicSpecs, dynamicComputed, importBindings, reExportBindings };
}

function collectPatternBindings(tokens, startIdx, stopAtValues, out) {
  let i = startIdx;
  let depth = 0;
  let expectBinding = true;
  while (i < tokens.length) {
    const t = tokens[i];
    if (depth === 0 && stopAtValues.has(t.value)) return i;
    if (t.kind === "punct" && (t.value === "{" || t.value === "[")) {
      depth++;
      expectBinding = true;
      i++;
      continue;
    }
    if (t.kind === "punct" && (t.value === "}" || t.value === "]")) {
      depth--;
      expectBinding = false;
      i++;
      continue;
    }
    if (t.kind === "punct" && t.value === "(") {
      let pDepth = 1;
      i++;
      while (i < tokens.length && pDepth > 0) {
        if (tokens[i].value === "(") pDepth++;
        else if (tokens[i].value === ")") pDepth--;
        i++;
      }
      continue;
    }
    if (t.kind === "punct" && t.value === ",") {
      expectBinding = true;
      i++;
      continue;
    }
    if (t.kind === "punct" && t.value === ":") {
      // In `{ prop: local }`, `local` is the binding, not `prop`.
      expectBinding = true;
      i++;
      continue;
    }
    if (t.kind === "punct" && t.value === "=") {
      // Skip default value expression until next `,` or closing delimiter at current depth.
      i++;
      let d = 0;
      while (i < tokens.length) {
        const cur = tokens[i];
        if (d === 0 && (cur.value === "," || cur.value === "}" || cur.value === "]" || (depth === 0 && stopAtValues.has(cur.value)))) {
          break;
        }
        if (cur.value === "(" || cur.value === "[" || cur.value === "{") d++;
        else if (cur.value === ")" || cur.value === "]" || cur.value === "}") d--;
        i++;
      }
      expectBinding = false;
      continue;
    }
    if (expectBinding && t.kind === "ident") {
      // Look ahead: if followed by `:` inside `{ ... }`, it's a property key, not the local binding.
      if (tokens[i + 1]?.value === ":") {
        i += 2;
        continue;
      }
      out.add(t.value);
      expectBinding = false;
    }
    i++;
  }
  return i;
}

export function collectDeclaredIdentifiers(tokens, importBindings = []) {
  const declared = new Set();
  for (const b of importBindings) declared.add(b.local);

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];

    if (t.kind === "keyword" && ["const", "let", "var"].includes(t.value)) {
      let j = i + 1;
      while (j < tokens.length) {
        const nextIdx = collectPatternBindings(tokens, j, new Set(["=", ";", "in", "of"]), declared);
        if (tokens[nextIdx]?.value === "=") {
          j = nextIdx + 1;
          let d = 0;
          while (j < tokens.length) {
            const cur = tokens[j];
            if (d === 0 && (cur.value === "," || cur.value === ";")) break;
            if (cur.value === "(" || cur.value === "[" || cur.value === "{") d++;
            else if (cur.value === ")" || cur.value === "]" || cur.value === "}") d--;
            j++;
          }
          if (tokens[j]?.value === ",") {
            j++;
            continue;
          }
        }
        break;
      }
      continue;
    }

    if (t.kind === "keyword" && (t.value === "function" || t.value === "class")) {
      let j = i + 1;
      if (tokens[j]?.value === "*") j++;
      if (tokens[j]?.kind === "ident") {
        declared.add(tokens[j].value);
        j++;
      }
      if (t.value === "function" && tokens[j]?.value === "(") {
        collectPatternBindings(tokens, j + 1, new Set([")"]), declared);
      }
      continue;
    }

    if (t.kind === "keyword" && t.value === "catch" && tokens[i + 1]?.value === "(") {
      collectPatternBindings(tokens, i + 2, new Set([")"]), declared);
      continue;
    }

    // Arrow function parameters: `ident =>` or `(...) =>`
    if (t.kind === "punct" && t.value === "=>") {
      if (tokens[i - 1]?.kind === "ident") {
        declared.add(tokens[i - 1].value);
      } else if (tokens[i - 1]?.value === ")") {
        let d = 1;
        let k = i - 2;
        while (k >= 0 && d > 0) {
          if (tokens[k].value === ")") d++;
          else if (tokens[k].value === "(") d--;
          k--;
        }
        if (d === 0) collectPatternBindings(tokens, k + 2, new Set([")"]), declared);
      }
    }

    // Object method shorthand parameters: `foo(a, b) {`
    if (t.kind === "ident" && tokens[i + 1]?.value === "(" && tokens[i - 1]?.value !== "if" &&
        tokens[i - 1]?.value !== "while" && tokens[i - 1]?.value !== "for" &&
        tokens[i - 1]?.value !== "switch" && tokens[i - 1]?.value !== "catch") {
      let d = 1;
      let k = i + 2;
      while (k < tokens.length && d > 0) {
        if (tokens[k].value === "(") d++;
        else if (tokens[k].value === ")") d--;
        k++;
      }
      if (tokens[k]?.value === "{") {
        collectPatternBindings(tokens, i + 2, new Set([")"]), declared);
      }
    }
  }

  return declared;
}

export function analyzePureTokens(tokens) {
  const imports = extractImports(tokens);
  const declared = collectDeclaredIdentifiers(tokens, imports.importBindings);
  const freeGlobals = [];
  const memberAccesses = []; // { object, prop, line }

  // Track brace kinds so we know when `ident:` is an object property key vs ternary/label.
  const braceStack = []; // "object" | "block" | "export"
  const ternaryDepth = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    if (t.kind === "punct" && t.value === "{") {
      if (prev?.kind === "keyword" && (prev.value === "import" || prev.value === "export")) {
        braceStack.push("export");
      } else if (
        !prev ||
        prev.kind === "keyword" && ["return", "throw", "case", "yield", "await"].includes(prev.value) ||
        prev.kind === "punct" && ["=", "(", "[", ",", ":", "?", "=>", "&&", "||", "??", "==", "===", "!=", "!=="].includes(prev.value)
      ) {
        braceStack.push("object");
      } else {
        braceStack.push("block");
      }
      continue;
    }
    if (t.kind === "punct" && t.value === "}") {
      braceStack.pop();
      continue;
    }
    if (t.kind === "punct" && t.value === "?") {
      ternaryDepth.push(braceStack.length);
      continue;
    }
    if (t.kind === "punct" && t.value === ":" && ternaryDepth[ternaryDepth.length - 1] === braceStack.length) {
      ternaryDepth.pop();
      continue;
    }

    if (t.kind !== "ident") continue;

    // Record dot and bracket member accesses: `obj.prop` or `obj["prop"]`.
    if (next?.kind === "punct" && (next.value === "." || next.value === "?.")) {
      const propTok = tokens[i + 2];
      if (propTok?.kind === "ident" || propTok?.kind === "keyword") {
        memberAccesses.push({ object: t.value, prop: propTok.value, line: t.line });
      }
    } else if (next?.kind === "punct" && next.value === "[" && tokens[i + 2]?.kind === "string" && tokens[i + 3]?.value === "]") {
      memberAccesses.push({ object: t.value, prop: tokens[i + 2].value, line: t.line });
    }

    // Ignore identifiers in import/export specifiers or braces.
    const topBrace = braceStack[braceStack.length - 1];
    if (topBrace === "export") continue;
    // Ignore property names after `.` or `?.`.
    if (prev?.kind === "punct" && (prev.value === "." || prev.value === "?.")) continue;
    // Ignore object literal property keys `{ foo: bar }`.
    if (topBrace === "object" && next?.kind === "punct" && next.value === ":" && ternaryDepth[ternaryDepth.length - 1] !== braceStack.length) {
      continue;
    }
    // Ignore shorthand object property keys when they're destructured? No—in `{ foo }` at expression position `foo` IS referenced!
    if (declared.has(t.value)) continue;

    freeGlobals.push({ name: t.value, line: t.line });
  }

  return { imports, declared, freeGlobals, memberAccesses };
}

export function extractExportedHandlers(src) {
  const isHandlerName = (name) => /^[a-z][a-z0-9_]*$/.test(name);
  const handled = new Set();
  for (const name of extractExports(src)) {
    if (isHandlerName(name)) handled.add(name);
  }
  return handled;
}

export function findProcessEnvReads(src) {
  const tokens = tokenize(src);
  const { memberAccesses } = analyzePureTokens(tokens);
  return memberAccesses.filter((m) => m.object === "process" && m.prop === "env");
}

export function countCodeBranches(src) {
  const tokens = tokenize(src);
  let count = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "keyword" && ["if", "for", "while", "case", "catch"].includes(t.value)) count++;
    else if (t.kind === "punct" && ["??", "?", "&&", "||"].includes(t.value)) count++;
  }
  return count;
}

export function countCodeLines(src) {
  const tokens = tokenize(src);
  const lines = new Set();
  for (const t of tokens) lines.add(t.line);
  return lines.size;
}

export function extractExports(src) {
  const tokens = tokenize(src);
  const names = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== "keyword" || t.value !== "export") continue;
    const next = tokens[i + 1];
    if (!next) continue;
    if (next.kind === "keyword" && next.value === "async" && tokens[i + 2]?.value === "function" && tokens[i + 3]?.kind === "ident") {
      names.add(tokens[i + 3].value);
    } else if (next.kind === "keyword" && (next.value === "function" || next.value === "class") && tokens[i + 2]?.kind === "ident") {
      names.add(tokens[i + 2].value);
    } else if (next.kind === "keyword" && ["const", "let", "var"].includes(next.value) && tokens[i + 2]?.kind === "ident") {
      names.add(tokens[i + 2].value);
    } else if (next.kind === "punct" && next.value === "{") {
      let j = i + 2;
      while (j < tokens.length && tokens[j].value !== "}") {
        if (tokens[j].kind === "ident") {
          if (tokens[j + 1]?.value === "as" && tokens[j + 2]?.kind === "ident") {
            names.add(tokens[j + 2].value);
            j += 3;
          } else {
            names.add(tokens[j].value);
            j++;
          }
        } else {
          j++;
        }
      }
    }
  }
  return names;
}

const ASSIGN_OPS = new Set(["=", "+=", "-=", "*=", "/=", "??=", "||=", "&&="]);
const MONKEYPATCH_ROOTS = new Set(["globalThis", "Date", "Math", "fetch", "global"]);

export function findTestMocks(src) {
  const tokens = tokenize(src);
  const hits = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const next = tokens[i + 1];
    const prop = tokens[i + 2];

    const prev = tokens[i - 1];
    const isMemberProp = prev?.value === "." || prev?.value === "?.";
    if (!isMemberProp && t.kind === "ident" && t.value === "t" && next?.value === "." && prop?.value === "mock") {
      hits.push({ label: "t.mock", line: t.line });
      continue;
    }
    if (!isMemberProp && t.kind === "ident" && t.value === "mock" && next?.value === "." &&
        ["fn", "method", "module", "timers", "getter", "property"].includes(prop?.value)) {
      hits.push({ label: `mock.${prop.value}`, line: t.line });
      continue;
    }
    if (t.kind === "ident" && ["sinon", "jest", "vi"].includes(t.value) && next?.value === "." &&
        ["fn", "spy", "stub", "mock", "spyOn"].includes(prop?.value)) {
      hits.push({ label: `${t.value}.${prop.value}`, line: t.line });
      continue;
    }
    if (t.kind === "ident" && t.value === "Object" && next?.value === "." && prop?.value === "defineProperty" &&
        tokens[i + 3]?.value === "(" && MONKEYPATCH_ROOTS.has(tokens[i + 4]?.value)) {
      hits.push({ label: `Object.defineProperty(${tokens[i + 4].value}, ...)`, line: t.line });
      continue;
    }
    // Direct assignment to globalThis.foo = ..., Date.now = ..., Math.random = ..., fetch = ...
    if (t.kind === "ident" && MONKEYPATCH_ROOTS.has(t.value)) {
      if (next?.value === "." && prop?.kind === "ident" && ASSIGN_OPS.has(tokens[i + 3]?.value)) {
        hits.push({ label: `${t.value}.${prop.value} assignment`, line: t.line });
      } else if (t.value === "fetch" && ASSIGN_OPS.has(next?.value)) {
        hits.push({ label: "fetch assignment", line: t.line });
      }
    }
    // Direct mutation of process.env.X = ... inside tests
    if (t.kind === "ident" && t.value === "process" && next?.value === "." && prop?.value === "env" &&
        tokens[i + 3]?.value === "." && tokens[i + 4]?.kind === "ident" && ASSIGN_OPS.has(tokens[i + 5]?.value)) {
      hits.push({ label: `process.env.${tokens[i + 4].value} assignment`, line: t.line });
    }
  }
  return hits;
}


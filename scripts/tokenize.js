// Zero-dependency ECMAScript-aware tokenizer and lightweight static analysis helpers for Gates 1 & 4.
import { analyzeLexicalPurity } from "./tokenize-scope.js";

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

const isIdentStart = (ch) => /[A-Za-z_$]/.test(ch);
const isIdentPart = (ch) => /[A-Za-z0-9_$]/.test(ch);
const isDigit = (ch) => /[0-9]/.test(ch);
const isLineTerminator = (ch) => ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";

const MULTI_CHAR_PUNCT = [
  "===", "!==", ">>>", "...", "&&=", "||=", "??=",
  "==", "!=", "<=", ">=", "&&", "||", "??", "=>",
  "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=",
  "**", "<<", ">>", "?.",
];

function canStartRegex(tokens) {
  const prev = tokens[tokens.length - 1];
  if (!prev) return true;
  if (prev.kind === "punct" && prev.value === "}") {
    // Statement block close `}` allows regex; object literal close usually divides.
    return Boolean(prev.allowsRegexAfter);
  }
  if (prev.kind === "punct" && prev.value === ")") {
    return Boolean(prev.allowsRegexAfter);
  }
  if (prev.kind === "keyword") {
    const beforePrev = tokens[tokens.length - 2];
    // Property names like `obj.in / 2` are NOT operators!
    if (beforePrev?.kind === "punct" && (beforePrev.value === "." || beforePrev.value === "?.")) {
      return false;
    }
    return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  }
  if (prev.kind === "punct") return REGEX_PRECEDING_PUNCT.has(prev.value);
  return false;
}

function decodeIdentEscape(src, pos) {
  if (src[pos] !== "\\" || src[pos + 1] !== "u") return null;
  if (src[pos + 2] === "{") {
    const close = src.indexOf("}", pos + 3);
    if (close !== -1) {
      const cp = parseInt(src.slice(pos + 3, close), 16);
      if (Number.isFinite(cp)) return { ch: String.fromCodePoint(cp), end: close + 1 };
    }
  } else if (/^[0-9a-fA-F]{4}$/.test(src.slice(pos + 2, pos + 6))) {
    return { ch: String.fromCharCode(parseInt(src.slice(pos + 2, pos + 6), 16)), end: pos + 6 };
  }
  return null;
}

function readString(src, start, quote) {
  let i = start + 1;
  let value = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      const next = src[i + 1] ?? "";
      const uEsc = decodeIdentEscape(src, i);
      if (uEsc) {
        value += uEsc.ch;
        i = uEsc.end;
        continue;
      }
      if (next === "n") value += "\n";
      else if (next === "r") value += "\r";
      else if (next === "t") value += "\t";
      else if (next === "x" && /^[0-9a-fA-F]{2}$/.test(src.slice(i + 2, i + 4))) {
        value += String.fromCharCode(parseInt(src.slice(i + 2, i + 4), 16));
        i += 4;
        continue;
      } else {
        value += next;
      }
      i += 2;
      continue;
    }
    if (ch === quote) return { value, raw: src.slice(start, i + 1), end: i + 1 };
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
    if (ch === "\\") { i += 2; continue; }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      i++;
      while (i < src.length && /[a-z]/i.test(src[i])) i++;
      return { raw: src.slice(start, i), end: i };
    } else if (isLineTerminator(ch)) break;
    i++;
  }
  return { raw: src.slice(start, start + 1), end: start + 1 };
}

export function tokenize(src) {
  const tokens = [];
  const templateBraceDepths = [];
  const parenStack = []; // keyword before `(` (e.g. "if", "while", "for", "with")
  const braceKindStack = []; // "block" | "object"
  let i = 0, line = 1, col = 1;

  const advance = (count) => {
    for (let k = 0; k < count; k++) {
      if (isLineTerminator(src[i + k])) {
        if (src[i + k] === "\r" && src[i + k + 1] === "\n") continue;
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
      if (ch === "\\") { value += src[pos + 1] ?? ""; pos += 2; continue; }
      if (ch === "`") {
        tokens.push({ kind: "template", value, raw: src.slice(startIdx - (isHead ? 1 : 0), pos + 1), line: startLine, col: startCol, start: startIdx - (isHead ? 1 : 0), end: pos + 1 });
        advance(pos + 1 - i);
        return;
      }
      if (ch === "$" && src[pos + 1] === "{") {
        tokens.push({ kind: "template", value, raw: src.slice(startIdx - (isHead ? 1 : 0), pos + 2), line: startLine, col: startCol, start: startIdx - (isHead ? 1 : 0), end: pos + 2, opensExpr: true });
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

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v" || ch === "\u2028" || ch === "\u2029") {
      advance(1);
      continue;
    }
    if (ch === "/" && next === "/") {
      let end = i + 2;
      while (end < src.length && !isLineTerminator(src[end])) end++;
      advance(end - i);
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = src.indexOf("*/", i + 2);
      advance(close === -1 ? src.length - i : close + 2 - i);
      continue;
    }

    const start = i, startLine = line, startCol = col;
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
    if (ch === "/" && canStartRegex(tokens)) {
      const re = readRegex(src, i);
      tokens.push({ kind: "regex", value: re.raw, raw: re.raw, line: startLine, col: startCol, start, end: re.end });
      advance(re.end - i);
      continue;
    }

    if (ch === "(") {
      const prev = tokens[tokens.length - 1];
      parenStack.push(prev?.kind === "keyword" ? prev.value : null);
    } else if (ch === ")") {
      const head = parenStack.pop();
      const allowsRegexAfter = head === "if" || head === "while" || head === "for" || head === "with";
      tokens.push({ kind: "punct", value: ")", raw: ")", line: startLine, col: startCol, start, end: i + 1, allowsRegexAfter });
      advance(1);
      continue;
    } else if (ch === "{") {
      if (templateBraceDepths.length > 0) templateBraceDepths[templateBraceDepths.length - 1]++;
      const prev = tokens[tokens.length - 1];
      const isObj = Boolean(prev) && (
        (prev.kind === "keyword" && ["return", "throw", "case", "yield", "await"].includes(prev.value)) ||
        (prev.kind === "punct" && ["=", "(", "[", ",", ":", "?", "=>", "&&", "||", "??", "==", "===", "!=", "!=="].includes(prev.value))
      );
      braceKindStack.push(isObj ? "object" : "block");
    } else if (ch === "}") {
      if (templateBraceDepths.length > 0) {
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
      const bKind = braceKindStack.pop();
      tokens.push({ kind: "punct", value: "}", raw: "}", line: startLine, col: startCol, start, end: i + 1, allowsRegexAfter: bKind === "block" });
      advance(1);
      continue;
    }

    if (isDigit(ch)) {
      let end = i + 1;
      while (end < src.length && /[0-9a-fA-FxXoObBn._]/.test(src[end])) end++;
      const raw = src.slice(start, end);
      tokens.push({ kind: "number", value: raw, raw, line: startLine, col: startCol, start, end });
      advance(end - i);
      continue;
    }

    const startEsc = decodeIdentEscape(src, i);
    if (isIdentStart(ch) || (startEsc && isIdentStart(startEsc.ch))) {
      let end = i;
      let decoded = "";
      while (end < src.length) {
        const esc = decodeIdentEscape(src, end);
        if (esc && isIdentPart(esc.ch)) {
          decoded += esc.ch;
          end = esc.end;
        } else if (isIdentPart(src[end])) {
          decoded += src[end++];
        } else {
          break;
        }
      }
      const kind = KEYWORDS.has(decoded) ? "keyword" : "ident";
      tokens.push({ kind, value: decoded, raw: src.slice(start, end), line: startLine, col: startCol, start, end });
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
  const staticSpecs = [], dynamicSpecs = [], dynamicComputed = [];
  const importBindings = [], reExportBindings = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === "keyword" && tok.value === "import" && tokens[i + 1]?.value === "(") {
      const arg = tokens[i + 2];
      const close = tokens[i + 3];
      if (arg?.kind === "string" && (close?.value === ")" || close?.value === ",")) dynamicSpecs.push({ spec: arg.value, line: tok.line });
      else dynamicComputed.push({ line: tok.line });
      continue;
    }
    if (tok.kind !== "keyword" || (tok.value !== "import" && tok.value !== "export")) continue;
    if (tok.value === "import" && tokens[i + 1]?.kind === "string") {
      staticSpecs.push({ spec: tokens[i + 1].value, line: tok.line });
      continue;
    }
    let j = i + 1;
    const clause = [];
    while (j < tokens.length && tokens[j].value !== ";") {
      if (tokens[j].kind === "keyword" && tokens[j].value === "from" && tokens[j + 1]?.kind === "string") {
        const spec = tokens[j + 1].value;
        staticSpecs.push({ spec, line: tok.line });
        const targetList = tok.value === "import" ? importBindings : reExportBindings;
        let k = 0;
        while (k < clause.length) {
          const c = clause[k];
          if (c.value === "*") {
            if (clause[k + 1]?.value === "as" && clause[k + 2]?.kind === "ident") {
              targetList.push(tok.value === "import" ? { spec, kind: "namespace", imported: "*", local: clause[k + 2].value } : { spec, kind: "namespace", imported: "*", exported: clause[k + 2].value });
              k += 3;
            } else {
              if (tok.value === "export") reExportBindings.push({ spec, kind: "namespace", imported: "*", exported: "*" });
              k++;
            }
          } else if (c.value === "{") {
            k++;
            while (k < clause.length && clause[k].value !== "}") {
              if (clause[k].kind === "ident") {
                const imported = clause[k].value;
                const hasAs = clause[k + 1]?.value === "as" && clause[k + 2]?.kind === "ident";
                const alias = hasAs ? clause[k + 2].value : imported;
                targetList.push(tok.value === "import" ? { spec, kind: "named", imported, local: alias } : { spec, kind: "named", imported, exported: alias });
                k += hasAs ? 3 : 1;
              } else k++;
            }
            k++;
          } else if (tok.value === "import" && c.kind === "ident") {
            importBindings.push({ spec, kind: "default", imported: "default", local: c.value });
            k++;
          } else k++;
        }
        i = j + 1;
        break;
      }
      if (tok.value === "export" && clause.length === 0 && tokens[j].kind === "keyword" && ["function", "async", "const", "let", "var", "class", "default"].includes(tokens[j].value)) break;
      clause.push(tokens[j++]);
    }
  }
  return { staticSpecs, dynamicSpecs, dynamicComputed, importBindings, reExportBindings };
}

export function analyzePureTokens(tokens) {
  return analyzeLexicalPurity(tokens, extractImports(tokens));
}

export function extractExports(src) {
  const tokens = tokenize(src);
  const names = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== "keyword" || t.value !== "export") continue;
    const next = tokens[i + 1];
    if (!next) continue;
    if (next.value === "async" && tokens[i + 2]?.value === "function" && tokens[i + 3]?.kind === "ident") {
      names.add(tokens[i + 3].value);
    } else if ((next.value === "function" || next.value === "class") && tokens[i + 2]?.kind === "ident") {
      names.add(tokens[i + 2].value);
    } else if (["const", "let", "var"].includes(next.value)) {
      let j = i + 2;
      let d = 0;
      while (j < tokens.length && !(d === 0 && tokens[j].value === ";")) {
        if (d === 0 && tokens[j].kind === "ident" && (j === i + 2 || tokens[j - 1]?.value === ",")) {
          names.add(tokens[j].value);
        }
        if (tokens[j].value === "(" || tokens[j].value === "[" || tokens[j].value === "{") d++;
        else if (tokens[j].value === ")" || tokens[j].value === "]" || tokens[j].value === "}") d--;
        j++;
      }
    } else if (next.value === "{") {
      let j = i + 2;
      while (j < tokens.length && tokens[j].value !== "}") {
        if (tokens[j].kind === "ident") {
          const hasAs = tokens[j + 1]?.value === "as" && tokens[j + 2]?.kind === "ident";
          names.add(hasAs ? tokens[j + 2].value : tokens[j].value);
          j += hasAs ? 3 : 1;
        } else j++;
      }
    }
  }
  return names;
}

export function extractExportedHandlers(src) {
  const handled = new Set();
  for (const name of extractExports(src)) {
    if (/^[a-z][a-z0-9_]*$/.test(name)) handled.add(name);
  }
  return handled;
}

export function findProcessEnvReads(src) {
  const { memberAccesses, computedAccesses } = analyzePureTokens(tokenize(src));
  const hits = memberAccesses.filter((m) => m.object === "process" && m.prop === "env");
  for (const c of computedAccesses) {
    if (c.object === "process") hits.push({ object: "process", prop: "[computed]", line: c.line });
  }
  return hits;
}

export function countCodeBranches(src) {
  const tokens = tokenize(src);
  let count = 0;
  for (const t of tokens) {
    if (t.kind === "keyword" && ["if", "for", "while", "case", "catch"].includes(t.value)) count++;
    else if (t.kind === "punct" && ["??", "?", "&&", "||"].includes(t.value)) count++;
  }
  return count;
}

export function countCodeLines(src) {
  return new Set(tokenize(src).map((t) => t.line)).size;
}

const ASSIGN_OPS = new Set(["=", "+=", "-=", "*=", "/=", "??=", "||=", "&&="]);
const MONKEYPATCH_ROOTS = new Set(["globalThis", "Date", "Math", "fetch", "global"]);
const MOCK_METHODS = new Set(["fn", "method", "module", "timers", "getter", "property"]);
const LIB_MOCK_METHODS = new Set(["fn", "spy", "stub", "mock", "spyOn"]);

export function findTestMocks(src) {
  const tokens = tokenize(src);
  const hits = [];
  const mockAliases = new Set();

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i], prev = tokens[i - 1], next = tokens[i + 1], prop = tokens[i + 2];
    const isMemberProp = prev?.value === "." || prev?.value === "?.";
    const bracketProp = next?.value === "[" && prop?.kind === "string" && tokens[i + 3]?.value === "]" ? prop.value : null;

    if (!isMemberProp && t.kind === "ident" && (t.value === "const" || t.value === "let")) continue;
    // Detect `const m = t.mock;` or `const m = mock;` aliasing.
    if (t.kind === "ident" && next?.value === "=" &&
        ((prop?.value === "t" && tokens[i + 3]?.value === "." && tokens[i + 4]?.value === "mock") ||
         prop?.value === "mock")) {
      mockAliases.add(t.value);
    }

    if (!isMemberProp && t.kind === "ident" && t.value === "t" &&
        ((next?.value === "." && prop?.value === "mock") || bracketProp === "mock")) {
      hits.push({ label: "t.mock", line: t.line });
      continue;
    }
    if (!isMemberProp && t.kind === "ident" && (t.value === "mock" || mockAliases.has(t.value)) &&
        ((next?.value === "." && MOCK_METHODS.has(prop?.value)) || MOCK_METHODS.has(bracketProp))) {
      hits.push({ label: `${t.value}.${bracketProp ?? prop.value}`, line: t.line });
      continue;
    }
    if (t.kind === "ident" && ["sinon", "jest", "vi"].includes(t.value) && next?.value === "." && LIB_MOCK_METHODS.has(prop?.value)) {
      hits.push({ label: `${t.value}.${prop.value}`, line: t.line });
      continue;
    }
    if (t.kind === "ident" && t.value === "Object" && next?.value === "." && prop?.value === "defineProperty" &&
        tokens[i + 3]?.value === "(" && MONKEYPATCH_ROOTS.has(tokens[i + 4]?.value)) {
      hits.push({ label: `Object.defineProperty(${tokens[i + 4].value}, ...)`, line: t.line });
      continue;
    }
    if (t.kind === "ident" && t.value === "Object" && next?.value === "." && prop?.value === "assign" &&
        tokens[i + 3]?.value === "(" && (MONKEYPATCH_ROOTS.has(tokens[i + 4]?.value) ||
          (tokens[i + 4]?.value === "process" && tokens[i + 5]?.value === "." && tokens[i + 6]?.value === "env"))) {
      hits.push({ label: `Object.assign(${tokens[i + 4].value}, ...)`, line: t.line });
      continue;
    }
    if (t.kind === "ident" && MONKEYPATCH_ROOTS.has(t.value)) {
      if (next?.value === "." && prop?.kind === "ident" && ASSIGN_OPS.has(tokens[i + 3]?.value)) {
        hits.push({ label: `${t.value}.${prop.value} assignment`, line: t.line });
      } else if (bracketProp && ASSIGN_OPS.has(tokens[i + 4]?.value)) {
        hits.push({ label: `${t.value}[${JSON.stringify(bracketProp)}] assignment`, line: t.line });
      } else if (t.value === "fetch" && ASSIGN_OPS.has(next?.value)) {
        hits.push({ label: "fetch assignment", line: t.line });
      }
    }
    if (t.kind === "ident" && t.value === "process" && next?.value === "." && prop?.value === "env" &&
        tokens[i + 3]?.value === "." && tokens[i + 4]?.kind === "ident" && ASSIGN_OPS.has(tokens[i + 5]?.value)) {
      hits.push({ label: `process.env.${tokens[i + 4].value} assignment`, line: t.line });
    }
  }
  return hits;
}

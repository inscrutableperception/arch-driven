// Lexical-scope analyzer & computed-member tracker for pure-code Gate 1 verification.
// Zero-dependency helper extracted from scripts/tokenize.js to stay within harness size budgets.

const CONTROL_COND_KEYWORDS = new Set(["if", "while", "for", "with", "switch", "catch"]);

function findMatching(tokens, openIdx, openVal, closeVal) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const cur = tokens[i];
    if (cur.closesTemplateExpr) continue;
    if (cur.value === openVal) depth++;
    else if (cur.value === closeVal) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function skipDefaultExpr(tokens, startIdx, endIdx) {
  let i = startIdx;
  let d = 0;
  while (i < endIdx && i < tokens.length) {
    const cur = tokens[i];
    if (cur.opensExpr) { d++; i++; continue; }
    if (cur.closesTemplateExpr) { d = Math.max(0, d - 1); i++; continue; }
    if (d === 0 && (cur.value === "," || cur.value === "}" || cur.value === "]" || cur.value === ";")) break;
    if (cur.value === "(" || cur.value === "[" || cur.value === "{") d++;
    else if (cur.value === ")" || cur.value === "]" || cur.value === "}") d--;
    i++;
  }
  return i;
}

// Collect binding identifier names AND token indices of binding names / non-computed object keys.
// Default-value expressions (`= expr`) and computed property keys (`[expr]:`) are NOT skipped
// so references to forbidden/unknown globals inside them remain checked.
function collectPatternBindings(tokens, startIdx, endIdx, targetScope, skipBindingIds) {
  let i = startIdx;
  let expectBinding = true;
  while (i < endIdx && i < tokens.length) {
    const t = tokens[i];
    if (t.kind === "punct" && t.value === "{") {
      expectBinding = true;
      i++;
      continue;
    }
    if (t.kind === "punct" && t.value === "[") {
      // Computed key `[expr]:` inside an object pattern vs array destructuring element.
      const closeB = findMatching(tokens, i, "[", "]");
      if (closeB !== -1 && closeB < endIdx && tokens[closeB + 1]?.value === ":") {
        i = closeB + 2;
        expectBinding = true;
        continue;
      }
      expectBinding = true;
      i++;
      continue;
    }
    if (t.kind === "punct" && (t.value === "}" || t.value === "]")) {
      expectBinding = false;
      i++;
      continue;
    }
    if (t.kind === "punct" && (t.value === "," || t.value === ":" || t.value === "...")) {
      expectBinding = true;
      i++;
      continue;
    }
    if (t.kind === "punct" && t.value === "=") {
      i = skipDefaultExpr(tokens, i + 1, endIdx);
      expectBinding = false;
      continue;
    }
    if (expectBinding && t.kind === "ident") {
      if (tokens[i + 1]?.value === ":") {
        // Non-computed object destructuring property key: skip key, next token is binding target.
        skipBindingIds.add(i);
        i += 2;
        expectBinding = true;
        continue;
      }
      targetScope.add(t.value);
      skipBindingIds.add(i);
      expectBinding = false;
    } else if (expectBinding && (t.kind === "keyword" || t.kind === "string" || t.kind === "number") && tokens[i + 1]?.value === ":") {
      skipBindingIds.add(i);
      i += 2;
      expectBinding = true;
      continue;
    }
    i++;
  }
}

export function analyzeLexicalPurity(tokens, imports) {
  const rootScope = new Set(imports.importBindings.map((b) => b.local));
  const scopes = [rootScope];
  const pendingBlockBindings = new Map(); // openBraceIdx -> Set<ident>
  const pendingParenScope = new Map(); // openParenIdx -> { scope, closeP, bodyBraceIdx }
  const activeParenScopes = new Map(); // closeP -> { scope, bodyBraceIdx }
  const pendingArrowScope = new Map(); // arrowIdx -> scope (already pushed at `(` or to push at `=>`)
  const skipBindingIds = new Set();
  const popAtExprEnd = []; // { depth, parenDepth, bracketDepth }
  const hoistedFuncRanges = new Set(); // Set<scope>
  const allDeclared = new Set(rootScope);
  const freeGlobals = [];
  const memberAccesses = [];
  const computedAccesses = [];
  const braceStack = []; // "object" | "block" | "export"
  const ternaryDepth = [];

  const isDeclared = (name) => {
    for (let s = scopes.length - 1; s >= 0; s--) {
      if (scopes[s].has(name)) return true;
    }
    return false;
  };
  const declare = (name, scope = scopes[scopes.length - 1]) => {
    scope.add(name);
    allDeclared.add(name);
  };
  const findFuncScope = () => {
    for (let s = scopes.length - 1; s >= 0; s--) {
      if (hoistedFuncRanges.has(scopes[s])) return scopes[s];
    }
    return rootScope;
  };
  const registerParamScope = (openP, closeP, bodyBraceIdx, scope, isFunc) => {
    if (isFunc) hoistedFuncRanges.add(scope);
    for (const id of scope) allDeclared.add(id);
    pendingParenScope.set(openP, { scope, closeP, bodyBraceIdx });
    if (bodyBraceIdx !== -1) pendingBlockBindings.set(bodyBraceIdx, scope);
  };

  // Pre-hoist top-level function declarations.
  let preDepth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.closesTemplateExpr) continue;
    if (t.value === "{") { preDepth++; continue; }
    if (t.value === "}") { preDepth = Math.max(0, preDepth - 1); continue; }
    if (preDepth === 0 && t.kind === "keyword" && t.value === "function") {
      let j = i + 1;
      if (tokens[j]?.value === "*") j++;
      if (tokens[j]?.kind === "ident") declare(tokens[j].value, rootScope);
    }
  }

  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    // Pop expression-bodied arrow scopes at statement/delimiter boundaries.
    while (popAtExprEnd.length > 0) {
      const top = popAtExprEnd[popAtExprEnd.length - 1];
      const atBoundary =
        (t.value === ";" || t.value === ",") &&
        braceStack.length === top.depth && parenDepth === top.parenDepth && bracketDepth === top.bracketDepth;
      const atClose =
        (t.value === ")" && parenDepth <= top.parenDepth) ||
        (t.value === "]" && bracketDepth <= top.bracketDepth) ||
        (t.value === "}" && !t.closesTemplateExpr && braceStack.length <= top.depth);
      if (atBoundary || atClose) {
        popAtExprEnd.pop();
        scopes.pop();
      } else {
        break;
      }
    }

    if (t.kind === "punct" && t.value === "(") {
      parenDepth++;
      let entry = pendingParenScope.get(i);
      if (entry) {
        pendingParenScope.delete(i);
        scopes.push(entry.scope);
        activeParenScopes.set(entry.closeP, entry);
      } else {
        const closeP = findMatching(tokens, i, "(", ")");
        if (closeP !== -1 && tokens[closeP + 1]?.value === "=>") {
          const arrowScope = new Set();
          collectPatternBindings(tokens, i + 1, closeP, arrowScope, skipBindingIds);
          const arrowIdx = closeP + 1;
          const bodyBraceIdx = tokens[arrowIdx + 1]?.value === "{" ? arrowIdx + 1 : -1;
          entry = { scope: arrowScope, closeP, bodyBraceIdx };
          registerParamScope(i, closeP, bodyBraceIdx, arrowScope, true);
          pendingParenScope.delete(i);
          pendingArrowScope.set(arrowIdx, arrowScope);
          scopes.push(arrowScope);
          activeParenScopes.set(closeP, entry);
        }
      }
      continue;
    }
    if (t.kind === "punct" && t.value === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      const entry = activeParenScopes.get(i);
      if (entry) {
        activeParenScopes.delete(i);
        // Pop now; if there is a `{` body (or `=>`), it will re-push the same scope.
        if (scopes[scopes.length - 1] === entry.scope) scopes.pop();
      }
      continue;
    }
    if (t.kind === "punct" && t.value === "[") { bracketDepth++; continue; }
    if (t.kind === "punct" && t.value === "]") { bracketDepth = Math.max(0, bracketDepth - 1); continue; }

    if (t.kind === "punct" && t.value === "{") {
      const isExport = prev?.kind === "keyword" && (prev.value === "import" || prev.value === "export");
      const isObject =
        !isExport && !pendingBlockBindings.has(i) && (
          !prev ||
          (prev.kind === "keyword" && ["return", "throw", "case", "yield", "await"].includes(prev.value)) ||
          (prev.kind === "punct" && ["=", "(", "[", ",", ":", "?", "=>", "&&", "||", "??", "==", "===", "!=", "!=="].includes(prev.value))
        );
      braceStack.push(isExport ? "export" : isObject ? "object" : "block");
      if (!isExport && !isObject) {
        const blockScope = pendingBlockBindings.get(i) ?? new Set();
        pendingBlockBindings.delete(i);
        let innerDepth = 0;
        for (let k = i + 1; k < tokens.length; k++) {
          if (tokens[k].closesTemplateExpr) continue;
          if (tokens[k].value === "{") innerDepth++;
          else if (tokens[k].value === "}") {
            if (innerDepth === 0) break;
            innerDepth--;
          } else if (innerDepth === 0 && tokens[k].kind === "keyword" && tokens[k].value === "function") {
            let fnIdx = k + 1;
            if (tokens[fnIdx]?.value === "*") fnIdx++;
            if (tokens[fnIdx]?.kind === "ident") {
              blockScope.add(tokens[fnIdx].value);
              allDeclared.add(tokens[fnIdx].value);
            }
          }
        }
        scopes.push(blockScope);
      }
      continue;
    }

    if (t.kind === "punct" && t.value === "}") {
      if (t.closesTemplateExpr) continue;
      const poppedKind = braceStack.pop();
      if (poppedKind === "block" && scopes.length > 1) scopes.pop();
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

    if (t.kind === "keyword" && (t.value === "const" || t.value === "let" || t.value === "var")) {
      const target = t.value === "var" ? findFuncScope() : scopes[scopes.length - 1];
      let j = i + 1;
      while (j < tokens.length) {
        let stop = j;
        let d = 0;
        while (stop < tokens.length) {
          const cur = tokens[stop];
          if (d === 0 && (cur.value === "=" || cur.value === ";" || cur.value === "in" || cur.value === "of")) break;
          if (cur.value === "(" || cur.value === "[" || cur.value === "{") d++;
          else if (cur.value === ")" || cur.value === "]" || cur.value === "}") d--;
          stop++;
        }
        const local = new Set();
        collectPatternBindings(tokens, j, stop, local, skipBindingIds);
        for (const id of local) declare(id, target);
        if (tokens[stop]?.value === "=") {
          j = skipDefaultExpr(tokens, stop + 1, tokens.length);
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
      let fnName = null;
      if (tokens[j]?.kind === "ident") {
        fnName = tokens[j].value;
        declare(fnName);
        skipBindingIds.add(j);
        j++;
      }
      if (t.value === "function" && tokens[j]?.value === "(") {
        const closeP = findMatching(tokens, j, "(", ")");
        if (closeP !== -1) {
          const fnScope = new Set();
          if (fnName) fnScope.add(fnName);
          collectPatternBindings(tokens, j + 1, closeP, fnScope, skipBindingIds);
          const bodyBraceIdx = tokens[closeP + 1]?.value === "{" ? closeP + 1 : -1;
          registerParamScope(j, closeP, bodyBraceIdx, fnScope, true);
        }
      }
      continue;
    }

    if (t.kind === "keyword" && t.value === "catch" && next?.value === "(") {
      const closeP = findMatching(tokens, i + 1, "(", ")");
      if (closeP !== -1) {
        const cScope = new Set();
        collectPatternBindings(tokens, i + 2, closeP, cScope, skipBindingIds);
        const bodyBraceIdx = tokens[closeP + 1]?.value === "{" ? closeP + 1 : -1;
        registerParamScope(i + 1, closeP, bodyBraceIdx, cScope, false);
      }
      continue;
    }

    if (t.kind === "punct" && t.value === "=>") {
      let arrowScope = pendingArrowScope.get(i);
      if (arrowScope) {
        pendingArrowScope.delete(i);
      } else {
        arrowScope = new Set();
        if (prev?.kind === "ident") {
          arrowScope.add(prev.value);
          allDeclared.add(prev.value);
        }
        hoistedFuncRanges.add(arrowScope);
        if (next?.value === "{") pendingBlockBindings.set(i + 1, arrowScope);
      }
      if (next?.value !== "{") {
        scopes.push(arrowScope);
        popAtExprEnd.push({ depth: braceStack.length, parenDepth, bracketDepth });
      }
      continue;
    }

    if (t.kind !== "ident") continue;

    // Object/class method shorthand parameters: `foo(a, b) {`
    if (next?.value === "(" && !CONTROL_COND_KEYWORDS.has(prev?.value) && prev?.value !== "function") {
      const closeP = findMatching(tokens, i + 1, "(", ")");
      if (closeP !== -1 && tokens[closeP + 1]?.value === "{") {
        const mScope = new Set();
        collectPatternBindings(tokens, i + 2, closeP, mScope, skipBindingIds);
        registerParamScope(i + 1, closeP, closeP + 1, mScope, true);
      }
    }

    // Record dot, string-bracket, and computed-bracket member accesses.
    if (next?.kind === "punct" && (next.value === "." || next.value === "?.")) {
      const propTok = tokens[i + 2];
      if (propTok?.kind === "ident" || propTok?.kind === "keyword") {
        memberAccesses.push({ object: t.value, prop: propTok.value, line: t.line });
      }
    } else if (next?.kind === "punct" && next.value === "[") {
      if (tokens[i + 2]?.kind === "string" && tokens[i + 3]?.value === "]") {
        memberAccesses.push({ object: t.value, prop: tokens[i + 2].value, line: t.line });
      } else if (tokens[i + 2]?.value !== "]") {
        computedAccesses.push({ object: t.value, line: t.line });
      }
    }

    if (skipBindingIds.has(i)) continue;
    const topBrace = braceStack[braceStack.length - 1];
    if (topBrace === "export") continue;
    if (prev?.kind === "punct" && (prev.value === "." || prev.value === "?.")) continue;
    if (topBrace === "object" && next?.kind === "punct" && next.value === ":" && ternaryDepth[ternaryDepth.length - 1] !== braceStack.length) {
      continue;
    }
    if (next?.kind === "punct" && next.value === "=>") continue;
    if (prev?.kind === "keyword" && (prev.value === "function" || prev.value === "class")) continue;
    if (isDeclared(t.value)) continue;

    freeGlobals.push({ name: t.value, line: t.line });
  }

  return { imports, declared: allDeclared, freeGlobals, memberAccesses, computedAccesses };
}

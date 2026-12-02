/**
 * Framework-agnostic receiver binding rules for the frontend graph.
 *
 * The main index only knows three things:
 *   1. how to read a receiver binding expression (new / transparent wrapper / factory)
 *   2. how to turn a binding into a type target
 *   3. how to pick a unique method from that target
 *
 * Framework syntax (Vue template refs, defineExpose, props callbacks) lives in
 * src/graph/frontend-rules/* and feeds extra bindings/callbacks into this module.
 */

const TYPE = '([A-Za-z_$][\\w$.]*)';

export const DEFAULT_TRANSPARENT_WRAPPERS = Object.freeze([]);
export const FRAMEWORK_TRANSPARENT_WRAPPERS = Object.freeze([
  'ref', 'shallowRef', 'reactive', 'shallowReactive', 'readonly', 'shallowReadonly', 'markRaw',
]);
export const DEFAULT_OPAQUE_WRAPPERS = Object.freeze([
  'ref', 'shallowRef', 'reactive', 'shallowReactive', 'readonly', 'shallowReadonly',
  'computed', 'defineStore', 'createPinia', 'storeToRefs',
]);

const lastSegment = (value) => String(value ?? '').split('.').pop();

function readCall(expression) {
  const text = String(expression ?? '').trim();
  const match = new RegExp(String.raw`^(?:await\s+)?${TYPE}\s*(?:<[^>]*>)?\s*\(`).exec(text);
  if (!match) return null;
  const open = match[0].lastIndexOf('(');
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) {
        return { name: match[1], inner: text.slice(open + 1, i), outer: text.slice(0, i + 1) };
      }
    }
  }
  return null;
}

/**
 * Step 1: peel any number of wrapper calls looking for `new T()`.
 * Returns the instantiated type plus whether every wrapper is in the
 * transparent list (framework primitives + configured wrappers).
 */
function peelInstantiation(expression, wrapperNames) {
  let current = String(expression ?? '').trim();
  const wrappers = [];
  for (let depth = 0; depth < 10; depth += 1) {
    const direct = new RegExp(String.raw`^new\s+${TYPE}\s*(?:<[^>]*>)?\s*\(`).exec(current);
    if (direct) {
      const allListed = wrappers.every((item) => item.listed);
      return {
        typeName: direct[1],
        wrappers,
        confidence: allListed ? 'high' : 'medium',
        via: allListed ? 'transparent-wrapper' : 'wrapper-unlisted',
      };
    }
    const call = readCall(current);
    if (!call) return null;
    const name = lastSegment(call.name);
    const listed = FRAMEWORK_TRANSPARENT_WRAPPERS.includes(name)
      || (Array.isArray(wrapperNames) && wrapperNames.includes(name));
    wrappers.push({ name: call.name, listed });
    current = call.inner.trim();
  }
  return null;
}

/**
 * Parse the right-hand side of `const x = ...`.
 * A wrapper around `new T()` is still unwrapped when the wrapper is not in the
 * allow-list; only its confidence drops, so the chain is not silently lost.
 */
export function parseBindingExpression(expression, {
  wrapperNames = DEFAULT_TRANSPARENT_WRAPPERS,
  opaqueWrappers = DEFAULT_OPAQUE_WRAPPERS,
} = {}) {
  const text = String(expression ?? '').trim().replace(/;\s*$/, '');
  if (!text) return { kind: 'unknown', reason: 'empty-expression' };

  // 1. Instantiation wins over opaque wrappers: reactive(new T()), ref(new T()),
  //    markRaw(readonly(new T())) must still resolve to T.
  const peeled = peelInstantiation(text, wrapperNames);
  if (peeled) {
    if (peeled.wrappers.length === 0) {
      return { kind: 'new', typeName: peeled.typeName, confidence: 'high', via: 'direct-new' };
    }
    return {
      kind: 'wrapper',
      wrapper: peeled.wrappers[0]?.name,
      typeName: peeled.typeName,
      confidence: peeled.confidence,
      via: peeled.via,
      wrappers: peeled.wrappers.map((item) => item.name),
    };
  }

  // 2. No instantiation inside: framework primitives are opaque.
  const call = readCall(text);
  if (call) {
    const name = lastSegment(call.name);
    if (Array.isArray(opaqueWrappers) && opaqueWrappers.includes(name)) {
      return { kind: 'opaque', wrapper: call.name, reason: 'framework-opaque' };
    }
    // 3. Everything else is a factory call.
    return { kind: 'factory', factory: call.name, confidence: 'medium', via: 'factory-call' };
  }

  return { kind: 'unknown', reason: 'not-a-receiver-expression' };
}

/**
 * Collect module/class bindings from source text. `classFields` is an optional
 * map className -> Map(field -> typeName) produced by the main index.
 */
export function collectReceiverBindings({
  clean,
  starts,
  lineAt,
  file,
  wrapperNames = DEFAULT_TRANSPARENT_WRAPPERS,
  opaqueWrappers = DEFAULT_OPAQUE_WRAPPERS,
  classFields = new Map(),
  extraBindings = [],
} = {}) {
  const bindings = new Map();
  const issues = [];
  const add = (name, binding) => {
    if (!name) return;
    bindings.set(name, { name, file, ...binding });
  };

  const assignment = /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[^=\n]+)?=\s*([^;\n]+)/g;
  let match;
  while (clean && (match = assignment.exec(clean)) !== null) {
    const parsed = parseBindingExpression(match[2], { wrapperNames, opaqueWrappers });
    const line = starts && lineAt ? lineAt(starts, match.index) : null;
    add(match[1], { ...parsed, line, source: 'assignment' });
  }

  for (const [className, fields] of classFields ?? []) {
    for (const [field, typeName] of fields ?? []) {
      add(field, {
        kind: 'new',
        typeName,
        confidence: 'high',
        via: 'class-field-new',
        line: null,
        source: 'class-field',
        ownerClass: className,
      });
    }
  }

  for (const item of extraBindings ?? []) {
    if (!item?.name) continue;
    add(item.name, { ...item, file, source: item.source ?? 'framework-rule' });
  }

  return { bindings, issues };
}

export function makeFactoryBinding({ name, factory, returnType, line = null, file = null }) {
  if (!returnType) return null;
  return {
    name,
    file,
    kind: 'factory',
    factory,
    typeName: returnType,
    confidence: 'medium',
    via: 'factory-return',
    line,
    source: 'factory-return',
  };
}

/**
 * Pick a method from a receiver type. Same-name candidates are reported as
 * ambiguous and must not produce a calls edge.
 */
export function selectMethodCandidates({ typeTarget, methodName, functions }) {
  const file = typeTarget?.file ?? null;
  const className = typeTarget?.className ?? null;
  const pool = (functions ?? []).filter((fn) => fn?.name === methodName && (!file || fn.file === file));
  let candidates = className
    ? pool.filter((fn) => fn.ownerClass === className
      || fn.meta?.ownerClass === className
      || fn.className === className)
    : pool;
  // Default/aliased class imports can rename the class locally; accept a
  // unique class method with the same name, but never guess between several.
  if (className && candidates.length === 0) {
    const classMethods = pool.filter((fn) => fn.ownerClass || fn.meta?.ownerClass || fn.className);
    if (classMethods.length === 1) candidates = classMethods;
  }
  const seen = new Set();
  candidates = candidates.filter((fn) => {
    const key = fn.id ?? `${fn.file}:${fn.name}:${fn.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (candidates.length === 1) return { status: 'resolved', target: candidates[0] };
  if (candidates.length > 1) {
    return {
      status: 'ambiguous',
      reason: 'ambiguous-method',
      candidates: candidates.map((fn) => ({ name: fn.name, file: fn.file, line: fn.line })),
    };
  }
  return { status: 'unresolved', reason: 'method-not-found' };
}

export function unresolvedReceiver({ file, functionName, line, receiver, reason, candidates = null }) {
  return {
    kind: 'unresolved-receiver',
    file,
    function: functionName,
    line,
    receiver,
    reason,
    ...(candidates ? { candidates } : {}),
  };
}

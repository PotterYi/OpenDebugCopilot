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
export const DEFAULT_OPAQUE_WRAPPERS = Object.freeze([
  'ref', 'shallowRef', 'reactive', 'shallowReactive', 'readonly', 'shallowReadonly',
  'computed', 'defineStore', 'createPinia', 'storeToRefs',
]);

const lastSegment = (value) => String(value ?? '').split('.').pop();

function wrapperConfidence(wrapper, wrapperNames) {
  const name = lastSegment(wrapper);
  const listed = Array.isArray(wrapperNames) && wrapperNames.includes(name);
  return listed
    ? { confidence: 'high', via: 'transparent-wrapper' }
    : { confidence: 'medium', via: 'wrapper-unlisted' };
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

  const callName = new RegExp(String.raw`^(?:await\s+)?${TYPE}\s*(?:<[^>]*>)?\s*\(`).exec(text);
  if (callName) {
    const name = lastSegment(callName[1]);
    if (Array.isArray(opaqueWrappers) && opaqueWrappers.includes(name)) {
      return { kind: 'opaque', wrapper: callName[1], reason: 'framework-opaque' };
    }
  }

  const direct = new RegExp(String.raw`^new\s+${TYPE}\s*(?:<[^>]*>)?\s*\(`).exec(text);
  if (direct) {
    return { kind: 'new', typeName: direct[1], confidence: 'high', via: 'direct-new' };
  }

  const wrappedNew = new RegExp(
    String.raw`^${TYPE}\s*(?:<[^>]*>)?\s*\(\s*new\s+${TYPE}\s*(?:<[^>]*>)?\s*\(`,
  ).exec(text);
  if (wrappedNew) {
    return {
      kind: 'wrapper',
      wrapper: wrappedNew[1],
      typeName: wrappedNew[2],
      ...wrapperConfidence(wrappedNew[1], wrapperNames),
    };
  }

  const wrappedGeneric = new RegExp(String.raw`^${TYPE}\s*<\s*${TYPE}\s*>\s*\(`).exec(text);
  if (wrappedGeneric) {
    return {
      kind: 'wrapper',
      wrapper: wrappedGeneric[1],
      typeName: wrappedGeneric[2],
      ...wrapperConfidence(wrappedGeneric[1], wrapperNames),
    };
  }

  const factory = new RegExp(String.raw`^${TYPE}\s*(?:<[^>]*>)?\s*\(`).exec(text);
  if (factory) {
    return { kind: 'factory', factory: factory[1], confidence: 'medium', via: 'factory-call' };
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

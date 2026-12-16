import { findEndpoints, traceSymbol } from './query.mjs';
import { normalizeRoutePath } from './schema.mjs';

const MAX_CHAIN = 8;
const MAX_CALLERS = 2;
const MAX_SUMMARY = 700;

const shortName = (value) => {
  const text = String(value ?? '');
  if (text.includes('#')) return text.split('#').pop();
  if (text.includes('.')) return text.split('.').pop();
  return text;
};

const compactStep = (step) => ({
  kind: step.node?.kind ?? null,
  name: step.node?.name ?? null,
  file: step.node?.file ?? null,
  line: step.node?.line ?? null,
  edge: step.edge
    ? { kind: step.edge.kind, confidence: step.edge.confidence ?? null, reason: step.edge.reason ?? null }
    : null,
});

const compactCaller = (caller) => ({
  method: caller.method ?? null,
  path: caller.path ?? null,
  file: caller.file ?? null,
  line: caller.line ?? null,
  confidence: caller.confidence ?? null,
  reason: caller.reason ?? null,
});

function compactChain(chain = []) {
  return chain.slice(0, MAX_CHAIN).map(compactStep);
}

function chainNames(chain = []) {
  const names = [];
  for (const step of chain) {
    if (!step.node) continue;
    if (!['method', 'sql', 'table', 'endpoint', 'entry'].includes(step.node.kind)) continue;
    const name = shortName(step.node.name);
    if (name && names[names.length - 1] !== name) names.push(name);
  }
  return names;
}

function limitSummary(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > MAX_SUMMARY ? `${value.slice(0, MAX_SUMMARY)}…` : value;
}

function endpointPrequery(item, { startedAt, query }) {
  const rawChain = item.chain ?? [];
  const chain = compactChain(rawChain);
  const handler = item.handler
    ? {
        name: item.handler.name,
        file: item.handler.file ?? null,
        line: item.handler.line ?? null,
        ...(item.handler.startLine != null ? { startLine: item.handler.startLine } : {}),
        ...(item.handler.endLine != null ? { endLine: item.handler.endLine } : {}),
        ...(item.handler.signature ? { signature: item.handler.signature } : {}),
      }
    : null;
  const frontendCallers = (item.frontendCallers ?? []).slice(0, MAX_CALLERS).map(compactCaller);
  const names = [
    `${String(item.method ?? 'ANY').toUpperCase()} ${item.path ?? ''}`.trim(),
    handler ? `${shortName(handler.name)} (${handler.file ?? '?'}:${handler.line ?? '?'})` : null,
    ...chainNames(rawChain),
  ].filter(Boolean);
  return {
    performed: true,
    source: query.source,
    confidence: item.match === 'exact-path' || item.match === 'proxy-prefix' ? 'high' : 'medium',
    query,
    entry: {
      method: String(item.method ?? 'ANY').toUpperCase(),
      path: item.path ?? null,
      handler,
      file: item.file ?? null,
      line: item.line ?? null,
      match: item.match ?? null,
    },
    chain,
    readPlan: (item.readPlan ?? []).slice(0, 8),
    frontendCallers,
    summary: limitSummary(names.join(' → ')),
    truncated: (item.chain?.length ?? 0) > MAX_CHAIN,
    durationMs: Date.now() - startedAt,
  };
}

function stackPrequery(frame, { startedAt, query, stack }) {
  const steps = [
    ...(frame.node ? [{ node: frame.node, edge: null }] : []),
    ...(frame.forward ?? []),
  ];
  const chain = compactChain(steps);
  const tables = (frame.tables ?? []).map((item) => item.name).filter(Boolean);
  const endpoints = (frame.endpoints ?? []).map((item) => item.name).filter(Boolean);
  const names = [
    `${frame.className ?? ''}.${frame.method ?? ''}`.replace(/^\./, ''),
    ...chainNames(steps),
    ...endpoints,
    ...tables,
  ].filter(Boolean);
  return {
    performed: true,
    source: 'stack',
    confidence: frame.matchReason === 'stack-line' ? 'high' : 'medium',
    query: { ...query, stack: String(stack ?? '').split(/\r?\n/).slice(0, 3) },
    entry: {
      className: frame.className ?? null,
      method: frame.method ?? null,
      file: frame.file ?? null,
      line: frame.line ?? null,
      matchReason: frame.matchReason ?? null,
    },
    chain,
    readPlan: (frame.readPlan ?? []).slice(0, 8),
    tables,
    endpoints,
    summary: limitSummary(names.join(' → ')),
    truncated: (frame.forward?.length ?? 0) > MAX_CHAIN,
    durationMs: Date.now() - startedAt,
  };
}

function elementPrequery(element, startedAt) {
  const candidate = element?.apiCandidates?.[0] ?? null;
  const backend = element?.backendCandidates?.[0] ?? null;
  if (!candidate && !backend) {
    return {
      performed: false,
      source: 'element',
      reason: 'no-graph-candidate',
      unresolvedReceivers: (element?.unresolvedReceivers ?? []).slice(0, 10),
      durationMs: Date.now() - startedAt,
    };
  }
  const endpoint = candidate?.endpoint ?? null;
  const method = String(endpoint?.method ?? candidate?.method ?? 'GET').toUpperCase();
  const path = endpoint?.path ?? candidate?.url ?? null;
  const handler = endpoint?.handler ?? backend?.handler ?? null;
  const names = [
    `${method} ${path ?? ''}`.trim(),
    candidate?.componentFunction?.name ?? null,
    candidate?.apiMethod?.name ?? candidate?.apiFunction ?? null,
    handler?.name ?? backend?.handler ?? null,
    ...(backend?.matches ?? []),
  ].filter(Boolean);
  return {
    performed: true,
    source: 'element',
    confidence: candidate?.confidence ?? backend?.confidence ?? 'medium',
    query: { componentFile: element?.source?.file ?? null, component: element?.framework?.componentName ?? null },
    entry: {
      method,
      path,
      handler: handler ? { name: handler.name ?? null, file: handler.file ?? null, line: handler.line ?? null } : null,
      componentFunction: candidate?.componentFunction ?? null,
      apiMethod: candidate?.apiMethod ?? null,
    },
    chain: (backend?.chain ?? []).slice(0, MAX_CHAIN),
    frontendCallers: [],
    summary: limitSummary(names.join(' → ')),
    truncated: (backend?.chain?.length ?? 0) > MAX_CHAIN,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Run one deterministic graph pre-query before the agent starts. Only
 * high-value entry matches are injected; misses stay explicit but tiny so they
 * do not bloat the prompt.
 */
export function buildGraphPrequery(graph, {
  request = null,
  element = null,
  stacks = [],
  limit = 2,
} = {}) {
  const startedAt = Date.now();
  if (!graph) return { performed: false, reason: 'graph-unavailable', attempts: [], durationMs: 0 };
  const attempts = [];
  let elementMissReason = null;
  let elementUnresolved = [];
  let attemptedOther = false;

  if (element) {
    const result = elementPrequery(element, startedAt);
    if (result.performed) return result;
    elementMissReason = result.reason;
    elementUnresolved = result.unresolvedReceivers ?? [];
    attempts.push({ source: 'element', reason: result.reason });
  }

  if (request?.url) {
    attemptedOther = true;
    const path = normalizeRoutePath(request.url);
    const method = request.method ? String(request.method).toUpperCase() : null;
    const found = findEndpoints(graph, { method, path, limit });
    const direct = found.items.find((entry) => (
      entry.match === 'exact-path'
      || entry.match === 'proxy-prefix'
      || entry.match === 'param-path'
    ));
    const uniqueSuffix = !direct && found.count === 1 && found.items[0]?.match === 'path-suffix'
      ? found.items[0]
      : null;
    const item = direct ?? uniqueSuffix;
    attempts.push({
      source: 'request',
      path,
      method,
      count: found.count,
      matches: found.items.slice(0, 5).map((entry) => entry.match ?? null),
      selected: item?.match ?? null,
    });
    if (item) {
      return endpointPrequery(item, {
        startedAt,
        query: { source: 'request', method, path, match: item.match ?? null },
      });
    }
  }

  for (const raw of stacks.slice(0, 5)) {
    const stack = Array.isArray(raw) ? raw.join('\n') : String(raw ?? '');
    if (!stack.trim()) continue;
    attemptedOther = true;
    const traced = traceSymbol(graph, { stack, limit: 3 });
    const frame = (traced.frames ?? []).find((item) => item.matched && item.matchReason === 'stack-line');
    attempts.push({ source: 'stack', matched: Boolean(frame), frameCount: traced.count ?? 0 });
    if (frame) {
      return stackPrequery(frame, { startedAt, query: { source: 'stack' }, stack });
    }
  }

  return {
    performed: false,
    reason: !attemptedOther && elementMissReason ? elementMissReason : 'no-high-confidence-entry',
    attempts,
    ...(elementUnresolved.length ? { unresolvedReceivers: elementUnresolved } : {}),
    durationMs: Date.now() - startedAt,
  };
}

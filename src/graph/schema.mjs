/**
 * Code graph schema shared by the static indexers, the query layer, the agent
 * tools and the UI. Keep this file dependency-free: it must be safe to import
 * from both the Electron main process and unit tests.
 */

export const GRAPH_VERSION = 4;

export const NODE_KINDS = Object.freeze([
  'endpoint',
  'entry',
  'class',
  'method',
  'sql',
  'table',
  'file',
  'function',
  'api-call',
]);

export const EDGE_KINDS = Object.freeze([
  'handled-by',
  'calls',
  'sql-of',
  'reads',
  'writes',
  'http-calls',
  'imports',
  'maps-to',
  'defines',
  'member-of',
  'implements',
]);

export const JAVA_STEREOTYPES = Object.freeze([
  'controller',
  'service',
  'mapper',
  'repository',
  'component',
  'provider',
  'rest',
  'other',
]);

const NODE_KIND_SET = new Set(NODE_KINDS);
const EDGE_KIND_SET = new Set(EDGE_KINDS);

const normalizeSlashes = (value) => String(value ?? '').split('\\').join('/');

/** Paths are always stored with forward slashes and without a trailing slash. */
export function normalizeGraphPath(value) {
  let text = normalizeSlashes(value).trim();
  if (!text) return '';
  if (!text.startsWith('/')) text = `/${text}`;
  text = text.replace(/\/{2,}/g, '/');
  if (text.length > 1 && text.endsWith('/')) text = text.slice(0, -1);
  return text;
}

/**
 * Normalise a URL/route into a comparable path. Dynamic segments (Spring
 * `{id}`, JS `${id}` and already-normalised `:id`) all become `:param`.
 */
export function normalizeRoutePath(value) {
  let text = String(value ?? '').trim();
  if (!text) return '';
  // Use only the pathname for absolute URLs.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      text = new URL(text).pathname;
    } catch {
      // keep the original text; the caller can still report it
    }
  }
  text = text.split('?')[0].split('#')[0];
  text = text.replace(/\$\{[^}]*\}/g, ':param');
  text = text.replace(/\{[^}/]+\}/g, ':param');
  text = normalizeGraphPath(text);
  return text || '/';
}

export function joinRoutePaths(base, tail) {
  const left = String(base ?? '').trim();
  const right = String(tail ?? '').trim();
  if (!left) return normalizeRoutePath(right || '/');
  if (!right) return normalizeRoutePath(left);
  return normalizeRoutePath(`${left.replace(/\/+$/, '')}/${right.replace(/^\/+/, '')}`);
}

export const classNodeId = (fqcn) => `java:${fqcn}`;
export const methodNodeId = (fqcn, name, line) => `java:${fqcn}#${name}@L${line}`;
export const endpointNodeId = (method, path) => `http:${String(method || 'ANY').toUpperCase()} ${normalizeRoutePath(path)}`;
export const entryNodeId = (protocol, key) => `entry:${String(protocol || 'rpc').toLowerCase()}:${key}`;
export const sqlNodeId = (namespace, statementId, line) => `sql:${namespace}.${statementId}@L${line}`;
export const tableNodeId = (name) => `table:${String(name ?? '').toLowerCase()}`;
export const frontendFileNodeId = (relativePath) => `web:${normalizeSlashes(relativePath)}`;
export const apiCallNodeId = (relativePath, line, seq) => `api-call:${normalizeSlashes(relativePath)}@L${line}#${seq}`;
export const webFunctionNodeId = (relativePath, name, line) => `web-fn:${normalizeSlashes(relativePath)}#${name}@L${line}`;
export const fileNodeId = (relativePath) => `file:${normalizeSlashes(relativePath)}`;

/**
 * Identity key independent of source line numbers. Node ids embed @L<line> for
 * stable jumps, but line shifts must not turn an existing node into an Agent
 * addition during overlay migration/merge.
 */
export function nodeIdentityKey(node) {
  if (!node?.id) return '';
  const id = String(node.id);
  const kind = String(node.kind ?? '');
  if (kind === 'api-call') {
    const meta = node.meta ?? {};
    return `api-call|${node.file ?? ''}|${meta.method ?? ''}|${meta.path ?? meta.raw ?? ''}`;
  }
  if (kind === 'endpoint' || kind === 'entry') return `${kind}|${id}`;
  return `${kind}|${id.replace(/@L\d+$/, '')}`;
}

function cleanMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
  const out = {};
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined || value === null || value === '') continue;
    if (typeof value === 'string' && value.length > 400) {
      out[key] = value.slice(0, 400);
      continue;
    }
    if (['string', 'number', 'boolean'].includes(typeof value)) out[key] = value;
    else if (Array.isArray(value)) {
      out[key] = value
        .filter((item) => ['string', 'number', 'boolean'].includes(typeof item))
        .slice(0, 50);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeNode(input = {}) {
  const id = String(input.id ?? '').trim();
  const kind = String(input.kind ?? '').trim();
  const name = String(input.name ?? id).trim();
  if (!id) throw new Error('graph node id is required');
  if (!NODE_KIND_SET.has(kind)) throw new Error(`unknown graph node kind: ${kind}`);
  const line = Number(input.line);
  const meta = cleanMeta(input.meta);
  return {
    id,
    kind,
    name: name || id,
    ...(input.file ? { file: normalizeSlashes(input.file) } : {}),
    ...(Number.isFinite(line) && line > 0 ? { line: Math.floor(line) } : {}),
    ...(meta ? { meta } : {}),
  };
}

export function normalizeEdge(input = {}) {
  const from = String(input.from ?? '').trim();
  const to = String(input.to ?? '').trim();
  const kind = String(input.kind ?? '').trim();
  if (!from || !to) throw new Error('graph edge requires from and to');
  if (from === to) throw new Error('graph edge cannot point to itself');
  if (!EDGE_KIND_SET.has(kind)) throw new Error(`unknown graph edge kind: ${kind}`);
  const confidence = ['high', 'medium', 'low'].includes(input.confidence) ? input.confidence : 'medium';
  const line = Number(input.line);
  const meta = cleanMeta(input.meta);
  return {
    from,
    to,
    kind,
    confidence,
    reason: String(input.reason ?? 'static').slice(0, 120),
    ...(input.file ? { file: normalizeSlashes(input.file) } : {}),
    ...(Number.isFinite(line) && line > 0 ? { line: Math.floor(line) } : {}),
    ...(meta ? { meta } : {}),
  };
}

export function createGraph({ roots = {}, meta = {} } = {}) {
  return {
    version: GRAPH_VERSION,
    generatedAt: new Date().toISOString(),
    roots: {
      backendRoot: roots.backendRoot ? normalizeSlashes(roots.backendRoot) : null,
      frontendRoot: roots.frontendRoot ? normalizeSlashes(roots.frontendRoot) : null,
      extraRoots: Array.isArray(roots.extraRoots) ? roots.extraRoots.map(normalizeSlashes) : [],
    },
    meta: { ...meta },
    nodes: [],
    edges: [],
    summary: null,
  };
}

function edgeKey(edge) {
  return [edge.from, edge.to, edge.kind, edge.reason, edge.file ?? '', edge.line ?? ''].join(' ');
}

/**
 * Merge nodes/edges from one or more indexers. The first node with an id wins;
 * duplicate edges (same endpoints/kind/reason/file/line) are collapsed.
 */
export function assembleGraph(nodes = [], edges = [], { roots = {}, meta = {} } = {}) {
  const graph = createGraph({ roots, meta });
  const nodeById = new Map();
  for (const candidate of nodes) {
    let node;
    try {
      node = normalizeNode(candidate);
    } catch {
      continue;
    }
    if (!nodeById.has(node.id)) {
      nodeById.set(node.id, node);
      graph.nodes.push(node);
    }
  }
  const seenEdges = new Set();
  for (const candidate of edges) {
    let edge;
    try {
      edge = normalizeEdge(candidate);
    } catch {
      continue;
    }
    if (!nodeById.has(edge.from) || !nodeById.has(edge.to)) continue;
    const key = edgeKey(edge);
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    graph.edges.push(edge);
  }
  graph.nodes.sort((a, b) => a.id.localeCompare(b.id));
  graph.edges.sort((a, b) => edgeKey(a).localeCompare(edgeKey(b)));
  graph.summary = summarizeGraph(graph);
  return graph;
}

/**
 * A graph is usable only if it contains at least one diagnosis-relevant symbol.
 * File-only or zero-node graphs must not be reported as available.
 */
export function isUsableGraph(graph) {
  if (!graph || !Array.isArray(graph.nodes)) return false;
  const relevant = graph.nodes.filter((node) => ['endpoint', 'entry', 'method', 'function', 'sql', 'api-call'].includes(node.kind));
  return relevant.length > 0;
}

export function summarizeGraph(graph = {}) {
  const nodesByKind = {};
  const edgesByKind = {};
  for (const node of graph.nodes ?? []) nodesByKind[node.kind] = (nodesByKind[node.kind] ?? 0) + 1;
  for (const edge of graph.edges ?? []) edgesByKind[edge.kind] = (edgesByKind[edge.kind] ?? 0) + 1;
  const edgesByConfidence = {};
  for (const edge of graph.edges ?? []) edgesByConfidence[edge.confidence] = (edgesByConfidence[edge.confidence] ?? 0) + 1;
  const endpoints = nodesByKind.endpoint ?? 0;
  const rpcEntries = nodesByKind.entry ?? 0;
  const agentNodes = (graph.nodes ?? []).filter((node) => node.meta?.origin === 'agent').length;
  const agentEdges = (graph.edges ?? []).filter((edge) => edge.meta?.origin === 'agent').length;
  return {
    nodes: graph.nodes?.length ?? 0,
    edges: graph.edges?.length ?? 0,
    endpoints,
    rpcEntries,
    entries: endpoints + rpcEntries,
    agentNodes,
    agentEdges,
    staticNodes: (graph.nodes?.length ?? 0) - agentNodes,
    staticEdges: (graph.edges?.length ?? 0) - agentEdges,
    nodesByKind,
    edgesByKind,
    edgesByConfidence,
    generatedAt: graph.generatedAt ?? null,
    roots: graph.roots ?? null,
  };
}

/** Light validation used before persisting a graph or applying agent patches. */
export function validateGraph(graph) {
  if (!graph || typeof graph !== 'object') return { ok: false, error: 'graph must be an object' };
  if (Number(graph.version) !== GRAPH_VERSION) {
    return { ok: false, error: `unsupported graph version: ${graph.version}` };
  }
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : null;
  const edges = Array.isArray(graph.edges) ? graph.edges : null;
  if (!nodes || !edges) return { ok: false, error: 'graph.nodes/graph.edges must be arrays' };
  const ids = new Set();
  for (const node of nodes) {
    if (!node?.id || !NODE_KIND_SET.has(node.kind)) return { ok: false, error: `invalid node: ${node?.id ?? '(missing)'}` };
    if (ids.has(node.id)) return { ok: false, error: `duplicate node id: ${node.id}` };
    ids.add(node.id);
  }
  for (const edge of edges) {
    if (!ids.has(edge?.from) || !ids.has(edge?.to)) {
      return { ok: false, error: `edge references missing node: ${edge?.from} -> ${edge?.to}` };
    }
    if (!EDGE_KIND_SET.has(edge.kind)) return { ok: false, error: `invalid edge kind: ${edge?.kind}` };
  }
  return { ok: true };
}

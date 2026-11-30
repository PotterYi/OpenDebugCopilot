import { NODE_KINDS } from './schema.mjs';

const NODE_KIND_SET = new Set(NODE_KINDS);
const NODE_FIELDS = new Set(['id', 'kind', 'name', 'file', 'line', 'meta']);

function isNodeReference(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (typeof value.id !== 'string') return false;
  if (value.kind && NODE_KIND_SET.has(value.kind)) return true;
  const keys = Object.keys(value);
  return keys.every((key) => NODE_FIELDS.has(key)) && typeof value.name === 'string';
}

function isEdge(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && typeof value.from === 'string' && typeof value.to === 'string'
    && typeof value.kind === 'string'
    && ('confidence' in value || 'reason' in value));
}

/**
 * Replace repeated node objects/edge endpoints with short handles and one node
 * table. This keeps the same information while removing repeated FQCNs from
 * every chain step. Used only for model-facing graph tool results.
 */
export function compressGraphToolResult(value) {
  if (!value || typeof value !== 'object') return value;
  const handles = new Map();
  const nodes = new Map();

  const handleFor = (id, node = null) => {
    if (handles.has(id)) return handles.get(id);
    const handle = `n${handles.size + 1}`;
    handles.set(id, handle);
    if (node) {
      nodes.set(handle, {
        ...(node.kind ? { k: node.kind } : {}),
        ...(node.name ? { n: node.name } : {}),
        ...(node.file ? { f: node.file } : {}),
        ...(node.line ? { l: node.line } : {}),
        ...(node.meta && Object.keys(node.meta).length > 0 ? { m: node.meta } : {}),
      });
    } else {
      nodes.set(handle, { id });
    }
    return handle;
  };

  const visit = (node) => {
    if (Array.isArray(node)) return node.map(visit);
    if (!node || typeof node !== 'object') return node;
    if (isNodeReference(node)) {
      return { h: handleFor(node.id, node) };
    }
    if (isEdge(node)) {
      return {
        f: handleFor(node.from),
        t: handleFor(node.to),
        k: node.kind,
        ...(node.confidence ? { c: node.confidence } : {}),
        ...(node.reason ? { r: node.reason } : {}),
        ...(node.file ? { file: node.file } : {}),
        ...(node.line ? { line: node.line } : {}),
        ...(node.meta ? { meta: node.meta } : {}),
      };
    }
    const out = {};
    for (const [key, child] of Object.entries(node)) out[key] = visit(child);
    return out;
  };

  const compressed = visit(value);
  if (nodes.size === 0 || !compressed || typeof compressed !== 'object' || Array.isArray(compressed)) {
    return value;
  }
  return {
    nodes: Object.fromEntries(nodes),
    ...compressed,
  };
}

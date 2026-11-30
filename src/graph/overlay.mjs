import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GRAPH_VERSION, normalizeEdge, normalizeNode, summarizeGraph } from './schema.mjs';
import { graphKey, normalizeGraphRoots } from './store.mjs';

const OVERLAY_VERSION = 1;

export function overlayFilePath(graphsDir, roots) {
  return path.join(path.resolve(graphsDir), `${graphKey(roots)}.agent.json`);
}

function emptyOverlay(roots) {
  return {
    version: OVERLAY_VERSION,
    graphVersion: GRAPH_VERSION,
    roots: normalizeGraphRoots(roots),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    nodes: [],
    edges: [],
    agent: null,
  };
}

export async function loadOverlay(graphsDir, roots) {
  const file = overlayFilePath(graphsDir, roots);
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (Number(parsed?.version) !== OVERLAY_VERSION) {
      return { found: false, file, overlay: null, error: `unsupported overlay version: ${parsed?.version}` };
    }
    return {
      found: true,
      file,
      overlay: {
        ...emptyOverlay(roots),
        ...parsed,
        nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [],
        edges: Array.isArray(parsed.edges) ? parsed.edges : [],
      },
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { found: false, file, overlay: null };
    return { found: false, file, overlay: null, error: error?.message ?? String(error) };
  }
}

export async function saveOverlay(graphsDir, roots, overlay) {
  const file = overlayFilePath(graphsDir, roots);
  await mkdir(path.dirname(file), { recursive: true });
  const value = {
    ...emptyOverlay(roots),
    ...overlay,
    version: OVERLAY_VERSION,
    graphVersion: GRAPH_VERSION,
    roots: normalizeGraphRoots(roots),
    updatedAt: new Date().toISOString(),
  };
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(value)}\n`, 'utf8');
  await rename(tmp, file);
  return file;
}

const edgeKey = (edge) => [edge.from, edge.to, edge.kind, edge.reason, edge.file ?? '', edge.line ?? ''].join(' ');

function withAgentOrigin(value) {
  return {
    ...value,
    meta: { ...(value.meta ?? {}), origin: 'agent' },
  };
}

/**
 * Merge the Agent overlay into a freshly built static graph. Nodes are merged
 * first; edges whose endpoints disappeared are skipped and reported.
 */
export function mergeOverlay(graph, overlay) {
  if (!graph || !overlay) return { mergedNodes: 0, mergedEdges: 0, skippedEdges: 0, skippedNodes: 0 };
  const nodeIds = new Set((graph.nodes ?? []).map((node) => node.id));
  const edgeKeys = new Set((graph.edges ?? []).map(edgeKey));
  let mergedNodes = 0;
  let mergedEdges = 0;
  let skippedNodes = 0;
  let skippedEdges = 0;
  for (const input of overlay.nodes ?? []) {
    try {
      const node = normalizeNode(withAgentOrigin(input));
      if (nodeIds.has(node.id)) { skippedNodes += 1; continue; }
      graph.nodes.push(node);
      nodeIds.add(node.id);
      mergedNodes += 1;
    } catch {
      skippedNodes += 1;
    }
  }
  for (const input of overlay.edges ?? []) {
    try {
      const edge = normalizeEdge(withAgentOrigin(input));
      if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) { skippedEdges += 1; continue; }
      const key = edgeKey(edge);
      if (edgeKeys.has(key)) { skippedEdges += 1; continue; }
      graph.edges.push(edge);
      edgeKeys.add(key);
      mergedEdges += 1;
    } catch {
      skippedEdges += 1;
    }
  }
  graph.nodes.sort((a, b) => a.id.localeCompare(b.id));
  graph.edges.sort((a, b) => edgeKey(a).localeCompare(edgeKey(b)));
  graph.summary = summarizeGraph(graph);
  return { mergedNodes, mergedEdges, skippedEdges, skippedNodes };
}

/** Compute only the nodes/edges the agent added on top of a snapshot. */
export function diffAgentIncrements(beforeGraph, afterGraph) {
  const nodeIds = new Set((beforeGraph?.nodes ?? []).map((node) => node.id));
  const edgeKeys = new Set((beforeGraph?.edges ?? []).map(edgeKey));
  const nodes = (afterGraph?.nodes ?? []).filter((node) => !nodeIds.has(node.id));
  const edges = (afterGraph?.edges ?? []).filter((edge) => !edgeKeys.has(edgeKey(edge)));
  return { nodes, edges };
}

export function appendOverlay(overlay, additions, { allowedNodeIds = null } = {}) {
  const base = overlay ?? emptyOverlay({});
  const existingNodeIds = new Set([...(allowedNodeIds ?? []), ...base.nodes.map((node) => node.id)]);
  const nodeIds = new Set(existingNodeIds);
  const edgeKeys = new Set(base.edges.map(edgeKey));
  let addedNodes = 0;
  let addedEdges = 0;
  for (const input of additions?.nodes ?? []) {
    try {
      const node = normalizeNode(withAgentOrigin(input));
      if (existingNodeIds.has(node.id)) continue;
      base.nodes.push(node);
      existingNodeIds.add(node.id);
      nodeIds.add(node.id);
      addedNodes += 1;
    } catch {
      // ignore invalid overlay node
    }
  }
  for (const input of additions?.edges ?? []) {
    try {
      const edge = normalizeEdge(withAgentOrigin(input));
      if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) continue;
      const key = edgeKey(edge);
      if (edgeKeys.has(key)) continue;
      base.edges.push(edge);
      edgeKeys.add(key);
      addedEdges += 1;
    } catch {
      // ignore invalid overlay edge
    }
  }
  return { overlay: base, addedNodes, addedEdges };
}

export function overlaySummary(overlay) {
  return {
    nodes: overlay?.nodes?.length ?? 0,
    edges: overlay?.edges?.length ?? 0,
    updatedAt: overlay?.updatedAt ?? null,
  };
}

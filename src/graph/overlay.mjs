import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GRAPH_VERSION, nodeIdentityKey, normalizeEdge, normalizeNode, summarizeGraph } from './schema.mjs';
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

const edgeKey = (edge) => [edge.from, edge.to, edge.kind, edge.reason, edge.file ?? ''].join(' ');

function edgeIdentityKey(edge, nodesById) {
  const fromNode = nodesById?.get(edge.from);
  const toNode = nodesById?.get(edge.to);
  const from = fromNode ? nodeIdentityKey(fromNode) : String(edge.from ?? '').replace(/@L\d+$/, '');
  const to = toNode ? nodeIdentityKey(toNode) : String(edge.to ?? '').replace(/@L\d+$/, '');
  return [from, to, edge.kind, edge.reason, edge.file ?? ''].join(' ');
}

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
  if (!graph || !overlay) return { mergedNodes: 0, mergedEdges: 0, skippedEdges: 0, skippedNodes: 0, pruned: { nodes: [], edges: [] } };
  const graphNodesById = new Map((graph.nodes ?? []).map((node) => [node.id, node]));
  const graphNodeByKey = new Map((graph.nodes ?? []).map((node) => [nodeIdentityKey(node), node.id]));
  const edgeKeys = new Set((graph.edges ?? []).map((edge) => edgeIdentityKey(edge, graphNodesById)));
  const overlayToGraphId = new Map();
  const prunedNodes = [];
  const prunedEdges = [];
  let mergedNodes = 0;
  let mergedEdges = 0;
  let skippedNodes = 0;
  let skippedEdges = 0;
  for (const input of overlay.nodes ?? []) {
    try {
      const node = normalizeNode(withAgentOrigin(input));
      const key = nodeIdentityKey(node);
      if (graphNodeByKey.has(key)) {
        overlayToGraphId.set(node.id, graphNodeByKey.get(key));
        skippedNodes += 1;
        continue;
      }
      if (graphNodesById.has(node.id)) {
        overlayToGraphId.set(node.id, node.id);
        skippedNodes += 1;
        continue;
      }
      graph.nodes.push(node);
      graphNodesById.set(node.id, node);
      graphNodeByKey.set(key, node.id);
      overlayToGraphId.set(node.id, node.id);
      prunedNodes.push(node);
      mergedNodes += 1;
    } catch {
      skippedNodes += 1;
    }
  }
  const resolveEndpoint = (id) => overlayToGraphId.get(id) ?? id;
  for (const input of overlay.edges ?? []) {
    try {
      const edge = normalizeEdge(withAgentOrigin(input));
      const from = resolveEndpoint(edge.from);
      const to = resolveEndpoint(edge.to);
      if (!graphNodesById.has(from) || !graphNodesById.has(to)) { skippedEdges += 1; continue; }
      const normalized = { ...edge, from, to };
      const key = edgeIdentityKey(normalized, graphNodesById);
      if (edgeKeys.has(key)) { skippedEdges += 1; continue; }
      graph.edges.push(normalized);
      edgeKeys.add(key);
      prunedEdges.push(normalized);
      mergedEdges += 1;
    } catch {
      skippedEdges += 1;
    }
  }
  graph.nodes.sort((a, b) => a.id.localeCompare(b.id));
  graph.edges.sort((a, b) => edgeKey(a).localeCompare(edgeKey(b)));
  graph.summary = summarizeGraph(graph);
  return { mergedNodes, mergedEdges, skippedEdges, skippedNodes, pruned: { nodes: prunedNodes, edges: prunedEdges } };
}

/** Compute only the nodes/edges the agent added on top of a snapshot. */
export function diffAgentIncrements(beforeGraph, afterGraph) {
  const beforeNodesById = new Map((beforeGraph?.nodes ?? []).map((node) => [node.id, node]));
  const beforeNodeByKey = new Map((beforeGraph?.nodes ?? []).map((node) => [nodeIdentityKey(node), node.id]));
  const afterNodesById = new Map((afterGraph?.nodes ?? []).map((node) => [node.id, node]));
  const beforeEdgeKeys = new Set((beforeGraph?.edges ?? []).map((edge) => edgeIdentityKey(edge, beforeNodesById)));
  const nodes = [];
  const nodeKeys = new Set();
  for (const node of afterGraph?.nodes ?? []) {
    const key = nodeIdentityKey(node);
    if (beforeNodeByKey.has(key) || nodeKeys.has(key)) continue;
    nodeKeys.add(key);
    nodes.push(node);
  }
  const edges = [];
  const edgeKeys = new Set();
  for (const edge of afterGraph?.edges ?? []) {
    const fromNode = afterNodesById.get(edge.from);
    const toNode = afterNodesById.get(edge.to);
    const from = fromNode && beforeNodeByKey.has(nodeIdentityKey(fromNode))
      ? beforeNodeByKey.get(nodeIdentityKey(fromNode))
      : edge.from;
    const to = toNode && beforeNodeByKey.has(nodeIdentityKey(toNode))
      ? beforeNodeByKey.get(nodeIdentityKey(toNode))
      : edge.to;
    const normalized = { ...edge, from, to };
    const key = edgeIdentityKey(normalized, beforeNodesById);
    if (beforeEdgeKeys.has(key) || edgeKeys.has(key)) continue;
    edgeKeys.add(key);
    edges.push(normalized);
  }
  return { nodes, edges };
}

export function appendOverlay(overlay, additions, { allowedNodes = [] } = {}) {
  const base = overlay ?? emptyOverlay({});
  const nodesById = new Map();
  for (const node of allowedNodes ?? []) nodesById.set(node.id, node);
  for (const node of base.nodes) nodesById.set(node.id, node);
  const existingNodeIds = new Set(nodesById.keys());
  const existingNodeKeys = new Set([...nodesById.values()].map((node) => nodeIdentityKey(node)));
  const edgeKeys = new Set(base.edges.map((edge) => edgeIdentityKey(edge, nodesById)));
  let addedNodes = 0;
  let addedEdges = 0;
  for (const input of additions?.nodes ?? []) {
    try {
      const node = normalizeNode(withAgentOrigin(input));
      const key = nodeIdentityKey(node);
      if (existingNodeIds.has(node.id) || existingNodeKeys.has(key)) continue;
      base.nodes.push(node);
      nodesById.set(node.id, node);
      existingNodeIds.add(node.id);
      existingNodeKeys.add(key);
      addedNodes += 1;
    } catch {
      // ignore invalid overlay node
    }
  }
  for (const input of additions?.edges ?? []) {
    try {
      const edge = normalizeEdge(withAgentOrigin(input));
      if (!nodesById.has(edge.from) || !nodesById.has(edge.to)) continue;
      const key = edgeIdentityKey(edge, nodesById);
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

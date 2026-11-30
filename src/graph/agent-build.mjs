import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../core/errors.mjs';
import { createTools } from '../tools/index.mjs';
import { normalizeEdge, normalizeNode, summarizeGraph } from './schema.mjs';
import { buildStaticGraph } from './build.mjs';
import { describeGraph, saveGraph } from './store.mjs';
import { appendOverlay, diffAgentIncrements, saveOverlay, overlaySummary } from './overlay.mjs';

const MAX_ADDED_NODES = 200;
const MAX_ADDED_EDGES = 500;
const GRAPH_AGENT_TOOLS = new Set([
  'read_source',
  'search_source',
  'list_dir',
  'stat_file',
  'git_status',
  'git_log',
  'git_diff',
  'find_entries',
  'find_endpoints',
  'trace_symbol',
  'find_sql',
  'graph_upsert',
]);

const UPSERT_SPEC = {
  name: 'graph_upsert',
  description: 'Add evidence-backed nodes/edges to the local code graph. Only additions are allowed. Every edge must reference existing node ids (or nodes added in the same call) and carry a file+line and reason. Do not guess.',
  input_schema: {
    type: 'object',
    properties: {
      nodes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            kind: { enum: ['endpoint', 'entry', 'class', 'method', 'sql', 'table', 'file', 'function', 'api-call'] },
            name: { type: 'string' },
            file: { type: 'string' },
            line: { type: 'integer', minimum: 1 },
            meta: { type: 'object' },
          },
          required: ['id', 'kind'],
        },
      },
      edges: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            from: { type: 'string' },
            to: { type: 'string' },
            kind: { enum: ['handled-by', 'calls', 'sql-of', 'reads', 'writes', 'http-calls', 'imports', 'maps-to', 'defines', 'member-of', 'implements'] },
            confidence: { enum: ['high', 'medium', 'low'] },
            reason: { type: 'string' },
            file: { type: 'string' },
            line: { type: 'integer', minimum: 1 },
          },
          required: ['from', 'to', 'kind'],
        },
      },
    },
  },
};

function safeEvidenceFile(file) {
  if (file === undefined || file === null || file === '') return true;
  const text = String(file);
  if (text.length > 500) return false;
  if (path.isAbsolute(text)) return false;
  return !text.split(/[\/]/).includes('..');
}

function applyUpsert(graph, args = {}) {
  const nodes = Array.isArray(args.nodes) ? args.nodes : [];
  const edges = Array.isArray(args.edges) ? args.edges : [];
  if (nodes.length > MAX_ADDED_NODES || edges.length > MAX_ADDED_EDGES) {
    throw new AppError('GRAPH_PATCH_TOO_LARGE', `graph_upsert 单次最多 ${MAX_ADDED_NODES} 个节点、${MAX_ADDED_EDGES} 条边`, {
      exitCode: 2,
      details: { reason: 'too-large', nodes: nodes.length, edges: edges.length },
    });
  }
  const existing = new Set((graph.nodes ?? []).map((node) => node.id));
  const nodeById = new Map((graph.nodes ?? []).map((node) => [node.id, node]));
  let addedNodes = 0;
  const rejected = [];
  for (const input of nodes) {
    try {
      const node = normalizeNode({ ...input, meta: { ...(input.meta ?? {}), origin: 'agent' } });
      if (existing.has(node.id)) continue;
      if (!node.file && !['table', 'endpoint'].includes(node.kind)) {
        rejected.push({ id: node.id, reason: 'file-required' });
        continue;
      }
      if (!safeEvidenceFile(node.file)) {
        rejected.push({ id: node.id, reason: 'file-out-of-scope' });
        continue;
      }
      graph.nodes.push(node);
      existing.add(node.id);
      nodeById.set(node.id, node);
      addedNodes += 1;
    } catch (error) {
      rejected.push({ id: input?.id ?? null, reason: error?.message ?? String(error) });
    }
  }
  let addedEdges = 0;
  const edgeKeys = new Set((graph.edges ?? []).map((edge) => `${edge.from}\0${edge.to}\0${edge.kind}\0${edge.reason}`));
  for (const input of edges) {
    try {
      const edge = normalizeEdge({ ...input, reason: input.reason ?? 'agent-evidence', meta: { ...(input.meta ?? {}), origin: 'agent' } });
      if (!nodeById.has(edge.from) || !nodeById.has(edge.to)) {
        rejected.push({ edge: `${edge.from}->${edge.to}`, reason: 'missing-node' });
        continue;
      }
      if (!edge.file && !edge.line) {
        rejected.push({ edge: `${edge.from}->${edge.to}`, reason: 'evidence-required' });
        continue;
      }
      if (!safeEvidenceFile(edge.file)) {
        rejected.push({ edge: `${edge.from}->${edge.to}`, reason: 'file-out-of-scope' });
        continue;
      }
      if (edge.reason === 'static') {
        rejected.push({ edge: `${edge.from}->${edge.to}`, reason: 'reason-required' });
        continue;
      }
      const key = `${edge.from}\0${edge.to}\0${edge.kind}\0${edge.reason}`;
      if (edgeKeys.has(key)) continue;
      edgeKeys.add(key);
      graph.edges.push(edge);
      addedEdges += 1;
    } catch (error) {
      rejected.push({ edge: `${input?.from}->${input?.to}`, reason: error?.message ?? String(error) });
    }
  }
  graph.nodes.sort((a, b) => a.id.localeCompare(b.id));
  graph.edges.sort((a, b) => `${a.from}\0${a.to}\0${a.kind}`.localeCompare(`${b.from}\0${b.to}\0${b.kind}`));
  graph.summary = summarizeGraph(graph);
  return {
    addedNodes,
    addedEdges,
    rejected: rejected.slice(0, 20),
    rejectedCount: rejected.length,
    summary: graph.summary,
  };
}

function createGraphAgentBundle({ graph, roots, runDir, approveWrite = null }) {
  const scenario = {
    name: 'graph-build',
    driverKind: 'capture',
    logfiles: [],
    source: roots.backendRoot ? { root: roots.backendRoot } : undefined,
    frontendSourceRoot: roots.frontendRoot ?? null,
    parser: { preset: 'auto' },
    window: { beforeMs: 0, afterMs: 0 },
    dir: process.cwd(),
  };
  const bundle = createTools({
    scenario,
    anchor: Date.now(),
    runDir,
    logfiles: [],
    sourceRoot: roots.backendRoot,
    frontendSourceRoot: roots.frontendRoot,
    graph,
    toolMode: 'readonly',
    onCall: null,
  });
  const upsert = async (args = {}) => {
    const result = applyUpsert(graph, args);
    upsert.lastResult = result;
    upsert.addedNodes = (upsert.addedNodes ?? 0) + (result.addedNodes ?? 0);
    upsert.addedEdges = (upsert.addedEdges ?? 0) + (result.addedEdges ?? 0);
    return result;
  };
  const tools = {
    ...bundle.tools,
    graph_upsert: upsert,
  };
  const specs = [...bundle.specs.filter((spec) => GRAPH_AGENT_TOOLS.has(spec.name)), UPSERT_SPEC];
  return { ...bundle, tools, specs, upsert };
}

/**
 * Manual "Agent 生成/更新图谱": deterministic static index first, then an
 * optional read-only agent pass that may add evidence-backed relations.
 * Agent failure never discards the static graph.
 */
export async function buildGraphWithAgent({
  graphsDir,
  roots,
  agent,
  shouldStop = null,
  onProgress = null,
  onToolUse = null,
} = {}) {
  const progress = (id, label, status = 'done', detail = null) => {
    try {
      onProgress?.({ id, label, status, detail, at: Date.now() });
    } catch {
      // progress must never break the build
    }
  };
  if (!agent || typeof agent.diagnose !== 'function') {
    throw new AppError('GRAPH_AGENT_UNAVAILABLE', '当前没有可用的 Agent', { exitCode: 3 });
  }
  progress('static', '先生成本地静态图谱', 'start');
  let bundle;
  try {
    bundle = await buildStaticGraph({
      graphsDir,
      roots,
      shouldStop,
      onProgress: (event) => progress('static', event?.label ?? '生成静态图谱', event?.status ?? 'start', event?.detail ?? null),
    });
  } catch (error) {
    if (error?.code === 'GRAPH_BUILD_CANCELLED' || shouldStop?.()) {
      progress('static', '静态图谱生成已停止', 'error');
      return { available: false, status: 'cancelled', cancelled: true, graph: null, note: '已停止生成图谱' };
    }
    throw error;
  }
  if (!bundle.available) {
    progress('static', bundle.note ?? '未索引到可用图谱', 'error');
    return { ...bundle, cancelled: false, agent: { ok: false, error: 'empty-graph' } };
  }
  progress('static', '静态图谱已生成', 'done', `${bundle.graph.summary.nodes} 节点 / ${bundle.graph.summary.edges} 边`);
  if (shouldStop?.()) {
    progress('agent', '已停止生成图谱', 'error');
    return { ...bundle, status: 'cancelled', cancelled: true, agent: { ok: false, error: 'cancelled' } };
  }

  const workDir = path.join(graphsDir, `.agent-${process.pid}-${Date.now()}`);
  await mkdir(workDir, { recursive: true });
  let result = null;
  let agentError = null;
  const beforeAgent = {
    nodes: [...(bundle.graph.nodes ?? [])],
    edges: [...(bundle.graph.edges ?? [])],
  };
  try {
    const toolBundle = createGraphAgentBundle({ graph: bundle.graph, roots, runDir: workDir });
    progress('agent', 'Agent 正在复核并补充高置信度关系', 'start');
    result = await agent.diagnose({
      task: 'graph',
      question: '复核并补充代码图谱的高置信度关系',
      evidence: {
        roots: bundle.graph.roots,
        summary: bundle.graph.summary,
        guidance: '静态索引已生成；只补充能用源码 file:line 证明的缺失关系，不重复已有边。',
      },
      tools: toolBundle,
      onToolUse,
    });
    const additions = diffAgentIncrements(beforeAgent, bundle.graph);
    const appended = appendOverlay(bundle.overlay, additions, {
      allowedNodes: beforeAgent.nodes ?? [],
    });
    appended.overlay.agent = {
      at: new Date().toISOString(),
      model: agent.model ?? null,
      conclusion: result?.conclusion ?? null,
      usage: result?.usage ?? null,
      addedNodes: appended.addedNodes,
      addedEdges: appended.addedEdges,
    };
    await saveOverlay(graphsDir, roots, appended.overlay);
    bundle.overlay = appended.overlay;
    const addedNodes = appended.addedNodes;
    const addedEdges = appended.addedEdges;
    bundle.graph.generatedAt = new Date().toISOString();
    const { pruned: _prunedStaticOverlay, ...staticOverlayCounts } = bundle.overlayStats ?? {};
    bundle.graph.meta = {
      ...(bundle.graph.meta ?? {}),
      overlay: {
        ...overlaySummary(bundle.overlay),
        ...staticOverlayCounts,
        agent: bundle.overlay.agent,
      },
      agent: bundle.overlay.agent,
    };
    bundle.graph.summary = summarizeGraph(bundle.graph);
    bundle.path = await saveGraph(graphsDir, bundle.graph);
    progress('agent', 'Agent 复核完成', 'done', result?.conclusion ?? null);
  } catch (error) {
    const cancelled = error?.code === 'AGENT_CANCELLED' || shouldStop?.();
    agentError = cancelled ? '已停止生成' : (error?.message ?? String(error));
    progress('agent', cancelled ? '已停止生成，保留静态图谱' : 'Agent 复核失败，保留静态图谱', cancelled ? 'error' : 'error', agentError);
    if (cancelled) {
      return {
        ...bundle,
        ...describeGraph({ ...bundle, available: true, status: 'cancelled' }),
        graph: bundle.graph,
        cancelled: true,
        agent: { ok: false, cancelled: true, error: agentError },
      };
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }

  return {
    ...bundle,
    ...describeGraph({ ...bundle, available: true, status: 'built' }),
    graph: bundle.graph,
    cancelled: false,
    agent: result
      ? { ok: true, conclusion: result.conclusion ?? null, usage: result.usage ?? null, needsMoreInfo: result.needsMoreInfo ?? [] }
      : { ok: false, error: agentError },
  };
}

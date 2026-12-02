import { readFile, stat } from 'node:fs/promises';
import { AppError } from '../core/errors.mjs';
import path from 'node:path';
import { resolveFrontendProjectRoot } from '../core/frontend-service.mjs';
import { assembleGraph, isUsableGraph } from './schema.mjs';
import { indexJava } from './java-index.mjs';
import { indexWeb } from './web-index.mjs';
import { collectSourceSignatures } from './source-signature.mjs';
import { loadOverlay, mergeOverlay, overlaySummary, diffAgentIncrements, appendOverlay, saveOverlay } from './overlay.mjs';
import {
  describeGraph,
  gitHead,
  graphFilePath,
  graphKey,
  graphStaleInfo,
  loadGraph,
  normalizeGraphRoots,
  saveGraph,
} from './store.mjs';

const inFlightBuilds = new Map();

async function directoryExists(dir) {
  if (!dir) return false;
  try {
    const info = await stat(dir);
    return info.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve the roots that define the graph's identity. The frontend root may be
 * an explicit source root, an explicit project root, or a resolved project.
 */
export async function resolveGraphRoots({ workspace = {}, root = process.cwd(), backendRoot = null, frontendRoot = null } = {}) {
  const backend = backendRoot
    ? path.resolve(backendRoot)
    : workspace.sourceRoot ? path.resolve(root, workspace.sourceRoot) : null;
  let frontend = frontendRoot
    ? path.resolve(frontendRoot)
    : workspace.frontendSourceRoot ? path.resolve(root, workspace.frontendSourceRoot) : null;
  if (!frontend && workspace.frontendProjectRoot) {
    frontend = path.resolve(root, workspace.frontendProjectRoot);
  }
  if (!frontend) {
    try {
      const project = await resolveFrontendProjectRoot(workspace, { rootDir: root });
      if (project.ok) frontend = project.cwd;
    } catch {
      frontend = null;
    }
  }
  if (frontend && !(await directoryExists(frontend))) frontend = null;
  return normalizeGraphRoots({ backendRoot: backend, frontendRoot: frontend, extraRoots: [] });
}

function progressForward(onProgress) {
  let last = null;
  return (event) => {
    if (!event) return;
    if (event.label === last) return;
    last = event.label;
    try {
      onProgress?.(event);
    } catch {
      // progress must never break the build
    }
  };
}

/**
 * Deterministically rebuild the graph from source. This is local-only and does
 * not call a model; it is safe to run on the first diagnosis.
 */
export async function buildStaticGraph({
  graphsDir,
  roots,
  transparentWrappers = [],
  onProgress = null,
  shouldStop = null,
} = {}) {
  const normalizedRoots = normalizeGraphRoots(roots);
  if (!graphsDir) throw new Error('graphsDir is required');
  if (!normalizedRoots.backendRoot && !normalizedRoots.frontendRoot) {
    throw new Error('未配置后端或前端源码目录，无法生成代码图谱');
  }
  const progress = progressForward(onProgress);
  const stopCheck = () => {
    if (shouldStop?.()) throw new AppError('GRAPH_BUILD_CANCELLED', '图谱生成已停止', { exitCode: 2 });
  };
  const startedAt = Date.now();
  progress({ label: '生成代码图谱', status: 'start', detail: 'static-index' });
  stopCheck();

  let backend = { nodes: [], edges: [], stats: {}, warnings: [] };
  if (normalizedRoots.backendRoot) {
    backend = await indexJava({
      backendRoot: normalizedRoots.backendRoot,
      shouldStop,
      onProgress: (event) => progress({ ...event, detail: 'backend' }),
    });
  }
  stopCheck();
  let frontend = { nodes: [], edges: [], stats: {}, warnings: [] };
  if (normalizedRoots.frontendRoot) {
    frontend = await indexWeb({
      frontendRoot: normalizedRoots.frontendRoot,
      backendGraph: { nodes: backend.nodes, edges: backend.edges },
      transparentWrappers,
      shouldStop,
      onProgress: (event) => progress({ ...event, detail: 'frontend' }),
    });
  }
  stopCheck();

  const head = normalizedRoots.backendRoot ? await gitHead(normalizedRoots.backendRoot) : null;
  const sources = {};
  if (normalizedRoots.backendRoot) {
    sources.backend = await collectSourceSignatures({ root: normalizedRoots.backendRoot, kind: 'backend' });
  }
  if (normalizedRoots.frontendRoot) {
    sources.frontend = await collectSourceSignatures({ root: normalizedRoots.frontendRoot, kind: 'frontend' });
  }
  const graph = assembleGraph(
    [...backend.nodes, ...frontend.nodes],
    [...backend.edges, ...frontend.edges],
    {
      roots: normalizedRoots,
      meta: {
        builder: 'static',
        buildMs: Date.now() - startedAt,
        gitHead: head,
        sources,
        stats: {
          backend: backend.stats,
          frontend: frontend.stats,
        },
        frontend: {
          unresolvedReceivers: (frontend.unresolvedReceivers ?? []).slice(0, 500),
          propCalls: (frontend.propCalls ?? []).slice(0, 500),
          propBindings: (frontend.propBindings ?? []).slice(0, 500),
          transparentWrappers: Array.isArray(transparentWrappers) ? transparentWrappers.slice(0, 50) : [],
        },
        warnings: [...(backend.warnings ?? []), ...(frontend.warnings ?? [])].slice(0, 20),
      },
    },
  );
  let loadedOverlay = await loadOverlay(graphsDir, normalizedRoots);
  // One-time migration for pre-overlay caches: the old graph file mixed Agent
  // additions into the static graph. Preserve the extra nodes/edges before the
  // static rebuild overwrites that file.
  if (!loadedOverlay.found) {
    // Read the previous cache as raw JSON. Migration must not depend on
    // validateGraph(): an old schema version would be rejected and the Agent
    // increments would be silently lost just when a schema upgrade triggers a
    // rebuild.
    let previousGraph = null;
    try {
      const raw = JSON.parse(await readFile(graphFilePath(graphsDir, normalizedRoots), 'utf8'));
      if (raw && typeof raw === 'object') previousGraph = raw;
    } catch {
      previousGraph = null;
    }
    if (previousGraph?.meta?.agent) {
      const previousView = {
        nodes: Array.isArray(previousGraph.nodes) ? previousGraph.nodes : [],
        edges: Array.isArray(previousGraph.edges) ? previousGraph.edges : [],
      };
      const additions = diffAgentIncrements(graph, previousView);
      if (additions.nodes.length > 0 || additions.edges.length > 0) {
        const migrated = appendOverlay(null, additions, {
          allowedNodes: graph.nodes,
        });
        migrated.overlay.agent = previousGraph.meta.agent ?? migrated.overlay.agent;
        await saveOverlay(graphsDir, normalizedRoots, migrated.overlay);
        loadedOverlay = { found: true, overlay: migrated.overlay, file: loadedOverlay.file };
        progress({
          label: `迁移旧图 Agent 增量：${migrated.addedNodes} 节点 / ${migrated.addedEdges} 边`,
          status: migrated.addedEdges > 0 ? 'done' : 'error',
          detail: migrated.addedEdges === 0 && additions.edges.length > 0
            ? `${additions.edges.length} 条旧边在新 schema 下无法迁移`
            : null,
        });
      }
    }
  }
  let overlayStats = { mergedNodes: 0, mergedEdges: 0, skippedEdges: 0, skippedNodes: 0 };
  if (loadedOverlay.found) {
    overlayStats = mergeOverlay(graph, loadedOverlay.overlay);
    if (overlayStats.skippedNodes > 0 || overlayStats.skippedEdges > 0) {
      const prunedOverlay = {
        ...loadedOverlay.overlay,
        nodes: overlayStats.pruned?.nodes ?? [],
        edges: overlayStats.pruned?.edges ?? [],
      };
      await saveOverlay(graphsDir, normalizedRoots, prunedOverlay);
      loadedOverlay.overlay = prunedOverlay;
    }
    const { pruned: _prunedOverlay, ...overlayCounts } = overlayStats;
    graph.meta.overlay = {
      ...overlaySummary(loadedOverlay.overlay),
      ...overlayCounts,
      agent: loadedOverlay.overlay.agent ?? null,
    };
    if (loadedOverlay.overlay.agent) graph.meta.agent = loadedOverlay.overlay.agent;
    progress({
      label: `合并 Agent 增量：${overlayStats.mergedNodes} 节点 / ${overlayStats.mergedEdges} 边`,
      status: overlayStats.skippedEdges > 0 ? 'error' : 'done',
      detail: overlayStats.skippedEdges > 0 ? `${overlayStats.skippedEdges} 条边因端点缺失被跳过` : null,
    });
  }
  if (!isUsableGraph(graph)) {
    progress({
      label: '未索引到可用图谱',
      status: 'error',
      detail: `${graph.summary.nodes} 节点 / ${graph.summary.edges} 边`,
    });
    return {
      available: false,
      status: 'empty',
      graph,
      path: null,
      stale: false,
      staleReasons: [],
      note: '没有索引到可用的接口、方法、前端函数或 SQL；请检查后端/前端源码目录',
    };
  }
  const file = await saveGraph(graphsDir, graph);
  progress({
    label: '代码图谱已生成',
    status: 'done',
    detail: `${graph.summary.nodes} 节点 / ${graph.summary.edges} 边`,
  });
  return {
    available: true,
    status: 'built',
    graph,
    path: file,
    overlay: loadedOverlay.overlay,
    overlayStats,
    stale: false,
    staleReasons: [],
    note: `已生成代码图谱：${graph.summary.nodes} 个节点、${graph.summary.edges} 条边`
      + (loadedOverlay.found ? `（含 Agent 增量 ${overlayStats.mergedNodes} 节点 / ${overlayStats.mergedEdges} 边）` : ''),
  };
}

/**
 * Load the current workspace graph, or build it once if missing. A build
 * failure degrades to "graph unavailable" and must never fail the diagnosis.
 */
export async function ensureGraphForDiagnosis({
  graphsDir,
  roots,
  transparentWrappers = [],
  onProgress = null,
} = {}) {
  if (!graphsDir) {
    return { available: false, status: 'missing', graph: null, note: '未配置图谱缓存目录' };
  }
  const normalizedRoots = normalizeGraphRoots(roots);
  if (!normalizedRoots.backendRoot && !normalizedRoots.frontendRoot) {
    return { available: false, status: 'missing', graph: null, note: '未配置源码目录' };
  }
  const key = graphKey(normalizedRoots);
  try {
    const loaded = await loadGraph(graphsDir, normalizedRoots);
    let staleFallback = null;
    let autoRebuild = false;
    if (loaded.found && isUsableGraph(loaded.graph)) {
      const stale = await graphStaleInfo(loaded.graph, normalizedRoots);
      if (!stale.stale) {
        return {
          available: true,
          status: 'reused',
          graph: loaded.graph,
          path: loaded.path,
          stale: false,
          staleReasons: [],
          note: '已复用代码图谱',
        };
      }
      autoRebuild = true;
      staleFallback = {
        available: true,
        status: 'reused',
        graph: loaded.graph,
        path: loaded.path,
        stale: true,
        staleReasons: stale.reasons,
        changedFiles: stale.changedFiles ?? [],
      };
      onProgress?.({
        label: '代码图谱已过期，正在自动重建',
        status: 'start',
        detail: stale.changedFiles?.length
          ? stale.changedFiles.slice(0, 3).join(', ')
          : stale.reasons.join(', '),
      });
    }
    if (loaded.error || (loaded.found && !isUsableGraph(loaded.graph))) {
      // A corrupt or empty cache should not block diagnosis: rebuild once.
      onProgress?.({
        label: loaded.error ? '图谱缓存无效，正在重建' : '缓存图谱为空，正在重建',
        status: 'start',
        detail: loaded.error ?? null,
      });
    }
    if (inFlightBuilds.has(key)) return await inFlightBuilds.get(key);
    const task = buildStaticGraph({ graphsDir, roots: normalizedRoots, transparentWrappers, onProgress })
      .then((bundle) => (bundle.available
        ? {
            ...bundle,
            note: autoRebuild
              ? `源码已变化，已自动重建代码图谱：${bundle.graph.summary.nodes} 个节点、${bundle.graph.summary.edges} 条边`
              : `首次诊断已自动生成代码图谱：${bundle.graph.summary.nodes} 个节点、${bundle.graph.summary.edges} 条边；后续诊断将直接复用`,
          }
        : {
            ...bundle,
            note: bundle.note ?? '未索引到可用图谱，本次诊断使用源码搜索',
          }))
      .catch((error) => (staleFallback
        ? {
            ...staleFallback,
            note: `代码图谱已过期，自动重建失败，沿用旧图：${error?.message ?? error}`,
          }
        : {
            available: false,
            status: 'error',
            graph: null,
            error: error?.message ?? String(error),
            note: `自动生成代码图谱失败，本次诊断退回源码搜索：${error?.message ?? error}`,
          }))
      .finally(() => inFlightBuilds.delete(key));
    inFlightBuilds.set(key, task);
    return await task;
  } catch (error) {
    return {
      available: false,
      status: 'error',
      graph: null,
      error: error?.message ?? String(error),
      note: `检查代码图谱失败，本次诊断退回源码搜索：${error?.message ?? error}`,
    };
  }
}

/** Load an existing graph without building (used by the viewer and APIs). */
export async function loadWorkspaceGraph({ graphsDir, roots } = {}) {
  const normalizedRoots = normalizeGraphRoots(roots);
  if (!graphsDir || (!normalizedRoots.backendRoot && !normalizedRoots.frontendRoot)) {
    return { available: false, status: 'missing', graph: null, path: graphFilePath(graphsDir ?? '.', normalizedRoots) };
  }
  const loaded = await loadGraph(graphsDir, normalizedRoots);
  if (!loaded.found || !isUsableGraph(loaded.graph)) {
    return {
      available: false,
      status: loaded.error ? 'error' : (loaded.found ? 'empty' : 'missing'),
      graph: null,
      path: loaded.path,
      error: loaded.error ?? null,
      note: loaded.found ? '缓存图谱为空，请重新生成' : null,
    };
  }
  const stale = await graphStaleInfo(loaded.graph, normalizedRoots);
  return {
    available: true,
    status: 'reused',
    graph: loaded.graph,
    path: loaded.path,
    stale: stale.stale,
    staleReasons: stale.reasons,
    note: stale.stale ? '源码可能有更新，建议重新生成图谱' : null,
  };
}

export function summarizeGraphEvidence(bundle) {
  const info = describeGraph(bundle, { includePath: false });
  if (info.available && (info.summary?.endpoints ?? 0) === 0) {
    const rpc = info.summary?.rpcEntries ?? 0;
    info.note = rpc > 0
      ? `图谱未包含 HTTP endpoint，包含 ${rpc} 个 RPC/外部入口；请使用 find_entries / trace_symbol 从服务方法定位`
      : '图谱未包含 HTTP endpoint；请使用 trace_symbol 从服务方法/堆栈定位，或检查 RPC 注解/XML 配置';
  }
  return info;
}

import { stat } from 'node:fs/promises';
import path from 'node:path';
import { resolveFrontendProjectRoot } from '../core/frontend-service.mjs';
import { assembleGraph } from './schema.mjs';
import { indexJava } from './java-index.mjs';
import { indexWeb } from './web-index.mjs';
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
export async function buildStaticGraph({ graphsDir, roots, onProgress = null } = {}) {
  const normalizedRoots = normalizeGraphRoots(roots);
  if (!graphsDir) throw new Error('graphsDir is required');
  if (!normalizedRoots.backendRoot && !normalizedRoots.frontendRoot) {
    throw new Error('未配置后端或前端源码目录，无法生成代码图谱');
  }
  const progress = progressForward(onProgress);
  const startedAt = Date.now();
  progress({ label: '生成代码图谱', status: 'start', detail: 'static-index' });

  let backend = { nodes: [], edges: [], stats: {}, warnings: [] };
  if (normalizedRoots.backendRoot) {
    backend = await indexJava({
      backendRoot: normalizedRoots.backendRoot,
      onProgress: (event) => progress({ ...event, detail: 'backend' }),
    });
  }
  let frontend = { nodes: [], edges: [], stats: {}, warnings: [] };
  if (normalizedRoots.frontendRoot) {
    frontend = await indexWeb({
      frontendRoot: normalizedRoots.frontendRoot,
      backendGraph: { nodes: backend.nodes, edges: backend.edges },
      onProgress: (event) => progress({ ...event, detail: 'frontend' }),
    });
  }

  const head = normalizedRoots.backendRoot ? await gitHead(normalizedRoots.backendRoot) : null;
  const graph = assembleGraph(
    [...backend.nodes, ...frontend.nodes],
    [...backend.edges, ...frontend.edges],
    {
      roots: normalizedRoots,
      meta: {
        builder: 'static',
        buildMs: Date.now() - startedAt,
        gitHead: head,
        stats: {
          backend: backend.stats,
          frontend: frontend.stats,
        },
        warnings: [...(backend.warnings ?? []), ...(frontend.warnings ?? [])].slice(0, 20),
      },
    },
  );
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
    stale: false,
    staleReasons: [],
    note: `已生成代码图谱：${graph.summary.nodes} 个节点、${graph.summary.edges} 条边`,
  };
}

/**
 * Load the current workspace graph, or build it once if missing. A build
 * failure degrades to "graph unavailable" and must never fail the diagnosis.
 */
export async function ensureGraphForDiagnosis({ graphsDir, roots, onProgress = null } = {}) {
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
    if (loaded.found) {
      const stale = await graphStaleInfo(loaded.graph, normalizedRoots);
      return {
        available: true,
        status: 'reused',
        graph: loaded.graph,
        path: loaded.path,
        stale: stale.stale,
        staleReasons: stale.reasons,
        note: stale.stale
          ? '已复用代码图谱；源码可能有更新，可在“图谱”菜单重新生成'
          : '已复用代码图谱',
      };
    }
    if (loaded.error) {
      // A corrupt cache should not block diagnosis: rebuild once.
      onProgress?.({ label: '图谱缓存无效，正在重建', status: 'start', detail: loaded.error });
    }
    if (inFlightBuilds.has(key)) return await inFlightBuilds.get(key);
    const task = buildStaticGraph({ graphsDir, roots: normalizedRoots, onProgress })
      .then((bundle) => ({
        ...bundle,
        note: `首次诊断已自动生成代码图谱：${bundle.graph.summary.nodes} 个节点、${bundle.graph.summary.edges} 条边；后续诊断将直接复用`,
      }))
      .catch((error) => ({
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
  if (!loaded.found) {
    return {
      available: false,
      status: loaded.error ? 'error' : 'missing',
      graph: null,
      path: loaded.path,
      error: loaded.error ?? null,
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
  return describeGraph(bundle, { includePath: false });
}

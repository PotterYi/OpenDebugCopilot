import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { summarizeGraph, validateGraph } from './schema.mjs';
import { checkSourceSignatures } from './source-signature.mjs';

const execFileAsync = promisify(execFile);
const KEY_LENGTH = 16;
const GIT_HEAD_TTL_MS = 5000;
const gitHeadCache = new Map();

function normalizedRoot(value) {
  if (!value) return '';
  const resolved = path.resolve(String(value));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function normalizeGraphRoots(roots = {}) {
  return {
    backendRoot: roots.backendRoot ? path.resolve(String(roots.backendRoot)) : null,
    frontendRoot: roots.frontendRoot ? path.resolve(String(roots.frontendRoot)) : null,
    extraRoots: Array.isArray(roots.extraRoots) ? roots.extraRoots.map((item) => path.resolve(String(item))) : [],
  };
}

/** Stable cache key for one workspace (backend + frontend roots). */
export function graphKey(roots = {}) {
  const normalized = normalizeGraphRoots(roots);
  const parts = [normalized.backendRoot, normalized.frontendRoot, ...normalized.extraRoots]
    .map((item) => normalizedRoot(item));
  return createHash('sha1').update(parts.join('|')).digest('hex').slice(0, KEY_LENGTH);
}

export function graphFilePath(graphsDir, roots) {
  return path.join(path.resolve(graphsDir), `${graphKey(roots)}.json`);
}

export async function gitHead(root) {
  const normalized = normalizedRoot(root);
  if (!normalized) return null;
  const cached = gitHeadCache.get(normalized);
  if (cached && Date.now() - cached.at < GIT_HEAD_TTL_MS) return cached.value;
  let value = null;
  try {
    const { stdout } = await execFileAsync('git', ['-C', path.resolve(root), 'rev-parse', 'HEAD'], {
      timeout: 4000,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    });
    value = String(stdout ?? '').trim() || null;
  } catch {
    value = null;
  }
  gitHeadCache.set(normalized, { at: Date.now(), value });
  return value;
}

export async function saveGraph(graphsDir, graph) {
  const validation = validateGraph(graph);
  if (!validation.ok) throw new Error(`invalid graph: ${validation.error}`);
  const file = graphFilePath(graphsDir, graph.roots ?? {});
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(graph)}\n`, 'utf8');
  await rename(tmp, file);
  return file;
}

export async function loadGraph(graphsDir, roots) {
  const file = graphFilePath(graphsDir, roots);
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { found: false, path: file, graph: null };
    return { found: false, path: file, graph: null, error: `读取图谱失败：${error?.message ?? error}` };
  }
  try {
    const graph = JSON.parse(text);
    const validation = validateGraph(graph);
    if (!validation.ok) return { found: false, path: file, graph: null, error: `图谱格式无效：${validation.error}` };
    return { found: true, path: file, graph };
  } catch (error) {
    return { found: false, path: file, graph: null, error: `图谱解析失败：${error?.message ?? error}` };
  }
}

export async function graphStaleInfo(graph, roots = {}) {
  const reasons = [];
  const changedFiles = [];
  if (!graph?.roots) return { stale: false, reasons, changedFiles };
  const current = normalizeGraphRoots(roots);
  if (normalizedRoot(graph.roots.backendRoot) !== normalizedRoot(current.backendRoot)) {
    reasons.push('backend-root-changed');
  }
  if (normalizedRoot(graph.roots.frontendRoot) !== normalizedRoot(current.frontendRoot)) {
    reasons.push('frontend-root-changed');
  }
  const builtHead = graph.meta?.gitHead ?? null;
  if (builtHead && current.backendRoot) {
    const head = await gitHead(current.backendRoot);
    if (head && head !== builtHead) reasons.push('git-head-changed');
  }
  const sources = graph.meta?.sources ?? {};
  for (const [key, root] of [['backend', current.backendRoot], ['frontend', current.frontendRoot]]) {
    if (!root || !sources[key]) continue;
    const check = await checkSourceSignatures(sources[key]);
    if (check.changed) {
      reasons.push(`${key}-source-changed`);
      changedFiles.push(...check.files.map((file) => `${key}:${file}`));
    }
  }
  const generatedAt = Date.parse(graph.generatedAt ?? '');
  if (Number.isFinite(generatedAt)) {
    for (const [key, root] of [['backend', current.backendRoot], ['frontend', current.frontendRoot]]) {
      if (!root) continue;
      try {
        const info = await stat(root);
        if (info.mtimeMs > generatedAt + 1000) reasons.push(`${key}-root-modified`);
      } catch {
        // A missing root is reported by the build layer, not as staleness.
      }
    }
  }
  return { stale: reasons.length > 0, reasons, changedFiles: [...new Set(changedFiles)].slice(0, 20) };
}

/**
 * Public, redaction-safe view of a graph without the node/edge bodies.
 */
export function describeGraph(bundle, { includePath = true } = {}) {
  if (!bundle) return { available: false, status: 'missing', summary: null };
  if (!bundle.available) {
    return {
      available: false,
      status: bundle.status ?? 'error',
      error: bundle.error ?? null,
      message: bundle.message ?? null,
      summary: bundle.graph ? summarizeGraph(bundle.graph) : null,
      note: bundle.note ?? null,
      cancelled: Boolean(bundle.cancelled),
    };
  }
  const summary = bundle.graph?.summary ?? summarizeGraph(bundle.graph ?? {});
  return {
    available: true,
    status: bundle.status ?? 'reused',
    summary,
    generatedAt: bundle.graph?.generatedAt ?? summary.generatedAt ?? null,
    roots: bundle.graph?.roots ?? null,
    meta: bundle.graph?.meta
      ? {
          builder: bundle.graph.meta.builder ?? null,
          buildMs: bundle.graph.meta.buildMs ?? null,
          gitHead: bundle.graph.meta.gitHead ?? null,
          stats: bundle.graph.meta.stats ?? null,
          warnings: Array.isArray(bundle.graph.meta.warnings) ? bundle.graph.meta.warnings.slice(0, 5) : [],
          agent: bundle.graph.meta.agent ?? null,
          overlay: bundle.graph.meta.overlay ?? null,
        }
      : null,
    stale: Boolean(bundle.stale),
    staleReasons: bundle.staleReasons ?? [],
    ...(includePath && bundle.path ? { path: bundle.path } : {}),
    note: bundle.note ?? null,
    cancelled: Boolean(bundle.cancelled),
  };
}

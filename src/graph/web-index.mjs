import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  apiCallNodeId,
  frontendFileNodeId,
  normalizeRoutePath,
} from './schema.mjs';

const WEB_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue']);
const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.tmp', 'runs', 'dist', 'build', 'out', 'coverage',
  '.idea', '.vscode', '.next', '.nuxt', 'vendor', 'unpackage',
]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const PROXY_PREFIXES = ['/prod-api', '/dev-api', '/stage-api', '/api'];

const normalizeRel = (value) => String(value ?? '').split('\\').join('/');
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

function lineAt(starts, index) {
  let low = 0;
  let high = starts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (starts[mid] <= index) low = mid + 1;
    else high = mid - 1;
  }
  return high + 1;
}

/**
 * Replace JS comments with spaces, keeping string/template literal contents
 * (URLs live there). Offsets are preserved so line numbers remain valid.
 */
function maskJsComments(text) {
  const chars = text.split('');
  const blank = (index) => {
    if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' ';
  };
  let state = 'code';
  for (let i = 0; i < chars.length; i += 1) {
    const c = chars[i];
    const next = chars[i + 1];
    if (state === 'code') {
      if (c === '/' && next === '/') {
        state = 'line';
        blank(i);
        blank(i + 1);
        i += 1;
      } else if (c === '/' && next === '*') {
        state = 'block';
        blank(i);
        blank(i + 1);
        i += 1;
      } else if (c === '"' || c === "'" || c === '`') {
        state = c;
      }
    } else if (state === 'line') {
      if (c === '\n') state = 'code';
      else blank(i);
    } else if (state === 'block') {
      if (c === '*' && next === '/') {
        blank(i);
        blank(i + 1);
        i += 1;
        state = 'code';
      } else {
        blank(i);
      }
    } else {
      // Inside a quoted/template string.
      if (c === '\\') i += 1;
      else if (c === state) state = 'code';
    }
  }
  return chars.join('');
}

async function walk(root, predicate, limit) {
  const out = [];
  const queue = [path.resolve(root)];
  while (queue.length > 0 && out.length < limit) {
    const dir = queue.shift();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (out.length >= limit) break;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !IGNORED_DIRS.has(entry.name)) queue.push(absolute);
      } else if (entry.isFile() && predicate(entry.name)) {
        out.push(absolute);
      }
    }
  }
  return out;
}

async function readText(file) {
  const info = await stat(file);
  if (info.size > MAX_FILE_BYTES) return null;
  return readFile(file, 'utf8');
}

function resolveImport(spec, fromRelative, fileSet) {
  if (!spec || typeof spec !== 'string') return null;
  let candidate = null;
  let confidence = 'high';
  const aliasRoots = ['src', ''];
  let candidates = [];
  if (spec.startsWith('./') || spec.startsWith('../')) {
    candidate = path.posix.normalize(path.posix.join(path.posix.dirname(`/${fromRelative}`), spec)).replace(/^\/+/, '');
    candidates = [candidate];
  } else if (spec.startsWith('@/') || spec.startsWith('~@/')) {
    const rest = spec.startsWith('~@/') ? spec.slice(3) : spec.slice(2);
    candidates = aliasRoots.map((prefix) => (prefix ? `${prefix}/${rest}` : rest));
    confidence = 'medium';
  } else {
    return null;
  }
  const attempts = [];
  for (const item of candidates) {
    attempts.push(item);
    const ext = path.posix.extname(item);
    if (!ext) {
      for (const addition of WEB_EXTS) attempts.push(`${item}${addition}`);
    }
    for (const addition of WEB_EXTS) attempts.push(`${item}/index${addition}`);
  }
  for (const attempt of attempts) {
    if (fileSet.has(attempt)) return { file: attempt, confidence };
  }
  return null;
}

function extractImports(text) {
  const out = [];
  const patterns = [
    /\bimport\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+[^'";]*?\s+from\s+['"]([^'"]+)['"]/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null) {
      out.push({ spec: match[1], index: match.index });
    }
  }
  return out;
}

function cleanCallPath(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (/^(?:data|blob|about|mailto|javascript):/i.test(text)) return '';
  return normalizeRoutePath(text);
}

function extractApiCalls(text) {
  const calls = [];
  const push = (method, raw, index, source) => {
    const route = cleanCallPath(raw);
    if (!route || route === '/') return;
    calls.push({
      method: String(method || 'GET').toUpperCase(),
      raw: String(raw ?? '').trim().slice(0, 300),
      path: route,
      index,
      source,
    });
  };

  // axios.get('/x'), request.post(`/x`), http.delete('/x')
  const methodCall = /\b(?:axios|request|http|service|api)\s*\.\s*(get|post|put|delete|patch|head|options)\s*\(\s*(['"`])([^'"`]+)\2/gi;
  let match;
  while ((match = methodCall.exec(text)) !== null) {
    push(match[1], match[3], match.index, 'method-call');
  }

  // axios({ url: '/x', method: 'post' }) / request({ url, method })
  const objectCall = /\b(?:axios|request|http|service|api)\s*\(\s*\{([\s\S]{0,800}?)\}\s*\)/gi;
  while ((match = objectCall.exec(text)) !== null) {
    const body = match[1];
    const urlMatch = /\burl\s*:\s*(['"`])([^'"`]+)\1/i.exec(body);
    if (!urlMatch) continue;
    const methodMatch = /\bmethod\s*:\s*(['"`])([a-z]+)\1/i.exec(body);
    push(methodMatch?.[2] ?? 'GET', urlMatch[2], match.index, 'object-call');
  }

  // fetch('/x', { method: 'POST' })
  const fetchCall = /\bfetch\s*\(\s*(['"`])([^'"`]+)\1(?:\s*,\s*\{([\s\S]{0,400}?)\})?/gi;
  while ((match = fetchCall.exec(text)) !== null) {
    const methodMatch = match[3] ? /\bmethod\s*:\s*(['"`])([a-z]+)\1/i.exec(match[3]) : null;
    push(methodMatch?.[2] ?? 'GET', match[2], match.index, 'fetch');
  }

  // A bare url+method object is a common wrapper shape.
  const bareObject = /\{\s*url\s*:\s*(['"`])([^'"`]+)\1([\s\S]{0,160}?)method\s*:\s*(['"`])([a-z]+)\4/gi;
  while ((match = bareObject.exec(text)) !== null) {
    push(match[5], match[2], match.index, 'url-object');
  }

  const seen = new Set();
  return calls.filter((call) => {
    const key = `${call.index}|${call.method}|${call.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function pathToRegex(route) {
  const segments = route.split('/').filter(Boolean);
  const pattern = segments
    .map((segment) => (segment.startsWith(':') ? '[^/]+' : escapeRe(segment)))
    .join('/');
  return new RegExp(`^/${pattern}$`, 'i');
}

function matchEndpoint(endpoints, method, callPath) {
  const upper = String(method || 'GET').toUpperCase();
  const candidates = endpoints.filter((endpoint) => endpoint.http === upper || endpoint.http === 'ANY');
  const exact = candidates.find((endpoint) => endpoint.path === callPath);
  if (exact) return [{ endpoint: exact, confidence: 'high', reason: 'exact-path' }];

  for (const prefix of PROXY_PREFIXES) {
    if (callPath.startsWith(`${prefix}/`)) {
      const stripped = callPath.slice(prefix.length);
      const hit = candidates.find((endpoint) => endpoint.path === stripped);
      if (hit) return [{ endpoint: hit, confidence: 'high', reason: 'proxy-prefix' }];
    }
  }

  const wildcard = candidates.filter((endpoint) => {
    if (!endpoint.path.includes(':')) return false;
    return pathToRegex(endpoint.path).test(callPath);
  });
  if (wildcard.length === 1) return [{ endpoint: wildcard[0], confidence: 'high', reason: 'param-path' }];
  if (wildcard.length > 1) {
    return wildcard.slice(0, 3).map((endpoint) => ({ endpoint, confidence: 'medium', reason: 'ambiguous-param-path' }));
  }

  const suffix = candidates
    .filter((endpoint) => callPath.endsWith(endpoint.path) && callPath.length > endpoint.path.length)
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (suffix) return [{ endpoint: suffix, confidence: 'medium', reason: 'path-suffix' }];

  return [];
}

/**
 * Build the frontend half of the graph: files, import edges, fetch/axios/
 * request call sites and edges to the matching Spring endpoints.
 */
export async function indexWeb({
  frontendRoot,
  backendGraph = null,
  maxFiles = 12000,
  onProgress = null,
} = {}) {
  if (!frontendRoot) return { nodes: [], edges: [], stats: { files: 0 }, warnings: ['frontend root is not configured'] };
  const warnings = [];
  let resolvedRoot;
  try {
    resolvedRoot = path.resolve(frontendRoot);
    const info = await stat(resolvedRoot);
    if (!info.isDirectory()) throw new Error('not a directory');
  } catch (error) {
    return { nodes: [], edges: [], stats: { files: 0 }, warnings: [`frontend root unavailable: ${error?.message ?? error}`] };
  }

  onProgress?.({ label: '扫描前端源码', status: 'start' });
  const files = await walk(resolvedRoot, (name) => WEB_EXTS.has(path.extname(name).toLowerCase()) && !name.includes('.min.'), maxFiles);
  const relativeFiles = files.map((file) => normalizeRel(path.relative(resolvedRoot, file)));
  const fileSet = new Set(relativeFiles);

  const nodes = [];
  const edges = [];
  const nodeIds = new Set();
  const addNode = (node) => {
    if (!node?.id || nodeIds.has(node.id)) return false;
    nodeIds.add(node.id);
    nodes.push(node);
    return true;
  };

  for (const relative of relativeFiles) {
    addNode({
      id: frontendFileNodeId(relative),
      kind: 'file',
      name: path.posix.basename(relative),
      file: relative,
      meta: { language: path.posix.extname(relative).slice(1), root: 'frontend' },
    });
  }

  const endpoints = (backendGraph?.nodes ?? [])
    .filter((node) => node.kind === 'endpoint')
    .map((node) => ({
      id: node.id,
      http: String(node.meta?.http ?? node.name.split(' ')[0] ?? 'ANY').toUpperCase(),
      path: String(node.meta?.path ?? node.name.split(' ').slice(1).join(' ') ?? ''),
      file: node.file,
      line: node.line,
      name: node.name,
    }));

  let importCount = 0;
  let apiCalls = 0;
  let matchedCalls = 0;
  let seq = 0;
  for (let index = 0; index < files.length; index += 1) {
    const relative = relativeFiles[index];
    const text = await readText(files[index]).catch(() => null);
    if (!text) continue;
    const masked = maskJsComments(text);
    const starts = lineStarts(text);
    for (const item of extractImports(masked)) {
      const resolved = resolveImport(item.spec, relative, fileSet);
      if (!resolved) continue;
      importCount += 1;
      edges.push({
        from: frontendFileNodeId(relative),
        to: frontendFileNodeId(resolved.file),
        kind: 'imports',
        confidence: resolved.confidence,
        reason: resolved.confidence === 'high' ? 'relative-import' : 'alias-import',
        file: relative,
        line: lineAt(starts, item.index),
      });
    }

    const seenCalls = new Set();
    for (const call of extractApiCalls(masked)) {
      const line = lineAt(starts, call.index);
      const callKey = `${line}|${call.method}|${call.path}`;
      if (seenCalls.has(callKey)) continue;
      seenCalls.add(callKey);
      seq += 1;
      apiCalls += 1;
      const id = apiCallNodeId(relative, line, seq);
      addNode({
        id,
        kind: 'api-call',
        name: `${call.method} ${call.path}`,
        file: relative,
        line,
        meta: { method: call.method, path: call.path, raw: call.raw, source: call.source },
      });
      edges.push({
        from: frontendFileNodeId(relative),
        to: id,
        kind: 'defines',
        confidence: 'high',
        reason: 'static-string',
        file: relative,
        line,
      });
      const matches = matchEndpoint(endpoints, call.method, call.path);
      if (matches.length > 0) matchedCalls += 1;
      for (const hit of matches) {
        edges.push({
          from: id,
          to: hit.endpoint.id,
          kind: 'http-calls',
          confidence: hit.confidence,
          reason: hit.reason,
          file: relative,
          line,
          meta: {
            callPath: call.path,
            endpointPath: hit.endpoint.path,
            method: call.method,
          },
        });
      }
    }
  }

  onProgress?.({ label: '前端索引完成', status: 'done' });
  return {
    nodes,
    edges,
    stats: { files: files.length, imports: importCount, apiCalls, matchedCalls },
    warnings,
  };
}

import { normalizeRoutePath, summarizeGraph } from './schema.mjs';

const CACHE = new WeakMap();
const NOISE_CLASS_NAMES = new Set([
  'ResultModel', 'AjaxResult', 'CommonResult', 'BaseResult', 'Result', 'ResultUtil',
  'ResultData', 'ResultInfo', 'ResultVo', 'ApiResult', 'RpcResult', 'PageResult',
  'ResponseEntity', 'ResponseData', 'R', 'StringUtils', 'ObjectUtils', 'CollectionUtils',
  'Assert', 'Logger', 'LoggerFactory', 'Log', 'Stream', 'Collectors',
]);
const NOISE_PACKAGE_RE = /(?:^|\.)(?:java|javax|jakarta|org\.springframework|org\.apache\.ibatis|com\.baomidou|lombok|org\.slf4j|com\.fasterxml|com\.alibaba\.fastjson)(?:\.|$)/i;

function nodeClassName(node) {
  if (!node) return '';
  if (node.id.startsWith('java:')) return node.id.slice(5).split('#')[0];
  if (node.id.startsWith('class:')) return node.id.slice(6);
  return String(node.name ?? node.id).split('#')[0];
}

function isNoiseNode(node) {
  if (!node || !['class', 'method', 'function'].includes(node.kind)) return false;
  const className = nodeClassName(node);
  if (NOISE_PACKAGE_RE.test(className)) return true;
  const simple = className.split('.').pop();
  return NOISE_CLASS_NAMES.has(simple);
}

function nodePriority(node) {
  if (!node) return 0;
  if (node.kind === 'sql') return 100;
  if (node.kind === 'table') return 90;
  if (node.kind === 'method' || node.kind === 'function') {
    const stereotype = node.meta?.stereotype;
    let score = stereotype === 'service' ? 80
      : stereotype === 'mapper' ? 76
        : stereotype === 'repository' ? 72
          : stereotype === 'provider' ? 68
            : stereotype === 'controller' ? 8
              : 30;
    const file = String(node.file ?? '').toLowerCase();
    if (/(?:^|\/)(?:service|manager|biz|mapper)(?:\/|$)/.test(file)) score += 12;
    if (/(?:^|\/)(?:util|utils|common|framework|config|domain|dto|vo|entity)(?:\/|$)/.test(file)) score -= 15;
    return score;
  }
  return node.kind === 'class' ? 5 : 0;
}

const CHAIN_EDGE_KINDS = new Set(['handled-by', 'calls', 'implements', 'sql-of', 'reads', 'writes', 'http-calls']);

function escapeRe(text) {
  return String(text ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function routeToRegex(route) {
  return new RegExp(`^${String(route)
    .split('/')
    .map((segment) => (segment.startsWith(':') ? '[^/]+' : escapeRe(segment)))
    .join('/')}$`, 'i');
}

function routeMatchesPath(route, path) {
  const regex = routeToRegex(route);
  if (regex.test(path)) return true;
  const segments = String(path).split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    if (regex.test(`/${segments.slice(i).join('/')}`)) return true;
  }
  return false;
}

export function buildGraphIndex(graph = {}) {
  const nodesById = new Map();
  const outgoing = new Map();
  const incoming = new Map();
  for (const node of graph.nodes ?? []) nodesById.set(node.id, node);
  for (const edge of graph.edges ?? []) {
    if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
    outgoing.get(edge.from).push(edge);
    if (!incoming.has(edge.to)) incoming.set(edge.to, []);
    incoming.get(edge.to).push(edge);
  }
  const endpoints = (graph.nodes ?? []).filter((node) => node.kind === 'endpoint');
  const entries = (graph.nodes ?? []).filter((node) => node.kind === 'entry');
  const classesBySimple = new Map();
  const methodsByName = new Map();
  const nodesByFile = new Map();
  for (const node of graph.nodes ?? []) {
    if (node.file) {
      if (!nodesByFile.has(node.file)) nodesByFile.set(node.file, []);
      nodesByFile.get(node.file).push(node);
    }
    if (node.kind === 'class') {
      const simple = node.meta?.simpleName ?? node.name.split('.').pop();
      if (!classesBySimple.has(simple)) classesBySimple.set(simple, []);
      classesBySimple.get(simple).push(node);
    }
    if (node.kind === 'method') {
      const name = node.name.includes('#') ? node.name.split('#').pop().replace(/@L\d+$/, '') : node.name;
      if (!methodsByName.has(name)) methodsByName.set(name, []);
      methodsByName.get(name).push(node);
    }
  }
  return {
    graph,
    nodesById,
    outgoing,
    incoming,
    endpoints,
    entries,
    classesBySimple,
    methodsByName,
    nodesByFile,
  };
}

function indexOf(graph) {
  let cached = CACHE.get(graph);
  if (!cached) {
    cached = buildGraphIndex(graph);
    CACHE.set(graph, cached);
  }
  return cached;
}

function pickMeta(node) {
  const meta = node.meta ?? {};
  const out = {};
  for (const key of ['stereotype', 'http', 'path', 'controller', 'handler', 'tables', 'namespace', 'statementId', 'statementType', 'method', 'raw', 'language', 'signature', 'params', 'exported', 'defaultExport', 'fnKind', 'startLine', 'endLine', 'returnType']) {
    if (meta[key] !== undefined) out[key] = meta[key];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function compactNode(node) {
  if (!node) return null;
  return {
    id: node.id,
    kind: node.kind,
    name: node.name,
    ...(node.file ? { file: node.file } : {}),
    ...(node.line ? { line: node.line } : {}),
    ...(pickMeta(node) ? { meta: pickMeta(node) } : {}),
  };
}

function compactEdge(edge) {
  return {
    from: edge.from,
    to: edge.to,
    kind: edge.kind,
    confidence: edge.confidence,
    reason: edge.reason,
    ...(edge.file ? { file: edge.file } : {}),
    ...(edge.line ? { line: edge.line } : {}),
    ...(edge.meta ? { meta: edge.meta } : {}),
  };
}

const READ_PLAN_MAX = 12;
const READ_PLAN_KINDS = new Set(['method', 'function', 'sql']);

function readPlanRole(node) {
  if (node?.kind === 'sql') return 'sql';
  if (node?.kind === 'function') return 'frontend';
  if (node?.kind === 'method') {
    const stereotype = String(node.meta?.stereotype ?? '').toLowerCase();
    if (stereotype === 'controller') return 'controller';
    if (stereotype === 'service') return 'service';
    if (stereotype === 'mapper' || stereotype === 'repository') return 'mapper';
    return 'method';
  }
  return node?.kind ?? 'node';
}

/**
 * Ordered read list for the agent: controller -> service/impl -> mapper -> sql.
 * Keeps `nodeId` (not `id`/`kind`) so compressGraphToolResult does not replace
 * the whole entry with a node handle.
 */
function buildReadPlan(nodes = [], { max = READ_PLAN_MAX } = {}) {
  const items = [];
  const seen = new Set();
  let truncated = false;
  for (const node of nodes) {
    if (!node || !READ_PLAN_KINDS.has(node.kind) || !node.file) continue;
    const startLine = Number(node.meta?.startLine ?? node.line);
    if (!Number.isFinite(startLine) || startLine <= 0) continue;
    let endLine = Number(node.meta?.endLine);
    if (!Number.isFinite(endLine) || endLine < startLine) endLine = null;
    const key = `${node.id ?? ''}|${node.file}|${startLine}|${endLine ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (items.length >= max) {
      truncated = true;
      break;
    }
    const item = {
      role: readPlanRole(node),
      nodeId: node.id ?? null,
      name: node.name ?? null,
      file: node.file,
      line: Number(node.line) || startLine,
      startLine,
      endLine,
    };
    if (node.kind === 'sql') {
      if (node.meta?.statementId) item.statementId = node.meta.statementId;
      if (node.meta?.statementType) item.statementType = node.meta.statementType;
    } else if (node.meta?.signature) {
      item.signature = node.meta.signature;
      const name = String(node.name ?? '');
      if (name.includes('#')) item.method = name.split('#').pop();
    }
    items.push(item);
  }
  return {
    items: items.map((item, index) => ({ order: index + 1, ...item })),
    truncated,
  };
}

function handlerBrief(handler) {
  if (!handler) return null;
  return {
    id: handler.id,
    name: handler.name,
    file: handler.file,
    line: handler.line,
    ...(Number.isFinite(Number(handler.meta?.startLine)) ? { startLine: Number(handler.meta.startLine) } : {}),
    ...(Number.isFinite(Number(handler.meta?.endLine)) ? { endLine: Number(handler.meta.endLine) } : {}),
    ...(handler.meta?.signature ? { signature: handler.meta.signature } : {}),
  };
}

function endpointShape(index, node) {
  const incoming = index.incoming.get(node.id) ?? [];
  const outgoing = index.outgoing.get(node.id) ?? [];
  const handlerEdge = outgoing.find((edge) => edge.kind === 'handled-by');
  const handler = handlerEdge ? index.nodesById.get(handlerEdge.to) : null;
  const chain = handler ? forwardChain(index, handler.id) : [];
  const readPlan = buildReadPlan([handler, ...chain.map((step) => step.node)]);
  const callers = incoming
    .filter((edge) => edge.kind === 'http-calls')
    .map((edge) => {
      const caller = index.nodesById.get(edge.from);
      if (!caller) return null;
      const viaFunctions = (index.incoming.get(caller.id) ?? [])
        .filter((item) => item.kind === 'calls')
        .map((item) => {
          const fn = index.nodesById.get(item.from);
          if (!fn) return null;
          return {
            id: fn.id,
            name: fn.name,
            file: fn.file,
            line: fn.line,
            kind: fn.kind,
            ...(Number.isFinite(Number(fn.meta?.startLine)) ? { startLine: Number(fn.meta.startLine) } : {}),
            ...(Number.isFinite(Number(fn.meta?.endLine)) ? { endLine: Number(fn.meta.endLine) } : {}),
            ...(fn.meta?.signature ? { signature: fn.meta.signature } : {}),
          };
        })
        .filter(Boolean)
        .slice(0, 5);
      return {
        file: caller.file,
        line: caller.line,
        method: caller.meta?.method ?? null,
        path: caller.meta?.path ?? null,
        raw: caller.meta?.raw ?? null,
        confidence: edge.confidence,
        reason: edge.reason,
        ...(viaFunctions.length ? { viaFunctions } : {}),
      };
    })
    .filter(Boolean)
    .slice(0, 5);
  return {
    id: node.id,
    method: node.meta?.http ?? node.name.split(' ')[0] ?? 'ANY',
    path: node.meta?.path ?? node.name.split(' ').slice(1).join(' '),
    controller: node.meta?.controller ?? null,
    handler: handlerBrief(handler),
    file: node.file ?? null,
    line: node.line ?? null,
    frontendCallers: callers,
    chain,
    chainTruncated: Boolean(chain.truncated),
    readPlan: readPlan.items,
    ...(readPlan.truncated ? { readPlanTruncated: true } : {}),
  };
}

function entryShape(index, node) {
  const handlerEdge = (index.outgoing.get(node.id) ?? []).find((edge) => edge.kind === 'handled-by');
  const handler = handlerEdge ? index.nodesById.get(handlerEdge.to) : null;
  const chain = handler ? forwardChain(index, handler.id) : [];
  const readPlan = buildReadPlan([handler, ...chain.map((step) => step.node)]);
  return {
    id: node.id,
    protocol: node.meta?.protocol ?? 'rpc',
    target: node.meta?.service
      ? `${node.meta.service}#${node.meta.operation ?? ''}`
      : node.name,
    service: node.meta?.service ?? null,
    operation: node.meta?.operation ?? null,
    signature: node.meta?.signature ?? null,
    method: node.meta?.operation ?? null,
    path: null,
    controller: node.meta?.service ?? null,
    handler: handlerBrief(handler),
    file: node.file ?? null,
    line: node.line ?? null,
    frontendCallers: [],
    chain,
    chainTruncated: Boolean(chain.truncated),
    readPlan: readPlan.items,
    ...(readPlan.truncated ? { readPlanTruncated: true } : {}),
  };
}

/**
 * Generic external-entry lookup. HTTP endpoints and RPC service methods are
 * both exposed as "external request -> service method".
 */
export function findEntries(graph, { protocol = null, target = null, path: rawPath = null, method = null, keyword = null, limit = 3 } = {}) {
  const index = indexOf(graph);
  const protocolFilter = protocol ? String(protocol).toLowerCase() : null;
  const targetText = String(target ?? '').trim().toLowerCase();
  const keywordText = String(keyword ?? '').trim().toLowerCase();
  const queryPath = rawPath ? normalizeRoutePath(rawPath) : null;
  const items = [];
  let total = 0;
  let pathCapable = 0;
  let skippedNoPath = 0;
  const maxItems = Math.max(1, Math.min(Number(limit) || 3, 50));
  const pathMatches = (declaredPath, wantedPath) => {
    if (!declaredPath) return false;
    const declared = String(declaredPath).toLowerCase();
    const wanted = String(wantedPath).toLowerCase();
    if (declared === wanted) return true;
    if (declared.includes(':')) {
      return routeMatchesPath(declared, wanted);
    }
    return wanted.endsWith(declared) || declared.endsWith(wanted);
  };
  for (const node of index.graph.nodes ?? []) {
    if (node.kind !== 'endpoint' && node.kind !== 'entry') continue;
    const item = node.kind === 'endpoint' ? endpointShape(index, node) : entryShape(index, node);
    const protocolName = node.kind === 'endpoint' ? 'http' : String(node.meta?.protocol ?? 'rpc').toLowerCase();
    if (protocolFilter && protocolName !== protocolFilter) continue;
    if (method && node.kind === 'endpoint') {
      const declared = String(node.meta?.http ?? 'ANY').toUpperCase();
      if (declared !== String(method).toUpperCase() && declared !== 'ANY') continue;
    }
    if (queryPath) {
      const declaredPath = node.kind === 'endpoint' ? node.meta?.path : node.meta?.path;
      if (!declaredPath) {
        skippedNoPath += 1;
        continue;
      }
      pathCapable += 1;
      if (!pathMatches(declaredPath, queryPath)) continue;
    }
    if (targetText) {
      const searchTarget = node.kind === 'endpoint'
        ? `${item.path} ${item.method} ${item.controller ?? ''}`
        : `${item.service ?? ''}#${item.operation ?? ''} ${item.signature ?? ''}`;
      if (!searchTarget.toLowerCase().includes(targetText)) continue;
    }
    if (keywordText) {
      const haystack = `${item.target ?? ''} ${item.path ?? ''} ${item.service ?? ''} ${item.operation ?? ''} ${item.file ?? ''} ${node.name}`.toLowerCase();
      if (!haystack.includes(keywordText)) continue;
    }
    total += 1;
    if (items.length < maxItems) items.push({ ...item, protocol: protocolName });
  }
  const warning = queryPath && skippedNoPath > 0
    ? `path 只对 HTTP/REST 入口有效；已忽略 ${skippedNoPath} 个无路径 RPC 入口`
    : null;
  return {
    query: { protocol: protocolFilter, target: targetText || null, path: queryPath, method, keyword: keywordText || null },
    count: items.length,
    total,
    remaining: Math.max(0, total - items.length),
    items,
    ...(pathCapable > 0 ? { pathCapable } : {}),
    ...(skippedNoPath > 0 ? { skippedNoPath } : {}),
    ...(warning ? { warning } : {}),
  };
}

function forwardChain(index, startId, { maxDepth = 8, maxNodes = 32 } = {}) {
  const out = [];
  const seen = new Set([startId]);
  let frontier = [{ id: startId, depth: 0 }];
  let truncated = false;
  while (frontier.length > 0 && out.length < maxNodes) {
    const next = [];
    for (const item of frontier) {
      if (item.depth >= maxDepth) {
        const hasUnseen = (index.outgoing.get(item.id) ?? []).some((edge) => CHAIN_EDGE_KINDS.has(edge.kind)
          && !seen.has(edge.to) && !isNoiseNode(index.nodesById.get(edge.to)));
        if (hasUnseen) truncated = true;
        continue;
      }
      const ordered = [...(index.outgoing.get(item.id) ?? [])]
        .filter((edge) => CHAIN_EDGE_KINDS.has(edge.kind))
        .sort((a, b) => nodePriority(index.nodesById.get(b.to)) - nodePriority(index.nodesById.get(a.to)));
      for (const edge of ordered) {
        if (seen.has(edge.to)) continue;
        const node = index.nodesById.get(edge.to);
        if (!node || isNoiseNode(node)) continue;
        seen.add(edge.to);
        out.push({
          node: compactNode(node),
          edge: compactEdge(edge),
          depth: item.depth + 1,
        });
        next.push({ id: edge.to, depth: item.depth + 1 });
        if (out.length >= maxNodes) {
          truncated = true;
          break;
        }
      }
      if (out.length >= maxNodes) break;
    }
    frontier = next;
  }
  Object.defineProperty(out, 'truncated', { value: truncated, enumerable: false });
  return out;
}

function backwardRefs(index, startId, { maxDepth = 3, maxNodes = 10 } = {}) {
  const out = [];
  const seen = new Set([startId]);
  let frontier = [{ id: startId, depth: 0 }];
  while (frontier.length > 0 && out.length < maxNodes) {
    const next = [];
    for (const item of frontier) {
      if (item.depth >= maxDepth) continue;
      for (const edge of index.incoming.get(item.id) ?? []) {
        if (!['calls', 'handled-by', 'http-calls', 'sql-of', 'defines', 'implements'].includes(edge.kind)) continue;
        if (seen.has(edge.from)) continue;
        const node = index.nodesById.get(edge.from);
        if (!node || isNoiseNode(node)) continue;
        seen.add(edge.from);
        out.push({ node: compactNode(node), edge: compactEdge(edge), depth: item.depth + 1 });
        next.push({ id: edge.from, depth: item.depth + 1 });
        if (out.length >= maxNodes) break;
      }
      if (out.length >= maxNodes) break;
    }
    frontier = next;
  }
  return out;
}

/**
 * Find Spring endpoints by HTTP method / path / keyword. Matching order:
 * exact path, proxy-prefix stripped path, parameterised path, path suffix.
 */
export function findEndpoints(graph, { method = null, path: rawPath = null, keyword = null, limit = 5 } = {}) {
  const index = indexOf(graph);
  const upper = method ? String(method).toUpperCase() : null;
  const queryPath = rawPath ? normalizeRoutePath(rawPath) : null;
  const keywordText = String(keyword ?? '').trim().toLowerCase();
  const scored = [];
  for (const node of index.endpoints) {
    const http = String(node.meta?.http ?? 'ANY').toUpperCase();
    if (upper && http !== upper && http !== 'ANY') continue;
    const path = String(node.meta?.path ?? '');
    let score = 1;
    let match = 'keyword';
    if (queryPath) {
      if (path === queryPath) {
        score = 100;
        match = 'exact-path';
      } else if (queryPath.endsWith(path) && queryPath.length > path.length) {
        score = 60;
        match = 'path-suffix';
      } else if (path.includes(':') && routeMatchesPath(path, queryPath)) {
        score = 80;
        match = 'param-path';
      } else {
        continue;
      }
    }
    if (keywordText) {
      const haystack = `${node.name} ${path} ${node.meta?.controller ?? ''} ${node.file ?? ''}`.toLowerCase();
      if (!haystack.includes(keywordText)) continue;
      if (!queryPath) score = 40;
    }
    if (!queryPath && !keywordText && !upper) score = 10;
    scored.push({ node, score, match });
  }
  scored.sort((a, b) => b.score - a.score || String(a.node.name).localeCompare(String(b.node.name)));
  const items = scored.slice(0, Math.max(1, Math.min(Number(limit) || 5, 20))).map(({ node, score, match }) => ({
    ...endpointShape(index, node),
    score,
    match,
  }));
  return { query: { method: upper, path: queryPath, keyword: keywordText || null }, count: scored.length, items };
}

function symbolText(node) {
  const name = String(node?.name ?? '');
  if (node?.kind === 'function' && name.includes('#')) {
    const shortName = name.split('#').pop();
    const shortId = String(node.id ?? '').split('#').pop();
    const internal = node.meta?.internalName ?? '';
    return `${shortName} ${shortId} ${internal}`.toLowerCase();
  }
  return `${name} ${node?.id ?? ''}`.toLowerCase();
}

function resolveSymbolCandidates(index, { file = null, symbol = null, className = null, method = null, line = null } = {}) {
  const candidates = [];
  let fileMatched = false;
  const add = (node) => {
    if (node && !candidates.some((item) => item.id === node.id)) candidates.push(node);
  };
  if (file) {
    const normalized = String(file).split('\\').join('/').replace(/^\/+/, '');
    const exact = index.nodesByFile.get(normalized) ?? [];
    const suffixMatches = exact.length > 0
      ? exact
      : [...index.nodesByFile.entries()]
        .filter(([key]) => key.endsWith(`/${normalized}`) || key.endsWith(normalized))
        .flatMap(([, nodes]) => nodes);
    fileMatched = suffixMatches.length > 0;
    for (const node of suffixMatches) {
      if (symbol && !symbolText(node).includes(String(symbol).toLowerCase())) continue;
      if (method && !(node.kind === 'method' && node.name.includes(`#${method}@`))) continue;
      if (['method', 'function', 'class', 'endpoint', 'entry', 'api-call', 'sql'].includes(node.kind)) add(node);
    }
  }
  if (className) {
    if (!method) {
      const byFqcn = index.nodesById.get(`java:${className}`);
      if (byFqcn) add(byFqcn);
      for (const node of index.classesBySimple.get(String(className).split('.').pop()) ?? []) add(node);
    }
    for (const node of index.methodsByName.get(method) ?? []) {
      const parent = node.id.split('#')[0].slice(5);
      if (parent === className || parent.endsWith(`.${className}`)) {
        if (line != null) {
          const start = Number(node.meta?.startLine);
          const end = Number(node.meta?.endLine);
          if (!(Number.isFinite(start) && Number.isFinite(end) && line >= start && line <= end)) continue;
        }
        add(node);
      }
    }
  }
  if (method && !className) {
    for (const node of index.methodsByName.get(String(method)) ?? []) add(node);
  }
  if (symbol && !fileMatched) {
    const needle = String(symbol).toLowerCase();
    for (const node of index.graph.nodes ?? []) {
      if (!['method', 'function', 'class', 'endpoint', 'entry', 'sql', 'api-call'].includes(node.kind)) continue;
      if (symbolText(node).includes(needle)) add(node);
      if (candidates.length >= 40) break;
    }
  }
  return candidates;
}

function unresolvedForIndex(index, { files = null, functionName = null } = {}) {
  const all = index.graph?.meta?.frontend?.unresolvedReceivers ?? [];
  const needle = functionName ? String(functionName).toLowerCase() : null;
  return all
    .filter((item) => (!files || files.has(item.file))
      && (!needle || String(item.function ?? '').toLowerCase().includes(needle)))
    .slice(0, 20);
}

const FRAME_RE = /^\s*(?:at\s+)?([A-Za-z_$][\w$.]*[A-Za-z_$])(?:\.([A-Za-z_$<][\w$<>]*))\(([^():]*)(?::(\d+))?\)/;

/** Parse Java stack frames such as `at com.x.Service.method(Service.java:42)`. */
export function parseJavaStackFrames(stack) {
  const text = Array.isArray(stack) ? stack.join('\n') : String(stack ?? '');
  const frames = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = FRAME_RE.exec(line);
    if (!match) continue;
    frames.push({
      raw: line.slice(0, 500),
      className: match[1],
      method: match[2],
      file: match[3] || null,
      line: match[4] ? Number(match[4]) : null,
    });
    if (frames.length >= 60) break;
  }
  return frames;
}

function resolveMethodByFrame(index, frame) {
  const classes = [];
  const exact = index.nodesById.get(`java:${frame.className}`);
  if (exact) classes.push(exact);
  if (classes.length === 0) {
    const simple = frame.className.split('.').pop();
    classes.push(...(index.classesBySimple.get(simple) ?? []));
  }
  const methods = [];
  for (const cls of classes) {
    if (cls.kind !== 'class') continue;
    for (const method of index.methodsByName.get(frame.method) ?? []) {
      if (method.id.startsWith(`${cls.id}#`)) methods.push(method);
    }
  }
  if (methods.length === 0) return { matched: false, reason: 'class-or-method-not-found', classes: classes.map(compactNode) };
  if (frame.line != null) {
    const containing = methods.filter((method) => {
      const start = Number(method.meta?.startLine);
      const end = Number(method.meta?.endLine);
      return Number.isFinite(start) && Number.isFinite(end) && frame.line >= start && frame.line <= end;
    });
    if (containing.length === 1) return { matched: true, node: containing[0], reason: 'stack-line' };
    if (containing.length > 1) return { matched: false, reason: 'ambiguous-line', candidates: containing.map(compactNode) };
  }
  if (methods.length === 1) return { matched: true, node: methods[0], reason: 'unique-name' };
  return { matched: false, reason: 'ambiguous-overload', candidates: methods.map(compactNode) };
}

function stackFrameResult(index, frame, { maxChain = 8 } = {}) {
  const match = resolveMethodByFrame(index, frame);
  if (!match.matched) return { ...frame, matched: false, reason: match.reason, ...(match.candidates ? { candidates: match.candidates } : {}) };
  const node = match.node;
  const forward = forwardChain(index, node.id);
  const callers = backwardRefs(index, node.id, { maxDepth: 3, maxNodes: 10 });
  const endpoints = (index.incoming.get(node.id) ?? [])
    .filter((edge) => edge.kind === 'handled-by')
    .map((edge) => {
      const endpoint = index.nodesById.get(edge.from);
      return endpoint ? compactNode(endpoint) : null;
    })
    .filter(Boolean);
  const tables = forward
    .filter((item) => item.node.kind === 'table')
    .map((item) => ({ name: item.node.name, via: item.edge.kind, file: item.node.file ?? item.edge.file ?? null }));
  const readPlan = buildReadPlan([node, ...forward.map((step) => step.node)]);
  return {
    ...frame,
    matched: true,
    matchReason: match.reason,
    node: compactNode(node),
    endpoints,
    callers: callers.map((item) => ({ node: item.node, edge: item.edge })),
    forward: forward.slice(0, maxChain),
    forwardTruncated: Boolean(forward.truncated) || forward.length > maxChain,
    tables,
    readPlan: readPlan.items,
    ...(readPlan.truncated ? { readPlanTruncated: true } : {}),
  };
}

/**
 * Trace one symbol (method/class/endpoint/SQL) forward to Service/Mapper/SQL
 * and backward to callers/frontend call sites.
 */
export function traceSymbol(graph, { file = null, symbol = null, className = null, method = null, line = null, stack = null, limit = 8 } = {}) {
  const index = indexOf(graph);
  if (stack) {
    const frames = parseJavaStackFrames(stack);
    const maxFrames = Math.max(1, Math.min(Number(limit) || 20, 40));
    const mapped = frames.slice(0, maxFrames).map((frame) => stackFrameResult(index, frame));
    const frameFiles = new Set(mapped.map((frame) => frame.node?.file).filter(Boolean));
    const unresolvedReceivers = unresolvedForIndex(index, { files: frameFiles });
    return {
      found: mapped.some((frame) => frame.matched),
      query: { stack: true, frameCount: frames.length },
      count: frames.length,
      matched: mapped.filter((frame) => frame.matched).length,
      frames: mapped,
      ...(unresolvedReceivers.length ? { unresolvedReceivers } : {}),
      ...(frames.length > maxFrames ? { truncated: true } : {}),
    };
  }
  const candidates = resolveSymbolCandidates(index, { file, symbol, className, method, line });
  if (candidates.length === 0) {
    return { found: false, query: { file, symbol, className, method }, count: 0, items: [], hint: '没有匹配的符号；可先用 find_endpoints 或 search_source 定位。' };
  }
  const capped = candidates.slice(0, Math.max(1, Math.min(Number(limit) || 8, 20)));
  const items = capped.map((node) => {
    const forward = forwardChain(index, node.id);
    const callers = backwardRefs(index, node.id, { maxDepth: 3, maxNodes: 12 });
    const endpoints = (index.incoming.get(node.id) ?? [])
      .filter((edge) => edge.kind === 'handled-by')
      .map((edge) => {
        const endpoint = index.nodesById.get(edge.from);
        return endpoint ? { id: endpoint.id, name: endpoint.name, file: endpoint.file, line: endpoint.line } : null;
      })
      .filter(Boolean);
    const tables = forward
      .filter((item) => item.node.kind === 'table')
      .map((item) => ({ name: item.node.name, via: item.edge.kind, file: item.node.file ?? item.edge.file ?? null }));
    const readPlan = buildReadPlan([node, ...forward.map((step) => step.node)]);
    return {
      node: compactNode(node),
      endpoints,
      callers: callers.map((item) => ({ node: item.node, edge: item.edge })),
      forward,
      forwardTruncated: Boolean(forward.truncated),
      tables,
      readPlan: readPlan.items,
      ...(readPlan.truncated ? { readPlanTruncated: true } : {}),
    };
  });
  const tracedFiles = new Set(capped.map((node) => node.file).filter(Boolean));
  const unresolvedReceivers = unresolvedForIndex(index, {
    files: tracedFiles.size > 0 ? tracedFiles : null,
    functionName: file ? null : symbol,
  });
  return {
    found: true,
    query: { file, symbol, className, method },
    count: candidates.length,
    ambiguous: candidates.length > capped.length,
    items,
    ...(unresolvedReceivers.length ? { unresolvedReceivers } : {}),
  };
}

/** Find MyBatis statements by table / mapper / statement id. */
export function findSql(graph, { table = null, mapper = null, statement = null, limit = 10 } = {}) {
  const index = indexOf(graph);
  const tableText = String(table ?? '').trim().toLowerCase();
  const mapperText = String(mapper ?? '').trim().toLowerCase();
  const statementText = String(statement ?? '').trim().toLowerCase();
  const items = [];
  for (const node of graph.nodes ?? []) {
    if (node.kind !== 'sql') continue;
    const meta = node.meta ?? {};
    const tables = Array.isArray(meta.tables) ? meta.tables : [];
    if (tableText && !tables.some((item) => String(item).toLowerCase() === tableText)) continue;
    if (mapperText) {
      const haystack = `${meta.namespace ?? ''} ${meta.mapperClass ?? ''}`.toLowerCase();
      if (!haystack.includes(mapperText)) continue;
    }
    if (statementText) {
      const haystack = `${meta.statementId ?? ''} ${node.name}`.toLowerCase();
      if (!haystack.includes(statementText)) continue;
    }
    const methodEdge = (index.incoming.get(node.id) ?? []).find((edge) => edge.kind === 'sql-of');
    const method = methodEdge ? index.nodesById.get(methodEdge.from) : null;
    items.push({
      id: node.id,
      file: node.file,
      line: node.line,
      statementType: meta.statementType ?? null,
      statementId: meta.statementId ?? null,
      namespace: meta.namespace ?? null,
      tables,
      mapperMethod: method
        ? { id: method.id, name: method.name, file: method.file, line: method.line }
        : null,
    });
    if (items.length >= Math.max(1, Math.min(Number(limit) || 10, 30))) break;
  }
  return {
    query: { table: tableText || null, mapper: mapperText || null, statement: statementText || null },
    count: items.length,
    items,
  };
}

/** Neighbourhood subgraph used by the viewer and follow-up exploration. */
export function graphNeighbors(graph, nodeId, { depth = 1, direction = 'both', limit = 50, kinds = null } = {}) {
  const index = indexOf(graph);
  const start = index.nodesById.get(String(nodeId ?? ''));
  if (!start) return { found: false, count: 0, nodes: [], edges: [] };
  const maxDepth = Math.max(1, Math.min(Number(depth) || 1, 3));
  const maxNodes = Math.max(1, Math.min(Number(limit) || 50, 200));
  const kindSet = Array.isArray(kinds) && kinds.length > 0 ? new Set(kinds) : null;
  const seen = new Set([start.id]);
  const nodes = [compactNode(start)];
  const edges = [];
  let frontier = [start.id];
  for (let level = 0; level < maxDepth; level += 1) {
    const next = [];
    for (const id of frontier) {
      const related = [];
      if (direction !== 'in') related.push(...(index.outgoing.get(id) ?? []));
      if (direction !== 'out') related.push(...(index.incoming.get(id) ?? []));
      for (const edge of related) {
        const neighbourId = edge.from === id ? edge.to : edge.from;
        const neighbour = index.nodesById.get(neighbourId);
        if (!neighbour) continue;
        if (kindSet && !kindSet.has(neighbour.kind)) continue;
        if (seen.has(neighbourId)) continue;
        seen.add(neighbourId);
        nodes.push(compactNode(neighbour));
        edges.push(compactEdge(edge));
        next.push(neighbourId);
        if (nodes.length >= maxNodes) break;
      }
      if (nodes.length >= maxNodes) break;
    }
    frontier = next;
    if (nodes.length >= maxNodes) break;
  }
  return { found: true, start: compactNode(start), count: nodes.length, nodes, edges };
}

/** BFS shortest path (undirected) between two nodes, for the viewer. */
export function graphPath(graph, fromId, toId, { maxDepth = 6 } = {}) {
  const index = indexOf(graph);
  const start = index.nodesById.get(String(fromId ?? ''));
  const target = index.nodesById.get(String(toId ?? ''));
  if (!start || !target) return { found: false, reason: 'node-not-found' };
  if (start.id === target.id) return { found: true, nodes: [compactNode(start)], edges: [] };
  const limit = Math.max(1, Math.min(Number(maxDepth) || 6, 12));
  const previous = new Map([[start.id, null]]);
  let frontier = [start.id];
  for (let depth = 0; depth < limit && frontier.length > 0; depth += 1) {
    const next = [];
    for (const id of frontier) {
      const related = [
        ...(index.outgoing.get(id) ?? []),
        ...(index.incoming.get(id) ?? []),
      ];
      for (const edge of related) {
        const neighbourId = edge.from === id ? edge.to : edge.from;
        if (previous.has(neighbourId)) continue;
        previous.set(neighbourId, { id, edge });
        if (neighbourId === target.id) {
          const nodes = [];
          const edges = [];
          let current = target.id;
          while (current !== start.id) {
            const step = previous.get(current);
            nodes.push(compactNode(index.nodesById.get(current)));
            edges.push(compactEdge(step.edge));
            current = step.id;
          }
          nodes.push(compactNode(start));
          return { found: true, nodes: nodes.reverse(), edges: edges.reverse() };
        }
        next.push(neighbourId);
      }
    }
    frontier = next;
  }
  return { found: false, reason: 'no-path', maxDepth: limit };
}

/** Node + adjacent edges, used by the UI detail pane. */
export function graphNode(graph, nodeId) {
  const index = indexOf(graph);
  const node = index.nodesById.get(String(nodeId ?? ''));
  if (!node) return { found: false };
  const incoming = (index.incoming.get(node.id) ?? []).map((edge) => ({
    edge: compactEdge(edge),
    node: compactNode(index.nodesById.get(edge.from)),
  }));
  const outgoing = (index.outgoing.get(node.id) ?? []).map((edge) => ({
    edge: compactEdge(edge),
    node: compactNode(index.nodesById.get(edge.to)),
  }));
  return { found: true, node: compactNode(node), incoming, outgoing };
}

export function graphOverview(graph) {
  return {
    summary: summarizeGraph(graph),
    meta: graph.meta ?? {},
    roots: graph.roots ?? null,
    endpoints: (graph.nodes ?? [])
      .filter((node) => node.kind === 'endpoint')
      .slice(0, 30)
      .map(compactNode),
  };
}

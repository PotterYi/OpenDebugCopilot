import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { walkSourceFiles } from './source.mjs';
import { traceSymbol } from '../graph/query.mjs';

const FRONTEND_EXTS = new Set(['.vue', '.tsx', '.jsx', '.ts', '.js', '.html']);
const GENERIC_CLASSES = new Set([
  'row', 'col', 'container', 'wrapper', 'content', 'item', 'list', 'table', 'form',
  'input', 'button', 'btn', 'text', 'title', 'label', 'value', 'active', 'disabled',
]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;

async function readText(file) {
  try {
    const info = await stat(file);
    if (info.size > MAX_FILE_BYTES) return null;
    return await readFile(file, 'utf8');
  } catch {
    return null;
  }
}

function normalizeRoute(value) {
  return String(value ?? '').split('?')[0].replace(/\/+$/, '') || '/';
}

function routeTerms(route) {
  return normalizeRoute(route)
    .split('/')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part && !['app', 'index', 'home', 'admin'].includes(part));
}

function collectSignals(element) {
  const attributes = element?.attributes ?? {};
  const text = String(element?.text ?? '').trim();
  const signals = {
    texts: text.length >= 2 ? [text.slice(0, 120)] : [],
    attributes: [],
    classes: [],
    route: routeTerms(element?.page?.route || element?.page?.url),
    componentName: element?.framework?.componentName ?? '',
  };
  for (const key of ['prop', 'placeholder', 'aria-label', 'name', 'id', 'label']) {
    const value = String(attributes[key] ?? '').trim();
    if (value.length >= 2) signals.attributes.push({ key, value: value.slice(0, 120) });
  }
  for (const name of element?.classes ?? []) {
    const textName = String(name);
    if (textName.startsWith('data-v-') || GENERIC_CLASSES.has(textName)) continue;
    if (/^(?:el|ant|van|iv|nut)-/.test(textName) && textName.length <= 12) continue;
    signals.classes.push(textName);
  }
  return signals;
}

function scoreFile(file, text, signals) {
  let score = 0;
  const matches = [];
  const relative = file.replace(/\\/g, '/').toLowerCase();
  const haystack = text.toLowerCase();
  for (const term of signals.route) {
    if (relative.includes(term)) {
      score += 3;
      matches.push(`route:${term}`);
    }
  }
  if (signals.route.length >= 2) {
    const pair = signals.route.slice(-2).join('/');
    if (relative.includes(pair)) {
      score += 5;
      matches.push(`route-pair:${pair}`);
    }
  }
  for (const item of signals.texts) {
    if (haystack.includes(item.toLowerCase())) {
      score += item.length >= 8 ? 7 : 4;
      matches.push(`text:${item.slice(0, 24)}`);
    }
  }
  for (const attr of signals.attributes) {
    if (haystack.includes(attr.value.toLowerCase())) {
      score += attr.key === 'prop' || attr.key === 'placeholder' ? 4 : 2;
      matches.push(`${attr.key}:${attr.value.slice(0, 24)}`);
    }
  }
  for (const cls of signals.classes) {
    if (haystack.includes(cls.toLowerCase())) {
      score += 1;
      matches.push(`class:${cls}`);
    }
  }
  if (signals.componentName && haystack.includes(signals.componentName.toLowerCase())) {
    score += 4;
    matches.push(`component:${signals.componentName}`);
  }
  const ext = path.extname(file).toLowerCase();
  if (ext === '.vue' || ext === '.tsx' || ext === '.jsx') score += 2;
  if (relative.includes('/views/') || relative.includes('/pages/')) score += 2;
  if (relative.includes('/components/')) score += 1;
  return { score, matches };
}

async function fallbackCandidates(element, searchRoot) {
  if (!searchRoot) return [];
  const files = (await walkSourceFiles(searchRoot)).filter((file) => (
    FRONTEND_EXTS.has(path.extname(file).toLowerCase())
  ));
  const signals = collectSignals(element);
  if (signals.texts.length === 0 && signals.attributes.length === 0 && signals.route.length === 0) {
    return [];
  }
  const candidates = [];
  for (const file of files) {
    if (candidates.length > 200) break;
    const text = await readText(file);
    if (!text) continue;
    const { score, matches } = scoreFile(file, text, signals);
    if (score <= 0) continue;
    candidates.push({
      file: path.relative(searchRoot, file).split(path.sep).join('/'),
      absolutePath: file,
      score,
      matches,
    });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, 5);
}

function resolveImportBases(importPath, componentFile, searchRoot, frontendSourceRoot) {
  const text = String(importPath ?? '');
  if (!text) return [];
  if (text.startsWith('@/')) {
    const stripped = text.slice(2);
    return [...new Set([
      path.resolve(searchRoot, 'src', stripped),
      path.resolve(searchRoot, stripped),
      path.resolve(frontendSourceRoot ?? searchRoot, stripped),
    ])];
  }
  if (text.startsWith('.')) {
    return [path.resolve(path.dirname(componentFile), text)];
  }
  return [];
}

async function readImportFile(base) {
  for (const suffix of ['', '.js', '.ts', '.mjs', '/index.js', '/index.ts']) {
    const target = `${base}${suffix}`;
    const text = await readText(target);
    if (text !== null) return { file: target, text };
  }
  return null;
}

async function extractApiCalls(componentText, componentFile, searchRoot, frontendSourceRoot) {
  const calls = [];
  const seenUrls = new Set();
  const importPattern = /import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
  for (const match of componentText.matchAll(importPattern)) {
    const imported = match[1];
    const importPath = match[2];
    if (!/api|request|service/i.test(importPath)) continue;
    let loaded = null;
    for (const base of resolveImportBases(importPath, componentFile, searchRoot, frontendSourceRoot)) {
      loaded = await readImportFile(base);
      if (loaded) break;
    }
    if (!loaded) continue;
    for (const urlMatch of loaded.text.matchAll(/url\s*:\s*['"`]([^'"`]+)['"`]/g)) {
      const url = urlMatch[1];
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      const tail = loaded.text.slice(urlMatch.index, urlMatch.index + 240);
      const method = /method\s*:\s*['"`](\w+)['"`]/i.exec(tail)?.[1] ?? 'GET';
      calls.push({
        url,
        method: method.toUpperCase(),
        apiFile: path.relative(searchRoot, loaded.file).split(path.sep).join('/'),
        imported: String(imported).replace(/\s+/g, ' ').trim().slice(0, 200),
      });
      if (calls.length >= 8) return calls;
    }
  }
  return calls;
}

async function backendCandidatesForApis(apis, backendSourceRoot) {
  const root = backendSourceRoot ? path.resolve(backendSourceRoot) : null;
  if (!root || apis.length === 0) return [];
  const files = (await walkSourceFiles(root)).filter((file) => (
    /\.(?:java|kt|cs|py|go|ts|js)$/i.test(file)
  ));
  const terms = [];
  for (const api of apis.slice(0, 4)) {
    const clean = String(api.url).split('?')[0];
    terms.push(clean);
    const parts = clean.split('/').filter(Boolean);
    if (parts.length >= 2) {
      // Controllers often split /system/user/list into @RequestMapping + @GetMapping.
      terms.push(`/${parts.slice(0, -1).join('/')}`);
      terms.push(parts.slice(-2).join('/'));
    }
  }
  const uniqueTerms = [...new Set(terms.filter((term) => term.length >= 3))];
  const candidates = [];
  for (const file of files) {
    const text = await readText(file);
    if (!text) continue;
    const haystack = text.toLowerCase();
    const matched = uniqueTerms.filter((term) => haystack.includes(term.toLowerCase()));
    if (matched.length === 0) continue;
    candidates.push({
      file: path.relative(root, file).split(path.sep).join('/'),
      matches: matched.slice(0, 3),
      score: Math.max(...matched.map((term) => term.length)),
    });
    if (candidates.length >= 50) break;
  }
  return candidates
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map(({ score: _score, ...candidate }) => candidate);
}

function normalizeGraphFile(value) {
  return String(value ?? '').split(String.fromCharCode(92)).join('/').replace(/^\/+/, '');
}

function graphFileMatches(graphFile, candidateFiles) {
  const target = normalizeGraphFile(graphFile);
  if (!target) return false;
  for (const file of candidateFiles) {
    const rel = normalizeGraphFile(file);
    if (!rel) continue;
    if (target === rel || target.endsWith(`/${rel}`) || rel.endsWith(`/${target}`)) return true;
  }
  return false;
}

function functionNameOf(node) {
  const name = String(node?.name ?? '');
  return name.includes('#') ? name.split('#').pop().replace(/@L\d+$/, '') : name;
}

function functionSignalScore(node, element) {
  const name = functionNameOf(node).toLowerCase();
  let score = 0;
  if (/(?:handle|submit|save|search|query|load|refresh|delete|remove|update|add|edit|click|change|fetch|list|page)/i.test(name)) score += 2;
  const signals = collectSignals(element);
  for (const term of signals.route) if (name.includes(term.toLowerCase())) score += 2;
  for (const item of signals.texts) {
    for (const word of item.toLowerCase().split(/[^a-z0-9_$]+/)) {
      if (word.length >= 3 && name.includes(word)) score += 1;
    }
  }
  for (const attr of signals.attributes) {
    for (const word of String(attr.value).toLowerCase().split(/[^a-z0-9_$]+/)) {
      if (word.length >= 3 && name.includes(word)) score += 1;
    }
  }
  return score;
}

/**
 * Prefer the graph chain element -> component function -> API method -> endpoint.
 * Falls back to static file scanning only when the graph has no matching
 * component functions.
 */
export function graphElementEvidence(element, componentFiles, graph) {
  const functions = (graph?.nodes ?? []).filter((node) => node.kind === 'function'
    && !node.meta?.synthetic
    && graphFileMatches(node.file, componentFiles));
  const componentFunctions = functions
    .map((node) => ({ node, score: functionSignalScore(node, element) }))
    .sort((a, b) => b.score - a.score || a.node.line - b.node.line)
    .slice(0, 12);

  // Query-time prop hop: only the current page's propBindings are considered,
  // so a child component reused by multiple pages is no longer ambiguous.
  const propCallsByFunction = new Map();
  for (const call of graph?.meta?.frontend?.propCalls ?? []) {
    if (!propCallsByFunction.has(call.functionId)) propCallsByFunction.set(call.functionId, []);
    propCallsByFunction.get(call.functionId).push(call);
  }
  const pageBindings = new Map();
  for (const binding of graph?.meta?.frontend?.propBindings ?? []) {
    if (!graphFileMatches(binding.parentFile, componentFiles)) continue;
    pageBindings.set(`${binding.childFile}|${binding.propName}`, binding);
  }

  const apis = [];
  const backendCandidates = [];
  const unresolvedReceivers = [];
  const seenUnresolved = new Set();
  const seenEndpoints = new Set();
  for (const entry of componentFunctions) {
    const node = entry.node;
    const traced = traceSymbol(graph, { file: node.file, symbol: functionNameOf(node) });
    for (const issue of traced.unresolvedReceivers ?? []) {
      const key = `${issue.file}|${issue.function}|${issue.line}|${issue.receiver}|${issue.reason}`;
      if (seenUnresolved.has(key)) continue;
      seenUnresolved.add(key);
      unresolvedReceivers.push(issue);
    }
    const item = traced.items?.find((candidate) => candidate.node?.id === node.id);
    if (!item) continue;
    let apiMethod = null;
    let apiCall = null;
    let endpoint = null;
    let handler = null;
    let lastFunction = null;
    const steps = [...(item.forward ?? [])];
    const seenNodes = new Set([node.id, ...steps.map((step) => step.node.id)]);
    const hopFunctions = [];
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index];
      if (step.node.kind !== 'function') continue;
      const propCalls = propCallsByFunction.get(step.node.id) ?? [];
      for (const propCall of propCalls) {
        const binding = pageBindings.get(`${step.node.file}|${propCall.propName}`);
        if (!binding?.callbackNodeId || seenNodes.has(binding.callbackNodeId)) continue;
        seenNodes.add(binding.callbackNodeId);
        const callbackNode = (graph.nodes ?? []).find((candidate) => candidate.id === binding.callbackNodeId);
        if (callbackNode) hopFunctions.push(callbackNode);
        const follow = traceSymbol(graph, { file: binding.parentFile, symbol: binding.callbackName });
        const followItem = follow.items?.find((candidate) => candidate.node?.id === binding.callbackNodeId);
        for (const next of followItem?.forward ?? []) {
          if (seenNodes.has(next.node.id)) continue;
          seenNodes.add(next.node.id);
          steps.push(next);
        }
      }
    }
    for (const step of steps) {
      if (step.node.kind === 'function' && step.node.id !== node.id) lastFunction = step.node;
      if (!apiCall && step.node.kind === 'api-call') {
        apiCall = step.node;
        // The function that directly owns the request call wins; later
        // intermediate functions must not overwrite it.
        const owner = (graph.nodes ?? []).find((candidate) => candidate.id === step.edge?.from);
        apiMethod = owner?.kind === 'function' ? owner : lastFunction;
      }
      if (!endpoint && step.node.kind === 'endpoint') endpoint = step.node;
      if (endpoint && !handler && step.node.kind === 'method' && step.edge?.kind === 'handled-by') handler = step.node;
    }
    if (!endpoint) continue;
    if (seenEndpoints.has(endpoint.id)) continue;
    seenEndpoints.add(endpoint.id);
    apis.push({
      url: endpoint.meta?.path ?? endpoint.name,
      method: String(endpoint.meta?.http ?? 'GET').toUpperCase(),
      apiFile: apiMethod?.file ?? apiCall?.file ?? null,
      imported: `${functionNameOf(node)} → ${apiMethod ? functionNameOf(apiMethod) : (apiCall?.name ?? 'API')}`,
      componentFunction: { name: functionNameOf(node), file: node.file, line: node.line },
      apiMethod: apiMethod ? { name: functionNameOf(apiMethod), file: apiMethod.file, line: apiMethod.line } : null,
      viaFunctions: [...hopFunctions, ...steps.map((step) => step.node).filter((item) => item.kind === 'function')]
        .map((item) => ({ id: item.id, name: functionNameOf(item), file: item.file, line: item.line })),
      confidence: 'high',
      reason: 'graph-chain',
    });
    if (handler) {
      backendCandidates.push({
        file: handler.file,
        line: handler.line,
        matches: [endpoint.meta?.path ?? endpoint.name],
        handler: functionNameOf(handler),
      });
    }
    if (apis.length >= 8) break;
  }
  return {
    apis,
    backendCandidates: backendCandidates.slice(0, 8),
    unresolvedReceivers: unresolvedReceivers.slice(0, 20),
    componentFunctions: componentFunctions.map((entry) => ({
      name: functionNameOf(entry.node),
      file: entry.node.file,
      line: entry.node.line,
      score: entry.score,
    })),
  };
}

/**
 * Enrich an element snapshot with fallback component candidates and a
 * deterministic frontend → API → backend candidate chain.
 */
export async function collectElementEvidence({
  element,
  frontendSourceRoot = null,
  frontendProjectRoot = null,
  backendSourceRoot = null,
  graph = null,
} = {}) {
  const searchRoot = frontendProjectRoot ?? frontendSourceRoot;
  let componentCandidates = [];
  let componentFile = null;
  let componentText = null;

  const frameworkFile = element?.framework?.componentFile;
  if (frameworkFile) {
    const bases = [searchRoot, frontendSourceRoot].filter(Boolean);
    if (path.isAbsolute(frameworkFile)) bases.push(path.dirname(frameworkFile));
    if (bases.length === 0) bases.push(process.cwd());
    const frameworkText = String(frameworkFile);
    const strippedFramework = frameworkText.replace(/^[\\/]+/, '');
    for (const base of bases) {
      const candidates = [];
      const pushCandidate = (value) => {
        if (value && !candidates.includes(value)) candidates.push(value);
      };
      if (path.isAbsolute(frameworkText)) pushCandidate(frameworkText);
      pushCandidate(path.resolve(base, frameworkText));
      pushCandidate(path.resolve(base, strippedFramework));
      let found = false;
      for (const target of candidates) {
        const text = await readText(target);
        if (text === null) continue;
        componentCandidates = [{
          file: path.relative(searchRoot ?? base, target).split(path.sep).join('/'),
          absolutePath: target,
          score: 999,
          matches: ['framework'],
        }];
        componentFile = target;
        componentText = text;
        found = true;
        break;
      }
      if (found) break;
    }
  }

  if (componentCandidates.length === 0) {
    componentCandidates = await fallbackCandidates(element, searchRoot);
    const top = componentCandidates[0];
    if (top) {
      componentFile = top.absolutePath;
      componentText = await readText(componentFile);
    }
  }

  let source = null;
  if (componentFile && componentText !== null) {
    const base = searchRoot ?? path.dirname(componentFile);
    let relative = path.relative(base, componentFile).split(path.sep).join('/');
    if (relative.startsWith('..')) {
      relative = path.relative(frontendSourceRoot ?? base, componentFile).split(path.sep).join('/');
    }
    source = {
      file: relative,
      path: componentFile,
      content: componentText.slice(0, 12_000),
    };
  }

  const apiRoot = searchRoot ?? (componentFile ? path.dirname(componentFile) : null);
  const componentFiles = componentCandidates.map((candidate) => candidate.file);
  const graphEvidence = graph
    ? graphElementEvidence(element, componentFiles, graph)
    : { apis: [], backendCandidates: [], componentFunctions: [], unresolvedReceivers: [] };
  let apis = graphEvidence.apis;
  let backendCandidates = graphEvidence.backendCandidates;
  if (apis.length === 0 && componentText && componentFile && apiRoot) {
    // Graph unavailable or no component function matched: keep the old
    // component-local API scan as a deterministic fallback.
    apis = await extractApiCalls(componentText, componentFile, apiRoot, frontendSourceRoot);
    backendCandidates = await backendCandidatesForApis(apis, backendSourceRoot);
  }

  return {
    element: {
      ...element,
      source,
      componentCandidates,
      componentFunctions: graphEvidence.componentFunctions,
      apiCandidates: apis,
      backendCandidates,
      ...(graphEvidence.unresolvedReceivers?.length
        ? { unresolvedReceivers: graphEvidence.unresolvedReceivers }
        : {}),
    },
  };
}

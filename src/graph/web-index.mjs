import { readFile, readdir, stat } from 'node:fs/promises';
import { AppError } from '../core/errors.mjs';
import path from 'node:path';
import {
  apiCallNodeId,
  frontendFileNodeId,
  normalizeRoutePath,
  webFunctionNodeId,
} from './schema.mjs';
import {
  collectReceiverBindings,
  makeFactoryBinding,
  selectMethodCandidates,
  unresolvedReceiver,
} from './frontend-receivers.mjs';
import { analyzeFileRules, opaqueWrappersForFile, transparentWrappersForFile } from './frontend-rules/index.mjs';

const WEB_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue']);
const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.tmp', 'runs', 'dist', 'build', 'out', 'coverage',
  '.idea', '.vscode', '.next', '.nuxt', 'vendor', 'unpackage',
]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const PROXY_PREFIXES = ['/prod-api', '/dev-api', '/stage-api', '/api'];
const TEST_DIRS = new Set(['tests', 'test', '__tests__', '__mocks__', 'e2e']);

const normalizeRel = (value) => String(value ?? '').split('\\').join('/');
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isTestWebFile = (relative) => {
  const text = normalizeRel(relative);
  if (text.split('/').some((segment) => TEST_DIRS.has(segment.toLowerCase()))) return true;
  return /\.(?:test|spec|e2e)\.[^./]+$/i.test(text);
};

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
function maskJsComments(text, { maskStrings = false } = {}) {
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
        if (maskStrings) blank(i);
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
      if (c.charCodeAt(0) === 92) {
        if (maskStrings) {
          blank(i);
          if (i + 1 < chars.length) blank(i + 1);
        }
        i += 1;
      } else if (c === state) {
        if (maskStrings) blank(i);
        state = 'code';
      } else if (maskStrings) {
        blank(i);
      }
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
  const methodCall = /\b(?:axios|request|http|service|api)\s*\.\s*(get|post|put|delete|patch|head|options|request)\s*(?:<[^<>]*(?:<[^<>]*>[^<>]*)*>)?\s*\(\s*(['\"`])([^'\"`]+)\2/gi;
  let match;
  while ((match = methodCall.exec(text)) !== null) {
    push(match[1], match[3], match.index, 'method-call');
  }

  // axios({ url: '/x', method: 'post' }) / request({ url, method })
  const objectCall = /\b(?:axios|request|http|service|api)(?:\s*\.\s*(?:request|get|post|put|delete|patch|head|options))?\s*(?:<[^<>]*(?:<[^<>]*>[^<>]*)*>)?\s*\(\s*\{([\s\S]{0,800}?)\}\s*\)/gi;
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

const JS_CONTROL = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'try', 'else', 'return', 'throw',
  'do', 'new', 'function', 'typeof', 'instanceof', 'case', 'default', 'await',
  'async', 'delete', 'void', 'yield', 'super', 'this',
]);

function findBrace(structural, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < structural.length; i += 1) {
    if (structural[i] === '{') depth += 1;
    else if (structural[i] === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelArgsWeb(text) {
  const out = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c.charCodeAt(0) === 92) i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      continue;
    }
    if (c === '(' || c === '[' || c === '{' || c === '<') depth += 1;
    else if (c === ')' || c === ']' || c === '}' || c === '>') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function extractClassRanges(clean, structural) {
  const ranges = [];
  const re = /\bclass\s+([A-Za-z_$][\w$]*)(?:\s+extends\s+[^{]+)?\s*\{/g;
  let match;
  while ((match = re.exec(clean)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = findBrace(structural, open);
    if (close === -1) continue;
    ranges.push({ name: match[1], open, close });
  }
  return ranges;
}

function classOwnerAt(ranges, index) {
  let best = null;
  for (const range of ranges) {
    if (index > range.open && index < range.close && (!best || range.close - range.open < best.close - best.open)) {
      best = range;
    }
  }
  return best?.name ?? null;
}

function extractClassFields(clean, classRanges) {
  const fieldsByClass = new Map();
  for (const range of classRanges) {
    const fields = new Map();
    const body = clean.slice(range.open + 1, range.close);
    const fieldRe = /(?:^|[;{\n])\s*(?:(?:private|public|protected|readonly|static|declare)\s+)*([A-Za-z_$][\w$]*)\s*(?::\s*[A-Za-z_$][\w$.<>\[\]| ]*)?\s*=\s*new\s+([A-Za-z_$][\w$.]*)\s*\(/g;
    let match;
    while ((match = fieldRe.exec(body)) !== null) fields.set(match[1], match[2].split('.').pop());
    const ctorRe = /\bthis\.([A-Za-z_$][\w$]*)\s*=\s*new\s+([A-Za-z_$][\w$.]*)\s*\(/g;
    while ((match = ctorRe.exec(body)) !== null) fields.set(match[1], match[2].split('.').pop());
    fieldsByClass.set(range.name, fields);
  }
  return fieldsByClass;
}

function extractFileInstances(clean) {
  const instances = new Map();
  const re = /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[^=\n]+)?=\s*new\s+([A-Za-z_$][\w$.]*)\s*\(/g;
  let match;
  while ((match = re.exec(clean)) !== null) instances.set(match[1], match[2].split('.').pop());
  return instances;
}

function extractFunctions(clean, structural, relative) {
  const starts = lineStarts(clean);
  const found = new Map();
  const classRanges = extractClassRanges(clean, structural);
  const add = (item) => {
    const key = item.open != null ? `o:${item.open}` : `e:${item.bodyStart}`;
    if (found.has(key)) {
      const existing = found.get(key);
      if (!existing.exported && item.exported) {
        found.set(key, { ...existing, exported: true, exportName: item.exportName, defaultExport: item.defaultExport });
      }
      return;
    }
    if (item.name && !JS_CONTROL.has(item.name)) found.set(key, item);
  };
  const normalizeReturnType = (value) => {
    const text = String(value ?? '').trim().replace(/^:\s*/, '').trim();
    return text || null;
  };
  const inferReturnNewType = (body) => {
    const hit = /(?:return|=>)\s+new\s+([A-Za-z_$][\w$.]*)\s*\(/.exec(String(body ?? ''));
    return hit ? hit[1] : null;
  };
  const addBlock = (name, paramsText, open, exported, exportName, kind, matchIndex, returnType = null) => {
    const close = findBrace(structural, open);
    if (close === -1) return;
    const body = clean.slice(open + 1, close);
    add({
      name,
      params: splitTopLevelArgsWeb(paramsText),
      line: lineAt(starts, matchIndex),
      open,
      close,
      bodyStart: open + 1,
      bodyEnd: close,
      exported,
      exportName: exportName ?? (exported ? name : null),
      defaultExport: exportName === 'default',
      kind,
      returnType: normalizeReturnType(returnType),
      returnNewType: inferReturnNewType(body),
      ownerClass: classOwnerAt(classRanges, open),
      file: relative,
    });
  };

  let match;
  const declarations = /\b(export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*(?:<[^>{}]*>)?\s*\(([^)]*)\)\s*(?::\s*([^;{=\n]+))?\s*\{/g;
  while ((match = declarations.exec(clean)) !== null) {
    const open = match.index + match[0].length - 1;
    const isDefault = /\bexport\s+default\b/.test(match[0]);
    addBlock(match[2], match[3], open, Boolean(match[1]), isDefault ? 'default' : (match[1] ? match[2] : null), 'declaration', match.index, match[4]);
  }

  const arrows = /\b(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*(?::\s*([^;{=\n]+?))?\s*=>\s*\{/g;
  while ((match = arrows.exec(clean)) !== null) {
    const open = match.index + match[0].length - 1;
    addBlock(match[2], match[3] ?? match[4] ?? '', open, Boolean(match[1]), match[1] ? match[2] : null, 'arrow', match.index, match[5]);
  }

  const expressions = /\b(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?function\s*\(([^)]*)\)\s*(?::\s*([^;{=\n]+))?\s*\{/g;
  while ((match = expressions.exec(clean)) !== null) {
    const open = match.index + match[0].length - 1;
    addBlock(match[2], match[3], open, Boolean(match[1]), match[1] ? match[2] : null, 'function-expression', match.index, match[4]);
  }

  const shorthand = /(?:^|[,{\n])\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>{}]*>)?\s*\(([^)]*)\)\s*(?::\s*([^;{=\n]+))?\s*\{/g;
  while ((match = shorthand.exec(clean)) !== null) {
    const name = match[1];
    if (JS_CONTROL.has(name)) continue;
    const open = match.index + match[0].length - 1;
    addBlock(name, match[2], open, false, null, 'method', match.index, match[3]);
  }

  const expressionArrows = /\b(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*(?::\s*([^;=\n]+?))?\s*=>\s*([^\n;]+)/g;
  while ((match = expressionArrows.exec(clean)) !== null) {
    if (match[0].trimEnd().endsWith('{')) continue;
    const body = match[6] ?? '';
    const bodyStart = match.index + match[0].length - body.length;
    add({
      name: match[2],
      params: splitTopLevelArgsWeb(match[3] ?? match[4] ?? ''),
      line: lineAt(starts, match.index),
      open: null,
      close: null,
      bodyStart,
      bodyEnd: match.index + match[0].length,
      exported: Boolean(match[1]),
      exportName: match[1] ? match[2] : null,
      defaultExport: false,
      kind: 'arrow-expression',
      returnType: normalizeReturnType(match[5]),
      returnNewType: inferReturnNewType(body),
      ownerClass: classOwnerAt(classRanges, bodyStart),
      file: relative,
    });
  }

  return { functions: [...found.values()].sort((a, b) => a.line - b.line), classRanges };
}

function extractImportBindings(clean) {
  const out = [];
  const pushNamed = (list, spec, index) => {
    for (const part of String(list ?? '').split(',')) {
      const item = part.trim();
      if (!item) continue;
      const [original, local] = item.split(/\s+as\s+/);
      if (!original) continue;
      out.push({ local: (local ?? original).trim(), imported: original.trim(), spec, index, kind: 'named' });
    }
  };
  let match;
  const defaultNamed = /\bimport\s+([A-Za-z_$][\w$]*)\s*(?:,\s*\{([^}]*)\})?\s+from\s+['"]([^'"]+)['"]/g;
  while ((match = defaultNamed.exec(clean)) !== null) {
    out.push({ local: match[1], imported: 'default', spec: match[3], index: match.index, kind: 'default' });
    if (match[2]) pushNamed(match[2], match[3], match.index);
  }
  const named = /\bimport\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g;
  while ((match = named.exec(clean)) !== null) {
    pushNamed(match[1], match[2], match.index);
  }
  const namespace = /\bimport\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]/g;
  while ((match = namespace.exec(clean)) !== null) {
    out.push({ local: match[1], imported: '*', spec: match[2], index: match.index, kind: 'namespace' });
  }
  const seen = new Set();
  return out.filter((item) => {
    const key = `${item.local}|${item.imported}|${item.spec}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function findInnermostFunction(functions, index) {
  let best = null;
  for (const fn of functions) {
    if (index >= fn.bodyStart && index <= fn.bodyEnd) {
      if (!best || (fn.bodyEnd - fn.bodyStart) < (best.bodyEnd - best.bodyStart)) best = fn;
    }
  }
  return best;
}

function extractFunctionCalls(body, starts, bodyStart, params = []) {
  const out = [];
  let match;
  const propCalls = /\bprops\s*\.\s*([A-Za-z_$][\w$]*)\s*(?:\?\.)?\s*\(/g;
  while ((match = propCalls.exec(body)) !== null) {
    out.push({
      kind: 'prop',
      propName: match[1],
      name: match[1],
      index: bodyStart + match.index,
      line: lineAt(starts, bodyStart + match.index),
    });
  }
  const paramNames = new Set((params ?? []).map((raw) => String(raw ?? '')
    .trim()
    .replace(/^\.\.\./, '')
    .split(/[:=]/)[0]
    .trim()
    .replace(/\?$/, ''))
    .filter((name) => /^[A-Za-z_$][\w$]*$/.test(name)));
  for (const name of paramNames) {
    if (name === 'props') continue;
    const pattern = new RegExp(`\\b${escapeRe(name)}\\s*(?:\\?\\.)?\\s*\\(`, 'g');
    while ((match = pattern.exec(body)) !== null) {
      out.push({
        kind: 'param',
        paramName: name,
        name,
        index: bodyStart + match.index,
        line: lineAt(starts, bodyStart + match.index),
      });
    }
  }
  const thisCalls = /\bthis\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
  while ((match = thisCalls.exec(body)) !== null) {
    out.push({ kind: 'this', name: match[1], index: bodyStart + match.index, line: lineAt(starts, bodyStart + match.index) });
  }
  const thisChainTwo = /(?:^|[^\w$])this\s*\??\.\s*([A-Za-z_$][\w$]*)\s*\??\.\s*([A-Za-z_$][\w$]*)\s*\??\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
  while ((match = thisChainTwo.exec(body)) !== null) {
    out.push({ kind: 'chain-this2', field: match[1], member: match[2], name: match[3], index: bodyStart + match.index, line: lineAt(starts, bodyStart + match.index) });
  }
  const thisChainOne = /(?:^|[^\w$])this\s*\??\.\s*([A-Za-z_$][\w$]*)\s*\??\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
  while ((match = thisChainOne.exec(body)) !== null) {
    out.push({ kind: 'chain-this1', field: match[1], name: match[2], index: bodyStart + match.index, line: lineAt(starts, bodyStart + match.index) });
  }
  const chained = /(?:^|[^\w$])([A-Za-z_$][\w$]*)\s*\??\.\s*([A-Za-z_$][\w$]*)\s*\??\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
  while ((match = chained.exec(body)) !== null) {
    if (match[1] === 'this') continue;
    const at = bodyStart + match.index + match[0].indexOf(match[1]);
    out.push({ kind: 'chain', root: match[1], member: match[2], name: match[3], index: at, line: lineAt(starts, at) });
  }
  const namespaceCalls = /\b([A-Za-z_$][\w$]*)\s*\??\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
  while ((match = namespaceCalls.exec(body)) !== null) {
    if (match[1] === 'this') continue;
    out.push({ kind: 'namespace', object: match[1], name: match[2], index: bodyStart + match.index, line: lineAt(starts, bodyStart + match.index) });
  }
  const localCalls = /(^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/g;
  while ((match = localCalls.exec(body)) !== null) {
    const name = match[2];
    if (JS_CONTROL.has(name)) continue;
    const prefix = body.slice(Math.max(0, match.index - 12), match.index + match[1].length);
    if (/\b(?:function|new)\s*$/.test(prefix) || /=>\s*$/.test(prefix)) continue;
    out.push({ kind: 'local', name, index: bodyStart + match.index, line: lineAt(starts, bodyStart + match.index) });
  }
  const seen = new Set();
  return out.filter((item) => {
    const key = `${item.kind}|${item.object ?? ''}|${item.root ?? ''}|${item.field ?? ''}|${item.member ?? ''}|${item.name}|${item.line}`;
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
  transparentWrappers = [],
  onProgress = null,
  shouldStop = null,
} = {}) {
  const stopCheck = () => {
    if (shouldStop?.()) throw new AppError('GRAPH_BUILD_CANCELLED', '图谱生成已停止', { exitCode: 2 });
  };
  stopCheck();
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
  const walked = await walk(
    resolvedRoot,
    (name) => WEB_EXTS.has(path.extname(name).toLowerCase()) && !name.includes('.min.'),
    maxFiles,
  );
  const pairs = walked
    .map((file) => ({ file, relative: normalizeRel(path.relative(resolvedRoot, file)) }))
    .filter((item) => !isTestWebFile(item.relative));
  const files = pairs.map((item) => item.file);
  const relativeFiles = pairs.map((item) => item.relative);
  const fileSet = new Set(relativeFiles);
  const frameworks = new Set();
  if (relativeFiles.some((file) => file.toLowerCase().endsWith('.vue'))) frameworks.add('vue');
  if (!frameworks.has('vue')) {
    for (const base of [resolvedRoot, path.dirname(resolvedRoot)]) {
      try {
        const pkg = JSON.parse(await readFile(path.join(base, 'package.json'), 'utf8'));
        const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
        if (deps.vue) {
          frameworks.add('vue');
          break;
        }
      } catch {
        // no readable package.json at this level
      }
    }
  }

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
  let functionCalls = 0;
  let seq = 0;
  const fileData = [];
  for (let index = 0; index < files.length; index += 1) {
    stopCheck();
    const relative = relativeFiles[index];
    const text = await readText(files[index]).catch(() => null);
    if (!text) continue;
    const clean = maskJsComments(text);
    const structural = maskJsComments(text, { maskStrings: true });
    const starts = lineStarts(text);

    const imports = extractImportBindings(clean);
    const importMap = new Map();
    for (const item of imports) {
      const resolved = resolveImport(item.spec, relative, fileSet);
      if (!resolved) continue;
      importMap.set(item.local, {
        targetFile: resolved.file,
        imported: item.imported,
        kind: item.kind,
        confidence: resolved.confidence,
      });
    }
    const wrapperNames = transparentWrappersForFile(relative, transparentWrappers, frameworks);
    const opaqueWrappers = opaqueWrappersForFile(relative, frameworks);
    const { functions, classRanges } = extractFunctions(clean, structural, relative);
    const ruleInfo = analyzeFileRules({ text, clean, starts, file: relative, importMap, frameworks });
    functions.push(...(ruleInfo.extraFunctions ?? []));
    const classFields = extractClassFields(clean, classRanges);
    const instances = extractFileInstances(clean);
    const receiverInfo = collectReceiverBindings({
      clean,
      starts,
      lineAt,
      file: relative,
      wrapperNames,
      opaqueWrappers,
      classFields,
      extraBindings: ruleInfo.refBindings,
    });
    for (const fn of functions) {
      const nodeId = webFunctionNodeId(relative, fn.name, fn.line);
      fn.nodeId = nodeId;
      addNode({
        id: nodeId,
        kind: 'function',
        name: `${relative}#${fn.displayName ?? fn.name}`,
        file: relative,
        line: fn.line,
        meta: {
          language: path.posix.extname(relative).slice(1),
          params: fn.params.length,
          signature: `${fn.name}(${fn.params.join(', ')})`,
          exported: Boolean(fn.exported),
          defaultExport: Boolean(fn.defaultExport),
          exportName: fn.exportName ?? null,
          fnKind: fn.kind,
          ownerClass: fn.ownerClass ?? null,
          internalName: fn.displayName ? fn.name : undefined,
          displayName: fn.displayName ?? undefined,
          synthetic: fn.synthetic ?? undefined,
          startLine: fn.line,
          endLine: lineAt(starts, fn.bodyEnd),
        },
      });
      edges.push({
        from: frontendFileNodeId(relative),
        to: nodeId,
        kind: 'defines',
        confidence: 'high',
        reason: 'function-declaration',
        file: relative,
        line: fn.line,
      });
      const body = clean.slice(fn.bodyStart, fn.bodyEnd);
      fn.calls = extractFunctionCalls(body, starts, fn.bodyStart, fn.params)
        .filter((call) => findInnermostFunction(functions, call.index) === fn);
    }

    for (const item of extractImports(clean)) {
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
    for (const call of extractApiCalls(clean)) {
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
      const owner = findInnermostFunction(functions, call.index);
      if (owner?.nodeId) {
        edges.push({
          from: owner.nodeId,
          to: id,
          kind: 'calls',
          confidence: 'high',
          reason: 'contains-request',
          file: relative,
          line,
        });
      }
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
    fileData.push({
      relative,
      functions,
      imports,
      importMap,
      starts,
      classFields,
      classNames: classRanges.map((range) => range.name),
      instances,
      receiverBindings: receiverInfo.bindings,
      propBindings: ruleInfo.propBindings ?? [],
      exposed: ruleInfo.exposed ?? new Set(),
    });
  }

  // Resolve imported/local function calls after every file has its function nodes.
  const functionsByFile = new Map();
  for (const data of fileData) {
    const byName = new Map();
    for (const fn of data.functions) {
      if (!byName.has(fn.name)) byName.set(fn.name, fn);
      if (fn.defaultExport) byName.set('default', fn);
    }
    functionsByFile.set(data.relative, byName);
  }
  const allFunctionsByFile = new Map();
  const factoriesByFile = new Map();
  const propBindings = [];
  const exposedByFile = new Map();
  for (const data of fileData) {
    allFunctionsByFile.set(data.relative, data.functions);
    exposedByFile.set(data.relative, data.exposed ?? new Set());
    const factories = new Map();
    for (const fn of data.functions) {
      const typeName = fn.returnNewType ?? (fn.returnType ? fn.returnType.split(/[<>\s|]/)[0] : null);
      if (!typeName) continue;
      if (!factories.has(fn.name)) {
        factories.set(fn.name, {
          name: fn.name,
          typeName,
          file: data.relative,
          line: fn.line,
          confidence: 'medium',
          via: 'factory-return',
        });
      }
    }
    factoriesByFile.set(data.relative, factories);
    for (const binding of data.propBindings ?? []) {
      const callbackFn = functionsByFile.get(binding.parentFile)?.get(binding.callbackName);
      if (!callbackFn?.nodeId) continue;
      propBindings.push({
        ...binding,
        callbackNodeId: callbackFn.nodeId,
        callbackDisplayName: binding.callbackDisplayName ?? callbackFn.displayName ?? callbackFn.name,
      });
    }
  }
  const unresolvedReceivers = [];
  const propCalls = [];
  const typeTargetFor = (typeName, fromFile, importMap) => {
    const text = String(typeName ?? '').trim();
    if (!text) return null;
    const simple = text.split('.').pop();
    const base = text.split('.')[0];
    const imported = importMap?.get(base) ?? importMap?.get(simple);
    if (imported) return { file: imported.targetFile, className: simple, via: 'import' };
    const source = fileData.find((item) => item.relative === fromFile);
    if (source?.classNames?.includes(simple)) return { file: fromFile, className: simple, via: 'local-class' };
    if (functionsByFile.get(fromFile)?.has(simple)) return { file: fromFile, className: null, via: 'local-export' };
    return null;
  };
  const resolveFactory = (name, fromFile, importMap) => {
    const local = factoriesByFile.get(fromFile)?.get(name);
    if (local) return local;
    const imported = importMap?.get(name);
    if (imported) {
      const remote = factoriesByFile.get(imported.targetFile)?.get(imported.imported === 'default' ? name : imported.imported);
      if (remote) return remote;
    }
    return null;
  };
  const classifyFactory = (name, fromFile, importMap) => {
    if (functionsByFile.get(fromFile)?.has(name)) return 'factory-no-return';
    const data = fileData.find((item) => item.relative === fromFile);
    const imported = data?.imports?.find((item) => item.local === name);
    if (!imported) return 'external';
    const resolved = importMap?.get(imported.local);
    if (resolved?.targetFile) {
      const target = functionsByFile.get(resolved.targetFile);
      const symbol = imported.imported === 'default' ? 'default' : imported.imported;
      return target?.has(symbol) || target?.has(name) ? 'factory-no-return' : 'project-unindexed';
    }
    const spec = String(imported.spec ?? '');
    if (!spec.startsWith('.') && !spec.startsWith('@/') && !spec.startsWith('~@/')) return 'external';
    if (spec.startsWith('../') || spec.startsWith('..\\')) return 'external';
    return 'project-unindexed';
  };
  const functionsByClass = new Map();
  const classFieldsByClass = new Map();
  const instancesByFile = new Map();
  for (const data of fileData) {
    instancesByFile.set(data.relative, data.instances ?? new Map());
    for (const [className, fields] of data.classFields ?? []) {
      classFieldsByClass.set(className, new Map([...(classFieldsByClass.get(className) ?? []), ...fields]));
    }
    for (const fn of data.functions) {
      if (!fn.ownerClass) continue;
      const byName = functionsByClass.get(fn.ownerClass) ?? new Map();
      if (!byName.has(fn.name)) byName.set(fn.name, fn);
      functionsByClass.set(fn.ownerClass, byName);
    }
  }
  const edgeSeen = new Set(edges.map((edge) => `${edge.from}|${edge.to}|${edge.kind}|${edge.line ?? ''}`));

  const resolveReceiverCall = (call, fn, data) => {
    let receiverName = null;
    let members = [];
    if (call.kind === 'chain') {
      receiverName = call.root;
      members = [call.member];
    } else if (call.kind === 'chain-this1') {
      receiverName = call.field;
    } else if (call.kind === 'chain-this2') {
      receiverName = call.field === '$refs' ? call.member : call.field;
      if (call.field !== '$refs') members = [call.member];
    } else if (call.kind === 'namespace') {
      receiverName = call.object;
    } else {
      return null;
    }
    if (receiverName === 'props') return null;
    let binding = data.receiverBindings?.get(receiverName);
    let bindingFile = data.relative;
    let bindingImportMap = data.importMap;
    if (!binding) {
      const imported = data.importMap?.get(receiverName);
      if (imported) {
        const targetData = fileData.find((item) => item.relative === imported.targetFile);
        const exportedName = imported.imported === 'default' ? receiverName : imported.imported;
        binding = targetData?.receiverBindings?.get(exportedName);
        if (binding) {
          bindingFile = imported.targetFile;
          bindingImportMap = targetData?.importMap;
        }
      }
    }
    // Only assignments/rule bindings count as receivers; a random object.method()
    // must not create an unresolved record or a guessed edge. Ref-like syntax
    // (`x.value?.m()` / `this.$refs.x.m()`) is the exception: if its binding is
    // missing, report it so an unparsed framework template is explicit.
    if (!binding) {
      const refLike = (call.kind === 'chain' && call.member === 'value')
        || (call.kind === 'chain-this2' && call.field === '$refs');
      if (refLike) {
        return { status: 'unresolved', reason: 'receiver-binding-missing', receiver: receiverName };
      }
      return null;
    }
    // Framework primitives (ref/reactive/computed/defineStore/...) are opaque:
    // type cannot be determined statically, so they must not create edges,
    // unresolved records, or noise.
    if (binding.kind === 'opaque') return null;
    // Ordinary object literals / scalar assignments are not receivers. Only
    // real type sources (new / wrapper / factory / template ref) produce
    // receiver edges or unresolved-receiver records.
    if (binding.kind === 'unknown') return null;

    let typeTarget = null;
    let confidence = binding.confidence ?? 'medium';
    if (binding.typeFile) {
      typeTarget = { file: binding.typeFile, className: binding.className ?? null, via: binding.via };
    } else if (binding.kind === 'factory') {
      const factory = resolveFactory(binding.factory, bindingFile, bindingImportMap);
      if (!factory) {
        const classification = classifyFactory(binding.factory, bindingFile, bindingImportMap);
        if (classification === 'external') return null;
        return {
          status: 'unresolved',
          reason: classification === 'factory-no-return' ? 'factory-no-return' : 'project-unindexed',
          receiver: receiverName,
        };
      }
      const factoryData = fileData.find((item) => item.relative === factory.file);
      typeTarget = typeTargetFor(factory.typeName, factory.file, factoryData?.importMap);
      confidence = factory.confidence ?? 'medium';
    } else if (binding.typeName) {
      typeTarget = typeTargetFor(binding.typeName, bindingFile, bindingImportMap);
    }
    if (!typeTarget) {
      return { status: 'unresolved', reason: 'unknown-type', receiver: receiverName };
    }

    if (members[0] === 'value') members = members.slice(1);
    let lookupFile = typeTarget.file;
    let lookupClass = typeTarget.className;
    for (const member of members) {
      const source = fileData.find((item) => item.relative === lookupFile);
      const fieldType = lookupClass ? source?.classFields?.get(lookupClass)?.get(member) : null;
      if (!fieldType) return { status: 'unresolved', reason: 'member-not-found', receiver: receiverName };
      const next = typeTargetFor(fieldType, lookupFile, source?.importMap);
      if (!next) return { status: 'unresolved', reason: 'unknown-type', receiver: receiverName };
      lookupFile = next.file;
      lookupClass = next.className;
    }
    const exposed = exposedByFile.get(lookupFile);
    if (binding.typeFile && exposed?.size > 0 && !exposed.has(call.name)) {
      return { status: 'unresolved', reason: 'not-exposed', receiver: receiverName };
    }
    const selection = selectMethodCandidates({
      typeTarget: { file: lookupFile, className: lookupClass },
      methodName: call.name,
      functions: allFunctionsByFile.get(lookupFile) ?? [],
    });
    return { ...selection, receiver: receiverName, confidence, via: binding.via ?? typeTarget.via };
  };

  for (const data of fileData) {
    const importMap = new Map();
    for (const item of data.imports) {
      const resolved = resolveImport(item.spec, data.relative, fileSet);
      if (!resolved) continue;
      importMap.set(item.local, { targetFile: resolved.file, imported: item.imported, kind: item.kind, confidence: resolved.confidence });
    }
    const localByName = functionsByFile.get(data.relative) ?? new Map();
    for (const fn of data.functions) {
      for (const call of fn.calls ?? []) {
        if (call.kind === 'prop' && call.propName) {
          propCalls.push({
            file: data.relative,
            functionId: fn.nodeId,
            functionName: fn.name,
            functionDisplayName: fn.displayName ?? fn.name,
            line: call.line,
            propName: call.propName,
          });
        }
        let target = null;
        let confidence = 'high';
        let reason = 'local-call';
        if (call.kind === 'this') {
          target = localByName.get(call.name) ?? null;
          reason = 'this-call';
        } else if (call.kind === 'local') {
          const imported = importMap.get(call.name);
          if (imported) {
            const targetFns = functionsByFile.get(imported.targetFile);
            target = imported.imported === 'default'
              ? targetFns?.get('default')
              : targetFns?.get(imported.imported);
            confidence = imported.confidence === 'high' && target ? 'high' : 'medium';
            reason = target ? (imported.kind === 'named' ? 'imported-call' : 'default-import-call') : 'wrapper-module';
            if (!target) {
              const fileNode = frontendFileNodeId(imported.targetFile);
              const key = `${fn.nodeId}|${fileNode}|calls|${call.line}`;
              if (!edgeSeen.has(key)) {
                edgeSeen.add(key);
                edges.push({ from: fn.nodeId, to: fileNode, kind: 'calls', confidence: 'medium', reason, file: data.relative, line: call.line });
                functionCalls += 1;
              }
              continue;
            }
          } else {
            target = localByName.get(call.name) ?? null;
          }
        } else if (call.kind === 'chain' || call.kind === 'chain-this1' || call.kind === 'chain-this2') {
          const ownerClass = fn.ownerClass ?? null;
          const ownerFields = ownerClass ? classFieldsByClass.get(ownerClass) : null;
          const rootField = call.kind === 'chain' ? call.root : call.field;
          const importedRoot = call.kind === 'chain' ? importMap.get(rootField) : null;
          const importedInstances = importedRoot ? instancesByFile.get(importedRoot.targetFile) : null;
          const rootType = (ownerFields ? ownerFields.get(rootField) : null)
            ?? (call.kind === 'chain' ? data.instances?.get(rootField) : null)
            ?? (importedInstances
              ? importedInstances.get(importedRoot?.imported === 'default' ? rootField : importedRoot?.imported)
              : null);
          if (rootType) {
            let targetType = rootType;
            if (call.kind === 'chain' || call.kind === 'chain-this2') {
              const memberFields = classFieldsByClass.get(rootType);
              targetType = memberFields?.get(call.member) ?? null;
            }
            if (targetType) {
              target = functionsByClass.get(targetType)?.get(call.name) ?? null;
              reason = 'member-chain';
              confidence = target ? 'high' : 'medium';
            }
          }
        } else if (call.kind === 'namespace') {
          const imported = importMap.get(call.object);
          if (imported && imported.imported === '*') {
            const targetFns = functionsByFile.get(imported.targetFile);
            target = targetFns?.get(call.name) ?? null;
            confidence = 'medium';
            reason = 'namespace-call';
            if (!target) {
              const fileNode = frontendFileNodeId(imported.targetFile);
              const key = `${fn.nodeId}|${fileNode}|calls|${call.line}`;
              if (!edgeSeen.has(key)) {
                edgeSeen.add(key);
                edges.push({ from: fn.nodeId, to: fileNode, kind: 'calls', confidence, reason, file: data.relative, line: call.line });
                functionCalls += 1;
              }
              continue;
            }
          }
        }
        if (!target) {
          const resolved = resolveReceiverCall(call, fn, data);
          if (resolved) {
            if (resolved.status === 'resolved') {
              target = resolved.target;
              confidence = resolved.confidence ?? 'medium';
              reason = resolved.via === 'vue-template-ref' ? 'component-ref-call' : 'receiver-type';
            } else {
              unresolvedReceivers.push(unresolvedReceiver({
                file: data.relative,
                functionName: fn.name,
                line: call.line,
                receiver: resolved.receiver ?? null,
                reason: resolved.reason,
                candidates: resolved.candidates ?? null,
              }));
              continue;
            }
          }
        }
        if (!target || !target.nodeId || target.nodeId === fn.nodeId) continue;
        const key = `${fn.nodeId}|${target.nodeId}|calls|${call.line}`;
        if (edgeSeen.has(key)) continue;
        edgeSeen.add(key);
        edges.push({ from: fn.nodeId, to: target.nodeId, kind: 'calls', confidence, reason, file: data.relative, line: call.line });
        functionCalls += 1;
      }
    }
  }

  stopCheck();
  onProgress?.({ label: '前端索引完成', status: 'done' });
  return {
    nodes,
    edges,
    stats: {
      files: files.length,
      imports: importCount,
      apiCalls,
      matchedCalls,
      functions: fileData.reduce((sum, data) => sum + data.functions.length, 0),
      functionCalls,
      unresolvedReceivers: unresolvedReceivers.length,
    },
    unresolvedReceivers,
    propCalls,
    propBindings,
    warnings,
  };
}

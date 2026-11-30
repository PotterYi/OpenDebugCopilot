import { readFile, readdir, stat } from 'node:fs/promises';
import { AppError } from '../core/errors.mjs';
import path from 'node:path';
import {
  classNodeId,
  endpointNodeId,
  entryNodeId,
  joinRoutePaths,
  methodNodeId,
  normalizeGraphPath,
  sqlNodeId,
  tableNodeId,
} from './schema.mjs';

const JAVA_EXT = '.java';
const XML_EXT = '.xml';
const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.tmp', 'runs', 'dist', 'build', 'target', 'out',
  'coverage', '.idea', '.vscode', '.next', '.nuxt', 'vendor', 'test', 'tests',
]);
const MAX_FILE_BYTES = 3 * 1024 * 1024;
const CONTROL_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'try', 'synchronized', 'return',
  'throw', 'else', 'do', 'new', 'super', 'this', 'case', 'default', 'assert',
]);
const COMMON_STATIC_RECEIVERS = new Set([
  'String', 'StringBuilder', 'StringBuffer', 'Objects', 'System', 'Math',
  'Collections', 'Arrays', 'Optional', 'Stream', 'Collectors', 'LocalDate',
  'LocalDateTime', 'LocalTime', 'BigDecimal', 'BigInteger', 'Integer', 'Long',
  'Boolean', 'Double', 'Float', 'Short', 'Byte', 'Character', 'UUID', 'Date',
  'Instant', 'Duration', 'List', 'Map', 'Set', 'Iterable',
]);

const normalizeRel = (value) => String(value ?? '').split('\\').join('/');

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') starts.push(i + 1);
  }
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
 * Replace comments with spaces (and optionally string/char contents) while
 * keeping every character offset stable, so line numbers stay correct.
 */
function maskJava(text, { maskStrings = false } = {}) {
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
        state = 'line-comment';
        blank(i);
        blank(i + 1);
        i += 1;
      } else if (c === '/' && next === '*') {
        state = 'block-comment';
        blank(i);
        blank(i + 1);
        i += 1;
      } else if (c === '"' && text.slice(i, i + 3) === '"""') {
        state = 'text-block';
        if (maskStrings) {
          blank(i);
          blank(i + 1);
          blank(i + 2);
        }
        i += 2;
      } else if (c === '"') {
        state = 'string';
        if (maskStrings) blank(i);
      } else if (c === "'") {
        state = 'char';
        if (maskStrings) blank(i);
      }
    } else if (state === 'line-comment') {
      if (c === '\n') state = 'code';
      else blank(i);
    } else if (state === 'block-comment') {
      if (c === '*' && next === '/') {
        blank(i);
        blank(i + 1);
        i += 1;
        state = 'code';
      } else {
        blank(i);
      }
    } else if (state === 'text-block') {
      if (c === '"' && text.slice(i, i + 3) === '"""') {
        if (maskStrings) {
          blank(i);
          blank(i + 1);
          blank(i + 2);
        }
        i += 2;
        state = 'code';
      } else if (maskStrings) {
        blank(i);
      }
    } else if (state === 'string' || state === 'char') {
      const quote = state === 'string' ? '"' : "'";
      if (c === '\\') {
        if (maskStrings) {
          blank(i);
          if (i + 1 < chars.length) blank(i + 1);
        }
        i += 1;
      } else if (c === quote) {
        if (maskStrings) blank(i);
        state = 'code';
      } else if (maskStrings) {
        blank(i);
      }
    }
  }
  return chars.join('');
}

function findMatching(structural, openIndex, open = '{', close = '}') {
  let depth = 0;
  for (let i = openIndex; i < structural.length; i += 1) {
    if (structural[i] === open) depth += 1;
    else if (structural[i] === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseAnnotationList(text, start, end) {
  const list = [];
  let i = start;
  while (i < end) {
    const at = text.indexOf('@', i);
    if (at === -1 || at >= end) break;
    // Skip e-mail-like or annotation-looking strings; the caller passes prefixes.
    let j = at + 1;
    while (j < end && /[A-Za-z0-9_$.]/.test(text[j])) j += 1;
    const name = text.slice(at + 1, j);
    if (!name) {
      i = at + 1;
      continue;
    }
    let args = null;
    let k = j;
    while (k < end && /\s/.test(text[k])) k += 1;
    if (text[k] === '(') {
      const close = findMatching(text, k, '(', ')');
      if (close !== -1 && close < end) {
        args = text.slice(k + 1, close);
        k = close + 1;
      }
    }
    list.push({ name, args, start: at, end: k });
    i = k;
  }
  return list;
}

function stringLiterals(text) {
  const out = [];
  const re = /"((?:\\.|[^"\\])*)"/g;
  let match;
  while ((match = re.exec(text ?? '')) !== null) {
    out.push(match[1].replace(/\\(["\\/])/g, '$1'));
  }
  return out;
}

function annotationPaths(args) {
  if (!args) return [];
  // Only value/path are routing attributes. produces/consumes/headers/name are
  // also strings and must never become endpoints.
  const named = [];
  const re = /(?:value|path)[ \t]*=[ \t]*([{][^}]*[}]|"[^"]*")/g;
  let match;
  while ((match = re.exec(args)) !== null) {
    named.push(...stringLiterals(match[1]));
  }
  if (named.length > 0) return named;
  const shortcut = args.split(/,?\s*(?:method|produces|consumes|headers|params|name)\s*=/)[0];
  return stringLiterals(shortcut);
}

function parseTypeName(text) {
  const cleaned = String(text ?? '')
    .replace(/@[\w.]+(?:\([^)]*\))?/g, ' ')
    .replace(/\b(?:final|volatile|transient)\b/g, ' ')
    .trim();
  const withoutGenerics = cleaned.replace(/<.*>/g, '').replace(/\[\]/g, '').trim();
  const simple = withoutGenerics.split('.').pop() ?? withoutGenerics;
  return { raw: withoutGenerics, simple };
}

function splitClassHeader(header) {
  let text = String(header ?? '').trim();
  if (!text.startsWith('<')) return { typeParamsRaw: '', rest: text };
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '<') depth += 1;
    else if (text[i] === '>') {
      depth -= 1;
      if (depth === 0) return { typeParamsRaw: text.slice(1, i), rest: text.slice(i + 1).trim() };
    }
  }
  return { typeParamsRaw: '', rest: text };
}

function parseTypeParameters(raw) {
  return rawTypeList(raw).map((item) => {
    const match = /^([A-Za-z_$][\w$]*)/.exec(item);
    if (!match) return null;
    const boundMatch = /[ 	]extends[ 	]+([\s\S]+)$/.exec(item);
    return {
      name: match[1],
      boundsRaw: boundMatch ? boundMatch[1].trim() : '',
    };
  }).filter(Boolean);
}

function parseRawGeneric(raw) {
  const text = String(raw ?? '').trim();
  const match = /^([\w.$]+)\s*<([\s\S]+)>$/.exec(text);
  if (!match) return { base: text.split('.')[0] === text ? text : text, args: [] };
  return { base: match[1], args: rawTypeList(match[2]) };
}

function rawTypeList(text) {
  const out = [];
  let depth = 0;
  let start = 0;
  const value = String(text ?? '');
  for (let i = 0; i < value.length; i += 1) {
    const c = value[i];
    if (c === '<') depth += 1;
    else if (c === '>') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      const part = value.slice(start, i).trim();
      if (part) out.push(part);
      start = i + 1;
    }
  }
  const tail = value.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function genericArgumentFor(rawTypes, baseName) {
  for (const raw of rawTypes) {
    const match = /^([\w.$]+)\s*<(.+)>$/.exec(String(raw).trim());
    if (!match) continue;
    const simple = match[1].split('.').pop();
    if (simple !== baseName) continue;
    const args = rawTypeList(match[2]);
    if (args.length > 0) return parseTypeName(args[0].replace(/^\?\s*(?:extends|super)\s+/, '')).simple;
  }
  return null;
}

function annotationString(annotations, name) {
  const annotation = (annotations ?? []).find((item) => item.name.split('.').pop() === name);
  if (!annotation) return null;
  return annotationPaths(annotation.args)[0] ?? null;
}

function typeList(text) {
  return String(text ?? '')
    .replace(/<[^<>]*>/g, '')
    .split(',')
    .map((item) => item.trim().split(/\s+/).pop())
    .map((item) => item?.replace(/[<>{};]/g, ''))
    .filter(Boolean);
}

function parseParams(text) {
  const params = [];
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '<') depth += 1;
    else if (c === '>') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const annotations = parseAnnotationList(trimmed, 0, trimmed.length);
    const semicolon = trimmed.lastIndexOf(']');
    const withoutAnnotations = trimmed.replace(/@[\w.]+(?:\([^)]*\))?/g, ' ').trim();
    const tokens = withoutAnnotations.split(/\s+/).filter(Boolean);
    const name = tokens.pop()?.replace(/\[\]$/, '') ?? null;
    const type = parseTypeName(tokens.join(' '));
    params.push({
      name,
      type: type.simple,
      rawType: type.raw,
      annotations: annotations.map((item) => item.name),
      _semicolon: semicolon,
    });
  }
  return params;
}

function detectStereotype(annotationNames, fqcn, kind, file, imports = new Set()) {
  const names = new Set(annotationNames);
  if (names.has('RestController') || names.has('Controller')) return { stereotype: 'controller', reason: 'annotation' };
  if (names.has('DubboService')) return { stereotype: 'provider', reason: 'annotation' };
  if (names.has('Path')) return { stereotype: 'rest', reason: 'jax-rs' };
  if (names.has('Service') && [...imports].some((name) => /(?:alibaba|apache)\.dubbo\..*annotation\.Service$/.test(name))) {
    return { stereotype: 'provider', reason: 'dubbo-import' };
  }
  if (names.has('Service')) return { stereotype: 'service', reason: 'annotation' };
  if (names.has('Mapper')) return { stereotype: 'mapper', reason: 'annotation' };
  if (names.has('Repository')) return { stereotype: 'repository', reason: 'annotation' };
  if (names.has('Component')) return { stereotype: 'component', reason: 'annotation' };
  if (kind === 'interface') {
    const normalized = normalizeGraphPath(file);
    const packageText = fqcn.slice(0, Math.max(0, fqcn.lastIndexOf('.')));
    if (/\/mapper\//i.test(normalized) || /(?:^|\.)mapper(?:\.|$)/i.test(packageText)) {
      return { stereotype: 'mapper', reason: 'package-heuristic' };
    }
    if (/(?:^|\.)service(?:\.|$)/i.test(packageText)) {
      return { stereotype: 'service', reason: 'package-heuristic' };
    }
  }
  return { stereotype: 'other', reason: 'none' };
}

const JAX_RS_HTTP_ANNOTATIONS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']);

function jaxRsMapping(annotations = []) {
  const paths = [];
  const http = [];
  for (const annotation of annotations) {
    const short = annotation.name.split('.').pop();
    if (short === 'Path') paths.push(...annotationPaths(annotation.args));
    if (JAX_RS_HTTP_ANNOTATIONS.has(short)) http.push(short);
  }
  return {
    paths: [...new Set(paths)],
    http: [...new Set(http)],
    hasPath: annotations.some((annotation) => annotation.name.split('.').pop() === 'Path'),
  };
}

function mappingOf(annotations) {
  const mappings = [];
  for (const annotation of annotations) {
    const short = annotation.name.split('.').pop();
    const paths = annotationPaths(annotation.args);
    const source = annotation.args ?? '';
    if (short === 'GetMapping') mappings.push({ http: ['GET'], paths, reason: 'GetMapping' });
    else if (short === 'PostMapping') mappings.push({ http: ['POST'], paths, reason: 'PostMapping' });
    else if (short === 'PutMapping') mappings.push({ http: ['PUT'], paths, reason: 'PutMapping' });
    else if (short === 'DeleteMapping') mappings.push({ http: ['DELETE'], paths, reason: 'DeleteMapping' });
    else if (short === 'PatchMapping') mappings.push({ http: ['PATCH'], paths, reason: 'PatchMapping' });
    else if (short === 'RequestMapping') {
      const methods = [...source.matchAll(/RequestMethod\.(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)/g)].map((item) => item[1]);
      mappings.push({ http: methods.length > 0 ? methods : ['ANY'], paths, reason: 'RequestMapping' });
    }
  }
  return mappings;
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

function buildDepthMap(structural, start, end) {
  const map = new Int16Array(Math.max(0, end - start + 1));
  let depth = 0;
  for (let i = start; i <= end; i += 1) {
    map[i - start] = depth;
    if (structural[i] === '{') depth += 1;
    else if (structural[i] === '}') depth -= 1;
  }
  return map;
}

const CLASS_RE = /((?:@\s*[A-Za-z_$][\w$]*(?:\s*\((?:[^()]|\([^()]*\))*\))?\s*)*)(?:(?:public|protected|private|abstract|final|static|sealed|non-sealed|strictfp)\s+)*(class|interface|enum|record)\s+([A-Za-z_$][\w$]*)([^{;]*)/g;
const METHOD_RE = /((?:@\s*[A-Za-z_$][\w$]*(?:\s*\((?:[^()]|\([^()]*\))*\))?\s*)*)((?:(?:public|protected|private|static|final|abstract|synchronized|native|default|strictfp)\s+)*)((?:[A-Za-z_$][\w$]*(?:\s*<[^;{}()]*>)?(?:\[\])?)\s+)?([A-Za-z_$][\w$]*)\s*\(((?:[^()]|\([^()]*\))*)\)\s*(?:throws\s+[^{]+)?\{/g;
const ABSTRACT_METHOD_RE = /((?:@\s*[A-Za-z_$][\w$]*(?:\s*\((?:[^()]|\([^()]*\))*\))?\s*)*)((?:(?:public|protected|private|static|final|abstract|default)\s+)*)((?:[A-Za-z_$][\w$]*(?:\s*<[^;{}()]*>)?(?:\[\])?)\s+)([A-Za-z_$][\w$]*)\s*\(((?:[^()]|\([^()]*\))*)\)\s*(?:throws\s+[^{]+)?;/g;
const FIELD_RE = /((?:@\s*[A-Za-z_$][\w$]*(?:\s*\((?:[^()]|\([^()]*\))*\))?\s*)*)((?:(?:private|protected|public|static|final|transient|volatile)\s+)+)([A-Za-z_$][\w$]*(?:\s*<[^;{}()]*>)?(?:\[\])?)\s+([A-Za-z_$][\w$]*)\s*(?:=[^;]*)?;/g;
const LOCAL_RE = /\b([A-Z][\w$]*(?:\s*<[^;{}()]*>)?(?:\[\])?)\s+([a-z_$][\w$]*)\s*(?:=|;)/g;
const NEW_RE = /\bnew\s+([A-Z][\w$]*)\s*\(/g;
const CALL_RE = /\b([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g;

const NUMERIC_TYPES = new Set(['byte', 'short', 'int', 'long', 'float', 'double', 'Byte', 'Short', 'Integer', 'Long', 'Float', 'Double', 'BigDecimal', 'BigInteger', 'Number']);

function splitTopLevelArgs(text) {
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

function matchingParen(structural, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < structural.length; i += 1) {
    if (structural[i] === '(') depth += 1;
    else if (structural[i] === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function inferArgType(arg, vars) {
  const text = String(arg ?? '').trim();
  if (!text) return null;
  if (text === 'null') return 'null';
  if ((text.startsWith('"') && text.endsWith('"'))
    || (text.startsWith("'") && text.endsWith("'"))
    || (text.startsWith('`') && text.endsWith('`'))) return 'String';
  if (/^(?:true|false)$/.test(text)) return 'boolean';
  if (/^-?\d+[lL]?$/.test(text)) return 'int';
  if (/^-?\d+\.\d+(?:[eE][+-]?\d+)?[fFdD]?$/.test(text)) return 'double';
  const cast = /^\(\s*([A-Za-z_$][\w$.]*)\s*\)/.exec(text);
  if (cast) return cast[1].split('.').pop();
  const created = /^new\s+([A-Za-z_$][\w$]*)\s*\(/.exec(text);
  if (created) return created[1];
  if (/^[A-Za-z_$][\w$]*$/.test(text)) {
    const type = vars.get(text);
    if (type) return type;
  }
  return null;
}

function extractCallSites(cleanBody, structuralBody, { bodyStart, starts, fields, locals }) {
  const vars = new Map([...fields, ...locals]);
  const calls = [];
  const re = /\b([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
  let match;
  while ((match = re.exec(cleanBody)) !== null) {
    const receiver = match[1];
    const name = match[2];
    if (CONTROL_KEYWORDS.has(name)) continue;
    const open = match.index + match[0].length - 1;
    const close = matchingParen(structuralBody, open);
    if (close === -1) continue;
    const argsText = cleanBody.slice(open + 1, close);
    const args = splitTopLevelArgs(argsText);
    calls.push({
      receiver,
      name,
      argCount: args.length,
      argTypes: args.map((arg) => inferArgType(arg, vars)),
      line: lineAt(starts, bodyStart + match.index),
    });
  }
  return calls;
}

function methodArity(method) {
  if (method.variadic) return { min: 0, max: Number.POSITIVE_INFINITY, varargs: true };
  const params = method.params ?? [];
  const varargs = params.some((param) => /\.\.\.$/.test(String(param.rawType ?? param.type ?? '')));
  const fixed = varargs ? params.length - 1 : params.length;
  return { min: fixed, max: varargs ? Number.POSITIVE_INFINITY : params.length, varargs };
}

function scoreOverload(method, argTypes) {
  const params = method.params ?? [];
  const arity = methodArity(method);
  if (argTypes.length < arity.min || argTypes.length > arity.max) return -1;
  let score = 0;
  for (let i = 0; i < argTypes.length; i += 1) {
    const param = params[Math.min(i, params.length - 1)];
    const paramType = String(param?.type ?? '').replace(/\.\.\.$/, '');
    const argType = argTypes[i];
    if (!argType || argType === 'null') continue;
    if (argType === paramType) score += 4;
    else if (NUMERIC_TYPES.has(argType) && NUMERIC_TYPES.has(paramType)) score += 2;
    else if (paramType === 'Object' || paramType === '?') score += 1;
  }
  return score;
}

function findMethodsInHierarchy(cls, name, classByFqcn) {
  const out = [];
  const seen = new Set();
  const queue = [cls];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || seen.has(current.fqcn)) continue;
    seen.add(current.fqcn);
    for (const method of current.methods ?? []) {
      if (method.name === name) out.push(method);
    }
    for (const type of [...(current.extendsTypes ?? []), ...(current.implementsTypes ?? [])]) {
      const parent = classByFqcn.get(type)
        ?? [...classByFqcn.values()].find((item) => item.simpleName === type);
      if (parent) queue.push(parent);
    }
  }
  return out;
}

function parseJavaFile(text, relativeFile) {
  const clean = maskJava(text, { maskStrings: false });
  const structural = maskJava(text, { maskStrings: true });
  const starts = lineStarts(clean);
  const packageMatch = /\bpackage\s+([A-Za-z_$][\w$.]*)\s*;/.exec(clean);
  const packageName = packageMatch?.[1] ?? '';
  const imports = new Set([...clean.matchAll(/^\s*import\s+([\w.]+)\s*;/gm)].map((match) => match[1]));
  const classes = [];

  CLASS_RE.lastIndex = 0;
  let match;
  while ((match = CLASS_RE.exec(clean)) !== null) {
    const kind = match[2];
    const name = match[3];
    const before = clean.slice(Math.max(0, match.index - 1), match.index);
    if (before === '.') continue;
    const open = structural.indexOf('{', match.index + match[0].length - 1);
    if (open === -1) continue;
    const close = findMatching(structural, open);
    if (close === -1) continue;
    const annotations = parseAnnotationList(match[1], 0, match[1].length);
    const header = match[4] ?? '';
    const { typeParamsRaw, rest: declarationRest } = splitClassHeader(header);
    const implementsMatch = /\bimplements\s+([^{]+?)(?=\bpermits\b|$)/i.exec(declarationRest);
    const extendsMatch = /\bextends\s+([^{]+?)(?=\bimplements\b|\bpermits\b|$)/i.exec(declarationRest);
    const extendsTypes = extendsMatch ? typeList(extendsMatch[1]) : [];
    const extendsRaw = extendsMatch ? extendsMatch[1].trim() : '';
    const extendsRawTypes = rawTypeList(extendsRaw);
    const parentGeneric = parseRawGeneric(extendsRawTypes[0] ?? '');
    const implementsTypes = [
      ...(implementsMatch ? typeList(implementsMatch[1]) : []),
      ...(kind === 'interface' && extendsMatch ? typeList(extendsMatch[1]) : []),
    ];
    classes.push({
      kind,
      name,
      annotations,
      annotationNames: annotations.map((item) => item.name.split('.').pop()),
      implementsTypes,
      extendsTypes,
      extendsRaw,
      extendsRawTypes,
      parentGeneric,
      typeParams: parseTypeParameters(typeParamsRaw),
      open,
      close,
      line: lineAt(starts, match.index),
      packageName,
      simpleName: name,
      fqcn: packageName ? `${packageName}.${name}` : name,
      file: relativeFile,
      text,
      clean,
      structural,
      starts,
      imports,
      methods: [],
      fields: [],
      locals: [],
      parent: null,
    });
  }

  // Nested classes: assign a parent and prefix the FQCN.
  const sorted = [...classes].sort((a, b) => a.open - b.open || b.close - a.close);
  for (const item of sorted) {
    let parent = null;
    for (const candidate of sorted) {
      if (candidate === item) continue;
      if (candidate.open < item.open && candidate.close > item.close) {
        if (!parent || candidate.open > parent.open) parent = candidate;
      }
    }
    item.parent = parent;
    if (parent) item.fqcn = `${parent.fqcn}.${item.simpleName}`;
  }

  for (const cls of sorted) {
    const depth = buildDepthMap(cls.structural, cls.open + 1, cls.close - 1);
    const inClassDepth = (index) => depth[index - (cls.open + 1)] ?? 0;

    METHOD_RE.lastIndex = 0;
    while ((match = METHOD_RE.exec(cls.clean.slice(cls.open + 1, cls.close))) !== null) {
      const absoluteIndex = cls.open + 1 + match.index;
      if (inClassDepth(absoluteIndex) !== 0) continue;
      const methodName = match[4];
      if (CONTROL_KEYWORDS.has(methodName)) continue;
      if (!match[3] && methodName !== cls.simpleName) continue;
      const prefix = cls.clean.slice(Math.max(cls.open + 1, absoluteIndex - 24), absoluteIndex);
      if (/(?:new|\->|=|\.|,)\s*$/.test(prefix)) continue;
      const methodOpen = cls.open + 1 + match.index + match[0].length - 1;
      if (cls.structural[methodOpen] !== '{') continue;
      const methodClose = findMatching(cls.structural, methodOpen);
      if (methodClose === -1) continue;
      const annotations = parseAnnotationList(match[1], 0, match[1].length);
      const modifiers = (match[2] ?? '').trim();
      const params = parseParams(match[5] ?? '');
      cls.methods.push({
        name: methodName,
        line: lineAt(cls.starts, absoluteIndex),
        annotations,
        annotationNames: annotations.map((item) => item.name.split('.').pop()),
        params,
        returnType: parseTypeName(match[3] ?? '').simple || null,
        modifiers,
        open: methodOpen,
        close: methodClose,
        bodyStart: methodOpen + 1,
      });
    }

    // Interface / abstract methods end with ';' instead of a body. MyBatis
    // mapper interfaces are exactly this shape, so they must enter the graph.
    ABSTRACT_METHOD_RE.lastIndex = 0;
    while ((match = ABSTRACT_METHOD_RE.exec(cls.clean.slice(cls.open + 1, cls.close))) !== null) {
      const absoluteIndex = cls.open + 1 + match.index;
      if (inClassDepth(absoluteIndex) !== 0) continue;
      const methodName = match[4];
      if (CONTROL_KEYWORDS.has(methodName) || methodName === cls.simpleName) continue;
      const prefix = cls.clean.slice(Math.max(cls.open + 1, absoluteIndex - 24), absoluteIndex);
      if (/(?:\.|=|,)\s*$/.test(prefix)) continue;
      const annotations = parseAnnotationList(match[1], 0, match[1].length);
      cls.methods.push({
        name: methodName,
        line: lineAt(cls.starts, absoluteIndex),
        annotations,
        annotationNames: annotations.map((item) => item.name.split('.').pop()),
        params: parseParams(match[5] ?? ''),
        returnType: parseTypeName(match[3] ?? '').simple || null,
        modifiers: (match[2] ?? '').trim(),
        open: -1,
        close: -1,
        bodyStart: absoluteIndex,
        body: '',
        abstract: true,
      });
    }

    FIELD_RE.lastIndex = 0;
    while ((match = FIELD_RE.exec(cls.clean.slice(cls.open + 1, cls.close))) !== null) {
      const absoluteIndex = cls.open + 1 + match.index;
      if (inClassDepth(absoluteIndex) !== 0) continue;
      const type = parseTypeName(match[3]);
      cls.fields.push({
        name: match[4],
        type: type.simple,
        rawType: type.raw,
        line: lineAt(cls.starts, absoluteIndex),
        annotations: parseAnnotationList(match[1], 0, match[1].length).map((item) => item.name.split('.').pop()),
      });
    }

    for (const method of cls.methods) {
      for (const param of method.params) {
        if (param.type) cls.fields.push({ name: param.name, type: param.type, rawType: param.rawType, injected: true });
      }
      const body = method.abstract ? '' : cls.clean.slice(method.bodyStart, method.close);
      method.body = body;
      method.locals = [];
      LOCAL_RE.lastIndex = 0;
      let local;
      while ((local = LOCAL_RE.exec(body)) !== null) {
        const type = parseTypeName(local[1]);
        if (type.simple) {
          const entry = { name: local[2], type: type.simple };
          method.locals.push(entry);
          cls.locals.push(entry);
        }
      }
      NEW_RE.lastIndex = 0;
      while ((local = NEW_RE.exec(body)) !== null) {
        const entry = { name: null, type: local[1] };
        method.locals.push(entry);
        cls.locals.push(entry);
      }
      if (!method.abstract) {
        const structuralBody = cls.structural.slice(method.bodyStart, method.close);
        const fieldMap = new Map(cls.fields.filter((field) => field.name && field.type).map((field) => [field.name, field.type]));
        const localMap = new Map(method.locals.filter((item) => item.name && item.type).map((item) => [item.name, item.type]));
        method.calls = extractCallSites(body, structuralBody, {
          bodyStart: method.bodyStart,
          starts: cls.starts,
          fields: fieldMap,
          locals: localMap,
        });
      } else {
        method.calls = [];
      }
    }
    // Large buffers are only needed while parsing this file; drop them before
    // the next file is loaded so a big repository stays within a sane memory budget.
    cls.text = null;
    cls.clean = null;
    cls.structural = null;
  }

  return { packageName, classes, starts };
}

function xmlDecode(text) {
  return String(text ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function sqlTables(sqlText) {
  const text = xmlDecode(sqlText).replace(/<\/?[^>]+>/g, ' ');
  const tables = new Set();
  const re = /\b(?:from|join|into|update)\s+([A-Za-z_][\w$.]*)/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    const name = match[1].replace(/[.,;]+$/, '');
    if (!name || /^\d/.test(name)) continue;
    if (/^(?:select|where|set|values|dual)$/i.test(name)) continue;
    tables.add(name.split('.').pop().toLowerCase());
  }
  return [...tables];
}

function parseMyBatisXml(text, relativeFile, starts) {
  const nodes = [];
  const edges = [];
  let statements = 0;
  const namespaceMatch = /<mapper\b[^>]*\bnamespace\s*=\s*"([^"]+)"/i.exec(text);
  const namespace = namespaceMatch?.[1] ?? null;
  if (!namespace) return { nodes, edges, statements };
  const re = /<(select|insert|update|delete)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    const statementType = match[1].toLowerCase();
    const idMatch = /\bid\s*=\s*"([^"]+)"/i.exec(match[2]);
    if (!idMatch) continue;
    const statementId = idMatch[1];
    const line = lineAt(starts, match.index);
    const tables = sqlTables(match[3]);
    statements += 1;
    const id = sqlNodeId(namespace, statementId, line);
    nodes.push({
      id,
      kind: 'sql',
      name: `${namespace}.${statementId}`,
      file: relativeFile,
      line,
      meta: { statementType, tables, namespace, statementId },
    });
    const edgeKind = statementType === 'select' ? 'reads' : 'writes';
    for (const table of tables) {
      nodes.push({ id: tableNodeId(table), kind: 'table', name: table, meta: { source: 'mybatis-xml' } });
      edges.push({
        from: id,
        to: tableNodeId(table),
        kind: edgeKind,
        confidence: 'high',
        reason: 'mybatis-xml',
        file: relativeFile,
        line,
      });
    }
  }
  return { nodes, edges, namespace, statements };
}

function dubboEntrySignature(method) {
  return `${method.name}(${(method.params ?? []).map((param) => param.type ?? '?').join(',')})`;
}

function emitDubboEntry({ service, method, file, line, targetFqcn = service, addNode, addEdge }) {
  const signature = dubboEntrySignature(method);
  const id = entryNodeId('dubbo', `${service}#${signature}`);
  addNode({
    id,
    kind: 'entry',
    name: `dubbo ${service}#${signature}`,
    file,
    line,
    meta: {
      protocol: 'dubbo',
      service,
      operation: method.name,
      signature,
      fqcn: service,
    },
  });
  addEdge({
    from: id,
    to: methodNodeId(targetFqcn, method.name, method.line),
    kind: 'handled-by',
    confidence: 'high',
    reason: 'dubbo-service',
    file,
    line,
  });
  return id;
}

/**
 * Build the backend half of the graph from Spring MVC annotations, typed
 * injections/calls and MyBatis XML. Every relationship carries a reason and a
 * confidence; ambiguous overloads fall back to a class-level edge.
 */
export async function indexJava({
  backendRoot,
  maxJavaFiles = 8000,
  maxXmlFiles = 3000,
  onProgress = null,
  shouldStop = null,
} = {}) {
  const stopCheck = () => {
    if (shouldStop?.()) throw new AppError('GRAPH_BUILD_CANCELLED', '图谱生成已停止', { exitCode: 2 });
  };
  stopCheck();
  if (!backendRoot) return { nodes: [], edges: [], stats: { javaFiles: 0, xmlFiles: 0 }, warnings: ['backend root is not configured'] };
  const warnings = [];
  let resolvedRoot;
  try {
    resolvedRoot = path.resolve(backendRoot);
    const info = await stat(resolvedRoot);
    if (!info.isDirectory()) throw new Error('not a directory');
  } catch (error) {
    return { nodes: [], edges: [], stats: { javaFiles: 0, xmlFiles: 0 }, warnings: [`backend root unavailable: ${error?.message ?? error}`] };
  }

  onProgress?.({ label: '扫描 Java 源码', status: 'start' });
  const javaFiles = await walk(resolvedRoot, (name) => name.endsWith(JAVA_EXT), maxJavaFiles);
  const parsedFiles = [];
  for (const file of javaFiles) {
    stopCheck();
    const text = await readText(file).catch(() => null);
    if (!text) {
      warnings.push(`skipped unreadable/oversized: ${normalizeRel(path.relative(resolvedRoot, file))}`);
      continue;
    }
    const relative = normalizeRel(path.relative(resolvedRoot, file));
    parsedFiles.push(parseJavaFile(text, relative));
  }

  const allClasses = parsedFiles.flatMap((parsed) => parsed.classes);
  const classByFqcn = new Map();
  const classBySimple = new Map();
  for (const cls of allClasses) {
    classByFqcn.set(cls.fqcn, cls);
    const list = classBySimple.get(cls.simpleName) ?? [];
    list.push(cls);
    classBySimple.set(cls.simpleName, list);
  }

  for (const cls of allClasses) {
    const { stereotype, reason } = detectStereotype(cls.annotationNames, cls.fqcn, cls.kind, cls.file, cls.imports);
    cls.stereotype = stereotype;
    cls.stereotypeReason = reason;
    cls.selected = stereotype !== 'other';
  }

  // One hop: classes referenced by fields/locals/new of selected classes become
  // part of the graph (so controller -> service -> mapper chains have methods).
  const addSelected = (simpleOrFqcn) => {
    const byFqcn = classByFqcn.get(simpleOrFqcn);
    if (byFqcn && !byFqcn.selected) {
      byFqcn.selected = true;
      byFqcn.linked = true;
      return true;
    }
    const candidates = classBySimple.get(simpleOrFqcn) ?? [];
    if (candidates.length === 1 && !candidates[0].selected) {
      candidates[0].selected = true;
      candidates[0].linked = true;
      return true;
    }
    return false;
  };
  const resolveClass = (type) => {
    if (!type) return null;
    const direct = classByFqcn.get(type);
    if (direct) return direct;
    const candidates = classBySimple.get(type) ?? [];
    if (candidates.length === 1) return candidates[0];
    return null;
  };

  for (const cls of allClasses) {
    cls.extendsRawTypes = rawTypeList(cls.extendsRaw ?? '');
    cls.baseMapperEntity = genericArgumentFor(cls.extendsRawTypes, 'BaseMapper');
  }

  let changed = true;
  const referenced = new Set();
  while (changed) {
    changed = false;
    for (const cls of allClasses) {
      if (!cls.selected) continue;
      for (const field of cls.fields) if (field.type) referenced.add(field.type);
      for (const local of cls.locals) if (local.type) referenced.add(local.type);
      for (const type of [...(cls.extendsTypes ?? []), ...(cls.implementsTypes ?? [])]) referenced.add(type);
      if (cls.baseMapperEntity) referenced.add(cls.baseMapperEntity);
      for (const arg of cls.parentGeneric?.args ?? []) {
        const type = parseTypeName(String(arg).replace(/^\?\s*(?:extends|super)\s+/, '')).simple;
        if (type) referenced.add(type);
      }
    }
    for (const name of referenced) {
      if (addSelected(name)) changed = true;
    }
  }

  const substituteBinding = (type, bindings) => {
    const simple = String(type ?? '');
    return bindings.get(simple) ?? simple;
  };
  const bindingsForParent = (child, parent, childBindings = new Map()) => {
    const rawArgs = child.parentGeneric?.args ?? [];
    const bindings = new Map();
    (parent.typeParams ?? []).forEach((param, index) => {
      const rawArg = rawArgs[index];
      if (!rawArg) return;
      const stripped = String(rawArg).replace(/^\?\s*(?:extends|super)\s+/, '');
      const simple = parseTypeName(stripped).simple;
      if (simple) bindings.set(param.name, substituteBinding(simple, childBindings));
    });
    return bindings;
  };
  const parentClassOf = (cls) => {
    const type = cls.parentGeneric?.base ?? cls.extendsTypes?.[0];
    return type ? resolveClass(type) : null;
  };
  const fieldInHierarchy = (cls, fieldName) => {
    let current = cls;
    let bindings = new Map();
    const seen = new Set();
    while (current && !seen.has(current.fqcn)) {
      seen.add(current.fqcn);
      const field = current.fields.find((item) => item.name === fieldName);
      if (field) {
        return { field, type: substituteBinding(field.type, bindings), owner: current };
      }
      const parent = parentClassOf(current);
      if (!parent) break;
      bindings = bindingsForParent(current, parent, bindings);
      current = parent;
    }
    return null;
  };

  const BASE_MAPPER_METHODS = {
    selectById: 'reads',
    selectBatchIds: 'reads',
    selectByMap: 'reads',
    selectOne: 'reads',
    selectCount: 'reads',
    selectList: 'reads',
    selectMaps: 'reads',
    selectObjs: 'reads',
    selectPage: 'reads',
    selectMapsPage: 'reads',
    insert: 'writes',
    updateById: 'writes',
    update: 'writes',
    deleteById: 'writes',
    deleteByMap: 'writes',
    delete: 'writes',
    deleteBatchIds: 'writes',
  };
  for (const cls of allClasses) {
    if (!cls.selected || !cls.baseMapperEntity) continue;
    const entity = resolveClass(cls.baseMapperEntity);
    if (!entity) continue;
    cls.baseMapperEntityClass = entity;
    entity.selected = true;
    entity.entityOnly = true;
    entity.tableName = annotationString(entity.annotations, 'TableName')
      ?? annotationString(entity.annotations, 'Table');
    for (const [name, tableOp] of Object.entries(BASE_MAPPER_METHODS)) {
      if (cls.methods.some((method) => method.name === name)) continue;
      cls.methods.push({
        name,
        line: cls.line,
        annotations: [],
        annotationNames: [],
        params: [],
        returnType: null,
        modifiers: 'public',
        open: -1,
        close: -1,
        bodyStart: 0,
        body: '',
        calls: [],
        variadic: true,
        synth: true,
        inheritedFrom: 'BaseMapper',
        table: entity.tableName ?? null,
        tableOp,
      });
    }
  }

  // Drop method bodies for classes that are not part of the request graph; they
  // were only parsed to build the type index.
  for (const cls of allClasses) {
    if (cls.selected) continue;
    for (const method of cls.methods) method.body = null;
    cls.methods = cls.methods.map((method) => ({ ...method, body: null, params: method.params ?? [] }));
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
  const addEdge = (edge) => {
    if (!edge) return;
    edges.push(edge);
  };

  let methodCount = 0;
  let endpointCount = 0;
  const endpointSeen = new Set();
  const classImports = new Map();
  const jaxRsPlans = new Map();
  const jaxRsMethods = new Set();

  // JAX-RS / Dubbo REST plan. Paths live on the interface's @Path and the
  // method's @Path/@GET, not on Spring annotations, so resolve them before
  // emitting methods and skip the plain Dubbo RPC entry for REST methods.
  for (const cls of allClasses) {
    if (!cls.selected || cls.kind === 'interface') continue;
    const serviceClass = cls.stereotype === 'provider'
      ? (cls.implementsTypes ?? []).map((type) => resolveClass(type)).find((candidate) => candidate?.kind === 'interface')
      : null;
    const classSource = serviceClass && jaxRsMapping(serviceClass.annotations).hasPath ? serviceClass : cls;
    const classMapping = jaxRsMapping(classSource.annotations);
    for (const method of cls.methods) {
      if (method.name === cls.simpleName) continue;
      const interfaceMethod = serviceClass?.methods?.find((candidate) => candidate.name === method.name
        && (candidate.params?.length ?? 0) === (method.params?.length ?? 0));
      const ifaceMapping = jaxRsMapping(interfaceMethod?.annotations ?? []);
      const ownMapping = jaxRsMapping(method.annotations);
      const methodMapping = (ifaceMapping.http.length > 0 || ifaceMapping.hasPath) ? ifaceMapping : ownMapping;
      if (!classMapping.hasPath && !methodMapping.hasPath) continue;
      if (methodMapping.http.length === 0) continue;
      const service = serviceClass?.fqcn ?? cls.fqcn;
      const key = `${cls.fqcn}@L${method.line}`;
      jaxRsPlans.set(key, {
        service,
        transport: serviceClass ? 'dubbo-rest' : 'jax-rs',
        classPaths: classMapping.paths.length > 0 ? classMapping.paths : [''],
        methodPaths: methodMapping.paths.length > 0 ? methodMapping.paths : [''],
        http: methodMapping.http,
      });
      jaxRsMethods.add(key);
    }
  }

  // Emit class/method/injection/call nodes+edges.
  for (const cls of allClasses) {
    if (!cls.selected) continue;
    addNode({
      id: classNodeId(cls.fqcn),
      kind: 'class',
      name: cls.fqcn,
      file: cls.file,
      line: cls.line,
      meta: {
        stereotype: cls.stereotype,
        kind: cls.kind,
        simpleName: cls.simpleName,
        ...(cls.tableName ? { tableName: cls.tableName, entity: true } : {}),
      },
    });
    if (cls.tableName) {
      addNode({ id: tableNodeId(cls.tableName), kind: 'table', name: cls.tableName, meta: { source: 'table-annotation' } });
      addEdge({
        from: classNodeId(cls.fqcn),
        to: tableNodeId(cls.tableName),
        kind: 'maps-to',
        confidence: 'high',
        reason: 'table-annotation',
        file: cls.file,
        line: cls.line,
      });
    }
    for (const field of cls.fields) {
      const target = resolveClass(field.type);
      if (!target || !target.selected) continue;
      // One dependency edge per class pair; prefer the high-confidence
      // constructor/@Autowired evidence over a plain field type.
      const key = `${cls.fqcn}->${target.fqcn}`;
      const confidence = field.injected || field.annotations.includes('Autowired') || field.annotations.includes('Resource')
        ? 'high' : 'medium';
      const existing = classImports.get(key);
      if (existing && existing.confidence === 'high') continue;
      classImports.set(key, {
        from: classNodeId(cls.fqcn),
        to: classNodeId(target.fqcn),
        kind: 'imports',
        confidence,
        reason: field.injected ? 'constructor-injection' : 'field-type',
        file: cls.file,
        line: field.line ?? cls.line,
        meta: { field: field.name },
      });
    }
    if (!cls.entityOnly) for (const method of cls.methods) {
      // Constructors are useful for injection analysis but not as graph nodes.
      if (method.name === cls.simpleName) continue;
      const id = methodNodeId(cls.fqcn, method.name, method.line);
      addNode({
        id,
        kind: 'method',
        name: `${cls.fqcn}#${method.name}`,
        file: cls.file,
        line: method.line,
        meta: {
          stereotype: cls.stereotype,
          className: cls.simpleName,
          fqcn: cls.fqcn,
          params: method.params.length,
          paramTypes: method.params.map((param) => param.type).filter(Boolean),
          signature: `${method.name}(${method.params.map((param) => param.type ?? '?').join(', ')})`,
          returnType: method.returnType ?? null,
          startLine: method.line,
          endLine: method.close > 0 ? lineAt(cls.starts, method.close) : method.line,
          ...(method.variadic ? { variadic: true } : {}),
          ...(method.inheritedFrom ? { inheritedFrom: method.inheritedFrom } : {}),
          ...(method.table ? { table: method.table } : {}),
          http: mappingOf(method.annotations).flatMap((item) => item.http),
        },
      });
      methodCount += 1;
      addEdge({
        from: id,
        to: classNodeId(cls.fqcn),
        kind: 'member-of',
        confidence: 'high',
        reason: 'class-member',
        file: cls.file,
        line: method.line,
      });
      if (method.inheritedFrom && method.table) {
        addNode({ id: tableNodeId(method.table), kind: 'table', name: method.table, meta: { source: 'base-mapper' } });
        addEdge({
          from: id,
          to: tableNodeId(method.table),
          kind: method.tableOp === 'writes' ? 'writes' : 'reads',
          confidence: 'high',
          reason: 'base-mapper',
          file: cls.file,
          line: method.line,
          meta: { entity: cls.baseMapperEntityClass?.fqcn ?? null },
        });
      }

      // Controller endpoints.
      if (cls.stereotype === 'controller') {
        const classMappings = mappingOf(cls.annotations);
        const basePaths = classMappings.flatMap((item) => (item.paths.length > 0 ? item.paths : ['']));
        const methodMappings = mappingOf(method.annotations);
        for (const mapping of methodMappings) {
          const paths = mapping.paths.length > 0 ? mapping.paths : [''];
          for (const base of (basePaths.length > 0 ? basePaths : [''])) {
            for (const tail of paths) {
              const fullPath = joinRoutePaths(base, tail);
              for (const http of mapping.http) {
                let id = endpointNodeId(http, fullPath);
                if (endpointSeen.has(id)) id = `${id}#${cls.fqcn}@L${method.line}`;
                endpointSeen.add(id);
                addNode({
                  id,
                  kind: 'endpoint',
                  name: `${http} ${fullPath}`,
                  file: cls.file,
                  line: method.line,
                  meta: {
                    http,
                    path: fullPath,
                    controller: cls.fqcn,
                    handler: method.name,
                  },
                });
                addEdge({
                  from: id,
                  to: methodNodeId(cls.fqcn, method.name, method.line),
                  kind: 'handled-by',
                  confidence: 'high',
                  reason: mapping.reason,
                  file: cls.file,
                  line: method.line,
                });
                endpointCount += 1;
              }
            }
          }
        }
      }

      const jaxRsPlan = jaxRsPlans.get(`${cls.fqcn}@L${method.line}`);
      if (jaxRsPlan) {
        for (const base of jaxRsPlan.classPaths) {
          for (const tail of jaxRsPlan.methodPaths) {
            const fullPath = joinRoutePaths(base, tail);
            for (const http of jaxRsPlan.http) {
              let endpointId = endpointNodeId(http, fullPath);
              if (endpointSeen.has(endpointId)) endpointId = `${endpointId}#${cls.fqcn}@L${method.line}`;
              endpointSeen.add(endpointId);
              addNode({
                id: endpointId,
                kind: 'endpoint',
                name: `${http} ${fullPath}`,
                file: cls.file,
                line: method.line,
                meta: {
                  http,
                  path: fullPath,
                  controller: jaxRsPlan.service,
                  handler: method.name,
                  source: jaxRsPlan.transport,
                  transport: jaxRsPlan.transport,
                },
              });
              addEdge({
                from: endpointId,
                to: methodNodeId(cls.fqcn, method.name, method.line),
                kind: 'handled-by',
                confidence: 'high',
                reason: jaxRsPlan.transport === 'dubbo-rest' ? 'dubbo-rest' : 'jax-rs',
                file: cls.file,
                line: method.line,
              });
              endpointCount += 1;
            }
          }
        }
      }

      // Dubbo/RPC provider methods are generic external entries. The service
      // name is the implemented interface when available, otherwise the class.
      if (cls.stereotype === 'provider' && !jaxRsMethods.has(`${cls.fqcn}@L${method.line}`)) {
        const serviceClass = (cls.implementsTypes ?? [])
          .map((type) => resolveClass(type))
          .find((candidate) => candidate && candidate.kind === 'interface');
        const service = serviceClass?.fqcn ?? cls.fqcn;
        emitDubboEntry({ service, method, file: cls.file, line: method.line, targetFqcn: cls.fqcn, addNode, addEdge });
      }

      // Typed calls inside this method. Arguments are resolved against the
      // method signature first; ambiguous overloads stay at class level.
      const receiverType = (receiver) => {
        if (receiver === 'this') return cls;
        if (receiver === 'super') {
          const parent = (cls.extendsTypes ?? []).map((type) => resolveClass(type)).find(Boolean);
          return parent ?? null;
        }
        const inheritedField = fieldInHierarchy(cls, receiver);
        const localType = (method.locals ?? []).find((local) => local.name === receiver)?.type;
        const type = inheritedField?.type ?? localType;
        if (type) return resolveClass(type);
        if (COMMON_STATIC_RECEIVERS.has(receiver)) return null;
        return resolveClass(receiver);
      };
      for (const hit of method.calls ?? []) {
        const line = hit.line;
        const target = receiverType(hit.receiver);
        if (!target || !target.selected) continue;
        const candidates = findMethodsInHierarchy(target, hit.name, classByFqcn)
          .filter((item) => item.name !== target.simpleName);
        if (candidates.length === 0) continue;
        const scored = candidates
          .map((candidate) => ({ candidate, score: scoreOverload(candidate, hit.argTypes ?? []) }))
          .filter((item) => item.score >= 0)
          .sort((a, b) => b.score - a.score);
        if (scored.length === 1) {
          addEdge({
            from: id,
            to: methodNodeId(target.fqcn, scored[0].candidate.name, scored[0].candidate.line),
            kind: 'calls',
            confidence: 'high',
            reason: hit.receiver === 'this' ? 'this-call' : hit.receiver === 'super' ? 'super-call' : 'typed-call',
            file: cls.file,
            line,
            meta: { args: hit.argCount },
          });
          continue;
        }
        if (scored.length > 1 && scored[0].score > scored[1].score) {
          addEdge({
            from: id,
            to: methodNodeId(target.fqcn, scored[0].candidate.name, scored[0].candidate.line),
            kind: 'calls',
            confidence: 'high',
            reason: 'overload-type-match',
            file: cls.file,
            line,
            meta: { args: hit.argCount, score: scored[0].score },
          });
          continue;
        }
        if (candidates.length > 0) {
          addEdge({
            from: id,
            to: classNodeId(target.fqcn),
            kind: 'calls',
            confidence: 'medium',
            reason: 'overload-ambiguous',
            file: cls.file,
            line,
            meta: {
              args: hit.argCount,
              candidates: candidates.slice(0, 6).map((item) => `${item.name}(${item.params.map((param) => param.type ?? '?').join(',')})`),
            },
          });
        }
      }
    }
  }

  // Interface dispatch: an interface method points at its implementation
  // method(s) so trace_symbol can cross Controller -> IService -> ServiceImpl.
  for (const cls of allClasses) {
    if (!cls.selected || cls.kind !== 'class') continue;
    for (const typeName of cls.implementsTypes ?? []) {
      const iface = resolveClass(typeName);
      if (!iface || !iface.selected || iface === cls) continue;
      for (const ifaceMethod of iface.methods) {
        if (ifaceMethod.name === iface.simpleName) continue;
        const ifaceTypes = (ifaceMethod.params ?? []).map((param) => param.type ?? '?').join(',');
        const arityMatches = cls.methods.filter((method) => method.name === ifaceMethod.name
          && method.name !== cls.simpleName
          && (method.params?.length ?? 0) === (ifaceMethod.params?.length ?? 0));
        const exactMatches = arityMatches.filter((method) => (method.params ?? []).map((param) => param.type ?? '?').join(',') === ifaceTypes);
        const impls = exactMatches.length > 0 ? exactMatches : arityMatches;
        for (const impl of impls) {
          addEdge({
            from: methodNodeId(iface.fqcn, ifaceMethod.name, ifaceMethod.line),
            to: methodNodeId(cls.fqcn, impl.name, impl.line),
            kind: 'implements',
            confidence: impls.length === 1 ? 'high' : 'medium',
            reason: 'interface-impl',
            file: cls.file,
            line: impl.line,
            meta: { interface: iface.fqcn, implementation: cls.fqcn },
          });
        }
      }
    }
  }

  for (const edge of classImports.values()) addEdge(edge);

  // MyBatis XML statements and tables.
  onProgress?.({ label: '扫描 MyBatis XML', status: 'start' });
  const xmlFiles = await walk(resolvedRoot, (name) => name.toLowerCase().endsWith(XML_EXT), maxXmlFiles);
  let xmlStatements = 0;
  for (const file of xmlFiles) {
    stopCheck();
    const text = await readText(file).catch(() => null);
    if (!text) continue;
    const relative = normalizeRel(path.relative(resolvedRoot, file));
    const starts = lineStarts(text);
    const parsed = parseMyBatisXml(text, relative, starts);
    if (!parsed.namespace) continue;
    xmlStatements += parsed.statements ?? 0;
    for (const node of parsed.nodes) addNode(node);
    for (const edge of parsed.edges) addEdge(edge);

    const mapperClass = classByFqcn.get(parsed.namespace) ?? (classBySimple.get(parsed.namespace.split('.').pop()) ?? [])[0] ?? null;
    if (!mapperClass) continue;
    if (!mapperClass.selected) {
      mapperClass.selected = true;
      addNode({
        id: classNodeId(mapperClass.fqcn),
        kind: 'class',
        name: mapperClass.fqcn,
        file: mapperClass.file,
        line: mapperClass.line,
        meta: { stereotype: 'mapper', kind: mapperClass.kind, simpleName: mapperClass.simpleName },
      });
      // XML-only mappers bypassed the earlier emission pass; emit their method
      // nodes now so sql-of edges have a real target.
      for (const method of mapperClass.methods) {
        if (method.name === mapperClass.simpleName) continue;
        addNode({
          id: methodNodeId(mapperClass.fqcn, method.name, method.line),
          kind: 'method',
          name: `${mapperClass.fqcn}#${method.name}`,
          file: mapperClass.file,
          line: method.line,
          meta: {
            stereotype: 'mapper',
            className: mapperClass.simpleName,
            fqcn: mapperClass.fqcn,
            params: method.params?.length ?? 0,
          },
        });
        addEdge({
          from: methodNodeId(mapperClass.fqcn, method.name, method.line),
          to: classNodeId(mapperClass.fqcn),
          kind: 'member-of',
          confidence: 'high',
          reason: 'class-member',
          file: mapperClass.file,
          line: method.line,
        });
      }
    }
    for (const node of parsed.nodes.filter((item) => item.kind === 'sql')) {
      const statementId = node.meta?.statementId;
      const method = mapperClass.methods.find((item) => item.name === statementId);
      if (method) {
        addEdge({
          from: methodNodeId(mapperClass.fqcn, method.name, method.line),
          to: node.id,
          kind: 'sql-of',
          confidence: 'high',
          reason: 'mybatis-xml',
          file: relative,
          line: node.line,
        });
      }
    }
  }

  // Spring XML Dubbo providers: <dubbo:service interface="..." ref="..."/>.
  for (const file of xmlFiles) {
    stopCheck();
    const text = await readText(file).catch(() => null);
    if (!text) continue;
    const relative = normalizeRel(path.relative(resolvedRoot, file));
    const starts = lineStarts(text);
    const serviceRe = /<dubbo:service([^>]*)\/?>/gi;
    let serviceMatch;
    while ((serviceMatch = serviceRe.exec(text)) !== null) {
      const attrs = serviceMatch[1] ?? '';
      const ifaceMatch = /interface\s*=\s*"([^"]+)"/i.exec(attrs);
      if (!ifaceMatch) continue;
      const service = ifaceMatch[1];
      const iface = resolveClass(service);
      const line = lineAt(starts, serviceMatch.index);
      if (iface && !iface.selected) {
        iface.selected = true;
        addNode({
          id: classNodeId(iface.fqcn),
          kind: 'class',
          name: iface.fqcn,
          file: iface.file,
          line: iface.line,
          meta: { stereotype: 'service', kind: iface.kind, simpleName: iface.simpleName },
        });
        for (const method of iface.methods) {
          if (method.name === iface.simpleName) continue;
          addNode({
            id: methodNodeId(iface.fqcn, method.name, method.line),
            kind: 'method',
            name: `${iface.fqcn}#${method.name}`,
            file: iface.file,
            line: method.line,
            meta: {
              stereotype: 'service',
              className: iface.simpleName,
              fqcn: iface.fqcn,
              params: method.params.length,
              paramTypes: method.params.map((param) => param.type).filter(Boolean),
              signature: `${method.name}(${method.params.map((param) => param.type ?? '?').join(', ')})`,
              startLine: method.line,
              endLine: method.close > 0 ? lineAt(iface.starts, method.close) : method.line,
            },
          });
          addEdge({
            from: methodNodeId(iface.fqcn, method.name, method.line),
            to: classNodeId(iface.fqcn),
            kind: 'member-of',
            confidence: 'high',
            reason: 'class-member',
            file: iface.file,
            line: method.line,
          });
        }
      }
      if (!iface || !Array.isArray(iface.methods) || iface.methods.length === 0) {
        addNode({
          id: entryNodeId('dubbo', `${service}#*`),
          kind: 'entry',
          name: `dubbo ${service}#*`,
          file: relative,
          line,
          meta: { protocol: 'dubbo', service, operation: '*', signature: '*' },
        });
        continue;
      }
      for (const method of iface.methods) {
        if (method.name === iface.simpleName) continue;
        emitDubboEntry({ service, method, file: relative, line, addNode, addEdge });
      }
    }
  }

  stopCheck();
  onProgress?.({ label: 'Java 索引完成', status: 'done' });
  return {
    nodes,
    edges,
    stats: {
      javaFiles: javaFiles.length,
      xmlFiles: xmlFiles.length,
      classes: allClasses.filter((cls) => cls.selected).length,
      methods: methodCount,
      endpoints: endpointCount,
      xmlStatements,
    },
    warnings,
  };
}

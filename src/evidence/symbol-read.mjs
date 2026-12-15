import path from 'node:path';

const BRACE_EXTS = new Set([
  '.java', '.kt', '.kts', '.scala', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue',
  '.cs', '.go', '.rs', '.php', '.dart', '.swift',
]);
const PYTHON_EXTS = new Set(['.py']);
const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue']);

const escapeRe = (text) => String(text ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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

function maskBraceCode(text) {
  const chars = text.split('');
  const blank = (index) => {
    if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' ';
  };
  let state = 'code';
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i];
    const next = chars[i + 1];
    if (state === 'code') {
      if (char === '/' && next === '/') {
        state = 'line';
        blank(i);
        blank(i + 1);
        i += 1;
      } else if (char === '/' && next === '*') {
        state = 'block';
        blank(i);
        blank(i + 1);
        i += 1;
      } else if (char === '"' || char === "'" || char === String.fromCharCode(96)) {
        state = char;
        blank(i);
      }
    } else if (state === 'line') {
      if (char === '\n') state = 'code';
      else blank(i);
    } else if (state === 'block') {
      if (char === '*' && next === '/') {
        blank(i);
        blank(i + 1);
        i += 1;
        state = 'code';
      } else {
        blank(i);
      }
    } else {
      blank(i);
      if (char === String.fromCharCode(92)) {
        if (i + 1 < chars.length) blank(i + 1);
        i += 1;
      } else if (char === state) {
        state = 'code';
      }
    }
  }
  return chars.join('');
}

function findMatching(text, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === openChar) depth += 1;
    else if (text[i] === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevel(text, separator = ',') {
  const out = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === String.fromCharCode(92)) i += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === String.fromCharCode(96)) {
      quote = char;
      continue;
    }
    if ('([{<'.includes(char)) depth += 1;
    else if (')]}>'.includes(char)) depth = Math.max(0, depth - 1);
    else if (char === separator && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function extractParamType(rawParam) {
  let text = String(rawParam ?? '').trim();
  if (!text || text === 'void') return '';
  text = text.replace(/@[A-Za-z_$][\w$.]*(?:\([^)]*\))?\s*/g, '').trim();
  text = text.replace(/\s*=\s*[\s\S]*$/, '').trim();
  const colonIndex = text.indexOf(':');
  if (colonIndex > 0) {
    const name = text.slice(0, colonIndex).trim();
    const type = text.slice(colonIndex + 1).trim();
    if (name && type) return type.replace(/\s+/g, ' ');
  }
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length >= 2) {
    const name = tokens[tokens.length - 1];
    const type = tokens.slice(0, -1).join(' ');
    if (/^[A-Za-z_$][\w$]*$/.test(name) || name.endsWith('[]') || name.startsWith('...')) return type;
  }
  return text.replace(/\s+/g, ' ');
}

function parseParams(paramsText) {
  const raw = splitTopLevel(paramsText ?? '');
  const types = raw.map(extractParamType).filter(Boolean);
  return { raw, types };
}

function parseMethodQuery(method, fallbackName = null) {
  const text = String(method ?? fallbackName ?? '').trim();
  const paren = text.indexOf('(');
  if (paren === -1) return { name: text, params: null };
  const name = text.slice(0, paren).trim();
  const close = text.lastIndexOf(')');
  const paramsText = close > paren ? text.slice(paren + 1, close) : text.slice(paren + 1);
  const params = splitTopLevel(paramsText).map((item) => item.trim()).filter(Boolean);
  return { name, params };
}

function classRanges(masked) {
  const ranges = [];
  const pattern = /\b(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/g;
  let match;
  while ((match = pattern.exec(masked)) !== null) {
    const brace = masked.indexOf('{', match.index + match[0].length);
    if (brace === -1) continue;
    const close = findMatching(masked, brace, '{', '}');
    if (close === -1) continue;
    ranges.push({ name: match[1], open: brace, close });
  }
  return ranges;
}

function enclosingClass(ranges, index) {
  let best = null;
  for (const range of ranges) {
    if (index > range.open && index < range.close) {
      if (!best || range.close - range.open < best.close - best.open) best = range;
    }
  }
  return best?.name ?? null;
}

function annotationStartLine(lines, startLine) {
  let line = startLine;
  let index = line - 2;
  while (index >= 0 && /^\s*@/.test(lines[index])) {
    line -= 1;
    index -= 1;
  }
  return line;
}

function buildBraceMatches(text, masked, starts, methodName) {
  const matches = [];
  const ranges = classRanges(masked);
  const methodPattern = new RegExp(String.raw`\b${escapeRe(methodName)}\s*\(`, 'g');
  let match;
  while ((match = methodPattern.exec(masked)) !== null) {
    const nameIndex = match.index;
    if (nameIndex > 0 && masked[nameIndex - 1] === '.') continue;
    const openParen = masked.indexOf('(', nameIndex);
    const closeParen = findMatching(masked, openParen, '(', ')');
    if (closeParen === -1) continue;

    let cursor = closeParen + 1;
    let boundary = null;
    let hasBody = false;
    const limit = Math.min(masked.length, closeParen + 500);
    while (cursor < limit) {
      const char = masked[cursor];
      if (char === '{') { boundary = cursor; hasBody = true; break; }
      if (char === ';') { boundary = cursor; hasBody = false; break; }
      if (char === '=' || char === ')' || char === '}') break;
      cursor += 1;
    }
    if (boundary == null) continue;

    const lineStart = masked.lastIndexOf('\n', nameIndex) + 1;
    const prefix = masked.slice(lineStart, nameIndex).trim();
    if (!hasBody && (!prefix || /\b(?:return|throw|new|if|while|for|switch|catch|await)\b$/.test(prefix) || prefix.endsWith('.'))) {
      continue;
    }
    if (hasBody && (prefix.endsWith('.') || /\b(?:return|throw|new|if|while|for|switch|catch)\s+$/.test(prefix))) continue;

    let endIndex = boundary;
    if (hasBody) {
      endIndex = findMatching(masked, boundary, '{', '}');
      if (endIndex === -1) continue;
    }
    const paramsText = text.slice(openParen + 1, closeParen);
    const { types } = parseParams(paramsText);
    const declLine = lineAt(starts, nameIndex);
    const startLine = annotationStartLine(text.split(/\r?\n/), declLine);
    const endLine = lineAt(starts, endIndex);
    matches.push({
      name: methodName,
      signature: `${methodName}(${types.join(', ')})`,
      paramTypes: types,
      startLine,
      endLine,
      declarationLine: declLine,
      hasBody,
      className: enclosingClass(ranges, nameIndex),
    });
  }
  return matches;
}

function buildArrowMatches(text, masked, starts, methodName) {
  const matches = [];
  const lines = text.split(/\r?\n/);
  const pattern = new RegExp(String.raw`\b(?:const|let|var)\s+${escapeRe(methodName)}\s*=`, 'g');
  let match;
  while ((match = pattern.exec(masked)) !== null) {
    let cursor = pattern.lastIndex;
    const skipWs = () => {
      while (cursor < masked.length && /\s/.test(masked[cursor])) cursor += 1;
    };
    skipWs();
    if (masked.startsWith('async', cursor) && /\s/.test(masked[cursor + 5] ?? '')) {
      cursor += 5;
      skipWs();
    }
    if (masked.startsWith('function', cursor) && !/[\w$]/.test(masked[cursor + 8] ?? '')) {
      cursor += 8;
      skipWs();
      if (/[A-Za-z_$]/.test(masked[cursor] ?? '')) {
        while (cursor < masked.length && /[\w$]/.test(masked[cursor])) cursor += 1;
        skipWs();
      }
    }
    if (masked[cursor] !== '(' && !/[A-Za-z_$]/.test(masked[cursor] ?? '')) continue;
    let openParen = -1;
    let closeParen = -1;
    if (masked[cursor] === '(') {
      openParen = cursor;
      closeParen = findMatching(masked, openParen, '(', ')');
      if (closeParen === -1) continue;
      cursor = closeParen + 1;
    } else {
      const paramStart = cursor;
      while (cursor < masked.length && /[\w$]/.test(masked[cursor])) cursor += 1;
      openParen = paramStart - 1;
      closeParen = cursor;
    }
    skipWs();
    if (masked[cursor] === ':') {
      cursor += 1;
      let depth = 0;
      while (cursor < masked.length) {
        const char = masked[cursor];
        if ('(<[{'.includes(char)) depth += 1;
        else if (')>]}'.includes(char)) depth = Math.max(0, depth - 1);
        if (depth === 0 && masked.startsWith('=>', cursor)) break;
        if (depth === 0 && (char === ';' || char === '=')) break;
        cursor += 1;
      }
      skipWs();
    }
    if (!masked.startsWith('=>', cursor)) continue;
    cursor += 2;
    skipWs();
    let endIndex;
    let hasBody = false;
    if (masked[cursor] === '{') {
      hasBody = true;
      endIndex = findMatching(masked, cursor, '{', '}');
      if (endIndex === -1) continue;
    } else {
      const bodyStart = cursor;
      let depth = 0;
      while (cursor < masked.length) {
        const char = masked[cursor];
        if ('([{'.includes(char)) depth += 1;
        else if (')]}'.includes(char)) depth = Math.max(0, depth - 1);
        if (depth === 0 && (char === ';' || char === '\n')) break;
        cursor += 1;
      }
      endIndex = Math.max(bodyStart, cursor - 1);
    }
    const declLine = lineAt(starts, match.index);
    const startLine = annotationStartLine(lines, declLine);
    const endLine = lineAt(starts, endIndex);
    const paramsText = closeParen > openParen ? text.slice(openParen + 1, closeParen) : '';
    const { types } = parseParams(paramsText);
    matches.push({
      name: methodName,
      signature: `${methodName}(${types.join(', ')})`,
      paramTypes: types,
      startLine,
      endLine,
      declarationLine: declLine,
      hasBody,
      className: null,
    });
  }
  return matches;
}

function buildPythonMatches(text, methodName) {
  const lines = text.split(/\r?\n/);
  const matches = [];
  const pattern = new RegExp(String.raw`^(\s*)(?:async\s+)?def\s+${escapeRe(methodName)}\s*\(([^)]*)\)\s*:`);
  for (let index = 0; index < lines.length; index += 1) {
    const match = pattern.exec(lines[index]);
    if (!match) continue;
    const indent = match[1].length;
    let end = index;
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const line = lines[cursor];
      if (!line.trim()) continue;
      const lineIndent = line.match(/^\s*/)[0].length;
      if (lineIndent <= indent) break;
      end = cursor;
    }
    const { types } = parseParams(match[2]);
    let start = index;
    while (start > 0 && /^\s*@/.test(lines[start - 1])) start -= 1;
    matches.push({
      name: methodName,
      signature: `${methodName}(${types.join(', ')})`,
      paramTypes: types,
      startLine: start + 1,
      endLine: end + 1,
      declarationLine: index + 1,
      hasBody: true,
      className: null,
    });
  }
  return matches;
}

function dedupeMatches(matches) {
  const seen = new Set();
  const out = [];
  for (const item of matches) {
    const key = `${item.startLine}|${item.endLine}|${item.signature}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out.sort((a, b) => a.startLine - b.startLine);
}

function paramsMatch(queryParams, candidateParams) {
  if (!queryParams || queryParams.length === 0) return true;
  const normalize = (list) => list.map((item) => String(item)?.replace(/\s+/g, '').toLowerCase());
  const left = normalize(queryParams);
  const right = normalize(candidateParams);
  if (left.length !== right.length) return false;
  return left.every((item, index) => item === right[index]);
}

export function findSourceSymbols(text, { file = null, method = '' } = {}) {
  const ext = path.posix.extname(String(file ?? '').toLowerCase());
  if (!BRACE_EXTS.has(ext) && !PYTHON_EXTS.has(ext)) {
    return { supported: false, language: ext || null, matches: [] };
  }
  const query = parseMethodQuery(method);
  if (!query.name) return { supported: true, matches: [] };

  let matches = [];
  if (PYTHON_EXTS.has(ext)) {
    matches = buildPythonMatches(text, query.name);
  } else {
    const masked = maskBraceCode(text);
    const starts = lineStarts(text);
    matches = buildBraceMatches(text, masked, starts, query.name);
    if (JS_EXTS.has(ext)) {
      matches = [...matches, ...buildArrowMatches(text, masked, starts, query.name)];
    }
  }
  matches = dedupeMatches(matches).filter((item) => paramsMatch(query.params, item.paramTypes));
  return {
    supported: true,
    query: { name: query.name, params: query.params },
    matches: matches.map((item) => ({
      name: item.name,
      signature: item.signature,
      paramTypes: item.paramTypes,
      startLine: item.startLine,
      endLine: item.endLine,
      declarationLine: item.declarationLine,
      hasBody: item.hasBody,
      className: item.className ?? null,
    })),
  };
}

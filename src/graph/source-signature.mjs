import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.tmp', 'runs', 'dist', 'build', 'out', 'coverage',
  '.idea', '.vscode', '.next', '.nuxt', 'vendor', 'target',
]);
const BACKEND_EXTS = new Set(['.java', '.xml']);
const FRONTEND_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue']);
const MAX_FILES = 20000;

const normalizeRel = (value) => String(value ?? '').split(String.fromCharCode(92)).join('/');

/**
 * Capture file and directory mtimes for the source files that can affect the
 * graph. Checks are stat-only, so they are much cheaper than rebuilding.
 */
export async function collectSourceSignatures({ root, kind = 'backend', limit = MAX_FILES } = {}) {
  if (!root) return null;
  const resolved = path.resolve(root);
  const extensions = kind === 'frontend' ? FRONTEND_EXTS : BACKEND_EXTS;
  const files = [];
  const dirs = [];
  const queue = [resolved];
  let truncated = false;
  while (queue.length > 0) {
    const dir = queue.shift();
    let info;
    try {
      info = await stat(dir);
    } catch {
      continue;
    }
    const relDir = normalizeRel(path.relative(resolved, dir)) || '.';
    dirs.push({ path: relDir, mtimeMs: info.mtimeMs });
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const ignored = IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')
          || (kind === 'backend' && (entry.name === 'test' || entry.name === 'tests'));
        if (!ignored) queue.push(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!extensions.has(ext)) continue;
      if (kind === 'frontend' && entry.name.includes('.min.')) continue;
      if (files.length >= limit) {
        truncated = true;
        break;
      }
      try {
        const fileInfo = await stat(absolute);
        files.push({
          file: normalizeRel(path.relative(resolved, absolute)),
          mtimeMs: fileInfo.mtimeMs,
          size: fileInfo.size,
        });
      } catch {
        // A transient file is picked up by directory mtime / git dirty state.
      }
    }
    if (truncated) break;
  }
  files.sort((a, b) => a.file.localeCompare(b.file));
  dirs.sort((a, b) => a.path.localeCompare(b.path));
  return {
    root: resolved,
    kind,
    files,
    dirs,
    truncated,
    count: files.length,
    capturedAt: Date.now(),
  };
}

/**
 * Compare a stored signature with the current tree. Returns the first N
 * changes so the UI can explain why a rebuild happened.
 */
export async function checkSourceSignatures(signature, { maxChanges = 20 } = {}) {
  if (!signature?.root) return { changed: false, files: [], dirs: [], rootMissing: false };
  const root = signature.root;
  try {
    await stat(root);
  } catch {
    return { changed: true, files: [], dirs: [], rootMissing: true };
  }
  const changedFiles = [];
  const changedDirs = [];
  for (const file of signature.files ?? []) {
    try {
      const info = await stat(path.join(root, file.file));
      if (Math.abs(info.mtimeMs - file.mtimeMs) > 1 || info.size !== file.size) {
        changedFiles.push(file.file);
      }
    } catch {
      changedFiles.push(file.file);
    }
    if (changedFiles.length >= maxChanges) break;
  }
  if (changedFiles.length < maxChanges) {
    for (const dir of signature.dirs ?? []) {
      try {
        const info = await stat(path.join(root, dir.path));
        if (Math.abs(info.mtimeMs - dir.mtimeMs) > 1) changedDirs.push(dir.path);
      } catch {
        changedDirs.push(dir.path);
      }
      if (changedDirs.length >= maxChanges) break;
    }
  }
  return {
    changed: changedFiles.length > 0 || changedDirs.length > 0,
    files: changedFiles.slice(0, maxChanges),
    dirs: changedDirs.slice(0, maxChanges),
    rootMissing: false,
  };
}

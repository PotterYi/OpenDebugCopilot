import { spawnSync } from 'node:child_process';
import path from 'node:path';

const ENV_TTL_MS = 30_000;
let cachedEnv = { at: 0, basePath: null, env: null };

function normalizeKey(key) {
  return String(key ?? '').toLowerCase();
}

export function envLookup(vars, name) {
  const wanted = normalizeKey(name);
  for (const [key, value] of Object.entries(vars ?? {})) {
    if (normalizeKey(key) === wanted) return value;
  }
  return undefined;
}

/** Expand %VAR% recursively using a case-insensitive variable table. */
export function expandEnvValue(value, vars = {}, depth = 0) {
  if (typeof value !== 'string' || depth > 10) return value;
  return value.replace(/%([^%]+)%/g, (match, name) => {
    const found = envLookup(vars, name);
    if (found === undefined || found === null) return match;
    return expandEnvValue(String(found), vars, depth + 1);
  });
}

export function splitPathList(value) {
  return String(value ?? '')
    .split(';')
    .map((item) => item.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
}

/** Machine PATH first, then user PATH, then any extra process entries. */
export function mergePathValues(...values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    for (const entry of splitPathList(value)) {
      const key = process.platform === 'win32' ? entry.toLowerCase() : entry;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(entry);
    }
  }
  return out.join(';');
}

function parseRegQuery(text) {
  const values = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^\s+(.+?)\s+(REG_[A-Z_]+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const name = match[1].trim();
    const value = match[3] ?? '';
    if (name) values[name] = value;
  }
  return values;
}

function queryRegistryKey(key) {
  const result = spawnSync('reg', ['query', key], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  if (result.error || result.status !== 0) return {};
  return parseRegQuery(result.stdout);
}

function findExecutable(command, env) {
  const probe = process.platform === 'win32' ? 'where' : 'which';
  const result = spawnSync(probe, [command], {
    env,
    windowsHide: true,
    timeout: 4000,
    encoding: 'utf8',
  });
  if (result.error || result.status !== 0) return null;
  return String(result.stdout ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? null;
}

/**
 * Rebuild the process environment so REG_SZ PATH values such as
 * `%MAVEN_HOME%\bin` are expanded before a build command is spawned.
 */
export async function buildToolEnv({ baseEnv = process.env, useRegistry = true } = {}) {
  if (process.platform !== 'win32' || !useRegistry) {
    return { ...baseEnv, PATH: baseEnv.PATH ?? baseEnv.Path ?? '' };
  }
  const basePath = baseEnv.PATH ?? baseEnv.Path ?? '';
  if (cachedEnv.env && cachedEnv.basePath === basePath && Date.now() - cachedEnv.at < ENV_TTL_MS) {
    return { ...cachedEnv.env };
  }
  const machineRaw = queryRegistryKey('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment');
  const userRaw = queryRegistryKey('HKCU\\Environment');
  const vars = { ...machineRaw, ...userRaw, ...baseEnv };
  const expanded = {};
  for (const [key, value] of Object.entries({ ...machineRaw, ...userRaw })) {
    expanded[key] = expandEnvValue(value, vars);
  }
  const machinePath = expandEnvValue(envLookup(machineRaw, 'Path') ?? '', { ...machineRaw, ...vars });
  const userPath = expandEnvValue(envLookup(userRaw, 'Path') ?? '', { ...machineRaw, ...userRaw, ...vars });
  const baseExpanded = expandEnvValue(basePath, vars);
  const env = { ...baseEnv, ...expanded };
  env.PATH = mergePathValues(machinePath, userPath, baseExpanded);

  // If JAVA_HOME is missing, derive it from `java` on the rebuilt PATH.
  if (!env.JAVA_HOME) {
    const javaPath = findExecutable('java', env);
    if (javaPath) env.JAVA_HOME = path.dirname(path.dirname(javaPath));
  }
  if (env.JAVA_HOME) {
    env.PATH = mergePathValues(env.PATH, path.join(env.JAVA_HOME, 'bin'));
  }
  for (const name of ['MAVEN_HOME', 'M2_HOME']) {
    const home = env[name];
    if (home) env.PATH = mergePathValues(env.PATH, path.join(home, 'bin'));
  }
  cachedEnv = { at: Date.now(), basePath, env };
  return { ...env };
}

export function findExecutableOnPath(command, env = process.env) {
  return findExecutable(command, env);
}

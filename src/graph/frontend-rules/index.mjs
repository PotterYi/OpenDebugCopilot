import path from 'node:path';
import { vueRules } from './vue.mjs';

const RULE_PACKS = [vueRules];

export function rulesForFile(file) {
  const ext = path.posix.extname(String(file ?? '').toLowerCase());
  return RULE_PACKS.filter((pack) => pack.extensions?.includes(ext));
}

export function transparentWrappersForFile(file, configured = []) {
  const names = new Set(configured ?? []);
  for (const pack of rulesForFile(file)) {
    for (const name of pack.transparentWrappers ?? []) names.add(name);
  }
  return [...names];
}

export function analyzeFileRules({ text, clean, starts, file, importMap }) {
  const result = { refBindings: [], propBindings: [], exposed: new Set(), extraFunctions: [] };
  for (const pack of rulesForFile(file)) {
    if (typeof pack.analyze !== 'function') continue;
    const next = pack.analyze({ text, clean, starts, file, importMap }) ?? {};
    result.refBindings.push(...(next.refBindings ?? []));
    result.propBindings.push(...(next.propBindings ?? []));
    for (const name of next.exposed ?? []) result.exposed.add(name);
    result.extraFunctions.push(...(next.extraFunctions ?? []));
  }
  return result;
}

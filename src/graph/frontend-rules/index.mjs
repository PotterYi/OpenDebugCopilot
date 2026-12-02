import path from 'node:path';
import { vueRules } from './vue.mjs';

const RULE_PACKS = [vueRules];

export function rulesForFile(file, frameworks = null) {
  const ext = path.posix.extname(String(file ?? '').toLowerCase());
  return RULE_PACKS.filter((pack) => {
    if (pack.appliesToAllWhenEnabled && frameworks?.has?.(pack.id)) return true;
    return pack.extensions?.includes(ext);
  });
}

export function transparentWrappersForFile(file, configured = [], frameworks = null) {
  const names = new Set(configured ?? []);
  for (const pack of rulesForFile(file, frameworks)) {
    for (const name of pack.transparentWrappers ?? []) names.add(name);
  }
  return [...names];
}

export function opaqueWrappersForFile(file, frameworks = null) {
  const names = new Set();
  for (const pack of rulesForFile(file, frameworks)) {
    for (const name of pack.opaqueWrappers ?? []) names.add(name);
  }
  return [...names];
}

export function analyzeFileRules({ text, clean, starts, file, importMap, frameworks = null }) {
  const result = { refBindings: [], propBindings: [], exposed: new Set(), extraFunctions: [] };
  for (const pack of rulesForFile(file, frameworks)) {
    if (typeof pack.analyze !== 'function') continue;
    const next = pack.analyze({ text, clean, starts, file, importMap }) ?? {};
    result.refBindings.push(...(next.refBindings ?? []));
    result.propBindings.push(...(next.propBindings ?? []));
    for (const name of next.exposed ?? []) result.exposed.add(name);
    result.extraFunctions.push(...(next.extraFunctions ?? []));
  }
  return result;
}

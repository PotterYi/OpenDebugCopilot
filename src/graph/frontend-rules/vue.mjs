/**
 * Vue-specific frontend rules.
 *
 * Only syntax that Vue itself owns lives here:
 *   - <Child ref="tableRef" /> + defineExpose({ load })
 *   - <Child :on-load="handleLoad" /> / @load="handleLoad" / inline arrows
 *
 * Everything else (receiver type -> method, one-hop expansion, ambiguity,
 * unresolved records) stays in the framework-agnostic main index.
 */

const COMPONENT_TOKEN = /^[A-Za-z_$][\w$.-]*$/;

function pascalCase(value) {
  return String(value ?? '')
    .split(/[-_:.]+/)
    .filter(Boolean)
    .map((part) => `${part[0]?.toUpperCase() ?? ''}${part.slice(1)}`)
    .join('');
}

function lineAtFrom(starts, index) {
  let low = 0;
  let high = starts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (starts[mid] <= index) low = mid + 1;
    else high = mid - 1;
  }
  return high + 1;
}

function findImport(importMap, tag) {
  if (!importMap) return null;
  return importMap.get(tag)
    ?? importMap.get(pascalCase(tag))
    ?? importMap.get(tag.replace(/[-_]/g, ''))
    ?? null;
}

function readExposed(clean) {
  const out = new Set();
  const object = /\bdefineExpose\s*\(\s*\{([\s\S]{0,800}?)\}\s*\)/g;
  let match;
  while ((match = object.exec(clean)) !== null) {
    for (const item of match[1].split(',')) {
      const name = item.trim().split(/\s*[:=]\s*/)[0]?.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) out.add(name);
    }
  }
  const array = /\bdefineExpose\s*\(\s*\[([^\]]*)\]\s*\)/g;
  while ((match = array.exec(clean)) !== null) {
    for (const item of match[1].split(',')) {
      const name = item.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) out.add(name);
    }
  }
  return out;
}

function readInlineCallback(value, valueStart, starts, file) {
  const text = String(value ?? '').trim();
  const match = /^(?:async\s*)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>\s*([\s\S]+?)\s*$/.exec(text);
  if (!match) return null;
  const body = match[3];
  const bodyStart = valueStart + text.indexOf(body);
  return {
    name: null,
    params: String(match[1] ?? match[2] ?? '').split(',').map((item) => item.trim()).filter(Boolean),
    line: lineAtFrom(starts, valueStart),
    bodyStart,
    bodyEnd: bodyStart + body.length,
    kind: 'callback-expression',
    exported: false,
    exportName: null,
    defaultExport: false,
    ownerClass: null,
    file,
    synthetic: true,
  };
}

function findTagEnd(text, start) {
  let quote = null;
  for (let i = start + 1; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '>') return i;
  }
  return -1;
}

/**
 * Find the SFC root <template> by balancing nested <template #slot> blocks.
 * A lazy regex would stop at the first `</template>` (a slot inside the root),
 * silently dropping every ref/prop after the slot.
 */
function readTemplateBlock(text) {
  const open = /<template(?=[\s>/])/i.exec(text);
  if (!open) return null;
  const openStart = open.index;
  const openEnd = findTagEnd(text, openStart);
  if (openEnd === -1) return null;
  if (text.slice(openStart, openEnd + 1).trimEnd().endsWith('/>')) return null;

  let depth = 1;
  const token = /<(\/?)template(?=[\s>/])/gi;
  token.lastIndex = openEnd + 1;
  let match;
  while ((match = token.exec(text)) !== null) {
    const start = match.index;
    const end = findTagEnd(text, start);
    if (end === -1) break;
    const closing = Boolean(match[1]);
    const selfClosing = text.slice(start, end + 1).trimEnd().endsWith('/>');
    if (closing) depth -= 1;
    else if (!selfClosing) depth += 1;
    if (depth === 0) {
      return {
        body: text.slice(openEnd + 1, start),
        bodyStart: openEnd + 1,
        openStart,
        closeStart: start,
      };
    }
    token.lastIndex = end + 1;
  }
  return null;
}

/**
 * Analyze one .vue file.
 * @returns {{refBindings:Array, propBindings:Array, exposed:Set, extraFunctions:Array}}
 */
export function analyzeVueFile({ text, clean, starts, file, importMap }) {
  const refBindings = [];
  const propBindings = [];
  const extraFunctions = [];
  const exposed = readExposed(clean);
  if (!text || !importMap) return { refBindings, propBindings, exposed, extraFunctions };

  const template = readTemplateBlock(text);
  if (!template) return { refBindings, propBindings, exposed, extraFunctions };
  const body = template.body;
  const bodyStart = template.bodyStart;
  // Attribute values may contain `>` (e.g. inline arrows), so skip quoted text.
  const tagPattern = /<([A-Za-z_$][\w$.-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)\/?>/g;
  let tag;
  let seq = 0;
  while ((tag = tagPattern.exec(body)) !== null) {
    const tagName = tag[1];
    if (!COMPONENT_TOKEN.test(tagName)) continue;
    const imported = findImport(importMap, tagName);
    if (!imported) continue;
    const attrs = tag[2] ?? '';
    const attrsStart = bodyStart + tag.index + tag[0].indexOf(attrs);
    const refAttr = /\bref\s*=\s*(['"])([^'"]+)\1/.exec(attrs);
    if (refAttr) {
      refBindings.push({
        name: refAttr[2],
        typeFile: imported.targetFile,
        imported: imported.imported,
        tag: tagName,
        confidence: 'medium',
        via: 'vue-template-ref',
        source: 'vue-template-ref',
        line: lineAtFrom(starts, attrsStart + refAttr.index),
      });
    }

    const propPattern = /(?:\b(?:v-bind|v-on):|[:@])([A-Za-z_$][\w$.-]*)\s*=\s*(['"])([^'"]*)\2/g;
    let prop;
    while ((prop = propPattern.exec(attrs)) !== null) {
      const rawName = prop[1];
      const isEvent = prop[0].startsWith('@') || /v-on:/.test(prop[0]);
      const propName = isEvent
        ? `on${pascalCase(rawName)}`
        : rawName.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      const value = prop[3].trim();
      const valueStart = attrsStart + prop.index + prop[0].lastIndexOf(prop[3]);
      seq += 1;
      const inline = readInlineCallback(value, valueStart, starts, file);
      let callbackName = null;
      if (inline) {
        callbackName = `__vue_prop_${propName}_${seq}`;
        inline.name = callbackName;
        inline.displayName = `${tagName} ${isEvent ? `@${rawName}` : `:${propName}`}`;
        extraFunctions.push(inline);
      } else if (/^[A-Za-z_$][\w$]*$/.test(value)) {
        callbackName = value;
      }
      if (callbackName) {
        propBindings.push({
          childFile: imported.targetFile,
          propName,
          eventName: isEvent ? rawName : null,
          callbackName,
          callbackDisplayName: inline?.displayName ?? callbackName,
          tagName,
          parentFile: file,
          line: lineAtFrom(starts, attrsStart + prop.index),
        });
      }
    }
  }
  return { refBindings, propBindings, exposed, extraFunctions };
}

export const vueRules = Object.freeze({
  id: 'vue',
  extensions: ['.vue'],
  appliesToAllWhenEnabled: true,
  opaqueWrappers: ['ref', 'shallowRef', 'reactive', 'shallowReactive', 'readonly', 'shallowReadonly', 'computed', 'defineStore', 'createPinia', 'storeToRefs'],
  analyze: analyzeVueFile,
});

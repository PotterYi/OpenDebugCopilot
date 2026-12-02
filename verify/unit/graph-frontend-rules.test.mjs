import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildStaticGraph } from '../../src/graph/build.mjs';
import { traceSymbol } from '../../src/graph/query.mjs';
import {
  makeFactoryBinding,
  parseBindingExpression,
  selectMethodCandidates,
} from '../../src/graph/frontend-receivers.mjs';
import { tempDir } from './tmp.mjs';

const TMP = tempDir('graph-frontend-rules-test');

async function write(root, relative, text) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, 'utf8');
}

test('receiver rules cover wrapped / unwrapped / factory / ambiguous / unresolved for two API shapes', () => {
  const shapes = [
    {
      name: 'singleton',
      typeTarget: { file: 'api/singleton.ts', className: 'SingletonApi' },
      functions: [{ id: 's1', name: 'list', file: 'api/singleton.ts', ownerClass: 'SingletonApi', line: 3 }],
    },
    {
      name: 'named',
      typeTarget: { file: 'api/named.ts', className: null },
      functions: [{ id: 'n1', name: 'list', file: 'api/named.ts', ownerClass: null, line: 3 }],
    },
  ];
  for (const shape of shapes) {
    const direct = parseBindingExpression('new SingletonApi()');
    assert.equal(direct.confidence, 'high');
    assert.equal(direct.via, 'direct-new');
    assert.equal(selectMethodCandidates({ typeTarget: shape.typeTarget, methodName: 'list', functions: shape.functions }).status, 'resolved');

    const wrappedListed = parseBindingExpression('reactive(new SingletonApi())', { wrapperNames: ['reactive'] });
    assert.equal(wrappedListed.confidence, 'high');
    assert.equal(wrappedListed.via, 'transparent-wrapper');
    const wrappedUnlisted = parseBindingExpression('customWrap(new SingletonApi())', { wrapperNames: [] });
    assert.equal(wrappedUnlisted.confidence, 'medium');
    assert.equal(wrappedUnlisted.via, 'wrapper-unlisted');

    const factory = parseBindingExpression('createApi()');
    assert.equal(factory.kind, 'factory');
    const factoryBinding = makeFactoryBinding({ name: 'api', factory: 'createApi', returnType: 'SingletonApi' });
    assert.equal(factoryBinding.confidence, 'medium');
    assert.equal(factoryBinding.via, 'factory-return');

    const ambiguous = selectMethodCandidates({
      typeTarget: shape.typeTarget,
      methodName: 'list',
      functions: [
        ...shape.functions,
        { id: `${shape.name}-2`, name: 'list', file: shape.typeTarget.file, ownerClass: shape.typeTarget.className, line: 9 },
      ],
    });
    assert.equal(ambiguous.status, 'ambiguous');
    assert.equal(ambiguous.target, undefined);
    assert.equal(ambiguous.candidates.length, 2);

    assert.equal(makeFactoryBinding({ name: 'api', factory: 'getApi', returnType: null }), null);
    const unresolved = selectMethodCandidates({ typeTarget: shape.typeTarget, methodName: 'list', functions: [] });
    assert.equal(unresolved.status, 'unresolved');
    assert.equal(unresolved.reason, 'method-not-found');
  }
});

test('indexes singleton and named-export receivers with confidence and unresolved records', async (t) => {
  await rm(TMP, { recursive: true, force: true });
  const backend = path.join(TMP, 'backend');
  const frontend = path.join(TMP, 'frontend');
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });

  await write(backend, 'Controller.java', `@RestController
@RequestMapping("/api")
public class Controller {
  @GetMapping("/a/list") public Object a() { return null; }
  @GetMapping("/b/list") public Object b() { return null; }
}
`);
  await write(frontend, 'src/utils/http.ts', 'export const http = { request: (config: any) => config };\n');
  await write(frontend, 'src/api/singleton.ts', `import { http } from '../utils/http'
export class SingletonApi {
  list() { return http.request({ url: '/api/a/list' }) }
}
export const api = new SingletonApi()
export const wrappedHigh = reactive(new SingletonApi())
export function createSingleton(): SingletonApi { return new SingletonApi() }
export class AmbiguousApi {
  list() { return http.request({ url: '/api/a/list' }) }
  list(x: any) { return x }
}
export const ambiguous = new AmbiguousApi()
`);
  await write(frontend, 'src/api/named.ts', `import { http } from '../utils/http'
export class NamedApi {
  list() { return http.request({ url: '/api/b/list' }) }
}
export const wrappedMedium = customWrap(new NamedApi())
export function createNamed(): NamedApi { return new NamedApi() }
export class NamedAmbiguousApi {
  list() { return http.request({ url: '/api/b/list' }) }
  list(x: any) { return x }
}
export const namedAmbiguous = new NamedAmbiguousApi()
`);
  await write(frontend, 'src/views/singleton-direct.vue', `<template><div /></template>
<script setup lang="ts">
import { api } from '@/api/singleton'
const load = async (): Promise<any> => api.list()
</script>
`);
  await write(frontend, 'src/views/singleton-wrapped.vue', `<template><div /></template>
<script setup>
import { wrappedHigh } from '@/api/singleton'
function load() { return wrappedHigh.list() }
</script>
`);
  await write(frontend, 'src/views/singleton-factory.vue', `<template><div /></template>
<script setup>
import { createSingleton } from '@/api/singleton'
const api = createSingleton()
function load() { return api.list() }
</script>
`);
  await write(frontend, 'src/views/singleton-ambiguous.vue', `<template><div /></template>
<script setup>
import { ambiguous } from '@/api/singleton'
function load() { return ambiguous.list() }
</script>
`);
  await write(frontend, 'src/views/singleton-unknown.vue', `<template><div /></template>
<script setup>
const api = getApi()
function load() { return api.list() }
</script>
`);
  await write(frontend, 'src/views/named-direct.vue', `<template><div /></template>
<script setup>
import { NamedApi } from '@/api/named'
const api = new NamedApi()
function load() { return api.list() }
</script>
`);
  await write(frontend, 'src/views/named-wrapped.vue', `<template><div /></template>
<script setup>
import { wrappedMedium } from '@/api/named'
function load() { return wrappedMedium.list() }
</script>
`);
  await write(frontend, 'src/views/named-factory.vue', `<template><div /></template>
<script setup>
import { createNamed } from '@/api/named'
const api = createNamed()
function load() { return api.list() }
</script>
`);
  await write(frontend, 'src/views/named-ambiguous.vue', `<template><div /></template>
<script setup>
import { namedAmbiguous } from '@/api/named'
function load() { return namedAmbiguous.list() }
</script>
`);
  await write(frontend, 'src/views/named-unknown.vue', `<template><div /></template>
<script setup>
const api = getApi()
function load() { return api.list() }
</script>
`);

  const bundle = await buildStaticGraph({
    graphsDir: path.join(TMP, 'graphs'),
    roots: { backendRoot: backend, frontendRoot: frontend },
    transparentWrappers: ['reactive'],
  });
  const graph = bundle.graph;
  const fn = (suffix) => graph.nodes.find((node) => node.kind === 'function' && node.name.endsWith(suffix));
  const edge = (fromSuffix, toSuffix) => {
    const from = fn(fromSuffix);
    const to = fn(toSuffix);
    return graph.edges.find((item) => item.from === from?.id && item.to === to?.id && item.kind === 'calls');
  };

  const directA = edge('singleton-direct.vue#load', 'singleton.ts#list');
  assert.ok(directA, JSON.stringify(graph.edges.filter((item) => item.kind === 'calls').map((item) => item.reason)));
  assert.equal(directA.confidence, 'high');
  const directB = edge('named-direct.vue#load', 'named.ts#list');
  assert.ok(directB);
  assert.equal(directB.confidence, 'high');
  assert.equal(edge('singleton-wrapped.vue#load', 'singleton.ts#list').confidence, 'high');
  assert.equal(edge('named-wrapped.vue#load', 'named.ts#list').confidence, 'medium');
  assert.equal(edge('singleton-factory.vue#load', 'singleton.ts#list').confidence, 'medium');
  assert.equal(edge('named-factory.vue#load', 'named.ts#list').confidence, 'medium');

  assert.equal(edge('singleton-ambiguous.vue#load', 'singleton.ts#list'), undefined);
  assert.equal(edge('named-ambiguous.vue#load', 'named.ts#list'), undefined);
  const issues = graph.meta.frontend.unresolvedReceivers;
  assert.ok(issues.some((item) => item.file.endsWith('singleton-ambiguous.vue') && item.reason === 'ambiguous-method'));
  assert.ok(issues.some((item) => item.file.endsWith('named-ambiguous.vue') && item.reason === 'ambiguous-method'));
  assert.ok(issues.some((item) => item.file.endsWith('singleton-unknown.vue') && item.reason === 'factory-no-return'));
  assert.ok(issues.some((item) => item.file.endsWith('named-unknown.vue') && item.reason === 'factory-no-return'));

  const traced = traceSymbol(graph, { file: 'src/views/singleton-direct.vue', symbol: 'load' });
  assert.equal(traced.found, true);
  assert.ok(traced.items.every((item) => item.node.file === 'src/views/singleton-direct.vue'));
  assert.ok(traced.items[0].forward.some((step) => step.node.kind === 'endpoint'));
});

test('expands Vue template refs, defineExpose and prop callbacks one hop', async (t) => {
  await rm(TMP, { recursive: true, force: true });
  const backend = path.join(TMP, 'vue-backend');
  const frontend = path.join(TMP, 'vue-frontend');
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });

  await write(backend, 'Controller.java', `@RestController
@RequestMapping("/system/user")
public class Controller { @GetMapping("/list") public Object list() { return null; } }
`);
  await write(frontend, 'src/utils/http.ts', 'export const http = { request: (config: any) => config };\n');
  await write(frontend, 'src/api/user.ts', `import { http } from '../utils/http'
export function listUser() { return http.request({ url: '/system/user/list' }) }
`);
  await write(frontend, 'src/components/Child.vue', `<template><div /></template>
<script setup>
import { listUser } from '@/api/user'
function load() { return listUser() }
function exportData() { return listUser() }
defineExpose({ load, exportData })
</script>
`);
  await write(frontend, 'src/views/RefParent.vue', `<template><Child ref="tableRef" /></template>
<script setup>
import Child from '@/components/Child.vue'
const tableRef = ref()
function refresh() { return tableRef.value?.load() }
</script>
`);
  await write(frontend, 'src/components/PropChild.vue', `<template><div /></template>
<script setup>
const props = defineProps()
function run() { return props.onLoad?.() }
</script>
`);
  await write(frontend, 'src/views/PropParent.vue', `<template><PropChild :on-load="handleLoad" /></template>
<script setup>
import PropChild from '@/components/PropChild.vue'
import { listUser } from '@/api/user'
function handleLoad() { return listUser() }
</script>
`);
  await write(frontend, 'src/components/InlineChild.vue', `<template><div /></template>
<script setup>
const props = defineProps()
function run() { return props.onLoad?.() }
</script>
`);
  await write(frontend, 'src/views/InlineParent.vue', `<template><InlineChild @load="() => listUser()" /></template>
<script setup>
import InlineChild from '@/components/InlineChild.vue'
import { listUser } from '@/api/user'
</script>
`);

  const bundle = await buildStaticGraph({
    graphsDir: path.join(TMP, 'graphs'),
    roots: { backendRoot: backend, frontendRoot: frontend },
  });
  const graph = bundle.graph;
  const fn = (suffix) => graph.nodes.find((node) => node.kind === 'function' && node.name.endsWith(suffix));
  const edge = (fromSuffix, toSuffix, reason = null) => {
    const from = fn(fromSuffix);
    const to = fn(toSuffix);
    return graph.edges.find((item) => item.from === from?.id && item.to === to?.id
      && item.kind === 'calls' && (!reason || item.reason === reason));
  };

  const refEdge = edge('RefParent.vue#refresh', 'Child.vue#load', 'component-ref-call');
  assert.ok(refEdge);
  const tracedRef = traceSymbol(graph, { file: 'src/views/RefParent.vue', symbol: 'refresh' });
  assert.ok(tracedRef.items[0].forward.some((step) => step.node.kind === 'endpoint'));

  const propEdge = edge('PropChild.vue#run', 'PropParent.vue#handleLoad', 'prop-callback');
  assert.ok(propEdge);
  const inlineFn = graph.nodes.find((node) => node.kind === 'function'
    && node.file === 'src/views/InlineParent.vue'
    && node.name.includes('__vue_prop_onLoad_'));
  assert.ok(inlineFn);
  const fromRun = fn('InlineChild.vue#run');
  const inlineEdge = graph.edges.find((item) => item.from === fromRun?.id
    && item.to === inlineFn.id && item.reason === 'prop-callback');
  assert.ok(inlineEdge);
  const tracedInline = traceSymbol(graph, { file: 'src/views/InlineParent.vue', symbol: '__vue_prop_onLoad_' });
  assert.ok(tracedInline.items.some((item) => item.forward.some((step) => step.node.kind === 'endpoint')));
});

test('reads the root template across nested slot templates', async (t) => {
  const { analyzeVueFile } = await import('../../src/graph/frontend-rules/vue.mjs');
  const text = `<template>
  <div>
    <template #header><span>Header</span></template>
    <CustomTable ref="tableRef" :loader="() => table.loader()" />
  </div>
</template>
<script setup>
const tableRef = ref()
const table = new TableApi()
</script>`;
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') starts.push(i + 1);
  const importMap = new Map([['CustomTable', { targetFile: 'src/components/CustomTable.vue', imported: 'default', kind: 'default', confidence: 'high' }]]);
  const info = analyzeVueFile({ text, clean: text, starts, file: 'src/views/SearchPage.vue', importMap });
  assert.equal(info.refBindings.length, 1);
  assert.equal(info.refBindings[0].name, 'tableRef');
  assert.ok(info.propBindings.some((item) => item.propName === 'loader' && item.childFile === 'src/components/CustomTable.vue'));
  assert.equal(info.extraFunctions.length, 1);

  await rm(TMP, { recursive: true, force: true });
  const backend = path.join(TMP, 'slot-backend');
  const frontend = path.join(TMP, 'slot-frontend');
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(backend, 'Controller.java', `@RestController
@RequestMapping("/api/table")
public class Controller { @GetMapping("/load") public Object load() { return null; } }
`);
  await write(frontend, 'src/utils/http.ts', 'export const http = { request: (config: any) => config };\n');
  await write(frontend, 'src/api/table.ts', `import { http } from '../utils/http'
export class TableApi { loader() { return http.request({ url: '/api/table/load' }) } }
`);
  await write(frontend, 'src/components/CustomTable.vue', `<template><div /></template>
<script setup>
const props = defineProps()
function load() { return props.loader?.() }
defineExpose({ load })
</script>
`);
  await write(frontend, 'src/views/SearchPage.vue', `<template>
  <div>
    <template #header><span>Header</span></template>
    <CustomTable ref="tableRef" :loader="() => table.loader()" />
  </div>
</template>
<script setup>
import CustomTable from '@/components/CustomTable.vue'
import { TableApi } from '@/api/table'
const table = new TableApi()
const tableRef = ref()
function search() { return tableRef.value?.load() }
</script>
`);
  await write(frontend, 'src/views/NoBinding.vue', `<template><div /></template>
<script setup>
function broken() { return missingRef.value?.load() }
</script>
`);

  const bundle = await buildStaticGraph({
    graphsDir: path.join(TMP, 'graphs'),
    roots: { backendRoot: backend, frontendRoot: frontend },
  });
  const graph = bundle.graph;
  const fn = (suffix) => graph.nodes.find((node) => node.kind === 'function' && node.name.endsWith(suffix));
  const search = fn('SearchPage.vue#search');
  const childLoad = fn('CustomTable.vue#load');
  const loader = fn('table.ts#loader');
  const inline = graph.nodes.find((node) => node.kind === 'function'
    && node.file === 'src/views/SearchPage.vue' && node.name.includes('__vue_prop_loader_'));
  assert.ok(search && childLoad && loader && inline);
  assert.ok(graph.edges.some((item) => item.from === search.id && item.to === childLoad.id
    && item.reason === 'component-ref-call'));
  assert.ok(graph.edges.some((item) => item.from === childLoad.id && item.to === inline.id
    && item.reason === 'prop-callback'));
  assert.ok(graph.edges.some((item) => item.from === inline.id && item.to === loader.id
    && item.reason === 'receiver-type'));
  const traced = traceSymbol(graph, { file: 'src/views/SearchPage.vue', symbol: 'search' });
  assert.equal(traced.found, true);
  const forward = traced.items[0].forward;
  assert.ok(forward.some((step) => step.node.id === childLoad.id));
  assert.ok(forward.some((step) => step.node.id === inline.id));
  assert.ok(forward.some((step) => step.node.id === loader.id));
  assert.ok(forward.some((step) => step.node.kind === 'api-call'));
  assert.ok(forward.some((step) => step.node.kind === 'endpoint'));
  assert.ok(!(graph.meta.frontend.unresolvedReceivers ?? []).some((item) => item.file.endsWith('SearchPage.vue')));
  assert.ok((graph.meta.frontend.unresolvedReceivers ?? []).some((item) => item.file.endsWith('NoBinding.vue')
    && item.reason === 'receiver-binding-missing' && item.receiver === 'missingRef'));
});

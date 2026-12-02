import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildStaticGraph } from '../../src/graph/build.mjs';
import { traceSymbol } from '../../src/graph/query.mjs';
import { graphElementEvidence } from '../../src/evidence/element.mjs';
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

    const wrappedListed = parseBindingExpression('wrapApi(new SingletonApi())', { wrapperNames: ['wrapApi'] });
    assert.equal(wrappedListed.confidence, 'high');
    assert.equal(wrappedListed.via, 'transparent-wrapper');
    const wrappedUnlisted = parseBindingExpression('customWrap(new SingletonApi())', { wrapperNames: [] });
    assert.equal(wrappedUnlisted.confidence, 'medium');
    assert.equal(wrappedUnlisted.via, 'wrapper-unlisted');
    for (const wrapped of [
      'reactive(new SingletonApi())',
      'ref(new SingletonApi())',
      'markRaw(readonly(new SingletonApi()))',
    ]) {
      const parsed = parseBindingExpression(wrapped);
      assert.equal(parsed.typeName, 'SingletonApi', wrapped);
      assert.equal(parsed.confidence, 'high', wrapped);
      assert.equal(parsed.via, 'transparent-wrapper', wrapped);
    }
    for (const opaque of [
      'ref(null)',
      'ref<SingletonApi>()',
      'computed(() => value)',
      'defineStore("x", {})',
      'createPinia()',
      'storeToRefs(store)',
    ]) {
      const parsed = parseBindingExpression(opaque);
      assert.equal(parsed.kind, 'opaque', opaque);
      assert.equal(parsed.reason, 'framework-opaque');
    }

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
export const wrappedHigh = wrapApi(new SingletonApi())
export const wrappedFramework = reactive(new SingletonApi())
export const opaqueComputed = computed(() => 1)
export function getApi() { return null }
export function createSingleton(): SingletonApi { return new SingletonApi() }
export class AmbiguousApi {
  pick() { return http.request({ url: '/api/a/list' }) }
  pick(x: any) { return x }
}
export const ambiguous = new AmbiguousApi()
`);
  await write(frontend, 'src/api/named.ts', `import { http } from '../utils/http'
export class NamedApi {
  list() { return http.request({ url: '/api/b/list' }) }
}
export const wrappedMedium = customWrap(new NamedApi())
export function getApi() { return null }
export function createNamed(): NamedApi { return new NamedApi() }
export class NamedAmbiguousApi {
  pick() { return http.request({ url: '/api/b/list' }) }
  pick(x: any) { return x }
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
function load() { return ambiguous.pick() }
</script>
`);
  await write(frontend, 'src/views/singleton-framework-wrapper.vue', `<template><div /></template>
<script setup>
import { wrappedFramework } from '@/api/singleton'
function load() { return wrappedFramework.list() }
</script>
`);
  await write(frontend, 'src/views/singleton-opaque.vue', `<template><div /></template>
<script setup>
import { opaqueComputed } from '@/api/singleton'
function load() { return opaqueComputed.value?.list() }
</script>
`);
  await write(frontend, 'src/views/singleton-unknown.vue', `<template><div /></template>
<script setup>
import { getApi } from '@/api/singleton'
const api = getApi()
function load() { return api.list() }
</script>
`);
  await write(frontend, 'src/views/external-composable.vue', `<template><div /></template>
<script setup>
import { useRoute } from 'vue-router'
const route = useRoute()
function go() { return route.push('/x') }
</script>
`);
  await write(frontend, 'src/store/tabs.ts', `import { defineStore } from 'pinia'
export const useTabsStore = defineStore('tabs', { state: () => ({}) })
`);
  await write(frontend, 'src/views/project-unindexed.vue', `<template><div /></template>
<script setup>
import { useTabsStore } from '@/store/tabs'
const store = useTabsStore()
function load() { return store.load() }
</script>
`);
  await write(frontend, 'tests/request.test.mjs', `import axios from 'axios'\nexport const testCall = () => axios.get('/should/not/index')\n`);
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
function load() { return namedAmbiguous.pick() }
</script>
`);
  await write(frontend, 'src/views/named-unknown.vue', `<template><div /></template>
<script setup>
import { getApi } from '@/api/named'
const api = getApi()
function load() { return api.list() }
</script>
`);

  const bundle = await buildStaticGraph({
    graphsDir: path.join(TMP, 'graphs'),
    roots: { backendRoot: backend, frontendRoot: frontend },
    transparentWrappers: ['wrapApi'],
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
  assert.equal(edge('singleton-framework-wrapper.vue#load', 'singleton.ts#list').confidence, 'high');
  assert.equal(edge('named-wrapped.vue#load', 'named.ts#list').confidence, 'medium');
  assert.equal(edge('singleton-factory.vue#load', 'singleton.ts#list').confidence, 'medium');
  assert.equal(edge('named-factory.vue#load', 'named.ts#list').confidence, 'medium');

  assert.equal(edge('singleton-ambiguous.vue#load', 'singleton.ts#pick'), undefined);
  assert.equal(edge('named-ambiguous.vue#load', 'named.ts#pick'), undefined);
  const issues = graph.meta.frontend.unresolvedReceivers;
  assert.ok(issues.some((item) => item.file.endsWith('singleton-ambiguous.vue') && item.reason === 'ambiguous-method'));
  assert.ok(issues.some((item) => item.file.endsWith('named-ambiguous.vue') && item.reason === 'ambiguous-method'));
  assert.ok(issues.some((item) => item.file.endsWith('singleton-unknown.vue') && item.reason === 'factory-no-return'));
  assert.ok(issues.some((item) => item.file.endsWith('named-unknown.vue') && item.reason === 'factory-no-return'));
  assert.ok(issues.some((item) => item.file.endsWith('project-unindexed.vue') && item.reason === 'project-unindexed'));
  assert.ok(!issues.some((item) => item.file.endsWith('external-composable.vue')));
  assert.ok(!issues.some((item) => item.file.endsWith('singleton-opaque.vue')));
  assert.equal(edge('singleton-opaque.vue#load', 'singleton.ts#list'), undefined);
  assert.ok(!graph.nodes.some((node) => node.file?.startsWith('tests/')));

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
defineExpose({ run })
</script>
`);
  await write(frontend, 'src/views/PropParent.vue', `<template><PropChild ref="childRef" :on-load="handleLoad" /></template>
<script setup>
import PropChild from '@/components/PropChild.vue'
import { listUser } from '@/api/user'
const childRef = ref()
function search() { return childRef.value?.run() }
function handleLoad() { return listUser() }
</script>
`);
  await write(frontend, 'src/components/InlineChild.vue', `<template><div /></template>
<script setup>
const props = defineProps()
function run() { return props.onLoad?.() }
defineExpose({ run })
</script>
`);
  await write(frontend, 'src/views/InlineParent.vue', `<template><InlineChild ref="childRef" @load="() => listUser()" /></template>
<script setup>
import InlineChild from '@/components/InlineChild.vue'
import { listUser } from '@/api/user'
const childRef = ref()
function runSearch() { return childRef.value?.run() }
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

  assert.equal(edge('PropChild.vue#run', 'PropParent.vue#handleLoad', 'prop-callback'), undefined);
  const propBinding = graph.meta.frontend.propBindings.find((item) => item.childFile.endsWith('PropChild.vue')
    && item.propName === 'onLoad');
  assert.ok(propBinding);
  const propElement = {
    page: { url: 'http://localhost/system/user', route: '/system/user' },
    text: '', classes: [], attributes: {},
    framework: { componentName: 'PropParent', componentFile: '/src/views/PropParent.vue' },
  };
  const propEvidence = graphElementEvidence(propElement, ['src/views/PropParent.vue'], graph);
  assert.ok(propEvidence.apis.some((item) => item.url === '/system/user/list'));

  const inlineFn = graph.nodes.find((node) => node.kind === 'function'
    && node.file === 'src/views/InlineParent.vue'
    && node.meta?.internalName?.startsWith('__vue_prop_onLoad_'));
  assert.ok(inlineFn);
  assert.ok(inlineFn.name.endsWith('InlineChild @load'));
  const inlineBinding = graph.meta.frontend.propBindings.find((item) => item.childFile.endsWith('InlineChild.vue')
    && item.propName === 'onLoad');
  assert.ok(inlineBinding);
  assert.ok(inlineBinding.callbackDisplayName.includes('InlineChild @load'));
  const inlineElement = {
    page: { url: 'http://localhost/system/user', route: '/system/user' },
    text: '', classes: [], attributes: {},
    framework: { componentName: 'InlineParent', componentFile: '/src/views/InlineParent.vue' },
  };
  const inlineEvidence = graphElementEvidence(inlineElement, ['src/views/InlineParent.vue'], graph);
  assert.ok(inlineEvidence.apis.some((item) => item.url === '/system/user/list'));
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
    && node.file === 'src/views/SearchPage.vue'
    && node.meta?.internalName?.startsWith('__vue_prop_loader_'));
  assert.ok(search && childLoad && loader && inline);
  assert.ok(inline.name.endsWith('CustomTable :loader'));
  assert.ok(graph.edges.some((item) => item.from === search.id && item.to === childLoad.id
    && item.reason === 'component-ref-call'));
  assert.ok(graph.edges.some((item) => item.from === inline.id && item.to === loader.id
    && item.reason === 'receiver-type'));
  assert.equal(graph.edges.some((item) => item.reason === 'prop-callback'), false);
  const slotBinding = graph.meta.frontend.propBindings.find((item) => item.childFile.endsWith('CustomTable.vue')
    && item.propName === 'loader');
  assert.ok(slotBinding);
  assert.ok(slotBinding.callbackDisplayName.includes('CustomTable :loader'));
  const traced = traceSymbol(graph, { file: 'src/views/SearchPage.vue', symbol: 'search' });
  assert.equal(traced.found, true);
  assert.ok(traced.items[0].forward.some((step) => step.node.id === childLoad.id));

  const element = {
    page: { url: 'http://localhost/api/table', route: '/api/table' },
    text: '', classes: [], attributes: {},
    framework: { componentName: 'SearchPage', componentFile: '/src/views/SearchPage.vue' },
  };
  const evidence = graphElementEvidence(element, ['src/views/SearchPage.vue'], graph);
  assert.ok(evidence.apis.some((item) => item.url === '/api/table/load'));
  const candidate = evidence.apis.find((item) => item.url === '/api/table/load');
  assert.equal(candidate.apiMethod?.name, 'loader');
  assert.ok(candidate.viaFunctions.some((item) => item.id === childLoad.id));
  assert.ok(candidate.viaFunctions.some((item) => item.id === inline.id));
  assert.ok(!(graph.meta.frontend.unresolvedReceivers ?? []).some((item) => item.file.endsWith('SearchPage.vue')));
  assert.ok((graph.meta.frontend.unresolvedReceivers ?? []).some((item) => item.file.endsWith('NoBinding.vue')
    && item.reason === 'receiver-binding-missing' && item.receiver === 'missingRef'));
});

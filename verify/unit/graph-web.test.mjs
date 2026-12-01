import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { indexJava } from '../../src/graph/java-index.mjs';
import { indexWeb } from '../../src/graph/web-index.mjs';
import { assembleGraph } from '../../src/graph/schema.mjs';
import { findEndpoints, traceSymbol } from '../../src/graph/query.mjs';
import { tempDir } from './tmp.mjs';

const TMP = tempDir('graph-web-test');

async function write(root, relative, text) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, 'utf8');
}

test('indexes frontend fetch/axios/request calls and links them to endpoints', async (t) => {
  const backend = path.join(TMP, 'backend');
  const frontend = path.join(TMP, 'frontend');
  await mkdir(backend, { recursive: true });
  await mkdir(frontend, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });

  await write(backend, 'src/main/java/com/demo/UserController.java', `package com.demo;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/system/user")
public class UserController {
    @GetMapping("/list")
    public Object list() { return null; }
    @PostMapping("/add")
    public Object add() { return null; }
    @DeleteMapping("/{id}")
    public Object remove() { return null; }
}
`);
  await write(frontend, 'src/api/user.js', `import request from '@/utils/request'

export function listUser(query) {
  return request({ url: '/system/user/list', method: 'get', params: query })
}

export function addUser(data) {
  return request({ url: '/prod-api/system/user/add', method: 'post', data })
}

export function removeUser(id) {
  return axios.delete(\`/system/user/\${id}\`)
}
`);
  await write(frontend, 'src/views/system/user/index.vue', `<template><div /></template>
<script>
import { listUser } from '@/api/user'
export default {
  methods: {
    load() { return listUser({}) },
    async raw() { return fetch('/api/system/user/list') }
  }
}
</script>
`);

  const java = await indexJava({ backendRoot: backend });
  const web = await indexWeb({ frontendRoot: frontend, backendGraph: { nodes: java.nodes, edges: java.edges } });
  assert.equal(web.stats.files, 2);
  assert.equal(web.stats.apiCalls, 4);
  assert.equal(web.stats.imports, 1);
  assert.equal(web.stats.matchedCalls, 4);

  const graph = assembleGraph([...java.nodes, ...web.nodes], [...java.edges, ...web.edges], {
    roots: { backendRoot: backend, frontendRoot: frontend },
  });
  const endpoints = findEndpoints(graph, { method: 'GET', path: '/system/user/list' });
  assert.equal(endpoints.count, 1);
  const callers = endpoints.items[0].frontendCallers;
  assert.ok(callers.some((caller) => caller.file === 'src/api/user.js' && caller.method === 'GET'));
  assert.ok(callers.some((caller) => caller.file === 'src/views/system/user/index.vue' && caller.reason === 'proxy-prefix'));

  const aliasEdges = graph.edges.filter((edge) => edge.kind === 'imports' && edge.file?.endsWith('index.vue'));
  assert.equal(aliasEdges.length, 1);
  assert.equal(aliasEdges[0].to, 'web:src/api/user.js');
  assert.equal(aliasEdges[0].reason, 'alias-import');
});

test('does not match a different HTTP method or an unrelated path', async (t) => {
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const backend = path.join(TMP, 'backend2');
  const frontend = path.join(TMP, 'frontend2');
  await mkdir(backend, { recursive: true });
  await mkdir(frontend, { recursive: true });
  await write(backend, 'src/main/java/com/demo/C.java', `package com.demo;
import org.springframework.web.bind.annotation.*;
@RestController
@GetMapping("/x")
public class C { @PostMapping("/y") public Object y() { return null; } }
`);
  await write(frontend, 'src/a.js', `export const a = () => axios.get('/x/y')\nexport const b = () => axios.get('/unknown')\n`);
  const java = await indexJava({ backendRoot: backend });
  const web = await indexWeb({ frontendRoot: frontend, backendGraph: { nodes: java.nodes, edges: java.edges } });
  assert.equal(web.stats.matchedCalls, 0);
});

test('links component methods to imported wrapper functions and request calls', async (t) => {
  const backend = path.join(TMP, 'p1-backend');
  const frontend = path.join(TMP, 'p1-frontend');
  await mkdir(backend, { recursive: true });
  await mkdir(frontend, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(backend, 'src/main/java/com/demo/UserController.java', `package com.demo;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/system/user")
public class UserController {
    @GetMapping("/list") public Object list() { return null; }
}
`);
  await write(frontend, 'src/api/user.js', `import request from '@/utils/request'
export function listUser(query) {
  return request({ url: '/system/user/list', method: 'get', params: query })
}
`);
  await write(frontend, 'src/views/User.vue', `<template><div /></template>
<script>
import { listUser } from '@/api/user'
export default {
  methods: {
    load() {
      return listUser({})
    },
    refresh() {
      return this.load()
    }
  }
}
</script>
`);
  const java = await indexJava({ backendRoot: backend });
  const web = await indexWeb({ frontendRoot: frontend, backendGraph: { nodes: java.nodes, edges: java.edges } });
  assert.ok(web.stats.functions >= 3, JSON.stringify(web.stats));
  assert.ok(web.stats.functionCalls >= 2, JSON.stringify(web.stats));

  const graph = assembleGraph([...java.nodes, ...web.nodes], [...java.edges, ...web.edges], {
    roots: { backendRoot: backend, frontendRoot: frontend },
  });
  const listUser = graph.nodes.find((node) => node.kind === 'function' && node.name.endsWith('api/user.js#listUser'));
  const load = graph.nodes.find((node) => node.kind === 'function' && node.name.endsWith('User.vue#load'));
  const refresh = graph.nodes.find((node) => node.kind === 'function' && node.name.endsWith('User.vue#refresh'));
  assert.ok(listUser && load && refresh);
  assert.ok(graph.edges.some((edge) => edge.from === load.id && edge.to === listUser.id && edge.kind === 'calls'));
  assert.ok(graph.edges.some((edge) => edge.from === refresh.id && edge.to === load.id && edge.reason === 'this-call'));
  assert.ok(graph.edges.some((edge) => edge.from === listUser.id
    && edge.to.startsWith('api-call:')
    && edge.reason === 'contains-request'));
  assert.ok(graph.nodes.some((node) => node.kind === 'function' && node.id === listUser.id));

  const traced = traceSymbol(graph, { symbol: 'load' });
  assert.equal(traced.found, true);
  const item = traced.items.find((entry) => entry.node.id === load.id);
  assert.ok(item);
  const kinds = item.forward.map((step) => step.node.kind);
  assert.ok(kinds.includes('function'));
  assert.ok(kinds.includes('api-call'));
  assert.ok(kinds.includes('endpoint'));
  assert.ok(kinds.includes('method'));

  const endpoints = findEndpoints(graph, { method: 'GET', path: '/system/user/list' });
  assert.ok(endpoints.items[0].frontendCallers.some((caller) => (caller.viaFunctions ?? []).some((fn) => fn.id === listUser.id)));
});

test('indexes generic http.request wrappers and two-level API member calls', async (t) => {
  const backend = path.join(TMP, 'member-backend');
  const frontend = path.join(TMP, 'member-frontend');
  await mkdir(backend, { recursive: true });
  await mkdir(frontend, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(backend, 'src/main/java/com/demo/UserController.java', `package com.demo;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/system/user")
public class UserController {
    @GetMapping("/list") public Object list() { return null; }
}
`);
  await write(frontend, 'src/api/index.ts', `import http from '@/utils/http'
class UserApi {
  listUser(query: any) {
    return http.request<PageResult>({ url: '/system/user/list', method: 'get', params: query })
  }
}
class Api {
  user = new UserApi()
}
export const api = new Api()
`);
  await write(frontend, 'src/views/UserList.vue', `<template><div /></template>
<script>
import { api } from '@/api'
export default {
  methods: {
    load() { return api.user.listUser({}) }
  }
}
</script>
`);
  const java = await indexJava({ backendRoot: backend });
  const web = await indexWeb({ frontendRoot: frontend, backendGraph: { nodes: java.nodes, edges: java.edges } });
  assert.ok(web.stats.apiCalls >= 1, JSON.stringify(web.stats));
  const graph = assembleGraph([...java.nodes, ...web.nodes], [...java.edges, ...web.edges], {
    roots: { backendRoot: backend, frontendRoot: frontend },
  });
  const load = graph.nodes.find((node) => node.kind === 'function' && node.name.endsWith('UserList.vue#load'));
  const listUser = graph.nodes.find((node) => node.kind === 'function' && node.name.endsWith('index.ts#listUser'));
  assert.ok(load && listUser, JSON.stringify(graph.nodes.filter((node) => node.kind === 'function').map((node) => node.name)));
  assert.ok(graph.edges.some((edge) => edge.from === load.id && edge.to === listUser.id && edge.reason === 'member-chain'));
  assert.ok(graph.edges.some((edge) => edge.from === listUser.id && edge.to.startsWith('api-call:') && edge.reason === 'contains-request'));
  const endpoints = findEndpoints(graph, { method: 'GET', path: '/system/user/list' });
  assert.equal(endpoints.count, 1);
  const traced = traceSymbol(graph, { symbol: 'load' });
  const item = traced.items.find((entry) => entry.node.id === load.id);
  assert.ok(item?.forward.some((step) => step.node.kind === 'endpoint'));
});

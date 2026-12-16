import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildStaticGraph, ensureGraphForDiagnosis, loadWorkspaceGraph } from '../../src/graph/build.mjs';
import { describeGraph, graphFilePath, graphKey, graphStaleInfo, loadGraph, saveGraph } from '../../src/graph/store.mjs';
import { assembleGraph } from '../../src/graph/schema.mjs';
import { createTools, toolSpecs } from '../../src/tools/index.mjs';
import { findEndpoints } from '../../src/graph/query.mjs';
import { loadOverlay, overlayFilePath, saveOverlay } from '../../src/graph/overlay.mjs';
import { tempDir } from './tmp.mjs';

const TMP = tempDir('graph-store-tools-test');

async function write(root, relative, text) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, 'utf8');
}

async function fixture() {
  const backend = path.join(TMP, 'backend');
  const frontend = path.join(TMP, 'frontend');
  await write(backend, 'src/main/java/com/demo/UserController.java', `package com.demo;
import com.demo.service.UserService;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/system/user")
public class UserController {
    private final UserService userService;
    public UserController(UserService userService) { this.userService = userService; }
    @GetMapping("/list") public Object list() { return userService.list("x"); }
}
`);
  await write(backend, 'src/main/java/com/demo/service/UserService.java', `package com.demo.service;
public interface UserService { Object list(String name); }
`);
  await write(backend, 'src/main/java/com/demo/service/UserServiceImpl.java', `package com.demo.service;
import com.demo.mapper.UserMapper;
import org.springframework.stereotype.Service;
@Service
public class UserServiceImpl implements UserService {
    private final UserMapper userMapper;
    public UserServiceImpl(UserMapper userMapper) { this.userMapper = userMapper; }
    public Object list(String name) { return userMapper.selectUserList(name); }
}
`);
  await write(backend, 'src/main/java/com/demo/mapper/UserMapper.java', `package com.demo.mapper;
public interface UserMapper { Object selectUserList(String name); }
`);
  await write(backend, 'src/main/resources/mapper/UserMapper.xml', `<mapper namespace="com.demo.mapper.UserMapper">
  <select id="selectUserList">select id from sys_user</select>
</mapper>
`);
  await write(frontend, 'src/api/user.js', `export function listUser() { return axios.get('/system/user/list') }\n`);
  return { backend, frontend };
}

test('ensureGraphForDiagnosis builds once then reuses, and stores under the graph key', async (t) => {
  const { backend, frontend } = await fixture();
  const graphsDir = path.join(TMP, 'graphs');
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const roots = { backendRoot: backend, frontendRoot: frontend };

  const built = await ensureGraphForDiagnosis({ graphsDir, roots });
  assert.equal(built.available, true);
  assert.equal(built.status, 'built');
  assert.ok(built.graph.summary.nodes > 0);
  const files = await readdir(graphsDir);
  assert.deepEqual(files, [`${graphKey(roots)}.json`]);

  const reused = await ensureGraphForDiagnosis({ graphsDir, roots });
  assert.equal(reused.status, 'reused');
  assert.equal(reused.graph.summary.nodes, built.graph.summary.nodes);

  const loaded = await loadWorkspaceGraph({ graphsDir, roots });
  assert.equal(loaded.available, true);
  assert.equal(loaded.status, 'reused');
  assert.equal(loaded.graph.nodes.length, built.graph.summary.nodes);

  const info = describeGraph(loaded);
  assert.equal(info.available, true);
  assert.equal(info.summary.nodes, built.graph.summary.nodes);
  assert.equal(info.graph, undefined);
  assert.equal(typeof info.path, 'string');assert.match(info.path, /\.json$/);
});

test('graphStaleInfo detects changed roots and newer source directories', async (t) => {
  const { backend, frontend } = await fixture();
  const graphsDir = path.join(TMP, 'graphs-stale');
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const roots = { backendRoot: backend, frontendRoot: frontend };
  const built = await ensureGraphForDiagnosis({ graphsDir, roots });

  const changedRoots = await graphStaleInfo(built.graph, { backendRoot: backend, frontendRoot: null });
  assert.equal(changedRoots.stale, true);
  assert.ok(changedRoots.reasons.includes('frontend-root-changed'));

  await new Promise((resolve) => setTimeout(resolve, 1100));
  await writeFile(path.join(backend, 'NewFile.java'), 'class NewFile {}', 'utf8');
  const dirStat = await stat(backend);
  assert.ok(dirStat.mtimeMs > Date.parse(built.graph.generatedAt) + 1000);
  const touched = await graphStaleInfo(built.graph, roots);
  assert.ok(touched.reasons.some((reason) => reason.endsWith('-root-modified')));
});

test('saveGraph rejects edges pointing at missing nodes', async () => {
  const graph = assembleGraph([], [], { roots: { backendRoot: TMP } });
  graph.nodes.push({ id: 'a', kind: 'class', name: 'A' });
  graph.edges.push({ from: 'a', to: 'missing', kind: 'calls', confidence: 'high', reason: 'static' });
  await assert.rejects(() => saveGraph(path.join(TMP, 'graphs-invalid'), graph), /missing node/);
});

test('exposes graph tools only when a graph is available and returns compact chains', async (t) => {
  const { backend, frontend } = await fixture();
  const graphsDir = path.join(TMP, 'graphs-tools');
  const runDir = path.join(TMP, 'run');
  await mkdir(runDir, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const roots = { backendRoot: backend, frontendRoot: frontend };
  const built = await ensureGraphForDiagnosis({ graphsDir, roots });

  const withoutGraph = toolSpecs({});
  assert.equal(withoutGraph.some((spec) => spec.name === 'find_endpoints'), false);

  const tools = createTools({
    scenario: {
      logfiles: [],
      parser: { preset: 'auto' },
      source: { root: backend },
      frontendSourceRoot: frontend,
      window: { beforeMs: 1000, afterMs: 1000 },
      dir: TMP,
    },
    anchor: Date.now(),
    runDir,
    logfiles: [],
    sourceRoot: backend,
    frontendSourceRoot: frontend,
    graph: built.graph,
    toolMode: 'readonly',
    window: { beforeMs: 1000, afterMs: 1000 },
  });
  assert.ok(tools.specs.some((spec) => spec.name === 'trace_symbol'));

  const endpoints = await tools.tools.find_endpoints({ method: 'GET', path: '/system/user/list' });
  assert.equal(endpoints.count, 1);
  assert.equal(endpoints.items[0].handler.name, 'com.demo.UserController#list');
  assert.ok(Array.isArray(endpoints.items[0].readPlan));

  const traced = await tools.tools.trace_symbol({ className: 'UserController', method: 'list' });
  assert.equal(traced.found, true);
  assert.ok(traced.items[0].forward.some((item) => traced.nodes[item.node.h].k === 'sql'));

  const sql = await tools.tools.find_sql({ table: 'sys_user' });
  assert.equal(sql.count, 1);

  const controller = built.graph.nodes.find((node) => node.kind === 'method' && node.name.includes('UserController#list'));
  const stackResult = await tools.tools.trace_symbol({
    stack: `java.lang.IllegalStateException: boom
	at com.demo.UserController.list(UserController.java:${controller.line})`,
  });
  assert.equal(stackResult.matched, 1);
  assert.equal(stackResult.frames[0].matchReason, 'stack-line');
  assert.ok(stackResult.frames[0].forward.some((item) => stackResult.nodes[item.node.h].k === 'sql'));

  const empty = await tools.tools.trace_symbol({});
  assert.equal(empty.error, true);
  assert.equal(empty.code, 'GRAPH_QUERY_REQUIRED');
});

test('a corrupt cache is rebuilt instead of blocking diagnosis', async (t) => {
  const { backend, frontend } = await fixture();
  const graphsDir = path.join(TMP, 'graphs-corrupt');
  const roots = { backendRoot: backend, frontendRoot: frontend };
  await mkdir(graphsDir, { recursive: true });
  await writeFile(path.join(graphsDir, `${graphKey(roots)}.json`), '{not json', 'utf8');
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const result = await ensureGraphForDiagnosis({ graphsDir, roots });
  assert.equal(result.available, true);
  assert.equal(result.status, 'built');
  const text = await readFile(path.join(graphsDir, `${graphKey(roots)}.json`), 'utf8');
  assert.match(text, /"nodes"/);
});

test('agent build keeps the static graph and applies only evidence-backed patches', async (t) => {
  const { backend, frontend } = await fixture();
  const graphsDir = path.join(TMP, 'graphs-agent');
  const roots = { backendRoot: backend, frontendRoot: frontend };
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const { buildGraphWithAgent } = await import('../../src/graph/agent-build.mjs');

  let patchResult = null;
  let rejectedResult = null;
  const agent = {
    id: 'fake-graph-agent',
    async diagnose({ tools }) {
      patchResult = await tools.tools.graph_upsert({
        nodes: [{
          id: 'java:com.demo.Extra',
          kind: 'class',
          name: 'com.demo.Extra',
          file: 'src/main/java/com/demo/Extra.java',
          line: 3,
        }],
        edges: [{
          from: 'java:com.demo.Extra',
          to: 'java:com.demo.UserController',
          kind: 'calls',
          confidence: 'high',
          reason: 'agent-evidence',
          file: 'src/main/java/com/demo/Extra.java',
          line: 4,
        }],
      });
      rejectedResult = await tools.tools.graph_upsert({
        edges: [{
          from: 'java:com.demo.Extra',
          to: 'java:com.demo.UserController',
          kind: 'calls',
          reason: 'agent-evidence',
        }],
      });
      return { conclusion: '补充了 1 个类节点', needsMoreInfo: [], usage: { numTurns: 2 } };
    },
  };

  const result = await buildGraphWithAgent({ graphsDir, roots, agent });
  assert.equal(result.available, true);
  assert.equal(result.agent.ok, true);
  assert.equal(patchResult.addedNodes, 1);
  assert.equal(patchResult.addedEdges, 1);
  assert.equal(rejectedResult.addedEdges, 0);
  assert.ok(rejectedResult.rejected.some((item) => item.reason === 'evidence-required'));
  assert.equal(result.graph.meta.agent.addedNodes, 1);

  const loaded = await loadGraph(graphsDir, roots);
  assert.equal(loaded.found, true);
  assert.ok(loaded.graph.nodes.some((node) => node.id === 'java:com.demo.Extra'));
  assert.equal(loaded.graph.meta.agent.conclusion, '补充了 1 个类节点');

  const overlayFile = overlayFilePath(graphsDir, roots);
  const overlay = await loadOverlay(graphsDir, roots);
  assert.equal(overlay.found, true, overlayFile);
  assert.ok(overlay.overlay.nodes.some((node) => node.id === 'java:com.demo.Extra'));
  assert.ok(overlay.overlay.edges.some((edge) => edge.from === 'java:com.demo.Extra'));

  const rebuilt = await buildStaticGraph({ graphsDir, roots });
  assert.equal(rebuilt.available, true);
  assert.ok(rebuilt.graph.nodes.some((node) => node.id === 'java:com.demo.Extra'));
  assert.ok(rebuilt.graph.edges.some((edge) => edge.from === 'java:com.demo.Extra'));
  assert.ok(rebuilt.graph.summary.agentNodes >= 1);
  assert.ok(rebuilt.graph.summary.agentEdges >= 1);
  assert.ok(rebuilt.graph.meta.overlay?.edges >= 1);
});

test('an empty source tree is reported as unavailable, not available', async (t) => {
  const backend = path.join(TMP, 'empty-backend');
  await mkdir(backend, { recursive: true });
  const graphsDir = path.join(TMP, 'graphs-empty');
  const roots = { backendRoot: backend, frontendRoot: null };
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const result = await ensureGraphForDiagnosis({ graphsDir, roots });
  assert.equal(result.available, false);
  assert.equal(result.status, 'empty');
  const loaded = await loadWorkspaceGraph({ graphsDir, roots });
  assert.equal(loaded.available, false);
});

test('stopping the agent keeps the static graph and reports cancellation', async (t) => {
  const { backend, frontend } = await fixture();
  const graphsDir = path.join(TMP, 'graphs-cancel-agent');
  const roots = { backendRoot: backend, frontendRoot: frontend };
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const { buildGraphWithAgent } = await import('../../src/graph/agent-build.mjs');
  const agent = {
    id: 'cancel-agent',
    async diagnose() {
      const error = new Error('已停止生成');
      error.code = 'AGENT_CANCELLED';
      throw error;
    },
  };
  const result = await buildGraphWithAgent({ graphsDir, roots, agent, shouldStop: () => false });
  assert.equal(result.cancelled, true);
  assert.equal(result.available, true);
  assert.equal(result.agent.cancelled, true);
  const loaded = await loadGraph(graphsDir, roots);
  assert.equal(loaded.found, true);
  assert.ok(loaded.graph.summary.nodes > 0);
});


test('detects nested source edits and auto-rebuilds a stale graph', async (t) => {
  const { backend, frontend } = await fixture();
  const graphsDir = path.join(TMP, 'graphs-rebuild');
  const roots = { backendRoot: backend, frontendRoot: frontend };
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const built = await ensureGraphForDiagnosis({ graphsDir, roots });
  assert.equal(built.status, 'built');

  const controller = 'src/main/java/com/demo/UserController.java';
  const file = path.join(backend, controller);
  const before = await readFile(file, 'utf8');
  await writeFile(file, before.replace(
    '    @GetMapping("/list") public Object list() { return userService.list("x"); }',
    '    @GetMapping("/list") public Object list() { return userService.list("x"); }\n    @GetMapping("/extra") public Object extra() { return null; }',
  ), 'utf8');
  await new Promise((resolve) => setTimeout(resolve, 20));

  const stale = await graphStaleInfo(built.graph, roots);
  assert.equal(stale.stale, true);
  assert.ok(stale.reasons.includes('backend-source-changed'), JSON.stringify(stale));
  assert.ok(stale.changedFiles.some((item) => item.includes('UserController.java')), JSON.stringify(stale.changedFiles));

  const rebuilt = await ensureGraphForDiagnosis({ graphsDir, roots });
  assert.equal(rebuilt.status, 'built');
  assert.equal(findEndpoints(rebuilt.graph, { method: 'GET', path: '/system/user/extra' }).count, 1);
  assert.match(rebuilt.note, /自动重建/);

  await new Promise((resolve) => setTimeout(resolve, 20));
  await write(backend, 'src/main/java/com/demo/NewController.java', `package com.demo;
import org.springframework.web.bind.annotation.*;
@RestController
public class NewController {
    @GetMapping("/new") public Object get() { return null; }
}
`);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const staleNewFile = await graphStaleInfo(rebuilt.graph, roots);
  assert.equal(staleNewFile.stale, true);
  const rebuiltAgain = await ensureGraphForDiagnosis({ graphsDir, roots });
  assert.equal(findEndpoints(rebuiltAgain.graph, { method: 'GET', path: '/new' }).count, 1);
});

test('migrates agent edges from a pre-overlay cache before static rebuild', async (t) => {
  const { backend, frontend } = await fixture();
  const graphsDir = path.join(TMP, 'graphs-migrate');
  const roots = { backendRoot: backend, frontendRoot: frontend };
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const built = await ensureGraphForDiagnosis({ graphsDir, roots });
  const legacyNode = {
    id: 'java:com.demo.LegacyAgentNode',
    kind: 'class',
    name: 'com.demo.LegacyAgentNode',
    file: 'src/main/java/com/demo/LegacyAgentNode.java',
    line: 1,
    meta: { origin: 'agent' },
  };
  built.graph.nodes.push(legacyNode);
  built.graph.edges.push({
    from: legacyNode.id,
    to: 'java:com.demo.UserController',
    kind: 'calls',
    confidence: 'high',
    reason: 'agent-evidence',
    file: legacyNode.file,
    line: 1,
    meta: { origin: 'agent' },
  });
  built.graph.meta.agent = { at: new Date().toISOString(), addedNodes: 1, addedEdges: 1 };
  // Simulate a pre-overlay cache from an older schema version. saveGraph()
  // would reject version 1, so write the legacy file directly.
  const legacyGraph = { ...built.graph, version: 1 };
  await writeFile(graphFilePath(graphsDir, roots), JSON.stringify(legacyGraph), 'utf8');
  await rm(overlayFilePath(graphsDir, roots), { force: true });

  const rebuilt = await buildStaticGraph({ graphsDir, roots });
  assert.ok(rebuilt.graph.nodes.some((node) => node.id === legacyNode.id));
  assert.ok(rebuilt.graph.edges.some((edge) => edge.from === legacyNode.id));
  const overlay = await loadOverlay(graphsDir, roots);
  assert.equal(overlay.found, true);
  assert.ok(overlay.overlay.nodes.some((node) => node.id === legacyNode.id));
});


test('line-shifted legacy nodes are not migrated as agent increments', async (t) => {
  const { backend, frontend } = await fixture();
  const graphsDir = path.join(TMP, 'graphs-lines');
  const roots = { backendRoot: backend, frontendRoot: frontend };
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const built = await ensureGraphForDiagnosis({ graphsDir, roots });
  const legacyMethod = built.graph.nodes.find((node) => node.kind === 'method' && node.name.endsWith('UserController#list'));
  const oldId = legacyMethod.id;
  const shiftedId = oldId.replace(/@L\d+$/, '@L9999');
  for (const node of built.graph.nodes) if (node.id === oldId) node.id = shiftedId;
  for (const edge of built.graph.edges) {
    if (edge.from === oldId) edge.from = shiftedId;
    if (edge.to === oldId) edge.to = shiftedId;
  }
  const agentNode = {
    id: 'java:com.demo.RealAgentNode',
    kind: 'class',
    name: 'com.demo.RealAgentNode',
    file: 'src/main/java/com/demo/RealAgentNode.java',
    line: 1,
    meta: { origin: 'agent' },
  };
  built.graph.nodes.push(agentNode);
  built.graph.edges.push({
    from: agentNode.id,
    to: 'java:com.demo.UserController',
    kind: 'calls',
    confidence: 'high',
    reason: 'agent-evidence',
    file: agentNode.file,
    line: 1,
    meta: { origin: 'agent' },
  });
  built.graph.meta.agent = { at: new Date().toISOString(), addedNodes: 1, addedEdges: 1 };
  await writeFile(graphFilePath(graphsDir, roots), JSON.stringify({ ...built.graph, version: 1 }), 'utf8');
  await rm(overlayFilePath(graphsDir, roots), { force: true });

  const rebuilt = await buildStaticGraph({ graphsDir, roots });
  const sameName = rebuilt.graph.nodes.filter((node) => node.kind === 'method' && node.name.endsWith('UserController#list'));
  assert.equal(sameName.length, 1, JSON.stringify(sameName.map((node) => node.id)));
  assert.ok(rebuilt.graph.nodes.some((node) => node.id === agentNode.id));
  const overlay = await loadOverlay(graphsDir, roots);
  assert.ok(overlay.overlay.nodes.some((node) => node.id === agentNode.id));
  assert.ok(!overlay.overlay.nodes.some((node) => node.id === shiftedId));
  assert.ok(!overlay.overlay.nodes.some((node) => node.name.endsWith('UserController#list')));
});

test('overlay merge deduplicates static nodes by identity and prunes the overlay', async (t) => {
  const { backend, frontend } = await fixture();
  const graphsDir = path.join(TMP, 'graphs-overlay-dedupe');
  const roots = { backendRoot: backend, frontendRoot: frontend };
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const built = await ensureGraphForDiagnosis({ graphsDir, roots });
  const method = built.graph.nodes.find((node) => node.kind === 'method' && node.name.endsWith('UserController#list'));
  const duplicate = {
    ...method,
    id: method.id.replace(/@L\d+$/, '@L8888'),
    line: 8888,
    meta: { ...(method.meta ?? {}), origin: 'agent' },
  };
  await saveOverlay(graphsDir, roots, {
    nodes: [duplicate],
    edges: [{
      from: duplicate.id,
      to: 'java:com.demo.Userservice',
      kind: 'calls',
      confidence: 'high',
      reason: 'agent-evidence',
      file: duplicate.file,
      line: 8888,
    }],
  });
  const rebuilt = await buildStaticGraph({ graphsDir, roots });
  const sameName = rebuilt.graph.nodes.filter((node) => node.kind === 'method' && node.name.endsWith('UserController#list'));
  assert.equal(sameName.length, 1, JSON.stringify(sameName.map((node) => node.id)));
  const overlay = await loadOverlay(graphsDir, roots);
  assert.equal(overlay.overlay.nodes.length, 0);
  assert.equal(overlay.overlay.edges.length, 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { indexJava } from '../../src/graph/java-index.mjs';
import { assembleGraph, isUsableGraph, summarizeGraph } from '../../src/graph/schema.mjs';
import { findEndpoints, findEntries, traceSymbol } from '../../src/graph/query.mjs';
import { toolSpecs } from '../../src/tools/index.mjs';
import { tempDir } from './tmp.mjs';

const TMP = tempDir('graph-entry-test');

async function write(root, relative, text) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, 'utf8');
}

test('turns Dubbo provider methods into generic entries without HTTP endpoints', async (t) => {
  const backend = path.join(TMP, 'dubbo-annotation');
  await mkdir(backend, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(backend, 'src/main/java/com/demo/UserService.java', `package com.demo;
public interface UserService { Object list(String name); }
`);
  await write(backend, 'src/main/java/com/demo/UserServiceImpl.java', `package com.demo;
import org.apache.dubbo.config.annotation.DubboService;
@DubboService
public class UserServiceImpl implements UserService {
    public Object list(String name) { return name; }
}
`);
  const result = await indexJava({ backendRoot: backend });
  const graph = assembleGraph(result.nodes, result.edges, { roots: { backendRoot: backend } });
  const summary = summarizeGraph(graph);
  assert.equal(summary.endpoints, 0);
  assert.equal(summary.rpcEntries, 1);
  assert.equal(summary.entries, 1);
  assert.equal(isUsableGraph(graph), true);
  const entry = graph.nodes.find((node) => node.kind === 'entry');
  assert.ok(entry);
  assert.equal(entry.meta.protocol, 'dubbo');
  assert.equal(entry.meta.service, 'com.demo.UserService');
  assert.equal(entry.meta.operation, 'list');
  assert.ok(graph.edges.some((edge) => edge.from === entry.id && edge.kind === 'handled-by'));

  assert.equal(findEndpoints(graph, { path: '/x' }).count, 0);
  const entries = findEntries(graph, { protocol: 'dubbo', target: 'UserService#list' });
  assert.equal(entries.count, 1);
  assert.equal(entries.items[0].handler.name, 'com.demo.UserServiceImpl#list');

  const traced = traceSymbol(graph, { symbol: 'dubbo' });
  assert.equal(traced.found, true);

  const specs = toolSpecs({ graph });
  assert.equal(specs.some((spec) => spec.name === 'find_endpoints'), false);
  assert.equal(specs.some((spec) => spec.name === 'find_entries'), true);
  assert.equal(specs.some((spec) => spec.name === 'trace_symbol'), true);
  assert.equal(specs.some((spec) => spec.name === 'find_sql'), false);
});

test('reads dubbo:service XML providers as entries', async (t) => {
  const backend = path.join(TMP, 'dubbo-xml');
  await mkdir(backend, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(backend, 'src/main/java/com/demo/UserService.java', `package com.demo;
public interface UserService { Object list(String name); }
`);
  await write(backend, 'src/main/resources/dubbo.xml', `<beans>
  <dubbo:service interface="com.demo.UserService" ref="userService" />
</beans>
`);
  const result = await indexJava({ backendRoot: backend });
  const graph = assembleGraph(result.nodes, result.edges, { roots: { backendRoot: backend } });
  assert.equal(summarizeGraph(graph).rpcEntries, 1);
  const entries = findEntries(graph, { protocol: 'dubbo', target: 'com.demo.UserService#list' });
  assert.equal(entries.count, 1);
  assert.equal(entries.items[0].handler.name, 'com.demo.UserService#list');
});

test('indexes JAX-RS @Path on a Dubbo REST provider interface', async (t) => {
  const backend = path.join(TMP, 'dubbo-rest');
  await mkdir(backend, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(backend, 'src/main/java/com/demo/UserApi.java', `package com.demo;
import javax.ws.rs.*;
public interface UserApi {
    @GET
    @Path("/{id}")
    Object get(@PathParam("id") Long id);
}
`);
  await write(backend, 'src/main/java/com/demo/UserResource.java', `package com.demo;
import org.apache.dubbo.config.annotation.DubboService;
import javax.ws.rs.Path;
@DubboService(protocol = "rest")
@Path("/api/users")
public class UserResource implements UserApi {
    public Object get(Long id) { return id; }
}
`);
  const result = await indexJava({ backendRoot: backend });
  const graph = assembleGraph(result.nodes, result.edges, { roots: { backendRoot: backend } });
  const summary = summarizeGraph(graph);
  assert.equal(summary.endpoints, 1);
  assert.equal(summary.rpcEntries, 0);
  const endpoint = graph.nodes.find((node) => node.kind === 'endpoint');
  assert.equal(endpoint.meta.path, '/api/users/:param');
  assert.equal(endpoint.meta.transport, 'dubbo-rest');

  const byGateway = findEndpoints(graph, { method: 'GET', path: '/gateway/api/users/42' });
  assert.equal(byGateway.count, 1);
  const entries = findEntries(graph, { path: '/gateway/api/users/42' });
  assert.equal(entries.count, 1);
  assert.equal(entries.skippedNoPath ?? 0, 0);
});

test('path on pure RPC entries is reported as ignored instead of returning unrelated rows', async (t) => {
  const backend = path.join(TMP, 'dubbo-rpc-path');
  await mkdir(backend, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(backend, 'src/main/java/com/demo/UserService.java', `package com.demo;
public interface UserService { Object list(String name); }
`);
  await write(backend, 'src/main/java/com/demo/UserServiceImpl.java', `package com.demo;
import org.apache.dubbo.config.annotation.DubboService;
@DubboService
public class UserServiceImpl implements UserService {
    public Object list(String name) { return name; }
}
`);
  const result = await indexJava({ backendRoot: backend });
  const graph = assembleGraph(result.nodes, result.edges, { roots: { backendRoot: backend } });
  const entries = findEntries(graph, { path: '/gateway/unknown' });
  assert.equal(entries.count, 0);
  assert.ok(entries.skippedNoPath >= 1);
  assert.match(entries.warning, /path 只对 HTTP\/REST 入口有效/);
});

test('legacy Dubbo @Service import wins over Spring @Service', async (t) => {
  const backend = path.join(TMP, 'dubbo-legacy');
  await mkdir(backend, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(backend, 'src/main/java/com/demo/UserService.java', `package com.demo;
public interface UserService { Object list(String name); }
`);
  await write(backend, 'src/main/java/com/demo/UserServiceImpl.java', `package com.demo;
import com.alibaba.dubbo.config.annotation.Service;
@Service
public class UserServiceImpl implements UserService {
    public Object list(String name) { return name; }
}
`);
  const result = await indexJava({ backendRoot: backend });
  const graph = assembleGraph(result.nodes, result.edges, { roots: { backendRoot: backend } });
  assert.equal(summarizeGraph(graph).rpcEntries, 1);
});

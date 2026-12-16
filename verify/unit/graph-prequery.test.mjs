import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { indexJava } from '../../src/graph/java-index.mjs';
import { assembleGraph } from '../../src/graph/schema.mjs';
import { buildGraphPrequery } from '../../src/graph/pre-query.mjs';
import { tempDir } from './tmp.mjs';

const TMP = tempDir('graph-prequery-test');

async function write(root, relative, text) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, 'utf8');
}

async function fixture() {
  await rm(TMP, { recursive: true, force: true });
  const backend = path.join(TMP, 'backend');
  await write(backend, 'com/demo/service/UserService.java', `package com.demo.service;
public interface UserService { Object list(String name); }
`);
  await write(backend, 'com/demo/service/impl/UserServiceImpl.java', `package com.demo.service.impl;
import com.demo.mapper.UserMapper;
import com.demo.service.UserService;
import org.springframework.stereotype.Service;
@Service
public class UserServiceImpl implements UserService {
  private final UserMapper userMapper;
  public UserServiceImpl(UserMapper userMapper) { this.userMapper = userMapper; }
  public Object list(String name) { return userMapper.selectUserList(name); }
}
`);
  await write(backend, 'com/demo/mapper/UserMapper.java', `package com.demo.mapper;
public interface UserMapper { Object selectUserList(String name); }
`);
  await write(backend, 'com/demo/controller/UserController.java', `package com.demo.controller;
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
  await write(backend, 'mapper/UserMapper.xml', `<mapper namespace="com.demo.mapper.UserMapper">
  <select id="selectUserList">select id from sys_user</select>
</mapper>
`);
  const result = await indexJava({ backendRoot: backend });
  return assembleGraph(result.nodes, result.edges, { roots: { backendRoot: backend } });
}

test('pre-query injects a compact request chain only on high-confidence entry matches', async (t) => {
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const graph = await fixture();
  const hit = buildGraphPrequery(graph, {
    request: { method: 'GET', url: 'http://127.0.0.1:8080/system/user/list' },
  });
  assert.equal(hit.performed, true);
  assert.equal(hit.source, 'request');
  assert.equal(hit.confidence, 'high');
  assert.match(hit.summary, /GET \/system\/user\/list/);
  assert.ok(hit.chain.some((step) => step.kind === 'table'));
  assert.ok(hit.chain.length <= 8);

  const miss = buildGraphPrequery(graph, {
    request: { method: 'GET', url: 'http://127.0.0.1:8080/unknown/path' },
  });
  assert.equal(miss.performed, false);
  assert.equal(miss.reason, 'no-high-confidence-entry');
});

test('pre-query maps a Java stack line before the agent starts', async (t) => {
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const graph = await fixture();
  const method = graph.nodes.find((node) => node.kind === 'method' && node.name.includes('UserController#list'));
  assert.ok(method);
  const stack = `java.lang.IllegalStateException: boom
	at com.demo.UserController.list(UserController.java:${method.line})`;
  const result = buildGraphPrequery(graph, { stacks: [stack] });
  assert.equal(result.performed, true);
  assert.equal(result.source, 'stack');
  assert.equal(result.entry.method, 'list');
  assert.ok(result.chain.some((step) => step.kind === 'sql' || step.kind === 'table'));
});

test('pre-query reuses element graph candidates and stays explicit on misses', () => {
  const element = {
    source: { file: 'src/views/User.vue' },
    framework: { componentName: 'User' },
    apiCandidates: [{
      url: '/system/user/list',
      method: 'GET',
      confidence: 'high',
      componentFunction: { name: 'load', file: 'src/views/User.vue', line: 4 },
      apiMethod: { name: 'listUser', file: 'src/api/user.js', line: 2 },
      endpoint: {
        method: 'GET',
        path: '/system/user/list',
        handler: { name: 'com.demo.UserController#list', file: 'UserController.java', line: 6 },
      },
    }],
    backendCandidates: [{ file: 'UserController.java', handler: 'UserController#list', matches: ['/system/user/list'] }],
  };
  const hit = buildGraphPrequery({}, { element });
  assert.equal(hit.performed, true);
  assert.equal(hit.source, 'element');
  assert.ok(hit.summary.includes('load'));
  assert.ok(hit.summary.includes('UserController#list'));

  const miss = buildGraphPrequery({}, { element: { unresolvedReceivers: [{ receiver: 'x' }] } });
  assert.equal(miss.performed, false);
  assert.equal(miss.reason, 'no-graph-candidate');
  assert.equal(miss.unresolvedReceivers.length, 1);
});

test('allows a single path-suffix candidate but refuses ambiguous suffixes', async (t) => {
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const graph = await fixture();
  const suffix = buildGraphPrequery(graph, {
    request: { method: 'GET', url: 'http://127.0.0.1:8080/prod-api/system/user/list' },
  });
  assert.equal(suffix.performed, true);
  assert.equal(suffix.source, 'request');
  assert.equal(suffix.query.match, 'path-suffix');
  assert.equal(suffix.confidence, 'medium');
  assert.match(suffix.summary, /\/system\/user\/list/);

  const ambiguousGraph = assembleGraph([
    { id: 'http:GET /list', kind: 'endpoint', name: 'GET /list', meta: { http: 'GET', path: '/list' } },
    { id: 'http:GET /user/list', kind: 'endpoint', name: 'GET /user/list', meta: { http: 'GET', path: '/user/list' } },
    { id: 'http:GET /system/user/list', kind: 'endpoint', name: 'GET /system/user/list', meta: { http: 'GET', path: '/system/user/list' } },
  ], [], {});
  const ambiguous = buildGraphPrequery(ambiguousGraph, {
    request: { method: 'GET', url: 'http://127.0.0.1:8080/gateway/user/list' },
  });
  assert.equal(ambiguous.performed, false);
  assert.equal(ambiguous.reason, 'no-high-confidence-entry');
  assert.equal(ambiguous.attempts.find((item) => item.source === 'request')?.count, 2);
  assert.equal(ambiguous.attempts.find((item) => item.source === 'request')?.selected, null);

  const exact = buildGraphPrequery(ambiguousGraph, {
    request: { method: 'GET', url: 'http://127.0.0.1:8080/system/user/list' },
  });
  assert.equal(exact.performed, true);
  assert.equal(exact.query.match, 'exact-path');
  assert.equal(exact.confidence, 'high');
});

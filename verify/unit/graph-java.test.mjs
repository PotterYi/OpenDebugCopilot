import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { indexJava } from '../../src/graph/java-index.mjs';
import { assembleGraph } from '../../src/graph/schema.mjs';
import { findEndpoints, findSql, traceSymbol } from '../../src/graph/query.mjs';
import { tempDir } from './tmp.mjs';

const TMP = tempDir('graph-java-test');

async function write(root, relative, text) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, 'utf8');
}

test('indexes Spring MVC endpoints through service interface to MyBatis SQL', async (t) => {
  const backend = path.join(TMP, 'backend');
  await mkdir(backend, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });

  await write(backend, 'src/main/java/com/demo/service/UserService.java', `package com.demo.service;

public interface UserService {
    Object list(String name);
}
`);
  await write(backend, 'src/main/java/com/demo/service/impl/UserServiceImpl.java', `package com.demo.service.impl;

import com.demo.mapper.UserMapper;
import com.demo.service.UserService;
import org.springframework.stereotype.Service;

@Service
public class UserServiceImpl implements UserService {
    private final UserMapper userMapper;

    public UserServiceImpl(UserMapper userMapper) {
        this.userMapper = userMapper;
    }

    public Object list(String name) {
        return userMapper.selectUserList(name);
    }
}
`);
  await write(backend, 'src/main/java/com/demo/mapper/UserMapper.java', `package com.demo.mapper;

import java.util.List;

public interface UserMapper {
    List<Object> selectUserList(String name);
}
`);
  await write(backend, 'src/main/java/com/demo/controller/UserController.java', `package com.demo.controller;

import com.demo.service.UserService;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/system/user")
public class UserController {
    private final UserService userService;

    public UserController(UserService userService) {
        this.userService = userService;
    }

    @GetMapping("/list")
    public Object list(@RequestParam String name) {
        return userService.list(name);
    }

    @PostMapping(value = {"/add", "/create"})
    public Object add(@RequestBody Object body) {
        return userService.list("x");
    }
}
`);
  await write(backend, 'src/main/resources/mapper/UserMapper.xml', `<?xml version="1.0" encoding="UTF-8"?>
<mapper namespace="com.demo.mapper.UserMapper">
  <select id="selectUserList" resultType="map">
    select u.id, u.name from sys_user u
    <where><if test="name != null">and u.name like #{name}</if></where>
  </select>
</mapper>
`);

  const result = await indexJava({ backendRoot: backend });
  assert.equal(result.stats.endpoints, 3);
  assert.equal(result.stats.xmlStatements, 1);
  const graph = assembleGraph(result.nodes, result.edges, {
    roots: { backendRoot: backend, frontendRoot: null },
  });

  const endpoints = findEndpoints(graph, { method: 'GET', path: '/system/user/list' });
  assert.equal(endpoints.count, 1);
  assert.equal(endpoints.items[0].controller, 'com.demo.controller.UserController');
  const kinds = endpoints.items[0].chain.map((item) => item.node.kind);
  assert.deepEqual(kinds, ['method', 'method', 'method', 'sql', 'table']);
  assert.ok(endpoints.items[0].chain.some((item) => item.edge.kind === 'implements'));
  const readPlan = endpoints.items[0].readPlan;
  assert.deepEqual(readPlan.map((item) => item.role), ['controller', 'service', 'service', 'mapper', 'sql']);
  assert.deepEqual(readPlan.map((item) => item.order), [1, 2, 3, 4, 5]);
  assert.ok(readPlan[0].file.endsWith('UserController.java'));
  assert.ok(readPlan[0].startLine > 0);
  assert.ok(readPlan[0].endLine >= readPlan[0].startLine);
  assert.equal(endpoints.items[0].handler.startLine, readPlan[0].startLine);
  const sqlPlan = readPlan.find((item) => item.role === 'sql');
  assert.ok(sqlPlan.file.endsWith('UserMapper.xml'));
  assert.ok(sqlPlan.startLine > 0);
  assert.ok(sqlPlan.endLine === null || sqlPlan.endLine >= sqlPlan.startLine);
  assert.ok(sqlPlan.statementId);

  const traced = traceSymbol(graph, { className: 'UserController', method: 'list' });
  assert.equal(traced.found, true);
  assert.equal(traced.items.length, 1);
  assert.ok(traced.items[0].tables.some((item) => item.name === 'sys_user'));
  assert.ok(traced.items[0].readPlan.some((item) => item.role === 'controller'));
  assert.ok(traced.items[0].readPlan.some((item) => item.role === 'sql' || item.role === 'mapper'));

  const sql = findSql(graph, { table: 'sys_user' });
  assert.equal(sql.count, 1);
  assert.equal(sql.items[0].mapperMethod.name, 'com.demo.mapper.UserMapper#selectUserList');
  assert.equal(sql.items[0].statementType, 'select');
});

test('does not guess when a receiver type is ambiguous', async (t) => {
  const backend = path.join(TMP, 'ambiguous');
  await mkdir(backend, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });

  await write(backend, 'src/main/java/com/demo/a/UserService.java', `package com.demo.a;
public class UserService { public Object list() { return null; } }
`);
  await write(backend, 'src/main/java/com/demo/b/UserService.java', `package com.demo.b;
public class UserService { public Object list() { return null; } }
`);
  await write(backend, 'src/main/java/com/demo/controller/C.java', `package com.demo.controller;
import org.springframework.web.bind.annotation.*;
@RestController
public class C {
    private final UserService userService = null;
    @GetMapping("/x")
    public Object list() { return userService.list(); }
}
`);
  const result = await indexJava({ backendRoot: backend });
  assert.equal(result.stats.endpoints, 1);
  assert.equal(result.edges.filter((edge) => edge.kind === 'calls' && edge.reason === 'typed-call').length, 0);
});

test('resolves overloads, inherited/super calls and maps stack frames', async (t) => {
  const backend = path.join(TMP, 'p1');
  await mkdir(backend, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(backend, 'src/main/java/com/demo/Demo.java', `package com.demo;

import org.springframework.stereotype.Service;
import org.springframework.web.bind.annotation.*;

class BaseService {
    public void save(String value) { }
}

interface Marker { }

@Service
class UserService extends BaseService implements Marker {
    public Object list() { return null; }
    public Object list(String name) { return name; }
    public Object foo(String value) { return value; }
    public Object foo(Integer value) { return value; }
    public void run() { super.save("x"); }
}

@RestController
@RequestMapping("/u")
class UserController {
    private final UserService userService = null;

    @GetMapping("/a")
    public Object a() {
        return userService.list("name");
    }

    @GetMapping("/b")
    public Object b() {
        boolean flag = true;
        userService.run();
        userService.foo(flag);
        return userService.list();
    }
}
`);

  const result = await indexJava({ backendRoot: backend });
  const graph = assembleGraph(result.nodes, result.edges, { roots: { backendRoot: backend } });
  const calls = result.edges.filter((edge) => edge.kind === 'calls');
  const methodA = result.nodes.find((node) => node.kind === 'method' && node.name.endsWith('UserController#a'));
  const methodB = result.nodes.find((node) => node.kind === 'method' && node.name.endsWith('UserController#b'));
  assert.ok(methodA && methodB);
  const fromA = calls.find((edge) => edge.from === methodA.id);
  assert.ok(fromA, JSON.stringify(calls.map((edge) => edge.from)));
  assert.match(fromA.to, /#list@L\d+$/);
  assert.equal(fromA.reason, 'typed-call');
  const listString = result.nodes.find((node) => node.id === fromA.to);
  assert.match(listString.meta.signature, /list\(String\)/);

  const methodRun = result.nodes.find((node) => node.kind === 'method' && node.name.endsWith('UserService#run'));
  assert.ok(methodRun);
  assert.ok(result.nodes.some((node) => node.kind === 'class' && node.name === 'com.demo.BaseService'));
  const fromRun = calls.filter((edge) => edge.from === methodRun.id);
  assert.ok(fromRun.some((edge) => edge.to.includes('BaseService#save') && edge.reason === 'super-call'));
  const fromB = calls.filter((edge) => edge.from === methodB.id);
  assert.ok(fromB.some((edge) => edge.to === 'java:com.demo.UserService' && edge.reason === 'overload-ambiguous'));
  assert.ok(fromB.some((edge) => edge.to.includes('#list@') && edge.reason === 'typed-call'));

  const stack = `java.lang.IllegalStateException: boom
	at com.demo.UserController.a(Demo.java:${methodA.meta?.startLine ?? methodA.line})`;
  const traced = traceSymbol(graph, { stack });
  assert.equal(traced.found, true);
  assert.equal(traced.matched, 1);
  assert.equal(traced.frames[0].matchReason, 'stack-line', JSON.stringify({ meta: methodA.meta, frame: traced.frames[0] }));
  assert.match(traced.frames[0].node.name, /UserController#a/);
  assert.ok(traced.frames[0].forward.some((item) => item.node.kind === 'method' && item.node.name.includes('UserService#list')));
  assert.ok(traced.frames[0].endpoints.some((item) => item.name === 'GET /u/a'));
});

test('parses mapper methods whose parameters have @Param annotations', async (t) => {
  const backend = path.join(TMP, 'param');
  await mkdir(backend, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(backend, 'src/main/java/com/demo/mapper/UserMapper.java', `package com.demo.mapper;
import org.apache.ibatis.annotations.Param;
public interface UserMapper {
    Object findUser(@Param("userId") Long userId, @Param("name") String name);
}
`);
  await write(backend, 'src/main/resources/mapper/UserMapper.xml', `<mapper namespace="com.demo.mapper.UserMapper">
  <select id="findUser">select id from sys_user where id = #{userId}</select>
</mapper>
`);
  const result = await indexJava({ backendRoot: backend });
  const graph = assembleGraph(result.nodes, result.edges, { roots: { backendRoot: backend } });
  const method = graph.nodes.find((node) => node.kind === 'method' && node.name.includes('UserMapper#findUser'));
  assert.ok(method);
  assert.deepEqual(method.meta.paramTypes, ['Long', 'String']);
  const sql = findSql(graph, { mapper: 'UserMapper', statement: 'findUser' });
  assert.equal(sql.count, 1);
  assert.equal(sql.items[0].mapperMethod.id, method.id);
  assert.ok(graph.edges.some((edge) => edge.from === method.id && edge.kind === 'sql-of'));
});

test('cooperative cancellation stops indexing', async (t) => {
  const backend = path.join(TMP, 'cancel');
  await mkdir(backend, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(backend, 'src/main/java/com/demo/A.java', 'package com.demo; class A { }\n');
  await assert.rejects(
    () => indexJava({ backendRoot: backend, shouldStop: () => true }),
    (error) => error?.code === 'GRAPH_BUILD_CANCELLED',
  );
});

test('links BaseMapper inherited methods and @TableName to tables', async (t) => {
  const backend = path.join(TMP, 'base-mapper');
  await mkdir(backend, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(backend, 'src/main/java/com/demo/domain/SysUser.java', `package com.demo.domain;
import com.baomidou.mybatisplus.annotation.TableName;
@TableName("sys_user")
public class SysUser { private Long id; }
`);
  await write(backend, 'src/main/java/com/demo/mapper/UserMapper.java', `package com.demo.mapper;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.demo.domain.SysUser;
public interface UserMapper extends BaseMapper<SysUser> { }
`);
  await write(backend, 'src/main/java/com/demo/service/UserServiceImpl.java', `package com.demo.service;
import com.demo.mapper.UserMapper;
import org.springframework.stereotype.Service;
@Service
public class UserServiceImpl {
    private final UserMapper userMapper;
    public UserServiceImpl(UserMapper userMapper) { this.userMapper = userMapper; }
    public Object page() { return userMapper.selectPage(null, null); }
}
`);
  const result = await indexJava({ backendRoot: backend });
  const graph = assembleGraph(result.nodes, result.edges, { roots: { backendRoot: backend } });
  const selectPage = graph.nodes.find((node) => node.kind === 'method' && node.name.includes('UserMapper#selectPage'));
  assert.ok(selectPage, JSON.stringify(graph.nodes.filter((node) => node.kind === 'method').map((node) => node.name)));
  assert.equal(selectPage.meta.inheritedFrom, 'BaseMapper');
  assert.equal(selectPage.meta.table, 'sys_user');
  assert.ok(graph.edges.some((edge) => edge.from === selectPage.id && edge.to === 'table:sys_user' && edge.kind === 'reads'));
  assert.ok(graph.nodes.some((node) => node.kind === 'table' && node.name === 'sys_user'));
  const serviceMethod = graph.nodes.find((node) => node.kind === 'method' && node.name.endsWith('UserServiceImpl#page'));
  assert.ok(graph.edges.some((edge) => edge.from === serviceMethod.id && edge.to === selectPage.id && edge.kind === 'calls'));
  const traced = traceSymbol(graph, { className: 'UserServiceImpl', method: 'page' });
  assert.ok(traced.items[0].forward.some((item) => item.node.kind === 'table' && item.node.name === 'sys_user'));
});

test('resolves mapper fields declared in a generic superclass with concrete type args', async (t) => {
  const backend = path.join(TMP, 'generic-manager');
  await mkdir(backend, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(backend, 'src/main/java/com/demo/domain/SysUser.java', `package com.demo.domain;
import com.baomidou.mybatisplus.annotation.TableName;
@TableName("sys_user")
public class SysUser { private Long id; }
`);
  await write(backend, 'src/main/java/com/demo/mapper/UserMapper.java', `package com.demo.mapper;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.demo.domain.SysUser;
public interface UserMapper extends BaseMapper<SysUser> { }
`);
  await write(backend, 'src/main/java/com/demo/manager/BaseManagerImpl.java', `package com.demo.manager;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
public class BaseManagerImpl<M extends BaseMapper<T>, T> {
    protected M mapper;
}
`);
  await write(backend, 'src/main/java/com/demo/manager/UserManagerImpl.java', `package com.demo.manager;
import com.demo.mapper.UserMapper;
import com.demo.domain.SysUser;
import org.springframework.stereotype.Service;
@Service
public class UserManagerImpl extends BaseManagerImpl<UserMapper, SysUser> implements UserManager {
    public Object page() { return mapper.selectPage(null, null); }
}
`);
  await write(backend, 'src/main/java/com/demo/manager/UserManager.java', `package com.demo.manager;
public interface UserManager { Object page(); }
`);
  const result = await indexJava({ backendRoot: backend });
  const graph = assembleGraph(result.nodes, result.edges, { roots: { backendRoot: backend } });
  const page = graph.nodes.find((node) => node.kind === 'method' && node.name.endsWith('UserManagerImpl#page'));
  const selectPage = graph.nodes.find((node) => node.kind === 'method' && node.name.includes('UserMapper#selectPage'));
  assert.ok(page && selectPage, JSON.stringify(graph.nodes.filter((node) => node.kind === 'method').map((node) => node.name)));
  assert.ok(graph.edges.some((edge) => edge.from === page.id && edge.to === selectPage.id));
  assert.ok(graph.edges.some((edge) => edge.from === selectPage.id && edge.to === 'table:sys_user'));
  const traced = traceSymbol(graph, { className: 'UserManagerImpl', method: 'page' });
  assert.ok(traced.items[0].forward.some((item) => item.node.kind === 'table' && item.node.name === 'sys_user'));
});

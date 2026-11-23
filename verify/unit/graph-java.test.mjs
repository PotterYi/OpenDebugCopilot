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

  const traced = traceSymbol(graph, { className: 'UserController', method: 'list' });
  assert.equal(traced.found, true);
  assert.equal(traced.items.length, 1);
  assert.ok(traced.items[0].tables.some((item) => item.name === 'sys_user'));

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

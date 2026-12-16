import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runCaptureDiagnosis } from '../../src/diagnose/run.mjs';
import { tempDir } from './tmp.mjs';

const TMP = tempDir('graph-diagnose-test');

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
  await write(frontend, 'src/api/user.js', `export const listUser = () => axios.get('/system/user/list')\n`);
  return { backend, frontend };
}

function observation() {
  const now = Date.now();
  return {
    request: { method: 'GET', url: 'http://127.0.0.1:8080/system/user/list', headers: {}, body: null, startedAt: now },
    response: { status: 500, statusText: 'Error', ok: false, headers: {}, body: '{"error":"x"}', durationMs: 5 },
    firedAt: now,
    resourceType: 'xhr',
  };
}

test('first diagnosis auto-builds the graph and exposes graph tools', async (t) => {
  const { backend, frontend } = await fixture();
  const runsDir = path.join(TMP, 'runs');
  const graphsDir = path.join(TMP, 'graphs');
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const workspace = {
    sourceRoot: backend,
    frontendSourceRoot: frontend,
    logfiles: [],
    logParser: 'auto',
    window: { beforeMs: 1000, afterMs: 1000 },
  };

  let captured = null;
  const agent = {
    id: 'capture-agent',
    async diagnose(input) {
      captured = input;
      return { conclusion: 'ok', evidenceRefs: [], confidence: 0.5, needsMoreInfo: [], fixes: [] };
    },
  };
  const progress = [];
  const first = await runCaptureDiagnosis(observation(), {
    workspace,
    root: TMP,
    runsDir,
    graphsDir,
    question: '列表报错',
    agent,
    onProgress: (event) => progress.push(event),
  });

  assert.equal(first.result.meta.graph.available, true);
  assert.equal(first.result.meta.graph.status, 'built');
  assert.ok(first.result.meta.graph.summary.nodes > 0);
  assert.ok(progress.some((event) => event.id === 'graph' && /自动生成/.test(event.label)));
  assert.ok(captured.tools.specs.some((spec) => spec.name === 'find_endpoints'));
  assert.equal(captured.evidence.graph.available, true);
  assert.equal(captured.evidence.graph.status, 'built');
  assert.equal(captured.evidence.graph.preQuery?.performed, true);
  assert.equal(captured.evidence.graph.preQuery?.source, 'request');
  assert.match(captured.evidence.graphBrief ?? '', /\/system\/user\/list/);
  assert.ok(progress.some((event) => event.id === 'graph-prequery' && /自动定位入口链路/.test(event.label)));

  const endpoints = await captured.tools.tools.find_endpoints({ method: 'GET', path: '/prod-api/system/user/list' });
  assert.equal(endpoints.count, 1);
  const chain = endpoints.items[0].chain.map((item) => endpoints.nodes[item.node.h].k);
  assert.ok(chain.includes('sql'));
  assert.ok(chain.includes('table'));
  const readPlan = endpoints.items[0].readPlan;
  assert.ok(Array.isArray(readPlan) && readPlan.length >= 2);
  assert.ok(readPlan[0].file && readPlan[0].startLine > 0);
  assert.ok(readPlan[0].endLine >= readPlan[0].startLine);
  assert.ok(readPlan.some((item) => item.role === 'sql' || item.role === 'mapper'));

  const entries = await captured.tools.tools.find_entries({ path: '/prod-api/system/user/list' });
  assert.ok(entries.items[0].readPlan?.length > 0);

  const secondProgress = [];
  const second = await runCaptureDiagnosis(observation(), {
    workspace,
    root: TMP,
    runsDir,
    graphsDir,
    question: '列表还是报错',
    agent,
    onProgress: (event) => secondProgress.push(event),
  });
  assert.equal(second.result.meta.graph.status, 'reused');
  assert.ok(secondProgress.some((event) => event.id === 'graph' && /复用/.test(event.label)));
});

test('a graph write failure does not block diagnosis', async (t) => {
  const sourceRoot = path.join(TMP, 'empty-source');
  await mkdir(sourceRoot, { recursive: true });
  const runsDir = path.join(TMP, 'runs-missing');
  const notADir = path.join(TMP, 'graphs-not-a-dir');
  await writeFile(notADir, 'x', 'utf8');
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  const workspace = {
    sourceRoot,
    logfiles: [],
    logParser: 'auto',
    window: { beforeMs: 1000, afterMs: 1000 },
  };
  let captured = null;
  const agent = {
    id: 'capture-agent',
    async diagnose(input) {
      captured = input;
      return { conclusion: 'ok', evidenceRefs: [], confidence: 0.5, needsMoreInfo: [], fixes: [] };
    },
  };
  const outcome = await runCaptureDiagnosis(observation(), {
    workspace,
    root: TMP,
    runsDir,
    graphsDir: notADir,
    question: 'test',
    agent,
  });
  assert.equal(outcome.result.meta.graph.available, false);
  assert.ok(['error', 'empty'].includes(outcome.result.meta.graph.status), outcome.result.meta.graph.status);
  assert.ok(captured.tools.specs.every((spec) => !['find_endpoints', 'trace_symbol', 'find_sql'].includes(spec.name)));
});

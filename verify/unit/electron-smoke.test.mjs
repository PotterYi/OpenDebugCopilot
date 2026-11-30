import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { once } from 'node:events';
import { pageHtml } from '../manual/page.mjs';
import { tempDir } from './tmp.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const MAIN = path.join(ROOT, 'src/app/electron/main.mjs');
const TMP = tempDir('electron-test');

let electronPath = null;
try {
  electronPath = require('electron');
} catch {
  electronPath = null;
}
const available = Boolean(electronPath && existsSync(electronPath));

test('electron shell boots, captures, routes and diagnoses', {
  skip: available ? false : 'Electron binary is not installed',
  timeout: 90_000,
}, async (t) => {
  await mkdir(TMP, { recursive: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });

  let backendHits = 0;
  let pageApiHits = 0;
  let backendOrigin = null;
  let backendHeaders = null;
  let backendOptions = 0;
  let pageOptionsHits = 0;

  let envHits = 0;
  const envServer = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }
    envHits += 1;
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end('{"from":"env"}');
  });
  envServer.listen(0);
  await once(envServer, 'listening');
  t.after(() => new Promise((resolve) => envServer.close(resolve)));
  const envUrl = `http://localhost:${envServer.address().port}`;

  const backendServer = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      backendOptions += 1;
      res.statusCode = 404;
      res.end('no options');
      return;
    }
    if (req.url === '/api/order' && req.method === 'POST') {
      backendHits += 1;
      backendOrigin = req.headers.origin ?? null;
      backendHeaders = req.headers;
      res.setHeader('Content-Type', 'application/json');
      res.end('{"from":"backend"}');
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  backendServer.listen(0);
  await once(backendServer, 'listening');
  t.after(() => new Promise((resolve) => backendServer.close(resolve)));

  const pageServer = http.createServer((req, res) => {
    if (req.url === '/page') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(pageHtml(envUrl, { token: 'smoke-token', 'X-Demo-Userid': 'smoke-user' }));

      return;
    }
    if (req.url === '/api/order' && req.method === 'OPTIONS') {
      pageOptionsHits += 1;
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.url === '/api/order') {
      pageApiHits += 1;
      res.setHeader('Content-Type', 'application/json');
      res.end('{"from":"page"}');
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  pageServer.listen(0);
  await once(pageServer, 'listening');
  t.after(() => new Promise((resolve) => pageServer.close(resolve)));

  await mkdir(path.join(TMP, 'configs'), { recursive: true });
  await writeFile(path.join(TMP, 'configs', 'routing.json'), JSON.stringify({
    rules: [
      {
        id: 'local-api',
        enabled: true,
        match: { host: 'localhost', prefix: '/api' },
        target: {
          kind: 'local',
          baseUrl: `http://127.0.0.1:${backendServer.address().port}`,
        },
      },
      {
        id: 'sit-ignored-target',
        enabled: true,
        match: { host: 'localhost', prefix: '/never' },
        target: { kind: 'sit', baseUrl: 'http://localhost:9999' },
      },
    ],
  }), 'utf8');

  const child = spawn(electronPath, [
    MAIN,
    '--smoke',
    '--port', '0',
    `--smoke-url=http://localhost:${pageServer.address().port}/page`,
    '--smoke-click=#create',
    '--smoke-element',
    '--runs-dir', path.join(TMP, 'runs'),
    '--config-dir', path.join(TMP, 'configs'),
  ], { env: { ...process.env } });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve(-1);
    }, 60_000);
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });

  assert.equal(code, 0, `electron exited ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.match(stdout, /SMOKE_OK/);
  assert.doesNotMatch(stdout, /DebugCopilot Electron/);
  assert.match(stdout, /"hasDc":true/);
  assert.match(stdout, /"hasWorkspace":true/);
  assert.match(stdout, /"uiReady":true/);
  assert.match(stdout, /"hiddenAttrWorks":true/);
  assert.match(stdout, /"triageUiPresent":true/);
  assert.match(stdout, /"triageDefaultsUnknown":true/);
  assert.match(stdout, /"tempConfigFlag":true/);
  assert.match(stdout, /"logPathVisible":true/);
  assert.match(stdout, /"logTabPresent":true/);
  assert.match(stdout, /"pipeParserOption":true/);
  assert.match(stdout, /"consolePanel":true/);
  assert.match(stdout, /"requestFilterPresent":true/);
  assert.match(stdout, /"browserClearPresent":true/);
  const smokeResult = JSON.parse(stdout.match(/SMOKE_RESULT (\{.*\})/)[1]);
  assert.ok(smokeResult.browserUrlLayout.width > 260, JSON.stringify(smokeResult.browserUrlLayout));
  assert.ok(smokeResult.browserUrlLayout.gap >= 8, JSON.stringify(smokeResult.browserUrlLayout));
  assert.match(stdout, /"advancedTogglePresent":true/);
  assert.match(stdout, /"advancedHiddenByDefault":true/);
  assert.match(stdout, /"advancedExpand":true/);
  assert.match(stdout, /"extraSourceRootsFieldPresent":true,"logParserFieldPresent":true,"modelModalPresent":true,"graphUiPresent":true/);
  assert.match(stdout, /"profileBarPresent":true,"profileModalOpens":true/);
  assert.match(stdout, /"logToolbar":\{"row":true,"anchorText":"[^"]+"/);
  assert.match(stdout, /"allowExtraSourcesPresent":true,"allowExtraSourcesDefault":true/);
  assert.match(stdout, /"devServerControlsPresent":true/);
  assert.match(stdout, /"singleDiagnoseButton":true/);
  assert.match(stdout, /"questionIsTextarea":true/);
  assert.match(stdout, /"targetSelect":true/);
  assert.match(stdout, /"sitPassthrough":true/);
  assert.match(stdout, /"routingWarningShown":true/);
  assert.match(stdout, /"logSourcePresent":true/);
  assert.match(stdout, /"openLogButtonRemoved":true/);
  assert.match(stdout, /"menuHasLog":true/);
  assert.match(stdout, /"menuHasDatabase":true/);
  assert.match(stdout, /"menuHasGraph":true/);
  assert.match(stdout, /"graphMenuRightOfModel":true/);
  assert.match(stdout, /"graphMenuFirst":true/);
  assert.match(stdout, /"buildProbeInAdvanced":true/);
  assert.equal(smokeResult.theme?.bg, '#252629');
  assert.equal(smokeResult.theme?.panel, '#323436');
  assert.match(smokeResult.theme?.colorScheme ?? '', /dark/);
  assert.match(smokeResult.theme?.thumb ?? '', /^#[0-9a-f]{6}$/i);
  assert.equal(smokeResult.theme?.bodyBg, 'rgb(37, 38, 41)');
  assert.ok(smokeResult.memoryModalLayout?.width > 600, JSON.stringify(smokeResult.memoryModalLayout));
  assert.match(smokeResult.memoryModalLayout?.listOverflow ?? '', /auto|scroll/);
  assert.equal(smokeResult.graphLayering?.modalOpen, true);
  assert.equal(smokeResult.graphLayering?.hiddenWhileOpen, true);
  assert.equal(smokeResult.graphLayering?.restored, smokeResult.graphLayering?.before);
  assert.match(stdout, /"databaseMenuLeftOfModel":true/);
  assert.match(stdout, /"databaseModalOpen":true/);
  assert.equal(smokeResult.databaseUi?.editorOpen, true);
  assert.equal(smokeResult.databaseUi?.flagsSameRow, true);
  assert.equal(smokeResult.databaseUi?.actionsSameRow, true);
  assert.equal(smokeResult.databaseUi?.actionsLeftToRight, true);
  assert.equal(smokeResult.databaseUi?.edgeButtons, true);
  assert.deepEqual(smokeResult.modelUi?.defaults, {
    model: '',
    maxTurns: '60',
    timeoutSeconds: '600',
    toolMode: 'sandbox',
  });
  assert.equal(smokeResult.modelUi?.customShown, true);
  assert.equal(smokeResult.modelUi?.customHidden, true);
  assert.equal(smokeResult.modelUi?.saved?.model, 'claude-sonnet-5');
  assert.equal(smokeResult.modelUi?.saved?.maxTurns, 60);
  assert.equal(smokeResult.modelUi?.saved?.timeoutMs, 900000);
  assert.equal(smokeResult.modelUi?.saved?.toolMode, 'full');
  assert.match(stdout, /"captureOk":true/);
  assert.match(stdout, /"captured":[1-9]/);
  assert.match(stdout, /"pageTitle":"ok"/);
  assert.match(stdout, /"isLoading":false/);
  assert.match(stdout, /"captureBody":true/);
  assert.match(stdout, /"diagnose":\{"ok":true/);
  // Direct IPC diagnosis bypasses the client state machine, so the shared
  // progress panel stays idle; the UI-driven flow is covered by the
  // multi-request diagnosis smoke test below.
  assert.match(stdout, /"diagnoseUi":\{"progressVisible":false,"progressSteps":0,"spinning":0/);
  assert.match(stdout, /"gates":true/);
  assert.match(stdout, /"frontendErrors":[1-9]/);
  assert.match(stdout, /"consoleDiagnose":\{"ok":true/);
  assert.equal(smokeResult.elementUi?.composerOpen, true);
  assert.equal(smokeResult.elementUi?.hasInput, true);
  assert.equal(smokeResult.elementUi?.hasButton, true);
  assert.equal(smokeResult.elementUi?.triageModal, true);
  assert.equal(smokeResult.elementUi?.triageFields, 3);
  assert.match(smokeResult.elementUi?.runScenario ?? '', /^element-/);
  assert.ok(smokeResult.elementUi?.runId, JSON.stringify(smokeResult.elementUi));
  assert.ok(smokeResult.clearAfterDiagnosis?.before?.elements > 0, JSON.stringify(smokeResult.clearAfterDiagnosis));
  assert.equal(smokeResult.clearAfterDiagnosis?.after?.requests, 0);
  assert.equal(smokeResult.clearAfterDiagnosis?.after?.elements, 0);
  assert.equal(smokeResult.clearAfterDiagnosis?.after?.console, '0');
  assert.equal(smokeResult.workspaceUi?.hasRecoveryModal, true);
  assert.equal(smokeResult.workspaceUi?.hasRecoveryList, true);
  assert.ok(Array.isArray(smokeResult.workspaceUi?.pending?.sessions), JSON.stringify(smokeResult.workspaceUi));
  assert.equal(smokeResult.workspaceKeep?.ok, true, JSON.stringify(smokeResult.workspaceKeep));
  assert.equal(smokeResult.workspaceKeep?.status, 'kept');
  assert.equal(smokeResult.workspaceKeep?.resultStatus, 'kept');
  assert.equal(smokeResult.workspaceKeep?.fixPending, false);
  assert.equal(smokeResult.workspaceKeep?.metaStatus, 'kept');
  assert.equal(smokeResult.menuHasCredentials, true);
  assert.equal(smokeResult.agentAuthUi?.modalSection, true);
  assert.equal(smokeResult.agentAuthUi?.hasTokenField, true);
  assert.equal(smokeResult.agentAuthUi?.hasModeRadios, 3);
  assert.equal(smokeResult.agentAuthUi?.saved?.mode, 'env');
  assert.equal(smokeResult.agentAuthUi?.saved?.hasToken, false);
  assert.equal(smokeResult.agentAuthUi?.after?.mode, 'env');
  assert.equal(smokeResult.agentAuthUi?.after?.token, undefined);
  assert.match(stdout, /"gates":true/);
  assert.ok(backendHits >= 1, `expected redirect to backend, got ${backendHits}`);
  // The tool answers local preflights itself; the backend must never see OPTIONS.
  assert.equal(backendOptions, 0, `backend received ${backendOptions} OPTIONS request(s)`);
  // Custom preflight headers must survive the redirect to the local target.
  assert.equal(backendHeaders?.['x-demo-userid'], 'smoke-user');
  assert.equal(backendHeaders?.token, 'smoke-token');
  assert.equal(pageOptionsHits, 0, 'preflight should not reach the page server');
  assert.equal(pageApiHits, 0, `request should have been redirected, page hits: ${pageApiHits}`);
  assert.equal(envHits, 0, `request should have been redirected to local, env hits: ${envHits}`);
  assert.ok(backendOrigin, 'backend should receive an Origin header');
});

test('falls back to an ephemeral UI port when the requested port is busy', {
  skip: available ? false : 'Electron binary is not installed',
  timeout: 60_000,
}, async (t) => {
  const DIR = tempDir('electron-port-conflict');
  await rm(DIR, { recursive: true, force: true });
  await mkdir(path.join(DIR, 'configs'), { recursive: true });
  await mkdir(path.join(DIR, 'runs'), { recursive: true });
  t.after(async () => { await rm(DIR, { recursive: true, force: true }); });

  const blocker = http.createServer((_req, res) => {
    res.statusCode = 204;
    res.end();
  });
  blocker.listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  t.after(() => new Promise((resolve) => blocker.close(resolve)));
  const busyPort = blocker.address().port;

  const child = spawn(electronPath, [
    MAIN,
    '--smoke',
    '--port', String(busyPort),
    '--config-dir', path.join(DIR, 'configs'),
    '--runs-dir', path.join(DIR, 'runs'),
  ], { env: { ...process.env } });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve(-1);
    }, 50_000);
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });

  assert.equal(code, 0, `electron exited ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.match(stdout, /SMOKE_OK/);
  assert.match(stderr, /UI port \d+ is already in use; using an ephemeral port/);
});

async function freePort() {
  const server = http.createServer((_req, res) => res.end(''));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitUntil(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

test('starts a configured frontend dev server from the UI', {
  skip: available ? false : 'Electron binary is not installed',
  timeout: 90_000,
}, async (t) => {
  const DIR = tempDir('electron-devserver');
  await rm(DIR, { recursive: true, force: true });
  const project = path.join(DIR, 'frontend');
  await mkdir(path.join(DIR, 'configs'), { recursive: true });
  await mkdir(path.join(DIR, 'runs'), { recursive: true });
  await mkdir(project, { recursive: true });
  t.after(async () => { await rm(DIR, { recursive: true, force: true }); });

  const frontendPort = await freePort();
  const frontendUrl = `http://127.0.0.1:${frontendPort}`;
  await writeFile(path.join(project, 'package.json'), JSON.stringify({ scripts: { dev: 'node server.mjs' } }), 'utf8');
  await writeFile(path.join(project, 'server.mjs'), `
import http from 'node:http';
http.createServer((req, res) => { res.end('frontend-ok'); }).listen(${frontendPort}, '127.0.0.1', () => {
  console.log('frontend-ready');
});
`, 'utf8');
  await writeFile(path.join(DIR, 'configs', 'workspace.json'), JSON.stringify({
    frontendUrl,
    backendUrl: 'http://127.0.0.1:8080',
    frontendProjectRoot: project,
    frontendStartCommand: 'node server.mjs',
    logfiles: [],
    sourceRoot: '',
    frontendSourceRoot: '',
    window: { beforeMs: 3000, afterMs: 2000 },
  }), 'utf8');

  const uiScript = `(async () => {
    const button = document.getElementById('devserver-start');
    if (!button) return { started: false, reason: 'button missing' };
    button.click();
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const state = await window.dc.invoke('dc:devserver', { action: 'status' });
      if (state.status === 'running') return { started: true, status: state.status, message: state.message };
      if (state.status === 'error') return { started: false, status: state.status, message: state.message };
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return { started: false, status: 'timeout' };
  })()`;

  const child = spawn(electronPath, [
    MAIN,
    '--smoke',
    '--smoke-quit',
    '--port', '0',
    '--config-dir', path.join(DIR, 'configs'),
    '--runs-dir', path.join(DIR, 'runs'),
    '--smoke-ui-eval', Buffer.from(uiScript).toString('base64'),
  ], { env: { ...process.env } });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve(-1);
    }, 80_000);
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });

  assert.equal(code, 0, `electron exited ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.match(stdout, /SMOKE_OK/);
  assert.match(stdout, /"uiEvalResult":\{"started":true/);
  assert.match(stdout, /"devserver"|frontend-ready|正在|已启动|已就绪/);
  assert.ok(await waitUntil(async () => {
    try {
      await fetch(frontendUrl, { signal: AbortSignal.timeout(300) });
      return false;
    } catch {
      return true;
    }
  }, 5_000), 'dev server should be stopped when the app exits');
});

test('applies, verifies and reverts a structured fix through IPC', {
  skip: available ? false : 'Electron binary is not installed',
  timeout: 60_000,
}, async (t) => {
  const DIR = tempDir('electron-fix-apply');
  const runId = 'run-apply';
  const runDir = path.join(DIR, 'runs', runId);
  const backend = path.join(DIR, 'backend');
  const sourceFile = path.join(backend, 'com/demo/OrderService.java');
  const original = [
    'package com.demo;',
    '',
    'public class OrderService {',
    '    public void create(Order order) {',
    '        if (order.getQty() <= 0) {',
    '        }',
    '    }',
    '}',
  ].join('\n');

  const frontend = path.join(DIR, 'frontend');
  await rm(DIR, { recursive: true, force: true });
  await mkdir(path.join(DIR, 'configs'), { recursive: true });
  await mkdir(path.join(runDir, 'backups'), { recursive: true });
  await mkdir(path.dirname(sourceFile), { recursive: true });
  await mkdir(frontend, { recursive: true });
  await writeFile(sourceFile, original, 'utf8');
  await writeFile(path.join(frontend, 'verify.mjs'), "console.log('verify-ok');\n", 'utf8');
  await writeFile(path.join(DIR, 'configs', 'workspace.json'), JSON.stringify({
    frontendUrl: 'http://127.0.0.1:5173',
    backendUrl: 'http://127.0.0.1:8080',
    frontendProjectRoot: frontend,
    verifyCommand: 'node verify.mjs',
    logfiles: [],
    sourceRoot: '',
    frontendSourceRoot: '',
    window: { beforeMs: 3000, afterMs: 2000 },
  }), 'utf8');
  t.after(async () => { await rm(DIR, { recursive: true, force: true }); });

  const fix = {
    summary: '防御空数量',
    kind: 'edit',
    root: 'backend',
    file: 'com/demo/OrderService.java',
    search: '        if (order.getQty() <= 0) {',
    replace: '        if (order.getQty() == null || order.getQty() <= 0) {',
    risk: 'low',
    preview: {
      status: 'ready',
      line: 5,
      patch: '--- a/com/demo/OrderService.java\n+++ b/com/demo/OrderService.java',
    },
  };
  await writeFile(path.join(runDir, 'result.json'), JSON.stringify({
    meta: {
      runId,
      fixRoots: { sourceRoot: backend, frontendSourceRoot: null },
    },
    agent: { conclusion: 'test', evidenceRefs: [], fixes: [fix] },
  }, null, 2), 'utf8');

  const uiScript = `(async () => {
    const applied = await window.dc.invoke('dc:fixes', { action: 'apply', runId: '${runId}', fixIndex: 0 });
    const verified = await window.dc.invoke('dc:verify', { action: 'run', runId: '${runId}', fixIndex: 0, restart: false });
    const undone = await window.dc.invoke('dc:fixes', { action: 'undo', runId: '${runId}', fixIndex: 0 });
    return {
      applied: applied.ok === true,
      appliedFile: applied.fix?.applied?.file ?? null,
      verified: verified.ok === true,
      verifyOutput: String(verified.output ?? '').includes('verify-ok'),
      undone: undone.ok === true,
      reverted: Boolean(undone.fix?.applied?.revertedAt),
    };
  })()`;

  const child = spawn(electronPath, [
    MAIN,
    '--smoke',
    '--port', '0',
    '--config-dir', path.join(DIR, 'configs'),
    '--runs-dir', path.join(DIR, 'runs'),
    '--smoke-ui-eval', Buffer.from(uiScript).toString('base64'),
  ], { env: { ...process.env } });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve(-1);
    }, 50_000);
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });

  assert.equal(code, 0, `electron exited ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.match(stdout, /SMOKE_OK/);
  const match = stdout.match(/SMOKE_RESULT (\{.*\})/);
  assert.ok(match, `missing SMOKE_RESULT\n${stdout}`);
  const smoke = JSON.parse(match[1]);
  assert.deepEqual(smoke.uiEvalResult, {
    applied: true,
    appliedFile: 'com/demo/OrderService.java',
    verified: true,
    verifyOutput: true,
    undone: true,
    reverted: true,
  });

  assert.equal(await readFile(sourceFile, 'utf8'), original);
  const persisted = JSON.parse(await readFile(path.join(runDir, 'result.json'), 'utf8'));
  assert.ok(persisted.agent.fixes[0].applied.revertedAt);
  assert.equal(persisted.agent.fixes[0].applied.verification.ok, true);
  assert.equal(persisted.agent.fixes[0].applied.verification.exitCode, 0);
  const backups = await readdir(path.join(runDir, 'backups'));
  assert.equal(backups.length, 1);
  const files = await readdir(runDir);
  assert.ok(files.some((name) => name.startsWith('verification-') && name.endsWith('.log')));
  assert.match(await readFile(path.join(runDir, 'fixes.log'), 'utf8'), /apply .*verify ok=true .*undo /s);
});

test('applies and reverts all fixes through IPC', {
  skip: available ? false : 'Electron binary is not installed',
  timeout: 60_000,
}, async (t) => {
  const DIR = tempDir('electron-fix-batch');
  const runId = 'run-batch';
  const runDir = path.join(DIR, 'runs', runId);
  const backend = path.join(DIR, 'backend');
  const files = [
    { file: 'com/demo/A.java', original: 'class A {\n    int x = 1;\n}\n', search: '    int x = 1;', replace: '    int x = 2;' },
    { file: 'com/demo/B.java', original: 'class B {\n    int y = 1;\n}\n', search: '    int y = 1;', replace: '    int y = 2;' },
  ];

  await rm(DIR, { recursive: true, force: true });
  await mkdir(path.join(DIR, 'configs'), { recursive: true });
  await mkdir(path.join(runDir, 'backups'), { recursive: true });
  for (const entry of files) {
    const absolute = path.join(backend, entry.file);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, entry.original, 'utf8');
  }
  t.after(async () => { await rm(DIR, { recursive: true, force: true }); });

  await writeFile(path.join(runDir, 'result.json'), JSON.stringify({
    meta: { runId, fixRoots: { sourceRoot: backend, frontendSourceRoot: null } },
    agent: {
      conclusion: 'batch test',
      evidenceRefs: [],
      fixes: files.map((entry) => ({
        summary: `change ${entry.file}`,
        kind: 'edit',
        root: 'backend',
        file: entry.file,
        search: entry.search,
        replace: entry.replace,
        risk: 'low',
        preview: { status: 'ready', line: 2, patch: '' },
      })),
    },
  }, null, 2), 'utf8');

  const uiScript = `(async () => {
    const applied = await window.dc.invoke('dc:fixes', { action: 'apply-all', runId: '${runId}' });
    const undone = await window.dc.invoke('dc:fixes', { action: 'undo-all', runId: '${runId}' });
    return {
      applied: applied.ok === true,
      appliedCount: applied.applied ?? 0,
      undone: undone.ok === true,
      revertedCount: undone.reverted ?? 0,
    };
  })()`;

  const child = spawn(electronPath, [
    MAIN, '--smoke', '--port', '0',
    '--config-dir', path.join(DIR, 'configs'),
    '--runs-dir', path.join(DIR, 'runs'),
    '--smoke-ui-eval', Buffer.from(uiScript).toString('base64'),
  ], { env: { ...process.env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill(); resolve(-1); }, 50_000);
    child.on('close', (exitCode) => { clearTimeout(timer); resolve(exitCode); });
  });

  assert.equal(code, 0, `electron exited ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.match(stdout, /SMOKE_OK/);
  const match = stdout.match(/SMOKE_RESULT (\{.*\})/);
  const smoke = JSON.parse(match[1]);
  assert.deepEqual(smoke.uiEvalResult, {
    applied: true,
    appliedCount: 2,
    undone: true,
    revertedCount: 2,
  });

  for (const entry of files) {
    assert.equal(await readFile(path.join(backend, entry.file), 'utf8'), entry.original);
  }
  const persisted = JSON.parse(await readFile(path.join(runDir, 'result.json'), 'utf8'));
  assert.equal(persisted.agent.fixes.filter((fix) => fix.applied?.revertedAt).length, 2);
  assert.equal((await readdir(path.join(runDir, 'backups'))).length, 2);
});

test('renders full fixes and chat in the history tab with actions only on the latest turn', {
  skip: available ? false : 'Electron binary is not installed',
  timeout: 60_000,
}, async (t) => {
  const DIR = tempDir('electron-history-view');
  const runId = 'run-history';
  const runDir = path.join(DIR, 'runs', runId);
  await rm(DIR, { recursive: true, force: true });
  await mkdir(path.join(DIR, 'configs'), { recursive: true });
  await mkdir(runDir, { recursive: true });
  t.after(async () => { await rm(DIR, { recursive: true, force: true }); });

  const now = Date.now();
  await writeFile(path.join(runDir, 'meta.json'), JSON.stringify({
    runId, scenario: 'history-test', driver: 'capture', agent: 'mock', mode: 'mock',
    startedAt: now, endedAt: now + 10, durationMs: 10, question: 'history render',
    verificationStatus: 'failed',
  }), 'utf8');
  await writeFile(path.join(runDir, 'result.json'), JSON.stringify({
    meta: { runId, scenario: 'history-test', driver: 'capture', agent: 'mock', mode: 'mock', durationMs: 10, verificationStatus: 'failed', fixRoots: { sourceRoot: null, frontendSourceRoot: null } },
    request: { method: 'POST', url: 'http://localhost:8080/api/order' },
    response: { status: 500, durationMs: 12 },
    logs: { count: 1 },
    threads: { total: 1 },
    symptomCheck: { status: 'pending', method: 'manual', steps: ['重新请求 /api/order'], expected: 'HTTP 200' },
    agent: {
      conclusion: '历史诊断结论',
      evidenceRefs: [{ type: 'request', ref: 'request' }],
      toolCalls: [],
      needsMoreInfo: [],
      actions: [{
        id: 'action-1',
        type: 'config',
        summary: '重启前端服务',
        requires: [],
        steps: ['停止旧服务', '重新启动'],
        commands: [],
        risk: 'low',
        reversible: true,
        verification: null,
        execution: { status: 'pending' },
      }],
      fixes: [{
        summary: '历史修复建议',
        kind: 'edit',
        root: 'backend',
        file: 'com/demo/A.java',
        search: 'x',
        replace: 'y',
        risk: 'low',
        preview: { status: 'ready', line: 1, patch: '--- a/com/demo/A.java\n+++ b/com/demo/A.java' },
      }],
    },
  }, null, 2), 'utf8');

  const uiScript = `(async () => {
    document.querySelector('[data-tab="history"]').click();
    const deadline = Date.now() + 8000;
    let item = null;
    while (Date.now() < deadline) {
      item = document.querySelector('#runs li');
      if (item) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!item) return { rendered: false, reason: 'no run item' };
    item.click();
    let card = null;
    while (Date.now() < deadline) {
      card = document.querySelector('#report .fix-card');
      if (card) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const result = {
      rendered: Boolean(card),
      conclusion: document.querySelector('#report .conclusion')?.textContent ?? '',
      fixSummary: document.querySelector('#report .fix-summary')?.textContent ?? '',
      batchButtons: document.querySelectorAll('#report .fix-batch button').length,
      actionButtons: [...document.querySelectorAll('#report button')].filter((button) => (
        /应用修改|撤销|运行验证|全部应用|全部撤销/.test(button.textContent)
      )).length,
      followupProgressPresent: Boolean(document.querySelector('#report .followup-progress')),
      reportClass: document.getElementById('report').className,
      symptomCheckCount: document.querySelectorAll('#report .symptom-check').length,
      actionCardCount: document.querySelectorAll('#report .action-card').length,
      actionButtonTexts: [...document.querySelectorAll('#report .action-card button')].map((button) => button.textContent.trim()),
    };

    const actionButton = [...document.querySelectorAll('#report .action-card button')]
      .find((button) => button.textContent.trim() === '我已执行');
    if (actionButton) {
      actionButton.click();
      const actionDeadline = Date.now() + 5000;
      while (Date.now() < actionDeadline) {
        const stillThere = [...document.querySelectorAll('#report .action-card button')]
          .some((button) => button.textContent.trim() === '我已执行');
        if (!stillThere) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      result.actionStatusUpdated = ![...document.querySelectorAll('#report .action-card button')]
        .some((button) => button.textContent.trim() === '我已执行');
      result.actionStatusText = document.getElementById('status')?.textContent ?? '';
    }

    const chatInput = document.querySelector('#report .chat-input');
    const chatButton = document.querySelector('#report .chat-input-row button');
    if (chatInput && chatButton) {
      chatInput.value = '先给方案，不写具体代码';
      chatButton.click();
      const chatDeadline = Date.now() + 8000;
      while (Date.now() < chatDeadline) {
        const conclusions = [...document.querySelectorAll('#report .conclusion')].map((node) => node.textContent);
        if (conclusions.some((text) => text.includes('继续诊断')) && document.querySelectorAll('#report .chat-msg').length >= 3) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      result.chatUpdated = [...document.querySelectorAll('#report .conclusion')]
        .some((node) => node.textContent.includes('继续诊断'));
      result.chatMessages = document.querySelectorAll('#report .chat-msg').length;
      result.chatHasUserText = [...document.querySelectorAll('#report .chat-msg.user')]
        .some((node) => node.textContent.includes('先给方案'));
    }

    const actionCount = (root) => [...(root?.querySelectorAll('button') ?? [])].filter((button) => (
      /应用修改|撤销|运行验证|全部应用|全部撤销/.test(button.textContent)
    )).length;
    const assistants = [...document.querySelectorAll('#report .history-assistant')];
    result.oldActionButtons = assistants.slice(0, -1).reduce((sum, node) => sum + actionCount(node), 0);
    result.latestActionButtons = assistants.length > 0 ? actionCount(assistants[assistants.length - 1]) : 0;

    const symptomPass = [...document.querySelectorAll('#report .symptom-check button')]
      .find((button) => button.textContent.includes('症状已消失'));
    if (symptomPass) {
      symptomPass.click();
      const symptomDeadline = Date.now() + 5000;
      while (Date.now() < symptomDeadline) {
        const text = document.querySelector('#runs li[data-run-id="run-history"]')?.textContent ?? '';
        if (text.includes('症状已确认')) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      result.symptomListTagUpdated = (document.querySelector('#runs li[data-run-id="run-history"]')?.textContent ?? '').includes('症状已确认');
      result.symptomListTagCount = document.querySelectorAll('#runs li[data-run-id="run-history"] .badge').length;
    }

    const remove = document.querySelector('#runs .run-delete');
    if (!remove) return { ...result, deleted: false, reason: 'delete button missing' };
    window.confirm = () => true;
    remove.click();
    const deleteDeadline = Date.now() + 5000;
    while (Date.now() < deleteDeadline) {
      if ((document.querySelector('#runs li')?.textContent ?? '').includes('暂无诊断记录')) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    result.deleted = (document.querySelector('#runs li')?.textContent ?? '').includes('暂无诊断记录');
    result.reportCleared = document.getElementById('report')?.hidden === true;
    return result;
  })()`;

  const child = spawn(electronPath, [
    MAIN, '--smoke', '--port', '0',
    '--config-dir', path.join(DIR, 'configs'),
    '--runs-dir', path.join(DIR, 'runs'),
    '--smoke-ui-eval', Buffer.from(uiScript).toString('base64'),
  ], { env: { ...process.env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill(); resolve(-1); }, 50_000);
    child.on('close', (exitCode) => { clearTimeout(timer); resolve(exitCode); });
  });

  assert.equal(code, 0, `electron exited ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.match(stdout, /SMOKE_OK/);
  const match = stdout.match(/SMOKE_RESULT (\{.*\})/);
  const smoke = JSON.parse(match[1]);
  assert.equal(smoke.uiEvalResult.rendered, true);
  assert.equal(smoke.uiEvalResult.conclusion, '历史诊断结论');
  assert.equal(smoke.uiEvalResult.fixSummary, '历史修复建议');
  assert.equal(smoke.uiEvalResult.batchButtons, 2);
  assert.ok(smoke.uiEvalResult.actionButtons > 0);
  assert.equal(smoke.uiEvalResult.oldActionButtons, 0);
  assert.ok(smoke.uiEvalResult.latestActionButtons > 0);
  assert.equal(smoke.uiEvalResult.symptomCheckCount, 1);
  assert.equal(smoke.uiEvalResult.actionStatusUpdated, true, JSON.stringify({ cards: smoke.uiEvalResult.actionCardCount, buttons: smoke.uiEvalResult.actionButtonTexts }));
  assert.match(smoke.uiEvalResult.actionStatusText, /动作已标记为/);
  assert.equal(smoke.uiEvalResult.symptomListTagUpdated, true);
  assert.ok(smoke.uiEvalResult.symptomListTagCount >= 2);
  assert.equal(smoke.uiEvalResult.followupProgressPresent, true);
  assert.match(smoke.uiEvalResult.reportClass, /diagnose-card/);
  assert.doesNotMatch(smoke.uiEvalResult.reportClass, /muted/);
  assert.equal(smoke.uiEvalResult.chatUpdated, true);
  assert.ok(smoke.uiEvalResult.chatMessages >= 3);
  assert.equal(smoke.uiEvalResult.chatHasUserText, true);
  assert.equal(smoke.uiEvalResult.deleted, true);
  assert.equal(smoke.uiEvalResult.reportCleared, true);
  await assert.rejects(readFile(path.join(runDir, 'result.json'), 'utf8'));
});

test('history runs behave as an accordion', {
  skip: available ? false : 'Electron binary is not installed',
  timeout: 60_000,
}, async (t) => {
  const DIR = tempDir('electron-history-accordion');
  await rm(DIR, { recursive: true, force: true });
  await mkdir(path.join(DIR, 'configs'), { recursive: true });
  t.after(async () => { await rm(DIR, { recursive: true, force: true }); });
  const now = Date.now();
  const longQuestion = '登录后用户列表一直报错，刷新页面偶发 500，需要查看后端日志与源码定位原因；这条描述故意写得很长，用于验证历史清单里的省略号截断效果。';
  for (const [runId, scenario, conclusion, offset] of [
    ['run-a', 'A', 'A结论', 0],
    ['run-b', 'B', 'B结论', -1000],
  ]) {
    const dir = path.join(DIR, 'runs', runId);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'meta.json'), JSON.stringify({
      runId, scenario, driver: 'capture', agent: 'mock', mode: 'mock',
      startedAt: now + offset, endedAt: now + offset + 10, durationMs: 10,
      question: runId === 'run-b' ? longQuestion : '',
    }), 'utf8');
    await writeFile(path.join(dir, 'result.json'), JSON.stringify({
      meta: { runId, scenario, agent: 'mock', mode: 'mock', durationMs: 10 },
      request: { method: 'GET', url: 'http://localhost:8080/api/ping' },
      response: { status: 200 },
      logs: { count: 0 },
      threads: { total: 0 },
      databases: runId === 'run-b'
        ? { connections: [], notice: '数据库查询不可用，本次诊断仅通过源码与日志分析获得结论。' }
        : { connections: [], notice: null },
      agent: {
        conclusion,
        evidenceRefs: [{ type: 'request', ref: 'request' }],
        workspaceSession: runId === 'run-a'
          ? { mode: 'in-place', status: 'pending' }
          : undefined,
        fixes: runId === 'run-b'
          ? [{
              summary: '已应用的修改',
              kind: 'edit',
              root: 'backend',
              file: 'orders.js',
              risk: 'low',
              preview: { status: 'no-change', message: '示例修改' },
              applied: { at: now, root: 'backend', file: 'orders.js', backup: 'backups/orders.orig' },
            }]
          : [],
        toolCalls: [],
        needsMoreInfo: [],
        usage: runId === 'run-b'
          ? { numTurns: 7, totalTokens: 12345, totalInputTokens: 10000, outputTokens: 2345 }
          : undefined,
      },
    }, null, 2), 'utf8');
    if (runId === 'run-a') {
      await writeFile(path.join(dir, 'workspace-journal.json'), JSON.stringify({
        version: 1,
        runId,
        mode: 'in-place',
        status: 'pending',
        pid: process.pid,
        startedAt: now,
        repos: [],
        touched: [],
        changedFiles: [],
        skipped: [],
        conflicts: [],
        selfCheck: null,
      }, null, 2), 'utf8');
    }
  }

  const uiScript = `(async () => {
    const waitFor = async (fn, timeout = 6000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (fn()) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return false;
    };
    document.querySelector('[data-tab="history"]').click();
    await waitFor(() => document.querySelectorAll('#runs li[data-run-id]').length >= 2);
    const report = document.getElementById('report');
    const initial = {
      reportHidden: report.hidden,
      visibleRuns: document.querySelectorAll('#runs li[data-run-id]:not([hidden])').length,
    };
    const first = () => document.querySelector('#runs li[data-run-id]');
    first().click();
    await waitFor(() => report.hidden === false && report.textContent.includes('A结论'));
    const chat = report.querySelector('.chat-panel');
    const chatChildren = chat ? [...chat.children] : [];
    const row = chat?.querySelector('.chat-input-row');
    const progress = chat?.querySelector('.followup-progress');
    const chatOrder = Boolean(
      row && progress
      && chatChildren.indexOf(row) >= 0
      && chatChildren.indexOf(row) < chatChildren.indexOf(progress)
    );
    const input = chat?.querySelector('.chat-input');
    const send = row?.querySelector('button');
    let running = null;
    let concurrent = null;
    let restoredProgress = null;
    let finished = null;
    if (input && send) {
      input.value = '补充信息';
      send.click();
      running = {
        disabled: send.disabled,
        inputDisabled: input.disabled,
        label: send.textContent,
      };
      concurrent = await window.dc.invoke('dc:followup', { runId: 'run-a', question: '并发' })
        .then(() => ({ ok: true, message: '' }))
        .catch((error) => ({ ok: false, message: String(error?.message ?? error) }));
      // Switch to another run and back while the follow-up is still running.
      // The in-flight progress must be restored from per-run state.
      const secondDuring = [...document.querySelectorAll('#runs li[data-run-id]')]
        .find((li) => li.textContent.includes('B'));
      secondDuring?.click();
      await waitFor(() => report.textContent.includes('B结论'));
      first().click();
      await waitFor(() => report.textContent.includes('A结论'));
      restoredProgress = {
        steps: report.querySelectorAll('.followup-progress .diagnose-step').length,
        labels: [...report.querySelectorAll('.followup-progress .diagnose-step-label')]
          .map((node) => node.textContent),
        sendDisabled: report.querySelector('.chat-input-row button')?.disabled === true,
        inputDisabled: report.querySelector('.chat-input')?.disabled === true,
        inputValue: report.querySelector('.chat-input')?.value ?? '',
      };
      await waitFor(() => report.textContent.includes('继续诊断：补充信息'));
      const chatAfter = report.querySelector('.chat-panel');
      const sendAfter = chatAfter?.querySelector('.chat-input-row button');
      finished = {
        enabled: Boolean(sendAfter && !sendAfter.disabled),
        label: sendAfter?.textContent ?? '',
        text: report.textContent.includes('继续诊断：补充信息'),
      };
    }
    const opened = {
      reportHidden: report.hidden,
      visibleRuns: document.querySelectorAll('#runs li[data-run-id]:not([hidden])').length,
      selected: document.querySelector('#runs li.selected')?.textContent.includes('A') === true,
      chatOrder,
      running,
      concurrent,
      restoredProgress,
      finished,
    };
    first().click();
    await waitFor(() => report.hidden === true);
    const closed = {
      reportHidden: report.hidden,
      visibleRuns: document.querySelectorAll('#runs li[data-run-id]:not([hidden])').length,
    };
    const second = [...document.querySelectorAll('#runs li[data-run-id]')].find((li) => li.textContent.includes('B'));
    second.click();
    await waitFor(() => report.hidden === false && report.textContent.includes('B结论'));
    const kvText = [...report.querySelectorAll('.kv')].map((node) => node.textContent).join('|');
    const questionEl = second?.querySelector('.run-question');
    const secondOpen = {
      reportHidden: report.hidden,
      visibleRuns: document.querySelectorAll('#runs li[data-run-id]:not([hidden])').length,
      selected: document.querySelector('#runs li.selected')?.textContent.includes('B') === true,
      databaseNoticeShown: report.textContent.includes('数据库查询不可用'),
      usageShown: kvText.includes('轮次') && kvText.includes('消耗 Token') && kvText.includes('12,345'),
      questionShown: Boolean(questionEl?.textContent.includes('登录后用户列表一直报错')),
      questionTruncated: Boolean(questionEl && questionEl.scrollWidth > questionEl.clientWidth + 1),
      questionTooltip: (questionEl?.title?.length ?? 0) > 40,
    };
    const message = document.getElementById('history-message');
    const chatB = report.querySelector('.chat-panel');
    const inputB = chatB?.querySelector('.chat-input');
    const sendB = chatB?.querySelector('.chat-input-row button');
    let appliedFollowUp = null;
    if (inputB && sendB) {
      inputB.value = '有修改时继续诊断';
      sendB.click();
      await waitFor(() => report.textContent.includes('继续诊断：有修改时继续诊断'));
      const sendAfter = report.querySelector('.chat-panel .chat-input-row button');
      appliedFollowUp = {
        succeeded: report.textContent.includes('继续诊断：有修改时继续诊断'),
        errorShown: message.textContent.includes('继续诊断失败'),
        buttonEnabled: Boolean(sendAfter && !sendAfter.disabled),
        buttonLabel: sendAfter?.textContent ?? '',
      };
    }
    return { initial, opened, closed, secondOpen, appliedFollowUp };
  })()`;

  const child = spawn(electronPath, [
    MAIN, '--smoke', '--port', '0',
    '--config-dir', path.join(DIR, 'configs'),
    '--runs-dir', path.join(DIR, 'runs'),
    '--smoke-ui-eval', Buffer.from(uiScript).toString('base64'),
  ], { env: { ...process.env, DC_MOCK_FOLLOWUP_DELAY_MS: '4000' } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill(); resolve(-1); }, 50_000);
    child.on('close', (exitCode) => { clearTimeout(timer); resolve(exitCode); });
  });

  assert.equal(code, 0, `electron exited ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.match(stdout, /SMOKE_OK/);
  const match = stdout.match(/SMOKE_RESULT (\{.*\})/);
  const smoke = JSON.parse(match[1]);
  const { opened, ...restResult } = smoke.uiEvalResult;
  assert.ok(opened.restoredProgress?.steps > 0, JSON.stringify(opened));
  assert.ok(
    opened.restoredProgress?.labels?.some((label) => label.includes('整理上一轮诊断')),
    JSON.stringify(opened.restoredProgress),
  );
  assert.ok(
    opened.restoredProgress?.labels?.some((label) => label.includes('AI 正在继续分析') || label.includes('AI 正在思考')),
    JSON.stringify(opened.restoredProgress),
  );
  assert.ok(
    opened.restoredProgress?.labels?.some((label) => label.includes('保留上一轮工作区修改')),
    JSON.stringify(opened.restoredProgress),
  );
  assert.equal(opened.restoredProgress?.sendDisabled, true);
  assert.equal(opened.restoredProgress?.inputDisabled, true);
  assert.equal(opened.restoredProgress?.inputValue, '补充信息');
  assert.equal(opened.concurrent?.ok, false);
  assert.match(opened.concurrent?.message ?? '', /正在继续诊断中/);
  delete opened.restoredProgress;
  delete opened.concurrent;
  assert.deepEqual({ opened, ...restResult }, {
    initial: { reportHidden: true, visibleRuns: 2 },
    opened: {
      reportHidden: false,
      visibleRuns: 1,
      selected: true,
      chatOrder: true,
      running: { disabled: true, inputDisabled: true, label: '继续诊断中…' },
      finished: { enabled: true, label: '继续诊断', text: true },
    },
    closed: { reportHidden: true, visibleRuns: 2 },
    secondOpen: {
      reportHidden: false,
      visibleRuns: 1,
      selected: true,
      databaseNoticeShown: true,
      usageShown: true,
      questionShown: true,
      questionTruncated: true,
      questionTooltip: true,
    },
    appliedFollowUp: {
      succeeded: true,
      errorShown: false,
      buttonEnabled: true,
      buttonLabel: '继续诊断',
    },
  });
});

test('saving config persists the current browser URL input', {
  skip: available ? false : 'Electron binary is not installed',
  timeout: 60_000,
}, async (t) => {
  const DIR = tempDir('electron-profile-save-url');
  await rm(DIR, { recursive: true, force: true });
  await mkdir(path.join(DIR, 'configs'), { recursive: true });
  t.after(async () => { await rm(DIR, { recursive: true, force: true }); });

  const uiScript = `(async () => {
    const waitFor = async (fn, timeout = 6000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (fn()) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return false;
    };
    document.getElementById('browser-url').value = 'http://localhost:6001';
    document.getElementById('config-form').requestSubmit();
    await waitFor(() => (document.getElementById('config-message')?.textContent ?? '').includes('已保存'));
    const config = await window.dc.invoke('dc:config', { action: 'get' });
    return {
      frontendUrl: config.workspace.frontendUrl,
      message: document.getElementById('config-message')?.textContent ?? '',
    };
  })()`;

  const child = spawn(electronPath, [
    MAIN, '--smoke', '--port', '0',
    '--config-dir', path.join(DIR, 'configs'),
    '--runs-dir', path.join(DIR, 'runs'),
    '--smoke-ui-eval', Buffer.from(uiScript).toString('base64'),
  ], { env: { ...process.env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill(); resolve(-1); }, 50_000);
    child.on('close', (exitCode) => { clearTimeout(timer); resolve(exitCode); });
  });

  assert.equal(code, 0, `electron exited ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.match(stdout, /SMOKE_OK/);
  const match = stdout.match(/SMOKE_RESULT (\{.*\})/);
  const smoke = JSON.parse(match[1]);
  assert.equal(smoke.uiEvalResult.frontendUrl, 'http://localhost:6001');
  assert.match(smoke.uiEvalResult.message, /已保存/);
});

test('diagnoses multiple requests concurrently and keeps running ones when clearing', {
  skip: available ? false : 'Electron binary is not installed',
  timeout: 90_000,
}, async (t) => {
  const DIR = tempDir('electron-multi-diagnose');
  await rm(DIR, { recursive: true, force: true });
  await mkdir(path.join(DIR, 'configs'), { recursive: true });
  t.after(async () => { await rm(DIR, { recursive: true, force: true }); });

  const server = http.createServer((req, res) => {
    if (req.url === '/page') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end('<!doctype html><html><body><h2>multi diagnose</h2></body></html>');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ path: req.url, ok: true }));
  });
  server.listen(0);
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const pageScript = `(async () => {
    await Promise.all([
      fetch('/api/one').then((response) => response.text()),
      fetch('/api/two').then((response) => response.text()),
    ]);
    return 'fetched';
  })()`;

  const uiScript = `(async () => {
    const waitFor = async (fn, timeout = 20000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (fn()) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return false;
    };
    document.querySelector('[data-tab="requests"]').click();
    const find = (suffix) => [...document.querySelectorAll('#requests li')]
      .find((li) => li.querySelector('.url')?.textContent.includes(suffix));
    await waitFor(() => Boolean(find('/api/one')) && Boolean(find('/api/two')));

    const diagnoseButton = document.getElementById('diagnose-request');
    find('/api/one').click();
    document.getElementById('triage-details').open = true;
    document.querySelector('#triage-fields select[data-triage-key="environment"]').value = 'deploy-only';
    diagnoseButton.click();
    find('/api/two').click();
    diagnoseButton.click();

    const running = [...document.querySelectorAll('#requests .diagnose-state')]
      .map((node) => node.textContent);

    document.getElementById('clear-requests').click();
    await waitFor(() => Boolean(find('/api/one')) && Boolean(find('/api/two')), 5000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const afterClear = {
      count: document.querySelectorAll('#requests li').length,
      keptOne: Boolean(find('/api/one')),
      keptTwo: Boolean(find('/api/two')),
    };

    await waitFor(() => {
      const markers = [...document.querySelectorAll('#requests .diagnose-state')];
      return markers.length === 2 && markers.every((node) => node.textContent.includes('诊断完成'));
    }, 30000);
    const done = [...document.querySelectorAll('#requests .diagnose-state')]
      .map((node) => node.textContent);

    const runId = () => {
      const text = document.getElementById('diagnose-result')?.textContent ?? '';
      return (text.match(/Run ([A-Za-z0-9._-]+)/) ?? [])[1] ?? null;
    };

    find('/api/one').click();
    await waitFor(() => (
      document.getElementById('request-title')?.textContent.includes('/api/one')
      && document.getElementById('diagnose-result')?.hidden === false
    ));
    const toggle = document.getElementById('detail-overview-toggle');
    const body = document.getElementById('detail-overview-body');
    const detail = document.getElementById('request-detail');
    const beforeCollapse = body?.hidden === false;
    toggle?.click();
    const collapsed = body?.hidden === true;
    const collapsedChevron = toggle?.querySelector('.overview-chevron')?.textContent === '▸';
    const collapsedClass = detail?.classList.contains('collapsed') === true;
    toggle?.click();
    const expanded = body?.hidden === false;
    const first = {
      title: document.getElementById('request-title')?.textContent ?? '',
      hasResult: document.getElementById('diagnose-result')?.hidden === false,
      runId: runId(),
      progressHidden: document.getElementById('diagnose-progress')?.hidden === true,
      triageShown: (document.getElementById('diagnose-result')?.textContent ?? '').includes('仅部署环境复现'),
      overviewToggle: { beforeCollapse, collapsed, collapsedChevron, collapsedClass, expanded },
    };

    find('/api/two').click();
    await waitFor(() => (
      document.getElementById('request-title')?.textContent.includes('/api/two')
      && document.getElementById('diagnose-result')?.hidden === false
    ));
    const second = {
      title: document.getElementById('request-title')?.textContent ?? '',
      hasResult: document.getElementById('diagnose-result')?.hidden === false,
      runId: runId(),
    };

    document.getElementById('clear-requests').click();
    await waitFor(() => document.querySelectorAll('#requests li').length === 0, 5000);

    return {
      running,
      afterClear,
      done,
      first,
      second,
      differentRuns: Boolean(first.runId && second.runId && first.runId !== second.runId),
      clearedAfterDone: document.querySelectorAll('#requests li').length === 0,
    };
  })()`;

  const child = spawn(electronPath, [
    MAIN, '--smoke', '--port', '0',
    `--smoke-url=${baseUrl}/page`,
    `--smoke-eval=${Buffer.from(pageScript).toString('base64')}`,
    `--smoke-ui-eval-after=${Buffer.from(uiScript).toString('base64')}`,
    '--config-dir', path.join(DIR, 'configs'),
    '--runs-dir', path.join(DIR, 'runs'),
  ], { env: { ...process.env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill(); resolve(-1); }, 80_000);
    child.on('close', (exitCode) => { clearTimeout(timer); resolve(exitCode); });
  });

  assert.equal(code, 0, `electron exited ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.match(stdout, /SMOKE_OK/);
  const match = stdout.match(/SMOKE_RESULT (\{.*\})/);
  assert.ok(match, `missing SMOKE_RESULT\n${stdout}`);
  const smoke = JSON.parse(match[1]);
  const result = smoke.uiEvalAfterResult;
  assert.ok(result, JSON.stringify(smoke));
  assert.deepEqual(result.running, ['（诊断中）', '（诊断中）']);
  assert.deepEqual(result.afterClear, { count: 2, keptOne: true, keptTwo: true });
  assert.deepEqual(result.done, ['（诊断完成）', '（诊断完成）']);
  assert.match(result.first.title, /\/api\/one/);
  assert.match(result.second.title, /\/api\/two/);
  assert.equal(result.first.hasResult, true);
  assert.equal(result.first.progressHidden, true);
  assert.deepEqual(result.first.overviewToggle, {
    beforeCollapse: true,
    collapsed: true,
    collapsedChevron: true,
    collapsedClass: true,
    expanded: true,
  });
  assert.equal(result.first.triageShown, true);
  assert.equal(result.second.hasResult, true);
  assert.equal(result.differentRuns, true);
  assert.equal(result.clearedAfterDone, true);
});

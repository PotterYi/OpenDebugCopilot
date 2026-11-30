import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { killProcessTree, waitForExit } from './dev-server.mjs';
import { createVerifyOutputScanner } from '../../core/verify-output.mjs';

const COMMAND_NOT_FOUND_RE = /(?:is not recognized as an internal or external command|不是内部或外部命令|command not found|not found: command)/i;

function missingCommandFromOutput(command, output) {
  const text = String(output ?? '');
  const quoted = /["']([^"']+)["']\s*(?:不是|is not recognized)/i.exec(text);
  if (quoted) return quoted[1].split('/').pop().split(String.fromCharCode(92)).pop();
  const sh = /([A-Za-z0-9_./-]+):\s*(?:command not found|not found)/i.exec(text);
  if (sh) return sh[1].split('/').pop().split(String.fromCharCode(92)).pop();
  return String(command ?? '').trim().split(/\s+/)[0] || null;
}

function firstShellToken(command) {
  const text = String(command ?? '').trim();
  const quoted = /^"([^"]+)"/.exec(text) || /^'([^']+)'/.exec(text);
  if (quoted) return quoted[1];
  return text.split(/\s+/)[0] || '';
}

function missingExecutable(command, cwd) {
  const text = String(command ?? '').trim();
  if (!text || /[;&|<>$`()]/.test(text)) return null;
  const token = firstShellToken(text);
  if (!token || token.includes('=')) return null;
  if (token.includes('/') || token.includes(String.fromCharCode(92))) {
    const target = path.resolve(cwd ?? process.cwd(), token);
    try {
      accessSync(target, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
      return null;
    } catch {
      return path.basename(token);
    }
  }
  const probe = process.platform === 'win32' ? 'where' : 'which';
  const result = spawnSync(probe, [token], { windowsHide: true, timeout: 4000, stdio: 'ignore' });
  if (result.error) return null;
  return result.status === 0 ? null : token;
}

function detectEnvironmentUnavailable({ command, exitCode, output }) {
  const text = String(output ?? '');
  const missing = exitCode === 9009 || exitCode === 127
    || COMMAND_NOT_FOUND_RE.test(text)
    || /not recognized as a name of a cmdlet|The system cannot find the path specified/i.test(text);
  if (!missing) return null;
  const name = missingCommandFromOutput(command, text);
  return {
    unavailable: true,
    unavailableReason: name ? `验证环境缺少 ${name}` : '验证环境缺少所需命令',
    missingCommand: name,
  };
}

/**
 * Run the user-configured verification command once, with a hard timeout.
 * Output is capped so a noisy build cannot exhaust memory or the IPC payload.
 *
 * @param {{
 *   command: string,
 *   cwd: string,
 *   timeoutMs?: number,
 *   maxOutputBytes?: number,
 *   phase?: 'build' | 'test' | null
 * }} options
 */
export async function runVerifyCommand({
  command,
  cwd,
  timeoutMs = 120_000,
  maxOutputBytes = 256 * 1024,
  phase = null,
}) {
  const startedAt = Date.now();
  const scanner = createVerifyOutputScanner({ phase, command });
  const missing = missingExecutable(command, cwd);
  if (missing) {
    return {
      ok: false,
      unavailable: true,
      unavailableReason: `验证环境缺少 ${missing}`,
      missingCommand: missing,
      exitCode: null,
      signal: null,
      timedOut: false,
      durationMs: Date.now() - startedAt,
      command,
      cwd,
      output: `验证环境缺少 ${missing}`,
      truncated: false,
      outputTruncated: false,
      suspicions: [],
      testSummary: null,
      error: null,
    };
  }
  let child;
  try {
    child = spawn(command, {
      cwd,
      env: { ...process.env, FORCE_COLOR: '0', BROWSER: 'none' },
      shell: true,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      durationMs: Date.now() - startedAt,
      command,
      cwd,
      output: `启动失败：${error?.message ?? error}`,
      truncated: false,
    };
  }

  let output = '';
  let truncated = false;
  let timedOut = false;
  const append = (chunk) => {
    const text = chunk.toString('utf8');
    scanner.push(text);
    output += text;
    if (output.length > maxOutputBytes) {
      output = output.slice(output.length - maxOutputBytes);
      truncated = true;
    }
  };
  child.stdout?.setEncoding?.('utf8');
  child.stderr?.setEncoding?.('utf8');
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);

  const exit = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid).catch(() => {});
    }, timeoutMs);
    child.once('exit', (code, signal) => finish({ code, signal }));
    child.once('error', (error) => finish({ error }));
  });

  if (timedOut && child.exitCode === null && child.signalCode === null) {
    const exited = await waitForExit(child, 2_000);
    if (!exited && process.platform !== 'win32' && child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // process already gone
      }
      await waitForExit(child, 1_000);
    }
  }

  const ok = !timedOut && exit.code === 0;
  const analysis = scanner.finish();
  const environment = detectEnvironmentUnavailable({ command, exitCode: exit.code ?? null, output });
  return {
    ok,
    ...(environment ?? {}),
    exitCode: exit.code ?? null,
    signal: exit.signal ?? null,
    timedOut,
    durationMs: Date.now() - startedAt,
    command,
    cwd,
    output,
    truncated,
    outputTruncated: truncated,
    suspicions: ok ? analysis.suspicions : [],
    testSummary: analysis.testSummary,
    error: exit.error?.message ?? null,
  };
}

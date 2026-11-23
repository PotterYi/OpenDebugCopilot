#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../core/config.mjs';
import { createDatabaseStore } from '../core/database-store.mjs';
import { createStore } from '../core/store.mjs';
import { createDiagnosisMemoryStore, projectIdentityForWorkspace } from '../core/diagnosis-memory.mjs';
import { loadScenario, resolveScenarioPaths } from '../core/scenario.mjs';
import { selectDriver } from '../driver/index.mjs';
import { UsageError, toErrorPayload } from '../core/errors.mjs';
import { TRIAGE_OPTIONS, normalizeTriage, triageSummary } from '../core/triage.mjs';
import { runDiagnosis } from '../diagnose/run.mjs';
import { createMockAgent } from '../agent/mock.mjs';
import { createClaudeAgent } from '../agent/claude.mjs';
import { startWeb } from './web.mjs';
import { log, setLogFile } from '../core/logger.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const CONFIG_PATH = path.join(ROOT, 'configs', 'default.json');

function cliToolMode(workspace = {}) {
  const mode = workspace.agent?.toolMode;
  if (['readonly', 'sandbox', 'full'].includes(mode)) return mode;
  return workspace.agent?.sandbox === false ? 'readonly' : 'sandbox';
}

/** Full-permission CLI mode asks before every built-in write/command. */
function createCliBashApprover() {
  return async ({ command, safe } = {}) => {
    if (safe) return true;
    if (!process.stdin.isTTY) {
      log.error(`[bash] 非交互模式拒绝非构建/测试命令：${command}`);
      return false;
    }
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const answer = await rl.question(`[确认] 允许执行非构建/测试命令？\n${command}\n[y/N] `);
      return /^y(?:es)?$/i.test(answer.trim());
    } finally {
      rl.close();
    }
  };
}

const HELP = `DebugCopilot CLI

Usage:
  node src/app/cli.mjs run <scenario.json> [options]
  node src/app/cli.mjs serve [options]

Serve options:
  --port <n>        WebUI port (default: 7080; 0 = random)
  --host <addr>     Bind address (default: 127.0.0.1)
  --runs-dir <dir>  Run history directory (default: runs)
  --config-dir <dir> Config directory (default: configs)

Options:
  --check           Validate the scenario and stop (no request is fired)
  --mock            Run with the deterministic mock diagnoser
  --model <name>    Model for the live Claude agent
  --max-turns <n>   Max model turns for one live diagnosis (omit = unlimited)
  --budget-usd <n>  Cost cap for one live diagnosis (SDK maxBudgetUsd)
  --recheck <n>     Run consistency recheck n times (default: 1)
  --no-memory       Disable project diagnosis memory for this run
  -q, --question    Symptom description used by the diagnoser
  --triage <kv>     Pre-diagnosis answers: environment=deploy-only,scope=endpoint,change=dependency
  --triage-note <text>  Optional note attached to --triage
  --triage-file <path>  JSON file with triage answers (alternative to --triage)
  --symptom <status>    Symptom verification: pending | passed | failed | skipped
  --symptom-note <text> Optional note attached to --symptom
  --workspace <mode>  Workspace decision: keep | discard (required without a TTY)
  --keep-workspace  Shorthand for --workspace=keep
  --discard-workspace  Shorthand for --workspace=discard
  --runs-dir <dir>  Directory for run artifacts (default: runs)
  --json            Print the result as JSON
  -h, --help        Show this help
  -v, --version     Show version

Exit codes:
  0  success
  1  internal error
  2  usage error
  3  scenario or preflight error
  4  feature not implemented yet
  5  workspace decision required in non-interactive mode`;

async function readVersion(root) {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  return pkg.version ?? '0.0.0';
}

export function parseArgv(argv) {
  const command = argv[0];
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    return { command: 'help' };
  }
  if (command === 'version' || command === '--version' || command === '-v') {
    return { command: 'version' };
  }
  if (command === 'serve') {
    const opts = { command: 'serve', port: 7080, host: '127.0.0.1', runsDir: undefined, configDir: undefined };
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i];
      if (arg === '-h' || arg === '--help') return { command: 'help' };
      const value = argv[i + 1];
      if (arg === '--port') {
        if (value === undefined) throw new UsageError('--port requires a value');
        i += 1;
        opts.port = Number(value);
        if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
          throw new UsageError('--port must be an integer between 0 and 65535');
        }
      } else if (arg === '--host') {
        if (value === undefined) throw new UsageError('--host requires a value');
        i += 1;
        opts.host = value;
      } else if (arg === '--runs-dir') {
        if (value === undefined) throw new UsageError('--runs-dir requires a value');
        i += 1;
        opts.runsDir = value;
      } else if (arg === '--config-dir') {
        if (value === undefined) throw new UsageError('--config-dir requires a value');
        i += 1;
        opts.configDir = value;
      } else {
        throw new UsageError(`Unknown option for serve: ${arg}`);
      }
    }
    return opts;
  }
  if (command !== 'run') {
    throw new UsageError(`Unknown command: ${command}`);
  }

  const opts = {
    command: 'run',
    scenarioPath: undefined,
    mock: false,
    check: false,
    recheck: 1,
    json: false,
    question: '',
    triage: undefined,
    triageNote: '',
    triageFile: undefined,
    symptomStatus: 'pending',
    symptomNote: null,
    runsDir: undefined,
    model: undefined,
    maxTurns: undefined,
    budgetUsd: undefined,
    workspaceDecision: undefined,
    noMemory: false,
  };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') return { command: 'help' };
    if (arg === '--mock') {
      opts.mock = true;
    } else if (arg === '--check') {
      opts.check = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--no-memory') {
      opts.noMemory = true;
    } else if (arg === '--question' || arg === '-q') {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError('--question requires a value');
      i += 1;
      opts.question = value;
    } else if (arg.startsWith('--question=')) {
      opts.question = arg.slice('--question='.length);
    } else if (arg === '--triage') {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError('--triage requires key=value pairs');
      i += 1;
      opts.triage = parseTriageSpec(value);
    } else if (arg.startsWith('--triage=')) {
      opts.triage = parseTriageSpec(arg.slice('--triage='.length));
    } else if (arg === '--triage-note') {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError('--triage-note requires a value');
      i += 1;
      opts.triageNote = value;
    } else if (arg.startsWith('--triage-note=')) {
      opts.triageNote = arg.slice('--triage-note='.length);
    } else if (arg === '--triage-file') {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError('--triage-file requires a path');
      i += 1;
      opts.triageFile = value;
    } else if (arg.startsWith('--triage-file=')) {
      opts.triageFile = arg.slice('--triage-file='.length);
    } else if (arg === '--symptom') {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError('--symptom requires a status');
      i += 1;
      opts.symptomStatus = parseSymptomStatus(value);
    } else if (arg.startsWith('--symptom=')) {
      opts.symptomStatus = parseSymptomStatus(arg.slice('--symptom='.length));
    } else if (arg === '--symptom-note') {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError('--symptom-note requires a value');
      i += 1;
      opts.symptomNote = value;
    } else if (arg.startsWith('--symptom-note=')) {
      opts.symptomNote = arg.slice('--symptom-note='.length);
    } else if (arg === '--model') {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError('--model requires a value');
      i += 1;
      opts.model = value;
    } else if (arg.startsWith('--model=')) {
      opts.model = arg.slice('--model='.length);
    } else if (arg === '--max-turns') {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError('--max-turns requires a value');
      i += 1;
      opts.maxTurns = Number(value);
      if (!Number.isInteger(opts.maxTurns) || opts.maxTurns < 1) {
        throw new UsageError('--max-turns must be a positive integer');
      }
    } else if (arg.startsWith('--max-turns=')) {
      opts.maxTurns = Number(arg.slice('--max-turns='.length));
      if (!Number.isInteger(opts.maxTurns) || opts.maxTurns < 1) {
        throw new UsageError('--max-turns must be a positive integer');
      }
    } else if (arg === '--budget-usd') {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError('--budget-usd requires a value');
      i += 1;
      opts.budgetUsd = Number(value);
      if (!Number.isFinite(opts.budgetUsd) || opts.budgetUsd <= 0) {
        throw new UsageError('--budget-usd must be a positive number');
      }
    } else if (arg.startsWith('--budget-usd=')) {
      opts.budgetUsd = Number(arg.slice('--budget-usd='.length));
      if (!Number.isFinite(opts.budgetUsd) || opts.budgetUsd <= 0) {
        throw new UsageError('--budget-usd must be a positive number');
      }
    } else if (arg === '--runs-dir') {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError('--runs-dir requires a value');
      i += 1;
      opts.runsDir = value;
    } else if (arg.startsWith('--runs-dir=')) {
      opts.runsDir = arg.slice('--runs-dir='.length);
      opts.json = true;
    } else if (arg === '--recheck') {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError('--recheck requires a value');
      i += 1;
      opts.recheck = parseRecheck(value);
    } else if (arg.startsWith('--recheck=')) {
      opts.recheck = parseRecheck(arg.slice('--recheck='.length));
    } else if (arg === '--keep-workspace') {
      opts.workspaceDecision = 'keep';
    } else if (arg === '--discard-workspace') {
      opts.workspaceDecision = 'discard';
    } else if (arg === '--workspace') {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError('--workspace requires keep or discard');
      i += 1;
      opts.workspaceDecision = parseWorkspaceDecision(value);
    } else if (arg.startsWith('--workspace=')) {
      opts.workspaceDecision = parseWorkspaceDecision(arg.slice('--workspace='.length));
    } else if (arg.startsWith('-')) {
      throw new UsageError(`Unknown option: ${arg}`);
    } else if (opts.scenarioPath === undefined) {
      opts.scenarioPath = arg;
    } else {
      throw new UsageError(`Unexpected argument: ${arg}`);
    }
  }

  if (!opts.scenarioPath) {
    throw new UsageError('Missing scenario path. Usage: run <scenario.json> [options]');
  }
  return opts;
}

function parseRecheck(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 10) {
    throw new UsageError('--recheck must be an integer between 1 and 10');
  }
  return n;
}

function parseSymptomStatus(value) {
  const aliases = { verified: 'passed', unverified: 'pending', passed: 'passed', failed: 'failed', skipped: 'skipped', pending: 'pending' };
  const status = aliases[String(value ?? '').trim().toLowerCase()];
  if (!status) {
    throw new UsageError('--symptom must be pending, passed/verified, failed or skipped');
  }
  return status;
}

function parseTriageSpec(value) {
  const answers = {};
  for (const pair of String(value ?? '').split(',')) {
    const text = pair.trim();
    if (!text) continue;
    const index = text.indexOf('=');
    if (index <= 0) throw new UsageError('--triage expects key=value pairs');
    const key = text.slice(0, index).trim();
    const answer = text.slice(index + 1).trim();
    const options = TRIAGE_OPTIONS[key];
    if (!options) throw new UsageError(`unknown triage key: ${key}`);
    if (!options.some((option) => option.value === answer)) {
      throw new UsageError(`invalid triage value for ${key}: ${answer}`);
    }
    answers[key] = answer;
  }
  if (Object.keys(answers).length === 0) {
    throw new UsageError('--triage requires at least one answer');
  }
  return answers;
}

function parseWorkspaceDecision(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!['keep', 'discard'].includes(text)) {
    throw new UsageError('--workspace must be keep or discard');
  }
  return text;
}

function buildSummary(scenario, driver, opts) {
  const paths = resolveScenarioPaths(scenario);
  return {
    name: scenario.name,
    driver: driver.kind,
    baseUrl: scenario.baseUrl ?? null,
    logfiles: paths.logfiles,
    sourceRoot: paths.sourceRoot,
    parser: scenario.parser,
    marker: scenario.marker,
    window: scenario.window,
    mode: 'check',
    recheck: opts.recheck,
    status: 'validated',
    note: 'no request fired (check mode)',
  };
}

function formatMarker(marker) {
  if (marker.mode === 'none') return 'none';
  const target = marker.mode === 'header' ? marker.header : marker.bodyField;
  return `${marker.mode}(${target})`;
}

function graphSummaryLine(graph) {
  if (!graph) return 'disabled';
  if (!graph.available) return `unavailable (${graph.status ?? 'unknown'})`;
  const summary = graph.summary ?? {};
  return `${graph.status ?? 'available'} · ${summary.nodes ?? 0} nodes / ${summary.edges ?? 0} edges`
    + `${graph.stale ? ' · stale' : ''}`;
}

function printDiagnosis(result, runDir, root, { workspaceUndecided = false } = {}) {
  const relative = path.relative(root, runDir).split(path.sep).join('/');
  const logs = result.logs;
  const workspace = result.agent?.workspaceSession;
  const lines = [
    'DebugCopilot · diagnosis',
    `  Run ID     : ${result.meta.runId}`,
    `  Scenario   : ${result.meta.scenario} (${result.target.driver})`,
    `  Agent      : ${result.meta.agent} (${result.meta.mode})`,
    `  Question   : ${result.meta.question || '(none)'}`,
    `  Triage     : ${triageSummary(result.meta.triage)}`,
    `  Memory     : ${result.meta.memory?.enabled
      ? `${result.meta.memory.noteCount ?? 0} note(s)${result.meta.memory.projectName ? ` · ${result.meta.memory.projectName}` : ''}`
      : 'off'}`,
    `  Symptom    : ${result.meta.symptomStatus ?? 'pending'}`,
    `  VerifyLevel: ${result.meta.verificationLevel ?? 'unverified'}`,
    `  Status     : ${result.gates.ok ? 'gates ok' : 'gates failed'}`,
    `  Conclusion : ${result.agent.conclusion}`,
    ...(typeof result.agent.confidence === 'number'
      ? [`  Confidence : ${result.agent.confidence.toFixed(2)}（模型自评，未校准）`]
      : []),
    ...(Array.isArray(result.agent.rejectedHypotheses) && result.agent.rejectedHypotheses.length
      ? result.agent.rejectedHypotheses.map(
          (item) => `  Rejected   : ${item.hypothesis} <- ${(item.refutedBy ?? []).map((ref) => `${ref.type}:${ref.ref}`).join(',')}`,
        )
      : [
          `  Rejected   : ${result.agent.noRejectedHypothesesReason
            ? `none (${result.agent.noRejectedHypothesesReason})`
            : '未披露（自检会标记 hypothesis-disclosure）'}`,
        ]),
    `  Actions    : ${result.agent.actions?.length ?? 0}`,
    ...(Array.isArray(result.agent.actions) && result.agent.actions.length
      ? result.agent.actions.map((action) => `  Action     : [${action.type}] ${action.summary} · ${action.execution?.status ?? 'pending'}`)
      : []),
    `  Logs       : ${logs.count} record(s), marker ${logs.markerMatched ? 'matched' : `not matched (${logs.waitedMs}ms)`}`,
    `  Correlation: ${result.logs?.correlation?.strategy ?? 'none'}${result.logs?.correlation?.matchedId ? ` (${result.logs.correlation.matchedId})` : ''} · strength=${result.logs?.correlation?.strength ?? 'none'}${result.logs?.correlation?.caveat ? ` · ${result.logs.correlation.caveat}` : ''}`,
    `  Graph      : ${graphSummaryLine(result.meta.graph)}`,
    `  Recheck    : ${result.recheck ? `${result.recheck.verdict} (${result.recheck.runs} runs, 一致不等于正确)` : 'off'}`,
    ...(result.agent?.verification
      ? [
          `  Build      : ${result.agent.verification.buildStatus ?? result.agent.verification.status}${result.agent.verification.mode ? ` (${result.agent.verification.mode})` : ''}`,
          `  Tests      : ${result.agent.verification.testStatus ?? 'skipped'}${result.agent.verification.testStatus === 'failed'
            ? (result.agent.verification.testBlocking ? ' (blocking)' : ' (advisory)')
            : (result.agent.verification.testRequired ? ' (required)' : ' (advisory)')}`,
          ...(result.agent.verification.testReason ? [`  TestInfo   : ${result.agent.verification.testReason}`] : []),
          ...(result.agent.verification.error ? [`  VerifyErr  : ${result.agent.verification.error}`] : []),
          ...(result.agent.verification.testError ? [`  TestErr    : ${result.agent.verification.testError}`] : []),
          ...(Array.isArray(result.agent.verification.suspicions) && result.agent.verification.suspicions.length
            ? [`  Suspicion  : ${result.agent.verification.suspicions.length} 条（${result.agent.verification.suspicions.slice(0, 3).map((item) => `[${item.phase}] ${item.line}`).join('；')}）`]
            : []),
          ...(result.agent.verification.repair?.attempted
            ? [
                `  Repair     : ${result.agent.verification.repair.attempts ?? '?'}/${result.agent.verification.repair.maxAttempts ?? '?'} 次，${result.agent.verification.repair.finalStatus === 'passed' ? '最终通过' : '仍失败'}`,
                ...(result.agent.verification.repair.failure?.errorLines?.length
                  ? [`  RepairErr  : ${result.agent.verification.repair.failure.errorLines.slice(0, 3).join('；')}`]
                  : []),
              ]
            : []),
        ]
      : []),
    ...(workspace
      ? [
          `  Workspace  : ${workspace.status ?? 'unknown'}`
            + `${workspaceUndecided ? '（非交互模式默认丢弃；请显式传 --workspace=keep|discard）' : ''}`,
        ]
      : []),
    `  Result     : ${relative}/result.json`,
    `  Report     : ${relative}/report.md`,
  ];
  console.log(lines.join('\n'));
}

function printHuman(summary) {
  const lines = [
    'DebugCopilot · scenario check',
    `  Scenario : ${summary.name}`,
    `  Driver   : ${summary.driver}`,
    `  Base URL : ${summary.baseUrl ?? '(none)'}`,
    `  Logfiles : ${summary.logfiles.length ? summary.logfiles.join(', ') : '(none)'}`,
    `  Source   : ${summary.sourceRoot ?? '(none)'}`,
    `  Parser   : ${summary.parser.preset ?? summary.parser.regex}`,
    `  Marker   : ${formatMarker(summary.marker)}`,
    `  Window   : -${summary.window.beforeMs}ms / +${summary.window.afterMs}ms`,
    `  Mode     : ${summary.mode}`,
    `  Recheck  : ${summary.recheck}`,
    `  Status   : ${summary.status} — ${summary.note}`,
  ];
  console.log(lines.join('\n'));
}

/**
 * @param {string[]} argv
 * @param {{ root?: string }} [options]
 * @returns {Promise<number>} exit code
 */
export async function main(argv = process.argv.slice(2), { root = ROOT } = {}) {
  if (!process.env.DC_LOG_FILE) {
    try {
      setLogFile(path.join(root, 'logs', 'debugcopilot.log'));
    } catch {
      // file logging is optional
    }
  }
  let parsed = null;
  try {
    parsed = parseArgv(argv);
    if (parsed.command === 'help') {
      console.log(HELP);
      return 0;
    }
    if (parsed.command === 'version') {
      console.log(await readVersion(root));
      return 0;
    }
    if (parsed.command === 'serve') {
      const handle = await startWeb({
        root,
        host: parsed.host,
        port: parsed.port,
        runsDir: parsed.runsDir ? path.resolve(parsed.runsDir) : undefined,
        configDir: parsed.configDir ? path.resolve(parsed.configDir) : undefined,
      });
      console.log(`DebugCopilot WebUI: ${handle.url}`);
      await new Promise((resolve) => {
        const stop = async () => {
          await handle.close();
          resolve();
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return 0;
    }

    const config = await loadConfig(path.join(root, 'configs', 'default.json'));
    const scenario = await loadScenario(parsed.scenarioPath, { config });
    const driver = selectDriver(scenario);

    if (parsed.check) {
      const summary = buildSummary(scenario, driver, parsed);
      if (parsed.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        printHuman(summary);
      }
      return 0;
    }

    const paths = resolveScenarioPaths(scenario);
    const workspace = await createStore({ configDir: path.join(root, 'configs') }).getWorkspace();
    const toolMode = cliToolMode(workspace);
    const frontendRoot = scenario.frontendSourceRoot
      ? (path.isAbsolute(scenario.frontendSourceRoot)
        ? scenario.frontendSourceRoot
        : path.resolve(scenario.dir ?? root, scenario.frontendSourceRoot))
      : null;
    const allowedRoots = [
      paths.sourceRoot,
      frontendRoot,
      ...(scenario.extraSourceRoots ?? []).map((entry) => entry.root),
    ]
      .filter(Boolean)
      .map((entry) => (path.isAbsolute(entry) ? entry : path.resolve(scenario.dir ?? root, entry)));
    const writeRoots = [paths.sourceRoot, frontendRoot].filter(Boolean);
    const agent = parsed.mock
      ? createMockAgent()
      : createClaudeAgent({
          model: parsed.model,
          maxTurns: parsed.maxTurns,
          cwd: paths.sourceRoot ?? undefined,
          maxBudgetUsd: parsed.budgetUsd,
          allowedRoots,
          writeRoots,
          toolMode: toolMode === 'full' ? 'full' : 'readonly',
          bashApproval: toolMode === 'full' ? createCliBashApprover() : null,
        });

    // CLI has no safeStorage: encrypted passwords cannot be decrypted here.
    // Connections using passwordEnv still work; the rest are skipped by preflight.
    const databaseConfig = await createDatabaseStore({
      configDir: path.join(root, 'configs'),
    }).getRuntimeConfig();

    if (parsed.triage && parsed.triageFile) {
      throw new UsageError('use either --triage or --triage-file, not both');
    }
    let triage = null;
    if (parsed.triageFile) {
      let content;
      try {
        content = JSON.parse(await readFile(path.resolve(process.cwd(), parsed.triageFile), 'utf8'));
      } catch (error) {
        throw new UsageError(`cannot read --triage-file: ${error?.message ?? error}`);
      }
      triage = normalizeTriage(content);
      if (!triage) throw new UsageError('--triage-file did not contain valid triage answers');
    } else if (parsed.triage || parsed.triageNote) {
      triage = normalizeTriage({
        ...(parsed.triage ? { answers: parsed.triage } : { skipped: true }),
        note: parsed.triageNote,
      });
      if (!triage) throw new UsageError('invalid --triage answers');
    }

    let projectMemory = { enabled: false, reason: 'disabled', notes: [], promptNotes: [] };
    let memoryStore = null;
    let memoryIdentity = null;
    if (!parsed.noMemory) {
      memoryStore = createDiagnosisMemoryStore({ configDir: path.join(root, 'configs') });
      memoryIdentity = await projectIdentityForWorkspace(workspace, { root });
      try {
        projectMemory = await memoryStore.getProject(memoryIdentity);
      } catch (error) {
        log.warn('[memory] unreadable; continuing without project memory:', error?.message ?? error);
      }
    }

    const outcome = await runDiagnosis(scenario, {
      runsDir: parsed.runsDir ? path.resolve(parsed.runsDir) : path.resolve(root, config.runsDir ?? 'runs'),
      question: parsed.question,
      triage,
      symptomStatus: parsed.symptomStatus,
      symptomNote: parsed.symptomNote,
      recheck: parsed.recheck,
      agent,
      // Non-interactive CLI: expose read-only queries only. Writes need the
      // desktop confirmation dialog.
      databases: databaseConfig.connections.map((connection) => ({ ...connection, allowWrite: false })),
      activeDatabaseId: databaseConfig.activeId,
      verifyCommand: workspace.verifyCommand ?? '',
      workspace,
      sandbox: toolMode === 'sandbox' || toolMode === 'full',
      memory: projectMemory,
      onMemory: memoryStore && memoryIdentity
        ? ({ candidates }) => memoryStore.mergeCandidates(memoryIdentity, candidates)
        : null,
      graphsDir: path.join(root, 'configs', 'code-graph'),
    });
    const { result, runDir, workspaceSession } = outcome;
    let workspaceUndecided = false;
    if (workspaceSession) {
      const verification = result.agent?.verification;
      if (verification) {
        const detail = verification.error ?? verification.testError ?? verification.testReason ?? verification.reason;
        const line = `[verify] build=${verification.buildStatus ?? verification.status} tests=${verification.testStatus ?? 'skipped'}${verification.mode ? ` (${verification.mode})` : ''}${detail ? `: ${detail}` : ''}`;
        if (verification.status === 'failed') log.error(line);
        else if (verification.testStatus === 'failed') log.warn(line);
        else log.info(line);
      }
      let keep = false;
      if (parsed.workspaceDecision) {
        keep = parsed.workspaceDecision === 'keep';
        log.info(`[workspace] explicit decision: ${parsed.workspaceDecision}`);
      } else if (process.stdin.isTTY) {
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        try {
          const question = verification?.status === 'failed'
            ? '构建或必需测试失败，仍要保留这些修改？[y/N] '
            : '本次诊断已修改工作区，是否保留这些修改？[y/N] ';
          const answer = await rl.question(question);
          keep = /^y(?:es)?$/i.test(answer.trim());
        } finally {
          rl.close();
        }
      } else {
        workspaceUndecided = true;
        log.error(
          '[workspace] 非交互模式未指定 --workspace=keep|discard，'
            + '本次工作区修改将被丢弃；请显式指定 keep 或 discard',
        );
      }
      if (keep) {
        await workspaceSession.keep();
      } else {
        const discarded = await workspaceSession.discard();
        if (discarded?.conflicts?.length) {
          log.error(`[workspace] 部分文件未回滚：${discarded.conflicts.map((item) => item.file).join('、')}`);
        }
      }
      if (result.agent?.workspaceSession) {
        result.agent.workspaceSession.status = keep ? 'kept' : 'discarded';
        for (const fix of result.agent.fixes ?? []) {
          fix.workspaceApplied = keep;
          fix.pendingDecision = false;
        }
        await writeFile(path.join(runDir, 'result.json'), JSON.stringify(result, null, 2), 'utf8');
      }
    }

    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printDiagnosis(result, runDir, root, { workspaceUndecided });
    }
    return workspaceUndecided ? 5 : 0;
  } catch (err) {
    if (err?.code === 'EADDRINUSE') {
      log.error(`[PORT_IN_USE] ${parsed?.port ?? ''} is already in use; free it or pass --port`);
      return 3;
    }
    const payload = toErrorPayload(err);
    if (process.env.DC_DEBUG) log.debug(err);
    log.error(`[${payload.code}] ${payload.message}`);
    return payload.exitCode;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}

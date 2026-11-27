#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SERVER_INFO = { name: 'codex-bridge', version: '1.0.0' };
const IS_WIN = process.platform === 'win32';

function parseDataDir(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--data_dir=')) return argv[i].slice('--data_dir='.length);
    if (argv[i] === '--data_dir' && argv[i + 1]) return argv[i + 1];
  }
  return path.join(os.tmpdir(), 'codex-bridge');
}

const DATA_DIR = path.resolve(parseDataDir(process.argv.slice(2)));
const JOBS_DIR = path.join(DATA_DIR, 'jobs');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const MAX_CONCURRENT = Math.max(1, Number(process.env.CODEX_BRIDGE_MAX_CONCURRENT || 2));
const MAX_SERIAL = Math.max(1, Number(process.env.CODEX_BRIDGE_MAX_SERIAL || 1));

fs.mkdirSync(JOBS_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });

let cachedCodexPath = null;
const activeJobs = new Map();

function loadModelMap() {
  const raw = process.env.CODEX_BRIDGE_MODEL_MAP;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function resolveModel(explicitModel, taskType) {
  if (explicitModel && typeof explicitModel === 'string') return explicitModel;
  const map = loadModelMap();
  if (taskType && typeof map[taskType] === 'string' && map[taskType]) return map[taskType];
  if (process.env.CODEX_BRIDGE_DEFAULT_MODEL) return process.env.CODEX_BRIDGE_DEFAULT_MODEL;
  return null;
}

function resolveEffort(explicitEffort) {
  if (explicitEffort && typeof explicitEffort === 'string') return explicitEffort;
  if (process.env.CODEX_BRIDGE_DEFAULT_EFFORT) return process.env.CODEX_BRIDGE_DEFAULT_EFFORT;
  return null;
}

function buildChildEnv() {
  return {
    ...process.env,
    TEMP: TMP_DIR,
    TMP: TMP_DIR,
  };
}

async function findOnPath() {
  const cmd = IS_WIN ? 'where.exe' : 'which';
  try {
    const { stdout } = await execFileAsync(cmd, ['codex'], {
      timeout: 5000,
      windowsHide: true,
    });
    for (const line of stdout.split(/\r?\n/)) {
      const candidate = line.trim();
      if (candidate && fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // Not on PATH
  }
  return null;
}

async function resolveCodexCli() {
  if (process.env.CODEX_CLI_PATH) {
    const overridePath = path.resolve(process.env.CODEX_CLI_PATH);
    if (!fs.existsSync(overridePath)) {
      throw new Error(`CODEX_CLI_PATH does not exist: ${overridePath}`);
    }
    return overridePath;
  }
  if (cachedCodexPath && fs.existsSync(cachedCodexPath)) {
    return cachedCodexPath;
  }

  const fromPath = await findOnPath();
  if (fromPath) {
    cachedCodexPath = fromPath;
    return fromPath;
  }

  if (IS_WIN) {
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '(Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation',
        ],
        { timeout: 8000, windowsHide: true },
      );
      const installLoc = stdout.trim();
      if (installLoc) {
        const candidate = path.join(installLoc, 'app', 'resources', 'codex.exe');
        if (fs.existsSync(candidate)) {
          cachedCodexPath = candidate;
          return candidate;
        }
      }
    } catch {
      // Fall through to CODEX_HOME plugin-appserver fallback
    }

    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const fallback = path.join(codexHome, 'plugins', '.plugin-appserver', 'codex.exe');
    if (fs.existsSync(fallback)) {
      cachedCodexPath = fallback;
      return fallback;
    }
  }

  throw new Error(
    'Unable to locate Codex CLI. Ensure `codex` is on PATH, install OpenAI Codex Desktop, or set CODEX_CLI_PATH.',
  );
}

function isBatchFile(exePath) {
  return IS_WIN && /\.(cmd|bat)$/i.test(exePath);
}

function spawnCodex(exePath, args, options) {
  if (!isBatchFile(exePath)) {
    return spawn(exePath, args, { ...options, shell: false, windowsHide: true });
  }
  const quotedArgs = args.map((a) => (/[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a));
  return spawn(exePath, quotedArgs, { ...options, shell: true, windowsHide: true });
}

async function runShortCommand(exePath, args, cwd, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const child = spawnCodex(exePath, args, {
      cwd,
      env: buildChildEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}`.trim() });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function normalizePathKey(cwd, target) {
  const resolved = path.resolve(cwd, target).replace(/[\\/]+$/, '');
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

function pathsConflict(a, b) {
  return a === b || a.startsWith(`${b}${path.sep}`) || b.startsWith(`${a}${path.sep}`);
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

function stateFileForJob(jobId) {
  return path.join(JOBS_DIR, jobId, 'state.json');
}

function saveJobState(state) {
  const dir = path.join(JOBS_DIR, state.job_id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(stateFileForJob(state.job_id), JSON.stringify(state, null, 2), 'utf8');
}

function loadJobState(jobId) {
  const file = stateFileForJob(jobId);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function cleanStaleJobs() {
  let cleaned = 0;
  if (!fs.existsSync(JOBS_DIR)) return cleaned;
  for (const entry of fs.readdirSync(JOBS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const state = loadJobState(entry.name);
    if (!state || state.status !== 'running') continue;
    if (activeJobs.has(state.job_id)) continue;
    if (!isPidAlive(state.pid)) {
      state.status = 'interrupted';
      state.ended_at = new Date().toISOString();
      state.error = state.error || 'Process exited before state was finalized.';
      saveJobState(state);
      cleaned += 1;
    }
  }
  return cleaned;
}

cleanStaleJobs();

function checkConcurrencyAndLocks({ sandbox, cwd, ownedPaths, serial, allowParallelSerial }) {
  const runningCount = activeJobs.size;
  if (runningCount >= MAX_CONCURRENT) {
    return `Concurrency limit reached: ${runningCount}/${MAX_CONCURRENT} jobs running. Wait or cancel an active job.`;
  }

  if (serial) {
    const serialCap = allowParallelSerial ? Math.max(MAX_SERIAL, 2) : MAX_SERIAL;
    let runningSerial = 0;
    for (const job of activeJobs.values()) {
      if (job.state.serial) runningSerial += 1;
    }
    if (runningSerial >= serialCap) {
      return `Serial resource concurrency limit reached: ${runningSerial}/${serialCap} serialized jobs running.`;
    }
  }

  if (sandbox !== 'read-only') {
    const requested = ownedPaths.map((p) => normalizePathKey(cwd, p));
    for (const job of activeJobs.values()) {
      if (job.state.sandbox === 'read-only') continue;
      for (const existing of job.normalizedPaths) {
        for (const req of requested) {
          if (pathsConflict(req, existing)) {
            return `Write-scope lock conflict with running job ${job.state.job_id}: "${req}" overlaps "${existing}".`;
          }
        }
      }
    }
  }
  return null;
}

function buildScopedPrompt(prompt, { ownedPaths, sandbox, includeScopeHeader }) {
  if (includeScopeHeader === false) return prompt;
  const scopeText = ownedPaths.length > 0 ? ownedPaths.join(', ') : '(read-only / none)';
  return [
    '[CODEX-BRIDGE DISPATCH]',
    `This task was dispatched via codex-bridge (sandbox=${sandbox}).`,
    `Allowed write scope (owned_paths): ${scopeText}`,
    'Do not modify files outside owned_paths.',
    '',
    prompt,
  ].join('\n');
}

function buildExecArgs({
  isResume,
  threadId,
  model,
  reasoningEffort,
  sandbox,
  cwd,
  lastMsgFile,
  images,
  outputSchema,
  addDirs,
  skipGitRepoCheck,
}) {
  const args = ['exec'];
  if (isResume) args.push('resume');
  if (model) {
    args.push('-m', model);
  }
  if (reasoningEffort) {
    args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
  }
  args.push(
    '-c', 'approval_policy="never"',
    '-c', 'notify=[]',
  );
  if (isResume) {
    args.push('-c', `sandbox_mode="${sandbox}"`);
  } else {
    args.push('-s', sandbox, '-C', cwd);
    for (const dir of addDirs) {
      args.push('--add-dir', path.resolve(cwd, dir));
    }
  }
  if (skipGitRepoCheck !== false) {
    args.push('--skip-git-repo-check');
  }
  args.push('--json', '-o', lastMsgFile);
  for (const img of images) {
    args.push('-i', path.resolve(cwd, img));
  }
  if (outputSchema) {
    args.push('--output-schema', path.resolve(cwd, outputSchema));
  }
  if (isResume) {
    args.push(threadId);
  }
  args.push('-');
  return args;
}

function extractThreadId(evt) {
  if (!evt || typeof evt !== 'object') return null;
  if (typeof evt.thread_id === 'string' && evt.thread_id) return evt.thread_id;
  if (evt.thread && typeof evt.thread.id === 'string' && evt.thread.id) return evt.thread.id;
  if (typeof evt.session_id === 'string' && evt.session_id) return evt.session_id;
  return null;
}

function detectQuotaOrAuthIssue(text) {
  if (!text) return null;
  if (/usage_limit|quota|rate limit|insufficient_quota|limit reached/i.test(text)) {
    return 'Codex quota or rate limit reached.';
  }
  if (/unauthorized|not logged in|login required|401/i.test(text)) {
    return 'Codex authentication failed or expired.';
  }
  return null;
}

async function startCodexJob({
  isResume,
  threadId,
  prompt,
  cwd,
  taskType,
  model,
  reasoningEffort,
  sandbox,
  ownedPaths,
  images,
  outputSchema,
  addDirs,
  skipGitRepoCheck,
  serial,
  allowParallelSerial,
  includeScopeHeader,
  dryRun,
  wait,
  timeoutSec,
}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  if (!fs.existsSync(resolvedCwd)) {
    return { ok: false, error: `Working directory does not exist: ${resolvedCwd}` };
  }

  const effectiveTaskType = taskType || 'general';
  const effectiveModel = resolveModel(model, effectiveTaskType);
  const effectiveEffort = resolveEffort(reasoningEffort);
  const effectiveSandbox = sandbox || 'workspace-write';
  const effectiveOwnedPaths =
    Array.isArray(ownedPaths) && ownedPaths.length > 0
      ? ownedPaths
      : effectiveSandbox === 'read-only'
        ? []
        : [resolvedCwd];

  const jobId = `cb_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const jobDir = path.join(JOBS_DIR, jobId);
  const eventsLog = path.join(jobDir, 'events.jsonl');
  const stderrLog = path.join(jobDir, 'stderr.log');
  const lastMsgFile = path.join(jobDir, 'last_message.txt');

  const args = buildExecArgs({
    isResume,
    threadId,
    model: effectiveModel,
    reasoningEffort: effectiveEffort,
    sandbox: effectiveSandbox,
    cwd: resolvedCwd,
    lastMsgFile,
    images: images || [],
    outputSchema,
    addDirs: addDirs || [],
    skipGitRepoCheck,
  });
  const fullPrompt = buildScopedPrompt(prompt, {
    ownedPaths: effectiveOwnedPaths,
    sandbox: effectiveSandbox,
    includeScopeHeader,
  });

  const codexPath = await resolveCodexCli();

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      executable: codexPath,
      cwd: resolvedCwd,
      args,
      model: effectiveModel || '(codex default)',
      task_type: effectiveTaskType,
      reasoning_effort: effectiveEffort || '(codex default)',
      sandbox: effectiveSandbox,
      serial: Boolean(serial),
      owned_paths: effectiveOwnedPaths,
      stdin_preview: fullPrompt,
    };
  }

  const conflictErr = checkConcurrencyAndLocks({
    sandbox: effectiveSandbox,
    cwd: resolvedCwd,
    ownedPaths: effectiveOwnedPaths,
    serial: Boolean(serial),
    allowParallelSerial: Boolean(allowParallelSerial),
  });
  if (conflictErr) {
    return { ok: false, error: conflictErr };
  }

  fs.mkdirSync(jobDir, { recursive: true });
  const state = {
    job_id: jobId,
    mode: isResume ? 'resume' : 'exec',
    status: 'running',
    pid: null,
    thread_id: threadId || null,
    model: effectiveModel || '(codex default)',
    task_type: effectiveTaskType,
    reasoning_effort: effectiveEffort || '(codex default)',
    sandbox: effectiveSandbox,
    serial: Boolean(serial),
    cwd: resolvedCwd,
    owned_paths: effectiveOwnedPaths,
    started_at: new Date().toISOString(),
    ended_at: null,
    exit_code: null,
    event_count: 0,
    last_event_type: null,
    last_message: null,
    error: null,
    events_log: eventsLog,
    stderr_log: stderrLog,
    last_message_file: lastMsgFile,
  };

  const normalizedPaths = effectiveOwnedPaths.map((p) => normalizePathKey(resolvedCwd, p));
  const entry = { state, normalizedPaths, child: null };
  activeJobs.set(jobId, entry);
  saveJobState(state);

  let child;
  try {
    child = spawnCodex(codexPath, args, {
      cwd: resolvedCwd,
      env: buildChildEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    activeJobs.delete(jobId);
    state.status = 'failed';
    state.ended_at = new Date().toISOString();
    state.error = err instanceof Error ? err.message : String(err);
    saveJobState(state);
    return { ok: false, job_id: jobId, error: state.error };
  }

  entry.child = child;
  state.pid = child.pid ?? null;
  saveJobState(state);

  const eventsStream = fs.createWriteStream(eventsLog, { flags: 'a' });
  const stderrStream = fs.createWriteStream(stderrLog, { flags: 'a' });

  let stdoutBuf = '';
  child.stdout.on('data', (chunk) => {
    const text = chunk.toString();
    eventsStream.write(text);
    stdoutBuf += text;
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const evt = JSON.parse(trimmed);
        state.event_count += 1;
        state.last_event_type = evt.type || state.last_event_type;
        const tid = extractThreadId(evt);
        if (tid) state.thread_id = tid;
        if (evt.type === 'error' || evt.type === 'turn.failed') {
          const msg = evt.message || evt.error?.message || JSON.stringify(evt);
          state.error = detectQuotaOrAuthIssue(msg) || msg;
        }
      } catch {
        // Ignore non-JSON stdout lines
      }
    }
  });

  let stderrText = '';
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    stderrStream.write(text);
    if (stderrText.length < 4000) stderrText += text;
  });

  const completionPromise = new Promise((resolve) => {
    let finished = false;
    const finalize = (status, code, errMsg) => {
      if (finished) return;
      finished = true;
      activeJobs.delete(jobId);
      eventsStream.end();
      stderrStream.end();

      if (fs.existsSync(lastMsgFile)) {
        try {
          const msg = fs.readFileSync(lastMsgFile, 'utf8').trim();
          if (msg) state.last_message = msg;
        } catch {
          // ignore
        }
      }
      state.exit_code = code;
      state.ended_at = new Date().toISOString();
      if (state.status !== 'cancelled') {
        state.status = status;
      }
      if (errMsg && !state.error) {
        state.error = detectQuotaOrAuthIssue(errMsg) || errMsg;
      }
      if (state.status === 'failed' && !state.error && stderrText.trim()) {
        state.error = detectQuotaOrAuthIssue(stderrText) || stderrText.trim().slice(0, 800);
      }
      saveJobState(state);
      resolve(state);
    };

    child.on('error', (err) => {
      finalize('failed', -1, err.message);
    });
    child.on('close', (code) => {
      if (state.status === 'cancelled') {
        finalize('cancelled', code ?? -1, 'Cancelled by codex_cancel.');
      } else {
        finalize(code === 0 ? 'completed' : 'failed', code ?? -1, null);
      }
    });
  });

  child.stdin.write(fullPrompt);
  child.stdin.end();

  if (!wait) {
    return {
      ok: true,
      ...state,
      note: 'Job started asynchronously. Use codex_status to poll progress and get thread_id/last_message.',
    };
  }

  const waitMs = Math.max(1, Number(timeoutSec || 300)) * 1000;
  const result = await Promise.race([
    completionPromise,
    new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), waitMs)),
  ]);

  if (result && result.timedOut) {
    return {
      ok: true,
      ...state,
      timed_out_waiting: true,
      note: `Still running after ${timeoutSec || 300}s. Use codex_status or codex_cancel.`,
    };
  }

  return { ok: result.status === 'completed', ...result };
}

function parseMcpList(rawText) {
  if (!rawText) return [];
  const servers = [];
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^Name\s+/i.test(trimmed)) continue;
    const cols = trimmed.split(/\s{2,}/);
    if (cols.length >= 2) {
      const name = cols[0].trim();
      const statusMatch = trimmed.match(/\b(enabled|disabled)\b/i);
      servers.push({
        name,
        status: statusMatch ? statusMatch[1].toLowerCase() : 'unknown',
      });
    }
  }
  return servers;
}

async function handleDoctor(args = {}) {
  const resolvedCwd = args.cwd ? path.resolve(args.cwd) : process.cwd();
  let codexPath = null;
  let resolveErr = null;
  try {
    codexPath = await resolveCodexCli();
  } catch (err) {
    resolveErr = err instanceof Error ? err.message : String(err);
  }

  let version = null;
  let loginStatus = null;
  let mcpServers = [];
  if (codexPath) {
    const [v, l, m] = await Promise.all([
      runShortCommand(codexPath, ['--version'], resolvedCwd),
      runShortCommand(codexPath, ['login', 'status'], resolvedCwd),
      runShortCommand(codexPath, ['mcp', 'list'], resolvedCwd),
    ]);
    version = v.stdout || v.stderr;
    loginStatus = [l.stdout, l.stderr].filter(Boolean).join('\n').trim();
    mcpServers = parseMcpList(m.stdout || m.stderr);
  }

  let diskFreeGb = null;
  try {
    const stat = fs.statfsSync(DATA_DIR);
    diskFreeGb = Number(((stat.bavail * stat.bsize) / (1024 ** 3)).toFixed(2));
  } catch {
    // ignore
  }

  const out = {
    ok: Boolean(codexPath && /Logged in/i.test(loginStatus || '')),
    platform: process.platform,
    codex_exe: codexPath,
    resolve_error: resolveErr,
    codex_version: version,
    login_status: loginStatus,
    mcp_servers: mcpServers,
    data_dir: DATA_DIR,
    free_ram_gb: Number((os.freemem() / (1024 ** 3)).toFixed(2)),
    disk_free_gb: diskFreeGb,
    active_jobs: activeJobs.size,
    max_concurrent: MAX_CONCURRENT,
    max_serial: MAX_SERIAL,
  };

  if (args.check_mcp) {
    const found = mcpServers.find((s) => s.name === args.check_mcp);
    out.checked_mcp = args.check_mcp;
    out.checked_mcp_enabled = Boolean(found && found.status === 'enabled');
  }

  return out;
}

async function handleCancel(jobId) {
  const entry = activeJobs.get(jobId);
  if (!entry) {
    const existing = loadJobState(jobId);
    if (!existing) return { ok: false, error: `Unknown job_id: ${jobId}` };
    return { ok: false, error: `Job ${jobId} is not running (status=${existing.status}).` };
  }
  entry.state.status = 'cancelled';
  entry.state.error = 'Cancelled by codex_cancel.';
  saveJobState(entry.state);

  const pid = entry.child?.pid;
  if (pid && IS_WIN) {
    await new Promise((resolve) => {
      execFile('taskkill.exe', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => resolve());
    });
  } else if (entry.child) {
    try {
      entry.child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  activeJobs.delete(jobId);
  entry.state.ended_at = new Date().toISOString();
  saveJobState(entry.state);
  return { ok: true, job_id: jobId, status: 'cancelled' };
}

function handleStatus(jobId) {
  if (jobId) {
    const active = activeJobs.get(jobId);
    const state = active ? active.state : loadJobState(jobId);
    if (!state) return { ok: false, error: `Job not found: ${jobId}` };
    const elapsedSec = Math.round(
      ((state.ended_at ? Date.parse(state.ended_at) : Date.now()) - Date.parse(state.started_at)) / 1000,
    );
    return { ok: true, ...state, elapsed_sec: elapsedSec };
  }

  const jobs = [];
  if (fs.existsSync(JOBS_DIR)) {
    for (const entry of fs.readdirSync(JOBS_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const state = activeJobs.get(entry.name)?.state || loadJobState(entry.name);
      if (state) jobs.push(state);
    }
  }
  jobs.sort((a, b) => Date.parse(b.started_at || 0) - Date.parse(a.started_at || 0));
  return {
    ok: true,
    total: jobs.length,
    jobs: jobs.slice(0, 20).map((j) => ({
      job_id: j.job_id,
      status: j.status,
      model: j.model,
      task_type: j.task_type,
      serial: j.serial,
      thread_id: j.thread_id,
      owned_paths: j.owned_paths,
      started_at: j.started_at,
      ended_at: j.ended_at,
    })),
  };
}

function handleLocks(clearStale) {
  const cleanedStale = clearStale ? cleanStaleJobs() : 0;
  let runningSerial = 0;
  const locks = [];
  for (const job of activeJobs.values()) {
    if (job.state.serial) runningSerial += 1;
    locks.push({
      job_id: job.state.job_id,
      model: job.state.model,
      task_type: job.state.task_type,
      serial: job.state.serial,
      sandbox: job.state.sandbox,
      owned_paths: job.state.owned_paths,
      pid: job.state.pid,
    });
  }
  return {
    ok: true,
    running_total: activeJobs.size,
    max_concurrent: MAX_CONCURRENT,
    running_serial: runningSerial,
    max_serial: MAX_SERIAL,
    cleaned_stale: cleanedStale,
    locks,
  };
}

const TOOLS = [
  {
    name: 'codex_doctor',
    description: 'Zero-quota health check for local Codex CLI, login status, configured MCP servers, disk/RAM, and active locks.',
    inputSchema: {
      type: 'object',
      properties: {
        check_mcp: { type: 'string', description: 'Optional MCP server name to check whether it is enabled in Codex.' },
        cwd: { type: 'string', description: 'Optional working directory for project-scoped MCP checks.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_run',
    description: 'Dispatch a non-interactive task to the local Codex CLI with write-scope locks and concurrency limits.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Task prompt for Codex.' },
        cwd: { type: 'string', description: 'Working directory (defaults to server process cwd).' },
        task_type: { type: 'string', description: 'Optional task category used with CODEX_BRIDGE_MODEL_MAP.' },
        model: { type: 'string', description: 'Optional model override (defaults to user Codex config when unset).' },
        reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
        sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
        owned_paths: { type: 'array', items: { type: 'string' }, description: 'Paths exclusively locked for this job.' },
        images: { type: 'array', items: { type: 'string' }, description: 'Reference image paths passed via -i.' },
        output_schema: { type: 'string', description: 'Optional JSON Schema file path for structured output.' },
        add_dirs: { type: 'array', items: { type: 'string' }, description: 'Extra writable dirs passed via --add-dir.' },
        skip_git_repo_check: { type: 'boolean' },
        serial: { type: 'boolean', description: 'Mark job as using a single-concurrency local resource.' },
        allow_parallel_serial: { type: 'boolean', description: 'Allow up to 2 concurrent serial jobs.' },
        include_scope_header: { type: 'boolean', description: 'Prepend [CODEX-BRIDGE DISPATCH] scope header (default true).' },
        wait: { type: 'boolean', description: 'Wait for completion up to timeout_sec (default false).' },
        timeout_sec: { type: 'number', description: 'Max seconds to wait when wait=true (default 300).' },
        dry_run: { type: 'boolean', description: 'Inspect resolved command without spawning Codex or spending quota.' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'codex_resume',
    description: 'Resume an existing Codex thread by thread_id or previous job_id for multi-turn review/revisions.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Follow-up prompt / revision instructions.' },
        thread_id: { type: 'string', description: 'Codex session/thread UUID (optional if job_id provided).' },
        job_id: { type: 'string', description: 'Previous codex-bridge job_id to inherit thread_id, cwd, owned_paths, task_type, model.' },
        cwd: { type: 'string' },
        task_type: { type: 'string' },
        model: { type: 'string' },
        reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
        sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
        owned_paths: { type: 'array', items: { type: 'string' } },
        images: { type: 'array', items: { type: 'string' } },
        output_schema: { type: 'string' },
        skip_git_repo_check: { type: 'boolean' },
        serial: { type: 'boolean' },
        allow_parallel_serial: { type: 'boolean' },
        include_scope_header: { type: 'boolean' },
        wait: { type: 'boolean' },
        timeout_sec: { type: 'number' },
        dry_run: { type: 'boolean' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'codex_status',
    description: 'Check status, thread_id, progress, and last_message for a job_id, or list recent jobs.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Optional job_id to inspect.' },
      },
    },
  },
  {
    name: 'codex_cancel',
    description: 'Terminate a running Codex job and release its write-scope locks.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'codex_locks',
    description: 'List active write-scope locks and concurrency counters, optionally cleaning stale dead-PID jobs.',
    inputSchema: {
      type: 'object',
      properties: {
        clear_stale: { type: 'boolean' },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  let result;
  if (name === 'codex_doctor') {
    result = await handleDoctor(args);
  } else if (name === 'codex_run') {
    if (!args.prompt || typeof args.prompt !== 'string') {
      throw new Error('codex_run requires a string "prompt".');
    }
    result = await startCodexJob({
      isResume: false,
      prompt: args.prompt,
      cwd: args.cwd,
      taskType: args.task_type,
      model: args.model,
      reasoningEffort: args.reasoning_effort,
      sandbox: args.sandbox,
      ownedPaths: args.owned_paths,
      images: args.images,
      outputSchema: args.output_schema,
      addDirs: args.add_dirs,
      skipGitRepoCheck: args.skip_git_repo_check,
      serial: args.serial,
      allowParallelSerial: args.allow_parallel_serial,
      includeScopeHeader: args.include_scope_header,
      dryRun: Boolean(args.dry_run),
      wait: Boolean(args.wait),
      timeoutSec: args.timeout_sec,
    });
  } else if (name === 'codex_resume') {
    if (!args.prompt || typeof args.prompt !== 'string') {
      throw new Error('codex_resume requires a string "prompt".');
    }
    const prev = args.job_id ? loadJobState(args.job_id) : null;
    const threadId = args.thread_id || prev?.thread_id;
    if (!threadId) {
      throw new Error('codex_resume requires thread_id or a job_id that has recorded a thread_id.');
    }
    const prevModel = prev?.model && prev.model !== '(codex default)' ? prev.model : undefined;
    const prevEffort = prev?.reasoning_effort && prev.reasoning_effort !== '(codex default)' ? prev.reasoning_effort : undefined;
    result = await startCodexJob({
      isResume: true,
      threadId,
      prompt: args.prompt,
      cwd: args.cwd || prev?.cwd,
      taskType: args.task_type || prev?.task_type,
      model: args.model || prevModel,
      reasoningEffort: args.reasoning_effort || prevEffort,
      sandbox: args.sandbox || prev?.sandbox,
      ownedPaths: args.owned_paths || prev?.owned_paths,
      images: args.images,
      outputSchema: args.output_schema,
      skipGitRepoCheck: args.skip_git_repo_check,
      serial: args.serial ?? prev?.serial,
      allowParallelSerial: args.allow_parallel_serial,
      includeScopeHeader: args.include_scope_header,
      dryRun: Boolean(args.dry_run),
      wait: Boolean(args.wait),
      timeoutSec: args.timeout_sec,
    });
  } else if (name === 'codex_status') {
    result = handleStatus(args.job_id);
  } else if (name === 'codex_cancel') {
    if (!args.job_id) throw new Error('codex_cancel requires "job_id".');
    result = await handleCancel(args.job_id);
  } else if (name === 'codex_locks') {
    result = handleLocks(Boolean(args.clear_stale));
  } else {
    return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
  }

  return {
    isError: result?.ok === false,
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
  };
}

function sendResponse(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function sendError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      sendResponse(id, {
        protocolVersion: params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }
    if (method === 'ping') {
      sendResponse(id, {});
      return;
    }
    if (method === 'tools/list') {
      sendResponse(id, { tools: TOOLS });
      return;
    }
    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      sendResponse(id, result);
      return;
    }
    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (method === 'tools/call') {
      sendResponse(id, {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      });
      return;
    }
    sendError(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handleMessage(JSON.parse(trimmed));
  } catch (err) {
    process.stderr.write(`Invalid JSON-RPC input: ${err}\n`);
  }
});

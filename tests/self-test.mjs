import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_PATH = path.resolve(__dirname, '..', 'server', 'index.mjs');

const TEST_ROOT = path.join(os.tmpdir(), `acb-self-test-${Date.now()}`);
const DATA_DIR = path.join(TEST_ROOT, 'data');
const WORKSPACE_DIR = path.join(TEST_ROOT, 'workspace');
fs.mkdirSync(path.join(WORKSPACE_DIR, 'feature-a'), { recursive: true });
fs.mkdirSync(path.join(WORKSPACE_DIR, 'feature-b'), { recursive: true });

class McpClient {
  constructor(envOverrides = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.proc = spawn(process.execPath, [SERVER_PATH, `--data_dir=${DATA_DIR}`], {
      env: { ...process.env, ...envOverrides },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        resolve(msg);
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 20000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async callTool(name, args = {}) {
    const res = await this.request('tools/call', { name, arguments: args });
    const text = res.result?.content?.[0]?.text || '{}';
    return { isError: Boolean(res.result?.isError), data: JSON.parse(text) };
  }

  close() {
    this.rl.close();
    this.proc.kill();
  }
}

async function runPartA_LocalCliZeroQuota() {
  console.log('--- Part A: Zero-quota MCP & CLI checks ---');
  const client = new McpClient({
    CODEX_BRIDGE_MODEL_MAP: JSON.stringify({ review: 'o4-mini' }),
  });
  try {
    const init = await client.request('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.result.serverInfo.name, 'codex-bridge');

    const list = await client.request('tools/list');
    const names = list.result.tools.map((t) => t.name);
    for (const expected of ['codex_doctor', 'codex_run', 'codex_resume', 'codex_status', 'codex_cancel', 'codex_locks']) {
      assert.ok(names.includes(expected), `Missing tool: ${expected}`);
    }

    const doc = await client.callTool('codex_doctor');
    if (doc.data.codex_exe) {
      console.log('codex_doctor found CLI:', doc.data.codex_version, '| login:', doc.data.login_status);

      const dryDefault = await client.callTool('codex_run', {
        prompt: 'Implement feature A',
        cwd: WORKSPACE_DIR,
        owned_paths: ['feature-a'],
        dry_run: true,
      });
      assert.equal(dryDefault.data.ok, true);
      assert.equal(dryDefault.data.model, '(codex default)');
      assert.ok(!dryDefault.data.args.includes('-m'), 'Should omit -m when no model is configured');
      assert.ok(dryDefault.data.args.includes('approval_policy="never"'));
      assert.ok(dryDefault.data.args.includes('notify=[]'));
      assert.match(dryDefault.data.stdin_preview, /\[CODEX-BRIDGE DISPATCH\]/);

      const dryMapped = await client.callTool('codex_run', {
        prompt: 'Review feature A',
        cwd: WORKSPACE_DIR,
        task_type: 'review',
        sandbox: 'read-only',
        dry_run: true,
      });
      assert.equal(dryMapped.data.model, 'o4-mini');
      const mIdx = dryMapped.data.args.indexOf('-m');
      assert.ok(mIdx >= 0 && dryMapped.data.args[mIdx + 1] === 'o4-mini');
    } else {
      console.log('codex CLI not installed on this machine; skipping real-CLI dry_run checks.');
    }
    console.log('Part A passed.');
  } finally {
    client.close();
  }
}

async function runPartB_MockRunner() {
  console.log('--- Part B: Mock runner (locks, serial cap, resume, cancel) ---');
  const mockJs = path.join(TEST_ROOT, 'mock-codex.mjs');
  const mockScriptBody = `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const outIdx = args.indexOf('-o');
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
let stdin = '';
process.stdin.on('data', (d) => { stdin += d.toString(); });
process.stdin.on('end', () => {
  const isResume = args[0] === 'exec' && args[1] === 'resume';
  const sleepMs = stdin.includes('SLEEP_LONG') ? 15000 : 350;
  console.log(JSON.stringify({ type: 'thread.started', thread_id: isResume ? args[args.length - 2] : 'mock-thread-001' }));
  setTimeout(() => {
    if (outFile) {
      fs.writeFileSync(outFile, JSON.stringify({ isResume, args, cwd: process.cwd() }), 'utf8');
    }
    console.log(JSON.stringify({ type: 'turn.completed' }));
    process.exit(0);
  }, sleepMs);
});
`;
  fs.writeFileSync(mockJs, mockScriptBody, 'utf8');

  let mockBin = mockJs;
  if (process.platform === 'win32') {
    const mockCmd = path.join(TEST_ROOT, 'mock-codex.cmd');
    fs.writeFileSync(mockCmd, `@echo off\r\nnode "${mockJs}" %*\r\n`, 'utf8');
    mockBin = mockCmd;
  } else {
    fs.chmodSync(mockJs, 0o755);
  }

  const client = new McpClient({ CODEX_CLI_PATH: mockBin });
  try {
    const run1 = await client.callTool('codex_run', {
      prompt: 'SLEEP_LONG feature-a',
      cwd: WORKSPACE_DIR,
      owned_paths: ['feature-a'],
      serial: true,
      wait: false,
    });
    assert.equal(run1.data.ok, true);
    assert.equal(run1.data.status, 'running');

    const overlap = await client.callTool('codex_run', {
      prompt: 'overlap',
      cwd: WORKSPACE_DIR,
      owned_paths: ['feature-a/index.ts'],
      wait: false,
    });
    assert.equal(overlap.isError, true);
    assert.match(overlap.data.error, /Write-scope lock conflict/);

    const serialCap = await client.callTool('codex_run', {
      prompt: 'feature-b',
      cwd: WORKSPACE_DIR,
      owned_paths: ['feature-b'],
      serial: true,
      wait: false,
    });
    assert.equal(serialCap.isError, true);
    assert.match(serialCap.data.error, /Serial resource concurrency limit/);

    const cancel1 = await client.callTool('codex_cancel', { job_id: run1.data.job_id });
    assert.equal(cancel1.data.ok, true);
    const locksAfterCancel = await client.callTool('codex_locks');
    assert.equal(locksAfterCancel.data.running_total, 0);

    const run2 = await client.callTool('codex_run', {
      prompt: 'FAST feature-a',
      cwd: WORKSPACE_DIR,
      owned_paths: ['feature-a'],
      serial: true,
      wait: true,
      timeout_sec: 15,
    });
    assert.equal(run2.data.status, 'completed', JSON.stringify(run2.data));
    assert.equal(run2.data.thread_id, 'mock-thread-001');

    const resumed = await client.callTool('codex_resume', {
      job_id: run2.data.job_id,
      prompt: 'Follow-up fix',
      wait: true,
      timeout_sec: 15,
    });
    assert.equal(resumed.data.status, 'completed', JSON.stringify(resumed.data));
    const payload = JSON.parse(resumed.data.last_message);
    assert.equal(payload.isResume, true);
    assert.ok(!payload.args.includes('-s'), 'exec resume must not pass -s');
    assert.ok(!payload.args.includes('-C'), 'exec resume must not pass -C');
    assert.ok(payload.args.includes('sandbox_mode="workspace-write"'));
    console.log('Part B passed.');
  } finally {
    client.close();
  }
}

try {
  await runPartA_LocalCliZeroQuota();
  await runPartB_MockRunner();
  console.log('ALL SELF-TESTS PASSED.');
} finally {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
}

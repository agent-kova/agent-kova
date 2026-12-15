/**
 * autopilot-core.mjs
 * Shared multi-repo CI orchestration, status polling, flaky retry,
 * and dual-agent (Antigravity + Claude) task dispatch engine.
 */

import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
export const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ENV_PATH = path.join(APP_DIR, '.env');
export const TARGETS_PATH = path.join(APP_DIR, 'targets.json');
export const TASKS_DIR = path.join(APP_DIR, 'tasks');
export const DECISIONS_DIR = path.join(APP_DIR, 'decisions');

export const logEmitter = new EventEmitter();
const LOG_BUFFER = [];
const MAX_LOG_BUFFER = 300;

export function loadDotEnv(filePath = ENV_PATH) {
  if (!fsSync.existsSync(filePath)) return {};
  const raw = fsSync.readFileSync(filePath, 'utf8');
  const parsed = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    parsed[key] = val;
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
  return parsed;
}

loadDotEnv();

export function getConfig(overrides = {}) {
  return {
    repoFlag: overrides.repoFlag || '',
    workflowFlag: overrides.workflowFlag || '',
    branchFlag: overrides.branchFlag || '',
    authMode: process.env.CI_GITHUB_AUTH_MODE || 'gh_cli',
    engine: process.env.CI_REPAIR_ENGINE || 'dual',
    dispatchAgents: (process.env.CI_DISPATCH_AGENTS || 'antigravity,claude')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    modelName: process.env.CI_MODEL_NAME || 'auto-best-available',
    deliveryMode: process.env.CI_DELIVERY_MODE || 'draft_pr',
    phoneApprovalMode: process.env.CI_PHONE_APPROVAL_MODE || 'ask_phone',
    pollIntervalMs: Math.max(15, Number(process.env.CI_POLL_INTERVAL_SEC || 60)) * 1000,
    maxWaitMs: 3 * 60 * 60 * 1000,
    maxFlakyRetries: Math.min(3, Math.max(0, Number(process.env.CI_MAX_FLAKY_RETRIES || 1))),
    notifyWebhookUrl: (process.env.CI_ALERT_WEBHOOK_URL || '').trim(),
    localLlmBaseUrl: (process.env.LOCAL_LLM_BASE_URL || 'http://127.0.0.1:11434/v1').trim(),
    workspaceBaseDir: path.resolve(APP_DIR, process.env.CI_WORKSPACE_DIR || './workspace-repo'),
    tasksDir: path.resolve(APP_DIR, process.env.CI_TASKS_DIR || './tasks'),
    targetsFile: path.resolve(APP_DIR, process.env.CI_TARGETS_FILE || './targets.json'),
  };
}

export function getLogs() {
  return [...LOG_BUFFER];
}

export function log(level, msg, meta = '') {
  const entry = {
    ts: new Date().toISOString(),
    level,
    message: `${msg}${meta ? ' ' + meta : ''}`,
  };
  LOG_BUFFER.push(entry);
  if (LOG_BUFFER.length > MAX_LOG_BUFFER) LOG_BUFFER.shift();
  logEmitter.emit('log', entry);
  console.log(`[${entry.ts}] [${level}] ${entry.message}`);
}

export function assertSafeRepoSlug(slug) {
  if (!/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(slug) || slug.includes('..')) {
    throw new Error(`Invalid repository slug: ${slug}`);
  }
}

export function assertSafeBranch(branch) {
  if (branch === '*') return;
  if (!/^[A-Za-z0-9._/-]{1,100}$/.test(branch) || branch.includes('..') || branch.startsWith('-')) {
    throw new Error(`Invalid branch name: ${branch}`);
  }
}

export function assertSafeWorkflowFile(wf) {
  if (!/^[A-Za-z0-9._-]{1,120}\.ya?ml$/i.test(wf) || wf.includes('..')) {
    throw new Error(`Invalid workflow file: ${wf}`);
  }
}

export function loadTargets(overrides = {}) {
  const cfg = getConfig(overrides);
  if (cfg.repoFlag || cfg.workflowFlag || cfg.branchFlag) {
    const t = {
      name: cfg.workflowFlag || 'Custom Target',
      repoSlug: cfg.repoFlag || process.env.CI_REPO_SLUG || 'B4igo/b4igo-webautomation',
      workflowFile: cfg.workflowFlag || process.env.CI_WORKFLOW_FILE || 'functional-vault-tests.yml',
      branch: cfg.branchFlag || process.env.CI_BRANCH || 'stage',
    };
    assertSafeRepoSlug(t.repoSlug);
    assertSafeWorkflowFile(t.workflowFile);
    assertSafeBranch(t.branch);
    return [t];
  }

  if (fsSync.existsSync(cfg.targetsFile)) {
    const parsed = JSON.parse(fsSync.readFileSync(cfg.targetsFile, 'utf8'));
    if (Array.isArray(parsed) && parsed.length > 0) {
      for (const t of parsed) {
        assertSafeRepoSlug(t.repoSlug);
        assertSafeWorkflowFile(t.workflowFile);
        assertSafeBranch(t.branch);
      }
      return parsed;
    }
  }

  return [
    {
      name: 'Default Target',
      repoSlug: process.env.CI_REPO_SLUG || 'B4igo/b4igo-webautomation',
      workflowFile: process.env.CI_WORKFLOW_FILE || 'functional-vault-tests.yml',
      branch: process.env.CI_BRANCH || 'stage',
    },
  ];
}

export async function saveTargets(targets) {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error('At least one target is required.');
  }
  const clean = targets.map((t) => {
    const item = {
      name: String(t.name || t.workflowFile || '').trim().slice(0, 80),
      repoSlug: String(t.repoSlug || '').trim(),
      workflowFile: String(t.workflowFile || '').trim(),
      branch: String(t.branch || 'stage').trim(),
    };
    assertSafeRepoSlug(item.repoSlug);
    assertSafeWorkflowFile(item.workflowFile);
    assertSafeBranch(item.branch);
    return item;
  });
  await fs.writeFile(TARGETS_PATH, JSON.stringify(clean, null, 2) + '\n', 'utf8');
  return clean;
}

const SECRET_KEYS = [
  'GITHUB_TOKEN',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'OPENROUTER_API_KEY',
  'GROQ_API_KEY',
  'LOCAL_LLM_API_KEY',
];

const NON_SECRET_KEYS = [
  'CI_GITHUB_AUTH_MODE',
  'CI_REPAIR_ENGINE',
  'CI_DISPATCH_AGENTS',
  'CI_MODEL_NAME',
  'CI_DELIVERY_MODE',
  'CI_PHONE_APPROVAL_MODE',
  'CI_POLL_INTERVAL_SEC',
  'CI_MAX_FLAKY_RETRIES',
  'CI_ALERT_WEBHOOK_URL',
  'LOCAL_LLM_BASE_URL',
];

export function getSettingsSafe() {
  const cfg = getConfig();
  const settings = {};
  for (const k of NON_SECRET_KEYS) {
    settings[k] = process.env[k] ?? '';
  }
  settings.CI_REPAIR_ENGINE = settings.CI_REPAIR_ENGINE || cfg.engine;
  settings.CI_DISPATCH_AGENTS = settings.CI_DISPATCH_AGENTS || cfg.dispatchAgents.join(',');
  settings.CI_DELIVERY_MODE = settings.CI_DELIVERY_MODE || cfg.deliveryMode;
  settings.CI_PHONE_APPROVAL_MODE = settings.CI_PHONE_APPROVAL_MODE || cfg.phoneApprovalMode;
  settings.CI_POLL_INTERVAL_SEC = settings.CI_POLL_INTERVAL_SEC || '60';
  settings.CI_MAX_FLAKY_RETRIES = settings.CI_MAX_FLAKY_RETRIES || '1';
  settings.LOCAL_LLM_BASE_URL = settings.LOCAL_LLM_BASE_URL || cfg.localLlmBaseUrl;

  const secretsConfigured = {};
  for (const k of SECRET_KEYS) {
    const v = (process.env[k] || '').trim();
    secretsConfigured[k] = v ? `••••${v.slice(-4)}` : '';
  }
  return { settings, secretsConfigured };
}

export async function updateEnvSettings(updates) {
  const existing = fsSync.existsSync(ENV_PATH) ? loadDotEnv(ENV_PATH) : {};
  const allowed = new Set([...NON_SECRET_KEYS, ...SECRET_KEYS]);
  for (const [k, v] of Object.entries(updates || {})) {
    if (!allowed.has(k)) continue;
    const strVal = String(v ?? '').trim();
    if (SECRET_KEYS.includes(k) && (!strVal || strVal.startsWith('••••'))) continue;
    existing[k] = strVal;
    process.env[k] = strVal;
  }
  const lines = Object.entries(existing).map(([k, v]) => `${k}=${v}`);
  await fs.writeFile(ENV_PATH, lines.join('\n') + '\n', 'utf8');
  log('INFO', 'Updated .env settings.');
  return getSettingsSafe();
}

export function getTargetWorkspaceDir(repoSlug) {
  const cfg = getConfig();
  return path.join(cfg.workspaceBaseDir, repoSlug.replace('/', '__'));
}

export function isAutoFixLoopBranch(branch, commitMsg = '') {
  return (
    branch.startsWith('kova-autofix/') ||
    branch.startsWith('ci-autofix/') ||
    /\[kova-autofix\]|\[ci-autofix\]/i.test(commitMsg)
  );
}

export async function resolveBinary(bin) {
  if (!/^[a-z0-9_-]{1,32}$/i.test(bin)) return null;
  const locator = process.platform === 'win32' ? 'where' : 'which';
  try {
    const { stdout } = await execFileAsync(locator, [bin], { timeout: 3000 });
    const first = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first) return first;
  } catch {
    // Fall through to desktop IDE extension discovery
  }

  if (bin === 'claude' && process.platform === 'win32') {
    const home = process.env.USERPROFILE || '';
    const extRoots = [
      path.join(home, '.antigravity-ide', 'extensions'),
      path.join(home, '.vscode', 'extensions'),
    ];
    for (const root of extRoots) {
      if (!fsSync.existsSync(root)) continue;
      const dirs = fsSync
        .readdirSync(root)
        .filter((d) => d.startsWith('anthropic.claude-code-'))
        .sort()
        .reverse();
      for (const d of dirs) {
        const candidate = path.join(root, d, 'resources', 'native-binary', 'claude.exe');
        if (fsSync.existsSync(candidate)) return candidate;
      }
    }
  }

  return null;
}

export async function hasBinary(bin) {
  return Boolean(await resolveBinary(bin));
}

async function runCliBinary(bin, args, opts = {}) {
  const resolved = await resolveBinary(bin);
  if (!resolved) throw new Error(`CLI binary not found on PATH: ${bin}`);
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)) {
    return execFileAsync('cmd.exe', ['/c', resolved, ...args], opts);
  }
  return execFileAsync(resolved, args, opts);
}

export async function runGh(args, cwd = process.cwd()) {
  const { stdout } = await execFileAsync('gh', args, {
    cwd,
    timeout: 120_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
}

export async function ghApi(endpoint, { method = 'GET', body } = {}) {
  const cfg = getConfig();
  if (cfg.authMode === 'gh_cli' && (await hasBinary('gh'))) {
    const args = ['api', endpoint, '--method', method];
    if (body) {
      for (const [k, v] of Object.entries(body)) {
        args.push('-f', `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
      }
    }
    const out = await runGh(args);
    return out ? JSON.parse(out) : {};
  }

  const token = (process.env.GITHUB_TOKEN || '').trim();
  if (!token) {
    throw new Error('GitHub credentials missing. Run "gh auth login" or set GITHUB_TOKEN.');
  }
  const url = `https://api.github.com${endpoint.startsWith('/') ? endpoint : '/' + endpoint}`;
  const res = await fetch(url, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'CI-Autopilot-Desktop/1.0',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${text.slice(0, 300)}`);
  return text.trim() ? JSON.parse(text) : {};
}

export async function verifyGitHubAuth(targets) {
  const cfg = getConfig();
  if (cfg.authMode === 'gh_cli' && (await hasBinary('gh'))) {
    await runGh(['auth', 'status']);
    return { authenticated: true, mode: 'gh_cli' };
  }
  if (!(process.env.GITHUB_TOKEN || '').trim()) {
    throw new Error('Not authenticated: run "gh auth login" or set GITHUB_TOKEN in .env.');
  }
  await ghApi(`/repos/${targets[0].repoSlug}`);
  return { authenticated: true, mode: 'github_token' };
}

export async function fetchLatestRun(target) {
  const branchQuery =
    target.branch && target.branch !== '*'
      ? `branch=${encodeURIComponent(target.branch)}&`
      : '';
  const data = await ghApi(
    `/repos/${target.repoSlug}/actions/workflows/${encodeURIComponent(target.workflowFile)}/runs?${branchQuery}per_page=5`,
  );
  return (data.workflow_runs || [])[0] || null;
}

export async function fetchRunJobsSummary(target, runId) {
  const jobsData = await ghApi(`/repos/${target.repoSlug}/actions/runs/${runId}/jobs?per_page=50`);
  const jobs = jobsData.jobs || [];
  const passed = jobs.filter((j) => j.conclusion === 'success').length;
  const failed = jobs.filter((j) => j.conclusion === 'failure').map((j) => j.name);
  const running = jobs.filter((j) => j.status === 'in_progress' || j.status === 'queued').map((j) => j.name);
  const cancelled = jobs.filter((j) => j.conclusion === 'cancelled').map((j) => j.name);
  return { total: jobs.length, passed, failed, running, cancelled };
}

export async function getAllStatuses(targets = loadTargets()) {
  const results = await Promise.all(
    targets.map(async (target) => {
      try {
        const run = await fetchLatestRun(target);
        if (!run) {
          return { target, status: 'NO_RUNS', run: null, jobs: { total: 0, passed: 0, failed: [], running: [] } };
        }
        const jobs = await fetchRunJobsSummary(target, run.id);
        const state =
          run.status !== 'completed' ? 'RUNNING' : (run.conclusion || 'unknown').toUpperCase();
        return {
          target,
          status: state,
          run: {
            id: run.id,
            runNumber: run.run_number,
            rawStatus: run.status,
            conclusion: run.conclusion,
            htmlUrl: run.html_url,
            createdAt: run.created_at,
            updatedAt: run.updated_at,
            headBranch: run.head_branch,
          },
          jobs,
        };
      } catch (err) {
        return {
          target,
          status: 'ERROR',
          error: err instanceof Error ? err.message : String(err),
          run: null,
          jobs: { total: 0, passed: 0, failed: [], running: [] },
        };
      }
    }),
  );
  return results;
}

export async function triggerWorkflowRun(target) {
  const cfg = getConfig();
  assertSafeRepoSlug(target.repoSlug);
  assertSafeWorkflowFile(target.workflowFile);
  assertSafeBranch(target.branch);
  log('INFO', `Triggering ${target.workflowFile} on ${target.repoSlug} (${target.branch})...`);
  if (cfg.authMode === 'gh_cli' && (await hasBinary('gh'))) {
    await runGh([
      'workflow',
      'run',
      target.workflowFile,
      '--repo',
      target.repoSlug,
      '--ref',
      target.branch,
    ]);
  } else {
    await ghApi(
      `/repos/${target.repoSlug}/actions/workflows/${encodeURIComponent(target.workflowFile)}/dispatches`,
      { method: 'POST', body: { ref: target.branch } },
    );
  }
  await new Promise((r) => setTimeout(r, 3500));
  const latest = await fetchLatestRun(target);
  await sendAlert(
    `Triggered ${target.name || target.workflowFile} on ${target.repoSlug} (Run #${latest?.run_number ?? 'pending'})`,
  );
  return latest;
}

export async function rerunFailedJobs(target, runId) {
  const cfg = getConfig();
  log('INFO', `[${target.name}] Retrying failed jobs on run ID ${runId}...`);
  if (cfg.authMode === 'gh_cli' && (await hasBinary('gh'))) {
    await runGh(['run', 'rerun', String(runId), '--repo', target.repoSlug, '--failed']);
  } else {
    await ghApi(`/repos/${target.repoSlug}/actions/runs/${runId}/rerun-failed-jobs`, {
      method: 'POST',
    });
  }
  await sendAlert(`Retried failed jobs for ${target.name} (Run ID ${runId})`);
}

export async function waitForRunCompletion(target, runId) {
  const cfg = getConfig();
  const startedAt = Date.now();
  while (Date.now() - startedAt < cfg.maxWaitMs) {
    const run = await ghApi(`/repos/${target.repoSlug}/actions/runs/${runId}`);
    const elapsedMin = Math.round((Date.now() - startedAt) / 60000);
    log(
      'INFO',
      `[${target.name}] Run #${run.run_number} status=${run.status} conclusion=${run.conclusion || 'running'} (waited ${elapsedMin}m)`,
    );
    if (run.status === 'completed') return run;
    await new Promise((r) => setTimeout(r, cfg.pollIntervalMs));
  }
  throw new Error(`Timed out waiting for ${target.workflowFile} run ${runId} after 3 hours.`);
}

export async function captureFailedLogs(target, runId) {
  const cfg = getConfig();
  if (cfg.authMode === 'gh_cli' && (await hasBinary('gh'))) {
    try {
      const out = await runGh(['run', 'view', String(runId), '--repo', target.repoSlug, '--log-failed']);
      if (out) return out.slice(-50_000);
    } catch {
      // Fallback to REST job log summary
    }
  }
  const jobsData = await ghApi(`/repos/${target.repoSlug}/actions/runs/${runId}/jobs?per_page=50`);
  const failedJobs = (jobsData.jobs || []).filter((j) => j.conclusion === 'failure');
  return failedJobs
    .map((j) => {
      const failedSteps = (j.steps || []).filter((s) => s.conclusion === 'failure').map((s) => s.name);
      return `Job FAILED: ${j.name}\nFailed Steps: ${failedSteps.join(', ') || 'unknown'}`;
    })
    .join('\n\n');
}

export function extractFailedTestCases(logText) {
  const cases = new Set();
  const lines = String(logText || '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trim();
    // Pytest: FAILED path/test.py::test_name
    const py = line.match(/\bFAILED\s+([^\s]+\.py::[^\s]+)/);
    if (py) cases.add(py[1]);
    // Robot Framework: Test Name | FAIL |
    const rb = line.match(/^([^|]{3,140})\s*\|\s*FAIL\s*\|/);
    if (rb && !/^\d+\s+tests?/i.test(rb[1].trim())) cases.add(rb[1].trim());
    // Jest / Vitest: FAIL src/...test.tsx or ● test name
    const js = line.match(/^(?:FAIL|✕|×)\s+(.{4,140})$/);
    if (js) cases.add(js[1].trim());
    // Generic Job FAILED header
    const job = line.match(/^Job FAILED:\s+(.+)$/);
    if (job) cases.add(`Job: ${job[1].trim()}`);
  }
  return Array.from(cases).slice(0, 40);
}

export function looksFlakyOnly(logText) {
  const hasTransient = /(502|503|504|ECONNRESET|ETIMEDOUT|Timeout \d+ms exceeded|rate limit)/i.test(logText);
  const hasDeterministic = /(AssertionError|TypeError|SyntaxError|Expected:|strict mode violation|locator\()/i.test(logText);
  return hasTransient && !hasDeterministic;
}

export async function detectRepairEngine() {
  const cfg = getConfig();
  if (cfg.engine !== 'auto' && cfg.engine !== 'dual') return cfg.engine;
  if (await hasBinary('claude')) return 'claude_cli';
  if ((process.env.ANTHROPIC_API_KEY || '').trim()) return 'claude_api';
  if (await hasBinary('agy')) return 'antigravity_cli';
  if (await hasBinary('antigravity')) return 'antigravity_cli';
  if (await hasBinary('gemini')) return 'gemini_cli';
  if ((process.env.GEMINI_API_KEY || '').trim()) return 'gemini_api';
  if ((process.env.OPENAI_API_KEY || '').trim()) return 'openai';
  if ((process.env.OPENROUTER_API_KEY || '').trim()) return 'openrouter';
  if ((process.env.GROQ_API_KEY || '').trim()) return 'groq';
  return 'local_llm';
}

async function ensureLocalClone(target, workspaceDir) {
  const cfg = getConfig();
  const exists = await fs
    .access(path.join(workspaceDir, '.git'))
    .then(() => true)
    .catch(() => false);
  if (!exists) {
    await fs.mkdir(path.dirname(workspaceDir), { recursive: true });
    if (cfg.authMode === 'gh_cli' && (await hasBinary('gh'))) {
      await runGh(['repo', 'clone', target.repoSlug, workspaceDir]);
    } else {
      await execFileAsync('git', ['clone', `https://github.com/${target.repoSlug}.git`, workspaceDir], {
        timeout: 180_000,
      });
    }
  }
  await execFileAsync('git', ['fetch', 'origin', target.branch], { cwd: workspaceDir });
  await execFileAsync('git', ['checkout', target.branch], { cwd: workspaceDir });
  await execFileAsync('git', ['reset', '--hard', `origin/${target.branch}`], { cwd: workspaceDir });
}

async function dispatchToAntigravity(target, run, workspaceDir, prompt, taskRecord) {
  const lsAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (lsAddr && csrf) {
    try {
      const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/CreateConversation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify({
          ...(process.env.ANTIGRAVITY_PROJECT_ID ? { projectId: process.env.ANTIGRAVITY_PROJECT_ID } : {}),
          title: `CI Autopilot: ${target.name} Run #${run.run_number}`,
          model: 'flash',
          tags: ['ci-autopilot', 'automation'],
          prompt: [{ text: prompt }],
        }),
      });
      if (res.ok) {
        const data = await res.json();
        const convId = data?.conversation?.id || 'created';
        taskRecord.agents.antigravity = { status: 'dispatched_conversation', conversationId: convId };
        log('INFO', `Dispatched task to Antigravity ConversationService (id=${convId}).`);
        return { mode: 'antigravity_conversation', handled: true };
      }
    } catch (err) {
      log('WARN', `Antigravity ConversationService unreachable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const bin of ['agy', 'antigravity', 'gemini']) {
    if (await hasBinary(bin)) {
      log('INFO', `Invoking system ${bin} CLI for Antigravity task...`);
      await runCliBinary(bin, ['-p', prompt], {
        cwd: workspaceDir,
        timeout: 600_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      taskRecord.agents.antigravity = { status: 'dispatched_cli', binary: bin };
      return { mode: `${bin}_cli`, handled: true };
    }
  }

  if ((process.env.GEMINI_API_KEY || '').trim()) {
    const diagnosis = await callLlmRepairApi('gemini_api', prompt);
    const reportPath = path.join(workspaceDir, `ci-autofix-antigravity-run-${run.run_number}.md`);
    await fs.writeFile(reportPath, `# Antigravity Diagnosis — Run #${run.run_number}\n\n${diagnosis}\n`, 'utf8');
    taskRecord.agents.antigravity = { status: 'dispatched_api', reportPath };
    return { mode: 'gemini_api', handled: true };
  }

  taskRecord.agents.antigravity = {
    status: 'queued',
    note: 'Task queued for Antigravity pickup (copy prompt or launch via Antigravity IDE).',
  };
  return { mode: 'queued', handled: false };
}

async function dispatchToClaude(run, workspaceDir, prompt, taskRecord) {
  if (await hasBinary('claude')) {
    log('INFO', 'Invoking desktop Claude Code CLI (headless acceptEdits) in cloned repository...');
    const { stdout } = await runCliBinary(
      'claude',
      ['-p', prompt, '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Edit,Write,Grep,Glob'],
      {
        cwd: workspaceDir,
        timeout: 600_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    const summaryPath = path.join(workspaceDir, `ci-autofix-claude-run-${run.run_number}.md`);
    if (stdout?.trim()) {
      await fs.writeFile(summaryPath, `# Claude Code Report — Run #${run.run_number}\n\n${stdout.trim()}\n`, 'utf8');
    }
    taskRecord.agents.claude = { status: 'dispatched_cli', binary: 'claude', summaryPath };
    return { mode: 'claude_cli', handled: true };
  }

  if ((process.env.ANTHROPIC_API_KEY || '').trim()) {
    const diagnosis = await callLlmRepairApi('claude_api', prompt);
    const reportPath = path.join(workspaceDir, `ci-autofix-claude-run-${run.run_number}.md`);
    await fs.writeFile(reportPath, `# Claude Diagnosis — Run #${run.run_number}\n\n${diagnosis}\n`, 'utf8');
    taskRecord.agents.claude = { status: 'dispatched_api', reportPath };
    return { mode: 'claude_api', handled: true };
  }

  taskRecord.agents.claude = {
    status: 'queued',
    note: 'Task queued for Claude pickup (copy prompt or configure claude CLI / ANTHROPIC_API_KEY).',
  };
  return { mode: 'queued', handled: false };
}

async function writeTaskArtifact(target, run, failedLogs, failedTests, workspaceDir, taskRecord) {
  const cfg = getConfig();
  await fs.mkdir(cfg.tasksDir, { recursive: true });
  const safeWf = target.workflowFile.replace(/[^a-z0-9_-]/gi, '_');
  const fileName = `${safeWf}-run-${run.run_number}.json`;
  const jsonPath = path.join(cfg.tasksDir, fileName);
  const mdPath = path.join(cfg.tasksDir, `${safeWf}-run-${run.run_number}-handoff.md`);

  await fs.writeFile(
    jsonPath,
    JSON.stringify({ ...taskRecord, fileName, failedTests, failedLogs: failedLogs.slice(0, 18_000) }, null, 2),
    'utf8',
  );
  const testsSection = failedTests.length
    ? failedTests.map((t) => `- \`${t}\``).join('\n')
    : '- *(No individual test names parsed; inspect failure logs below)*';
  const md = [
    `# CI Autopilot Task — ${target.name} (${target.repoSlug} Run #${run.run_number})`,
    '',
    `- **Branch:** \`${target.branch}\``,
    `- **Workflow:** \`${target.workflowFile}\``,
    `- **Run URL:** ${run.html_url || 'N/A'}`,
    `- **Created At:** ${taskRecord.createdAt}`,
    `- **Workspace Clone:** \`${workspaceDir}\``,
    '',
    '## Extracted Failing Test Cases',
    testsSection,
    '',
    '## Assignments',
    `- **Antigravity:** ${taskRecord.agents.antigravity?.status || 'pending'}`,
    `- **Claude Code:** ${taskRecord.agents.claude?.status || 'pending'}`,
    '',
    '## Captured Failure Logs (tail)',
    '```text',
    failedLogs.slice(0, 12_000),
    '```',
  ].join('\n');
  await fs.writeFile(mdPath, md, 'utf8');
  await fs.writeFile(path.join(cfg.tasksDir, 'LATEST_DESKTOP_TASKS.md'), md, 'utf8');
  return { fileName, jsonPath, mdPath };
}

export async function dispatchRepair(
  target,
  run,
  failedLogs,
  { skipCloneIfQueuedOnly = false, targetAgents = null } = {},
) {
  const cfg = getConfig();
  const agents =
    Array.isArray(targetAgents) && targetAgents.length
      ? targetAgents.map((a) => String(a).trim().toLowerCase()).filter(Boolean)
      : cfg.dispatchAgents;
  const workspaceDir = getTargetWorkspaceDir(target.repoSlug);
  const branchName = `kova-autofix/run-${run.run_number}`;
  const failedTests = extractFailedTestCases(failedLogs);
  const failedTestsBlock = failedTests.length
    ? ['Extracted Failing Test Cases:', ...failedTests.map((t) => `- ${t}`), ''].join('\n')
    : '';
  log('INFO', `[${target.name}] Dispatching ${failedTests.length} extracted failure(s) for run #${run.run_number}...`);

  const antigravityPrompt = [
    `[Task from CI Autopilot -> Antigravity] Fix failing ${target.name} run #${run.run_number} for ${target.repoSlug} (branch ${target.branch}).`,
    `Run URL: ${run.html_url || 'N/A'}`,
    'Rules: Apply minimal, production-safe fixes only. Never weaken assertions to hide real bugs. Never modify .github/workflows/.',
    '',
    failedTestsBlock,
    'Captured Failure Logs:',
    failedLogs.slice(0, 24_000),
  ].join('\n');

  const claudePrompt = [
    `[Task from CI Autopilot -> Claude Code] Review & fix failing ${target.name} run #${run.run_number} for ${target.repoSlug} (branch ${target.branch}).`,
    `Run URL: ${run.html_url || 'N/A'}`,
    'Rules: Apply minimal, production-safe fixes only. Never weaken assertions to hide real bugs. Never modify .github/workflows/.',
    '',
    failedTestsBlock,
    'Captured Failure Logs:',
    failedLogs.slice(0, 24_000),
  ].join('\n');

  const canRunLiveExecutor =
    Boolean(process.env.ANTHROPIC_API_KEY?.trim()) ||
    Boolean(process.env.GEMINI_API_KEY?.trim()) ||
    Boolean(process.env.OPENAI_API_KEY?.trim()) ||
    Boolean(process.env.OPENROUTER_API_KEY?.trim()) ||
    Boolean(process.env.GROQ_API_KEY?.trim()) ||
    Boolean(process.env.ANTIGRAVITY_LS_ADDRESS?.trim()) ||
    (await hasBinary('claude')) ||
    (await hasBinary('agy')) ||
    (await hasBinary('antigravity')) ||
    (await hasBinary('gemini'));

  if (!skipCloneIfQueuedOnly || canRunLiveExecutor) {
    await ensureLocalClone(target, workspaceDir);
    await execFileAsync('git', ['checkout', '-B', branchName], { cwd: workspaceDir });
  }

  const taskRecord = {
    name: target.name,
    runId: run.id,
    runNumber: run.run_number,
    repoSlug: target.repoSlug,
    branch: target.branch,
    workflowFile: target.workflowFile,
    runUrl: run.html_url || '',
    fixBranch: branchName,
    createdAt: new Date().toISOString(),
    antigravityPrompt,
    claudePrompt,
    agents: {},
  };

  let activeEngineLabel = cfg.engine;
  if (cfg.engine === 'dual' || (Array.isArray(targetAgents) && targetAgents.length > 0)) {
    const results = [];
    if (agents.includes('antigravity')) {
      results.push(await dispatchToAntigravity(target, run, workspaceDir, antigravityPrompt, taskRecord));
    }
    if (agents.includes('claude')) {
      results.push(await dispatchToClaude(run, workspaceDir, claudePrompt, taskRecord));
    }
    activeEngineLabel = results.map((r) => r.mode).join('+') || 'queued';
  } else {
    const engine = await detectRepairEngine();
    activeEngineLabel = engine;
    if (engine === 'claude_cli' || (engine === 'claude' && (await hasBinary('claude')))) {
      await dispatchToClaude(run, workspaceDir, claudePrompt, taskRecord);
    } else if (engine === 'antigravity_cli' || engine === 'gemini_cli') {
      await dispatchToAntigravity(target, run, workspaceDir, antigravityPrompt, taskRecord);
    } else {
      const diagnosis = await callLlmRepairApi(engine, antigravityPrompt);
      const reportPath = path.join(workspaceDir, `ci-autofix-report-run-${run.run_number}.md`);
      await fs.writeFile(reportPath, `# CI Autopilot Diagnosis — Run #${run.run_number}\n\n${diagnosis}\n`, 'utf8');
      taskRecord.agents[engine] = { status: 'dispatched_api', reportPath };
    }
  }

  const saved = await writeTaskArtifact(target, run, failedLogs, failedTests, workspaceDir, taskRecord);
  log('INFO', `[${target.name}] Saved task handoff sheet: ${saved.mdPath}`);

  if (!fsSync.existsSync(path.join(workspaceDir, '.git'))) {
    await sendAlert(`[${target.name}] Run #${run.run_number} queued (${activeEngineLabel}). Task saved: ${saved.fileName}`);
    return saved;
  }

  const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain'], { cwd: workspaceDir });
  if (!statusOut.trim()) {
    await sendAlert(`[${target.name}] Run #${run.run_number} queued/analyzed (${activeEngineLabel}). Task saved: ${saved.fileName}`);
    return saved;
  }

  const changedFiles = statusOut
    .split(/\r?\n/)
    .map((line) => line.slice(3).trim())
    .filter(Boolean);
  for (const file of changedFiles) {
    if (/^\.github\/workflows\//i.test(file) || file.includes('..')) {
      await execFileAsync('git', ['checkout', '--', file], { cwd: workspaceDir });
    }
  }

  await execFileAsync('git', ['add', '-A'], { cwd: workspaceDir });
  await execFileAsync(
    'git',
    ['commit', '-m', `fix(ci): auto-heal ${target.workflowFile} run #${run.run_number} [kova-autofix]`],
    { cwd: workspaceDir },
  );

  if (cfg.deliveryMode === 'diagnose_only') {
    await sendAlert(`[${target.name}] Diagnosed locally on branch ${branchName} (diagnose_only mode).`);
    return saved;
  }

  await execFileAsync('git', ['push', '-u', 'origin', branchName, '--force-with-lease'], {
    cwd: workspaceDir,
  });

  if (cfg.deliveryMode === 'draft_pr') {
    let prUrl = '';
    if (cfg.authMode === 'gh_cli' && (await hasBinary('gh'))) {
      prUrl = await runGh(
        [
          'pr',
          'create',
          '--repo',
          target.repoSlug,
          '--draft',
          '--base',
          target.branch,
          '--head',
          branchName,
          '--title',
          `fix(ci): Auto-heal ${target.name} run #${run.run_number}`,
          '--body',
          `Automated repair generated by CI Autopilot (${activeEngineLabel}) for failed GitHub Actions run #${run.run_number}.`,
        ],
        workspaceDir,
      );
    } else {
      const pr = await ghApi(`/repos/${target.repoSlug}/pulls`, {
        method: 'POST',
        body: {
          title: `fix(ci): Auto-heal ${target.name} run #${run.run_number}`,
          head: branchName,
          base: target.branch,
          draft: true,
          body: `Automated repair generated by CI Autopilot (${activeEngineLabel}) for failed run #${run.run_number}.`,
        },
      });
      prUrl = pr.html_url || '';
    }
    log('INFO', `[${target.name}] Opened Draft PR: ${prUrl}`);
    await sendAlert(`Draft PR opened for ${target.repoSlug} run #${run.run_number} (${activeEngineLabel}): ${prUrl}`);
  }
  return saved;
}

export async function callLlmRepairApi(engine, prompt) {
  const cfg = getConfig();
  if (engine === 'claude_api' || engine === 'claude') {
    const key = (process.env.ANTHROPIC_API_KEY || '').trim();
    if (!key) throw new Error('ANTHROPIC_API_KEY not set.');
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: cfg.modelName.startsWith('claude') ? cfg.modelName : 'claude-sonnet-4-20250514',
        max_tokens: 4096,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    const data = await res.json();
    return data?.content?.[0]?.text || JSON.stringify(data);
  }

  if (engine === 'gemini_api' || engine === 'gemini') {
    const key = (process.env.GEMINI_API_KEY || '').trim();
    if (!key) throw new Error('GEMINI_API_KEY not set.');
    const model = cfg.modelName.startsWith('gemini') ? cfg.modelName : 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
      }),
    });
    const data = await res.json();
    return data?.candidates?.[0]?.content?.parts?.[0]?.text || JSON.stringify(data);
  }

  const endpointMap = {
    openai: { url: 'https://api.openai.com/v1/chat/completions', key: process.env.OPENAI_API_KEY, model: 'gpt-4.1' },
    openrouter: { url: 'https://openrouter.ai/api/v1/chat/completions', key: process.env.OPENROUTER_API_KEY, model: 'anthropic/claude-sonnet-4' },
    groq: { url: 'https://api.groq.com/openai/v1/chat/completions', key: process.env.GROQ_API_KEY, model: 'llama-3.3-70b-versatile' },
    local_llm: {
      url: cfg.localLlmBaseUrl.endsWith('/chat/completions')
        ? cfg.localLlmBaseUrl
        : `${cfg.localLlmBaseUrl.replace(/\/+$/, '')}/chat/completions`,
      key: process.env.LOCAL_LLM_API_KEY || '',
      model: cfg.modelName === 'auto-best-available' ? 'qwen2.5-coder:14b' : cfg.modelName,
    },
  };

  const target = endpointMap[engine] || endpointMap.local_llm;
  const headers = { 'Content-Type': 'application/json' };
  if (target.key) headers.Authorization = `Bearer ${target.key.trim()}`;

  const res = await fetch(target.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: target.model,
      messages: [
        { role: 'system', content: 'You are an expert QA and software engineer. Provide exact root cause and unified diffs.' },
        { role: 'user', content: prompt },
      ],
    }),
  });
  const data = await res.json();
  return data?.choices?.[0]?.message?.content || JSON.stringify(data);
}

export async function sendAlert(text) {
  const cfg = getConfig();
  log('ALERT', text);
  if (!cfg.notifyWebhookUrl) return;
  let parsedUrl;
  try {
    parsedUrl = new URL(cfg.notifyWebhookUrl);
  } catch {
    return;
  }
  if (parsedUrl.protocol !== 'https:') return;
  await fetch(parsedUrl.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: `[CI Autopilot] ${text}` }),
  }).catch(() => {});
}

export async function listTasks() {
  const cfg = getConfig();
  const exists = await fs.access(cfg.tasksDir).then(() => true).catch(() => false);
  if (!exists) return [];
  const files = (await fs.readdir(cfg.tasksDir)).filter((f) => f.endsWith('.json')).sort().reverse();
  const tasks = [];
  for (const file of files) {
    try {
      const raw = await fs.readFile(path.join(cfg.tasksDir, file), 'utf8');
      tasks.push(JSON.parse(raw));
    } catch {
      // skip corrupt file
    }
  }
  return tasks;
}

// =========================================================================
// Bidirectional YES / NO Decision Engine (Phone <-> Desktop)
// =========================================================================
export async function listDecisions() {
  const exists = await fs.access(DECISIONS_DIR).then(() => true).catch(() => false);
  if (!exists) return [];
  const files = (await fs.readdir(DECISIONS_DIR)).filter((f) => f.endsWith('.json')).sort().reverse();
  const items = [];
  for (const file of files) {
    try {
      items.push(JSON.parse(await fs.readFile(path.join(DECISIONS_DIR, file), 'utf8')));
    } catch {
      // ignore corrupt
    }
  }
  return items;
}

export async function createDecisionRequest({
  source = 'desktop',
  targetDevice = 'android',
  actionType = 'dispatch_ai',
  title = 'Approval Required',
  message = '',
  payload = {},
} = {}) {
  await fs.mkdir(DECISIONS_DIR, { recursive: true });
  const id = `dec-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const record = {
    id,
    source,
    targetDevice,
    actionType,
    title: String(title || 'Approval Required').slice(0, 140),
    message: String(message || '').slice(0, 1000),
    payload,
    status: 'pending',
    decision: null,
    note: '',
    createdAt: new Date().toISOString(),
    respondedAt: null,
    executionResult: null,
  };
  await fs.writeFile(path.join(DECISIONS_DIR, `${id}.json`), JSON.stringify(record, null, 2), 'utf8');
  log('ALERT', `Decision Request (${source} -> ${targetDevice}): ${record.title} [${id}]`);
  logEmitter.emit('decision', { type: 'created', decision: record });
  return record;
}

export async function respondToDecision(id, { decision, note = '', responder = 'user' } = {}) {
  if (!/^dec-[a-z0-9-]+$/i.test(String(id || ''))) {
    throw new Error('Invalid decision ID');
  }
  const normalized = String(decision || '').trim().toLowerCase();
  if (normalized !== 'yes' && normalized !== 'no') {
    throw new Error('Decision must be "yes" or "no"');
  }
  const filePath = path.join(DECISIONS_DIR, `${id}.json`);
  if (!fsSync.existsSync(filePath)) {
    throw new Error(`Decision not found: ${id}`);
  }
  const record = JSON.parse(await fs.readFile(filePath, 'utf8'));
  if (record.status !== 'pending') {
    return record;
  }

  record.status = normalized === 'yes' ? 'approved' : 'rejected';
  record.decision = normalized;
  record.note = String(note || '').slice(0, 500);
  record.responder = responder;
  record.respondedAt = new Date().toISOString();

  if (normalized === 'yes') {
    try {
      record.executionResult = await executeApprovedDecision(record);
    } catch (err) {
      record.executionResult = { error: err instanceof Error ? err.message : String(err) };
      log('ERROR', `Approved decision ${id} execution failed: ${record.executionResult.error}`);
    }
  } else {
    record.executionResult = { skipped: true, reason: 'Rejected (NO)' };
  }

  await fs.writeFile(filePath, JSON.stringify(record, null, 2), 'utf8');
  log('ALERT', `Decision ${id} -> ${normalized.toUpperCase()} by ${responder} (${record.title})`);
  logEmitter.emit('decision', { type: 'updated', decision: record });
  return record;
}

async function executeApprovedDecision(record) {
  const p = record.payload || {};
  const targets = loadTargets();
  const findTarget = () =>
    targets.find(
      (t) =>
        t.repoSlug === p.repoSlug &&
        t.workflowFile === p.workflowFile &&
        t.branch === p.branch,
    );

  if (record.actionType === 'dispatch_ai') {
    const target = findTarget();
    if (!target) throw new Error('Target not found for dispatch_ai');
    const run = p.runId
      ? { id: p.runId, run_number: p.runNumber || p.runId, html_url: p.htmlUrl || '' }
      : await fetchLatestRun(target);
    if (!run) throw new Error('No workflow run found');
    const logs = await captureFailedLogs(target, run.id);
    const saved = await dispatchRepair(target, run, logs, {
      skipCloneIfQueuedOnly: true,
      targetAgents: p.targetAgents || null,
    });
    return { dispatched: true, taskFile: saved?.fileName || null, agents: p.targetAgents || 'default' };
  }

  if (record.actionType === 'trigger_workflow') {
    const selected = p.all ? targets : [findTarget()].filter(Boolean);
    if (!selected.length) throw new Error('Target not found for trigger_workflow');
    const runs = [];
    for (const t of selected) {
      const r = await triggerWorkflowRun(t);
      runs.push({ workflow: t.workflowFile, runNumber: r?.run_number || null });
    }
    return { triggered: true, runs };
  }

  if (record.actionType === 'rerun_failed') {
    const target = findTarget();
    if (!target || !p.runId) throw new Error('Target or runId missing for rerun_failed');
    await rerunFailedJobs(target, p.runId);
    return { retried: true, runId: p.runId };
  }

  if (record.actionType === 'daemon_start') {
    return { daemon: daemonManager.start() };
  }

  if (record.actionType === 'daemon_stop') {
    return { daemon: daemonManager.stop() };
  }

  return { acknowledged: true, actionType: record.actionType };
}

export async function processRun(target, run, flakyRetriesLeft = getConfig().maxFlakyRetries) {
  if (!run) {
    log('WARN', `[${target.name}] No workflow run found yet.`);
    return;
  }
  if (isAutoFixLoopBranch(run.head_branch || '', run.head_commit?.message || '')) {
    log('INFO', `[${target.name}] Skipping auto-fix branch ${run.head_branch} (loop prevention).`);
    return;
  }

  const finalRun = run.status === 'completed' ? run : await waitForRunCompletion(target, run.id);
  if (finalRun.conclusion === 'success') {
    await sendAlert(`PASSED GREEN: ${target.name} (${target.repoSlug}) run #${finalRun.run_number} (${finalRun.html_url || ''})`);
    return;
  }

  const failedLogs = await captureFailedLogs(target, finalRun.id);
  if (looksFlakyOnly(failedLogs) && flakyRetriesLeft > 0) {
    log('INFO', `[${target.name}] Detected transient flaky failure on #${finalRun.run_number}. Retrying failed jobs once...`);
    await rerunFailedJobs(target, finalRun.id);
    await new Promise((r) => setTimeout(r, 8000));
    const retried = await waitForRunCompletion(target, finalRun.id);
    return processRun(target, retried, flakyRetriesLeft - 1);
  }

  if (getConfig().phoneApprovalMode === 'ask_phone') {
    const failedTests = extractFailedTestCases(failedLogs);
    const preview = failedTests.length ? failedTests.slice(0, 8).join('\n') : failedLogs.slice(0, 400);
    await createDecisionRequest({
      source: 'autopilot-daemon',
      targetDevice: 'android',
      actionType: 'dispatch_ai',
      title: `CI Failed: ${target.name} #${finalRun.run_number} — Fix via Claude + Antigravity?`,
      message: `Failed cases:\n${preview}\n\nTap YES on your phone to route directly to Claude Code & Antigravity on Desktop.`,
      payload: { ...target, runId: finalRun.id, runNumber: finalRun.run_number, htmlUrl: finalRun.html_url || '' },
    });
    return;
  }

  await dispatchRepair(target, finalRun, failedLogs);
}

// Daemon Controller for Desktop UI
class DaemonManager {
  constructor() {
    this.running = false;
    this.timer = null;
    this.seenIds = new Set();
    this.inFlight = new Set();
    this.startedAt = null;
    this.lastPollAt = null;
  }

  getState() {
    return {
      running: this.running,
      startedAt: this.startedAt,
      lastPollAt: this.lastPollAt,
      inFlightCount: this.inFlight.size,
      seenCount: this.seenIds.size,
    };
  }

  start() {
    if (this.running) return this.getState();
    this.running = true;
    this.startedAt = new Date().toISOString();
    log('INFO', '24/7 Daemon started across all configured targets.');
    this._tick();
    return this.getState();
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    log('INFO', '24/7 Daemon stopped.');
    return this.getState();
  }

  async _tick() {
    if (!this.running) return;
    this.lastPollAt = new Date().toISOString();
    const targets = loadTargets();
    for (const target of targets) {
      if (!this.running) break;
      try {
        const latest = await fetchLatestRun(target);
        if (latest && !this.seenIds.has(latest.id) && !this.inFlight.has(latest.id)) {
          this.seenIds.add(latest.id);
          this.inFlight.add(latest.id);
          processRun(target, latest)
            .catch((err) => log('ERROR', `[${target.name}] ${err instanceof Error ? err.message : String(err)}`))
            .finally(() => this.inFlight.delete(latest.id));
        }
      } catch (err) {
        log('ERROR', `[${target.name}] ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (this.running) {
      this.timer = setTimeout(() => this._tick(), getConfig().pollIntervalMs);
    }
  }
}

export const daemonManager = new DaemonManager();

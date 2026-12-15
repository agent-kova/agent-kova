#!/usr/bin/env node
/**
 * desktop-server.mjs
 * Localhost-only (127.0.0.1:4789) Desktop backend + authenticated LAN Mobile Bridge (0.0.0.0:4790).
 */

import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import {
  APP_DIR,
  captureFailedLogs,
  createDecisionRequest,
  daemonManager,
  dispatchRepair,
  fetchLatestRun,
  getAllStatuses,
  getLogs,
  getSettingsSafe,
  listDecisions,
  listTasks,
  loadTargets,
  log,
  logEmitter,
  processRun,
  rerunFailedJobs,
  respondToDecision,
  saveTargets,
  triggerWorkflowRun,
  updateEnvSettings,
  verifyGitHubAuth,
} from './autopilot-core.mjs';

const UI_PATH = path.join(APP_DIR, 'ui', 'index.html');
const MOBILE_UI_PATH = path.join(APP_DIR, 'ui', 'mobile.html');
const MANIFEST_PATH = path.join(APP_DIR, 'ui', 'manifest.json');
const ASSETS_DIR = path.join(APP_DIR, 'assets');
const EDGE_PROFILE_DIR = path.join(APP_DIR, '.edge-app-profile');
const PAIR_TOKEN_PATH = path.join(APP_DIR, '.mobile_pair_token');
const DEFAULT_PORT = Number(process.env.CI_DESKTOP_PORT || 4789);
const MOBILE_PORT = Number(process.env.CI_MOBILE_PORT || 4790);

function getOrCreatePairToken() {
  if (fsSync.existsSync(PAIR_TOKEN_PATH)) {
    const existing = fsSync.readFileSync(PAIR_TOKEN_PATH, 'utf8').trim();
    if (existing.length >= 16) return existing;
  }
  const fresh = crypto.randomBytes(12).toString('hex');
  fsSync.writeFileSync(PAIR_TOKEN_PATH, fresh + '\n', 'utf8');
  return fresh;
}

function rotatePairToken() {
  const fresh = crypto.randomBytes(12).toString('hex');
  fsSync.writeFileSync(PAIR_TOKEN_PATH, fresh + '\n', 'utf8');
  return fresh;
}

function getLanIpv4Addresses() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const [iface, addrs] of Object.entries(nets)) {
    for (const addr of addrs || []) {
      if (addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('169.254.')) {
        ips.push({ iface, address: addr.address });
      }
    }
  }
  return ips;
}

function parseCookies(cookieHeader = '') {
  const out = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(JSON.stringify(payload));
}

function safeTokenEquals(candidate, expected) {
  if (!candidate || !expected) return false;
  const a = Buffer.from(String(candidate));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const FAILED_AUTH_BY_IP = new Map();
function isRateLimited(ip) {
  const rec = FAILED_AUTH_BY_IP.get(ip);
  if (!rec) return false;
  if (Date.now() > rec.resetAt) {
    FAILED_AUTH_BY_IP.delete(ip);
    return false;
  }
  return rec.count >= 10;
}
function recordAuthFailure(ip) {
  const now = Date.now();
  const rec = FAILED_AUTH_BY_IP.get(ip);
  if (!rec || now > rec.resetAt) {
    FAILED_AUTH_BY_IP.set(ip, { count: 1, resetAt: now + 5 * 60 * 1000 });
  } else {
    rec.count += 1;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function findTargetFromPayload(targets, body) {
  return targets.find(
    (t) =>
      t.repoSlug === body.repoSlug &&
      t.workflowFile === body.workflowFile &&
      t.branch === body.branch,
  );
}

const MIME_TYPES = {
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.html': 'text/html; charset=utf-8',
};

// Mobile LAN + HTTPS Tunnel Bridge Manager
class MobileBridgeManager {
  constructor() {
    this.server = null;
    this.tunnelProc = null;
    this.tunnelUrl = '';
    this.tunnelError = '';
    this.running = false;
    this.port = MOBILE_PORT;
    this.token = getOrCreatePairToken();
  }

  getInfo() {
    const ips = getLanIpv4Addresses();
    const primaryIp = ips[0]?.address || '127.0.0.1';
    const lanBase = `http://${primaryIp}:${this.port}`;
    const activeBase = this.tunnelUrl || lanBase;
    const pairUrl = `${activeBase}/mobile?token=${this.token}`;
    const apkUrl = `${activeBase}/download/apk?token=${this.token}`;
    const hasApk = fsSync.existsSync(path.join(ASSETS_DIR, 'CI-Autopilot.apk'));
    return {
      running: this.running,
      port: this.port,
      token: this.token,
      ips,
      tunnelUrl: this.tunnelUrl,
      tunnelError: this.tunnelError,
      lanBaseUrl: lanBase,
      lanPairUrl: `${lanBase}/mobile?token=${this.token}`,
      pairUrl,
      apkUrl,
      hasApk,
      baseUrl: activeBase,
    };
  }

  rotateToken() {
    this.token = rotatePairToken();
    log('INFO', 'Rotated Android pairing token.');
    return this.getInfo();
  }

  _startTunnel() {
    if (this.tunnelProc) return Promise.resolve(this.tunnelUrl);
    const localBin = path.join(APP_DIR, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
    const exe = fsSync.existsSync(localBin) ? localBin : 'cloudflared';
    this.tunnelUrl = '';
    this.tunnelError = '';

    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };

      const proc = spawn(
        exe,
        ['tunnel', '--url', `http://127.0.0.1:${this.port}`, '--no-autoupdate'],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      this.tunnelProc = proc;

      const onOutput = (chunk) => {
        const text = chunk.toString();
        const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (match && !this.tunnelUrl) {
          this.tunnelUrl = match[0];
          log('INFO', `Android HTTPS Tunnel live: ${this.tunnelUrl}`);
          done(this.tunnelUrl);
        }
      };

      proc.stdout?.on('data', onOutput);
      proc.stderr?.on('data', onOutput);
      proc.on('error', (err) => {
        this.tunnelError = err.message;
        log('WARN', `Cloudflared tunnel unavailable: ${err.message}`);
        this.tunnelProc = null;
        done('');
      });
      proc.on('exit', () => {
        this.tunnelProc = null;
      });

      setTimeout(() => done(this.tunnelUrl), 12000);
    });
  }

  async start() {
    if (!this.running) {
      this.server = createSharedRequestHandler({ isMobileBridge: true, bridge: this });
      await new Promise((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(this.port, '0.0.0.0', () => {
          this.running = true;
          log('INFO', `Android Mobile Bridge listening on http://0.0.0.0:${this.port}`);
          resolve();
        });
      });
    }
    await this._startTunnel();
    return this.getInfo();
  }

  async stop() {
    if (this.tunnelProc) {
      try {
        this.tunnelProc.kill();
      } catch {
        // ignore
      }
      this.tunnelProc = null;
      this.tunnelUrl = '';
    }
    if (!this.running || !this.server) return this.getInfo();
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
    this.running = false;
    log('INFO', 'Android Mobile Bridge & HTTPS Tunnel stopped.');
    return this.getInfo();
  }
}

export const mobileBridge = new MobileBridgeManager();

function isBridgeAuthorized(req, reqUrl, bridge) {
  const tokenParam = reqUrl.searchParams.get('token') || '';
  const headerToken = req.headers['x-pair-token'] || '';
  const cookies = parseCookies(req.headers.cookie || '');
  return (
    safeTokenEquals(tokenParam, bridge.token) ||
    safeTokenEquals(headerToken, bridge.token) ||
    safeTokenEquals(cookies.ci_pair, bridge.token)
  );
}

function createSharedRequestHandler({ isMobileBridge = false, bridge = mobileBridge } = {}) {
  const PUBLIC_ASSET_EXTS = new Set(['.png', '.ico', '.svg', '.jpg']);
  const isLoopbackRemote = (addr = '') =>
    addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';

  return http.createServer(async (req, res) => {
    try {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'no-referrer');

      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = reqUrl.pathname;

      // Public static PWA icons/manifest
      if (req.method === 'GET' && pathname === '/manifest.json') {
        const raw = await fs.readFile(MANIFEST_PATH, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' });
        res.end(raw);
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/assets/')) {
        const safeName = path.basename(pathname);
        const ext = path.extname(safeName).toLowerCase();
        const assetPath = path.join(ASSETS_DIR, safeName);
        if (!PUBLIC_ASSET_EXTS.has(ext) || !assetPath.startsWith(ASSETS_DIR) || !fsSync.existsSync(assetPath)) {
          sendJson(res, 404, { error: 'Asset not found' });
          return;
        }
        const data = await fs.readFile(assetPath);
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        res.end(data);
        return;
      }

      // Enforce token auth + rate limiting on the LAN/Tunnel Mobile Bridge
      if (isMobileBridge) {
        const remoteAddr = String(req.socket?.remoteAddress || 'unknown');
        const clientIp = isLoopbackRemote(remoteAddr) && req.headers['cf-connecting-ip']
          ? String(req.headers['cf-connecting-ip'])
          : remoteAddr;
        if (isRateLimited(clientIp)) {
          sendJson(res, 429, { error: 'Too many failed auth attempts. Try again in 5 minutes.' });
          return;
        }
        if (!isBridgeAuthorized(req, reqUrl, bridge)) {
          recordAuthFailure(clientIp);
          sendJson(res, 401, { error: 'Unauthorized: invalid or missing pairing token' });
          return;
        }
        FAILED_AUTH_BY_IP.delete(clientIp);
        const tokenParam = reqUrl.searchParams.get('token');
        if (safeTokenEquals(tokenParam, bridge.token) && (pathname === '/' || pathname === '/mobile')) {
          const isHttps = req.headers['x-forwarded-proto'] === 'https';
          res.setHeader(
            'Set-Cookie',
            `ci_pair=${encodeURIComponent(bridge.token)}; Path=/; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`,
          );
        }
      }

      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/mobile')) {
        const targetHtml = isMobileBridge || pathname === '/mobile' ? MOBILE_UI_PATH : UI_PATH;
        const html = await fs.readFile(targetHtml, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && pathname === '/download/apk') {
        const apkPath = path.join(ASSETS_DIR, 'CI-Autopilot.apk');
        if (!fsSync.existsSync(apkPath)) {
          sendJson(res, 404, { error: 'CI-Autopilot.apk not built yet' });
          return;
        }
        const stat = await fs.stat(apkPath);
        res.writeHead(200, {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Disposition': 'attachment; filename="CI-Autopilot.apk"',
          'Content-Length': stat.size,
          'Cache-Control': 'no-store',
        });
        fsSync.createReadStream(apkPath).pipe(res);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'init', logs: getLogs() })}\n\n`);
        const onLog = (entry) => {
          res.write(`data: ${JSON.stringify({ type: 'log', entry })}\n\n`);
        };
        const onDecision = (ev) => {
          res.write(`data: ${JSON.stringify({ type: 'decision', ...ev })}\n\n`);
        };
        logEmitter.on('log', onLog);
        logEmitter.on('decision', onDecision);
        req.on('close', () => {
          logEmitter.off('log', onLog);
          logEmitter.off('decision', onDecision);
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        const targets = loadTargets();
        let auth = { authenticated: false };
        try {
          auth = await verifyGitHubAuth(targets);
        } catch (err) {
          auth = { authenticated: false, error: err instanceof Error ? err.message : String(err) };
        }
        sendJson(res, 200, { ok: true, auth, daemon: daemonManager.getState() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const targets = loadTargets();
        const statuses = await getAllStatuses(targets);
        const tasks = await listTasks();
        sendJson(res, 200, {
          statuses,
          daemon: daemonManager.getState(),
          taskCount: tasks.length,
          fetchedAt: new Date().toISOString(),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/trigger') {
        const body = await readJsonBody(req);
        const targets = loadTargets();
        const selected = body.all ? targets : [findTargetFromPayload(targets, body)].filter(Boolean);
        if (!selected.length) return sendJson(res, 400, { error: 'Target not found' });

        const started = [];
        for (const t of selected) {
          const run = await triggerWorkflowRun(t);
          started.push({ target: t, runNumber: run?.run_number ?? null, runId: run?.id ?? null });
          if (run) {
            processRun(t, run).catch((err) =>
              log('ERROR', `[${t.name}] Background watch error: ${err instanceof Error ? err.message : String(err)}`),
            );
          }
        }
        sendJson(res, 200, { ok: true, started });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/rerun') {
        const body = await readJsonBody(req);
        const targets = loadTargets();
        const target = findTargetFromPayload(targets, body);
        if (!target || !body.runId) return sendJson(res, 400, { error: 'Missing target or runId' });
        await rerunFailedJobs(target, body.runId);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/dispatch') {
        const body = await readJsonBody(req);
        const targets = loadTargets();
        const target = findTargetFromPayload(targets, body);
        if (!target) return sendJson(res, 400, { error: 'Target not found' });

        const allowedAgents = new Set(['antigravity', 'claude']);
        const targetAgents = Array.isArray(body.targetAgents)
          ? body.targetAgents.map((a) => String(a).toLowerCase()).filter((a) => allowedAgents.has(a))
          : null;

        const run = body.runId
          ? { id: body.runId, run_number: body.runNumber || body.runId, html_url: body.htmlUrl || '' }
          : await fetchLatestRun(target);
        if (!run) return sendJson(res, 404, { error: 'No run found for target' });

        const logs = await captureFailedLogs(target, run.id);
        // Execute repair asynchronously so mobile/desktop UI responds immediately without timeout
        dispatchRepair(target, run, logs, {
          skipCloneIfQueuedOnly: true,
          targetAgents: targetAgents?.length ? targetAgents : null,
        })
          .then((saved) => log('INFO', `[${target.name}] Dispatch complete -> ${saved?.fileName || 'done'}`))
          .catch((err) => log('ERROR', `[${target.name}] Dispatch error: ${err instanceof Error ? err.message : String(err)}`));

        sendJson(res, 200, {
          ok: true,
          status: 'dispatched',
          agents: targetAgents?.length ? targetAgents : ['antigravity', 'claude'],
          runNumber: run.run_number,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/tasks') {
        const tasks = await listTasks();
        sendJson(res, 200, { tasks });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/decisions') {
        const decisions = await listDecisions();
        sendJson(res, 200, { decisions });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/decisions/request') {
        const body = await readJsonBody(req);
        const allowedActions = new Set(['custom_approval', 'dispatch_ai', 'trigger_workflow', 'rerun_failed', 'daemon_start', 'daemon_stop']);
        const actionType = allowedActions.has(body.actionType) ? body.actionType : 'custom_approval';
        const created = await createDecisionRequest({
          source: isMobileBridge ? 'android' : (body.source || 'desktop'),
          targetDevice: isMobileBridge ? 'desktop' : (body.targetDevice || 'android'),
          actionType,
          title: body.title || 'Approval Required',
          message: body.message || '',
          payload: body.payload || {},
        });
        sendJson(res, 200, { ok: true, decision: created });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/decisions/respond') {
        const body = await readJsonBody(req);
        const updated = await respondToDecision(body.id, {
          decision: body.decision,
          note: body.note || '',
          responder: isMobileBridge ? 'android' : (body.responder || 'desktop'),
        });
        sendJson(res, 200, { ok: true, decision: updated });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/targets') {
        sendJson(res, 200, { targets: loadTargets() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/daemon') {
        sendJson(res, 200, daemonManager.getState());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/daemon/start') {
        sendJson(res, 200, daemonManager.start());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/daemon/stop') {
        sendJson(res, 200, daemonManager.stop());
        return;
      }

      // Desktop-only endpoints (never exposed over LAN Mobile Bridge)
      if (!isMobileBridge) {
        if (req.method === 'POST' && pathname === '/api/targets') {
          const body = await readJsonBody(req);
          const saved = await saveTargets(body.targets);
          log('INFO', `Saved ${saved.length} CI target(s) to targets.json.`);
          sendJson(res, 200, { ok: true, targets: saved });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/settings') {
          sendJson(res, 200, getSettingsSafe());
          return;
        }

        if (req.method === 'POST' && pathname === '/api/settings') {
          const body = await readJsonBody(req);
          const updated = await updateEnvSettings(body.updates || {});
          sendJson(res, 200, { ok: true, ...updated });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/mobile/info') {
          sendJson(res, 200, mobileBridge.getInfo());
          return;
        }

        if (req.method === 'GET' && pathname === '/api/mobile/qr.svg') {
          const info = mobileBridge.getInfo();
          const mode = reqUrl.searchParams.get('mode') || 'pair';
          const payload = mode === 'apk' ? info.apkUrl : info.pairUrl;
          const svg = await QRCode.toString(payload, { type: 'svg', margin: 2, width: 240 });
          res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(svg);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/mobile/start') {
          sendJson(res, 200, await mobileBridge.start());
          return;
        }

        if (req.method === 'POST' && pathname === '/api/mobile/stop') {
          sendJson(res, 200, await mobileBridge.stop());
          return;
        }

        if (req.method === 'POST' && pathname === '/api/mobile/rotate-token') {
          sendJson(res, 200, mobileBridge.rotateToken());
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = msg === 'Invalid JSON body' || msg === 'Request body too large' ? 400 : 500;
      log('ERROR', msg);
      sendJson(res, code, { error: msg });
    }
  });
}

function launchFallbackBrowser(url) {
  const edgePaths = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ];
  const exe = edgePaths.find((p) => fsSync.existsSync(p));
  if (exe) {
    fsSync.mkdirSync(EDGE_PROFILE_DIR, { recursive: true });
    const child = spawn(
      exe,
      [`--app=${url}`, '--window-size=1440,920', `--user-data-dir=${EDGE_PROFILE_DIR}`, '--no-first-run'],
      { detached: true, stdio: 'ignore' },
    );
    child.unref();
    return;
  }
  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
    child.unref();
  }
}

export function startDesktopServer({ port = DEFAULT_PORT, openBrowser = false } = {}) {
  const server = createSharedRequestHandler({ isMobileBridge: false });
  return new Promise((resolve, reject) => {
    const tryListen = (candidatePort) => {
      server.once('error', (err) => {
        if (err.code === 'EADDRINUSE' && candidatePort !== 0) {
          tryListen(0);
          return;
        }
        reject(err);
      });
      server.listen(candidatePort, '127.0.0.1', () => {
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : candidatePort;
        const url = `http://127.0.0.1:${actualPort}`;
        log('INFO', `CI Autopilot Desktop backend running at ${url}`);
        if (openBrowser) launchFallbackBrowser(url);
        resolve({ server, port: actualPort, url });
      });
    };
    tryListen(port);
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = new Set(process.argv.slice(2));
  startDesktopServer({ openBrowser: !args.has('--no-open') }).catch((err) => {
    log('FATAL', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

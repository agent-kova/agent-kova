# CI Autopilot — Independent Multi-Repo Coordinator

Run CI Autopilot completely independently on your office server, cloud VM, Docker host, or workstation. By default it monitors all workflows in [`targets.json`](./targets.json) and dispatches failure tasks to **both Antigravity and Claude**.

## Monitored Targets (`targets.json`)
- **Functional Vaults:** `B4igo/b4igo-webautomation` → `functional-vault-tests.yml` (`stage`)
- **Role-Based Workflows:** `B4igo/b4igo-webautomation` → `rolebased-workflows.yml` (`stage`)
- **Postman API Tests:** `B4igo/b4igo-webautomation` → `postman-api-tests.yml` (`main`)
- **Robot E2E Tests:** `B4igo/b4igo-backend` → `robot-e2e-tests.yml` (`stage`)

## Desktop App (Full UI)

Double-click [`launch-desktop.cmd`](./launch-desktop.cmd) or run:

```bash
npm run desktop
```

This starts the local coordinator on `http://127.0.0.1:4789` and opens a standalone desktop window with:
- **Live Dashboard** (all targets, job progress bars, one-click Trigger / Retry Failed / Dispatch to Antigravity + Claude)
- **Agent Tasks** (inspect failure logs, Antigravity & Claude dispatch statuses, copy prompts)
- **Live Logs** (real-time Server-Sent Events stream)
- **Targets & Settings** (manage `targets.json`, repair engines, and `.env` keys)

## Commands

```bash
# Instant status across all repos/workflows (PASSED / FAILED / RUNNING + job breakdown)
npm run status

# Watch all running workflows until completion, retry flakes, and dispatch Antigravity + Claude tasks on failure
npm run watch

# Trigger all targets (or pass --workflow / --repo / --branch for one), watch, and auto-heal
npm run trigger

# Run 24/7 autonomous daemon across all targets
npm run daemon

# View dispatched / queued Antigravity & Claude tasks
npm run tasks
```

You can also target a single workflow anytime:

```bash
node ci-autopilot-agent.mjs --trigger --workflow rolebased-workflows.yml --branch stage
```

## Push to Your Own Independent Repo

```bash
git init -b main
cp .env.example .env
git add .
git commit -m "feat: add independent multi-repo CI Autopilot"
git remote add origin https://github.com/<your-org>/<your-repo>.git
git push -u origin main
```

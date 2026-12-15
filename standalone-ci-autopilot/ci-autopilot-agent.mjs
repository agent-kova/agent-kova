#!/usr/bin/env node
/**
 * CI Autopilot CLI Wrapper (delegates to autopilot-core.mjs)
 */

import {
  fetchLatestRun,
  getAllStatuses,
  getConfig,
  listTasks,
  loadTargets,
  log,
  processRun,
  triggerWorkflowRun,
  verifyGitHubAuth,
} from './autopilot-core.mjs';

function getCliFlagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < argv.length && !argv[idx + 1].startsWith('--')) {
    return argv[idx + 1].trim();
  }
  return '';
}

async function main() {
  const argv = process.argv.slice(2);
  const args = new Set(argv);

  if (args.has('--tasks')) {
    const tasks = await listTasks();
    if (!tasks.length) {
      console.log('No tasks queued yet.');
      return;
    }
    for (const t of tasks) {
      const agStatus = t.agents?.antigravity?.status || 'n/a';
      const clStatus = t.agents?.claude?.status || 'n/a';
      console.log(
        `[${t.name || t.workflowFile}] Run #${t.runNumber} (${t.repoSlug} @ ${t.branch}) | Antigravity=${agStatus} | Claude=${clStatus}`,
      );
    }
    return;
  }

  const targets = loadTargets({
    repoFlag: getCliFlagValue(argv, '--repo'),
    workflowFlag: getCliFlagValue(argv, '--workflow'),
    branchFlag: getCliFlagValue(argv, '--branch'),
  });

  await verifyGitHubAuth(targets);
  log('INFO', `Verified private GitHub access (${targets.length} target(s)).`);

  if (args.has('--status')) {
    const statuses = await getAllStatuses(targets);
    console.log('\n=== CI AUTOPILOT LIVE STATUS ===');
    for (const s of statuses) {
      if (!s.run) {
        console.log(`- ${s.target.name} (${s.target.repoSlug} | ${s.target.workflowFile} @ ${s.target.branch}): ${s.status}`);
        continue;
      }
      console.log(
        `- ${s.target.name} (${s.target.repoSlug} | ${s.target.workflowFile} @ ${s.target.branch}): ${s.status} | Run #${s.run.runNumber} | Jobs: ${s.jobs.passed}/${s.jobs.total} passed | ${s.run.htmlUrl}`,
      );
      if (s.jobs.running.length) console.log(`    Running jobs: ${s.jobs.running.join(', ')}`);
      if (s.jobs.failed.length) console.log(`    Failed jobs:  ${s.jobs.failed.join(', ')}`);
    }
    console.log('');
    return;
  }

  if (args.has('--trigger')) {
    const triggered = await Promise.all(
      targets.map(async (t) => ({ target: t, run: await triggerWorkflowRun(t) })),
    );
    await Promise.allSettled(triggered.map(({ target, run }) => processRun(target, run)));
    return;
  }

  if (args.has('--daemon')) {
    const cfg = getConfig();
    log('INFO', `CI Autopilot 24/7 daemon active for ${targets.length} target(s). Polling every ${cfg.pollIntervalMs / 1000}s...`);
    const seenIds = new Set();
    const inFlight = new Set();
    while (true) {
      for (const target of targets) {
        try {
          const latest = await fetchLatestRun(target);
          if (latest && !seenIds.has(latest.id) && !thisInFlight(inFlight, latest.id)) {
            seenIds.add(latest.id);
            inFlight.add(latest.id);
            processRun(target, latest)
              .catch((err) => log('ERROR', `[${target.name}] ${err instanceof Error ? err.message : String(err)}`))
              .finally(() => inFlight.delete(latest.id));
          }
        } catch (err) {
          log('ERROR', `[${target.name}] ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      await new Promise((r) => setTimeout(r, cfg.pollIntervalMs));
    }
  }

  await Promise.allSettled(
    targets.map(async (target) => {
      const latest = await fetchLatestRun(target);
      return processRun(target, latest);
    }),
  );
}

function thisInFlight(set, id) {
  return set.has(id);
}

main().catch((err) => {
  log('FATAL', err instanceof Error ? err.message : String(err));
  process.exit(1);
});

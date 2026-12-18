// One long-running GitHub Actions job that collects official status data every
// five minutes and publishes each validated collection to the `status-data`
// branch. It replaces the per-refresh Pages redeploy, the continuity keeper and
// the freshness watcher: the site is redeployed only when its code changes.
//
// Vendor collection runs in a child process with every GitHub token removed
// from its environment. Only the publish step below sees PUBLISH_TOKEN, and it
// reaches git through GIT_CONFIG_* variables, never through argv or a file.
//
// A failed or rejected cycle publishes nothing, so the branch keeps the last
// valid payload and the browser shows its age and the stale warning after 20
// minutes. Nothing here infers vendor health from a collection failure.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DATA_BRANCH = 'status-data';
export const CYCLE_MINUTES = 5;
export const DEFAULT_BUDGET_MINUTES = 335;
const COLLECTION_TIMEOUT_MS = 4 * 60 * 1000;
const TOKEN_VARIABLES = ['GITHUB_TOKEN', 'GH_TOKEN', 'PUBLISH_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN'];

const root = fileURLToPath(new URL('..', import.meta.url));
const publicDir = path.join(root, 'public');
const statusFile = path.join(publicDir, 'status.json');
const advisoriesFile = path.join(publicDir, 'm365-advisories.json');
const previousFile = path.join(publicDir, 'previous-status.json');

export function collectionEnvironment(environment = process.env) {
  const clean = { ...environment };
  for (const name of TOKEN_VARIABLES) delete clean[name];
  // Cycle results are summarized once below; a child must not append its own table every five minutes.
  delete clean.GITHUB_STEP_SUMMARY;
  return clean;
}

export function dataVersion({ commit, runId, cycle, generatedAt }) {
  return [`commit: ${commit}`, `collector_run_id: ${runId}`, `cycle: ${cycle}`, `generated_at: ${generatedAt}`, ''].join('\n');
}

export function nextCycleDelay(cycleStartedAt, now, cycleMinutes = CYCLE_MINUTES) {
  return Math.max(0, cycleStartedAt + cycleMinutes * 60_000 - now);
}

function run(command, args, { env = collectionEnvironment(), timeout = COLLECTION_TIMEOUT_MS, cwd = root } = {}) {
  const result = spawnSync(command, args, { cwd, env, timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const output = `${result.stdout || ''}${result.stderr || ''}`;
  if (result.error || result.status !== 0)
    throw new Error(`${command} ${args.join(' ')} failed (${result.error?.message || `exit ${result.status}`}): ${output.slice(-1500)}`);
  return output;
}

function readOutputs(file) {
  if (!fs.existsSync(file)) return {};
  return Object.fromEntries(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => {
    const index = line.indexOf('=');
    return [line.slice(0, index), line.slice(index + 1)];
  }));
}

async function seedPriorSnapshot(repository) {
  // History, reliability windows and failure streaks continue from the last
  // published payload. Its absence only starts a fresh history.
  for (const url of [`https://raw.githubusercontent.com/${repository}/${DATA_BRANCH}/status.json`, 'https://dmo18.github.io/sst/status.json']) {
    try {
      const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
      if (!response.ok) continue;
      const text = await response.text();
      JSON.parse(text);
      fs.writeFileSync(previousFile, text);
      console.log(`Prior snapshot loaded from ${url}.`);
      return;
    } catch (error) {
      console.warn(`Prior snapshot unavailable from ${url}: ${error.message}`);
    }
  }
}

function publish({ repository, token, version }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'status-data-'));
  try {
    fs.copyFileSync(statusFile, path.join(directory, 'status.json'));
    // Supplementary reading only; its absence never stops publication.
    if (fs.existsSync(advisoriesFile)) fs.copyFileSync(advisoriesFile, path.join(directory, 'm365-advisories.json'));
    fs.writeFileSync(path.join(directory, 'data-version.txt'), version);
    const gitEnv = {
      ...collectionEnvironment(),
      GIT_AUTHOR_NAME: 'github-actions[bot]',
      GIT_AUTHOR_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'github-actions[bot]',
      GIT_COMMITTER_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`
    };
    const git = (...args) => run('git', args, { env: gitEnv, cwd: directory, timeout: 60_000 });
    // One orphan commit, force-pushed: the branch never accumulates history.
    git('init', '-q', '-b', DATA_BRANCH);
    git('add', '--all');
    git('commit', '-q', '-m', 'Publish validated status data');
    git('push', '--force', '-q', process.env.COLLECTOR_PUSH_URL || `https://github.com/${repository}.git`, `HEAD:refs/heads/${DATA_BRANCH}`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function summarize(line) {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

async function cycle({ number, repository, token }) {
  const outputs = path.join(os.tmpdir(), `collector-cycle-${number}.txt`);
  fs.rmSync(outputs, { force: true });
  run('npm', ['run', 'update-status']);
  run('node', ['--experimental-strip-types', 'scripts/audit-enabled-providers.mjs', 'public/status.json']);
  run('npm', ['run', 'validate-browser-payload']);
  run('node', ['--experimental-strip-types', 'scripts/verify-release-contract.mjs', 'public/status.json'], { env: { ...collectionEnvironment(), GITHUB_OUTPUT: outputs } });
  const { state, description } = readOutputs(outputs);
  if (state !== 'success' && state !== 'failure') throw new Error('release contract returned no coverage result');

  const payload = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  publish({
    repository,
    token,
    version: dataVersion({ commit: process.env.GITHUB_SHA || 'local', runId: process.env.GITHUB_RUN_ID || 'local', cycle: number, generatedAt: payload.generated_at })
  });
  // The published payload becomes the next cycle's prior snapshot.
  fs.copyFileSync(statusFile, previousFile);
  return { state, description, generatedAt: payload.generated_at };
}

async function main() {
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.PUBLISH_TOKEN;
  if (!repository || !token) throw new Error('GITHUB_REPOSITORY and PUBLISH_TOKEN are required to publish status data');
  const budgetMinutes = Number(process.env.COLLECTOR_BUDGET_MINUTES || DEFAULT_BUDGET_MINUTES);
  const maxCycles = Number(process.env.COLLECTOR_MAX_CYCLES || Number.POSITIVE_INFINITY);
  const deadline = Date.now() + budgetMinutes * 60_000;

  fs.mkdirSync(publicDir, { recursive: true });
  await seedPriorSnapshot(repository);
  summarize('### Status data collection\n\n| Cycle | Generated | Coverage | Evidence |\n| --- | --- | --- | --- |');

  let failures = 0;
  let consecutiveFailures = 0;
  for (let number = 1; number <= maxCycles && Date.now() < deadline; number += 1) {
    const startedAt = Date.now();
    try {
      const result = await cycle({ number, repository, token });
      consecutiveFailures = 0;
      const coverage = result.state === 'success' ? 'Source retrieval complete (vendor health may remain unknown)' : 'Source retrieval incomplete';
      summarize(`| ${number} | ${result.generatedAt} | ${coverage} | ${result.description.replace(/\|/g, '/')} |`);
      if (result.state !== 'success') console.log(`::warning title=Incomplete official-source coverage::Cycle ${number}: ${result.description}`);
    } catch (error) {
      failures += 1;
      consecutiveFailures += 1;
      summarize(`| ${number} | not published | Collection failed | ${String(error.message).split('\n')[0].replace(/\|/g, '/').slice(0, 300)} |`);
      console.error(error.message);
      // Six failed cycles is half an hour without new data; the branch keeps
      // the last valid payload and the browser already shows it as stale.
      if (consecutiveFailures === 6) console.log('::error title=Status data not published::Six consecutive collection cycles failed; the published payload is now stale.');
    }
    const wait = nextCycleDelay(startedAt, Date.now());
    if (Date.now() + wait >= deadline || number >= maxCycles) break;
    await new Promise(resolve => setTimeout(resolve, wait));
  }
  summarize(`\n${failures} failed cycle(s) in this collector run.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error);
    process.exit(1);
  });
}

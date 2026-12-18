import fs from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { collectionEnvironment, CYCLE_MINUTES, DATA_BRANCH, dataVersion, DEFAULT_BUDGET_MINUTES, nextCycleDelay } from '../collector-loop.mjs';

const read = path => fs.readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const release = read('.github/workflows/refresh-pages.yml');
const collector = read('.github/workflows/collect-status.yml');
const loop = read('scripts/collector-loop.mjs');

test('Pages is released only for code changes, never on a data schedule', () => {
  assert.match(release, /on:\n\s+push:\n\s+branches: \[main\]\n\s+workflow_dispatch:\n/);
  assert.doesNotMatch(release, /schedule:|cron:|repository_dispatch|freshness-recovery/);
  for (const removed of ['refresh-continuity.yml', 'status-freshness-watch.yml'])
    assert.equal(fs.existsSync(new URL(`../../.github/workflows/${removed}`, import.meta.url)), false, removed);
});

test('no workflow dispatches Pages releases for freshness', () => {
  for (const file of fs.readdirSync(new URL('../../.github/workflows/', import.meta.url)))
    assert.doesNotMatch(read(`.github/workflows/${file}`), /freshness-recovery|refresh-pages\.yml\/dispatches/, file);
});

test('one bounded collector job publishes data every five minutes and hands off', () => {
  assert.equal(CYCLE_MINUTES, 5);
  assert.equal(DATA_BRANCH, 'status-data');
  assert.ok(DEFAULT_BUDGET_MINUTES < 350);
  assert.match(collector, /group: status-collector\n\s+cancel-in-progress: \$\{\{ github\.event_name == 'push' \}\}/);
  assert.match(collector, /timeout-minutes: 350/);
  assert.match(collector, /COLLECTOR_BUDGET_MINUTES: "335"/);
  assert.match(collector, /run: node scripts\/collector-loop\.mjs/);
  assert.match(collector, /actions\/workflows\/collect-status\.yml\/dispatches/);
  assert.match(collector, /cron: "41 \* \* \* \*"/);
  // The loop never creates Pages deployments.
  assert.doesNotMatch(collector, /deploy-pages|pages:\s*write|id-token/);
});

test('collector keeps collection token-free and validation strict before publishing', () => {
  const env = collectionEnvironment({ PATH: '/bin', GITHUB_TOKEN: 'a', GH_TOKEN: 'b', PUBLISH_TOKEN: 'c', GITHUB_STEP_SUMMARY: '/tmp/x' });
  assert.deepEqual(env, { PATH: '/bin' });
  const order = ["run('npm', ['run', 'update-status'])", 'audit-enabled-providers.mjs', "'validate-browser-payload'", 'verify-release-contract.mjs', '\n  publish({'];
  const positions = order.map(marker => loop.indexOf(marker));
  for (const position of positions) assert.ok(position > 0);
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
  assert.match(loop, /warning title=Incomplete official-source coverage/);
  assert.match(loop, /GIT_CONFIG_KEY_0: 'http\.https:\/\/github\.com\/\.extraheader'/);
  assert.match(loop, /git\('init', '-q', '-b', DATA_BRANCH\)/);
  assert.match(loop, /'push', '--force'/);
  assert.match(collector, /persist-credentials: false/);
});

test('collector cycles keep a fixed cadence and label each publication', () => {
  assert.equal(nextCycleDelay(0, 60_000), 4 * 60_000);
  assert.equal(nextCycleDelay(0, 6 * 60_000), 0);
  assert.equal(
    dataVersion({ commit: 'abc', runId: '7', cycle: 3, generatedAt: '2026-12-17T00:00:00.000Z' }),
    'commit: abc\ncollector_run_id: 7\ncycle: 3\ngenerated_at: 2026-12-17T00:00:00.000Z\n'
  );
});

test('scheduled refresh keeps collection, payload validation and production smoke strict', () => {
  assert.match(release, /name: Collect and validate public status data without GitHub credentials\n\s+run:/);
  assert.match(release, /name: Verify browser payload compatibility before deployment\n\s+run:/);
  assert.match(release, /name: Verify truthful coverage, collection intelligence, and freshness\n\s+id: verify-status\n\s+run:/);
  assert.match(release, /name: Smoke-test deployed assets, payload, and collection contract\n\s+env:/);
  assert.match(release, /name: Deploy Pages, attempt 1[\s\S]*continue-on-error: true/);
  assert.match(release, /name: Deploy Pages, final attempt/);
});

test('every deployment exposes an immutable payload selected by deploy-version metadata', () => {
  assert.match(release, /node scripts\/prepare-versioned-status\.mjs dist/);
});

test('the browser reads the data branch first and keeps the release copy as fallback', () => {
  const source = read('src/statusDataSource.ts');
  const poller = read('src/usePayloadPoller.ts');
  const html = read('index.html');
  assert.match(source, /https:\/\/raw\.githubusercontent\.com\/dmo18\/sst\/\$\{DATA_BRANCH\}\//);
  assert.match(source, /\$\{import\.meta\.env\.BASE_URL\}\$\{file\}/);
  assert.match(poller, /const \[primaryUrl, fallbackUrl\] = statusDataUrls\('status\.json'\)/);
  assert.match(poller, /if \(!primary\.freshnessWarning\) return primary;/);
  assert.match(html, /connect-src 'self' ws: wss: https:\/\/raw\.githubusercontent\.com;/);
});

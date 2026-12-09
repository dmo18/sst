import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activeFeedEntries,
  canonicalizeProviderCatalog,
  dedupeIncidentEntries,
  discoverFeedUrls,
  entraConclusion,
  htmlIssueConclusion,
  loadPublicProvider,
  parseFeedEntries,
  parsePublicFeed,
  parseSlackCurrentStatus,
  publicPageUrl,
  resolvePublicSource,
  scopeFeedEntries
} from '../update-public-status.mjs';
import {
  additionalPublicOverrides,
  isUsRelevantIncident,
  parseOktaIncidentRecords,
  providerSpecificConclusion
} from '../public-source-repairs.mjs';
import {
  isEditorialIncidentEntry,
  isGenericIncidentTitle,
  isIncidentUsRelevant,
  parseNableIncidentRecords,
  providerIncidentConclusion
} from '../incident-detail-repairs.mjs';

const response = (body, status = 200, type = 'text/html') => new Response(body, {
  status,
  headers: { 'content-type': type }
});

test('Slack v2 current status API confirms healthy service without interpreting stale RSS', async () => {
  const original = globalThis.fetch;
  const provider = { id: 'slack', name: 'Slack', enabled: true, url: 'https://slack-status.com/api/v2.0.0/current' };
  globalThis.fetch = async () => response(JSON.stringify({ status: 'ok', active_incidents: [], date_updated: new Date().toISOString() }), 200, 'application/json');
  try {
    const result = await parseSlackCurrentStatus(provider);
    assert.equal(result.service_state, 'operational');
    assert.equal(result.source_state, 'available');
    assert.equal(result.source_type, 'slack-current-json');
    assert.equal(result.source, 'https://slack-status.com/api/v2.0.0/current');
  } finally { globalThis.fetch = original; }
});

test('Slack current outage carries vendor time, services and official incident link', async () => {
  const original = globalThis.fetch;
  const now = new Date().toISOString();
  globalThis.fetch = async () => response(JSON.stringify({
    status: 'active', active_incidents: [{
      id: '1234', date_created: now, date_updated: now,
      title: 'Slack messaging unavailable', type: 'outage', status: 'active',
      url: 'https://slack-status.com/issues/1234', services: ['Messaging'],
      notes: [{ date_created: now, body: 'Identified impact to messaging.' }]
    }]
  }), 200, 'application/json');
  try {
    const result = await parseSlackCurrentStatus({ id: 'slack', name: 'Slack', enabled: true });
    assert.equal(result.service_state, 'major');
    assert.equal(result.source_state, 'available');
    assert.equal(result.incidents.length, 1);
    assert.equal(result.incidents[0].id, 'slack:1234');
    assert.equal(result.incidents[0].affected_service, 'Messaging');
    assert.equal(result.incidents[0].latest_update, now);
  } finally { globalThis.fetch = original; }
});

test('a Slack notice is shown as maintenance and never sets a degraded or outage state', async () => {
  const original = globalThis.fetch;
  const now = new Date().toISOString();
  globalThis.fetch = async () => response(JSON.stringify({
    status: 'active', active_incidents: [{
      id: '1584', date_created: now, date_updated: now,
      title: 'Hybrid Post-Quantum Encryption Updates', type: 'notice', status: 'active',
      url: 'https://slack-status.com/2026-12/fba5a1806dc01de1', services: ['Connectivity'],
      notes: [{ date_created: now, body: 'Slack not loading or connecting may be seen during the rollout.' }]
    }]
  }), 200, 'application/json');
  try {
    const result = await parseSlackCurrentStatus({ id: 'slack', name: 'Slack', enabled: true });
    assert.equal(result.service_state, 'operational');
    assert.equal(result.incidents.length, 0);
    assert.equal(result.maintenance.length, 1);
    assert.equal(result.maintenance[0].status, 'in_progress');
    assert.equal(result.maintenance[0].title, 'Hybrid Post-Quantum Encryption Updates');
  } finally { globalThis.fetch = original; }
});

test('a Slack incident still sets a state when a notice is also posted', async () => {
  const original = globalThis.fetch;
  const now = new Date().toISOString();
  const item = (id, type, title) => ({ id, date_created: now, date_updated: now, title, type, status: 'active', url: `https://slack-status.com/${id}`, services: ['Messaging'], notes: [{ date_created: now, body: 'Update.' }] });
  globalThis.fetch = async () => response(JSON.stringify({ status: 'active', active_incidents: [item('1', 'notice', 'Planned rollout'), item('2', 'incident', 'Messages are delayed')] }), 200, 'application/json');
  try {
    const result = await parseSlackCurrentStatus({ id: 'slack', name: 'Slack', enabled: true });
    assert.equal(result.service_state, 'degraded');
    assert.deepEqual(result.incidents.map(incident => incident.title), ['Messages are delayed']);
    assert.equal(result.maintenance.length, 1);
  } finally { globalThis.fetch = original; }
});

test('statuspage API URLs resolve to public pages and feeds', () => {
  const provider = {
    id: 'vendor',
    name: 'Vendor',
    sourceType: 'statuspage',
    url: 'https://status.vendor.example/api/v2/summary.json'
  };
  const source = resolvePublicSource(provider);
  assert.equal(publicPageUrl(provider.url), 'https://status.vendor.example/');
  assert.equal(source.mode, 'status-html');
  assert.equal(source.confirmHealthyFromFeed, undefined);
  assert.deepEqual(source.feedCandidates, [
    'https://status.vendor.example/history.rss',
    'https://status.vendor.example/history.atom'
  ]);
});

test('Microsoft 365 uses the official public status JSON, without credentials', () => {
  const source = resolvePublicSource({ id: 'microsoft365', url: 'https://invalid.example', sourceType: 'limited-microsoft' });
  assert.equal(source.mode, 'microsoft-public-json');
  assert.equal(source.url, 'https://status.cloud.microsoft/api/posts/mac');
  assert.equal(source.pageUrl, 'https://status.cloud.microsoft/');
  assert.equal(source.sourceName, 'Microsoft official public service status');
});

test('a readable feed without health confirmation stays unknown rather than operational', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => response('<?xml version="1.0"?><rss><channel></channel></rss>', 200, 'application/rss+xml');
  try {
    const provider = { id: 'example-feed', name: 'Example', category: 'Cloud', priority: 50, sourceType: 'rss', url: 'https://status.example/feed.rss' };
    const source = { mode: 'feed', url: provider.url, sourceName: 'Example incident RSS', allowEmpty: true, confirmHealthyFromFeed: false };
    const result = await parsePublicFeed(provider, source);
    assert.equal(result.source_state, 'available');
    assert.equal(result.service_state, 'unknown');
    assert.equal(result.color, 'blue');
    assert.equal(result.ok, true);
    assert.match(result.status, /incident feed is readable; no active incident was found/i);
    assert.match(result.message, /does not confirm current component health/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const microsoftProvider = { id: 'microsoft365', name: 'Microsoft 365 public status', category: 'Cloud', priority: 100, sourceType: 'limited-microsoft', url: 'https://status.cloud.microsoft/api/' };
const microsoftPost = (overrides = {}) => ({ Id: 'post-1', AuthoredDateTime: '2026-10-13T22:33:33+00:00', LastUpdatedTime: new Date().toISOString(), Title: '', Message: '<div>This site is updated when service issues occur.</div>', Status: 'Available', ...overrides });
const microsoftWorkload = (name, overrides = {}) => ({ ServiceDisplayName: name, ServiceWorkloadName: name.replace(/\W+/g, ''), Id: null, AuthoredDateTime: '0001-01-01T00:00:00+00:00', LastUpdatedTime: new Date().toISOString(), Title: '', Message: '', Status: 'Operational', ...overrides });

function microsoftFetch(documents) {
  const requested = [];
  const fetchImpl = async url => {
    const fallbackHost = String(url).startsWith('https://msit.status.cloud.microsoft/');
    const key = String(url).split('/').at(-1);
    requested.push(fallbackHost ? `fallback:${key}` : key);
    const document = fallbackHost ? documents[`fallback:${key}`] : documents[key];
    if (document === undefined) return response('Not found', 404, 'text/plain');
    return response(typeof document === 'string' ? document : JSON.stringify(document), 200, 'application/json; charset=utf-8');
  };
  return { fetchImpl, requested };
}

test('Microsoft 365 is operational only when Microsoft publishes every public service as healthy', async () => {
  const originalFetch = globalThis.fetch;
  const { fetchImpl, requested } = microsoftFetch({
    mac: microsoftPost(),
    ppac: microsoftPost({ Id: 'post-2' }),
    m365Consumer: [microsoftWorkload('Outlook.com'), microsoftWorkload('OneDrive'), microsoftWorkload('Microsoft Teams Free')]
  });
  globalThis.fetch = fetchImpl;
  try {
    const result = await loadPublicProvider(microsoftProvider);
    assert.deepEqual(requested.sort(), ['m365Consumer', 'mac', 'ppac']);
    assert.equal(result.service_state, 'operational');
    assert.equal(result.source_state, 'available');
    assert.equal(result.source_type, 'microsoft-public-json');
    assert.equal(result.incidents.length, 0);
    assert.deepEqual(result.component_status.map(item => item.name), ['Microsoft 365 admin center', 'Power Platform admin center', 'Outlook.com', 'OneDrive', 'Microsoft Teams Free']);
    assert.ok(result.component_status.every(item => item.status === 'operational'));
    assert.match(result.status, /admin center available and 3 consumer services operational/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Microsoft 365 publishes a broad admin-center post and a degraded workload as incidents', async () => {
  const originalFetch = globalThis.fetch;
  const { fetchImpl } = microsoftFetch({
    mac: microsoftPost({ Id: 'MO1234567', Title: 'Users may be unable to access Exchange Online', Message: '<p>We are investigating reports that users are unable to access mailboxes.</p>', Status: 'Service degradation' }),
    ppac: microsoftPost({ Id: 'post-2' }),
    m365Consumer: [microsoftWorkload('Outlook.com', { Status: 'Service degradation', Message: 'Some users may be unable to send email.' }), microsoftWorkload('OneDrive')]
  });
  globalThis.fetch = fetchImpl;
  try {
    const result = await loadPublicProvider(microsoftProvider);
    assert.equal(result.service_state, 'major');
    assert.equal(result.incidents.length, 2);
    const broad = result.incidents.find(item => item.id === 'microsoft365:MO1234567');
    assert.equal(broad.title, 'Users may be unable to access Exchange Online');
    assert.equal(broad.color, 'red');
    assert.equal(broad.url, 'https://status.cloud.microsoft/');
    assert.doesNotMatch(broad.note, /<p>/);
    const workload = result.incidents.find(item => /Outlook\.com/.test(item.title));
    assert.equal(workload.affected_service, 'Outlook.com');
    assert.equal(result.component_status.find(item => item.name === 'Outlook.com').status, 'service_degradation');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Microsoft 365 fails closed on a missing document, an unknown state, or a changed shape', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = microsoftFetch({ mac: microsoftPost(), ppac: microsoftPost() }).fetchImpl;
    const missing = await loadPublicProvider(microsoftProvider);
    assert.equal(missing.service_state, 'unknown');
    assert.equal(missing.source_state, 'unavailable');
    assert.equal(missing.ok, false);

    globalThis.fetch = microsoftFetch({ mac: microsoftPost(), m365Consumer: [microsoftWorkload('Outlook.com', { Status: 'Investigating' })] }).fetchImpl;
    const unknown = await loadPublicProvider(microsoftProvider);
    assert.equal(unknown.service_state, 'unknown');
    assert.equal(unknown.source_state, 'limited');
    assert.match(unknown.message, /unrecognized state/i);

    globalThis.fetch = microsoftFetch({ mac: { posts: [] }, m365Consumer: [microsoftWorkload('Outlook.com')] }).fetchImpl;
    const drifted = await loadPublicProvider(microsoftProvider);
    assert.equal(drifted.service_state, 'unknown');
    assert.equal(drifted.source_state, 'limited');
    assert.match(drifted.message, /did not return a readable document for Microsoft 365 admin center/i);

    // The optional Power Platform document may be absent without blocking a conclusion.
    globalThis.fetch = microsoftFetch({ mac: microsoftPost(), m365Consumer: [microsoftWorkload('Outlook.com')] }).fetchImpl;
    const withoutOptional = await loadPublicProvider(microsoftProvider);
    assert.equal(withoutOptional.service_state, 'operational');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Entra uses the current Azure public status table instead of the latency-prone RSS feed', () => {
  const source = resolvePublicSource({ id: 'entra', url: 'https://invalid.example', sourceType: 'limited-microsoft' });
  assert.equal(source.mode, 'azure-status-html');
  assert.equal(source.url, 'https://azure.status.microsoft/en-us/status');
  assert.equal(source.discoverFeeds, false);
  assert.equal(source.timeoutMs, 20000);
  assert.equal(source.maxResponseBytes, 10 * 1024 * 1024);
});

test('feed parser keeps active incidents and rejects resolved history', () => {
  const xml = `<?xml version="1.0"?><rss><channel>
    <item><title>Exchange Online service degradation</title><description>Investigating elevated errors</description><pubDate>Thu, 30 Jul 2026 23:00:00 GMT</pubDate></item>
    <item><title>Teams incident resolved</title><description>Service restored</description><pubDate>Thu, 30 Jul 2026 22:00:00 GMT</pubDate></item>
  </channel></rss>`;
  const entries = parseFeedEntries(xml);
  const active = activeFeedEntries(entries, 336, Date.parse('2026-07-31T00:00:00Z'));
  assert.equal(entries.length, 2);
  assert.equal(active.length, 1);
  assert.match(active[0].title, /Exchange/);
});

test('feed discovery resolves relative RSS and Atom links', () => {
  const html = `<link rel="alternate" type="application/rss+xml" href="/history.rss"><a href="feed/atom">Atom</a>`;
  assert.deepEqual(discoverFeedUrls(html, 'https://status.vendor.example/'), [
    'https://status.vendor.example/history.rss',
    'https://status.vendor.example/feed/atom'
  ]);
});

test('Entra uses the current Americas table and ignores neighboring services', () => {
  const healthy = entraConclusion(`
    <table data-zone-name="americas">
      <thead><tr><th>Products and services</th><th>*Non-Regional</th><th>East US</th></tr></thead>
      <tbody>
        <tr><td>Microsoft Entra ID (formerly Azure AD)</td><td><span data-label="Good"></span></td><td><span data-label="Good"></span></td></tr>
        <tr><td>Enterprise State Roaming</td><td><span data-label="Good"></span></td><td><span data-label="Warning"></span></td></tr>
      </tbody>
    </table>
  `);
  assert.equal(healthy.kind, 'healthy');

  const issue = entraConclusion(`
    <table data-zone-name="americas">
      <thead><tr><th>Products and services</th><th>*Non-Regional</th><th>East US</th></tr></thead>
      <tbody><tr><td>Microsoft Entra ID (formerly Azure AD)</td><td><span data-label="Good"></span></td><td><span data-label="Warning"></span></td></tr></tbody>
    </table>
  `);
  assert.equal(issue.kind, 'component-state');
  assert.equal(issue.color, 'amber');
});

test('readable generic history feed is live without false operational status', async () => {
  globalThis.fetch = async url => String(url).endsWith('/history.rss')
    ? response('<?xml version="1.0"?><rss><channel><item><title>Incident resolved</title><description>Service restored</description><pubDate>Thu, 30 Jul 2026 22:00:00 GMT</pubDate></item></channel></rss>', 200, 'application/rss+xml')
    : response('Forbidden', 403, 'text/html');
  const result = await loadPublicProvider({
    id: 'vendor',
    name: 'Vendor',
    category: 'Cloud',
    priority: 50,
    sourceType: 'statuspage',
    url: 'https://status.vendor.example/api/v2/summary.json'
  });
  assert.equal(result.source_state, 'available');
  assert.equal(result.service_state, 'unknown');
  assert.equal(result.ok, true);
  assert.match(result.message, /does not confirm current component health/);
});

test('legacy Entra RSS parsing remains scoped when exercised explicitly', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => response(`<?xml version="1.0"?><rss><channel>
    <item><title>Azure Storage outage</title><description>Investigating</description><pubDate>Thu, 30 Jul 2026 23:00:00 GMT</pubDate></item>
    <item><title>Microsoft Entra ID authentication degradation</title><description>Investigating sign-in failures</description><pubDate>Thu, 30 Jul 2026 23:00:00 GMT</pubDate></item>
  </channel></rss>`, 200, 'application/rss+xml');
  try {
    const provider = { id: 'entra', name: 'Entra ID', category: 'Identity', priority: 125, services: ['Identity'] };
    const result = await parsePublicFeed(provider, {
      mode: 'feed',
      url: 'https://rssfeed.azure.status.microsoft/en-us/status/feed/',
      pageUrl: 'https://azure.status.microsoft/en-us/status',
      sourceName: 'Azure public status RSS regression fixture',
      maxAgeHours: 336,
      includePattern: /Microsoft Entra ID|Azure Active Directory|\bEntra\b|identity|authentication|sign-?in/i,
      regionScope: 'us'
    });
    assert.equal(result.source_state, 'available');
    assert.equal(result.incidents.length, 1);
    assert.match(result.incidents[0].title, /Entra ID/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('verified public source overrides use current first-party sources', () => {
  const expectedModes = {
    microsoft365: 'microsoft-public-json',
    ringcentral: 'ringcentral-json',
    sophos: 'statuscast-json',
    'bitdefender-gravityzone': 'statuspage-json',
    bitwarden: 'status-html',
    'cove-data-protection': 'statusdashboard-json',
    crashplan: 'status-html',
    fortinet: 'status-html',
    keeper: 'statuspage-json',
    malwarebytes: 'status-html',
    superops: 'betterstack-json',
    syncro: 'status-html',
    kaseya: 'statuspage-json',
    okta: 'status-html',
    salesforce: 'salesforce-json',
    zendesk: 'status-html',
    backblaze: 'firehydrant-json',
    proofpoint: 'status-html',
    '8x8': 'statuscast-json',
    lastpass: 'statuspage-json',
    crowdstrike: 'status-access-reference',
    intermedia: 'status-access-reference'
  };
  for (const [id, expectedMode] of Object.entries(expectedModes)) {
    const source = additionalPublicOverrides[id];
    assert.ok(source);
    assert.equal(source.mode, expectedMode);
    assert.match(source.url, /^https:\/\//);
  }
  assert.equal(additionalPublicOverrides.microsoft365.url, 'https://status.cloud.microsoft/api/posts/mac');
  assert.equal(additionalPublicOverrides.kaseya.regionScope, 'us');
  assert.equal(additionalPublicOverrides.okta.regionScope, 'us');
  assert.equal(additionalPublicOverrides.crowdstrike.healthAccess, 'authenticated');
  assert.equal(additionalPublicOverrides.crowdstrike.pageUrl, 'https://status.falcon.crowdstrike.com/');
  assert.equal(additionalPublicOverrides.intermedia.healthAccess, 'authenticated');
});

test('provider-specific status conclusions prefer current health over historical text', () => {
  assert.equal(providerSpecificConclusion({ id: 'sophos', name: 'Sophos' }, '<main>All systems normal</main>').kind, 'healthy');
  assert.equal(providerSpecificConclusion({ id: 'bitdefender-gravityzone', name: 'Bitdefender GravityZone' }, '<main>All systems are go!</main>').kind, 'healthy');
  assert.equal(providerSpecificConclusion({ id: 'bitwarden', name: 'Bitwarden' }, '<main>Operating Normally</main>').kind, 'healthy');
  assert.equal(providerSpecificConclusion({ id: 'crashplan', name: 'CrashPlan' }, '<main>All Systems Operational</main>').kind, 'healthy');
  assert.equal(providerSpecificConclusion({ id: 'superops', name: 'SuperOps' }, '<main>All services are online</main>').kind, 'healthy');
  assert.equal(providerSpecificConclusion({ id: 'syncro', name: 'Syncro' }, '<main>Operating Normally</main>').kind, 'healthy');
  assert.equal(providerSpecificConclusion({ id: 'zendesk', name: 'Zendesk' }, '<main>No incidents with Zendesk</main>').kind, 'healthy');
  assert.equal(providerSpecificConclusion({ id: 'backblaze', name: 'Backblaze' }, '<main>All systems operational. Nothing to report.</main>').kind, 'healthy');
});

test('RingCentral active incident overrides its general healthy legend', () => {
  const conclusion = providerSpecificConclusion(
    { id: 'ringcentral', name: 'RingCentral' },
    '<main>No issues are being reported A portion of customers may be experiencing inbound call failures Incident status updates</main>'
  );
  assert.equal(conclusion.kind, 'issue');
  assert.equal(conclusion.color, 'amber');
});

test('Cove conclusion filters unrelated and non-US N-able incidents', () => {
  const fixture = `<main>Active Incidents
    Active Incident ID: 201377 Start: Jul 25, 2026 13:15:00 UTC End: N/A Severity: Minor Outage Status: Investigating
    N-able Cove Data Protection EMEA There is an identified issue affecting a storage node in London, UK.
    Services Impacted Cove Data Protection (Europe) Timeline Update Jul 29, 2026 12:38:35 UTC Hardware replacement is in progress.
    Active Incident ID: 201250 Start: Jul 15, 2026 15:00:00 UTC End: N/A Severity: Minor Outage Status: Identified
    N-able N-central (All Regions) Some feature flags may not be functioning as expected.
    Services Impacted N-central (All Regions) Timeline Update Jul 29, 2026 10:00:00 UTC Engineering is monitoring.
    Active Incident ID: 201400 Start: Jul 31, 2026 15:00:00 UTC End: N/A Severity: Minor Outage Status: Investigating
    N-able Cove Data Protection Americas Customers may experience delayed backup jobs in the Americas.
    Services Impacted Cove Data Protection (Americas) Timeline Update Jul 31, 2026 16:00:00 UTC Mitigation is in progress.
    Resolved Incidents</main>`;
  const cove = providerSpecificConclusion({ id: 'cove-data-protection', name: 'Cove Data Protection' }, fixture);
  assert.equal(cove.kind, 'issues');
  assert.equal(cove.incidents.length, 1);
  assert.match(cove.incidents[0].title, /Cove Data Protection Americas/i);
  assert.doesNotMatch(cove.incidents[0].note, /N-central|London|201250|201377/i);
  assert.equal(cove.incidents[0].firstDetected, '2026-07-31T15:00:00.000Z');
  assert.equal(cove.incidents[0].latestUpdate, '2026-07-31T16:00:00.000Z');

  const nable = providerSpecificConclusion({ id: 'n-able', name: 'N-able' }, fixture);
  assert.equal(nable.kind, 'issues');
  assert.equal(nable.incidents.length, 1);
  assert.match(nable.incidents[0].title, /N-central/i);
  assert.doesNotMatch(nable.incidents[0].note, /Cove Data Protection/i);
});

test('Salesforce ignores informational messages but captures service degradation', () => {
  const healthy = providerSpecificConclusion(
    { id: 'salesforce', name: 'Salesforce' },
    '<main>Current Status ID Subject Instances Services Status Security Advisory Informational Message Ongoing Recently Viewed Instances</main>'
  );
  assert.equal(healthy.kind, 'healthy');
  const issue = providerSpecificConclusion(
    { id: 'salesforce', name: 'Salesforce' },
    '<main>Current Status ID Subject Instances Services Status Feature Degradation AP52 Core Service Ongoing Recently Viewed Instances</main>'
  );
  assert.equal(issue.kind, 'issue');
});

test('scheduled event notices with conditional impact are not incidents', () => {
  const entries = [{
    title: 'THIS IS A SCHEDULED EVENT',
    note: 'Scheduled maintenance is currently in progress. Traffic might be re-routed, there is a possibility of slight latency, and interfaces may become temporarily unavailable.',
    status: 'in_progress',
    time: 'Thu, 31 Jul 2026 12:00:00 GMT'
  }];
  assert.equal(activeFeedEntries(entries, 336, Date.parse('2026-07-31T13:00:00Z')).length, 0);
});

test('planned maintenance stays suppressed when expected limitations sound severe', () => {
  const entries = [{
    title: 'Scheduled maintenance window',
    note: 'During this planned maintenance, users may be unable to create settings and connections could fail over. Service disruption is possible.',
    status: 'scheduled',
    time: 'Thu, 31 Jul 2026 12:00:00 GMT'
  }];
  assert.equal(activeFeedEntries(entries, 336, Date.parse('2026-07-31T13:00:00Z')).length, 0);
});

test('scheduled maintenance escalated to active customer impact remains an incident', () => {
  const entries = [{
    title: 'Scheduled maintenance update',
    note: 'Investigating: customers are currently experiencing connection failures during the maintenance window.',
    status: 'investigating',
    time: 'Thu, 31 Jul 2026 12:00:00 GMT'
  }];
  assert.equal(activeFeedEntries(entries, 336, Date.parse('2026-07-31T13:00:00Z')).length, 1);
});

test('emergency or critical maintenance events remain incidents', () => {
  const entries = [
    {
      title: 'Emergency maintenance due to unexpected outage',
      note: 'Service is currently unavailable while emergency work is performed.',
      status: 'identified',
      time: 'Thu, 31 Jul 2026 12:00:00 GMT'
    },
    {
      title: 'Scheduled maintenance escalated to critical incident',
      note: 'A major service outage has been declared.',
      status: 'critical',
      time: 'Thu, 31 Jul 2026 12:00:00 GMT'
    }
  ];
  assert.equal(activeFeedEntries(entries, 336, Date.parse('2026-07-31T13:00:00Z')).length, 2);
});

test('disabled catalog entries do not reach collection after consolidation overrides', async () => {
  const active = canonicalizeProviderCatalog([
    { id: 'on', enabled: true },
    { id: 'off', enabled: false },
    { id: 'replaced', enabled: false },
    { id: 'changed-off', enabled: true }
  ], {
    excludedProviderIds: [],
    providerOverrides: { replaced: { id: 'nuso', enabled: true }, 'changed-off': { enabled: false } }
  });
  assert.deepEqual(active.map(provider => provider.id), ['on', 'nuso']);
  await assert.rejects(
    loadPublicProvider({ id: 'off', enabled: false, url: 'https://disabled.invalid/', sourceType: 'statuspage' }),
    /Disabled provider off must not be collected/
  );
});

test('provider consolidation absorbs Datto and adds Autotask to Kaseya', () => {
  const catalog = canonicalizeProviderCatalog([
    { id: 'kaseya', name: 'Kaseya', services: [] },
    { id: 'datto', name: 'Datto' },
    { id: 'other', name: 'Other' }
  ], {
    excludedProviderIds: ['datto'],
    providerOverrides: { kaseya: { services: ['Autotask PSA', 'Datto RMM'] } }
  });
  assert.deepEqual(catalog.map(provider => provider.id), ['kaseya', 'other']);
  assert.deepEqual(catalog[0].services, ['Autotask PSA', 'Datto RMM']);
});

test('US scope keeps US, global, mixed, and region-unspecified incidents', () => {
  for (const text of [
    'Datto RMM US-East service degradation',
    'Global Kaseya outage affecting all customers',
    'Autotask incident affecting US and EU cells',
    'Kaseya login failures under investigation'
  ]) assert.equal(isUsRelevantIncident(text), true, text);
});

test('US scope rejects explicit non-US-only incidents', () => {
  for (const text of [
    'Autotask UK cell service degradation',
    'Datto RMM EMEA outage',
    'Kaseya Australia region disruption',
    'Okta Canada cell incident',
    'VSA EU region elevated errors'
  ]) assert.equal(isUsRelevantIncident(text), false, text);
  const scoped = scopeFeedEntries([
    { title: 'US outage', note: 'US-East customers are affected' },
    { title: 'UK outage', note: 'United Kingdom customers are affected' },
    { title: 'Global outage', note: 'Worldwide impact' }
  ]);
  assert.deepEqual(scoped.map(item => item.title), ['US outage', 'Global outage']);
});

test('feed updates are deduplicated while preserving first and latest timestamps', () => {
  const entries = dedupeIncidentEntries([
    { title: 'Autotask PSA service degradation', note: 'Investigating', url: 'https://status.example/incidents/1', time: '2026-07-31T14:00:00Z' },
    { title: 'Autotask PSA service degradation update', note: 'Monitoring', url: 'https://status.example/incidents/1', time: '2026-07-31T15:00:00Z' }
  ]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].firstTime, '2026-07-31T14:00:00Z');
  assert.equal(entries[0].time, '2026-07-31T15:00:00Z');
});

test('Kaseya includes Autotask and filters non-US-only feed incidents', async () => {
  globalThis.fetch = async url => String(url).endsWith('/history.rss')
    ? response(`<?xml version="1.0"?><rss><channel>
        <item><title>Autotask PSA UK cell degradation</title><description>United Kingdom customers are affected</description><pubDate>Thu, 31 Jul 2026 14:00:00 GMT</pubDate><guid>https://status.kaseya.com/incidents/uk</guid></item>
        <item><title>Datto RMM US-East service degradation</title><description>Investigating US customers</description><pubDate>Thu, 31 Jul 2026 14:00:00 GMT</pubDate><guid>https://status.kaseya.com/incidents/us</guid></item>
        <item><title>Datto RMM US-East service degradation update</title><description>Monitoring US customers</description><pubDate>Thu, 31 Jul 2026 15:00:00 GMT</pubDate><guid>https://status.kaseya.com/incidents/us</guid></item>
        <item><title>Global Kaseya outage</title><description>Worldwide service impact</description><pubDate>Thu, 31 Jul 2026 15:00:00 GMT</pubDate><guid>https://status.kaseya.com/incidents/global</guid></item>
      </channel></rss>`, 200, 'application/rss+xml')
    : response('Forbidden', 403, 'text/html');
  const provider = {
    id: 'kaseya',
    name: 'Kaseya',
    category: 'MSP Platforms',
    priority: 86,
    services: ['Autotask PSA', 'Datto RMM'],
    sourceType: 'statuspage',
    url: 'https://status.kaseya.com/api/v2/summary.json'
  };
  const result = await parsePublicFeed(provider, {
    mode: 'feed',
    url: 'https://status.kaseya.com/history.rss',
    pageUrl: 'https://status.kaseya.com/',
    sourceName: 'Kaseya public status RSS regression fixture',
    maxAgeHours: 168,
    regionScope: 'us'
  });
  assert.equal(result.incidents.length, 2);
  assert.equal(result.incidents.some(item => /UK cell/i.test(item.title)), false);
  const datto = result.incidents.find(item => /Datto RMM/i.test(item.title));
  assert.equal(datto.affected_service, 'Datto RMM');
  assert.equal(datto.first_detected, 'Thu, 31 Jul 2026 14:00:00 GMT');
  assert.equal(datto.latest_update, 'Thu, 31 Jul 2026 15:00:00 GMT');
});

test('Okta structured public data provides real detection and update times', async () => {
  const records = [
    {
      attributes: { type: 'Incident__c' },
      Incident_Title__c: 'US sign-in failures',
      Status__c: 'Investigating',
      Impacted_Cells__c: 'okta.com:12',
      Start_Time__c: '2026-07-31T14:05:00.000Z',
      Last_Updated__c: '2026-07-31T15:10:00.000Z',
      Log__c: 'US customers are currently experiencing authentication failures.',
      Okta_Sub_Service__c: 'Authentication'
    },
    {
      attributes: { type: 'Incident__c' },
      Incident_Title__c: 'EMEA sign-in failures',
      Status__c: 'Investigating',
      Impacted_Cells__c: 'okta-emea.com:4',
      Start_Time__c: '2026-07-31T14:00:00.000Z',
      Last_Updated__c: '2026-07-31T15:00:00.000Z',
      Log__c: 'EMEA customers are affected.'
    },
    {
      attributes: { type: 'Incident__c' },
      Incident_Title__c: 'Resolved US incident',
      Status__c: 'Resolved',
      Impacted_Cells__c: 'okta.com:9',
      Start_Time__c: '2026-07-31T12:00:00.000Z',
      Last_Updated__c: '2026-07-31T13:00:00.000Z',
      Log__c: 'Service restored.'
    }
  ];
  const html = `<main>Okta Status</main><script>window.records=${JSON.stringify(records)}</script>`;
  assert.equal(parseOktaIncidentRecords(html).length, 3);
  globalThis.fetch = async () => response(html);
  const result = await loadPublicProvider({
    id: 'okta',
    name: 'Okta',
    category: 'Identity',
    priority: 86,
    sourceType: 'statuspage',
    url: 'https://status.okta.com/api/v2/summary.json'
  });
  assert.equal(result.incidents.length, 1);
  assert.equal(result.incidents[0].title, 'US sign-in failures');
  assert.equal(result.incidents[0].first_detected, '2026-07-31T14:05:00.000Z');
  assert.equal(result.incidents[0].latest_update, '2026-07-31T15:10:00.000Z');
  assert.equal(result.incidents[0].affected_service, 'Authentication');
});


test('marketing and release posts are not service incidents', () => {
  const entry = {
    title: 'Adlumin Q2 Wrap-Up: Broader Coverage. Faster Investigation. Stronger Partner Operations.',
    note: 'A quarterly product review covering new detections and workflow improvements.'
  };
  assert.equal(isEditorialIncidentEntry(entry), true);
  assert.equal(activeFeedEntries([{ ...entry, time: 'Thu, 31 Jul 2026 12:00:00 GMT' }], 336, Date.parse('2026-07-31T13:00:00Z')).length, 0);
});

test('generic incident headings are never published as incident titles', async () => {
  assert.equal(isGenericIncidentTitle('Active Incident'), true);
  assert.equal(isGenericIncidentTitle('Cloudflare public status page reports an active issue'), true);
  globalThis.fetch = async url => String(url).endsWith('/')
    ? response('<main><h2>Active Incident</h2><p>Partial Outage</p></main>')
    : response('Not found', 404, 'text/plain');
  const result = await loadPublicProvider({
    id: 'vendor',
    name: 'Vendor',
    category: 'Cloud',
    priority: 50,
    sourceType: 'statuspage',
    url: 'https://status.vendor.example/api/v2/summary.json'
  });
  assert.equal(result.incidents.length, 0);
  assert.equal(result.service_state, 'unknown');
});

test('US scope uses the incident title before page boilerplate', () => {
  assert.equal(isIncidentUsRelevant({
    title: 'Cisco Secure Access availability issue in Dubai',
    note: 'Contact Cisco support in the United States for assistance.'
  }), false);
  assert.equal(isIncidentUsRelevant({
    title: 'Cisco Umbrella DNS issue - Global',
    note: 'Customers may see elevated latency.'
  }), true);
  assert.equal(isIncidentUsRelevant({
    title: 'Cisco Umbrella issue affecting US and EU regions',
    note: 'Multiple regions are impacted.'
  }), true);
});

test('Cloudflare parser publishes actual US incident details and drops international-only events', () => {
  const fixture = `<main>
    <h2>Network Performance Issues in Istanbul</h2>
    <p>Identified - The issue has been identified and a fix is being implemented.</p>
    <p>Jul 28, 2026 - 10:25 UTC</p>
    <h2>Workers API errors in US-East</h2>
    <p>Investigating - US customers are currently experiencing failed Workers API requests.</p>
    <p>Jul 31, 2026 - 16:20 UTC</p>
    <h2>PHX scheduled maintenance</h2>
    <p>In progress - Scheduled maintenance is currently in progress.</p>
    <p>Jul 31, 2026 - 16:00 UTC</p>
    <h2>Past Incidents</h2>
  </main>`;
  const conclusion = providerIncidentConclusion({ id: 'cloudflare', name: 'Cloudflare' }, fixture);
  assert.equal(conclusion.kind, 'issues');
  assert.equal(conclusion.incidents.length, 1);
  assert.equal(conclusion.incidents[0].title, 'Workers API errors in US-East');
  assert.match(conclusion.incidents[0].note, /failed Workers API requests/);
});

test('Docker healthy state wins over navigation text', () => {
  const conclusion = providerIncidentConclusion(
    { id: 'docker', name: 'Docker' },
    '<main><h1>All Systems Operational</h1><nav>Active Incident Status History Report Issue</nav></main>'
  );
  assert.equal(conclusion.kind, 'healthy');
});

test('N-able parser produces bounded records with service and timestamps', () => {
  const records = parseNableIncidentRecords(`<main>Active Incidents
    Active Incident ID: 99 Start: Jul 31, 2026 15:00:00 UTC End: N/A Severity: Minor Outage Status: Investigating
    N-able Cove Data Protection Americas Customers may experience delayed backups.
    Services Impacted Cove Data Protection (Americas) Timeline Update Jul 31, 2026 16:00:00 UTC Mitigation is in progress.
    Resolved Incidents</main>`);
  assert.equal(records.length, 1);
  assert.match(records[0].title, /Cove Data Protection Americas/);
  assert.equal(records[0].affectedService, 'Cove Data Protection (Americas)');
  assert.ok(records[0].note.length < 900);
});

test('repaired provider sources use official operational dashboards', () => {
  const nableSource = resolvePublicSource({ id: 'n-able', url: 'https://status.n-able.com/api/v2/summary.json', sourceType: 'statuspage' });
  assert.equal(nableSource.mode, 'statusdashboard-json');
  assert.equal(nableSource.url, 'https://uptime.n-able.com/api/v1/private/dashboard/data/');
  assert.equal(nableSource.pageUrl, 'https://uptime.n-able.com/');
  assert.equal(resolvePublicSource({ id: 'cisco-umbrella', url: 'https://status.umbrella.com/api/v2/summary.json', sourceType: 'statuspage' }).url, 'https://status.sse.cisco.com/');
  const dockerSource = resolvePublicSource({ id: 'docker', url: 'https://status.docker.com/api/v2/summary.json', sourceType: 'statuspage' });
  assert.equal(dockerSource.url, 'https://www.dockerstatus.com/');
  assert.equal(dockerSource.render, true);
});


function nableBoard({ incidents = [], maintenance = [], statuses = {} } = {}) {
  const names = ['N-central (hosted version) (Americas)', 'N-central (hosted version) (Europe)', 'Cove Data Protection (Americas)', 'Cove Data Protection (Europe)', 'N-sight RMM (Americas)', 'N-able Login (MSP SSO)'];
  const groupOf = name => /\((Americas|Europe|APAC)\)/.exec(name)?.[1] || 'Global';
  return JSON.stringify({ objects: [{
    global_status: incidents.length ? 2 : 0,
    services: names.map((name, index) => ({ id: String(index), name, group: groupOf(name), status: statuses[name] ?? 0, timeline: [] })),
    events: { incident: incidents, maintenance_planned: maintenance }
  }] });
}
const recentUtc = hoursAgo => new Date(Date.now() - hoursAgo * 3600000).toISOString().slice(0, 19);

test('N-able and Cove share one dashboard request without mixing incidents or regions', async () => {
  const fixture = nableBoard({
    statuses: { 'N-central (hosted version) (Americas)': 2, 'Cove Data Protection (Europe)': 2 },
    incidents: [
      { id: 301, type: 'incident', status: 'Monitoring', start: recentUtc(30), end: null, severity: { sev_value: 'Major Outage' },
        description: '**N-able N-central**\r\n\r\n**Hosted servers unreachable**\r\nCustomers cannot sign in.',
        services: ['N-central (hosted version) (Americas)', 'N-central (hosted version) (Europe)'],
        updates: [{ date: recentUtc(2), status: 'Update', update: 'A fix is planned and the rollout will be completed tonight.' }] },
      { id: 302, type: 'incident', status: 'Investigating', start: recentUtc(5), end: null, severity: { sev_value: 'Minor Performance Issue' },
        description: '**Cove Data Protection**\r\n\r\n**Delayed backup jobs**', services: ['Cove Data Protection (Europe)'], updates: [] }
    ],
    maintenance: [{ id: 401, type: 'maintenance', status: 'Planning', start: recentUtc(-24), end: recentUtc(-30), severity: { sev_value: 'Minor Performance Issue' },
      description: 'Cove storage maintenance', services: ['Cove Data Protection (Americas)'], updates: [] }]
  });
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    return response(fixture, 200, 'application/json');
  };
  try {
    const [nable, cove] = await Promise.all([
      loadPublicProvider({ id: 'n-able', name: 'N-able', category: 'MSP Platforms', priority: 86, sourceType: 'statuspage', url: 'https://status.n-able.com/api/v2/summary.json' }),
      loadPublicProvider({ id: 'cove-data-protection', name: 'Cove Data Protection', category: 'Backup', priority: 78, sourceType: 'statuspage', url: 'https://status.covedataprotection.com/api/v2/summary.json' })
    ]);
    assert.equal(fetches, 1);
    assert.equal(nable.service_state, 'major');
    assert.equal(nable.incidents.length, 1);
    assert.match(nable.incidents[0].title, /N-central: Hosted servers unreachable/);
    assert.equal(nable.incidents[0].affected_service, 'N-central (hosted version) (Americas)');
    assert.equal(nable.component_status.find(item => item.name === 'N-central (hosted version) (Americas)').status, 'major_outage');
    assert.ok(!nable.component_status.some(item => /Cove|Europe/.test(item.name)));
    // A Europe-only Cove incident must not degrade the Americas view.
    assert.equal(cove.service_state, 'operational');
    assert.equal(cove.incidents.length, 0);
    assert.deepEqual(cove.component_status.map(item => item.name), ['Cove Data Protection (Americas)']);
    assert.equal(cove.maintenance.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a JSON source that no longer matches its adapter fails closed instead of being keyword-scanned', () => {
  const drifted = JSON.stringify({ objects: [{ status: 'Operational Operational Operational', note: 'all systems operational' }] });
  const provider = { id: 'cove-data-protection', name: 'Cove Data Protection' };
  const conclusion = htmlIssueConclusion(provider, resolvePublicSource({ ...provider, sourceType: 'statuspage', url: 'https://status.covedataprotection.com/api/v2/summary.json' }), drifted);
  assert.equal(conclusion.kind, 'limited');
  assert.match(conclusion.message, /did not match its expected document shape/i);
});


test('planned maintenance is a hard boundary between N-able active incidents', () => {
  const fixture = `<main>Active Incidents
    Active Incident ID: 401 Start: Jul 15, 2026 15:00:00 UTC End: N/A Severity: Minor Outage Status: Identified
    N-able N-central (All Regions) Some features may not be functioning as expected.
    Services Impacted N-central On-premise (Americas) N-central On-premise (APAC) N-central On-premise (Europe)
    Timeline Update Jul 31, 2026 16:00:00 UTC Engineering is monitoring.
    Planned Scheduled Maintenance ID: 201444 Start: Aug 1, 2026 07:15:00 UTC End: Aug 1, 2026 10:00:00 UTC Severity: Minor Outage Status: Planning
    N-able Cove Data Protection Americas Planned storage maintenance.
    Services Impacted Cove Data Protection (Americas)
    Resolved Incidents</main>`;
  const records = parseNableIncidentRecords(fixture);
  assert.equal(records.length, 1);
  assert.match(records[0].title, /N-central/i);
  assert.doesNotMatch(records[0].affectedService, /Cove|Scheduled Maintenance/i);
  const cove = providerSpecificConclusion({ id: 'cove-data-protection', name: 'Cove Data Protection' }, fixture);
  assert.equal(cove.kind, 'healthy');
  const nable = providerSpecificConclusion({ id: 'n-able', name: 'N-able' }, fixture);
  assert.equal(nable.kind, 'issues');
  assert.equal(nable.incidents.length, 1);
});

test('a Microsoft outage is published even when another Microsoft status document fails', async () => {
  const originalFetch = globalThis.fetch;
  // During the November 12, 2026 outage the consumer document returned HTTP 501
  // while the admin-center document carried the incident.
  globalThis.fetch = microsoftFetch({
    mac: microsoftPost({ Id: 'be04f54b', Title: '', Status: 'Service degradation', AuthoredDateTime: new Date().toISOString(), Message: '<div><span>User impact: Users may be unable to connect to multiple Microsoft 365 services.&nbsp;<br></span></div><div>More info: Potentially impacted services include:<br>- Exchange Online<br>- Microsoft Teams</div>' }),
    ppac: microsoftPost({ Id: 'post-2' })
  }).fetchImpl;
  try {
    const result = await loadPublicProvider(microsoftProvider);
    assert.equal(result.service_state, 'major');
    assert.equal(result.source_state, 'available');
    assert.equal(result.ok, true);
    assert.equal(result.incidents.length, 1);
    assert.equal(result.incidents[0].title, 'Microsoft 365: Users may be unable to connect to multiple Microsoft 365 services.');
    assert.equal(result.incidents[0].color, 'red');
    assert.match(result.incidents[0].note, /Exchange Online/);
    assert.equal(result.component_status.find(item => item.name === 'Microsoft 365 admin center').status, 'service_degradation');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a degraded consumer workload is published when the admin-center document fails', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = microsoftFetch({ m365Consumer: [microsoftWorkload('Outlook.com', { Status: 'Service degradation', Message: 'Some users may see delayed mail delivery.' }), microsoftWorkload('OneDrive')] }).fetchImpl;
  try {
    const result = await loadPublicProvider(microsoftProvider);
    assert.equal(result.service_state, 'degraded');
    assert.equal(result.incidents.length, 1);
    assert.equal(result.incidents[0].affected_service, 'Outlook.com');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a Microsoft document the primary host fails to return is read from the fallback host', async () => {
  const originalFetch = globalThis.fetch;
  const { fetchImpl, requested } = microsoftFetch({
    mac: microsoftPost(),
    ppac: microsoftPost({ Id: 'post-2' }),
    'fallback:m365Consumer': [microsoftWorkload('Microsoft 365 (Consumer)', { Status: 'Service degradation', Message: 'Users may see delays in Outlook.com and OneDrive.' }), microsoftWorkload('OneDrive')]
  });
  globalThis.fetch = fetchImpl;
  try {
    const result = await loadPublicProvider(microsoftProvider);
    assert.ok(requested.includes('fallback:m365Consumer'));
    // The fallback is used only for the document that failed.
    assert.ok(!requested.includes('fallback:mac'));
    assert.equal(result.service_state, 'degraded');
    assert.equal(result.incidents.length, 1);
    assert.equal(result.incidents[0].affected_service, 'Microsoft 365 (Consumer)');
    assert.equal(result.component_status.length, 4);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

import { INCIDENT_MAX_AGE_DAYS, incidentEvidenceIsCurrent } from './incident-freshness.mjs';
import { isNonServiceAdvisory } from './incident-classification.mjs';
import { regionScopeRelevant } from './region-scope.mjs';
import { componentStatusIsProblem } from './source-intelligence.mjs';
import { parseGoogleIncidents, parseNableDashboard, parseRingCentralStatus, parseSalesforceActiveIncidents } from './official-json-adapters.mjs';

const STATUSPAGE_SUFFIX = '/api/v2/summary.json';

function clean(value) {
  return String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<\/?(?:article|section|main|header|footer|div|p|h[1-6]|li|ul|ol|table|tr|td|th|br|details|summary)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function textLines(value) {
  return String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<\/?(?:article|section|main|header|footer|div|p|h[1-6]|li|ul|ol|table|tr|td|th|br|details|summary)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .split(/\n+/)
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function isUsRelevant(title, note = '', scope = '') {
  return regionScopeRelevant(title, note, scope);
}

function isGenericTitle(value) {
  const title = clean(value).toLowerCase().replace(/[.:\-]+$/g, '').trim();
  return /^(?:active incidents?|incident|service incident|status|status update|current status|degraded service|partial outage|major outage|report issue|this is a scheduled event|[^\n]{2,180} public status(?: page)? reports an active issue)$/i.test(title);
}

function isEditorial(title, note) {
  const text = `${clean(title)} ${clean(note)}`;
  const editorial = /\b(?:q[1-4]\s+wrap[- ]?up|quarter(?:ly)?\s+(?:wrap[- ]?up|review)|wrap[- ]?up|release notes?|what'?s new|new features?|feature release|general availability|product update|roadmap|advance notice|broader coverage|faster investigation|partner operations)\b/i.test(text);
  const impact = /\b(?:outage|unavailable|service down|degrad(?:ed|ation|ing)|disruption|elevated errors?|failed requests?|connection failures?|customers? (?:are|is) (?:currently )?(?:affected|impacted|unable|experiencing))\b/i.test(text);
  return editorial && !impact;
}

function isPlannedOnly(title, note, status = '') {
  const text = `${clean(title)} ${clean(note)} ${clean(status)}`;
  const planned = /\b(?:this is a scheduled event|scheduled event|scheduled maintenance|planned maintenance|maintenance window|will be performing (?:scheduled )?maintenance)\b/i.test(text);
  const escalated = /\b(?:unplanned|emergency|critical incident|major service outage|widespread outage|complete outage|unexpected outage)\b/i.test(text)
    || (/\b(?:investigating|identified|monitoring)\b/i.test(text)
      && /\b(?:customers?|users?)\s+(?:are|is)\s+(?:currently\s+)?(?:experiencing|unable|affected|impacted)\b/i.test(text));
  return planned && !escalated;
}

function colorFor(value, impact = '') {
  // When the vendor publishes impact, its explicit severity takes precedence
  // over words such as "unavailable" in a narrowly scoped incident title.
  const published = String(impact || '').trim().toLowerCase();
  if (published === 'critical' || published === 'major') return 'red';
  if (published === 'minor' || published === 'none' || published === 'maintenance') return 'amber';
  return /\b(?:critical|major|major outage|complete outage|service down|unavailable|downtime)\b/i.test(String(value || '')) ? 'red' : 'amber';
}

function uniqueNames(values, limit = 8) {
  const names = [...new Set(values.map(clean).filter(Boolean))];
  if (names.length <= limit) return names.join(', ');
  return `${names.slice(0, limit).join(', ')} +${names.length - limit} more`;
}

function componentName(value) {
  if (typeof value === 'string') return clean(value);
  return clean(value?.name || value?.display_name || value?.container_name || value?.public_name || value?.id || '');
}

function componentScopeText(value) {
  if (!value || typeof value !== 'object') return '';
  return clean([value.group_id, value.group_name, value.group, value.description, value.location, value.region].filter(Boolean).join(' '));
}

function scopedAffectedService(values, source) {
  const items = Array.isArray(values) ? values : [];
  const relevant = source.regionScope === 'global'
    ? items
    : items.filter(item => isUsRelevant(componentName(item), componentScopeText(item), source.regionScope));
  return uniqueNames(relevant.map(componentName));
}

function componentStateColor(values, fallback = '') {
  const text = values.map(item => clean(item?.status || item)).join(' ') + ' ' + clean(fallback);
  return /\b(?:major|critical|complete[_ -]?outage|major[_ -]?outage|down|offline|unavailable)\b/i.test(text) ? 'red' : 'amber';
}

function safeJson(value) {
  // Callers that already hold a parsed document (the browser) pass it as is.
  if (value && typeof value === 'object') return value;
  try {
    return JSON.parse(String(value || ''));
  } catch {
    return null;
  }
}

function toIso(value) {
  const normalized = clean(value)
    .replace(/(\d)(AM|PM)\b/i, '$1 $2')
    .replace(/\bEDT\b/i, 'GMT-0400')
    .replace(/\bEST\b/i, 'GMT-0500')
    .replace(/\bUTC\b/i, 'GMT+0000');
  const timestamp = Date.parse(normalized);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : '';
}

function boundedUpdates(values) {
  return (Array.isArray(values) ? [...values] : [])
    .sort((a, b) => Date.parse(b?.updated_at || b?.created_at || b?.display_at || b?.published_at || b?.datetime || '') - Date.parse(a?.updated_at || a?.created_at || a?.display_at || a?.published_at || a?.datetime || ''))
    .slice(0, 8)
    .map(update => ({
      status: clean(update?.status || update?.state || ''),
      note: clean(update?.body || update?.message || update?.description || update?.details || ''),
      at: update?.updated_at || update?.created_at || update?.display_at || update?.published_at || update?.datetime || ''
    }))
    .filter(update => update.note || update.status || update.at);
}

function componentRecords(values, limit = 512) {
  const source = Array.isArray(values) ? values : [];
  const groupNames = new Map();
  for (const component of source) {
    if (component?.group === true && component?.id) {
      const groupName = clean(component?.name || component?.display_name || component?.public_name || '');
      if (groupName) groupNames.set(String(component.id), groupName);
    }
  }

  // Vendors reuse child names across groups ("Agent Registration" under several
  // products). Identity is group plus name, and a reused name is shown with its
  // group so a degraded child is never hidden behind a healthy namesake.
  const bareNameCounts = new Map();
  for (const component of source) {
    if (component?.group === true) continue;
    const bare = clean(component?.name || component?.display_name || component?.public_name || component?.id).toLowerCase();
    if (bare) bareNameCounts.set(bare, (bareNameCounts.get(bare) || 0) + 1);
  }

  const records = [];
  const seen = new Set();
  for (const component of source) {
    const bareName = clean(component?.name || component?.display_name || component?.public_name || component?.id);
    if (!bareName) continue;
    const groupId = component?.group_id ? String(component.group_id) : '';
    const resolvedGroup = clean(component?.group_name || (component?.group === true ? bareName : '') || groupNames.get(groupId) || '');
    const key = `${resolvedGroup.toLowerCase()}|${bareName.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const reused = component?.group !== true && (bareNameCounts.get(bareName.toLowerCase()) || 0) > 1;
    records.push({
      name: reused && resolvedGroup && resolvedGroup !== bareName ? `${resolvedGroup} - ${bareName}` : bareName,
      status: clean(component?.status || component?.state || 'unknown').toLowerCase().replace(/\s+/g, '_'),
      group: resolvedGroup
    });
    if (records.length >= limit) break;
  }
  return records;
}

// Published component lists are bounded, but a problem component must never be
// the one that is cut. Problems are kept first, then the rest in vendor order.
export function boundedComponents(records, limit = 36) {
  const problems = records.filter(record => componentStatusIsProblem(record.status));
  const others = records.filter(record => !componentStatusIsProblem(record.status));
  return [...problems, ...others].slice(0, Math.max(limit, Math.min(problems.length, 96)));
}

function maintenanceState(value) {
  const status = clean(value).toLowerCase();
  if (/in[_ -]?progress|ongoing|underway|started|active/.test(status)) return 'in_progress';
  if (/completed|resolved|cancelled|canceled|finished/.test(status)) return 'completed';
  if (/scheduled|planned|upcoming|not[_ -]?started|maintenance/.test(status)) return 'scheduled';
  return 'unknown';
}

function statuspageSource(url, name, regionScope = 'us') {
  const pageUrl = url.endsWith(STATUSPAGE_SUFFIX) ? `${url.slice(0, -STATUSPAGE_SUFFIX.length)}/` : url;
  return {
    mode: 'statuspage-json',
    url,
    pageUrl,
    feedCandidates: [new URL('history.rss', pageUrl).href, new URL('history.atom', pageUrl).href],
    sourceName: `${name} official Statuspage JSON`,
    regionScope
  };
}

const statuspageCandidates = {
  cloudflare: ['https://www.cloudflarestatus.com/api/v2/summary.json', 'Cloudflare'],
  github: ['https://www.githubstatus.com/api/v2/summary.json', 'GitHub'],
  openai: ['https://status.openai.com/api/v2/summary.json', 'OpenAI'],
  anthropic: ['https://status.claude.com/api/v2/summary.json', 'Anthropic'],
  sentinelone: ['https://status.sentinelone.com/api/v2/summary.json', 'SentinelOne'],
  dnsfilter: ['https://status.dnsfilter.com/api/v2/summary.json', 'DNSFilter'],
  ninjaone: ['https://status.ninjaone.com/api/v2/summary.json', 'NinjaOne'],
  meraki: ['https://status.meraki.net/api/v2/summary.json', 'Cisco Meraki'],
  ubiquiti: ['https://status.ui.com/api/v2/summary.json', 'Ubiquiti'],
  digitalocean: ['https://status.digitalocean.com/api/v2/summary.json', 'DigitalOcean'],
  lumen: ['https://lumen.statuspage.io/api/v2/summary.json', 'Lumen'],
  dropbox: ['https://status.dropbox.com/api/v2/summary.json', 'Dropbox'],
  box: ['https://status.box.com/api/v2/summary.json', 'Box'],
  wasabi: ['https://status.wasabi.com/api/v2/summary.json', 'Wasabi'],
  zoom: ['https://www.zoomstatus.com/api/v2/summary.json', 'Zoom'],
  '1password': ['https://status.1password.com/api/v2/summary.json', '1Password'],
  duo: ['https://status.duo.com/api/v2/summary.json', 'Duo'],
  jumpcloud: ['https://status.jumpcloud.com/api/v2/summary.json', 'JumpCloud'],
  jamf: ['https://status.jamf.com/api/v2/summary.json', 'Jamf'],
  addigy: ['https://status.addigy.com/api/v2/summary.json', 'Addigy'],
  atera: ['https://status.atera.com/api/v2/summary.json', 'Atera'],
  huntress: ['https://status.huntress.com/api/v2/summary.json', 'Huntress'],
  eset: ['https://status.eset.com/api/v2/summary.json', 'ESET'],
  barracuda: ['https://status.barracuda.com/api/v2/summary.json', 'Barracuda'],
  knowbe4: ['https://status.knowbe4.com/api/v2/summary.json', 'KnowBe4'],
  sharefile: ['https://status.sharefile.com/api/v2/summary.json', 'ShareFile'],
  godaddy: ['https://status.godaddy.com/api/v2/summary.json', 'GoDaddy'],
  linode: ['https://status.linode.com/api/v2/summary.json', 'Linode'],
  vercel: ['https://www.vercel-status.com/api/v2/summary.json', 'Vercel'],
  nextiva: ['https://status.nextiva.com/api/v2/summary.json', 'Nextiva'],
  twilio: ['https://status.twilio.com/api/v2/summary.json', 'Twilio'],
  discord: ['https://discordstatus.com/api/v2/summary.json', 'Discord'],
  'elastic-cloud': ['https://status.elastic.co/api/v2/summary.json', 'Elastic Cloud'],
  hubspot: ['https://status.hubspot.com/api/v2/summary.json', 'HubSpot'],
  notion: ['https://www.notion-status.com/api/v2/summary.json', 'Notion'],
  asana: ['https://status.asana.com/api/v2/summary.json', 'Asana'],
  'monday-com': ['https://status.monday.com/api/v2/summary.json', 'monday.com'],
  docusign: ['https://status.docusign.com/api/v2/summary.json', 'DocuSign'],
  'quickbooks-online': ['https://status.quickbooks.intuit.com/api/v2/summary.json', 'QuickBooks'],
  shopify: ['https://www.shopifystatus.com/api/v2/summary.json', 'Shopify'],
  keeper: ['https://statuspage.keeper.io/api/v2/summary.json', 'Keeper'],
  xero: ['https://status.xero.com/api/v2/summary.json', 'Xero'],
  nuso: ['https://status.nuso.cloud/api/v2/summary.json', 'NUSO'],
  yardi: ['https://status.yardi.com/api/v2/summary.json', 'Yardi'],
  thread: ['https://status.getthread.com/api/v2/summary.json', 'Thread'],
  'bitdefender-gravityzone': ['https://status.gravityzone.bitdefender.com/api/v2/summary.json', 'Bitdefender GravityZone']
};

export const structuredSourceOverrides = Object.fromEntries(
  Object.entries(statuspageCandidates).map(([id, [url, name]]) => [id, statuspageSource(url, name)])
);

structuredSourceOverrides.auth0 = {
  mode: 'auth0-next-data',
  url: 'https://status.auth0.com/?environment=Production&region=US',
  pageUrl: 'https://status.auth0.com/',
  sourceName: 'Auth0 official Public Cloud server status data',
  render: false,
  discoverFeeds: false,
  regionScope: 'us'
};

structuredSourceOverrides.mimecast = {
  mode: 'statusio-json',
  url: 'https://9498199887151372.hostedstatus.com/1.0/status/5d849b1c02e65b3ec45369d4',
  pageUrl: 'https://status.mimecast.com/',
  sourceName: 'Mimecast official Status.io JSON',
  regionScope: 'us'
};

structuredSourceOverrides.ultradns = {
  mode: 'statusio-json',
  url: 'https://1545563159838271.hostedstatus.com/1.0/status/5f80d63ea1c48e04c1dfa100',
  pageUrl: 'https://status.ultradns.com/',
  sourceName: 'UltraDNS official Status.io JSON',
  regionScope: 'us'
};

structuredSourceOverrides.superops = {
  mode: 'betterstack-json',
  url: 'https://status.superops.com/index.json',
  pageUrl: 'https://status.superops.com/',
  feedCandidates: ['https://status.superops.com/feed'],
  sourceName: 'SuperOps official Better Stack JSON',
  regionScope: 'us'
};

// Status.io serves the same document its hosted pages render from this public
// endpoint. It carries current component state, open incidents and maintenance.
structuredSourceOverrides.connectwise = {
  mode: 'statusio-json',
  url: 'https://api.status.io/1.0/status/619cf82551fec9053d612f09',
  pageUrl: 'https://status.connectwise.com/',
  sourceName: 'ConnectWise official Status.io JSON',
  discoverFeeds: false,
  regionScope: 'us'
};

structuredSourceOverrides.halopsa = {
  mode: 'statusio-json',
  url: 'https://api.status.io/1.0/status/63ef45da7ee94905308a1a4a',
  pageUrl: 'https://status.haloservicesolutions.com/',
  sourceName: 'HaloPSA official Status.io JSON',
  discoverFeeds: false,
  regionScope: 'us'
};

structuredSourceOverrides.ringcentral = {
  mode: 'ringcentral-json',
  url: 'https://status.ringcentral.com/status.json',
  pageUrl: 'https://status.ringcentral.com/',
  sourceName: 'RingCentral official service status JSON',
  discoverFeeds: false,
  regionScope: 'us'
};

structuredSourceOverrides.salesforce = {
  mode: 'salesforce-json',
  url: 'https://api.status.salesforce.com/v1/incidents/active',
  pageUrl: 'https://status.salesforce.com/',
  sourceName: 'Salesforce Trust official incidents API',
  discoverFeeds: false,
  regionScope: 'us'
};

const nableDashboardSource = name => ({
  mode: 'statusdashboard-json',
  url: 'https://uptime.n-able.com/api/v1/private/dashboard/data/',
  pageUrl: 'https://uptime.n-able.com/',
  sourceName: `${name} official service status dashboard data`,
  discoverFeeds: false,
  regionScope: 'us'
});
structuredSourceOverrides['n-able'] = nableDashboardSource('N-able');
structuredSourceOverrides['cove-data-protection'] = nableDashboardSource('N-able Cove Data Protection');

structuredSourceOverrides['google-workspace'] = {
  mode: 'google-incidents-json',
  url: 'https://www.google.com/appsstatus/dashboard/incidents.json',
  pageUrl: 'https://www.google.com/appsstatus/dashboard/',
  sourceName: 'Google Workspace official incidents JSON',
  discoverFeeds: false,
  regionScope: 'us'
};

structuredSourceOverrides['google-cloud'] = {
  mode: 'google-incidents-json',
  url: 'https://status.cloud.google.com/incidents.json',
  pageUrl: 'https://status.cloud.google.com/',
  sourceName: 'Google Cloud official incidents JSON',
  discoverFeeds: false,
  regionScope: 'us'
};

structuredSourceOverrides.vultr = {
  mode: 'vultr-json',
  url: 'https://status.vultr.com/status.json',
  pageUrl: 'https://status.vultr.com/',
  sourceName: 'Vultr official public status JSON',
  regionScope: 'us'
};

function auth0NextData(value) {
  const match = /<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(String(value || ''));
  if (!match?.[1]) return null;
  try {
    const json = JSON.parse(match[1]);
    return json && typeof json === 'object' ? json : null;
  } catch {
    return null;
  }
}

function auth0CurrentRecord(row) {
  const records = Array.isArray(row?.response?.incidents) ? row.response.incidents : [];
  const live = records.filter(record => record && typeof record === 'object' && !record.resolved_at);
  if (!live.length) return null;
  const impacted = live.filter(record => !/^(?:operational|resolved|completed)$/i.test(clean(record.status)) || !/^(?:none|)$/i.test(clean(record.impact)));
  return impacted[0] || live[0];
}

function auth0Operational(record) {
  return Boolean(record)
    && /^(?:operational|resolved|completed)$/i.test(clean(record.status))
    && /^(?:none|)$/i.test(clean(record.impact))
    && !record.scheduled_for;
}

function auth0Maintenance(record) {
  return Boolean(record) && (/\b(?:scheduled|maintenance)\b/i.test(clean(record.status)) || Boolean(record.scheduled_for));
}

export function parseAuth0NextData(value, provider = {}, source = {}) {
  const json = auth0NextData(value);
  const rows = json?.props?.pageProps?.activeIncidents;
  if (!Array.isArray(rows)) return null;

  const currentUs = rows.filter(row => /^US(?:-\d+)?$/i.test(clean(row?.region)) && /^Production$/i.test(clean(row?.environment)));
  if (!currentUs.length) return null;

  const components = [];
  const problems = [];
  const maintenance = [];

  for (const row of currentUs) {
    const region = clean(row.region);
    const record = auth0CurrentRecord(row);
    if (!record) {
      components.push({ name: region, status: 'unknown' });
      continue;
    }

    if (auth0Maintenance(record) && !/\b(?:outage|degrad|disrupt|unavailable|error|failure)\b/i.test(clean(record.name))) {
      components.push({ name: region, status: 'operational' });
      maintenance.push({
        id: String(record.id || region),
        title: clean(record.name || 'Auth0 scheduled maintenance'),
        note: 'Auth0 reports scheduled maintenance for ' + region + '.',
        status: 'scheduled',
        startsAt: record.scheduled_for || '',
        latestUpdate: record.updated_at || '',
        affectedService: region,
        url: source.pageUrl || source.url || 'https://status.auth0.com/'
      });
      continue;
    }

    if (auth0Operational(record)) {
      components.push({ name: region, status: 'operational' });
      continue;
    }

    const severityText = String(record.impact || '') + ' ' + String(record.status || '') + ' ' + String(record.name || '');
    const major = /\b(?:critical|major|major outage|complete outage|unavailable|down)\b/i.test(severityText);
    const status = major ? 'major_outage' : 'degraded_performance';
    components.push({ name: region, status });
    problems.push({ region, record, major });
  }

  if (problems.length) {
    const color = problems.some(problem => problem.major) ? 'red' : 'amber';
    const message = problems.map(({ region, record }) => {
      const state = [clean(record.status), clean(record.impact)].filter(Boolean).join(', ');
      const updated = toIso(record.updated_at || '');
      let text = region + ': ' + clean(record.name || 'current service impact');
      if (state) text += ' (' + state + ')';
      if (updated) text += '; vendor snapshot updated ' + updated;
      return text;
    }).join('; ');
    return {
      kind: 'component-state',
      status: 'Auth0 reports current US Public Cloud service impact',
      color,
      message,
      components,
      maintenance
    };
  }

  const unknownComponents = components.filter(component => component.status === 'unknown');
  if (unknownComponents.length) {
    return {
      kind: 'limited',
      message: 'Auth0 server status data omitted a current status record for ' + unknownComponents.map(component => component.name).join(', ') + '.',
      components,
      maintenance
    };
  }

  return {
    kind: 'healthy',
    status: 'Auth0 reports all US Public Cloud regions operational',
    components,
    maintenance
  };
}

export function parseStatuspageSummary(value, provider = {}, source = {}) {
  const json = safeJson(value);
  if (!json || typeof json !== 'object' || !json.status || typeof json.status !== 'object') return null;
  // Statuspage-compatible hosts (incident.io) omit "incidents" when none are
  // open. An omitted list is empty, but a present value of another type, or a
  // document with neither incidents nor components, is not this schema.
  if (json.incidents !== undefined && !Array.isArray(json.incidents)) return null;
  if (!Array.isArray(json.incidents) && !Array.isArray(json.components)) return null;
  const allIncidents = Array.isArray(json.incidents) ? json.incidents : [];

  const components = boundedComponents(componentRecords(json.components, 2048)
    .filter(component => isUsRelevant(component.name, component.group || '', source.regionScope)));
  const unresolved = allIncidents.filter(incident => !/^(?:resolved|completed|closed|postmortem|cancelled)$/i.test(String(incident?.status || '')));
  const incidents = [];
  let staleIncidentCount = 0;
  let unreadableIncidentCount = 0;

  for (const incident of unresolved) {
    const updates = boundedUpdates(incident.incident_updates);
    const latest = updates[0] || {};
    const title = clean(incident.name || incident.title);
    const note = clean(latest.note || incident.body || incident.description).slice(0, 900);
    const status = clean(incident.status || latest.status || 'active');
    const affectedComponents = [
      ...(Array.isArray(incident.components) ? incident.components : []),
      ...(Array.isArray(incident?.incident_updates?.[0]?.affected_components) ? incident.incident_updates[0].affected_components : [])
    ];
    const affectedService = scopedAffectedService(affectedComponents, source);
    const regionText = affectedComponents.map(component => componentName(component) + ' ' + componentScopeText(component)).join(' ');
    if (!title || isGenericTitle(title)) {
      // The vendor declared an incident we cannot describe. That is not the
      // same as "no incident": it must not let the provider read as healthy.
      unreadableIncidentCount += 1;
      continue;
    }
    if (isEditorial(title, note) || isNonServiceAdvisory(title, note, status) || isPlannedOnly(title, note, status)) continue;
    if (!isUsRelevant(title, note + ' ' + regionText, source.regionScope)) continue;
    // Statuspage can keep an incident in "monitoring" after reporting recovery.
    // Do not turn an explicitly restored service with an all-green official
    // status and no degraded components into a new outage or an unknown state.
    const restoredMonitoring = /^monitoring$/i.test(status)
      && /\b(?:successfully\s+resolved|issue\s+(?:has\s+been\s+)?resolved|service\s+(?:has\s+been\s+)?restored|services?\s+(?:are\s+)?back\s+to\s+normal|fully\s+recovered)\b/i.test(note)
      && String(json.status?.indicator || '').toLowerCase() === 'none'
      && !components.some(component => componentStatusIsProblem(component.status));
    if (restoredMonitoring) continue;
    const firstDetected = incident.started_at || incident.created_at || updates.at(-1)?.at || '';
    const latestUpdate = incident.updated_at || latest.at || firstDetected;
    if (!incidentEvidenceIsCurrent({ title, note, status, firstDetected, latestUpdate }, Date.now(), INCIDENT_MAX_AGE_DAYS, { requireTimestamp: true })) {
      staleIncidentCount += 1;
      continue;
    }
    incidents.push({
      id: String(incident.id || ''),
      title,
      note: note || `${status} update from the official status page.`,
      status,
      firstDetected,
      latestUpdate,
      affectedService,
      color: colorFor(`${title} ${note}`, incident.impact),
      url: incident.shortlink || incident.incident_url || incident.html_url || json.page?.url || source.pageUrl || source.url,
      updates
    });
  }

  const maintenance = [];
  for (const event of Array.isArray(json.scheduled_maintenances) ? json.scheduled_maintenances : []) {
    const status = maintenanceState(event.status);
    if (status === 'completed') continue;
    const updates = boundedUpdates(event.incident_updates);
    const latest = updates[0] || {};
    const title = clean(event.name || event.title || 'Scheduled maintenance');
    const note = clean(latest.note || event.body || event.description || 'The provider has scheduled maintenance.').slice(0, 900);
    const affectedComponents = Array.isArray(event.components) ? event.components : [];
    const affectedService = scopedAffectedService(affectedComponents, source);
    const allAffectedService = affectedComponents.map(componentName).join(' ');
    if (!title || isEditorial(title, note)) continue;
    if (!isUsRelevant(title, note + ' ' + allAffectedService, source.regionScope)) continue;
    maintenance.push({
      id: String(event.id || ''),
      title,
      note,
      status,
      startsAt: event.scheduled_for || event.starts_at || event.created_at || '',
      endsAt: event.scheduled_until || event.ends_at || '',
      announcedAt: event.created_at || updates.at(-1)?.at || '',
      latestUpdate: event.updated_at || latest.at || event.created_at || '',
      affectedService,
      url: event.shortlink || event.incident_url || event.html_url || json.page?.url || source.pageUrl || source.url,
      updates
    });
  }

  const extras = { maintenance, components };
  if (incidents.length) return { kind: 'issues', incidents, ...extras };
  const indicator = String(json.status?.indicator || '').toLowerCase();
  const problemComponents = components.filter(component => componentStatusIsProblem(component.status));
  if (problemComponents.length) {
    const status = clean(json.status?.description) || `${provider.name || 'Provider'} reports current component degradation`;
    const names = uniqueNames(problemComponents.map(component => component.name));
    return {
      kind: 'component-state',
      status,
      color: componentStateColor(problemComponents, indicator),
      message: names ? `Current structured component state: ${names}` : 'The official structured source reports current component degradation.',
      ...extras
    };
  }
  if (indicator === 'none') return { kind: 'healthy', status: clean(json.status?.description) || `${provider.name || 'Provider'} reports all systems operational`, ...extras };
  // "maintenance" is the vendor stating that planned work is under way and no
  // incident is open. Planned work is published as maintenance, never as an
  // incident, and does not make the service state unknown.
  if (indicator === 'maintenance' && !unresolved.length) {
    const underMaintenance = uniqueNames(components.filter(component => /maintenance/.test(component.status)).map(component => component.name), 4);
    return { kind: 'healthy', status: `${provider.name || 'Provider'} reports no incident; planned maintenance is in progress${underMaintenance ? ` (${underMaintenance})` : ''}`, ...extras };
  }
  if (staleIncidentCount) return { kind: 'limited', message: `${provider.name || 'Provider'} lists ${staleIncidentCount} unresolved incident record${staleIncidentCount === 1 ? '' : 's'} without an official update in the last ${INCIDENT_MAX_AGE_DAYS} days. The records were not presented as current.`, ...extras };
  if (unreadableIncidentCount) return { kind: 'limited', message: `${provider.name || 'Provider'} reports ${clean(json.status?.description) || 'an active condition'} with ${unreadableIncidentCount} unresolved incident record${unreadableIncidentCount === 1 ? '' : 's'} that carry no usable title. No operational conclusion was made.`, ...extras };
  if (unresolved.length) return { kind: 'healthy', status: `${provider.name || 'Provider'} reports no active US-relevant incidents`, ...extras };
  return null;
}

const STATUSIO_INCIDENT_STATE = { 100: 'investigating', 200: 'identified', 300: 'monitoring', 400: 'resolved' };
const STATUSIO_STATUS = { 100: 'Operational', 200: 'Planned Maintenance', 300: 'Degraded Performance', 400: 'Partial Service Disruption', 500: 'Service Disruption', 600: 'Security Event' };

function statusioLabel(value, table) {
  const code = Number(value);
  if (Number.isFinite(code) && table[code]) return table[code];
  return clean(value);
}

// Status.io publishes each update as { details, state, status, datetime } where
// state and status are numeric codes. Translate them before any text rule runs.
function statusioUpdates(values) {
  return (Array.isArray(values) ? [...values] : [])
    .map(update => ({
      status: statusioLabel(update?.state ?? update?.status_name ?? '', STATUSIO_INCIDENT_STATE),
      impact: statusioLabel(update?.status ?? '', STATUSIO_STATUS),
      note: clean(update?.details || update?.body || update?.message || update?.description || ''),
      at: update?.datetime || update?.updated_at || update?.created_at || ''
    }))
    .filter(update => update.note || update.status || update.at)
    .sort((a, b) => Date.parse(b.at || '') - Date.parse(a.at || ''))
    .slice(0, 8);
}

function statusioAffected(event) {
  return {
    components: [...(event?.components_affected || []), ...(event?.components || [])],
    locations: [...(event?.containers_affected || []), ...(event?.containers || [])]
  };
}

const STATUSIO_LOCATION_NAME = /^(?:apac|emea|amer|americas|north america|south america|latam|europe|eu|uk|usa|us|canada|australia|asia|asia pacific|africa|south africa|middle east|global|worldwide|(?:all|other) regions?)$/i;

function statusioComponentRecords(result) {
  const raw = [];
  for (const group of Array.isArray(result?.status) ? result.status : []) {
    const groupName = clean(group?.name || group?.container_name || '');
    for (const component of Array.isArray(group?.containers) ? group.containers : Array.isArray(group?.components) ? group.components : []) {
      // On Status.io a "container" is a location of the parent component. A bare
      // location name ("North America") is not a service name, so qualify it.
      const containerName = clean(component?.name || component?.container_name || component?.id);
      const locationOnly = STATUSIO_LOCATION_NAME.test(containerName);
      raw.push({
        name: locationOnly && groupName ? `${groupName} - ${containerName}` : containerName,
        status: component?.status || component?.status_name || component?.state,
        group_name: groupName
      });
    }
  }
  return componentRecords(raw);
}

function statusioMaintenance(result, source) {
  const records = [];
  const groups = [
    ...(Array.isArray(result?.maintenance?.active) ? result.maintenance.active.map(event => ({ event, defaultState: 'active' })) : []),
    ...(Array.isArray(result?.maintenance?.upcoming) ? result.maintenance.upcoming.map(event => ({ event, defaultState: 'scheduled' })) : [])
  ];
  for (const { event, defaultState } of groups) {
    const title = clean(event?.name || event?.title || 'Scheduled maintenance');
    const note = clean(event?.details || event?.message || event?.description || 'The provider has scheduled maintenance.').slice(0, 900);
    const affected = statusioAffected(event);
    const affectedItems = [...affected.components, ...affected.locations];
    const affectedService = uniqueNames(affected.components.map(componentName)) || scopedAffectedService(affectedItems, source);
    const allAffectedService = affectedItems.map(componentName).join(' ');
    const updates = statusioUpdates(event?.messages || event?.updates || []);
    const maintenanceNote = clean(event?.details || event?.message || event?.description || updates[0]?.note || note).slice(0, 900);
    if (!title || isEditorial(title, maintenanceNote) || !isUsRelevant(title, allAffectedService || maintenanceNote, source.regionScope)) continue;
    records.push({
      id: String(event?.id || event?._id || ''),
      title,
      note: maintenanceNote,
      status: maintenanceState(typeof event?.status === 'string' ? event.status : typeof event?.state === 'string' ? event.state : defaultState),
      startsAt: event?.datetime_planned_start || event?.start_time || event?.start || event?.scheduled_for || event?.datetime || '',
      endsAt: event?.datetime_planned_end || event?.end_time || event?.end || event?.scheduled_until || '',
      announcedAt: event?.datetime_open || event?.created_at || event?.datetime || '',
      latestUpdate: updates[0]?.at || event?.updated_at || event?.datetime_open || event?.datetime || event?.created_at || '',
      affectedService,
      url: source.pageUrl || source.url,
      updates
    });
  }
  return records;
}

export function parseStatusioJson(value, provider = {}, source = {}) {
  const json = safeJson(value);
  const result = json?.result;
  if (!result || typeof result !== 'object' || !result.status_overall) return null;

  const components = boundedComponents(statusioComponentRecords(result)
    .filter(component => isUsRelevant(component.name, component.group || '', source.regionScope)));
  const maintenance = statusioMaintenance(result, source);
  const incidents = [];

  for (const incident of Array.isArray(result.incidents) ? result.incidents : []) {
    if (incident?.current_active === false) continue;
    const updates = statusioUpdates(incident?.messages || incident?.updates || []);
    const latest = updates[0] || {};
    const title = clean(incident?.name || incident?.title).replace(/^(?:investigating|identified|monitoring|update)\s*[-:–]\s*/i, '');
    const note = clean(latest.note || incident?.details || incident?.message || incident?.description).slice(0, 900);
    const status = clean(latest.status || (typeof incident?.status === 'string' ? incident.status : '') || (typeof incident?.state === 'string' ? incident.state : '') || 'active');
    if (/^resolved$/i.test(status)) continue;
    const affected = statusioAffected(incident);
    const locationText = affected.locations.map(componentName).join(' ');
    const affectedService = uniqueNames(affected.components.map(componentName)) || scopedAffectedService(affected.locations, source);
    if (!title || isGenericTitle(title) || isEditorial(title, note) || isNonServiceAdvisory(title, note, status) || isPlannedOnly(title, note, status)) continue;
    // Locations are the vendor's own scope statement. Prose in the note may
    // name other regions in passing and must not override it.
    if (!isUsRelevant(title, locationText || note, source.regionScope)) continue;
    const firstDetected = incident?.datetime_open || incident?.started_at || incident?.created_at || incident?.datetime || updates.at(-1)?.at || '';
    const latestUpdate = latest.at || incident?.updated_at || firstDetected;
    if (!incidentEvidenceIsCurrent({ title, note, status, firstDetected, latestUpdate, affectedService: locationText }, Date.now(), INCIDENT_MAX_AGE_DAYS, { requireTimestamp: Boolean(firstDetected || latestUpdate) })) continue;
    const impact = latest.impact || '';
    incidents.push({
      id: String(incident?.id || incident?._id || ''),
      title,
      note: note || `${status} update from the official status page.`,
      status,
      firstDetected,
      latestUpdate,
      affectedService,
      color: /^(?:service disruption)$/i.test(impact) ? 'red' : impact ? 'amber' : colorFor(`${title} ${note} ${status}`),
      url: source.pageUrl || source.url,
      updates: updates.map(update => ({ status: update.status, note: update.note, at: update.at }))
    });
  }

  const extras = { maintenance, components };
  if (incidents.length) return { kind: 'issues', incidents, ...extras };
  const overall = clean(result.status_overall?.status || result.status_overall?.name || result.status_overall?.message);
  const problemComponents = components.filter(component => componentStatusIsProblem(component.status));
  if (problemComponents.length) {
    const names = uniqueNames(problemComponents.map(component => component.name));
    return {
      kind: 'component-state',
      status: `${provider.name || 'Provider'} reports current component degradation`,
      color: componentStateColor(problemComponents, overall),
      message: names ? `Current structured component state: ${names}` : 'The official Status.io source reports current component degradation.',
      ...extras
    };
  }
  if (/operational|all systems (?:are )?(?:operational|normal)|all services (?:are )?(?:operating normally|operational)/i.test(overall)) {
    return { kind: 'healthy', status: overall || `${provider.name || 'Provider'} reports all systems operational`, ...extras };
  }
  if (/planned maintenance|scheduled maintenance/i.test(overall) && maintenance.length) {
    return { kind: 'healthy', status: `${provider.name || 'Provider'} reports scheduled maintenance only`, ...extras };
  }
  return null;
}

export function parseRingCentralPage(value, provider = {}) {
  const text = clean(value);
  if (!text) return null;
  const active = /A portion of customers may be experiencing[\s\S]{0,1200}/i.exec(text);
  if (active) {
    return {
      kind: 'issue',
      title: 'RingCentral customer-impacting service issue',
      note: clean(active[0]).slice(0, 900),
      status: 'active',
      color: colorFor(active[0]),
      affectedService: 'RingCentral services',
      url: 'https://status.ringcentral.com/'
    };
  }
  if (/No issues are being reported/i.test(text)) return { kind: 'healthy', status: 'RingCentral reports no issues', maintenance: [], components: [] };
  return null;
}

export function parseSalesforcePage(value, provider = {}) {
  const text = clean(value);
  const start = text.search(/Current Status/i);
  if (start < 0) return null;
  const tail = text.slice(start);
  const end = tail.search(/Recently Viewed Instances/i);
  const current = end > 0 ? tail.slice(0, end) : tail.slice(0, 30000);
  const pattern = /\b(\d{6,})\s+(Feature Degradation|Performance Degradation|Service Degradation|Feature Disruption|Service Disruption|Partial Outage|Major Outage|Service Outage)\s+([\s\S]{1,1200}?)\s+Ongoing\b/gi;
  const incidents = [];
  for (const match of current.matchAll(pattern)) {
    const id = match[1];
    const subject = clean(match[2]);
    const details = clean(match[3]);
    if (!id || !subject || /informational/i.test(details)) continue;
    incidents.push({
      id,
      title: `${subject} (${id})`,
      note: details || `${provider.name || 'Salesforce'} reports an ongoing ${subject.toLowerCase()}.`,
      status: 'ongoing',
      affectedService: details,
      evidenceBasis: 'current-page',
      color: /major outage|service outage/i.test(subject) ? 'red' : 'amber',
      url: `https://status.salesforce.com/incidents/${id}`
    });
    if (incidents.length >= 12) break;
  }
  if (incidents.length) return { kind: 'issues', incidents, maintenance: [], components: [] };

  const fallback = /(Feature Degradation|Performance Degradation|Service Degradation|Feature Disruption|Service Disruption|Partial Outage|Major Outage|Service Outage)\s+([\s\S]{1,500}?)\s+Ongoing\b/i.exec(current);
  if (fallback) {
    const subject = clean(fallback[1]);
    const details = clean(fallback[2]);
    return {
      kind: 'issue',
      title: `${subject}: ${details || 'Salesforce service impact'}`.slice(0, 220),
      note: details || `${provider.name || 'Salesforce'} reports an ongoing ${subject.toLowerCase()}.`,
      status: 'ongoing',
      affectedService: details,
      evidenceBasis: 'current-page',
      color: /major outage|service outage/i.test(subject) ? 'red' : 'amber',
      url: 'https://status.salesforce.com/current'
    };
  }

  if (/ID\s+Subject\s+Instances\s+Services\s+Status/i.test(current)) return { kind: 'healthy', status: 'Salesforce reports no active service-impacting incident', maintenance: [], components: [] };
  return null;
}

export function parseBackblazePage(value, provider = {}) {
  const text = clean(value);
  if (!text) return null;
  if (/System Status[\s\S]{0,500}All systems operational|All systems operational(?:\.\s*Nothing to report\.)?/i.test(text)) {
    return { kind: 'healthy', status: 'Backblaze reports all systems operational', maintenance: [], components: [] };
  }
  return null;
}

function dedupeIncidentPresentation(items) {
  const byPresentation = new Map();
  for (const item of items) {
    const key = [clean(item.title), clean(item.note), clean(item.affectedService), clean(item.status)].join('|').toLowerCase();
    const existing = byPresentation.get(key);
    if (!existing) {
      byPresentation.set(key, item);
      continue;
    }
    const existingTime = Date.parse(existing.latestUpdate || '') || 0;
    const itemTime = Date.parse(item.latestUpdate || '') || 0;
    const newer = itemTime >= existingTime ? item : existing;
    const older = newer === item ? existing : item;
    byPresentation.set(key, {
      ...newer,
      firstDetected: [existing.firstDetected, item.firstDetected].filter(Boolean).sort()[0] || newer.firstDetected,
      updates: boundedUpdates([...(existing.updates || []), ...(item.updates || [])]),
      collapsedRecordCount: Number(existing.collapsedRecordCount || 1) + Number(item.collapsedRecordCount || 1)
    });
  }
  return [...byPresentation.values()];
}

function vultrWindow(value, label) {
  const match = new RegExp(`${label}:\\s*(20\\d{2}-\\d{2}-\\d{2}\\s+\\d{2}:\\d{2}:\\d{2}\\s+UTC)`, 'i').exec(String(value || ''));
  return match ? toIso(match[1]) : '';
}

export function parseVultrStatus(value, provider = {}, source = {}) {
  const json = safeJson(value);
  if (!json || typeof json !== 'object' || !json.regions || typeof json.regions !== 'object') return null;
  const incidents = [];
  const maintenance = [];
  const seen = new Set();
  const alerts = [
    ...(Array.isArray(json.service_alerts) ? json.service_alerts.map(alert => ({ alert, region: null })) : []),
    ...Object.values(json.regions).flatMap(region => Array.isArray(region?.alerts) ? region.alerts.map(alert => ({ alert, region })) : [])
  ];

  for (const { alert, region } of alerts) {
    if (region && source.regionScope !== 'global' && String(region.country || '').toUpperCase() !== 'US') continue;
    if (/resolved|completed|closed/i.test(String(alert?.status || ''))) continue;
    const id = String(alert?.id || `${region?.location || 'global'}:${alert?.subject || ''}`);
    if (seen.has(id)) continue;
    seen.add(id);
    const title = clean(alert?.subject || alert?.title || 'Vultr service notice');
    const updates = boundedUpdates(alert?.entries || alert?.updates || []);
    const latest = updates[0] || {};
    const note = clean(latest.note || alert?.message || alert?.description || '').slice(0, 900);
    const location = clean(region?.location || alert?.region || '');
    const combined = `${title} ${note}`;
    const planned = /scheduled maintenance|maintenance window|network upgrade|storage infrastructure upgrades/i.test(combined) && !/partial outage|service outage|unexpected outage|unplanned|emergency/i.test(combined);
    if (planned) {
      maintenance.push({
        id,
        title,
        note: note || 'Vultr reports scheduled maintenance.',
        status: maintenanceState(alert?.status || 'scheduled'),
        startsAt: vultrWindow(note, 'Start Time') || alert?.start_date || '',
        endsAt: vultrWindow(note, 'End Time'),
        announcedAt: alert?.start_date || '',
        latestUpdate: latest.at || alert?.updated_at || alert?.start_date || '',
        affectedService: location,
        url: source.pageUrl || source.url,
        updates
      });
      continue;
    }
    const firstDetected = alert?.start_date || updates.at(-1)?.at || '';
    const latestUpdate = alert?.updated_at || latest.at || firstDetected;
    if (!incidentEvidenceIsCurrent({ title, note, status: alert?.status || 'active', firstDetected, latestUpdate }, Date.now(), INCIDENT_MAX_AGE_DAYS, { requireTimestamp: Boolean(firstDetected || latestUpdate) })) continue;
    incidents.push({
      id,
      title: location ? `${title} - ${location}` : title,
      note: note || 'Vultr reports an active service issue.',
      status: clean(alert?.status || 'active'),
      firstDetected,
      latestUpdate,
      affectedService: location,
      color: colorFor(combined),
      url: source.pageUrl || source.url,
      updates
    });
  }

  const dedupedIncidents = dedupeIncidentPresentation(incidents);
  const extras = { maintenance, components: [] };
  if (dedupedIncidents.length) return { kind: 'issues', incidents: dedupedIncidents.slice(0, 12), ...extras };
  return { kind: 'healthy', status: `${provider.name || 'Vultr'} reports no active US service incidents`, ...extras };
}

function relationshipIds(record, name) {
  const data = record?.relationships?.[name]?.data;
  if (!Array.isArray(data)) return [];
  return data.map(item => String(item?.id || '')).filter(Boolean);
}

export function parseBetterStackIndex(value, provider = {}, source = {}) {
  const json = safeJson(value);
  if (!json || typeof json !== 'object' || !json.data?.attributes || !Array.isArray(json.included)) return null;

  const resources = new Map(json.included.filter(item => item?.type === 'status_page_resource').map(item => [String(item.id), item.attributes || {}]));
  const components = componentRecords([...resources.entries()].map(([id, attributes]) => ({ id, name: attributes.public_name, status: attributes.status })))
    .filter(component => isUsRelevant(component.name, component.group || '', source.regionScope));
  const updates = new Map(json.included.filter(item => item?.type === 'status_update').map(item => [String(item.id), item.attributes || {}]));
  const reports = json.included.filter(item => item?.type === 'status_report');
  const incidents = [];
  const maintenance = [];
  let staleReportCount = 0;

  for (const report of reports) {
    const attributes = report.attributes || {};
    const reportUpdates = relationshipIds(report, 'status_updates')
      .map(id => ({ id, ...(updates.get(id) || {}) }))
      .sort((a, b) => Date.parse(b.published_at || '') - Date.parse(a.published_at || ''));
    const timeline = boundedUpdates(reportUpdates);
    const latest = reportUpdates[0] || {};
    const affected = Array.isArray(latest.affected_resources) && latest.affected_resources.length
      ? latest.affected_resources
      : Array.isArray(attributes.affected_resources) ? attributes.affected_resources : [];
    const affectedNames = affected.map(item => resources.get(String(item.status_page_resource_id))?.public_name || item.status_page_resource_id).map(clean).filter(Boolean);
    const affectedService = uniqueNames(affectedNames.filter(name => isUsRelevant(name, '', source.regionScope)));
    const title = clean(attributes.title);
    const note = clean(latest.message || attributes.message || attributes.description || '').slice(0, 900);
    if (!title || isEditorial(title, note) || isNonServiceAdvisory(title, note, attributes.aggregate_state || attributes.status || '') || !isUsRelevant(title, note + ' ' + affectedNames.join(' '), source.regionScope)) continue;

    const reportType = String(attributes.report_type || '').toLowerCase();
    const aggregate = String(attributes.aggregate_state || '').toLowerCase();
    if (reportType === 'maintenance' || aggregate === 'maintenance') {
      if (attributes.ends_at && Date.parse(attributes.ends_at) < Date.now() - 15 * 60 * 1000) continue;
      maintenance.push({
        id: String(report.id || ''),
        title,
        note: note || 'The provider has scheduled maintenance.',
        status: maintenanceState(attributes.status || aggregate || reportType),
        startsAt: attributes.starts_at || attributes.created_at || '',
        endsAt: attributes.ends_at || '',
        announcedAt: attributes.created_at || timeline.at(-1)?.at || '',
        latestUpdate: latest.published_at || attributes.updated_at || attributes.starts_at || '',
        affectedService,
        url: source.pageUrl || source.url,
        updates: timeline
      });
      continue;
    }

    if (attributes.ends_at || !['degraded', 'downtime'].includes(aggregate)) continue;
    if (isGenericTitle(title) || isPlannedOnly(title, note, reportType)) continue;
    const firstDetected = attributes.starts_at || attributes.created_at || '';
    const latestUpdate = latest.published_at || attributes.updated_at || firstDetected;
    if (!incidentEvidenceIsCurrent({ title, note, status: latest.status || aggregate, firstDetected, latestUpdate }, Date.now(), INCIDENT_MAX_AGE_DAYS, { requireTimestamp: true })) {
      staleReportCount += 1;
      continue;
    }
    incidents.push({
      id: String(report.id || ''),
      title,
      note: note || 'The official status page reports an active service issue.',
      status: clean(latest.status || attributes.aggregate_state || 'active'),
      firstDetected,
      latestUpdate,
      affectedService,
      color: aggregate === 'downtime' ? 'red' : 'amber',
      url: source.pageUrl || source.url,
      updates: timeline
    });
  }

  const extras = { maintenance, components };
  if (incidents.length) return { kind: 'issues', incidents, ...extras };
  const aggregate = String(json.data.attributes.aggregate_state || '').toLowerCase();
  const problemComponents = components.filter(component => componentStatusIsProblem(component.status));
  if (problemComponents.length) {
    const names = uniqueNames(problemComponents.map(component => component.name));
    return {
      kind: 'component-state',
      status: `${provider.name || 'Provider'} reports current component degradation`,
      color: componentStateColor(problemComponents, aggregate),
      message: names ? `Current structured component state: ${names}` : 'The official Better Stack source reports current component degradation.',
      ...extras
    };
  }
  if (staleReportCount && !['operational', 'maintenance'].includes(aggregate)) return { kind: 'limited', message: `${provider.name || 'Provider'} has unresolved structured records without a recent official update. They were not presented as current.`, ...extras };
  if (aggregate === 'operational' || aggregate === 'maintenance') {
    return { kind: 'healthy', status: aggregate === 'maintenance' ? `${provider.name || 'Provider'} reports scheduled maintenance only` : `${provider.name || json.data.attributes.company_name || 'Provider'} reports all systems operational`, ...extras };
  }
  return null;
}

const STATUS_LINE = /^(Investigating|Identified|Monitoring|Update|In progress|Degraded Performance|Partial Outage|Major Outage|Resolved|Completed)\s*(?:[-:]\s*(.*))?$/i;
const DATE_LINE = /^(?:[A-Z][a-z]{2,8}\s+\d{1,2},\s+\d{4}\s+\d{1,2}:\d{2}(?:AM|PM)?\s+(?:EDT|EST|UTC)|[A-Z][a-z]{2}\s+\d{1,2},\s+\d{1,2}:\d{2}\s+UTC)$/i;
const TITLE_NOISE = /^(?:status|active incident|active incidents?|incident status|components?|locations?|updated a few seconds ago|scheduled maintenance|past incidents?|incident history|subscribe)$/i;

export function parseStatusioPage(value, provider = {}, source = {}) {
  const lines = textLines(value);
  const pageBoundary = lines.findIndex(line => /^(?:scheduled maintenance|past incidents?|incident history)$/i.test(line));
  const current = pageBoundary >= 0 ? lines.slice(0, pageBoundary) : lines.slice(0, 1200);
  const markers = current.map((line, index) => /^active incident$/i.test(line) ? index : -1).filter(index => index >= 0);
  if (!markers.length) {
    if (current.some(line => /all systems operational|0 active incidents?/i.test(line))) return { kind: 'healthy', status: `${provider.name || 'Provider'} reports all systems operational`, maintenance: [], components: [] };
    return null;
  }

  const incidents = [];
  let foundSpecificIncident = false;
  let foundNonUsIncident = false;
  for (let markerIndex = 0; markerIndex < markers.length; markerIndex += 1) {
    const segment = current.slice(markers[markerIndex] + 1, markers[markerIndex + 1] ?? current.length);
    const severityIndex = segment.findIndex(line => /^(?:degraded performance|partial outage|major outage)$/i.test(line));
    const lifecycleIndex = segment.findIndex(line => /^(?:investigating|identified|monitoring|update|in progress)$/i.test(line));
    const anchor = severityIndex >= 0 ? severityIndex : lifecycleIndex;
    if (anchor < 0) continue;
    let title = '';
    for (let index = anchor - 1; index >= 0; index -= 1) {
      const candidate = clean(segment[index]);
      if (!candidate || TITLE_NOISE.test(candidate) || DATE_LINE.test(candidate) || STATUS_LINE.test(candidate) || /^(?:operational|degraded performance|partial outage|major outage)$/i.test(candidate)) continue;
      title = candidate;
      break;
    }
    if (!title || isGenericTitle(title)) continue;
    foundSpecificIncident = true;
    const componentsIndex = segment.findIndex(line => /^components?$/i.test(line));
    const locationsIndex = segment.findIndex(line => /^locations?$/i.test(line));
    const firstDateIndex = segment.findIndex(line => DATE_LINE.test(line));
    const componentEnd = [locationsIndex, firstDateIndex, lifecycleIndex].filter(index => index > componentsIndex).sort((a, b) => a - b)[0] ?? segment.length;
    const locationEnd = [firstDateIndex, lifecycleIndex].filter(index => index > locationsIndex).sort((a, b) => a - b)[0] ?? segment.length;
    const componentNames = componentsIndex >= 0 ? segment.slice(componentsIndex + 1, componentEnd).filter(line => !TITLE_NOISE.test(line)) : [];
    const locations = locationsIndex >= 0 ? segment.slice(locationsIndex + 1, locationEnd).filter(line => !TITLE_NOISE.test(line)) : [];
    const dates = segment.filter(line => DATE_LINE.test(line)).map(toIso).filter(Boolean).sort();
    const lifecycle = lifecycleIndex >= 0 ? clean(segment[lifecycleIndex]) : clean(segment[severityIndex] || 'active');
    const noteStart = lifecycleIndex >= 0 ? lifecycleIndex + 1 : Math.max(severityIndex + 1, firstDateIndex + 1);
    const note = clean(segment.slice(noteStart).filter(line => !DATE_LINE.test(line) && !TITLE_NOISE.test(line)).join(' ')).slice(0, 900);
    const affectedService = uniqueNames([...componentNames, ...locations]);
    if (isEditorial(title, note) || isNonServiceAdvisory(title, note, lifecycle) || isPlannedOnly(title, note, lifecycle)) continue;
    if (!isUsRelevant(title, `${note} ${locations.join(' ')}`, source.regionScope)) {
      foundNonUsIncident = true;
      continue;
    }
    const firstDetected = dates[0] || '';
    const latestUpdate = dates.at(-1) || dates[0] || '';
    if (!incidentEvidenceIsCurrent({ title, note, status: lifecycle, firstDetected, latestUpdate }, Date.now(), INCIDENT_MAX_AGE_DAYS, { requireTimestamp: true })) continue;
    incidents.push({
      title,
      note: note || `${lifecycle} update from the official status page.`,
      status: lifecycle.toLowerCase(),
      firstDetected,
      latestUpdate,
      affectedService,
      color: colorFor(`${segment[severityIndex] || ''} ${lifecycle} ${title} ${note}`),
      url: source.url,
      updates: [{ status: lifecycle.toLowerCase(), note: note || `${lifecycle} update from the official status page.`, at: dates.at(-1) || dates[0] || '' }]
    });
  }
  if (incidents.length) return { kind: 'issues', incidents, maintenance: [], components: [] };
  if (foundSpecificIncident && foundNonUsIncident) return { kind: 'healthy', status: `${provider.name || 'Provider'} reports no active US-relevant incidents`, maintenance: [], components: [] };
  return null;
}

export function structuredSourceConclusion(provider, value, source = {}) {
  const mode = source.mode || structuredSourceOverrides[provider?.id]?.mode || '';
  const merged = { ...structuredSourceOverrides[provider?.id], ...source };
  if (mode === 'ringcentral-json') return parseRingCentralStatus(value, provider, merged);
  if (mode === 'salesforce-json') return parseSalesforceActiveIncidents(value, provider, merged);
  if (mode === 'statusdashboard-json') return parseNableDashboard(value, provider, merged);
  if (mode === 'google-incidents-json') return parseGoogleIncidents(value, provider, merged);
  if (mode === 'auth0-next-data') return parseAuth0NextData(value, provider, { ...structuredSourceOverrides[provider?.id], ...source });
  if (mode === 'statuspage-json') return parseStatuspageSummary(value, provider, { ...structuredSourceOverrides[provider?.id], ...source });
  if (mode === 'statusio-json') return parseStatusioJson(value, provider, { ...structuredSourceOverrides[provider?.id], ...source });
  if (mode === 'betterstack-json') return parseBetterStackIndex(value, provider, { ...structuredSourceOverrides[provider?.id], ...source });
  if (mode === 'statusio-html') return parseStatusioPage(value, provider, { ...structuredSourceOverrides[provider?.id], ...source });
  if (mode === 'vultr-json') return parseVultrStatus(value, provider, { ...structuredSourceOverrides[provider?.id], ...source });
  return null;
}

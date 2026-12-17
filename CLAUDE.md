# CLAUDE.md

Guidance for coding agents working on this repository.

## Goal

Build and maintain a free, static, first-party-only MSP service-intelligence application hosted on GitHub Pages.

## Non-negotiable constraints

- No server runtime.
- No database.
- No Docker requirement.
- No paid API.
- No credentials or secrets in the repository or browser.
- No authenticated tenant data.
- The browser reads collected data from this repository only: the `status-data` branch through `raw.githubusercontent.com`, with the copy bundled in the last Pages release as fallback (`src/statusDataSource.ts`).
- No browser-side vendor feed calls, with one exception: after loading the audited payload the browser may re-read official Statuspage summaries (`src/liveStatusTruth.ts`) using the collector's parser. The audited payload stays the baseline, a failed re-read changes nothing, and no other vendor source is called from the browser.
- No synthetic monitoring used as vendor-health evidence.
- No third-party outage scraping, with one labelled exception: `scripts/collect-m365-advisories.mjs` reads the University of Pennsylvania's public relay of Microsoft's admin-console advisories into `m365-advisories.json`. It is supplementary reading on the status screen's Microsoft 365 panel, marked Unofficial. It must never set a service state, create an incident in `status.json`, change a total, or reach the wallboard, and it is dropped when unreadable or more than an hour old.
- No crowdsourced outage data as operational truth.
- Keep GitHub Pages static hosting.
- Fail closed when source data is missing, malformed, stale, or ambiguous.

## Current repository facts

- Package version: `3.4.0`.
- Collection pipeline: `3.0.0`.
- Raw catalog entries: 81.
- Active providers after consolidation: 42 (the other 39 raw entries are disabled).
- Active wallboard: `src/WallboardV2.tsx`.
- Primary compact wallboard target: 458 by 291 pixels.
- Normal browser refresh interval: 180 seconds while visible.
- Payload freshness warning threshold: 20 minutes.
- Data refresh: `collect-status.yml` collects every five minutes and publishes to the `status-data` branch. Pages is redeployed only when code changes.
- GitHub is a high-criticality DevOps provider sourced from the official GitHub Status summary API.

Do not restore obsolete 90-provider assumptions unless the catalog and consolidation files are deliberately changed and validated.

## Important files

```text
config/providers.json                    raw provider catalog
config/provider-consolidation.json       active exclusions and overrides
scripts/update-status.mjs                collection orchestration
scripts/update-public-status.mjs         official-source collection
scripts/structured-source-adapters.mjs   structured adapters and per-provider source overrides
scripts/official-json-adapters.mjs       Microsoft, N-able, RingCentral, Salesforce and Google JSON adapters
scripts/collect-m365-advisories.mjs      unofficial Microsoft advisories supplement (never a state)
scripts/ensure-valid-status.mjs          server payload validation
scripts/production-smoke.mjs             deployed production and commit-identity checks
scripts/verify-yodeck-wallboard.mjs      exact 458 by 291 CDP wallboard verification
scripts/write-deploy-version.mjs         generated release identity
src/App.tsx                              lifecycle, refresh, route, and browser-check state
src/StatusHome.tsx                       default plain status screen
src/IssueConsole.tsx                     technical console (?console=full)
src/WallboardV2.tsx                      sole wallboard, overlay, telemetry, and marquee owner
src/wallboardRoute.ts                    view and alert-window parsing
src/statusViewModel.ts                   action queue and UI models
src/payloadValidation.ts                 browser payload validation
src/styles/wallboard-v2.css              dedicated wallboard overlay, compact layout, and marquees
src/styles/status-home.css               default status screen (15px base, 14px floor), never the wallboard
src/easternTime.ts                       UTC times in vendor text shown as Eastern
src/styles/readable.css                  technical console light theme and readability layer (15px base, 14px floor), never the wallboard
.github/workflows/refresh-pages.yml       Pages build and deployment, code changes only
.github/workflows/collect-status.yml      looping five-minute collector that publishes the status-data branch
scripts/collector-loop.mjs               collector loop: collect, validate, force-push one orphan data commit
src/statusDataSource.ts                  data branch URL and release-copy fallback
.github/workflows/product-experience.yml  deployed product experience verification
```

The legacy `src/Wallboard.tsx`, `src/wallboard.ts`, `src/wallboardDomEnhancements.ts`, and `src/styles/wallboard-focus.css` have been removed. Do not recreate a second wallboard implementation or imperative wallboard controller.

## Service and source semantics

Service state and source health are independent.

A provider source can be readable while the vendor state remains unknown. A source can fail while the vendor service remains unconfirmed. Never infer service health from HTTP reachability, ping, route, page color, generic prose, or a collector error.

Do not create incidents from:

- source failures;
- parser failures;
- schema drift;
- bot challenges;
- login pages;
- consent pages;
- unsupported content types;
- release notes;
- marketing posts;
- resolved history;
- routine maintenance.

Emergency maintenance remains an incident only when it is in progress and explicitly describes production or customer impact.

A structurally valid fallback record is not live source coverage. `valid_status_percent` describes payload record validity only. `coverage_percent` and `live_source_coverage_percent` describe current successfully captured first-party observations.

Each Pages workflow run and each collector cycle must report official-source live coverage in its run summary and annotate incomplete coverage as a warning. Report coverage as complete only when every active provider has live current official source coverage, no provider is blind, and no limited fallback record was needed. Do not post per-refresh commit statuses because scheduled runs reuse the same commit and exhaust GitHub's per-commit/context status limit. A truthful degraded source status must not block publication of an otherwise valid fail-closed payload.

### GitHub monitoring contract

GitHub monitoring must remain first-party and unauthenticated.

- Source: `https://www.githubstatus.com/api/v2/summary.json`.
- Adapter: structured Statuspage JSON.
- Criticality: high.
- Explicit service scope: Git Operations, API Requests, Actions, GitHub Pages, Webhooks, Pull Requests, and Issues.
- Preserve incident titles, lifecycle, first detection, latest update, official links, affected components, and component states.
- A GitHub source failure is an observation gap, not proof that GitHub is down.
- Do not use repository API failures, workflow failures, synthetic probes, or this repository's deployment state as GitHub incident evidence.

### Incident lifecycle and structured sources

- Decide whether an incident is active from the vendor's lifecycle status and an explicit title prefix. Never from words in the update text.
- Never run page-text keyword rules over a JSON document. An adapter that does not recognize a document returns no conclusion.
- Never truncate or de-duplicate a component list before problem components have been identified.
- The browser and the collector share one Statuspage parser (`parseStatuspageSummary`). Do not add a second one.
- Microsoft 365 is read from `https://status.cloud.microsoft/api/posts/{mac,ppac,m365Consumer}` with no credentials. A document the primary host fails to return is read from Microsoft's second host, `https://msit.status.cloud.microsoft`. It describes Microsoft's public status, not tenant health. A degradation in any one readable document is always published, even when another document fails; only the operational conclusion requires both `mac` and `m365Consumer`.

## Operator readability contract

The operator application must stay easy to read for someone who has difficulty focusing on small or low-contrast text. The technical console and every panel that opens over it (Microsoft 365 coverage, Dependency Universe, command palette, provider drawer, operations intelligence) share the status screen's light look.

- Light surfaces, dark text, one accent color. No dark panels, gradients or glow behind text.
- No console text below 14 pixels; body text is 15 pixels.
- Text contrast of at least 4.5 to 1 against its background.
- Labels in sentence case, not small capitals.
- A state is always written as a word (Major outage, Degraded, Not confirmed, Working), never shown by color alone.
- The overview leads with what is wrong, in plain language, before any metric.
- The console keeps all its views and features. Restyle it; do not remove information.
- The top bar must fit any fallback font at 1440 pixels wide.
- Every rule in `src/styles/readable.css` is scoped to `.app-frame[data-surface="operator"]`. It must never style the wallboard. Older layers set some surfaces with `!important`; an override there must use it too.

The default screen is the plain status screen, `src/StatusHome.tsx` with `src/styles/status-home.css` (`data-surface="home"`). The technical console opens at `?console=full` or from any link that names one of its views.

- A light, compact application layout: sticky top bar, one summary card (verdict sentence, four totals, proportion bar), issue cards beside the full service list, and a slide-in panel that shows one service with the vendor's own text.
- No text below 14 pixels; body text is 15 pixels. Sizes are in pixels. Motion is short and honors `prefers-reduced-motion`.
- Collection detail stays out of the main flow. A service has one collapsed "How we know this" block, and the page ends with a System details card (version, build commit and time, run IDs, data age, coverage). Keep that card.
- It fails closed: with no validated payload no service is shown as working, and a payload older than 20 minutes shows a warning.
- Times are Eastern. UTC and GMT times inside vendor text are rewritten to Eastern in the view model (`src/easternTime.ts`), so every screen shows the same time zone.
- Every rule in `status-home.css` is scoped to `.app-frame[data-surface="home"]`.
- Release and product checks that inspect the technical console must open it with `?console=full`.

## Wallboard contract

The active wallboard must preserve these rules:

- Sort incidents by latest update, newest first. The 458 by 291 compact tile is the one exception: it lists critical incidents first, then by latest update, so the most urgent item leads on a screen that shows two or three rows.
- Show provider icons rather than numeric indexes.
- Exclude maintenance and collection-health failures from Priority signals.
- Apply the `alerts` URL window to both incident rows and provider chips.
- Keep payload and browser ages visible in the compact top rail.
- Keep the provider-chip rail fixed above the vertically moving incident list.
- Loop provider chips horizontally only when needed.
- Loop incidents vertically only when needed.
- Preserve readable provider name, title, age, and detail at 458 by 291 pixels.
- Require no interaction for unattended Yodeck operation.
- Keep header modes auto, pinned open, and pinned closed.

React owns incident selection, ordering, deduplication, duplicate loop groups, header state, overlay controls, and freshness telemetry. `wallboard-v2.css` owns wallboard-specific geometry and movement. Shared application tokens and generic base wallboard primitives may remain in `command-center.css`.

Never reintroduce:

- a MutationObserver that rewrites the wallboard;
- post-render incident sorting;
- cloned live DOM rows;
- hidden rows controlled by a separate script;
- runtime stylesheet injection;
- a second wallboard controller loaded from `index.html` or `main.tsx`;
- hover-only visibility as the sole header state;
- a second dedicated wallboard stylesheet with overlapping ownership.

## Deployment guardrails

GitHub Pages deployment is a separate failure domain from build and test.

- Keep one Pages workflow and one Pages concurrency group.
- Keep build permissions read-only.
- Restrict Pages and OIDC write permissions to the deploy job.
- Do not create separate unlock, cancel, or self-healing workflows that compete with the release workflow.
- Do not generate repeated commits to retry a stuck Pages deployment.
- `actions/deploy-pages` has a maximum internal wait of 600000 milliseconds. Larger values are capped.
- If Pages is stuck, inspect the Pages environment and deployment object before changing code.
- Never redeploy Pages to refresh data. Pages releases run only for a push to `main` or a manual dispatch. From October 31 to November 10, 2026, at about eleven same-commit deployments an hour, and again from December 14 to 17, 2026, at about five an hour, Pages accepted deployments without publishing them.
- Live data goes to the `status-data` branch from `collect-status.yml`: one orphan commit, force-pushed, so the branch never grows. Only the collector job gets `contents: write` (data branch push) and `actions: write` (dispatching its successor); vendor collection inside it runs with every token removed. Exactly one collector runs at a time (`status-collector` concurrency group); a push replaces it, anything else waits.
- Do not add a keeper, watcher or second scheduler that dispatches releases or collectors.
- A successful build does not mean the commit is live.
- A release is complete only after Pages publication, production smoke checks, headless rendering, and the exact Yodeck check succeed.
- `public/deploy-version.txt` is generated during the build and must not be committed.
- Production smoke must verify that the deployed commit and run IDs match `GITHUB_SHA` and `GITHUB_RUN_ID`.
- The exact Yodeck test must use Chrome DevTools device metrics rather than assuming `--window-size` equals the CSS viewport.
- Production dependency audit should use `npm audit --omit=dev --audit-level=high`; build-only tooling remains covered by lockfile updates and normal dependency maintenance without misrepresenting it as deployed runtime code.

## Commands

```bash
npm ci
npm run validate-providers
npm test
npm run typecheck
npm run build:app
npm run update-status
npm run build
npm audit --omit=dev --audit-level=high
```

`npm test` must remain deterministic and must not contact live vendors. `npm run update-status` performs one live official-source generation. Generated `status.json` and `deploy-version.txt` files are build outputs and must not be committed to `main`; only the collector publishes `status.json` and `m365-advisories.json`, to the `status-data` branch.

## Documentation requirements

Update documentation when behavior changes:

- `README.md` for the current product and operator contract.
- `docs/repository-report.md` for architecture.
- `docs/wallboard-url-options.md` for wallboard routes and viewport behavior.
- `docs/system-status.md` for current release and operational state.
- `docs/open-issues.md` for stabilization and architectural acceptance criteria.
- `CHANGELOG.md` for released and unreleased changes.

Do not rewrite historical release-scope files as if they described the current runtime.

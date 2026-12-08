# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Ontology operators & service team (`admin`, `editor`)**: Model object types, interfaces, links, and actions; review definition branches and Scenario proposals; explore object graphs and geospatial/3D assets; analyze Machinery process bottlenecks; configure automation rules; monitor incoming Agent/PA tasks and live data ingestion.
- **Workflow members (`member`)**: Run authorized published workflows and inspect their own execution progress and EIGOS domain views (schedule, map, 3D geometry).

## Product Purpose

`/workbench/` is the browser-based visual Foundry Workbench for **EIGOS** (*The Execution Network for AI Agents* — *Consider It Done.*). It gives operators and members a unified operational console over the shared PostgreSQL Ontology runtime: exploring live objects and relationships, modeling schema proposals, comparing isolated Scenarios, diagnosing Machinery processes and function calls, managing rules and background observations, and working with EIGOS schedule, map, and 3D geometry tools.

Success for this redesign means:
1. Every visualization (relationship graph, Machinery process flow, geospatial map, schedule timeline, schema explorer, and data tables) is immediately readable and navigable without visual clutter or modal-on-modal disorientation.
2. Real-time incoming activity — newly arriving messages/tasks (MCP, A2A, HTTP, PA requests), committed Ontology data actions/changes, workflow progressions, and pending reviews — appears immediately with purposeful arrival motion and direct drill-down.

## Positioning

Unlike a generic CRUD admin panel or disconnected BI dashboard, the EIGOS Workbench operates directly on Palantir Foundry-aligned Ontology primitives (Objects, Interfaces, Actions, isolated Scenarios, Machinery state logs, commit-ordered change feeds, and owner-isolated permissions) backed by live AI Agent execution networks.

## Operating Context

- Accessed in desktop and mobile browsers via Gateway `/workbench/`, authenticated through Auth0 Device Code OAuth or local development Bearer tokens.
- Receives concurrent live activity from external AI Agents and Personal Assistants (MCP `/mcp`, A2A `/a2a`, HTTP `/tasks`), PA response callbacks (`calendar.freebusy`, `location.resolve`, hotel/ride approvals), source indexers, and scheduled background checks (DiDi, Amap, TableCheck, VariFlight, Fliggy, Luma, RollingGo, Shopify, local delivery).
- Dual-layer repository architecture: core engine workbench assets (`apps/ontology-workbench/`) are materialized from locked upstream `MDN-Man-Do-Nothing-Foundry` (`vendor/mdn-foundry`), while EIGOS mounts its tracked solution layer (`apps/workbench/`) and Gateway integration (`apps/gateway/workbench.ts`, `apps/gateway/app.ts`).

## Capabilities and Constraints

- **Strict CSP**: `default-src 'self'`; `script-src 'self'` (+ importmap hash); `style-src 'self' 'unsafe-inline'`; `img-src 'self' blob: data:`; `connect-src 'self'`; `worker-src 'self' blob:`; `object-src 'none'`; `frame-ancestors 'none'`. No external CDN scripts, stylesheets, or hosted webfont CSS.
- **Zero-build ESM + CSS delivery**: `apps/workbench/` files are copied directly into `dist/apps/workbench/` by `scripts/build.mjs` and served statically ahead of `apps/ontology-workbench/`.
- **Vendor checksum lock & test compatibility**: Must not modify gitignored unpacked files under `apps/ontology-workbench/` directly (breaks `scripts/materialize-foundry.mjs` checksum validation); must preserve VM-context compatibility for `tests/20-workbench.test.ts` and `tests/20-observation-workbench.test.ts`.
- **Authorization & safety boundary**: Every real-time feed and query enforces the authenticated principal's scopes, owner isolation, and Ontology permissions. Real external provider mutations require explicit user authorization; any synthetic/demo pulse preview must be explicitly labeled as synthetic.
- **Open decision (assumed for this pass)**: Redesign is delivered in EIGOS's tracked `apps/workbench/` + Gateway live-event layer so it ships cleanly without breaking the locked upstream `MDN-Man-Do-Nothing-Foundry` archive; upstream backport remains a separate future decision.

## Brand Commitments

- **Name**: `EIGOS` (Chinese: `艾戈斯`). Regular prose, navigation, and accessible labels always use `EIGOS` (not `EIGO8`).
- **Tagline / Positioning**: `Consider It Done.` / `The Execution Network for AI Agents.`
- **Binding visual lineage** (`docs/brand-brief.md`): Minimalist, high-contrast monochrome foundation inspired by *Man Do Nothing*, paired with continuous curve / double-loop (`S / 8 / ∞`) visual character. Official trademark/vector logo asset is not yet finalized; any wordmark rendering is exploratory.

## Evidence on Hand

- Live Gateway APIs: `/identity`, `/ontology`, `/ontology/query`, `/ontology/actions`, `/ontology/functions`, `/ontology/function-invocations`, `/ontology/scenarios`, `/ontology/media`, `/ontology/services/*` (including `tasks`, `workflow_runs`, `list_action_log`, `pending_scenario_reviews`, `observation_interests`, `explore_graph`, `machinery_analysis`, `map_objects`, `workbench_access`), `/tasks/*`, `/pa/requests`, plus `packages/runtime/change-feed.js` (`latestCommit`, `changedObjects`, `footprintChanges`).
- Local `three` (0.187.0) bundled for `/workbench/vendor/three`.
- No customer testimonials, pricing claims, or finalized third-party logo files exist; do not invent commercial claims.

## Product Principles

1. **Diagram & data readability first**: Graphs, process flows, maps, timelines, and tables must communicate hierarchy, relationships, and anomalies at a glance.
2. **Real-time operational legibility**: Incoming messages, tasks, and data commits surface immediately through purposeful, non-distracting arrival motion and traceable links.
3. **Preserve spatial context**: Keep active ontology, release version, Scenario isolation state, and inspector details anchored without modal-on-modal context loss.
4. **Foundry semantic fidelity**: Surface Objects, Links, Actions, Scenarios, Machinery, and Permissions truthfully using existing Gateway contracts.
5. **Restrained precision across viewports**: Work cleanly at desktop workstation sizes and narrow mobile widths, honoring `prefers-reduced-motion` and keyboard navigation.

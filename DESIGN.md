---
name: EIGOS Foundry Workbench
description: Monochrome obsidian-and-chalk operational workstation with electric cobalt live ingestion signals and crisp layered topology diagrams.
colors:
  obsidian-rail: "#111214"
  obsidian-surface: "#1b1d22"
  obsidian-border: "#252830"
  rail-ink: "#f4f5f7"
  rail-muted: "#a3a8b3"
  chalk-ground: "#f7f7f5"
  surface-white: "#ffffff"
  subtle-fill: "#f1f2ee"
  hairline-border: "#e2e3df"
  border-strong: "#c9cbc5"
  ink-primary: "#111214"
  ink-secondary: "#4e535d"
  ink-muted: "#5a5f69"
  cobalt-signal: "#1b5cff"
  cobalt-soft: "#edf3ff"
  emerald-live: "#108a52"
  emerald-soft: "#ecf8f2"
  amber-scenario: "#b86b00"
  amber-soft: "#fff6e6"
  vermilion-alert: "#c93026"
  vermilion-soft: "#fff1f0"
typography:
  headline:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Hiragino Sans GB', 'Noto Sans SC', 'Helvetica Neue', sans-serif"
    fontSize: "22px"
    fontWeight: 650
    lineHeight: 1.25
    letterSpacing: "-0.02em"
  title:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Hiragino Sans GB', 'Noto Sans SC', 'Helvetica Neue', sans-serif"
    fontSize: "16px"
    fontWeight: 650
    lineHeight: 1.3
    letterSpacing: "-0.015em"
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Hiragino Sans GB', 'Noto Sans SC', 'Helvetica Neue', sans-serif"
    fontSize: "13px"
    fontWeight: 450
    lineHeight: 1.6
    letterSpacing: "0em"
  label:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Hiragino Sans GB', 'Noto Sans SC', 'Helvetica Neue', sans-serif"
    fontSize: "11.5px"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "0.02em"
  mono:
    fontFamily: "ui-monospace, 'SF Mono', Menlo, Consolas, monospace"
    fontSize: "11px"
    fontWeight: 500
    lineHeight: 1.4
    letterSpacing: "0.02em"
rounded:
  xs: "4px"
  sm: "6px"
  md: "8px"
  lg: "10px"
  xl: "12px"
  pill: "99px"
spacing:
  xs: "6px"
  sm: "10px"
  md: "14px"
  lg: "20px"
  xl: "24px"
components:
  button-primary:
    backgroundColor: "{colors.obsidian-rail}"
    textColor: "{colors.surface-white}"
    rounded: "{rounded.sm}"
    padding: "7px 12px"
  button-primary-hover:
    backgroundColor: "#272a30"
    textColor: "{colors.surface-white}"
  button-secondary:
    backgroundColor: "{colors.surface-white}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.sm}"
    padding: "7px 12px"
  button-secondary-hover:
    backgroundColor: "{colors.subtle-fill}"
    textColor: "{colors.ink-primary}"
  chip-live:
    backgroundColor: "{colors.cobalt-soft}"
    textColor: "#0e43c9"
    rounded: "{rounded.pill}"
    padding: "4px 10px"
  chip-scenario:
    backgroundColor: "{colors.amber-soft}"
    textColor: "#7c4700"
    rounded: "{rounded.sm}"
    padding: "4px 9px"
  nav-item-active:
    backgroundColor: "{colors.surface-white}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.sm}"
    padding: "8px 10px"
  card-surface:
    backgroundColor: "{colors.surface-white}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.lg}"
    padding: "14px"
---

# Design System: EIGOS Foundry Workbench

## Overview

**Creative North Star: "The Monochrome Execution Conduit"**

EIGOS Foundry Workbench is an operational workstation built for high-readability Ontology graphs, isolated Scenario comparisons, Machinery process diagnosis, and real-time Agent/PA ingestion monitoring. Anchored in EIGOS and Man Do Nothing's monochrome architectural lineage, a committed obsidian navigation rail frames a bright chalk working ground and crisp white data surfaces so dense relational topologies and live telemetry read immediately without visual fatigue.

Instead of decorative color washes, glowing dark-mode neon chrome, or modal-on-modal admin dialogs, every chromatic accent performs an explicit operational job: electric cobalt marks active selection and incoming signal trajectories, emerald confirms committed writes and fresh arrivals, amber flags isolated Scenario drafts and pending PA inputs, and vermilion isolates conflicts or failures.

**Key Characteristics:**
- High-contrast obsidian rail framing bright chalk and pure white work areas
- Single-declared 1px hairline structural borders with zero ghost-card shadows
- Fixed-width geometric SVG status glyphs and `tabular-nums` monospace readouts
- Continuous live ingestion conduit and docked right-hand Live Stream & Inspector bay
- Crossing-minimized layered topologies and collision-aware geospatial/timeline canvases

## Colors

The palette pairs a stark monochrome architectural frame with tightly budgeted semantic signals that surface only where live activity or operational state demands attention.

### Primary
- **Cobalt Signal** (`colors.cobalt-signal`): Active graph node selection, connected edge highlights, live stream connection indicator, active tab underlines, and incoming conduit packet pulses.
- **Cobalt Soft** (`colors.cobalt-soft`): Tinted backing for active live pills, selected table rows, active schema list items, and freshly arrived informational event cards.

### Secondary
- **Emerald Live** (`colors.emerald-live`): Verified Action commits, fresh data-arrival edge flows, map arrival ripple rings, and passing status glyphs (`colors.emerald-soft` for confirmation fills).
- **Amber Scenario** (`colors.amber-scenario`): Active Scenario isolation mode chip, pending PA input-required alerts, and non-zero review/PA telemetry counts (`colors.amber-soft` for warning fills).
- **Vermilion Alert** (`colors.vermilion-alert`): Conflict markers, failed runs, unexpected Machinery deviations, and destructive actions (`colors.vermilion-soft` for alert surfaces).

### Neutral
- **Obsidian Rail** (`colors.obsidian-rail`): Full-height left navigation shell and primary high-emphasis action buttons, stepped with **Obsidian Surface** (`colors.obsidian-surface`) and **Obsidian Border** (`colors.obsidian-border`).
- **Rail Ink & Rail Muted** (`colors.rail-ink`, `colors.rail-muted`): Primary and secondary labels inside the dark rail, maintaining ≥ 7.5:1 contrast.
- **Chalk Ground** (`colors.chalk-ground`): Calm off-white workspace field separating distinct white panels (`colors.surface-white`) and subtle hover/fill surfaces (`colors.subtle-fill`).
- **Hairline Border & Border Strong** (`colors.hairline-border`, `colors.border-strong`): Structural 1px borders across panels, tables, telemetry strips, and form inputs.
- **Ink Primary, Secondary & Muted** (`colors.ink-primary`, `colors.ink-secondary`, `colors.ink-muted`): Light-surface text hierarchy holding ≥ 4.5:1 body contrast across tables, prose, and placeholders.

### Named Rules
**The Signal-Only Color Rule.** Chromatic hues (cobalt, emerald, amber, vermilion) appear strictly on live signals, active focus, entity type dots, and semantic states—never as decorative chrome or background gradients.

**The Single-Boundary Rail Rule.** Dark surfaces belong exclusively to the persistent navigation rail, primary actions, and floating status toasts; working canvases, tables, and diagrams stay bright white and chalk for sustained daytime legibility.

## Typography

**Body & UI Font:** System sans stack (`-apple-system`, `BlinkMacSystemFont`, `SF Pro Text`, `PingFang SC`, `Hiragino Sans GB`, `Noto Sans SC`, `Helvetica Neue`, `sans-serif`) — chosen for strict `default-src 'self'` CSP compliance and crisp CJK + Latin legibility at workstation densities.
**Data / Mono Font:** `ui-monospace`, `SF Mono`, `Menlo`, `Consolas`, `monospace` — strictly reserved for object IDs, revisions, Commit counters, timestamps, coordinates, link names, and numeric telemetry (`font-variant-numeric: tabular-nums`).

**Character:** Tight, restrained, fixed-pixel UI hierarchy (1.125–1.25 scale steps) with tabular numerals everywhere numbers align or tick live.

### Hierarchy
- **Headline** (650 weight, 22px, 1.25 line-height, -0.02em tracking): Page-level titles on non-canvas views and welcome stage headings.
- **Title** (650 weight, 16px, 1.3 line-height, -0.015em tracking): Section headings and docked inspector object titles.
- **Body** (450 weight, 13px, 1.6 line-height, max 72ch for prose): Descriptions, form guidance, and event detail lines.
- **Label** (600 weight, 11.5–12.5px, 1.35 line-height): Buttons, navigation items, table column headers, and filter pills.
- **Mono Data** (500–600 weight, 10.5–12px, `tabular-nums`): `COMMIT #N`, timestamps, `lat/lng` coordinates, revisions (`r1`), zoom readouts (`79%`), and schema counts.

### Named Rules
**The Tabular Data Rule.** Every live counter, timestamp, coordinate, revision, and zoom percentage renders with `tabular-nums` so updates never jitter horizontally.

**The No-Eyebrow Rule.** Headings speak on their own without uppercase kicker/eyebrow labels stacked above them.

## Layout

- **Desktop Workstation (`≥ 1220px`)**: Three-zone CSS grid — fixed `236px` sticky obsidian left rail, fluid center work column (`54px` sticky context topbar + `40px` live ingestion conduit + work stage), and collapsible `344px` sticky right-hand Live Stream & Node Inspector bay. On canvas-first views (`关系与模拟`), `main` locks to `calc(100vh - 94px)` so the telemetry strip, single toolbar, interactive graph, and type legend fit flush within `1440×900` with zero vertical spill.
- **Compact Desktop (`861px–1219px`)**: Left rail persists while the right-hand Live Stream & Inspector bay converts to a slide-over drawer (`min(360px, 92vw)`) backed by a soft scrim.
- **Mobile (`≤ 860px`)**: Left rail and right bay both slide over cleanly; the topbar locks to a single `52px` non-wrapping strip showing menu trigger, page title, live pulsing status dot, stream icon button, identity, and logout; telemetry strips snap into a 2-column hairline-divided grid (`gap: 1px`) with full-span odd last row; graph/map/3D viewports lock to `390px` height with full auto-fit scaling (`minScale: 0.24`).
- **Spacing Rhythm**: Tight 6–8px gaps inside control groups, 10–14px between stacked toolbar/telemetry bands, and 20–24px page padding on desktop (`14px` on mobile).

## Elevation & Depth

Surfaces are flat by default and separated through crisp 1px structural hairlines (`colors.hairline-border`) and gentle tonal stepping between chalk ground (`colors.chalk-ground`) and pure white surfaces (`colors.surface-white`). Shadows never decorate resting cards; soft offset elevation appears exclusively on true floating layers (`<dialog>`, notice toasts, map hover tooltips, and slide-over drawers on compact viewports).

### Shadow Vocabulary
- **Floating Dialog** (`box-shadow: 0 24px 64px rgba(17, 18, 20, 0.22)`): Modal dialogs above a `rgba(17, 18, 20, 0.45)` backdrop.
- **Status Toast** (`box-shadow: 0 12px 32px rgba(17, 18, 20, 0.24)`): Fixed bottom-right feedback notice.
- **Canvas Tooltip** (`box-shadow: 0 8px 22px rgba(17, 18, 20, 0.22)`): Floating coordinate callout inside the Map viewport.
- **Slide-Over Drawer** (`box-shadow: -12px 0 36px rgba(17, 18, 20, 0.18)`): Right-hand Live Stream drawer when overlaid below `1220px`.

### Named Rules
**The Single-Elevation Rule.** Declare either a 1px hairline border or a floating offset shadow—never a 1px border sitting atop a wide ambient shadow, and never zero-offset colored focus halos.

## Shapes

- **Controls & Inputs**: Crisp slightly softened corners (`6px` radius) across buttons, inputs, selects, and segmented groups.
- **Cards, Nodes & Panels**: Clean architectural radii (`8px` for graph nodes and live stream cards, `10px` for major data surfaces and telemetry strips, `12px` for dialogs and welcome panels).
- **Status Pills & Legend Chips**: Full capsule (`99px`) reserved strictly for compact status pills (`LIVE 实时接入`), unread counts, filter pills, and graph type legend chips.
- **Icons & Status Glyphs**: Authored 1.5px-stroke 16×16 inline SVGs (`apps/workbench/icons.js`) and 12×12 fixed-cell geometric status glyphs (`dot`, `ring`, `check`, `alert`) — zero raw Unicode or emoji icon substitutes.

## Components

Every interactive control ships complete default, hover, active, disabled, and `2px solid #1b5cff` `:focus-visible` states, using `cubic-bezier(0.16, 1, 0.3, 1)` transitions (140–220ms) and instant static fallbacks under `prefers-reduced-motion: reduce`.

### Buttons
- **Shape:** Slightly rounded (`6px` radius), `7px 12px` padding, `white-space: nowrap` in toolbars and page headers.
- **Primary:** Solid obsidian (`colors.obsidian-rail`) with white text, shifting to `#272a30` on hover.
- **Secondary:** White surface with `1px solid` strong border (`colors.border-strong`), shifting to chalk-subtle (`colors.subtle-fill`) on hover.
- **Danger:** Vermilion soft tint (`colors.vermilion-soft`) with `#eab7b3` border and `colors.vermilion-alert` text.

### Chips & Telemetry Strip
- **Live & Context Chips:** Compact `4px 10px` pills/chips showing live SSE state (`LIVE 实时接入`), live `COMMIT #N` with flash-tick animation on commit increment, and amber `隔离方案 · <id>` banner with inline `退出` button whenever a Scenario is active.
- **Horizontal Telemetry Strip:** Single `10px`-radius bar divided by `1px` internal hairlines (replacing repetitive KPI card grids), tinting counts amber when PA waits or pending reviews exceed zero.

### Cards / Containers
- **Corner Style:** `10px` radius on work surfaces (`8px` on live event rows and graph nodes).
- **Surface Treatment:** Flat pure white (`colors.surface-white`) with `1px solid` hairline border (`colors.hairline-border`) and zero resting shadow.
- **Event Cards:** Two-column grid (`20px` fixed geometric glyph cell + content column) with full-perimeter tinted border on fresh arrivals—never thick colored left stripes.

### Inputs / Fields
- **Style:** `1px solid` strong border (`colors.border-strong`), white surface, `6px` radius, `7px 10px` padding, cobalt caret (`caret-color: #1b5cff`), and high-contrast `#626772` placeholders.
- **Inline Readout Sliders:** Range sliders pair directly with an adjacent monospace value readout (`wb-range-val`).

### Navigation
- **Grouped Obsidian Rail:** Three task-oriented sections (`实时运行与图谱`, `建模与推演`, `EIGOS 领域视图`), uniform 15px SVG icons, live unread badges (`+N`), solid white active pill with cobalt icon, and dark footer housing active Ontology selector and release version.

### Live Ingestion Conduit & Interactive Layered Graph
- **Live Ingestion Conduit:** Full-span `40px` bar bridging rail and right bay with a flexible cobalt-to-emerald signal track that fires a 980ms directional packet sweep whenever real SSE arrivals or labeled synthetic demo pulses fire, paired with a clickable latest-arrival summary.
- **Interactive Layered Graph:** Pan-and-zoom SVG/HTML hybrid topology with 3-pass barycenter crossing minimization, merged reciprocal edges, staggered along-curve Bezier pill labels, animated SVG edge-travel packets on live data commits, object-type legend toggles, and synchronous zero-flash inspection in the docked right-hand `节点检查器` bay.

## Do's and Don'ts

### Do:
- **Do** keep chromatic accents strictly tied to operational state, active selection, live arrivals, and entity-type dots (The Signal-Only Color Rule).
- **Do** use shared 1.5px-stroke SVG icons from `apps/workbench/icons.js` and fixed-width 12px geometric status glyphs across all controls, maps, graphs, and live stream rows.
- **Do** render docked right-bay inspector headers and known properties synchronously before awaiting asynchronous metadata so selections never flash empty.
- **Do** label any demo or non-production pulse explicitly as synthetic (`合成` / `合成演示`) and honor `prefers-reduced-motion: reduce` on every pulse, sweep, and edge packet.
- **Do** preserve `1440×900` first-viewport containment on canvas views and single-line non-wrapping topbar ergonomics at `390px` mobile width.

### Don't:
- **Don't** add thick colored `border-left` or `border-right` stripes (>1px) onto cards, alerts, or live event rows.
- **Don't** stack uppercase kickers/eyebrows above page or card headings.
- **Don't** combine a 1px card border with an ambient drop shadow on resting containers (The Single-Elevation Rule).
- **Don't** use raw Unicode symbols or emoji in place of authored SVG icons, or dump unformatted raw JSON objects into primary data table cells.
- **Don't** modify gitignored upstream unpacked files under `apps/ontology-workbench/` directly; keep EIGOS visual and live-stream layers in tracked `apps/workbench/` and `apps/gateway/` modules.

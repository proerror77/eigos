export const sharedTokens = `
  :root {
    color-scheme: light;
    --ground: #f6f6f3;
    --surface: #ffffff;
    --subtle: #f0f1ec;
    --obsidian: #111214;
    --obsidian-raised: #17191d;
    --obsidian-panel: #1c2028;
    --obsidian-field: #0d0f12;
    --obsidian-line: #282c35;
    --obsidian-line-strong: #3a404d;
    --ink: #111214;
    --ink-secondary: #4c515b;
    --ink-muted: #5d636e;
    --ink-on-dark: #f5f6f8;
    --ink-on-dark-muted: #aeb4bf;
    --line: #e2e3df;
    --line-strong: #c8cac4;
    --cobalt: #1b5cff;
    --cobalt-soft: #edf3ff;
    --cobalt-line: #bfd3ff;
    --cobalt-ink: #10358f;
    --cobalt-dark-bg: #151f33;
    --cobalt-dark-line: #2d4678;
    --cobalt-dark-ink: #dbe7ff;
    --emerald: #108a52;
    --emerald-soft: #ecf8f2;
    --emerald-dark-bg: #11261d;
    --emerald-dark-line: #21593f;
    --emerald-dark-ink: #9be8be;
    --vermilion-dark-bg: #2a1518;
    --vermilion-dark-line: #682a31;
    --vermilion-dark-ink: #ffb4b0;
    --radius-sm: 6px;
    --radius-md: 8px;
    --radius-lg: 12px;
    --ease: cubic-bezier(0.16, 1, 0.3, 1);
    --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Helvetica Neue", sans-serif;
    --font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  }
  *, *::before, *::after { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body {
    margin: 0;
    min-height: 100vh;
    background: var(--ground);
    color: var(--ink);
    font: 450 0.96875rem/1.65 var(--font-sans);
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  ::selection { background: rgba(27, 92, 255, 0.18); color: var(--ink); }
  .hero ::selection { background: rgba(122, 162, 255, 0.32); color: var(--ink-on-dark); }
  :focus-visible { outline: 2px solid var(--cobalt); outline-offset: 3px; }
  a { color: inherit; text-underline-offset: 0.26em; text-decoration-thickness: 1px; }
  h1, h2, h3, p { margin: 0; }
  h1, h2 { text-wrap: balance; }
  code {
    overflow-wrap: anywhere;
    font-family: var(--font-mono);
    font-size: 0.88em;
  }
  .shell { width: min(100% - 2.5rem, 68rem); margin-inline: auto; }
  .site-header {
    background: var(--surface);
    border-bottom: 1px solid var(--line);
  }
  .masthead {
    min-height: 4rem;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
  }
  .brand-group {
    display: flex;
    align-items: center;
    gap: 0.9rem;
    min-width: 0;
  }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 0.55rem;
    color: var(--ink);
    text-decoration: none;
    font-weight: 760;
    font-size: 1.05rem;
    letter-spacing: 0.04em;
    line-height: 1;
  }
  .brand-mark {
    width: 1.55rem;
    height: 1.55rem;
    flex: none;
    display: block;
  }
  .brand-divider {
    width: 1px;
    height: 1rem;
    background: var(--line-strong);
    flex: none;
  }
  .brand-tagline {
    color: var(--ink-muted);
    font-size: 0.8125rem;
    letter-spacing: -0.005em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .masthead nav a {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.38rem 0.72rem;
    border: 1px solid var(--line);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--ink);
    font-size: 0.84rem;
    font-weight: 600;
    text-decoration: none;
    white-space: nowrap;
    transition: background-color 160ms var(--ease), border-color 160ms var(--ease);
  }
  .masthead nav a:hover {
    background: var(--subtle);
    border-color: var(--line-strong);
  }
  .masthead nav svg { width: 0.875rem; height: 0.875rem; flex: none; }
  .button, button {
    display: inline-flex;
    min-height: 2.5rem;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    border: 1px solid var(--line-strong);
    border-radius: var(--radius-sm);
    padding: 0.5rem 1rem;
    background: var(--surface);
    color: var(--ink);
    font: 600 0.875rem/1.35 var(--font-sans);
    text-decoration: none;
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 160ms var(--ease), border-color 160ms var(--ease), color 160ms var(--ease), transform 140ms var(--ease);
  }
  .button:hover, button:hover { background: var(--subtle); border-color: var(--ink); }
  .button:active, button:active { transform: translateY(1px); }
  .button[hidden], button[hidden] { display: none; }
  .button.primary, button.primary {
    background: var(--obsidian);
    border-color: var(--obsidian);
    color: var(--surface);
    min-height: 2.75rem;
    padding-inline: 1.25rem;
  }
  .button.primary:hover, button.primary:hover {
    background: #262930;
    border-color: #262930;
  }
  button[data-copied="true"] {
    border-color: var(--emerald);
    background: var(--emerald-soft);
    color: var(--emerald);
  }
  input, textarea, select {
    width: 100%;
    min-width: 0;
    padding: 0.625rem 0.75rem;
    border: 1px solid var(--line-strong);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--ink);
    caret-color: var(--cobalt);
    font: inherit;
    transition: border-color 160ms var(--ease), background-color 160ms var(--ease);
  }
  input:focus, textarea:focus, select:focus { border-color: var(--cobalt); }
  textarea { resize: vertical; }
  @media (max-width: 44rem) {
    .brand-divider, .brand-tagline { display: none; }
  }
  @media (max-width: 35rem) {
    .shell { width: calc(100% - 1.5rem); }
    .masthead { min-height: 3.5rem; }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after {
      transition-duration: 0.01ms !important;
      animation-duration: 0.01ms !important;
    }
  }
`;

const styles = `
  ${sharedTokens}
  main { padding-block: clamp(1.5rem, 4.5vw, 3rem) 3.5rem; }
  .hero {
    display: grid;
    grid-template-columns: minmax(0, 1.55fr) minmax(16.5rem, 0.95fr);
    border: 1px solid var(--obsidian-line);
    border-radius: var(--radius-lg);
    overflow: hidden;
    background: var(--obsidian);
    color: var(--ink-on-dark);
  }
  .hero-main, .path { padding: clamp(1.5rem, 3.8vw, 2.75rem); }
  .hero-main { min-width: 0; }
  .hero-main h1 {
    font-size: clamp(1.75rem, 3.4vw, 2.55rem);
    font-weight: 720;
    line-height: 1.18;
    letter-spacing: -0.028em;
    color: var(--ink-on-dark);
  }
  .hero-main > p,
  .hero-main > form,
  .hero-main > details,
  .hero-main > .connections,
  .hero-main > .token-panel { margin-top: 1.1rem; }
  .hero-main > h1 + p { margin-top: 0.85rem; }
  .lead {
    max-width: 36rem;
    color: var(--ink-on-dark-muted);
    font-size: 0.97rem;
    line-height: 1.65;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 0.65rem 1rem;
    flex-wrap: wrap;
  }
  .hero-main .actions { margin-top: 1.35rem; }
  .hero-main .button, .hero-main button {
    background: var(--obsidian-panel);
    border-color: var(--obsidian-line-strong);
    color: var(--ink-on-dark);
  }
  .hero-main .button:hover, .hero-main button:hover {
    background: #252a35;
    border-color: #555e70;
  }
  .hero-main .button.primary, .hero-main button.primary {
    background: var(--surface);
    border-color: var(--surface);
    color: var(--obsidian);
    min-height: 2.85rem;
    padding-inline: 1.35rem;
    font-weight: 650;
  }
  .hero-main .button.primary:hover, .hero-main button.primary:hover {
    background: #e7ebf2;
    border-color: #e7ebf2;
  }
  .hero-main button[data-copied="true"] {
    background: var(--emerald-dark-bg);
    border-color: var(--emerald-dark-line);
    color: var(--emerald-dark-ink);
  }
  .hero-main form[action="/account/revoke"] button {
    background: var(--vermilion-dark-bg);
    border-color: var(--vermilion-dark-line);
    color: var(--vermilion-dark-ink);
  }
  .hero-main form[action="/account/revoke"] button:hover {
    background: #3a1b20;
    border-color: #8f3943;
  }
  .hero-main input, .hero-main textarea {
    background: var(--obsidian-field);
    border-color: var(--obsidian-line-strong);
    color: var(--ink-on-dark);
  }
  .hero-main input:focus, .hero-main textarea:focus { border-color: #6b96ff; }
  .secondary {
    color: var(--ink-on-dark-muted);
    text-underline-offset: 0.28em;
    font-size: 0.875rem;
    font-weight: 550;
    transition: color 160ms var(--ease);
  }
  .secondary:hover { color: var(--ink-on-dark); }
  .hero-main [role="status"] {
    margin-bottom: 1.25rem;
    padding: 0.8rem 1rem;
    background: var(--cobalt-dark-bg);
    border: 1px solid var(--cobalt-dark-line);
    border-radius: var(--radius-md);
    color: var(--cobalt-dark-ink);
    font-size: 0.9rem;
    line-height: 1.55;
  }
  .hero-main > [role="status"]:first-child { margin-top: 0; }
  .path {
    position: relative;
    isolation: isolate;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: 2rem;
    background: var(--obsidian-raised);
    border-left: 1px solid var(--obsidian-line);
  }
  .path-motif {
    position: absolute;
    z-index: -1;
    right: -2.25rem;
    bottom: -2.25rem;
    width: 14rem;
    height: 14rem;
    color: var(--ink-on-dark);
    opacity: 0.08;
    pointer-events: none;
  }
  .path h2 {
    font-size: 0.9375rem;
    font-weight: 650;
    letter-spacing: -0.01em;
    color: var(--ink-on-dark);
  }
  .path ol { list-style: none; padding: 0; margin: 1.25rem 0 0; }
  .path li {
    position: relative;
    display: grid;
    grid-template-columns: 2.1rem minmax(0, 1fr);
    align-items: start;
    gap: 0.75rem;
    min-height: 3.35rem;
    color: var(--ink-on-dark-muted);
  }
  .path li:last-child { min-height: 0; }
  .path li:not(:last-child)::before {
    content: "";
    position: absolute;
    left: 1.02rem;
    top: 2rem;
    bottom: 0.25rem;
    border-left: 1px solid var(--obsidian-line-strong);
  }
  .step-number {
    display: grid;
    place-items: center;
    width: 2.1rem;
    height: 1.8rem;
    border: 1px solid var(--obsidian-line-strong);
    border-radius: var(--radius-sm);
    background: var(--obsidian);
    color: var(--ink-on-dark-muted);
    font: 600 0.75rem/1 var(--font-mono);
    font-variant-numeric: tabular-nums;
  }
  .step-label {
    padding-top: 0.14rem;
    font-size: 0.9rem;
    line-height: 1.45;
  }
  .path li[data-step-state="done"] .step-number {
    border-color: var(--emerald-dark-line);
    background: var(--emerald-dark-bg);
    color: var(--emerald-dark-ink);
  }
  .path li[data-step-state="done"] .step-label { color: #d0d5df; }
  .path li[aria-current="step"] .step-number {
    background: var(--surface);
    color: var(--obsidian);
    border-color: var(--surface);
  }
  .path li[aria-current="step"] .step-label {
    color: var(--ink-on-dark);
    font-weight: 680;
  }
  .path-motto {
    padding-top: 1rem;
    border-top: 1px solid var(--obsidian-line);
    color: #7c8391;
    font-size: 0.8125rem;
    letter-spacing: 0.01em;
  }
  .beta-form { display: grid; gap: 0.9rem; max-width: 30rem; }
  .beta-form label, .prompt label { display: block; font-weight: 620; font-size: 0.9rem; }
  .beta-form :is(input, textarea) { margin-top: 0.4rem; }
  .beta-form button { justify-self: start; }
  details {
    padding-block: 0.85rem;
    border-top: 1px solid var(--obsidian-line);
  }
  summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    list-style: none;
    cursor: pointer;
    font-weight: 620;
    font-size: 0.9375rem;
    color: var(--ink-on-dark);
  }
  summary::-webkit-details-marker { display: none; }
  summary::after {
    content: "";
    width: 0.5rem;
    height: 0.5rem;
    flex: none;
    border-right: 1.5px solid var(--ink-on-dark-muted);
    border-bottom: 1.5px solid var(--ink-on-dark-muted);
    transform: rotate(45deg);
    transition: transform 160ms var(--ease);
  }
  details[open] > summary::after { transform: rotate(-135deg); }
  details > p, details > form, details > .token-field { margin-top: 0.75rem; }
  details > p { color: var(--ink-on-dark-muted); font-size: 0.9rem; }
  .connections { display: grid; gap: 0.25rem; margin-top: 1.5rem; }
  .connections > section {
    padding-block: 1rem;
    border-top: 1px solid var(--obsidian-line);
  }
  .connections h3 {
    font-size: 0.96875rem;
    font-weight: 650;
    color: var(--ink-on-dark);
    line-height: 1.35;
  }
  .connections > section > p {
    margin-top: 0.45rem;
    color: var(--ink-on-dark-muted);
    font-size: 0.9rem;
    max-width: 40rem;
  }
  .connections > section > form { margin-top: 0.85rem; }
  .connections > section > form > p {
    margin-bottom: 0.65rem;
    color: var(--ink-on-dark-muted);
    font-size: 0.875rem;
  }
  .connections code {
    background: var(--obsidian-panel);
    border: 1px solid var(--obsidian-line);
    border-radius: 4px;
    padding: 0.1em 0.35em;
    color: var(--ink-on-dark);
  }
  .token-panel {
    margin-top: 1.35rem;
    padding: 1.25rem;
    border: 1px solid var(--cobalt-dark-line);
    border-radius: var(--radius-md);
    background: #141923;
  }
  .token-panel h2 {
    font-size: 1.05rem;
    font-weight: 680;
    letter-spacing: -0.015em;
    color: var(--ink-on-dark);
  }
  .token-panel > p {
    margin-top: 0.45rem;
    color: var(--ink-on-dark-muted);
    font-size: 0.885rem;
  }
  .token-field { margin-top: 0.95rem; }
  .token-field label {
    display: block;
    font-weight: 600;
    font-size: 0.84rem;
    color: #d4d9e2;
  }
  .token-field :is(input, textarea) {
    margin-top: 0.35rem;
    font: 500 0.82rem/1.5 var(--font-mono);
  }
  .token-panel .actions, .token-field .actions { margin-top: 0.55rem; }
  .token-field button {
    min-height: 2.15rem;
    padding: 0.35rem 0.75rem;
    font-size: 0.8125rem;
  }
  .hero-main .copy-status { color: var(--emerald-dark-ink); font-size: 0.8125rem; font-weight: 550; }
  dt { font-weight: 650; }
  dd { margin: 0 0 0.5rem; overflow-wrap: anywhere; }
  .setup { margin-top: clamp(2.25rem, 5vw, 3.5rem); }
  .setup h2 {
    font-size: clamp(1.25rem, 2.4vw, 1.55rem);
    font-weight: 700;
    letter-spacing: -0.022em;
    line-height: 1.25;
  }
  .setup > p {
    margin-top: 0.4rem;
    color: var(--ink-secondary);
    font-size: 0.9375rem;
    max-width: 44rem;
  }
  .guide-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1rem;
    margin-top: 1.15rem;
  }
  .card {
    min-width: 0;
    padding: clamp(1.15rem, 2.4vw, 1.6rem);
    border: 1px solid var(--line);
    border-radius: var(--radius-lg);
    background: var(--surface);
  }
  .card h3 {
    font-size: 1rem;
    font-weight: 660;
    line-height: 1.35;
    letter-spacing: -0.012em;
  }
  .card :is(p, ol) { margin-top: 0.7rem; color: var(--ink-secondary); font-size: 0.91rem; }
  .card ol { margin-bottom: 0; padding-left: 1.25rem; }
  .card li + li { margin-top: 0.5rem; }
  .card li::marker {
    color: var(--ink-muted);
    font-family: var(--font-mono);
    font-size: 0.82em;
    font-variant-numeric: tabular-nums;
  }
  .card code {
    background: var(--subtle);
    border: 1px solid var(--line);
    border-radius: 4px;
    padding: 0.1em 0.34em;
    color: var(--ink);
  }
  .prompt label { font-size: 0.95rem; font-weight: 660; color: var(--ink); }
  .prompt textarea {
    margin-top: 0.65rem;
    min-height: 8.5rem;
    background: var(--ground);
    border-color: var(--line);
    color: var(--ink);
    font-size: 0.885rem;
    line-height: 1.6;
  }
  .prompt .actions { margin-top: 0.8rem; }
  .copy-status { color: var(--emerald); font-size: 0.84rem; font-weight: 600; }
  .peer-section { margin-top: clamp(2rem, 4.5vw, 3rem); }
  .peer-section .guide-grid { align-items: start; }
  .peer-flash {
    margin-top: 1.15rem;
    padding: 1.25rem;
    border: 1px solid var(--cobalt-line);
    border-radius: var(--radius-lg);
    background: var(--cobalt-soft);
    color: var(--ink);
  }
  .peer-flash h3 { font-size: 1rem; font-weight: 680; color: var(--cobalt-ink); }
  .peer-flash > p { margin-top: 0.35rem; color: var(--ink-secondary); font-size: 0.89rem; }
  .peer-flash .token-field label { color: var(--ink); }
  .peer-flash .token-field :is(input, textarea) { background: var(--surface); color: var(--ink); }
  .peer-form { display: grid; gap: 0.85rem; margin-top: 0.9rem; }
  .peer-form label { display: block; font-weight: 620; font-size: 0.875rem; color: var(--ink); }
  .peer-form :is(input, textarea, select) { margin-top: 0.35rem; }
  .peer-form .peer-hint { display: block; margin-top: 0.3rem; font-weight: 450; font-size: 0.8125rem; color: var(--ink-muted); line-height: 1.5; }
  .peer-form button { justify-self: start; }
  .peer-divider { margin-top: 1.25rem; padding-top: 1.15rem; border-top: 1px solid var(--line); }
  .peer-subhead { font-size: 0.9rem; font-weight: 660; color: var(--ink); margin-top: 1rem; }
  .peer-list { list-style: none; padding: 0; margin: 0.65rem 0 0; display: grid; gap: 0.65rem; }
  .peer-item {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.65rem 1rem;
    padding: 0.75rem 0.9rem;
    border: 1px solid var(--line);
    border-radius: var(--radius-md);
    background: var(--ground);
  }
  .peer-item-main { min-width: 0; display: grid; gap: 0.15rem; }
  .peer-item-title { font-weight: 640; font-size: 0.91rem; color: var(--ink); overflow-wrap: anywhere; }
  .peer-item-meta { font-size: 0.8125rem; color: var(--ink-muted); overflow-wrap: anywhere; }
  .peer-inline-actions { display: flex; flex-wrap: wrap; gap: 0.45rem; align-items: center; }
  .peer-inline-actions form { margin: 0; }
  .peer-inline-actions button, .peer-inline-actions .button {
    min-height: 2.1rem;
    padding: 0.3rem 0.72rem;
    font-size: 0.8125rem;
  }
  .peer-badge {
    display: inline-flex;
    align-items: center;
    padding: 0.15rem 0.55rem;
    border-radius: 999px;
    border: 1px solid var(--line-strong);
    background: var(--surface);
    color: var(--ink-secondary);
    font-size: 0.75rem;
    font-weight: 620;
    line-height: 1.4;
    white-space: nowrap;
  }
  .peer-badge[data-tone="emerald"] {
    border-color: #a9dec1;
    background: var(--emerald-soft);
    color: var(--emerald);
  }
  .peer-badge[data-tone="cobalt"] {
    border-color: var(--cobalt-line);
    background: var(--cobalt-soft);
    color: var(--cobalt-ink);
  }
  .peer-coord-card { margin-top: 1rem; }
  .peer-coord-grid { display: grid; gap: 0.85rem; margin-top: 0.85rem; }
  .peer-coord-item {
    padding: 1rem 1.1rem;
    border: 1px solid var(--line);
    border-radius: var(--radius-md);
    background: var(--ground);
    display: grid;
    gap: 0.55rem;
  }
  .peer-coord-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem 0.85rem;
  }
  .peer-coord-header h4 { margin: 0; font-size: 0.96rem; font-weight: 680; color: var(--ink); }
  .peer-coord-meta { font-size: 0.84rem; color: var(--ink-secondary); line-height: 1.55; display: grid; gap: 0.25rem; }
  .peer-empty { margin-top: 0.55rem; color: var(--ink-muted); font-size: 0.875rem; }
  .peer-field-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.85rem; }
  .peer-field-grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0.75rem; }
  .peer-slot-fieldset {
    border: 1px solid var(--line);
    border-radius: var(--radius-md);
    padding: 0.85rem;
    margin: 0;
    display: grid;
    gap: 0.75rem;
    background: var(--ground);
  }
  .peer-slot-fieldset legend {
    font-weight: 640;
    font-size: 0.85rem;
    color: var(--ink);
    padding-inline: 0.35rem;
  }
  .peer-more-slots {
    border-top: 0;
    padding-block: 0;
  }
  .peer-more-slots > summary {
    color: var(--ink-secondary);
    font-size: 0.85rem;
    font-weight: 600;
    padding: 0.45rem 0;
  }
  .peer-more-slots > summary::after {
    border-color: var(--ink-muted);
  }
  .peer-more-slots-body {
    display: grid;
    gap: 0.75rem;
    margin-top: 0.5rem;
  }
  .peer-checkbox-group {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 0.4rem;
  }
  .peer-checkbox-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.42rem 0.72rem;
    border: 1px solid var(--line-strong);
    border-radius: var(--radius-sm);
    background: var(--ground);
    font-size: 0.84rem;
    font-weight: 560;
    color: var(--ink);
    cursor: pointer;
  }
  .peer-checkbox-pill input[type="checkbox"] {
    width: 1rem;
    height: 1rem;
    margin: 0;
    flex: none;
  }
  .peer-proposals-list {
    display: grid;
    gap: 0.65rem;
    margin-top: 0.35rem;
  }
  .peer-proposal-item {
    padding: 0.85rem 0.95rem;
    border: 1px solid var(--line);
    border-radius: var(--radius-md);
    background: var(--surface);
    display: grid;
    gap: 0.45rem;
  }
  .peer-proposal-item[data-selected="true"] {
    border-color: var(--emerald);
    background: var(--emerald-soft);
  }
  .peer-proposal-top {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.35rem 0.75rem;
  }
  .peer-proposal-title {
    font-weight: 680;
    font-size: 0.92rem;
    color: var(--ink);
  }
  .peer-proposal-cost {
    font-weight: 640;
    font-size: 0.86rem;
    color: var(--ink);
  }
  .peer-danger-btn {
    border-color: #e6b8b5;
    color: #9b2620;
    background: #fff7f6;
  }
  .peer-danger-btn:hover {
    border-color: #c85a53;
    background: #ffecea;
  }
  .portal-footer {
    margin-top: 2.25rem;
    padding-top: 1.25rem;
    border-top: 1px solid var(--line);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    flex-wrap: wrap;
  }
  .portal-footer-meta {
    color: var(--ink-muted);
    font-size: 0.8125rem;
  }
  @media (max-width: 52rem) {
    .hero { grid-template-columns: minmax(0, 1fr); }
    .path { border-left: 0; border-top: 1px solid var(--obsidian-line); gap: 1.25rem; }
  }
  @media (max-width: 40rem) {
    .guide-grid, .peer-field-grid, .peer-field-grid-3 { grid-template-columns: minmax(0, 1fr); gap: 0.85rem; }
  }
  @media (max-width: 35rem) {
    .hero-main, .path, .card { padding: 1.15rem; }
    .path li { min-height: 2.75rem; }
  }
`;

const interstitialStyles = `
  ${sharedTokens}
  .interstitial-main {
    padding-block: clamp(2rem, 8vh, 4.75rem) 3rem;
  }
  .interstitial-card {
    max-width: 34rem;
    margin-inline: auto;
    padding: clamp(1.5rem, 4vw, 2.25rem);
    border: 1px solid var(--line);
    border-radius: var(--radius-lg);
    background: var(--surface);
  }
  .interstitial-card h1 {
    font-size: clamp(1.45rem, 3vw, 1.85rem);
    font-weight: 720;
    line-height: 1.22;
    letter-spacing: -0.025em;
  }
  .interstitial-card > p,
  .interstitial-card > form,
  .interstitial-card > .actions { margin-top: 1rem; }
  .interstitial-card .actions {
    display: flex;
    align-items: center;
    gap: 0.65rem 1rem;
    flex-wrap: wrap;
  }
  .interstitial-card > p { color: var(--ink-secondary); }
  .interstitial-card [role="status"] {
    padding: 0.78rem 0.95rem;
    background: var(--cobalt-soft);
    border: 1px solid var(--cobalt-line);
    border-radius: var(--radius-md);
    color: var(--cobalt-ink);
    font-size: 0.9rem;
  }
  .interstitial-card form button {
    background: var(--obsidian);
    border-color: var(--obsidian);
    color: var(--surface);
    min-height: 2.75rem;
    padding-inline: 1.25rem;
  }
  .interstitial-card form button:hover {
    background: #262930;
    border-color: #262930;
  }
  .interstitial-card form[action="/account/logout"] button {
    background: var(--surface);
    border-color: var(--line-strong);
    color: var(--ink);
    min-height: 2.5rem;
  }
  .interstitial-card form[action="/account/logout"] button:hover {
    background: var(--subtle);
    border-color: var(--ink);
  }
  .interstitial-card dd { margin: 0 0 0.75rem; overflow-wrap: anywhere; }
`;

// Minimalist continuous double-loop mark (S / 8 / infinity curve) per docs/brand-brief.md.
export const brandMarkSvg = `<svg class="brand-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true">
  <rect x="1" y="1" width="22" height="22" rx="5" fill="#111214"/>
  <path d="M15.4 7.8C15.4 6.1 13.9 5 12 5C10.1 5 8.7 6.1 8.7 7.6C8.7 9.4 10.6 10.2 12.1 11.1C13.8 12.1 15.5 13 15.5 15.1C15.5 17.2 13.9 18.6 11.9 18.6C9.9 18.6 8.4 17.3 8.4 15.6C8.4 13.8 10 12.9 11.9 11.9C13.7 10.9 15.4 9.7 15.4 7.8Z" stroke="#ffffff" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const loopMotifSvg = `<svg class="path-motif" viewBox="0 0 200 200" fill="none" aria-hidden="true">
  <path d="M138 56C138 35 121 22 100 22C79 22 63 35 63 54C63 76 84 87 101 98C121 110 140 122 140 147C140 171 122 186 99 186C76 186 59 171 59 150C59 128 77 117 99 105C120 93 138 79 138 56Z" stroke="currentColor" stroke-width="1.25"/>
  <path d="M156 56C156 26 132 8 100 8C68 8 45 26 45 54C45 84 73 99 95 112C119 126 158 138 158 147C158 180 132 198 99 198C66 198 41 180 41 150C41 120 67 106 93 92C120 77 156 85 156 56Z" stroke="currentColor" stroke-width="1" stroke-dasharray="3 4"/>
</svg>`;

const arrowDownRightSvg = `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <path d="M4.5 4.5L11.5 11.5M11.5 5.5V11.5H5.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

function masthead(nav: string) {
  return `<header class="site-header"><div class="shell masthead">
    <div class="brand-group">
      <a href="/account" class="brand">${brandMarkSvg}<span>EIGOS</span></a>
      <span class="brand-divider" aria-hidden="true"></span>
      <span class="brand-tagline">The Execution Network for AI Agents.</span>
    </div>
    ${nav}
  </div></header>`;
}

const inviteSteps = ['验证邮箱并登录', 'Waiting List · 等待审核', '连接自己的 Agent'] as const;
const openSteps = ['验证邮箱并登录', '连接自己的 Agent'] as const;
export type BetaStep = 1 | 2 | 3;

export function portalInterstitialPage(heading: string, body: string) {
  return `<!doctype html>
  <html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>EIGOS 账号</title><style>${interstitialStyles}</style></head><body>
  ${masthead('')}
  <main class="shell interstitial-main">
    <section class="interstitial-card"><h1>${heading}</h1>${body}</section>
  </main></body></html>`;
}

export function betaAccountPage(heading: string, content: string, step: BetaStep, guide: string, footer: string,
  mode: 'invite' | 'open' = 'invite') {
  const steps = mode === 'open' ? openSteps : inviteSteps;
  const activeStep = mode === 'open' && step === 3 ? 2 : step;
  const pathHeading = mode === 'open' ? '接入流程' : '内测流程';
  const timeline = steps.map((label, index) => {
    const state = index + 1 === activeStep
      ? ' aria-current="step"'
      : index + 1 < activeStep
        ? ' data-step-state="done"'
        : '';
    return `<li${state}><span class="step-number" aria-hidden="true">0${index + 1}</span><span class="step-label">${label}</span></li>`;
  }).join('');
  const nav = guide
    ? `<nav aria-label="本页导航"><a href="#setup-heading">安装与提示词 ${arrowDownRightSvg}</a></nav>`
    : '';
  return `<!doctype html>
  <html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>EIGOS 账号</title><style>${styles}</style></head><body>
  ${masthead(nav)}
  <main class="shell">
    <section class="hero" aria-labelledby="account-heading">
      <div class="hero-main"><h1 id="account-heading">${heading}</h1>${content}</div>
      <aside class="path" aria-labelledby="path-heading">
        <div><h2 id="path-heading">${pathHeading}</h2><ol>${timeline}</ol></div>
        <p class="path-motto">Consider It Done.</p>
        ${loopMotifSvg}
      </aside>
    </section>
    ${guide}
    ${footer ? `<footer class="portal-footer"><span class="portal-footer-meta">EIGOS · Consider It Done.</span>${footer}</footer>` : ''}
  </main></body></html>`;
}

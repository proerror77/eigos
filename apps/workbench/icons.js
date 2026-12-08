const SVG_NS = 'http://www.w3.org/2000/svg';

const PATHS = {
  graph: '<circle cx="4" cy="8" r="2"/><circle cx="12.5" cy="4" r="1.75"/><circle cx="12.5" cy="12" r="1.75"/><path d="M5.9 7.2 10.8 4.8M5.9 8.8l4.9 2.4"/>',
  objects: '<rect x="2.2" y="2.5" width="11.6" height="11" rx="1.6"/><path d="M2.2 6h11.6M6.2 6v7.5"/>',
  processes: '<path d="M2 8h2.6l1.7-3.8 2.4 7.6 1.8-3.8H14"/>',
  model: '<path d="M8 2.2 13.4 5.2v5.6L8 13.8 2.6 10.8V5.2L8 2.2Z"/><path d="M2.6 5.2 8 8.2l5.4-3M8 8.2v5.6"/>',
  scenarios: '<circle cx="4.2" cy="4" r="1.6"/><circle cx="4.2" cy="12" r="1.6"/><circle cx="11.8" cy="10.5" r="1.6"/><path d="M4.2 5.6v4.8M4.2 6.8c0 2.5 2.5 3.7 6 3.7"/>',
  rules: '<path d="M3 4.2h10M3 8h6.5M3 11.8h4.5"/><circle cx="11.8" cy="10.5" r="2.2"/>',
  functionInvocations: '<path d="M5.5 4.2 2.4 8l3.1 3.8M10.5 4.2 13.6 8l-3.1 3.8M8.8 3.2 7.2 12.8"/>',
  published: '<path d="M4.5 3.2 12.5 8l-8 4.8V3.2Z"/>',
  schedule: '<rect x="2.2" y="3.2" width="11.6" height="10.4" rx="1.6"/><path d="M5.2 1.8v2.6M10.8 1.8v2.6M2.2 6.6h11.6M5 9.6h3.5"/>',
  map: '<path d="M2.4 4.2 6 2.8l4 1.4 3.6-1.4v9l-3.6 1.4-4-1.4-3.6 1.4v-9Z"/><path d="M6 2.8v9M10 4.2v9"/>',
  geometry: '<path d="M8 2.2 13.4 5.3v5.4L8 13.8 2.6 10.7V5.3L8 2.2Z"/><path d="M8 2.2v11.6M2.6 5.3 13.4 10.7"/>',
  stream: '<path d="M2.5 11.5a5.5 5.5 0 0 1 11 0"/><path d="M5 11.5a3 3 0 0 1 6 0"/><circle cx="8" cy="11.5" r="1.1" fill="currentColor" stroke="none"/>',
  inspect: '<rect x="2.2" y="2.6" width="11.6" height="10.8" rx="1.6"/><path d="M9.6 2.6v10.8"/>',
  refresh: '<path d="M13 8a5 5 0 1 1-1.4-3.5M13 2.8v2.7h-2.7"/>',
  zoomIn: '<circle cx="7.2" cy="7.2" r="4.5"/><path d="M10.6 10.6 13.5 13.5M7.2 5.2v4M5.2 7.2h4"/>',
  zoomOut: '<circle cx="7.2" cy="7.2" r="4.5"/><path d="M10.6 10.6 13.5 13.5M5.2 7.2h4"/>',
  fit: '<path d="M2.5 5.5v-3h3M13.5 5.5v-3h-3M2.5 10.5v3h3M13.5 10.5v3h-3"/>',
  pulse: '<path d="M1.8 8h3l1.7-4.4 2.6 8.8 1.9-4.4h3.2"/>',
  arrowRight: '<path d="M3.2 8h9.4M9.2 4.6 12.6 8l-3.4 3.4"/>',
  layers: '<path d="M8 2.5 13.5 5.5 8 8.5 2.5 5.5 8 2.5Z"/><path d="M2.5 8.5 8 11.5l5.5-3M2.5 11.2 8 14l5.5-2.8"/>',
  search: '<circle cx="7.2" cy="7.2" r="4.4"/><path d="M10.5 10.5 13.5 13.5"/>',
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
  menu: '<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/>',
  globe: '<circle cx="8" cy="8" r="5.6"/><path d="M2.6 8h10.8M8 2.4c1.6 1.6 2.4 3.5 2.4 5.6S9.6 12 8 13.6C6.4 12 5.6 10.1 5.6 8S6.4 4 8 2.4Z"/>',
  mesh: '<circle cx="4" cy="4.2" r="1.6"/><circle cx="12" cy="4.2" r="1.6"/><circle cx="8" cy="11.8" r="1.6"/><path d="M5.6 4.2h4.8M4.8 5.6l2.4 4.8M11.2 5.6l-2.4 4.8"/>',
  edit: '<path d="M9.8 3.2 12.8 6.2 6.2 12.8H3.2V9.8l6.6-6.6Z"/>',
  route: '<circle cx="3.8" cy="11.8" r="1.7"/><circle cx="12.2" cy="4.2" r="1.7"/><path d="M5.3 10.6c2.5-2 2.9-3.4 5.4-5.2"/>',
  cube: '<path d="M8 2.2 13.4 5.2v5.6L8 13.8 2.6 10.8V5.2L8 2.2Z"/><path d="M2.6 5.2 8 8.2l5.4-3M8 8.2v5.6"/>',
  overview: '<rect x="2.2" y="2.4" width="5" height="5" rx="1.2"/><rect x="8.8" y="2.4" width="5" height="5" rx="1.2"/><rect x="2.2" y="9" width="11.6" height="4.6" rx="1.2"/>',
  solutionViews: '<rect x="2.2" y="2.4" width="4.8" height="4.8" rx="1"/><rect x="9" y="2.4" width="4.8" height="4.8" rx="1"/><rect x="2.2" y="9" width="4.8" height="4.6" rx="1"/><rect x="9" y="9" width="4.8" height="4.6" rx="1"/>',
  sqlStudio: '<ellipse cx="8" cy="4" rx="5.2" ry="1.8"/><path d="M2.8 4v8c0 1 2.3 1.8 5.2 1.8s5.2-.8 5.2-1.8V4M2.8 8c0 1 2.3 1.8 5.2 1.8s5.2-.8 5.2-1.8"/>',
  organizations: '<circle cx="6" cy="5.5" r="2.2"/><path d="M2.2 13c0-2 1.7-3.4 3.8-3.4s3.8 1.4 3.8 3.4"/><circle cx="11.4" cy="6.2" r="1.7"/><path d="M10.4 9.9c1.9.3 3.4 1.4 3.4 3.1"/>',
  pipelines: '<circle cx="3.2" cy="8" r="1.5"/><circle cx="8" cy="4.2" r="1.5"/><circle cx="8" cy="11.8" r="1.5"/><circle cx="12.8" cy="8" r="1.5"/><path d="M4.5 7 6.8 5.1M4.5 9l2.3 1.9M9.2 5.1 11.5 7M9.2 10.9 11.5 9"/>',
  governanceBundles: '<path d="M8 2.1 13 4.2v3.7c0 3-2.1 5.2-5 6-2.9-.8-5-3-5-6V4.2L8 2.1Z"/><path d="M5.6 8.1 7.2 9.7 10.6 6.3"/>',
  chevronRight: '<path d="M6 3.5 10.5 8 6 12.5"/>',
  chevronDown: '<path d="M3.5 6 8 10.5 12.5 6"/>',
  plus: '<path d="M8 3.2v9.6M3.2 8h9.6"/>',
};

export function icon(name, size = 15, className = 'wb-icon') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', className);
  svg.innerHTML = PATHS[name] ?? PATHS.objects;
  return svg;
}

/** Exploratory EIGOS continuous-loop S/8/infinity mark per docs/brand-brief.md. */
export function brandMark() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 28 28');
  svg.setAttribute('width', '24');
  svg.setAttribute('height', '24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'wb-brand-mark');
  svg.innerHTML =
    '<rect x="1" y="1" width="26" height="26" rx="7" stroke="currentColor" stroke-opacity="0.24" stroke-width="1.25"/>' +
    '<path d="M18.4 9.1c-.4-2.1-2.2-3.4-4.5-3.4-2.5 0-4.3 1.4-4.3 3.5 0 2.3 2 3.3 4.6 4.4 2.7 1.1 4.6 2.2 4.6 4.6 0 2.4-2 4.1-4.8 4.1-2.6 0-4.5-1.4-4.9-3.6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' +
    '<path d="M9.7 18.6c.4-2.1 2.2-3.2 4.5-4.3 2.2-1 4-2.1 4.2-4.2" stroke="currentColor" stroke-opacity="0.45" stroke-width="1.35" stroke-linecap="round"/>';
  return svg;
}

export function statusGlyph(tone = 'info', kind = 'dot') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', `wb-glyph tone-${tone}`);
  if (kind === 'ring') {
    svg.innerHTML = '<circle cx="6" cy="6" r="3.5" fill="none" stroke="currentColor" stroke-width="1.75"/>';
  } else if (kind === 'check') {
    svg.innerHTML =
      '<circle cx="6" cy="6" r="4.8" fill="currentColor" fill-opacity="0.14"/>' +
      '<path d="M3.7 6.1 5.3 7.7 8.4 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>';
  } else if (kind === 'alert') {
    svg.innerHTML =
      '<path d="M6 1.8 10.6 9.8H1.4L6 1.8Z" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/>' +
      '<path d="M6 5v2.2M6 8.4v.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>';
  } else {
    svg.innerHTML = '<circle cx="6" cy="6" r="3.6" fill="currentColor"/>';
  }
  return svg;
}

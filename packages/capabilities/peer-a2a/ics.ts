import type { DinnerProposal } from './types.js';

export interface BuildDinnerIcsInput {
  sessionId: string;
  title: string;
  proposal: DinnerProposal;
  participantLabels: readonly string[];
  generatedAt?: Date;
}

/** Formats an ISO timestamp or Date as RFC 5545 UTC `YYYYMMDDTHHMMSSZ`. */
export function formatIcsUtc(dateInput: string | Date): string {
  const date = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid timestamp for ICS formatting: ${String(dateInput)}`);
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    String(date.getUTCFullYear()).padStart(4, '0') +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    'T' +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z'
  );
}

/** Escapes text values per RFC 5545 Section 3.3.11 (TEXT). */
export function escapeIcsText(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

/**
 * Folds a single ICS content line so no physical line exceeds 75 UTF-8 octets
 * (RFC 5545 Section 3.1), without splitting multibyte UTF-8 code points.
 */
export function foldIcsLine(line: string, maxOctets = 75): string {
  if (Buffer.byteLength(line, 'utf8') <= maxOctets) return line;
  const segments: string[] = [];
  let current = '';
  let currentBytes = 0;
  let limit = maxOctets;

  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + chBytes > limit && current.length > 0) {
      segments.push(current);
      current = ' ' + ch;
      currentBytes = 1 + chBytes;
      limit = maxOctets;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) segments.push(current);
  return segments.join('\r\n');
}

/**
 * Generates a pure, deterministic RFC 5545 `.ics` VCALENDAR artifact for a confirmed dinner session.
 * Never embeds emails, phone numbers, raw tokens, or private participant calendar titles.
 */
export function buildDinnerIcs(input: BuildDinnerIcsInput): string {
  const dtStamp = formatIcsUtc(input.generatedAt ?? new Date());
  const dtStart = formatIcsUtc(input.proposal.start);
  const dtEnd = formatIcsUtc(input.proposal.end);
  const uid = `${input.sessionId}@eigos.mandonothing.com`;

  const summary = `${input.title} — ${input.proposal.venue.name}`;
  const locationParts = [
    input.proposal.venue.name,
    input.proposal.venue.address,
    input.proposal.venue.district,
    input.proposal.venue.city,
  ].filter((part): part is string => Boolean(part && part.trim()));
  const dedupedLocation = locationParts.filter(
    (part, index) => locationParts.findIndex((p) => p.toLowerCase() === part.toLowerCase()) === index,
  );
  const location = dedupedLocation.join(', ');

  const descriptionLines = [
    `Terms Digest: ${input.proposal.termsDigest}`,
    `Venue: ${input.proposal.venue.name}`,
    `Estimated Cost: ${(input.proposal.estimatedPerPersonMinor / 100).toFixed(2)} ${input.proposal.currency} / person`,
    `Participants (${input.participantLabels.length}): ${input.participantLabels.join(', ')}`,
    ...(input.proposal.matchedCuisines.length > 0
      ? [`Matched Cuisines: ${input.proposal.matchedCuisines.join(', ')}`]
      : []),
    ...(input.proposal.respectedExclusions.length > 0
      ? [`Respected Exclusions: ${input.proposal.respectedExclusions.join(', ')}`]
      : []),
    'Coordinated via EIGOS Peer A2A (zero external calendar writes).',
  ];

  const rawLines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//EIGOS//Peer Coordination 1.0//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${escapeIcsText(uid)}`,
    `DTSTAMP:${dtStamp}`,
    `DTSTART:${dtStart}`,
    `DTEND:${dtEnd}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    `LOCATION:${escapeIcsText(location)}`,
    `DESCRIPTION:${escapeIcsText(descriptionLines.join('\n'))}`,
    'STATUS:CONFIRMED',
    'TRANSP:OPAQUE',
    'END:VEVENT',
    'END:VCALENDAR',
  ];

  return rawLines.map((line) => foldIcsLine(line)).join('\r\n') + '\r\n';
}

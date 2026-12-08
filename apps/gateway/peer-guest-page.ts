import type {
  ApproxArea,
  DietaryPrefs,
  DinnerProposal,
  FreeWindow,
  GuestCoordinationView,
  ParticipantRole,
  ParticipantStatus,
  SubmitGuestCoordinationResponseInput,
} from '../../packages/capabilities/peer-a2a/index.js';
import { brandMarkSvg, sharedTokens } from './beta-account-page.js';

export const guestCspPolicy =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export const guestStatuses = {
  responded: '已保存你的空闲时间与饮食偏好。 / Availability and preferences saved.',
  declined: '已记录你本次暂不参加，感谢回复。 / Recorded that you cannot attend this time.',
  respond_invalid:
    '提交的时间或偏好无效，请至少选择一个有效空闲时段（结束时间需晚于开始时间）后重试。 / Invalid availability or preference input — please provide at least one valid free time window.',
  confirmed:
    '已记录你的确认！所有参与者确认同一方案后将自动锁定并生成日历文件。 / Confirmation recorded! Once everyone confirms the same option, the plan locks automatically.',
  terms_mismatch:
    '所选方案指纹不匹配或候选方案已更新，请核对最新方案后重新确认。 / Proposal termsDigest did not match or options changed — please review the latest options and confirm again.',
  session_locked: '该聚餐协调已锁定或不再接受修改。 / This coordination session is already locked.',
  origin: '安全校验失败，请回到本邀请页重新提交。 / Cross-origin submission rejected; please resubmit from this page.',
} as const;

export type GuestStatusKey = keyof typeof guestStatuses;

const warningStatuses: ReadonlySet<GuestStatusKey> = new Set([
  'respond_invalid',
  'terms_mismatch',
  'session_locked',
  'origin',
]);

/** Escapes text for HTML element content and double-quoted attributes. */
export function escapeHtml(text: string): string {
  return text.replace(/[&"'<>]/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** Accepts only HTTPS external links to prevent javascript:/data: injection. */
export function safeHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

export function formatMinorCurrency(minor: number, currency: string): string {
  const major = minor / 100;
  const formatted = Number.isInteger(major) ? String(major) : major.toFixed(2);
  const symbol = currency.toUpperCase() === 'CNY' ? '¥' : currency.toUpperCase() === 'USD' ? '$' : `${currency.toUpperCase()} `;
  return `${symbol}${formatted}`;
}

export function formatWindowRange(window: { start: string; end: string; timeZone?: string }): string {
  const tz = window.timeZone || 'UTC';
  try {
    const startDate = new Date(window.start);
    const endDate = new Date(window.end);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      return `${window.start} – ${window.end}`;
    }
    const dateFmt = new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
    });
    const timeFmt = new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const startDay = dateFmt.format(startDate);
    const endDay = dateFmt.format(endDate);
    if (startDay === endDay) {
      return `${startDay} ${timeFmt.format(startDate)}–${timeFmt.format(endDate)} (${tz})`;
    }
    return `${startDay} ${timeFmt.format(startDate)} – ${endDay} ${timeFmt.format(endDate)} (${tz})`;
  } catch {
    return `${window.start} – ${window.end} (${tz})`;
  }
}

function statusLabel(status: GuestCoordinationView['status']): { text: string; tone: 'cobalt' | 'emerald' | 'neutral' } {
  switch (status) {
    case 'collecting':
      return { text: '收集时间与偏好中 · Collecting', tone: 'cobalt' };
    case 'proposed':
      return { text: '候选方案待确认 · Proposals Ready', tone: 'cobalt' };
    case 'confirmed':
      return { text: '已锁定最终方案 · Confirmed', tone: 'emerald' };
    case 'canceled':
      return { text: '已取消 · Canceled', tone: 'neutral' };
    case 'expired':
      return { text: '已过期 · Expired', tone: 'neutral' };
  }
}

function participantRoleLabel(role: ParticipantRole): string {
  switch (role) {
    case 'host':
      return '发起人 / Host';
    case 'peer':
      return 'EIGOS 好友 / Peer';
    case 'guest':
      return '外部访客 / Guest';
  }
}

function participantStatusLabel(status: ParticipantStatus): string {
  switch (status) {
    case 'invited':
      return '待回复 / Invited';
    case 'responded':
      return '已提交 / Responded';
    case 'confirmed':
      return '已确认 / Confirmed';
    case 'declined':
      return '暂不参加 / Declined';
  }
}

function splitTagList(raw: unknown, maxItems: number, maxLen = 40): string[] {
  if (typeof raw !== 'string') return [];
  const items = raw
    .split(/[,，、;\n]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && item.length <= maxLen);
  return [...new Set(items)].slice(0, maxItems);
}

function normalizeTimeWithSeconds(raw: string): string {
  return raw.length === 5 ? `${raw}:00` : raw;
}

const isoDatePattern = /^\d{4}-\d{2}-\d{2}$/;
const isoTimePattern = /^\d{2}:\d{2}(?::\d{2})?$/;
const tzOffsetPattern = /^(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Parses URL-encoded HTML form input from `POST /c/:token/respond` into a strict
 * `SubmitGuestCoordinationResponseInput` payload conforming to `PeerA2AService`.
 */
export function parseGuestResponseForm(
  body: Record<string, unknown>,
  fallbackCity?: string,
): SubmitGuestCoordinationResponseInput | null {
  const rawStatus = typeof body.status === 'string' ? body.status.trim() : 'responded';
  const status: 'responded' | 'declined' = rawStatus === 'declined' ? 'declined' : 'responded';

  if (status === 'declined') {
    return { status: 'declined' };
  }

  const freeWindows: FreeWindow[] = [];
  const seen = new Set<string>();

  const pushWindow = (start: string, end: string, timeZone?: string) => {
    const key = `${start}|${end}`;
    if (seen.has(key)) return;
    seen.add(key);
    freeWindows.push({
      start,
      end,
      ...(timeZone && timeZone.trim() ? { timeZone: timeZone.trim().slice(0, 64) } : {}),
    });
  };

  const rawCandidates = body.candidateWindow;
  const candidateValues = Array.isArray(rawCandidates)
    ? rawCandidates.filter((v): v is string => typeof v === 'string')
    : typeof rawCandidates === 'string'
      ? [rawCandidates]
      : [];

  for (const raw of candidateValues) {
    const parts = raw.split('|');
    if (parts.length < 2) return null;
    const start = parts[0]!.trim();
    const end = parts[1]!.trim();
    const tz = parts[2]?.trim();
    if (!start || !end) return null;
    pushWindow(start, end, tz);
  }

  const customDate = typeof body.customDate === 'string' ? body.customDate.trim() : '';
  const customStartTime = typeof body.customStartTime === 'string' ? body.customStartTime.trim() : '';
  const customEndTime = typeof body.customEndTime === 'string' ? body.customEndTime.trim() : '';
  const tzOffset = typeof body.tzOffset === 'string' && body.tzOffset.trim() ? body.tzOffset.trim() : '+08:00';
  const timeZone = typeof body.timeZone === 'string' && body.timeZone.trim() ? body.timeZone.trim() : 'Asia/Shanghai';

  if (customDate || customStartTime || customEndTime) {
    if (
      !isoDatePattern.test(customDate) ||
      !isoTimePattern.test(customStartTime) ||
      !isoTimePattern.test(customEndTime) ||
      !tzOffsetPattern.test(tzOffset)
    ) {
      return null;
    }
    const startIso = `${customDate}T${normalizeTimeWithSeconds(customStartTime)}${tzOffset}`;
    const endIso = `${customDate}T${normalizeTimeWithSeconds(customEndTime)}${tzOffset}`;
    if (Number.isNaN(Date.parse(startIso)) || Number.isNaN(Date.parse(endIso)) || Date.parse(endIso) <= Date.parse(startIso)) {
      return null;
    }
    pushWindow(startIso, endIso, timeZone);
  }

  if (freeWindows.length === 0) {
    return null;
  }

  const preferredCuisines = splitTagList(body.preferredCuisines, 12);
  const allergies = splitTagList(body.allergies, 20);
  const exclusions = splitTagList(body.exclusions, 20);
  const notes = typeof body.notes === 'string' ? body.notes.trim() : '';

  let maxBudgetMinor: number | undefined;
  const rawBudgetMinor = typeof body.maxBudgetMinor === 'string' ? body.maxBudgetMinor.trim() : '';
  const rawBudgetMajor = typeof body.maxBudget === 'string' ? body.maxBudget.trim() : '';
  if (rawBudgetMinor !== '') {
    const parsed = Number(rawBudgetMinor);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 10_000_000) return null;
    maxBudgetMinor = parsed;
  } else if (rawBudgetMajor !== '') {
    const parsed = Number(rawBudgetMajor);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    const minor = Math.round(parsed * 100);
    if (minor < 0 || minor > 10_000_000) return null;
    maxBudgetMinor = minor;
  }

  const dietaryPrefs: DietaryPrefs = {
    ...(preferredCuisines.length > 0 ? { preferredCuisines } : {}),
    ...(allergies.length > 0 ? { allergies } : {}),
    ...(exclusions.length > 0 ? { exclusions } : {}),
    ...(maxBudgetMinor !== undefined ? { maxBudgetMinor } : {}),
    ...(notes ? { notes: notes.slice(0, 240) } : {}),
  };
  const hasDietary = Object.keys(dietaryPrefs).length > 0;

  const areaCity =
    typeof body.areaCity === 'string' && body.areaCity.trim()
      ? body.areaCity.trim().slice(0, 80)
      : (fallbackCity ?? '').trim().slice(0, 80);
  const areaDistrict = typeof body.areaDistrict === 'string' ? body.areaDistrict.trim().slice(0, 80) : '';
  const approxArea: ApproxArea | undefined =
    areaCity && (areaDistrict || (typeof body.areaCity === 'string' && body.areaCity.trim()))
      ? {
          city: areaCity,
          ...(areaDistrict ? { district: areaDistrict } : {}),
        }
      : undefined;

  return {
    status: 'responded',
    freeWindows,
    ...(hasDietary ? { dietaryPrefs } : {}),
    ...(approxArea ? { approxArea } : {}),
  };
}

const guestStyles = `
  ${sharedTokens}
  main { padding-block: clamp(1.25rem, 4vw, 2.5rem) 3.5rem; }
  .guest-shell { width: min(100% - 1.5rem, 48rem); margin-inline: auto; display: grid; gap: 1.15rem; }
  .guest-hero {
    padding: clamp(1.35rem, 3.6vw, 2rem);
    border: 1px solid var(--obsidian-line);
    border-radius: var(--radius-lg);
    background: var(--obsidian);
    color: var(--ink-on-dark);
    display: grid;
    gap: 0.75rem;
  }
  .guest-hero h1 {
    font-size: clamp(1.4rem, 3.2vw, 1.95rem);
    font-weight: 720;
    line-height: 1.22;
    letter-spacing: -0.025em;
  }
  .guest-hero p { color: var(--ink-on-dark-muted); font-size: 0.92rem; }
  .guest-meta-row { display: flex; flex-wrap: wrap; gap: 0.45rem 0.65rem; align-items: center; }
  .pill {
    display: inline-flex;
    align-items: center;
    padding: 0.18rem 0.6rem;
    border-radius: 999px;
    border: 1px solid var(--obsidian-line-strong);
    background: var(--obsidian-panel);
    color: var(--ink-on-dark);
    font-size: 0.78rem;
    font-weight: 600;
  }
  .pill[data-tone="emerald"] {
    border-color: var(--emerald-dark-line);
    background: var(--emerald-dark-bg);
    color: var(--emerald-dark-ink);
  }
  .pill[data-tone="cobalt"] {
    border-color: var(--cobalt-dark-line);
    background: var(--cobalt-dark-bg);
    color: var(--cobalt-dark-ink);
  }
  .guest-card {
    padding: clamp(1.15rem, 3vw, 1.65rem);
    border: 1px solid var(--line);
    border-radius: var(--radius-lg);
    background: var(--surface);
    display: grid;
    gap: 0.85rem;
  }
  .guest-card h2 { font-size: 1.08rem; font-weight: 700; letter-spacing: -0.015em; }
  .guest-card h3 { font-size: 0.96rem; font-weight: 660; }
  .guest-card p { color: var(--ink-secondary); font-size: 0.91rem; }
  .guest-status {
    padding: 0.85rem 1rem;
    border-radius: var(--radius-md);
    border: 1px solid var(--cobalt-line);
    background: var(--cobalt-soft);
    color: var(--cobalt-ink);
    font-size: 0.9rem;
    font-weight: 550;
  }
  .guest-status[data-tone="warn"] {
    border-color: #f3b5b0;
    background: #fff3f2;
    color: #8f221d;
  }
  .guest-form { display: grid; gap: 1rem; }
  .guest-form label { display: block; font-weight: 620; font-size: 0.88rem; color: var(--ink); }
  .guest-form :is(input, textarea, select) { margin-top: 0.35rem; }
  .field-hint { display: block; margin-top: 0.3rem; font-weight: 450; font-size: 0.8rem; color: var(--ink-muted); }
  .field-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.85rem; }
  .field-grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0.75rem; }
  .custom-window-box {
    border: 1px solid var(--line);
    border-radius: var(--radius-md);
    padding: 0.9rem;
    margin: 0;
    display: grid;
    gap: 0.75rem;
  }
  .custom-window-box legend {
    font-weight: 640;
    font-size: 0.86rem;
    padding-inline: 0.35rem;
  }
  .window-list { display: grid; gap: 0.55rem; margin-top: 0.45rem; }
  .window-option {
    display: flex;
    align-items: flex-start;
    gap: 0.65rem;
    padding: 0.72rem 0.85rem;
    border: 1px solid var(--line);
    border-radius: var(--radius-md);
    background: var(--ground);
    font-weight: 550;
    cursor: pointer;
  }
  .window-option input[type="checkbox"] {
    width: 1.1rem;
    height: 1.1rem;
    margin: 0.2rem 0 0;
    flex: none;
  }
  .participants-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 0.45rem;
  }
  .participants-list li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.4rem 0.75rem;
    padding: 0.55rem 0.8rem;
    border-radius: var(--radius-sm);
    background: var(--ground);
    font-size: 0.86rem;
  }
  .proposal-list { display: grid; gap: 0.85rem; }
  .proposal-card {
    padding: 1rem 1.1rem;
    border: 1px solid var(--line);
    border-radius: var(--radius-md);
    background: var(--ground);
    display: grid;
    gap: 0.55rem;
  }
  .proposal-card[data-selected="true"] {
    border-color: var(--emerald);
    background: var(--emerald-soft);
  }
  .proposal-top {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.4rem 0.8rem;
  }
  .proposal-meta { font-size: 0.85rem; color: var(--ink-secondary); line-height: 1.55; }
  .handoff-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.85rem; }
  .handoff-box {
    padding: 0.9rem 1rem;
    border: 1px solid var(--line);
    border-radius: var(--radius-md);
    background: var(--ground);
    display: grid;
    gap: 0.45rem;
    align-content: start;
  }
  .actions { display: flex; flex-wrap: wrap; gap: 0.65rem; align-items: center; }
  .cta-card {
    padding: 1.15rem 1.35rem;
    border: 1px solid var(--line);
    border-radius: var(--radius-lg);
    background: var(--subtle);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.85rem 1rem;
  }
  .cta-card p { color: var(--ink-secondary); font-size: 0.88rem; max-width: 30rem; }
  @media (max-width: 38rem) {
    .field-grid, .field-grid-3, .handoff-grid { grid-template-columns: minmax(0, 1fr); }
  }
`;

function guestMasthead(): string {
  return `<header class="site-header"><div class="shell masthead">
    <div class="brand-group">
      <a href="/account" class="brand">${brandMarkSvg}<span>EIGOS</span></a>
      <span class="brand-divider" aria-hidden="true"></span>
      <span class="brand-tagline">The Execution Network for AI Agents.</span>
    </div>
    <nav aria-label="EIGOS"><a href="/account">EIGOS 账号 ↗</a></nav>
  </div></header>`;
}

export function renderGuestNotFoundPage(): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>邀请链接无效 · EIGOS</title><style>${guestStyles}</style></head><body>
${guestMasthead()}
<main class="guest-shell">
  <section class="guest-card">
    <h1>邀请链接无效或已失效</h1>
    <p>该聚餐协调链接不存在、已过期或已被发起人取消。请向发起人确认最新链接。</p>
    <p>This coordination link is invalid, expired, or no longer available. Please check with the host.</p>
    <div class="actions"><a class="button primary" href="/account">注册 EIGOS 拥有你自己的个人 Agent</a></div>
  </section>
</main></body></html>`;
}

function renderProposalCard(
  proposal: DinnerProposal,
  encodedToken: string,
  approvedDigest: string | null,
  locked: boolean,
): string {
  const isApprovedByMe = approvedDigest === proposal.termsDigest;
  const cuisinesText =
    proposal.venue.cuisines.length > 0 ? proposal.venue.cuisines.map(escapeHtml).join(' · ') : '综合 / General';
  const matchedText =
    proposal.matchedCuisines.length > 0
      ? `匹配口味：${proposal.matchedCuisines.map(escapeHtml).join('、')}`
      : '';
  const exclusionsText =
    proposal.respectedExclusions.length > 0
      ? `已避开忌口/过敏原：${proposal.respectedExclusions.map(escapeHtml).join('、')}`
      : '';
  const commuteText =
    proposal.commuteSummary.averageKm !== undefined
      ? `平均距离约 ${proposal.commuteSummary.averageKm} km${proposal.commuteSummary.maxKm !== undefined ? `（最远 ${proposal.commuteSummary.maxKm} km）` : ''}`
      : '';
  const missingText =
    proposal.missingParticipants.length > 0
      ? `暂无法出席：${proposal.missingParticipants.map(escapeHtml).join('、')}`
      : '全员可出席 / All active participants available';

  const confirmControl = locked
    ? ''
    : `<form method="post" action="/c/${encodedToken}/confirm">
        <input type="hidden" name="termsDigest" value="${escapeHtml(proposal.termsDigest)}">
        <button type="submit" class="${isApprovedByMe ? '' : 'primary'}">${
          isApprovedByMe
            ? `已确认方案 #${proposal.proposalIndex}（点击可再次确认）`
            : `确认方案 #${proposal.proposalIndex} · Confirm Option #${proposal.proposalIndex}`
        }</button>
      </form>`;

  return `<article class="proposal-card" data-selected="${isApprovedByMe ? 'true' : 'false'}">
    <div class="proposal-top">
      <h3>方案 #${proposal.proposalIndex} · ${escapeHtml(proposal.venue.name)}</h3>
      <span><strong>${escapeHtml(formatMinorCurrency(proposal.estimatedPerPersonMinor, proposal.currency))}</strong> / 人</span>
    </div>
    <div class="proposal-meta">
      <div><strong>时间 / Time：</strong>${escapeHtml(formatWindowRange({ start: proposal.start, end: proposal.end, timeZone: proposal.timeZone }))}</div>
      <div><strong>地点 / Area：</strong>${escapeHtml(proposal.venue.city)}${proposal.venue.district ? ` · ${escapeHtml(proposal.venue.district)}` : ''}${proposal.venue.address ? ` · ${escapeHtml(proposal.venue.address)}` : ''}</div>
      <div><strong>菜系 / Cuisines：</strong>${cuisinesText}${proposal.venue.rating !== undefined ? ` · 评分 ${proposal.venue.rating.toFixed(1)}` : ''}</div>
      <div><strong>出席 / Attendance：</strong>${proposal.attendanceCount} / ${proposal.totalParticipants} 人（${missingText}）</div>
      ${matchedText ? `<div>${matchedText}</div>` : ''}
      ${exclusionsText ? `<div>${exclusionsText}</div>` : ''}
      ${commuteText ? `<div><strong>通勤估算 / Commute：</strong>${escapeHtml(commuteText)}</div>` : ''}
    </div>
    ${confirmControl}
  </article>`;
}

export function renderGuestCoordinationPage(
  token: string,
  view: GuestCoordinationView,
  statusKey?: GuestStatusKey,
): string {
  const encodedToken = encodeURIComponent(token);
  const host = view.participantSummary.find((p) => p.role === 'host');
  const organizerLabel = host ? host.displayLabel : 'EIGOS Host';
  const badge = statusLabel(view.status);

  const budgetSummary =
    view.budgetMinorMin !== null || view.budgetMinorMax !== null
      ? [
          view.budgetMinorMin !== null ? formatMinorCurrency(view.budgetMinorMin, view.currency) : null,
          view.budgetMinorMax !== null ? formatMinorCurrency(view.budgetMinorMax, view.currency) : null,
        ]
          .filter(Boolean)
          .join(' – ')
      : null;

  const statusBanner = statusKey
    ? `<p role="status" class="guest-status"${warningStatuses.has(statusKey) ? ' data-tone="warn"' : ''}>${escapeHtml(guestStatuses[statusKey])}</p>`
    : '';

  const confirmedProposal =
    view.status === 'confirmed'
      ? (view.proposals.find((p) => p.termsDigest === view.confirmedTermsDigest) ??
        view.proposals.find((p) => p.proposalIndex === view.confirmedProposalIndex) ??
        null)
      : null;

  const confirmedSection =
    view.status === 'confirmed'
      ? (() => {
          const bookingHref = safeHttpsUrl(view.restaurantHandoff?.bookingUrl);
          const restaurantBox = view.restaurantHandoff
            ? `<div class="handoff-box">
                <h3>餐厅预订交接 · Restaurant Handoff</h3>
                <div class="proposal-meta">
                  <div><strong>${escapeHtml(view.restaurantHandoff.venueName)}</strong></div>
                  <div>${escapeHtml(view.restaurantHandoff.city)}${view.restaurantHandoff.district ? ` · ${escapeHtml(view.restaurantHandoff.district)}` : ''}${view.restaurantHandoff.address ? ` · ${escapeHtml(view.restaurantHandoff.address)}` : ''}</div>
                  <div>日期时间：${escapeHtml(view.restaurantHandoff.date)} ${escapeHtml(view.restaurantHandoff.time)}–${escapeHtml(view.restaurantHandoff.endTime)} (${escapeHtml(view.restaurantHandoff.timeZone)})</div>
                  <div>人数：${view.restaurantHandoff.partySize} 人 · 预估人均 ${escapeHtml(formatMinorCurrency(view.restaurantHandoff.estimatedPerPersonMinor, view.restaurantHandoff.currency))}</div>
                </div>
                ${
                  bookingHref
                    ? `<div class="actions"><a class="button" href="${escapeHtml(bookingHref)}" target="_blank" rel="noopener noreferrer">前往餐厅预订 / Book Restaurant ↗</a></div>`
                    : `<p class="field-hint">可使用 EIGOS 餐饮能力或地图应用完成订座。</p>`
                }
              </div>`
            : '';
          const rideBox = view.myRideHandoff
            ? `<div class="handoff-box">
                <h3>出行叫车交接 · DiDi Ride Handoff</h3>
                <div class="proposal-meta">
                  <div>目的地：<strong>${escapeHtml(view.myRideHandoff.destinationName)}</strong>（${escapeHtml(view.myRideHandoff.destinationCity)}${view.myRideHandoff.destinationAddress ? ` · ${escapeHtml(view.myRideHandoff.destinationAddress)}` : ''}）</div>
                  ${view.myRideHandoff.originApproxCity ? `<div>出发区域：${escapeHtml(view.myRideHandoff.originApproxCity)}${view.myRideHandoff.originApproxDistrict ? ` · ${escapeHtml(view.myRideHandoff.originApproxDistrict)}` : ''}</div>` : ''}
                  <div>预计到达：${escapeHtml(view.myRideHandoff.targetArrivalIso)}</div>
                  <div>建议叫车窗口：${escapeHtml(view.myRideHandoff.suggestedBookingWindowStartIso)} 起</div>
                </div>
                <div class="actions"><a class="button" href="/account#didi-connection">在 EIGOS 绑定滴滴一键叫车 ↗</a></div>
              </div>`
            : '';
          return `<section class="guest-card" aria-labelledby="confirmed-heading">
            <h2 id="confirmed-heading">已锁定最终方案 · Confirmed Plan</h2>
            ${confirmedProposal ? renderProposalCard(confirmedProposal, encodedToken, view.guest.approvedTermsDigest, true) : ''}
            <div class="actions">
              ${view.icsContent ? `<a class="button primary" href="/c/${encodedToken}/ics">下载日历文件 (.ics) · Download Calendar</a>` : ''}
            </div>
            ${restaurantBox || rideBox ? `<div class="handoff-grid">${restaurantBox}${rideBox}</div>` : ''}
          </section>`;
        })()
      : '';

  const proposalsSection =
    view.status === 'proposed' && view.proposals.length > 0
      ? `<section class="guest-card" aria-labelledby="proposals-heading">
          <h2 id="proposals-heading">候选方案（Top ${view.proposals.length}）· Candidate Proposals</h2>
          <p>请选择并确认你认可的聚餐方案。只有全员确认同一方案指纹后，最终计划才会锁定。</p>
          <div class="proposal-list">
            ${view.proposals.map((p) => renderProposalCard(p, encodedToken, view.guest.approvedTermsDigest, false)).join('')}
          </div>
        </section>`
      : '';

  const selectedWindowKeys = new Set((view.guest.freeWindows ?? []).map((w) => `${w.start}|${w.end}`));
  const precheckFirst = selectedWindowKeys.size === 0 && view.candidateWindows.length === 1;

  const responseFormSection =
    view.status === 'collecting' || view.status === 'proposed'
      ? `<section class="guest-card" aria-labelledby="respond-heading">
          <h2 id="respond-heading">填写你的空闲时间与偏好 · Share Your Availability</h2>
          <p>无需注册即可在 30 秒内完成回复。我们只收集你勾选的空闲时段、饮食偏好与粗略出发城区，绝不访问你的私人日历或精确住址。</p>
          <form class="guest-form" method="post" action="/c/${encodedToken}/respond">
            <label>受邀称呼 / Your Name
              <input type="text" value="${escapeHtml(view.guest.displayLabel)}" readonly>
            </label>

            <div>
              <label>选择你能参加的候选时段 / Select Candidate Free Windows</label>
              <div class="window-list">
                ${view.candidateWindows
                  .map((w, idx) => {
                    const key = `${w.start}|${w.end}`;
                    const checked = selectedWindowKeys.has(key) || (precheckFirst && idx === 0);
                    const val = `${w.start}|${w.end}|${w.timeZone ?? ''}`;
                    return `<label class="window-option">
                      <input type="checkbox" name="candidateWindow" value="${escapeHtml(val)}"${checked ? ' checked' : ''}>
                      <span>${escapeHtml(formatWindowRange(w))}</span>
                    </label>`;
                  })
                  .join('')}
              </div>
            </div>

            <fieldset class="custom-window-box">
              <legend>或补充自定义空闲时段（可选）· Optional Custom Window</legend>
              <div class="field-grid-3">
                <label>日期 / Date
                  <input type="date" name="customDate">
                </label>
                <label>开始时间 / Start
                  <input type="time" name="customStartTime">
                </label>
                <label>结束时间 / End
                  <input type="time" name="customEndTime">
                </label>
              </div>
              <div class="field-grid">
                <label>时区偏移 / UTC Offset
                  <select name="tzOffset">
                    <option value="+08:00" selected>UTC+08:00 (Asia/Shanghai)</option>
                    <option value="+09:00">UTC+09:00 (Asia/Tokyo)</option>
                    <option value="+00:00">UTC+00:00 (UTC)</option>
                    <option value="-05:00">UTC-05:00 (America/New_York)</option>
                    <option value="-08:00">UTC-08:00 (America/Los_Angeles)</option>
                  </select>
                </label>
                <label>时区名称 / IANA TimeZone
                  <input type="text" name="timeZone" value="${escapeHtml(view.candidateWindows[0]?.timeZone ?? 'Asia/Shanghai')}" maxlength="64">
                </label>
              </div>
            </fieldset>

            <div class="field-grid">
              <label>偏好菜系 / Preferred Cuisines
                <input type="text" name="preferredCuisines" value="${escapeHtml((view.guest.dietaryPrefs?.preferredCuisines ?? []).join(', '))}" placeholder="例：粤菜, 日料 / Cantonese, Japanese" maxlength="200">
              </label>
              <label>人均预算上限（${escapeHtml(view.currency)}）/ Max Budget
                <input type="number" name="maxBudget" min="0" max="100000" step="1" value="${
                  view.guest.dietaryPrefs?.maxBudgetMinor !== undefined
                    ? escapeHtml(String(Math.round(view.guest.dietaryPrefs.maxBudgetMinor / 100)))
                    : ''
                }" placeholder="例：200">
              </label>
            </div>

            <div class="field-grid">
              <label>过敏原 / Allergies
                <input type="text" name="allergies" value="${escapeHtml((view.guest.dietaryPrefs?.allergies ?? []).join(', '))}" placeholder="例：花生, 坚果 / peanuts" maxlength="200">
              </label>
              <label>忌口排除 / Dietary Exclusions
                <input type="text" name="exclusions" value="${escapeHtml((view.guest.dietaryPrefs?.exclusions ?? []).join(', '))}" placeholder="例：香菜, 辛辣 / cilantro, spicy" maxlength="200">
              </label>
            </div>

            <div class="field-grid">
              <label>出发城市 / City
                <input type="text" name="areaCity" value="${escapeHtml(view.guest.approxArea?.city ?? view.city)}" maxlength="80">
              </label>
              <label>粗略出发城区（切勿填门牌号）/ Coarse District
                <input type="text" name="areaDistrict" value="${escapeHtml(view.guest.approxArea?.district ?? '')}" placeholder="例：静安区 / Jingan" maxlength="80">
                <span class="field-hint">仅用于估算居中餐厅位置，切勿填写精确住址。</span>
              </label>
            </div>

            <label>补充备注（可选）/ Notes
              <input type="text" name="notes" value="${escapeHtml(view.guest.dietaryPrefs?.notes ?? '')}" placeholder="例：尽量地铁可达" maxlength="240">
            </label>

            <div class="actions">
              <button type="submit" name="status" value="responded" class="primary">提交空闲时间与偏好 · Submit Availability</button>
              <button type="submit" name="status" value="declined">本次暂不参加 · Cannot Attend</button>
            </div>
          </form>
        </section>`
      : '';

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(view.title)} · EIGOS 聚餐协调</title><style>${guestStyles}</style></head><body>
${guestMasthead()}
<main class="guest-shell">
  <section class="guest-hero" aria-labelledby="guest-title">
    <div class="guest-meta-row">
      <span class="pill" data-tone="${badge.tone}">${escapeHtml(badge.text)}</span>
      <span class="pill">城市：${escapeHtml(view.city)}</span>
      <span class="pill">时长：${view.durationMinutes} 分钟</span>
      ${budgetSummary ? `<span class="pill">参考预算：${escapeHtml(budgetSummary)}</span>` : ''}
    </div>
    <h1 id="guest-title">${escapeHtml(view.title)}</h1>
    <p>由 <strong>${escapeHtml(organizerLabel)}</strong> 发起 · 你以 <strong>${escapeHtml(view.guest.displayLabel)}</strong> 身份受邀 · 仅展示协调必需摘要，不共享私人日历标题。</p>
  </section>

  ${statusBanner}
  ${confirmedSection}
  ${proposalsSection}
  ${responseFormSection}

  <section class="guest-card" aria-labelledby="participants-heading">
    <h2 id="participants-heading">参与进度 · Participants (${view.participantSummary.length})</h2>
    <ul class="participants-list">
      ${view.participantSummary
        .map(
          (p) => `<li>
            <span><strong>${escapeHtml(p.displayLabel)}</strong> · ${escapeHtml(participantRoleLabel(p.role))}</span>
            <span>${escapeHtml(participantStatusLabel(p.status))}</span>
          </li>`,
        )
        .join('')}
    </ul>
  </section>

  <aside class="cta-card" aria-label="EIGOS 介绍">
    <div>
      <strong>想让自己的 AI 助手自动协商时间、选餐厅并叫车？</strong>
      <p>开通 EIGOS 后，你的个人 Agent 可与好友安全互联，自动交换脱敏空闲时段并完成订座与出行交接。</p>
    </div>
    <a class="button" href="/account">注册 EIGOS 拥有你自己的个人 Agent ↗</a>
  </aside>
</main></body></html>`;
}

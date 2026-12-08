import { createHash } from 'node:crypto';
import express, { type Request, type RequestHandler, type Response } from 'express';
import { createRemoteJWKSet, errors, jwtVerify, SignJWT, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import type { Config } from '../../packages/core/config.js';
import { Conflict, digest, InvalidInput, NotFound, PermissionDenied } from '../../packages/core/identity.js';
import type { DidiAccountCredentials, DidiAccountCredentialStatus } from '../../packages/capabilities/didi/account-credentials.js';
import { didiMcpConsole, didiPATokenSchema } from '../../packages/capabilities/didi/pa-read.js';
import {
  confirmGuestCoordinationProposalInputSchema,
  peerDiscoverabilitySchema,
  type CoordinationSessionView,
  type PeerA2AService,
  type PeerConnectionAction,
  type PeerConnectionView,
  type PeerProfileView,
} from '../../packages/capabilities/peer-a2a/index.js';
import { Accounts, emailDigest, newAccountSecret, type Account } from '../../packages/runtime/accounts.js';
import type { Auth0Management } from './auth0-management.js';
import { betaAccountPage, portalInterstitialPage, type BetaStep } from './beta-account-page.js';
import {
  formatMinorCurrency,
  formatWindowRange,
  guestCspPolicy,
  guestStatuses,
  parseGuestResponseForm,
  renderGuestCoordinationPage,
  renderGuestNotFoundPage,
  safeHttpsUrl,
  type GuestStatusKey,
} from './peer-guest-page.js';
import { rateLimit } from './rate-limit.js';
import { seal, unseal } from './sealed-cookie.js';

export type AccountPortalPeerA2A = Pick<
  PeerA2AService,
  | 'getPeerProfile'
  | 'upsertPeerProfile'
  | 'createPeerInvite'
  | 'acceptPeerInvite'
  | 'requestPeerConnection'
  | 'respondPeerConnection'
  | 'listPeerConnections'
  | 'listPendingCoordinations'
  | 'getCoordinationSession'
  | 'readGuestCoordinationByToken'
  | 'submitGuestCoordinationResponse'
  | 'confirmGuestCoordinationProposal'
>;

/**
 * One sign-in of the portal. `link` is set on the login that verifies the original account for a login that Auth0 paused for
 * linking. Its `first` is the portal sign-in that Auth0 paused, when the browser still held it. A finished merge hands `first` back
 * with `expect`, the account it merged into, which is the only user that sign-in may come back as.
 */
export type LoginAttempt = {
  state: string; nonce: string; verifier: string; expect?: string;
  link?: { auth0State: string; subject: string; primary: string; first?: { state: string; nonce: string; verifier: string } };
};
export type LoginResult =
  | { kind: 'verified'; owner: string; email: string; subject: string }
  | { kind: 'unverified'; subject: string }
  | { kind: 'tenant_missing' };

const attemptFields = { state: z.string().min(1), nonce: z.string().min(1), verifier: z.string().min(1) };
const attemptSchema: z.ZodType<LoginAttempt> = z.strictObject({
  ...attemptFields,
  expect: z.string().min(1).optional(),
  link: z.strictObject({ auth0State: z.string().min(1), subject: z.string().min(1), primary: z.string().min(1),
    first: z.strictObject(attemptFields).optional() }).optional(),
});
// What the Auth0 Action sends to the link page and what the link cookie keeps. The length bounds keep the sealed cookies within
// the 4096 characters `unseal` reads: the longest ASCII values seal to 3842 characters (link cookie) and 3944 (the login cookie of
// a merge, with the paused sign-in inside it). The paused sign-in that a finished merge hands back, with its primary, is far shorter.
const linkText = z.string().min(1).max(256);
const linkClaims = z.object({ sub: linkText, primary: linkText, connection: linkText });
const linkQuery = z.object({ session_token: z.string().min(1).max(4096), state: z.string().min(1).max(2000) });
const linkSchema = z.strictObject({ auth0State: z.string().min(1).max(2000), subject: linkText, primary: linkText, connection: linkText });
const verifySchema = z.strictObject({ subject: z.string().min(1) });
const subjectSchema = z.strictObject({ owner: z.string().min(1), subject: z.string().min(1) });
const tokenSchema = z.strictObject({ owner: z.string().min(1), token: z.string().min(1) });
const peerInviteFlashSchema = z.strictObject({
  owner: z.string().min(1),
  inviteCode: z.string().min(1),
  inviteUrl: z.string().min(1),
  expiresAt: z.string().min(1),
});
type PeerInviteFlash = z.infer<typeof peerInviteFlashSchema>;
const ttl = 300_000;
const verifyTtl = 600_000;
const tokenTtl = 60_000;
const reauthTtl = 3_600_000;
const resumeSeconds = 300;
const sessionAge = 8 * 60 * 60 * 1000;
const sessionCookie = '__Host-eigos-account';
const subjectCookie = '__Host-eigos-account-subject';
const loginCookie = '__Host-eigos-account-login';
const linkCookie = '__Host-eigos-account-link';
const verifyCookie = '__Host-eigos-account-verify';
const tokenCookie = '__Host-eigos-account-token';
const peerInviteCookie = '__Host-eigos-peer-invite';
const reauthCookie = '__Host-eigos-account-reauth';
const sessionShape = /^[A-Za-z0-9_-]{43}$/, sealedShape = /^[A-Za-z0-9_-]{1,4096}$/, reauthShape = /^1$/;
const peerInviteQueryShape = /^[A-Za-z0-9_-]{16,256}$/;
const cookieOptions = { httpOnly: true, secure: true, sameSite: 'lax' as const, path: '/' };
const portalPolicy = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const knownOAuthErrors = new Set([
  'access_denied',
  'invalid_request',
  'unauthorized_client',
  'unsupported_response_type',
  'invalid_scope',
  'server_error',
  'temporarily_unavailable',
  'interaction_required',
  'login_required',
  'account_selection_required',
  'consent_required',
  'invalid_request_uri',
  'invalid_request_object',
  'request_not_supported',
  'request_uri_not_supported',
  'registration_not_supported',
  'unauthorized',
]);
const statuses = {
  login: '登录没有完成，请重新登录。',
  verify: '请先打开 Auth0 发到你邮箱的验证邮件，验证后再重新登录。',
  tenant: '登录服务的配置不完整，缺少租户信息，请联系 EIGOS 支持。',
  closed: '目前暂停注册新账号。',
  invite: '邀请码无效、已过期，或与你的账号不匹配。',
  origin: '请回到账号页重新提交。',
  link: '合并没有完成，请用原来的方式重新登录。',
  resent: '验证邮件已重新发送，请查收后重新登录。',
  revoked: '已撤销 Agent 接入，现有永久令牌与 OAuth 授权均已失效。',
  approved: '已重新启用 Agent 接入。',
  didi_saved: '个人滴滴 MCP Key 已加密绑定，现在可以直接在 AI 助手中查询滴滴报价或叫车。',
  didi_removed: '已解绑个人滴滴 MCP Key。',
  didi_invalid: '滴滴 MCP Key 格式无效，请从滴滴 MCP 平台复制完整 Key 后重试。',
  peer_profile_saved: '已保存 Agent 互联身份（@handle 与发现设置）。',
  peer_handle_taken: '该 @handle 已被其他用户占用，请更换后重试。',
  peer_endpoint_invalid: '联邦 A2A Endpoint 或 JWKS 地址无效：必须使用 HTTPS，不得包含凭据或片段，且 JWKS 须与 Endpoint 同源。',
  peer_profile_invalid: 'Handle 或展示名无效（Handle 需 3–32 位小写字母、数字、下划线或短横线，且不能使用保留词）。',
  peer_invite_created: '已生成一次性好友邀请码与链接，仅显示一次，请立即复制分享给好友。',
  peer_invite_accepted: '已成功兑换好友邀请码，双向 Agent 互联已建立。',
  peer_invite_invalid: '好友邀请码无效、已过期、已被使用，或不能兑换自己的邀请码。',
  peer_request_sent: '已发送好友连接请求，等待对方同意。',
  peer_connected: '已与对方建立双向 Agent 互联。',
  peer_request_failed: '无法向该 @handle 发送连接请求（不存在、仅限邀请链接、被拉黑或格式无效）。',
  peer_connection_updated: '已更新好友连接状态。',
  peer_action_failed: '无法执行该好友连接操作，请刷新页面后重试。',
} as const;

/**
 * What a log line says about a failed step. An error message can quote what could not be read: a JSON error shows the start of the
 * answer, a schema error lists its issues, a URL error repeats the address. So a message is kept only when its wording is fixed, which
 * holds for the plain errors of this portal and of the Management client, for jose's errors and for fetch's "fetch failed". Any other
 * error is named by its class. The result is short and has no line break.
 */
function reason(error: unknown) {
  if (!(error instanceof Error)) return 'unknown error';
  const fixed = error.constructor === Error || error instanceof errors.JOSEError || error.message === 'fetch failed';
  return (fixed ? error.message : error.name).replace(/\s+/g, ' ').slice(0, 200);
}
const logFailure = (what: string, error: unknown) => console.error(`EIGOS account: ${what}: ${reason(error)}`);

function cookie(req: Request, key: string, shape: RegExp) {
  const value = req.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith(key + '='))?.slice(key.length + 1);
  return value && shape.test(value) ? value : '';
}

const page = (heading: string, body: string) => portalInterstitialPage(heading, body);

/**
 * The link context of a request from Auth0's paused login, or undefined unless it carries a fresh HS256 session token that
 * the Action signed with the account link secret. `sub` is the user who is being merged, `primary` the account they merge
 * into, `connection` the login method of that account and `state` the paused Auth0 login.
 */
async function pausedLogin(key: Uint8Array, query: unknown) {
  const request = linkQuery.safeParse(query);
  if (!request.success) return undefined;
  try {
    const { payload } = await jwtVerify(request.data.session_token, key, { algorithms: ['HS256'], requiredClaims: ['sub', 'exp'] });
    const claims = linkClaims.safeParse(payload);
    return claims.success
      ? { auth0State: request.data.state, subject: claims.data.sub, primary: claims.data.primary, connection: claims.data.connection }
      : undefined;
  } catch { return undefined; }
}

/**
 * The sign-in that Auth0 paused, read from the login cookie that the browser sends to the continue address: the portal's own first
 * attempt, or the one that an earlier visit for the same paused login already carries. Undefined when the browser holds neither.
 */
function pausedSignIn(held: LoginAttempt | undefined, auth0State: string) {
  if (!held) return undefined;
  if (!held.link) return { state: held.state, nonce: held.nonce, verifier: held.verifier };
  return held.link.auth0State === auth0State ? held.link.first : undefined;
}

/**
 * How Auth0 resumes the paused login: its continue address with the original state, and a five-minute token that names the merged
 * user and the verified account. Auth0 takes the token in the body of a POST to that address.
 */
async function resumeLogin(issuer: string, key: Uint8Array, link: NonNullable<LoginAttempt['link']>) {
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ state: link.auth0State, primary: link.primary }).setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(link.subject).setIssuedAt(now).setExpirationTime(now + resumeSeconds).sign(key);
  const action = new URL('continue', issuer);
  action.search = new URLSearchParams({ state: link.auth0State }).toString();
  return { action, token };
}

/** Text for an HTML attribute in double quotes. */
const attribute = (text: string) => text.replace(/[&"'<>]/g, character => `&#${character.charCodeAt(0)};`);

const copyPrompts = `for (const button of document.querySelectorAll('[data-copy-prompt]')) {
  const prompt = document.getElementById(button.dataset.copyPrompt);
  const status = button.nextElementSibling;
  button.hidden = false;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(prompt.value);
      status.textContent = '已复制';
      button.dataset.copied = 'true';
      clearTimeout(button._copyTimer);
      button._copyTimer = setTimeout(() => { delete button.dataset.copied; }, 2000);
    } catch {
      prompt.focus();
      prompt.select();
      status.textContent = '已选中，请手动复制';
    }
  });
}`;
const copyPromptHash = createHash('sha256').update(copyPrompts).digest('base64');
const autoSubmit = 'document.forms[0]?.submit();';
const autoSubmitHash = createHash('sha256').update(autoSubmit).digest('base64');

async function ensureApproved(accounts: Accounts, owner: string, current?: Account) {
  const account = current ?? await accounts.account(owner);
  if (account && account.status === 'active' && !account.approved_at && !account.revoked_at) {
    await accounts.approve(owner);
    return accounts.account(owner);
  }
  return account;
}

function copyableField(id: string, label: string, value: string, multiline = false) {
  const control = multiline
    ? `<textarea id="${id}" rows="8" readonly>${attribute(value)}</textarea>`
    : `<input id="${id}" readonly value="${attribute(value)}">`;
  return `<div class="token-field"><label for="${id}">${label}</label>${control}
    <div class="actions"><button type="button" data-copy-prompt="${id}" hidden>复制${label}</button>
    <span class="copy-status" aria-live="polite"></span></div></div>`;
}

function renderDidiSection(didiStatus?: DidiAccountCredentialStatus) {
  if (!didiStatus) return '';
  if (didiStatus.configured) {
    return `<section id="didi-connection"><h3>个人滴滴 MCP 连接</h3>
      <p>已绑定个人滴滴 MCP Key（尾号 <code>${attribute(didiStatus.keyHint ?? '••••')}</code>）。在 Grok 或其他 AI 助手中查价、叫车时，EIGOS 将直接使用该 Key 执行，无需在聊天中重复提供。</p>
      <form class="beta-form" method="post" action="/account/didi-key">
        <label for="didi-mcp-token">更换滴滴 MCP Key <input id="didi-mcp-token" name="token" type="password" autocomplete="off" placeholder="粘贴新的滴滴 MCP Key" maxlength="1024" required></label>
        <button>更新绑定</button>
      </form>
      <form method="post" action="/account/didi-key/delete"><button>解绑滴滴 MCP Key</button></form>
    </section>`;
  }
  return `<section id="didi-connection"><h3>个人滴滴 MCP 连接</h3>
    <p>绑定你自己的滴滴 MCP Key 后，在 Grok 或其他 AI 助手中查价、叫车时，EIGOS 将直接调用滴滴完成询价与下单，无需在聊天里粘贴密钥。还没有 Key？可前往 <a href="${didiMcpConsole}" target="_blank" rel="noopener noreferrer">滴滴 MCP 平台 ↗</a> 获取。</p>
    <form class="beta-form" method="post" action="/account/didi-key">
      <label for="didi-mcp-token">个人滴滴 MCP Key <input id="didi-mcp-token" name="token" type="password" autocomplete="off" placeholder="粘贴你的滴滴 MCP Key" maxlength="1024" required></label>
      <button class="primary">加密绑定滴滴 Key</button>
    </form>
    <p>Key 按账号使用 AES-256-GCM 独立加密保存，不写入聊天记录或本体对象，可随时更换或解绑。</p>
  </section>`;
}

function renderConnectedContent(config: Config, account: Account, issuedToken?: string, didiStatus?: DidiAccountCredentialStatus) {
  const mcpUrl = new URL('/mcp', config.PUBLIC_URL).href;
  const a2aUrl = new URL('/a2a', config.PUBLIC_URL).href;
  const agentCardUrl = new URL('/.well-known/agent-card.json', config.PUBLIC_URL).href;
  const lead = account.revoked_at
    ? '<p class="lead">Agent 接入已撤销。重新启用后可恢复 OAuth 连接并生成新的永久接入令牌。</p>'
    : '<p class="lead">Beta 账号已开通。</p>';
  const tokenPanel = issuedToken ? (() => {
    const mcpConfig = JSON.stringify({
      mcpServers: {
        eigos: {
          url: mcpUrl,
          headers: { Authorization: `Bearer ${issuedToken}` },
        },
      },
    }, null, 2);
    return `<section class="token-panel" aria-labelledby="token-heading">
      <h2 id="token-heading">新的接入令牌已生成</h2>
      <p>令牌只显示一次，刷新页面后不再展示，请立即保存到客户端的凭据配置。</p>
      ${copyableField('mcp-json-config', 'MCP JSON 配置', mcpConfig, true)}
      ${copyableField('agent-token', '永久令牌 (Bearer Token)', issuedToken)}
      ${copyableField('token-mcp-url', 'MCP 地址', mcpUrl)}
      ${copyableField('token-a2a-url', 'A2A 地址', a2aUrl)}
      ${copyableField('token-agent-card-url', 'Agent Card', agentCardUrl)}
      <p class="actions"><a class="secondary" href="/account">隐藏令牌</a></p>
    </section>`;
  })() : '';
  const direct = issuedToken
    ? `<details><summary>重新生成接入令牌</summary>
      <p>重新生成后，当前显示的接入令牌会立即失效。</p>
      <form method="post" action="/account/agent-token"><button>重新生成接入令牌</button></form></details>`
    : account.revoked_at
      ? `<section><h3>永久接入令牌（适用所有 MCP / A2A 客户端）</h3>
        <p>Agent 接入已撤销。请先在下方重新启用 Agent 接入，再生成新的永久接入令牌。</p></section>`
      : (() => {
        const connection = account.has_agent_token
          ? '<p>重新生成后，旧的接入令牌立即失效。</p><button>重新生成接入令牌</button>'
          : '<button class="primary">生成永久接入令牌</button>';
        const a2aFields = `${copyableField('a2a-endpoint', 'A2A 地址', a2aUrl)}${copyableField('agent-card-url', 'Agent Card', agentCardUrl)}`;
        return `<section><h3>永久接入令牌（适用所有 MCP / A2A 客户端）</h3>
        <p>把接入令牌保存到自己 Agent 的客户端凭据设置。A2A 客户端请使用永久接入令牌（<code>eigos_agent_*</code>），暂不支持 MCP OAuth。</p>
        <form method="post" action="/account/agent-token">${connection}</form>${a2aFields}</section>`;
      })();
  const oauthBody = account.revoked_at
    ? '<p>已撤销 Agent 接入。重新启用后，需要重新生成永久令牌或在 OAuth 客户端重新连接。</p><form method="post" action="/account/approve"><button class="primary">重新启用 Agent 接入</button></form>'
    : account.approved_at ? `<p>在支持 MCP OAuth 的客户端（如 Grok）添加远程 HTTPS MCP，使用 EIGOS 账号完成登录。A2A 客户端请使用上方永久接入令牌（<code>eigos_agent_*</code>）。</p>
      ${copyableField('oauth-mcp-url', 'MCP 地址', mcpUrl)}
      ${copyableField('oauth-client-id', 'OAuth Client ID', config.OAUTH_MEMBER_MCP_CLIENT_ID ?? '')}`
      : '<form method="post" action="/account/approve"><button class="primary">启用 OAuth 连接</button></form>';
  const revoke = account.approved_at && !account.revoked_at
    ? `<details><summary>管理 / 撤销接入</summary>
      <p>撤销后，现有的永久接入令牌和 OAuth 授权会立即失效，需要重新启用后才能继续连接。</p>
      <form method="post" action="/account/revoke"><button>确认撤销 Agent 接入</button></form></details>` : '';
  return `${lead}${tokenPanel}<div class="connections">
    ${direct}
    ${renderDidiSection(didiStatus)}
    <details${account.revoked_at ? ' open' : ''}><summary>OAuth 连接（支持 MCP OAuth / Grok）</summary>${oauthBody}</details>
    ${revoke}</div>`;
}

function setupGuide(publicUrl: string) {
  const mcpUrl = new URL('/mcp', publicUrl).href, a2aUrl = new URL('/a2a', publicUrl).href;
  const agentCardUrl = new URL('/.well-known/agent-card.json', publicUrl).href;
  const install = `请帮我连接 EIGOS Agent。支持远程 MCP 时使用 ${mcpUrl}，支持 A2A 时使用 ${a2aUrl}（Agent Card: ${agentCardUrl}）。使用接入令牌时，请指导我把 Authorization 请求头保存在客户端凭据设置，值为 Bearer 加一个空格和我的令牌。不要让我把令牌贴到聊天里。如果我用 MCP OAuth 或 Grok 连接，账号开通后已自动启用 OAuth，可以直接添加 ${mcpUrl} 完成登录。连好后请发起一次只读测试。`;
  const tryQuery = '请通过 EIGOS 查询上海市今天的天气，并查找上海博物馆人民广场馆附近的咖啡店。请分别标注数据来源。如果某项查询失败，告诉我返回的错误，不要猜测。';
  const prompt = (id: string, label: string, value: string) => `<div class="card prompt"><label for="${id}">${label}</label>
    <textarea id="${id}" rows="4" readonly>${attribute(value)}</textarea>
    <div class="actions"><button type="button" data-copy-prompt="${id}" hidden>复制${label}</button>
    <span class="copy-status" aria-live="polite"></span></div></div>`;
  return `<section class="setup" aria-labelledby="setup-heading">
    <h2 id="setup-heading">安装 EIGOS</h2>
    <p>选择你的客户端，连接一次后可在原对话查询和跟进任务。</p>
    <div class="guide-grid">
      <article class="card"><h3>A2A 或支持自定义请求头的 MCP</h3><ol>
        <li>在本页点击「生成永久接入令牌」。</li>
        <li>复制页面提供的 MCP JSON 配置，或使用 A2A 地址 <code>${attribute(a2aUrl)}</code> 与 Agent Card <code>${attribute(agentCardUrl)}</code>。</li>
        <li>在凭据设置中添加请求头 <code>Authorization</code>，值为 <code>Bearer &lt;接入令牌&gt;</code>。</li>
      </ol></article>
      <article class="card"><h3>MCP OAuth / Grok</h3><ol>
        <li>账号开通后已自动启用 OAuth 连接，无需额外授权步骤。</li>
        <li>打开 <a href="https://grok.com/connectors">Grok 连接器</a> 或其他支持 OAuth 的 MCP 客户端，填入 <code>${attribute(mcpUrl)}</code>。</li>
        <li>如果需要 OAuth Client ID，展开本页「OAuth 连接」查看。用同一个 EIGOS 账号登录。</li>
      </ol></article>
    </div>
    </section>
    <section class="setup" aria-labelledby="prompt-heading">
    <h2 id="prompt-heading">试用提示词</h2>
    <div class="guide-grid">
      ${prompt('install-prompt', '安装提示词', install)}
      ${prompt('query-prompt', '首条测试提示词', tryQuery)}
    </div>
    </section><script>${copyPrompts}</script>`;
}

export function auth0AccountLogin(config: Config, exchange: typeof fetch = fetch,
  keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(config.OAUTH_JWKS_URL!))) {
  const issuer = config.OAUTH_ISSUER!, clientId = config.OAUTH_MEMBER_CLIENT_ID!;
  const redirectUri = config.PUBLIC_URL + '/account/callback';
  return {
    /** `signup` opens Auth0's sign-up screen. `linking` asks for a fresh login, never a sign-up, and `connection` pins the login method. */
    start(attempt: LoginAttempt, options: { signup: boolean; connection?: string; linking?: boolean; reauth?: boolean; switch?: boolean }) {
      const forceLogin = Boolean(options.linking || options.reauth || options.switch || options.signup);
      const url = new URL('authorize', issuer);
      url.search = new URLSearchParams({
        client_id: clientId, response_type: 'code', redirect_uri: redirectUri, scope: 'openid email',
        state: attempt.state, nonce: attempt.nonce, code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
        ...(options.connection ? { connection: options.connection } : {}),
        ...(options.signup && !options.linking ? { screen_hint: 'signup' } : {}),
        ...(forceLogin ? { prompt: 'login' } : {}),
      }).toString();
      return url;
    },
    async finish(code: string, attempt: LoginAttempt): Promise<LoginResult> {
      const response = await exchange(new URL('oauth/token', issuer), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        body: new URLSearchParams({ grant_type: 'authorization_code', code,
          client_id: clientId, client_secret: config.OAUTH_MEMBER_CLIENT_SECRET!,
          code_verifier: attempt.verifier, redirect_uri: redirectUri }),
      });
      if (!response.ok) throw new Error('Identity provider rejected the authorization code');
      const { id_token } = z.object({ id_token: z.string() }).parse(await response.json());
      const { payload } = await jwtVerify(id_token, keys, { issuer, audience: clientId, algorithms: ['RS256'],
        requiredClaims: ['sub', 'iat', 'exp', 'nonce'] });
      if (payload.nonce !== attempt.nonce || (payload.azp !== undefined && payload.azp !== clientId) ||
          (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId)) {
        throw new Error('Identity token did not match this login');
      }
      const subject = z.string().min(1).parse(payload.sub), tenant = payload[config.OAUTH_TENANT_CLAIM];
      if (typeof tenant !== 'string' || !tenant) return { kind: 'tenant_missing' };
      if (payload.email_verified !== true) return { kind: 'unverified', subject };
      return { kind: 'verified', owner: digest([issuer, tenant, subject]), email: z.email().parse(payload.email), subject };
    },
  };
}

function extractPeerInviteCode(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    try {
      const parsed = new URL(trimmed);
      const fromQuery = parsed.searchParams.get('peer_invite')?.trim();
      if (fromQuery) return fromQuery;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function normalizePeerAction(raw: unknown): PeerConnectionAction | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  if (value === 'accept' || value === 'decline' || value === 'block' || value === 'revoke') return value;
  if (value === 'reject') return 'decline';
  if (value === 'remove') return 'revoke';
  return null;
}

function peerCoordinationStatusBadge(status: CoordinationSessionView['status']): { label: string; tone: string } {
  switch (status) {
    case 'collecting':
      return { label: '收集时间中', tone: 'cobalt' };
    case 'proposed':
      return { label: '方案待确认', tone: 'cobalt' };
    case 'confirmed':
      return { label: '已锁定', tone: 'emerald' };
    case 'canceled':
      return { label: '已取消', tone: 'neutral' };
    case 'expired':
      return { label: '已过期', tone: 'neutral' };
  }
}

function renderPeerA2ASection(params: {
  profile: PeerProfileView | null;
  connections: PeerConnectionView[];
  coordinations: CoordinationSessionView[];
  issuedInvite?: PeerInviteFlash;
  prefillInvite?: string;
}): string {
  const { profile, connections, coordinations, issuedInvite, prefillInvite } = params;
  const incomingPending = connections.filter((c) => c.status === 'pending' && !c.requestedByMe);
  const outgoingPending = connections.filter((c) => c.status === 'pending' && c.requestedByMe);
  const activePeers = connections.filter((c) => c.status === 'accepted');
  const openInvites = connections.filter((c) => c.status === 'invite_open');

  const inviteFlashPanel = issuedInvite
    ? `<div class="peer-flash" role="region" aria-labelledby="peer-invite-flash-heading">
        <h3 id="peer-invite-flash-heading">新的一次性好友邀请已生成</h3>
        <p>邀请码与邀请链接仅显示这一次（服务端仅存储 SHA-256 摘要，刷新页面后不再展示）。有效期至 <code>${attribute(issuedInvite.expiresAt)}</code>。</p>
        ${copyableField('peer-invite-code', '一次性邀请码', issuedInvite.inviteCode)}
        ${copyableField('peer-invite-url', '一次性邀请链接', issuedInvite.inviteUrl)}
      </div>`
    : '';

  const deliveryBadge = profile
    ? profile.deliveryMode === 'a2a_push'
      ? '<span class="peer-badge" data-tone="cobalt">Federated Push 联邦推送</span>'
      : '<span class="peer-badge" data-tone="emerald">Hosted Inbox 托管收件箱</span>'
    : '<span class="peer-badge">尚未设置 Handle</span>';

  const discoverability = profile?.discoverability ?? 'contacts_only';

  const renderConnectionRows = (
    items: PeerConnectionView[],
    emptyText: string,
    renderActions: (conn: PeerConnectionView) => string,
  ) => {
    if (items.length === 0) return `<p class="peer-empty">${emptyText}</p>`;
    return `<ul class="peer-list">${items
      .map((conn) => {
        const title = conn.peerHandle
          ? `@${attribute(conn.peerHandle)}${conn.peerDisplayName ? ` · ${attribute(conn.peerDisplayName)}` : ''}`
          : conn.status === 'invite_open'
            ? `一次性邀请（#${attribute(conn.id.slice(0, 8))}）`
            : `待确认好友（#${attribute(conn.id.slice(0, 8))}）`;
        const metaParts = [
          conn.scopes.length > 0 ? `能力：${attribute(conn.scopes.join(', '))}` : '',
          conn.status === 'invite_open' && conn.inviteExpiresAt ? `过期时间：${attribute(conn.inviteExpiresAt)}` : '',
        ].filter(Boolean);
        return `<li class="peer-item">
          <div class="peer-item-main">
            <span class="peer-item-title">${title}</span>
            ${metaParts.length > 0 ? `<span class="peer-item-meta">${metaParts.join(' · ')}</span>` : ''}
          </div>
          <div class="peer-inline-actions">${renderActions(conn)}</div>
        </li>`;
      })
      .join('')}</ul>`;
  };

  const actionButton = (connectionId: string, action: PeerConnectionAction, label: string, primary = false) =>
    `<form method="post" action="/account/peer/respond">
      <input type="hidden" name="connectionId" value="${attribute(connectionId)}">
      <input type="hidden" name="action" value="${action}">
      <button${primary ? ' class="primary"' : ''}>${label}</button>
    </form>`;

  const coordinationCards =
    coordinations.length === 0
      ? '<p class="peer-empty">暂无进行中或已锁定的聚餐协调。连接 AI 助手后，可直接调用 MCP 工具 <code>peer_propose_dinner</code> 发起约饭协调。</p>'
      : `<div class="peer-coord-grid">${coordinations
          .map((session) => {
            const badge = peerCoordinationStatusBadge(session.status);
            const confirmedProposal =
              session.status === 'confirmed'
                ? (session.proposals.find((p) => p.termsDigest === session.confirmedTermsDigest) ??
                  session.proposals.find((p) => p.proposalIndex === session.confirmedProposalIndex) ??
                  null)
                : null;
            const participantText = session.participants
              .map((p) => `${attribute(p.displayLabel)} (${attribute(p.status)})`)
              .join(' · ');
            const hasGuests = session.participants.some((p) => p.role === 'guest');
            const restaurant = session.handoffs?.restaurant ?? null;
            const bookingHref = safeHttpsUrl(restaurant?.bookingUrl);
            const myRide = session.handoffs?.rides.find((r) => r.participantId === session.myParticipantId) ?? null;

            const detailsLines: string[] = [];
            detailsLines.push(
              `<div><strong>城市：</strong>${attribute(session.city)} · <strong>时长：</strong>${session.durationMinutes} 分钟 · <strong>角色：</strong>${session.isHost ? '发起人' : '参与者'}</div>`,
            );
            detailsLines.push(`<div><strong>参与者：</strong>${participantText}</div>`);
            if (hasGuests) {
              detailsLines.push(
                '<div><strong>外部访客链接：</strong>一次性 <code>/c/...</code> 访客链接仅在发起时生成一次（服务端仅保存 SHA-256 摘要）。</div>',
              );
            }
            if (session.status === 'proposed' && session.proposals.length > 0) {
              const top = session.proposals[0]!;
              detailsLines.push(
                `<div><strong>首选候选（共 ${session.proposals.length} 个）：</strong>${attribute(top.venue.name)} · ${attribute(formatWindowRange({ start: top.start, end: top.end, timeZone: top.timeZone }))} · 人均约 ${attribute(formatMinorCurrency(top.estimatedPerPersonMinor, top.currency))}</div>`,
              );
            }
            if (confirmedProposal) {
              detailsLines.push(
                `<div><strong>已锁定方案：</strong>${attribute(confirmedProposal.venue.name)}（${attribute(confirmedProposal.venue.city)}${confirmedProposal.venue.district ? ` · ${attribute(confirmedProposal.venue.district)}` : ''}） · ${attribute(formatWindowRange({ start: confirmedProposal.start, end: confirmedProposal.end, timeZone: confirmedProposal.timeZone }))} · 人均约 ${attribute(formatMinorCurrency(confirmedProposal.estimatedPerPersonMinor, confirmedProposal.currency))}</div>`,
              );
            }
            if (restaurant) {
              detailsLines.push(
                `<div><strong>Route 1 餐厅交接：</strong>${attribute(restaurant.venueName)} · ${attribute(restaurant.date)} ${attribute(restaurant.time)}–${attribute(restaurant.endTime)} · ${restaurant.partySize} 人</div>`,
              );
            }
            if (myRide) {
              detailsLines.push(
                `<div><strong>Route 1 滴滴叫车交接：</strong>前往 ${attribute(myRide.destinationName)} · 预计到达 ${attribute(myRide.targetArrivalIso)} · 建议 ${attribute(myRide.suggestedBookingWindowStartIso)} 起叫车</div>`,
              );
            }

            const actionLinks: string[] = [];
            if (session.status === 'confirmed' && session.icsContent) {
              actionLinks.push(
                `<a class="button primary" href="/account/peer/coordinations/${encodeURIComponent(session.id)}/ics">下载日历 (.ics)</a>`,
              );
            }
            if (bookingHref) {
              actionLinks.push(
                `<a class="button" href="${attribute(bookingHref)}" target="_blank" rel="noopener noreferrer">餐厅预订入口 ↗</a>`,
              );
            }
            if (myRide) {
              actionLinks.push('<a class="button" href="#didi-connection">滴滴一键叫车配置</a>');
            }

            return `<article class="peer-coord-item">
              <div class="peer-coord-header">
                <h4>${attribute(session.title)}</h4>
                <span class="peer-badge" data-tone="${badge.tone}">${badge.label}</span>
              </div>
              <div class="peer-coord-meta">${detailsLines.join('')}</div>
              ${actionLinks.length > 0 ? `<div class="peer-inline-actions">${actionLinks.join('')}</div>` : ''}
            </article>`;
          })
          .join('')}</div>`;

  return `<section id="peer-a2a" class="setup peer-section" aria-labelledby="peer-a2a-heading">
    <h2 id="peer-a2a-heading">Agent 互联网络（Peer A2A）</h2>
    <p>设置你的 <code>@handle</code> 并与信任的好友建立双向授权互联。所有跨用户协调仅交换脱敏空闲时段与粗略城区，绝不共享私人日历标题或精确住址。</p>
    ${inviteFlashPanel}
    <div class="guide-grid">
      <article class="card">
        <div class="peer-coord-header">
          <h3>我的 Agent Handle 与发现设置</h3>
          ${deliveryBadge}
        </div>
        <form class="peer-form" method="post" action="/account/peer/profile">
          <label for="peer-handle">Agent Handle（唯一标识）
            <input id="peer-handle" name="handle" value="${attribute(profile?.handle ?? '')}" placeholder="例如 alice_01" maxlength="34" required>
            <span class="peer-hint">3–32 位小写字母、数字、下划线或短横线，以字母或数字开头。</span>
          </label>
          <label for="peer-display-name">展示名称
            <input id="peer-display-name" name="displayName" value="${attribute(profile?.displayName ?? '')}" placeholder="例如 Alice Chen" maxlength="60" required>
          </label>
          <label for="peer-discoverability">发现策略
            <select id="peer-discoverability" name="discoverability">
              <option value="contacts_only"${discoverability === 'contacts_only' ? ' selected' : ''}>contacts_only · 允许通过精准 @handle 发起好友请求</option>
              <option value="invite_link"${discoverability === 'invite_link' ? ' selected' : ''}>invite_link · 仅允许通过一次性邀请链接建立连接</option>
            </select>
          </label>
          <label for="peer-a2a-endpoint">联邦 A2A Endpoint URL（可选，须 HTTPS）
            <input id="peer-a2a-endpoint" name="a2aEndpointUrl" type="url" value="${attribute(profile?.a2aEndpointUrl ?? '')}" placeholder="https://agent.example.com/a2a" maxlength="500">
            <span class="peer-hint">留空默认使用 <strong>Hosted Inbox（托管收件箱）</strong>，无需公网服务器，由 AI 助手通过 MCP 拉取；填写有效 HTTPS 地址则启用 <strong>Federated Push（联邦推送）</strong>，投递失败时自动回退至托管收件箱。</span>
          </label>
          <label for="peer-a2a-jwks">联邦 A2A JWKS URI（可选，须与 Endpoint 同源 HTTPS）
            <input id="peer-a2a-jwks" name="a2aJwksUri" type="url" value="${attribute(profile?.a2aJwksUri ?? '')}" placeholder="https://agent.example.com/.well-known/jwks.json" maxlength="500">
          </label>
          <button class="primary">保存互联身份</button>
        </form>
      </article>

      <article class="card">
        <h3>一次性邀请与好友连接</h3>
        <form class="peer-form" method="post" action="/account/peer/invite">
          <button class="primary">生成一次性好友邀请码</button>
        </form>
        <div class="peer-divider">
          <form class="peer-form" method="post" action="/account/peer/accept-invite">
            <label for="peer-accept-code">兑换好友邀请码或邀请链接
              <input id="peer-accept-code" name="code" autocomplete="off" value="${attribute(prefillInvite ?? '')}" placeholder="粘贴好友发来的邀请码或完整链接" maxlength="512" required>
            </label>
            <button>兑换邀请码</button>
          </form>
        </div>
        <div class="peer-divider">
          <form class="peer-form" method="post" action="/account/peer/request">
            <label for="peer-request-handle">按 @handle 发送好友请求
              <input id="peer-request-handle" name="handle" autocomplete="off" placeholder="例如 @bob_01" maxlength="34" required>
            </label>
            <button>发送连接请求</button>
          </form>
        </div>

        <h4 class="peer-subhead">待处理的收件申请（${incomingPending.length}）</h4>
        ${renderConnectionRows(incomingPending, '暂无收到的好友申请。', (c) => [
          actionButton(c.id, 'accept', '同意', true),
          actionButton(c.id, 'decline', '拒绝'),
          actionButton(c.id, 'block', '拉黑'),
        ].join(''))}

        <h4 class="peer-subhead">已发出的待确认请求（${outgoingPending.length}）</h4>
        ${renderConnectionRows(outgoingPending, '暂无待对方确认的请求。', (c) => actionButton(c.id, 'revoke', '撤回'))}

        <h4 class="peer-subhead">已连接的好友（${activePeers.length}）</h4>
        ${renderConnectionRows(activePeers, '还没有已连接的 Agent 好友。', (c) => [
          actionButton(c.id, 'revoke', '解除连接'),
          actionButton(c.id, 'block', '拉黑'),
        ].join(''))}

        ${openInvites.length > 0 ? `<h4 class="peer-subhead">待使用的一次性邀请（${openInvites.length}）</h4>${renderConnectionRows(openInvites, '', (c) => actionButton(c.id, 'revoke', '撤销邀请'))}` : ''}
      </article>
    </div>

    <article class="card peer-coord-card">
      <h3>活跃聚餐协调与日历导出（${coordinations.length}）</h3>
      ${coordinationCards}
    </article>
  </section>`;
}

export function mountAccountPortal(app: express.Express, config: Config & { EIGOS_AUTH0_FEDERATED_LOGOUT?: string }, accounts: Accounts, login = auth0AccountLogin(config),
  management?: Auth0Management, didiCredentials?: Pick<DidiAccountCredentials, 'status' | 'save' | 'remove'>, peerA2A?: AccountPortalPeerA2A) {
  const secret = config.EIGOS_PORTAL_SECRET!;
  const federatedLogout = (config.EIGOS_AUTH0_FEDERATED_LOGOUT ?? process.env.EIGOS_AUTH0_FEDERATED_LOGOUT) === 'true';
  // The Action and this portal share this secret to sign tokens. The cookies use the portal secret, which Auth0 never sees.
  const linkKey = new TextEncoder().encode(config.EIGOS_ACCOUNT_LINK_SECRET!);
  // One counter per group and client address: every login-flow GET shares one, every POST of the session forms shares the other.
  const flowLimit = rateLimit({ windowMs: 60_000, max: 20 }), postLimit = rateLimit({ windowMs: 60_000, max: 30 });
  // A resend sends a mail to whoever owns the address that signed up, so it has a small counter of its own that counts hours, not minutes.
  const resendLimit = rateLimit({ windowMs: 3_600_000, max: 5 });
  const sameOrigin: RequestHandler = (req, res, next) => {
    if (req.headers.origin !== config.PUBLIC_URL) { res.status(403).send(statuses.origin); return; }
    next();
  };
  const redirect = (res: Response, status?: keyof typeof statuses) =>
    res.redirect(303, '/account' + (status ? '?status=' + status : ''));
  app.use('/account', express.urlencoded({ extended: false, limit: '5kb' }), (_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': portalPolicy,
      'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    });
    next();
  });
  app.get('/account', async (req, res) => {
    const session = await accounts.session(cookie(req, sessionCookie, sessionShape));
    let account = session ? await ensureApproved(accounts, session.owner) : undefined;
    // A verified session created before operator onboarding can resume on refresh.
    if (session && !account && await accounts.isOperator(session.owner)) {
      const opened = await accounts.provision(session.owner, session.email_hash, undefined, { approvedAt: new Date() });
      if (typeof opened === 'object') account = opened;
    }
    const rawTokenCookie = cookie(req, tokenCookie, sealedShape);
    let issuedToken: string | undefined;
    if (rawTokenCookie || req.headers.cookie?.includes(tokenCookie + '=')) {
      res.clearCookie(tokenCookie, cookieOptions);
      if (rawTokenCookie && session) {
        const held = unseal(secret, 'token', rawTokenCookie, tokenSchema);
        if (held && held.owner === session.owner) issuedToken = held.token;
      }
    }
    const rawPeerInviteCookie = cookie(req, peerInviteCookie, sealedShape);
    let issuedPeerInvite: PeerInviteFlash | undefined;
    if (rawPeerInviteCookie || req.headers.cookie?.includes(peerInviteCookie + '=')) {
      res.clearCookie(peerInviteCookie, cookieOptions);
      if (rawPeerInviteCookie && session) {
        const held = unseal(secret, 'peer-invite', rawPeerInviteCookie, peerInviteFlashSchema);
        if (held && held.owner === session.owner) issuedPeerInvite = held;
      }
    }
    const rawPrefillInvite = typeof req.query.peer_invite === 'string' ? req.query.peer_invite.trim() : '';
    const prefillInvite = peerInviteQueryShape.test(rawPrefillInvite) ? rawPrefillInvite : undefined;
    const status = typeof req.query.status === 'string' && Object.hasOwn(statuses, req.query.status)
      ? req.query.status as keyof typeof statuses : undefined;
    const pageMode = config.EIGOS_SIGNUP === 'open' ? 'open' : 'invite';
    let content: string, explains: keyof typeof statuses | undefined, step: BetaStep | undefined;
    let heading = 'EIGOS 账号';
    const switchLink = '<a class="button" href="/account/login?switch=1">切换其他账号登录</a>';
    if (!session) {
      if (config.EIGOS_SIGNUP === 'invite' || config.EIGOS_SIGNUP === 'open') {
        step = 1;
        if (status === 'verify' || status === 'resent') {
          heading = '验证你的邮箱';
          content = `<p class="actions"><a class="button primary" href="/account/login">已验证，继续登录</a>${switchLink}</p>`;
        } else {
          heading = '接入 EIGOS Beta';
          const note = config.EIGOS_SIGNUP === 'invite'
            ? '验证邮箱后自动加入 Waiting List。审核通过后，回到本页连接 Agent。'
            : '验证邮箱并登录后自动开通，即可直接连接你的 Agent。';
          content = `<p class="lead">开通后，用你常用的 AI 助手查询天气、地点、餐厅、机票和酒店。</p>
            <p class="actions"><a class="button primary" href="/account/login">使用 Google 或邮箱登录 / 注册 <span aria-hidden="true">↗</span></a></p>
            <p class="lead">${note}</p>`;
        }
      } else if (status === 'verify' || status === 'resent') {
        heading = '验证你的邮箱';
        content = `<p class="actions"><a class="button primary" href="/account/login">已验证，继续登录</a>${switchLink}</p>`;
      } else {
        content = '<p class="actions"><a class="button primary" href="/account/login">登录</a></p>';
      }
    } else if (!account) {
      if (config.EIGOS_SIGNUP === 'invite') {
        const application = await accounts.applicationStatus(session);
        const activation = `<form class="beta-form" method="post" action="/account/activate">
          <label>邀请码 <input name="code" autocomplete="off" maxlength="43" required></label>
          <button class="primary">开通账号</button></form>`;
        step = 2;
        if (application === 'invited') {
          heading = '申请已通过';
          content = `<p class="lead">使用此前收到的邀请码开通你的 EIGOS 账号。</p>${activation}`;
        } else if (application === 'pending') {
          heading = '你已加入 Waiting List';
          content = '<p class="lead">正在等待审核。通过后，回到本页就可以连接 Agent。</p>' +
            '<p class="actions"><a class="button primary" href="/account">查看审核状态</a></p>';
        } else {
          heading = '加入 Waiting List';
          content = '<p class="lead">用已验证的邮箱重新登录，即可加入 Waiting List。</p>' +
            '<p class="actions"><a class="button primary" href="/account/login">继续登录</a></p>';
        }
      } else if (config.EIGOS_SIGNUP === 'closed') { explains = 'closed'; content = `<p>${statuses.closed}</p>`; }
      else content = '<p>账号还没有开通，请重新登录。</p>';
    } else if (account.status === 'suspended') content = '<p>这个账号已停用，请联系 EIGOS 支持。</p>';
    else {
      step = 3;
      heading = '连接你的 AI 助手';
      const didiStatus = didiCredentials ? await didiCredentials.status(session.owner) : undefined;
      content = renderConnectedContent(config, account, issuedToken, didiStatus);
    }
    let peerSection = '';
    if (step === 3 && session && account && account.approved_at && !account.revoked_at && peerA2A) {
      const [peerProfile, peerConnections, rawPeerCoordinations] = await Promise.all([
        peerA2A.getPeerProfile(session.owner),
        peerA2A.listPeerConnections(session.owner),
        peerA2A.listPendingCoordinations(session.owner),
      ]);
      const peerCoordinations = rawPeerCoordinations.filter((s) => s.isHost || s.myParticipantId !== null);
      peerSection = renderPeerA2ASection({
        profile: peerProfile,
        connections: peerConnections,
        coordinations: peerCoordinations,
        issuedInvite: issuedPeerInvite,
        prefillInvite,
      });
    }
    // A status the page body already spells out is not repeated as a banner.
    const banner = status && status !== explains ? `<p role="status">${statuses[status]}</p>` : '';
    // The verify status offers a new verification email when there is a Management API client to ask for it.
    const resend = status === 'verify' && management
      ? '<form method="post" action="/account/resend-verification"><button>重新发送验证邮件</button></form>' : '';
    const footer = session
      ? `<div class="actions">${switchLink}<form method="post" action="/account/logout"><button>退出登录</button></form></div>`
      : '';
    const isVerifyScreen = !session && (status === 'verify' || status === 'resent');
    const guide = (step === 1 && !isVerifyScreen) || step === 3 ? setupGuide(config.PUBLIC_URL) : '';
    const belowHero = peerSection + guide;
    const basePolicy = session && federatedLogout && config.OAUTH_ISSUER
      ? portalPolicy.replace("form-action 'self'", `form-action 'self' ${new URL(config.OAUTH_ISSUER).origin}`)
      : portalPolicy;
    if (guide || basePolicy !== portalPolicy) {
      res.set('Content-Security-Policy', guide ? `${basePolicy}; script-src 'sha256-${copyPromptHash}'` : basePolicy);
    }
    // Browser form navigation must preserve Origin for the POST checks. The OIDC callback remains no-referrer.
    const body = banner + content + resend;
    res.set('Referrer-Policy', prefillInvite ? 'no-referrer' : 'same-origin').type('html').send(step
      ? betaAccountPage(heading, body, step, belowHero, footer, pageMode)
      : page(heading, body + footer));
  });
  app.get('/account/login', flowLimit, (req, res) => {
    // The attempt travels in a sealed cookie, so any Gateway replica can finish the login.
    const attempt: LoginAttempt = { state: newAccountSecret(), nonce: newAccountSecret(), verifier: newAccountSecret() };
    const switchAccount = req.query.switch === '1';
    const reauth = cookie(req, reauthCookie, reauthShape) === '1';
    res.cookie(loginCookie, seal(secret, 'login', attempt, ttl), { ...cookieOptions, maxAge: ttl });
    res.redirect(303, login.start(attempt, { signup: req.query.signup === '1', reauth, switch: switchAccount }).href);
  });
  // Auth0 pauses a login whose verified email already belongs to an older account and sends the browser here. The page keeps
  // that context in a sealed cookie and asks for a second login with the original method. The address carries a token, so the
  // portal-wide `Referrer-Policy: no-referrer` stays in force and the page repeats nothing it was given.
  app.get('/account/link', flowLimit, async (req, res) => {
    const link = await pausedLogin(linkKey, req.query);
    if (!link) { redirect(res, 'link'); return; }
    res.cookie(linkCookie, seal(secret, 'link', link, ttl), { ...cookieOptions, maxAge: ttl });
    const isGoogle = link.connection === 'google-oauth2';
    const methodLabel = isGoogle ? 'Google 账号' : '邮箱密码';
    const buttonLabel = isGoogle ? '用 Google 账号登录' : '用邮箱密码登录';
    res.type('html').send(page('合并账号', `<p>这个邮箱已经有 EIGOS 账号。为了确认是你本人，请用原来的 ${methodLabel} 再登录一次，登录后两个登录方式会合并成一个账号。</p>
      <p><a class="button primary" href="/account/link/continue">${buttonLabel}</a></p>`));
  });
  app.get('/account/link/continue', flowLimit, (req, res) => {
    const link = unseal(secret, 'link', cookie(req, linkCookie, sealedShape), linkSchema);
    if (!link) { redirect(res, 'link'); return; }
    const { connection, ...paused } = link;
    // The browser may still hold the sign-in that Auth0 paused. It goes inside this attempt, because the login cookie is replaced here.
    const first = pausedSignIn(unseal(secret, 'login', cookie(req, loginCookie, sealedShape), attemptSchema), paused.auth0State);
    const attempt: LoginAttempt = { state: newAccountSecret(), nonce: newAccountSecret(), verifier: newAccountSecret(), link: { ...paused, ...(first && { first }) } };
    res.cookie(loginCookie, seal(secret, 'login', attempt, ttl), { ...cookieOptions, maxAge: ttl });
    res.redirect(303, login.start(attempt, { signup: false, connection, linking: true }).href);
  });
  app.get('/account/callback', flowLimit, async (req, res) => {
    const attempt = unseal(secret, 'login', cookie(req, loginCookie, sealedShape), attemptSchema);
    res.clearCookie(loginCookie, cookieOptions);
    if (attempt && req.query.state === attempt.state && req.query.error !== undefined) {
      const rawError = typeof req.query.error === 'string' ? req.query.error : '';
      const oauthError = knownOAuthErrors.has(rawError) ? rawError : 'unknown_oauth_error';
      console.error(`EIGOS account: identity provider returned error: ${oauthError}`);
      const linkDenied = (attempt.link || attempt.expect !== undefined)
        && (oauthError === 'access_denied' || oauthError === 'unauthorized');
      redirect(res, linkDenied ? 'link' : 'login');
      return;
    }
    const code = z.string().min(1).max(3000).safeParse(req.query.code);
    if (!attempt || req.query.state !== attempt.state || !code.success) { redirect(res, 'login'); return; }
    let result: LoginResult;
    // The authorization code works once, so a replayed callback fails here as well.
    try { result = await login.finish(code.data, attempt); } catch (error) {
      logFailure('sign-in could not be completed', error);
      redirect(res, 'login'); return;
    }
    if (attempt.link) {
      // This login only proves the original account to Auth0. Anything but that account's verified sign-in turns back, and
      // neither outcome opens a session or an account here.
      if (result.kind !== 'verified' || result.subject !== attempt.link.primary) { redirect(res, 'link'); return; }
      // Whoever just proved they own the account authorizes its agents again: an agent that someone connected before the merge, for
      // example to an address they registered first, loses its access here. The account page then offers to authorize again.
      await accounts.revoke(result.owner);
      if (management?.revokeUserGrants) {
        try { await management.revokeUserGrants(result.subject); } catch (error) {
          logFailure('Auth0 grant revocation failed', error);
        }
      }
      const { action, token } = await resumeLogin(config.OAUTH_ISSUER!, linkKey, attempt.link);
      // Auth0 now resumes the sign-in it paused and sends the browser back to this callback with that sign-in's own state, so the
      // first attempt goes back into the login cookie, bound to the account it merges into. A browser keeps the last Set-Cookie of a
      // name, which replaces the drop above. Only a finished merge gets here: a failed one leaves the paused sign-in dropped and the
      // link cookie in place.
      if (attempt.link.first) {
        res.cookie(loginCookie, seal(secret, 'login', { ...attempt.link.first, expect: attempt.link.primary }, ttl), { ...cookieOptions, maxAge: ttl });
      }
      res.clearCookie(linkCookie, cookieOptions);
      // Auth0 takes the token in a POST. A tiny CSP-hashed inline script submits automatically while the button remains a no-JS fallback.
      // The form may go to Auth0, and to this origin too, because browsers check the redirect that answers the POST, back to this callback,
      // as well. This address carries the code, so the POST tells Auth0 only the origin it comes from.
      res.set({
        'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${autoSubmitHash}'; form-action 'self' ${new URL(config.OAUTH_ISSUER!).origin}; frame-ancestors 'none'; base-uri 'none'`,
        'Referrer-Policy': 'strict-origin',
      }).type('html').send(page('合并账号', `<p>已确认是你原来的账号，正在完成合并并返回登录。如果没有自动跳转，请点「继续」。</p>
      <form method="post" action="${attribute(action.href)}"><input type="hidden" name="session_token" value="${attribute(token)}"><button>继续</button></form><script>${autoSubmit}</script>`));
      return;
    }
    // The sign-in that a merge handed back has to return as the account it merged into. Anything else, such as the merged user on
    // its own because Auth0 did not switch the login, turns back with no session and no account.
    if (attempt.expect !== undefined && (result.kind !== 'verified' || result.subject !== attempt.expect)) { redirect(res, 'link'); return; }
    if (result.kind === 'tenant_missing') { redirect(res, 'tenant'); return; }
    const previous = cookie(req, sessionCookie, sessionShape);
    if (result.kind === 'unverified') {
      if (previous) await accounts.endSession(previous);
      res.clearCookie(sessionCookie, cookieOptions);
      res.clearCookie(subjectCookie, cookieOptions);
      // The browser has no session to name this user, so a sealed cookie holds the Auth0 user for the resend on the verify page.
      res.cookie(verifyCookie, seal(secret, 'verify', { subject: result.subject }, verifyTtl), { ...cookieOptions, maxAge: verifyTtl });
      redirect(res, 'verify'); return;
    }
    const emailHash = emailDigest(result.email);
    const opened = await accounts.provision(result.owner, emailHash, undefined, { approvedAt: new Date() });
    if (opened === 'invite_required') {
      await accounts.apply({ owner: result.owner, email_hash: emailHash }, result.email, '');
    }
    const session = await accounts.startSession(result.owner, result.email, previous, result.subject);
    res.cookie(sessionCookie, session, { ...cookieOptions, maxAge: sessionAge });
    res.clearCookie(subjectCookie, cookieOptions);
    res.clearCookie(reauthCookie, cookieOptions);
    // Return to the page with the waitlist state or active account controls.
    redirect(res, opened === 'signup_closed' ? 'closed' : undefined);
  });
  // Unlike the forms below, this one has no session: the sign-in ended at an unverified email, and only the verify cookie names the user.
  // The route exists only when there is a Management API client to ask.
  if (management) {
    app.post('/account/resend-verification', sameOrigin, resendLimit, async (req, res) => {
      const held = unseal(secret, 'verify', cookie(req, verifyCookie, sealedShape), verifySchema);
      if (!held) { redirect(res, 'verify'); return; }
      // Whatever went wrong at Auth0 goes to the log and not to the browser, which lands on the same page as without a cookie.
      try { await management.resendVerification(held.subject); } catch (error) {
        logFailure('verification email resend failed', error);
        redirect(res, 'verify'); return;
      }
      redirect(res, 'resent');
    });
  }
  app.post(['/account/activate', '/account/agent-token', '/account/approve', '/account/revoke', '/account/didi-key', '/account/didi-key/delete', '/account/logout'], postLimit, sameOrigin, async (req, res) => {
    const token = cookie(req, sessionCookie, sessionShape), session = await accounts.session(token);
    if (!session) { res.sendStatus(401); return; }
    if (req.path === '/account/didi-key' || req.path === '/account/didi-key/delete') {
      if (!didiCredentials) { res.sendStatus(404); return; }
      const account = await accounts.account(session.owner);
      if (!account || account.status !== 'active') { res.sendStatus(403); return; }
      if (req.path === '/account/didi-key') {
        const parsed = didiPATokenSchema.safeParse(req.body?.token);
        if (!parsed.success) { redirect(res, 'didi_invalid'); return; }
        await didiCredentials.save(session.owner, parsed.data);
        redirect(res, 'didi_saved');
        return;
      }
      await didiCredentials.remove(session.owner);
      redirect(res, 'didi_removed');
      return;
    }
    if (req.path === '/account/activate') {
      const code = z.string().regex(/^[A-Za-z0-9_-]{43}$/).safeParse(req.body?.code);
      const outcome = code.success ? await accounts.activate(session, code.data) : 'invalid';
      redirect(res, outcome === 'activated' ? undefined : config.EIGOS_SIGNUP === 'closed' ? 'closed' : 'invite'); return;
    }
    if (req.path === '/account/agent-token') {
      const credential = await accounts.issueAgentToken(session.owner);
      if (!credential) { res.sendStatus(403); return; }
      res.cookie(tokenCookie, seal(secret, 'token', { owner: session.owner, token: credential }, tokenTtl), { ...cookieOptions, maxAge: tokenTtl });
      redirect(res);
      return;
    }
    if (req.path === '/account/approve') {
      const approved = await accounts.approve(session.owner);
      redirect(res, approved ? 'approved' : undefined);
      return;
    }
    if (req.path === '/account/revoke') {
      await accounts.revoke(session.owner);
      const revoked = Boolean((await accounts.account(session.owner))?.revoked_at);
      res.clearCookie(tokenCookie, cookieOptions);
      res.clearCookie(peerInviteCookie, cookieOptions);
      if (revoked && management?.revokeUserGrants) {
        // Prefer durable PostgreSQL `member_sessions.subject`; fall back to the owner-bound
        // sealed `__Host-` subject cookie only for already-active pre-upgrade browser sessions.
        const sealedSubject = session.subject
          ? undefined
          : unseal(secret, 'subject', cookie(req, subjectCookie, sealedShape), subjectSchema);
        const subject = session.subject || (sealedSubject && sealedSubject.owner === session.owner
          ? sealedSubject.subject
          : undefined);
        if (subject) {
          try { await management.revokeUserGrants(subject); } catch (error) {
            logFailure('Auth0 grant revocation failed', error);
          }
        }
      }
      redirect(res, revoked ? 'revoked' : undefined);
      return;
    }
    await accounts.endSession(token);
    res.clearCookie(sessionCookie, cookieOptions);
    res.clearCookie(subjectCookie, cookieOptions);
    res.clearCookie(tokenCookie, cookieOptions);
    res.clearCookie(peerInviteCookie, cookieOptions);
    res.clearCookie(verifyCookie, cookieOptions);
    res.clearCookie(linkCookie, cookieOptions);
    res.clearCookie(loginCookie, cookieOptions);
    res.cookie(reauthCookie, '1', { ...cookieOptions, maxAge: reauthTtl });
    if (federatedLogout && config.OAUTH_ISSUER && config.OAUTH_MEMBER_CLIENT_ID) {
      const logoutUrl = new URL('v2/logout', config.OAUTH_ISSUER);
      logoutUrl.search = new URLSearchParams({
        client_id: config.OAUTH_MEMBER_CLIENT_ID,
        returnTo: new URL('/account', config.PUBLIC_URL).href,
      }).toString();
      res.redirect(303, logoutUrl.href);
      return;
    }
    redirect(res);
  });
  if (peerA2A) {
    app.post(
      [
        '/account/peer/profile',
        '/account/peer/invite',
        '/account/peer/accept-invite',
        '/account/peer/request',
        '/account/peer/respond',
      ],
      postLimit,
      sameOrigin,
      async (req, res) => {
        const token = cookie(req, sessionCookie, sessionShape);
        const session = await accounts.session(token);
        if (!session) { res.sendStatus(401); return; }
        const account = await ensureApproved(accounts, session.owner);
        if (!account || account.status !== 'active' || !account.approved_at || account.revoked_at) {
          res.sendStatus(403);
          return;
        }
        if (req.path === '/account/peer/profile') {
          const rawHandle = typeof req.body?.handle === 'string' ? req.body.handle.trim() : '';
          const rawDisplayName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim() : '';
          const rawDiscoverability = typeof req.body?.discoverability === 'string'
            ? req.body.discoverability.trim()
            : 'contacts_only';
          const discoverability = peerDiscoverabilitySchema.safeParse(rawDiscoverability);
          if (!discoverability.success) { redirect(res, 'peer_profile_invalid'); return; }
          const rawEndpoint = typeof req.body?.a2aEndpointUrl === 'string' ? req.body.a2aEndpointUrl.trim() : '';
          const rawJwks = typeof req.body?.a2aJwksUri === 'string' ? req.body.a2aJwksUri.trim() : '';
          try {
            const existing = await peerA2A.getPeerProfile(session.owner);
            await peerA2A.upsertPeerProfile(session.owner, {
              handle: rawHandle,
              displayName: rawDisplayName,
              discoverability: discoverability.data,
              a2aEndpointUrl: rawEndpoint || null,
              a2aJwksUri: rawJwks || null,
              ...(existing?.sharedCapabilities?.length ? { sharedCapabilities: existing.sharedCapabilities } : {}),
              ...(existing?.defaultDietaryPrefs ? { defaultDietaryPrefs: existing.defaultDietaryPrefs } : {}),
              ...(existing?.defaultArea ? { defaultArea: existing.defaultArea } : {}),
            });
            redirect(res, 'peer_profile_saved');
          } catch (error) {
            if (error instanceof Conflict) { redirect(res, 'peer_handle_taken'); return; }
            if (error instanceof PermissionDenied || error instanceof InvalidInput) {
              redirect(res, 'peer_endpoint_invalid');
              return;
            }
            if (error instanceof z.ZodError) {
              const isEndpointIssue = error.issues.some((i) =>
                i.path.includes('a2aEndpointUrl') || i.path.includes('a2aJwksUri'),
              );
              redirect(res, isEndpointIssue ? 'peer_endpoint_invalid' : 'peer_profile_invalid');
              return;
            }
            logFailure('peer profile update failed', error);
            redirect(res, 'peer_profile_invalid');
          }
          return;
        }
        if (req.path === '/account/peer/invite') {
          const invite = await peerA2A.createPeerInvite(session.owner, {});
          res.cookie(
            peerInviteCookie,
            seal(
              secret,
              'peer-invite',
              {
                owner: session.owner,
                inviteCode: invite.inviteCode,
                inviteUrl: invite.inviteUrl,
                expiresAt: invite.expiresAt,
              } satisfies PeerInviteFlash,
              tokenTtl,
            ),
            { ...cookieOptions, maxAge: tokenTtl },
          );
          redirect(res, 'peer_invite_created');
          return;
        }
        if (req.path === '/account/peer/accept-invite') {
          const code = extractPeerInviteCode(req.body?.code);
          try {
            await peerA2A.acceptPeerInvite(session.owner, { code });
            redirect(res, 'peer_invite_accepted');
          } catch (error) {
            if (
              error instanceof NotFound ||
              error instanceof Conflict ||
              error instanceof InvalidInput ||
              error instanceof PermissionDenied ||
              error instanceof z.ZodError
            ) {
              redirect(res, 'peer_invite_invalid');
              return;
            }
            logFailure('peer invite acceptance failed', error);
            redirect(res, 'peer_invite_invalid');
          }
          return;
        }
        if (req.path === '/account/peer/request') {
          const handle = typeof req.body?.handle === 'string' ? req.body.handle.trim() : '';
          try {
            const conn = await peerA2A.requestPeerConnection(session.owner, { handle });
            redirect(res, conn.status === 'accepted' ? 'peer_connected' : 'peer_request_sent');
          } catch (error) {
            if (
              error instanceof NotFound ||
              error instanceof InvalidInput ||
              error instanceof PermissionDenied ||
              error instanceof Conflict ||
              error instanceof z.ZodError
            ) {
              redirect(res, 'peer_request_failed');
              return;
            }
            logFailure('peer connection request failed', error);
            redirect(res, 'peer_request_failed');
          }
          return;
        }
        const connectionId = typeof req.body?.connectionId === 'string' ? req.body.connectionId.trim() : '';
        const action = normalizePeerAction(req.body?.action);
        if (!action) { redirect(res, 'peer_action_failed'); return; }
        try {
          await peerA2A.respondPeerConnection(session.owner, { connectionId, action });
          redirect(res, 'peer_connection_updated');
        } catch (error) {
          if (
            error instanceof NotFound ||
            error instanceof Conflict ||
            error instanceof InvalidInput ||
            error instanceof PermissionDenied ||
            error instanceof z.ZodError
          ) {
            redirect(res, 'peer_action_failed');
            return;
          }
          logFailure('peer connection action failed', error);
          redirect(res, 'peer_action_failed');
        }
      },
    );

    app.get('/account/peer/coordinations/:sessionId/ics', async (req, res) => {
      const token = cookie(req, sessionCookie, sessionShape);
      const session = await accounts.session(token);
      if (!session) { res.sendStatus(401); return; }
      const account = await ensureApproved(accounts, session.owner);
      if (!account || account.status !== 'active' || !account.approved_at || account.revoked_at) {
        res.sendStatus(403);
        return;
      }
      const parsedId = z.uuid().safeParse(req.params.sessionId);
      if (!parsedId.success) { res.sendStatus(404); return; }
      try {
        const coordination = await peerA2A.getCoordinationSession(session.owner, parsedId.data);
        if (!coordination.myParticipantId) { res.sendStatus(403); return; }
        if (!coordination.icsContent) { res.sendStatus(404); return; }
        const safeId = coordination.id.replace(/[^A-Za-z0-9_-]/g, '');
        res.set({
          'Content-Type': 'text/calendar; charset=utf-8',
          'Content-Disposition': `attachment; filename="eigos-coordination-${safeId}.ics"`,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'X-Robots-Tag': 'noindex, nofollow',
        });
        res.send(coordination.icsContent);
      } catch (error) {
        if (error instanceof NotFound) { res.sendStatus(404); return; }
        if (error instanceof PermissionDenied) { res.sendStatus(403); return; }
        logFailure('peer coordination ics export failed', error);
        res.sendStatus(500);
      }
    });

    // External guest web fallback `/c/:token` (unauthenticated token-gated access; mounted before Bearer auth).
    const guestLimit = rateLimit({ windowMs: 60_000, max: 30 });
    const guestSameOrigin: RequestHandler = (req, res, next) => {
      if (req.headers.origin !== config.PUBLIC_URL) {
        res.status(403).type('text').send(guestStatuses.origin);
        return;
      }
      next();
    };
    const guestRedirect = (res: Response, rawToken: string, status: GuestStatusKey) =>
      res.redirect(303, `/c/${encodeURIComponent(rawToken)}?status=${status}`);

    app.use(
      '/c',
      express.urlencoded({ extended: false, limit: '10kb' }),
      (_req, res, next) => {
        res.set({
          'Cache-Control': 'no-store',
          'Content-Security-Policy': guestCspPolicy,
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'X-Robots-Tag': 'noindex, nofollow',
        });
        next();
      },
      guestLimit,
    );

    app.get('/c/:token', async (req, res) => {
      const rawToken = typeof req.params.token === 'string' ? req.params.token.trim() : '';
      try {
        const view = await peerA2A.readGuestCoordinationByToken(rawToken);
        const statusKey =
          typeof req.query.status === 'string' && Object.hasOwn(guestStatuses, req.query.status)
            ? (req.query.status as GuestStatusKey)
            : undefined;
        res.type('html').send(renderGuestCoordinationPage(rawToken, view, statusKey));
      } catch (error) {
        if (error instanceof NotFound || error instanceof Conflict) {
          res.status(404).type('html').send(renderGuestNotFoundPage());
          return;
        }
        logFailure('guest coordination read failed', error);
        res.status(404).type('html').send(renderGuestNotFoundPage());
      }
    });

    app.post('/c/:token/respond', guestSameOrigin, async (req, res) => {
      const rawToken = typeof req.params.token === 'string' ? req.params.token.trim() : '';
      let view;
      try {
        view = await peerA2A.readGuestCoordinationByToken(rawToken);
      } catch (error) {
        if (error instanceof NotFound || error instanceof Conflict) {
          res.status(404).type('html').send(renderGuestNotFoundPage());
          return;
        }
        logFailure('guest coordination response lookup failed', error);
        res.status(404).type('html').send(renderGuestNotFoundPage());
        return;
      }
      const parsed = parseGuestResponseForm((req.body ?? {}) as Record<string, unknown>, view.city);
      if (!parsed) {
        guestRedirect(res, rawToken, 'respond_invalid');
        return;
      }
      try {
        await peerA2A.submitGuestCoordinationResponse(rawToken, parsed);
        guestRedirect(res, rawToken, parsed.status === 'declined' ? 'declined' : 'responded');
      } catch (error) {
        if (error instanceof NotFound) {
          res.status(404).type('html').send(renderGuestNotFoundPage());
          return;
        }
        if (error instanceof Conflict) {
          guestRedirect(res, rawToken, 'session_locked');
          return;
        }
        if (error instanceof InvalidInput || error instanceof z.ZodError) {
          guestRedirect(res, rawToken, 'respond_invalid');
          return;
        }
        logFailure('guest coordination response failed', error);
        guestRedirect(res, rawToken, 'respond_invalid');
      }
    });

    app.post('/c/:token/confirm', guestSameOrigin, async (req, res) => {
      const rawToken = typeof req.params.token === 'string' ? req.params.token.trim() : '';
      try {
        await peerA2A.readGuestCoordinationByToken(rawToken);
      } catch (error) {
        if (error instanceof NotFound || error instanceof Conflict) {
          res.status(404).type('html').send(renderGuestNotFoundPage());
          return;
        }
        logFailure('guest coordination confirm lookup failed', error);
        res.status(404).type('html').send(renderGuestNotFoundPage());
        return;
      }
      const parsed = confirmGuestCoordinationProposalInputSchema.safeParse({
        termsDigest: typeof req.body?.termsDigest === 'string' ? req.body.termsDigest.trim() : '',
      });
      if (!parsed.success) {
        guestRedirect(res, rawToken, 'terms_mismatch');
        return;
      }
      try {
        await peerA2A.confirmGuestCoordinationProposal(rawToken, parsed.data);
        guestRedirect(res, rawToken, 'confirmed');
      } catch (error) {
        if (error instanceof NotFound) {
          res.status(404).type('html').send(renderGuestNotFoundPage());
          return;
        }
        if (error instanceof Conflict || error instanceof InvalidInput || error instanceof z.ZodError) {
          guestRedirect(res, rawToken, 'terms_mismatch');
          return;
        }
        logFailure('guest coordination confirm failed', error);
        guestRedirect(res, rawToken, 'terms_mismatch');
      }
    });

    app.get('/c/:token/ics', async (req, res) => {
      const rawToken = typeof req.params.token === 'string' ? req.params.token.trim() : '';
      try {
        const view = await peerA2A.readGuestCoordinationByToken(rawToken);
        if (!view.icsContent) {
          res.status(404).type('text').send('Calendar file is not available until the plan is confirmed.');
          return;
        }
        const safeId = view.sessionId.replace(/[^A-Za-z0-9_-]/g, '');
        res.set({
          'Content-Type': 'text/calendar; charset=utf-8',
          'Content-Disposition': `attachment; filename="eigos-dinner-${safeId}.ics"`,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'X-Robots-Tag': 'noindex, nofollow',
        });
        res.send(view.icsContent);
      } catch (error) {
        if (error instanceof NotFound || error instanceof Conflict) {
          res.status(404).type('html').send(renderGuestNotFoundPage());
          return;
        }
        logFailure('guest coordination ics export failed', error);
        res.status(404).type('html').send(renderGuestNotFoundPage());
      }
    });
  }
  // The portal used to live at /members.
  app.get(['/members', '/members/*path'], (_req, res) => res.redirect(302, '/account'));
}

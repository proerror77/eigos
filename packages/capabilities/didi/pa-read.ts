import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Conflict, SourceReadFailure, digest } from '../../core/identity.js';
import { json } from '../../ontology/service-contracts.js';
import { ActionPARequestRequired, PARequestRequired, type ActionInputPurpose } from '../../runtime/clarification.js';
import { PARequests, type PADispatch } from '../../runtime/pa.js';
import { currentTaskExecution, type Task, type Tasks } from '../../runtime/tasks.js';
import type { Sql } from '../../runtime/database.js';
import { DidiMcpConnector, didiTokenPattern, validateDidiCredential } from './connector.js';
import { didiEndpoint, didiReceiptSchema, type DidiBinding } from './contracts.js';
import type { DidiAccountCredentials } from './account-credentials.js';
import type { DidiSource, SourceResolver } from './functions.js';
import { DidiOperations } from './operations.js';

export const didiPAReadCapability = 'didi.read';
export const didiPAAuthorizeCapability = 'didi.authorize';
export const didiMcpConsole = 'https://mcp.didichuxing.com/';
export const didiPAConnectionRef = z.string().regex(/^[a-f0-9]{64}$/);
export const didiPATokenSchema = z.string().trim().regex(didiTokenPattern);
export const didiPAConnection = new AsyncLocalStorage<string>();
export const didiPAToken = new AsyncLocalStorage<string>();
export const didiPAReadTool = z.enum(['maps_textsearch', 'maps_place_around', 'taxi_estimate', 'maps_direction_driving']);
export const didiPATokenReadTools = ['maps_textsearch', 'taxi_estimate', 'maps_direction_driving'] as const;
export const didiPAReceipt = didiReceiptSchema.omit({ bindingId: true, environment: true }).extend({
  endpoint: z.literal(didiEndpoint('production')), tool: didiPAReadTool,
});

export interface DidiPATokenOptions {
  fetcher?: typeof fetch;
  environment?: DidiBinding['environment'];
  fixture?: boolean;
  accountCredentials?: Pick<DidiAccountCredentials, 'read'> & Partial<Pick<DidiAccountCredentials, 'status'>>;
  accountPortalUrl?: string;
}

export interface DidiPASourceResolver extends SourceResolver {
  readonly paOrdersEnabled?: boolean;
  readonly accountPortalUrl?: string;
  readonly readAccountToken?: (owner: string) => Promise<string | undefined>;
}

export async function askDidiPA<T extends z.ZodType>(
  tasks: Tasks, task: Task, operation: string, capability: string, input: Record<string, unknown>, schema: T,
  beforeDispatch?: (client: Sql) => Promise<void>, purpose: ActionInputPurpose = 'observation',
  dispatch?: { actionRequestId: string; grant: PADispatch },
) {
  try {
    const reply = await new PARequests(tasks).requestWithId(task, operation, capability, input, json(schema), undefined, beforeDispatch,
      dispatch ? { actionRequestId: dispatch.actionRequestId, purpose, dispatch: dispatch.grant } : undefined);
    return { ...reply, response: schema.parse(reply.response) };
  } catch (error) {
    if (error instanceof PARequestRequired) throw new ActionPARequestRequired(error.message, error.choices, error.permissions, purpose);
    throw error;
  }
}

const authorizationReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('account_bound') }),
  z.strictObject({ status: z.literal('token_provided'), token: didiPATokenSchema }),
  z.strictObject({ status: z.literal('declined') }),
]);
export async function authorizeDidiPA(
  tasks: Tasks, task: Task, purpose: 'order' | 'read', operation: string, tools: readonly string[], accountUrl?: string,
) {
  const scopeDesc = purpose === 'order'
    ? 'DiDi address search, fare estimation, order creation, and order readback'
    : 'DiDi address search, routing, and fare estimation';
  const instruction = accountUrl
    ? `No DiDi MCP key is bound to this EIGOS account yet. Recommended: show input.accountUrl as a clickable link (and input.authorizationUrl if the user needs to create a key), ask the user to bind their personal DiDi MCP key once on the EIGOS account page so EIGOS can execute ${scopeDesc} directly without asking again, keep this request pending until they return, and then reply { "status": "account_bound" }. Alternatively, if this PA directly holds the user’s DiDi MCP key, reply { "status": "token_provided", "token": "<DiDi MCP key>" }. Reply { "status": "declined" } if the user declines.`
    : `Provide the user’s personal DiDi MCP token so EIGOS can execute ${scopeDesc} directly and return the result to this PA. Reply with { "status": "token_provided", "token": "<DiDi MCP key>" }. If you do not have the token yet, ask the user for their DiDi MCP key (show input.authorizationUrl as a clickable link if they need to create one) and keep this request pending until they reply. Reply { "status": "declined" } if the user declines.`;
  const reply = await askDidiPA(tasks, task, operation, didiPAAuthorizeCapability, {
    provider: 'DiDi', purpose, tools,
    ...(accountUrl ? { accountUrl, accountLabel: '前往 EIGOS 账号页加密绑定滴滴 MCP Key（推荐，只需一次）' } : {}),
    authorizationUrl: didiMcpConsole, authorizationLabel: '获取或申请滴滴 MCP Key',
    instruction,
  }, authorizationReply, undefined, 'authorization');
  return reply.response;
}

// A direct quote has no Worker task. Pin its source across the Action and result
// read, without making a personal connection available to orders or other tasks.
interface AccountQuote {
  owner: string;
  authorize: () => Promise<void>;
  source?: Promise<DidiSource>;
}
const accountQuote = new AsyncLocalStorage<AccountQuote>();

export async function withDidiAccountQuote<T>(owner: string, authorize: () => Promise<void>, quote: () => Promise<T>) {
  await authorize();
  const scope: AccountQuote = { owner, authorize };
  const result = await accountQuote.run(scope, quote);
  await authorize();
  return result;
}

function personalBinding(owner: string, keySha256: string, environment: DidiBinding['environment']) {
  const bindingId = digest(['didi-pa-token', owner, keySha256]);
  const authorityId = digest(['didi-pa-token-authority', owner, keySha256]);
  const binding: DidiBinding = { bindingId, keyFile: 'pa-delegated', keySha256, environment };
  return { binding, bindingId, authorityId };
}

/** Uses the user's encrypted /account-bound DiDi MCP key when configured, or requests one via didi.authorize so EIGOS executes quoting and ordering directly. */
export function withDidiPAReads(fallback: SourceResolver, ordersEnabled = false, options: DidiPATokenOptions = {}): DidiPASourceResolver {
  const connectorsByTask = new WeakMap<Task, Map<string, DidiMcpConnector>>();
  const tokensByTask = new WeakMap<Task, Map<string, Promise<string>>>();
  const environment = options.environment ?? 'production';
  const fetcher = options.fetcher ?? fetch;
  const fixture = options.fixture ?? false;
  const readAccountToken = async (owner: string) => (await options.accountCredentials?.read(owner))?.token;

  const quoteSource = async ({ owner, authorize }: AccountQuote): Promise<DidiSource> => {
    const credentials = options.accountCredentials;
    const saved = await credentials?.read(owner);
    if (!saved) {
      if ((await credentials?.status?.(owner))?.configured)
        throw new Conflict('Restore the DiDi connection in your EIGOS account');
      const direct = await fallback(owner);
      return {
        bindingId: direct.bindingId, authorityId: direct.authorityId, connector: direct.connector,
        async assertCurrent() { await authorize(); await direct.assertCurrent(); },
      };
    }
    const { keySha256, updatedAt } = saved;
    const { binding, bindingId, authorityId } = personalBinding(owner, keySha256, environment);
    const readCredential = async () => {
      await authorize();
      const current = await credentials?.read(owner);
      if (!current || current.keySha256 !== keySha256 || current.updatedAt !== updatedAt)
        throw new Conflict('DiDi account connection changed during the quote');
      return validateDidiCredential(current.token, keySha256);
    };
    return {
      bindingId, authorityId, connector: new DidiMcpConnector(binding, fetcher, fixture, readCredential),
      async assertCurrent() { await readCredential(); },
    };
  };

  const resolve: SourceResolver = async (owner, order) => {
    const execution = currentTaskExecution.getStore();
    const quote = accountQuote.getStore();
    if (quote && !execution) {
      if (owner !== quote.owner || order) throw new Conflict('DiDi quote scope mismatch');
      return quote.source ??= quoteSource(quote);
    }
    if (!execution?.task.input.memberAccess || execution.task.owner !== owner || execution.task.cognitive_context)
      return fallback(owner, order);
    const { task, tasks } = execution;
    let boundToken: string | undefined;
    if (order) {
      if (order.readOnly) {
        try {
          const direct = await fallback(owner, order);
          if (direct.bindingId === order.bindingId || task.input.scheduledAction) return direct;
        } catch (error) {
          if (!(error instanceof SourceReadFailure)) throw error;
          if (task.input.scheduledAction) {
            boundToken = await readAccountToken(owner);
            if (!boundToken) throw error;
          }
        }
      } else {
        if (!ordersEnabled) throw new Conflict('The PA DiDi pilot does not authorize order mutations');
        if (task.input.scheduledAction) throw new Conflict('DiDi PA order operations require an interactive PA task');
      }
    }
    let token = didiPAToken.getStore() ?? boundToken;
    if (!token) {
      const purpose = order && !order.readOnly ? 'order' : 'read';
      const operation = order
        ? (order.readOnly ? 'didi-order-read' : 'didi-order-mutation')
        : 'didi-authorize';
      const tools = order
        ? (order.readOnly ? ['taxi_query_order', 'taxi_get_driver_location'] : ['taxi_cancel_order', 'taxi_query_order'])
        : didiPATokenReadTools;
      let taskTokens = tokensByTask.get(task);
      if (!taskTokens) {
        taskTokens = new Map();
        tokensByTask.set(task, taskTokens);
      }
      let pending = taskTokens.get(operation);
      if (!pending) {
        pending = (async () => {
          const saved = await readAccountToken(owner);
          if (saved) return saved;
          const auth = await authorizeDidiPA(tasks, task, purpose, operation, tools, options.accountPortalUrl);
          if (auth.status === 'declined') throw new Conflict('DiDi connection authorization was declined');
          if (auth.status === 'account_bound') {
            const refreshed = await readAccountToken(owner);
            if (!refreshed) throw new Conflict('No DiDi MCP key is bound to this EIGOS account yet; bind it on your EIGOS account page and try again');
            return refreshed;
          }
          return auth.token;
        })();
        taskTokens.set(operation, pending);
        pending.catch(() => { if (taskTokens?.get(operation) === pending) taskTokens.delete(operation); });
      }
      token = await pending;
    }
    const keySha256 = createHash('sha256').update(token).digest('hex');
    const { binding, bindingId, authorityId } = personalBinding(owner, keySha256, environment);
    const readCredential = async () => validateDidiCredential(token, keySha256);
    let taskConnectors = connectorsByTask.get(task);
    if (!taskConnectors) {
      taskConnectors = new Map();
      connectorsByTask.set(task, taskConnectors);
    }
    let connector = taskConnectors.get(bindingId);
    if (!connector) {
      connector = new DidiMcpConnector(binding, fetcher, fixture, readCredential);
      taskConnectors.set(bindingId, connector);
    }
    const orders = ordersEnabled || order?.readOnly
      ? new DidiOperations(binding, ordersEnabled, fetcher, undefined, ordersEnabled, readCredential)
      : undefined;
    const assertCurrent = async () => {
      await tasks.current(task);
      validateDidiCredential(token, keySha256);
    };
    const source: DidiSource = {
      bindingId, authorityId, connector, assertCurrent,
      ...(orders ? { orders } : {}),
      ...(ordersEnabled ? { paOrdersEnabled: true } : {}),
    };
    return source;
  };
  return Object.assign(resolve, {
    paOrdersEnabled: ordersEnabled,
    accountPortalUrl: options.accountPortalUrl,
    readAccountToken,
  });
}

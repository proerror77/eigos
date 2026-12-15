import express, { type Request } from 'express';
import { McpServer, type CallToolResult, type StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { z } from 'zod';
import { InvalidInput, NotFound, PermissionDenied, requireScope, type Principal } from '../../packages/core/identity.js';
import type { Config } from '../../packages/core/config.js';
import { foundryEnv } from '../../packages/core/env-compat.js';
import { ontologyName, type OntologyDocument } from '../../packages/ontology/schema.js';
import { Access } from '../../packages/runtime/access.js';
import { discoverOntology, discoveryOptions, ontologyIndex } from '../../packages/runtime/agent-catalogue.js';
import { configuredComponentSourceSecrets } from '../../packages/runtime/component-source-secrets.js';
import { ComputeRegistry } from '../../packages/runtime/compute-registry.js';
import { configuredDataConnectionOptions } from '../../packages/runtime/data-connections.js';
import type { Database, Sql } from '../../packages/runtime/database.js';
import type { InstalledRuntime } from '../../packages/runtime/installation.js';
import type { Metadata } from '../../packages/runtime/metadata.js';
import { Objects } from '../../packages/runtime/objects.js';
import { organizationIdSchema } from '../../packages/runtime/organizations.js';
import { OntologyServiceCache, ontologyServices } from '../../packages/runtime/services.js';
import { submitSchema, type Task, type Tasks } from '../../packages/runtime/tasks.js';
import type { HostAppOptions } from './host.js';
import {
  PeerA2AService,
  acceptPeerInviteInputSchema,
  cancelCoordinationSessionInputSchema,
  computeCoordinationProposalsInputSchema,
  confirmCoordinationProposalInputSchema,
  createPeerInviteInputSchema,
  discoverPeerAgentsInputSchema,
  proposeDinnerCoordinationInputSchema,
  requestPeerConnectionInputSchema,
  respondPeerConnectionInputSchema,
  submitCoordinationResponseInputSchema,
  upsertPeerProfileInputSchema,
  type VenueCandidate,
  type VenueDiscoveryProvider,
} from '../../packages/capabilities/peer-a2a/index.js';
import { mapPlaceResult } from '../../packages/ontology/maps.js';
import { orgScopedPeerCoordinationActions } from '../../packages/ontology/peer-a2a.js';
import { ACTION_EFFECT_BY_NAME } from '../../packages/solutions/eigos/definition.js';
import { registerServiceDiscovery, type DiscoveryContext } from './service-discovery.js';
import { publicError } from './public-error.js';

/**
 * Modeling and Ontology administration services exposed on `/mcp/builder` (spec section 6.8 & Appendix A).
 * Consumer and business Action execution tools live exclusively on `/mcp`.
 */
export const BUILDER_SERVICE_NAMES: ReadonlySet<string> = new Set([
  // Definitions & branches
  'workbench_access', 'raw_definition', 'function_versions', 'proposal_diff',
  'create_branch', 'get_branch', 'list_branches', 'update_branch',
  'prepare_branch', 'review_branch', 'merge_branch', 'rebase_branch', 'catch_up_branch',
  // Publishing & projects
  'publish_workflow', 'rollback_workflow', 'withdraw_workflow', 'publish_public_place', 'withdraw_public_place',
  'project', 'assign_project',
  // Packages & migrations
  'export_package', 'import_package', 'migrate_definitions', 'migrate_data', 'migration_receipt',
  // Semantic indexing
  'semantic_configure', 'semantic_index', 'semantic_status',
  'semantic_enable_auto_index', 'semantic_disable_auto_index',
  // Source indexing, inbound ingestion, time series & materialization
  'submit_index', 'index_status', 'retry_index', 'cancel_index',
  'change_consumer_lag',
  'create_inbound_listener', 'list_inbound_listeners', 'revoke_inbound_listener', 'inbound_listener_deliveries',
  'submit_stream_batch', 'ingest_time_series',
  'materialize', 'read_materialization', 'materialized_links',
  // Entities, policies & views
  'bind_entity', 'entity_history', 'edit_policy', 'save_object_view',
  // Evaluation
  'trial_candidate_scenarios', 'evaluation_suites', 'evaluation_cases_from_set',
  'save_evaluation_suite', 'run_evaluation_suite', 'promote_evaluation_candidate',
  'provision_scenario_evaluations', 'provision_eigos_automations',
  // Machinery modeling & reviews
  'machinery_processes', 'machinery_analysis', 'ingest_machinery_history',
  'save_machinery_cases', 'machinery_propose_model', 'save_machinery_review',
  'machinery_reviews', 'machinery_review', 'run_machinery_review',
  'machinery_next_actions', 'machinery_replan_changes', 'machinery_rule_bindings',
  'refresh_machinery_proposal_evidence', 'watch_machinery_process', 'cancel_machinery_watch',
  'subscribe_changes', 'list_change_subscriptions', 'cancel_change_subscription',
  // Compute & ML Model Lifecycle Registry
  'register_compute_endpoint', 'list_compute_endpoints', 'set_compute_endpoint_status',
  'probe_compute_endpoint', 'invoke_compute_endpoint', 'get_compute_invocation',
  'list_compute_invocations', 'complete_compute_invocation', 'reconcile_compute_invocation',
  'register_training_run', 'complete_training_run', 'get_training_run', 'list_training_runs',
  'register_model_artifact', 'get_model_artifact', 'list_model_artifacts',
  'bind_endpoint_model', 'rollback_endpoint_model', 'list_endpoint_model_bindings',
  'record_compute_outcome', 'list_compute_outcomes', 'summarize_compute_outcomes',
]);

const discoverySchema = discoveryOptions.extend({ ontology: z.string().optional() });
const mcpDescription = 'Without arguments it returns a compact index of resource names by kind. Use query to find up to 16 resources by name or description, then names to read exact contracts.';
const requestIdJsonSchema: Record<string, unknown> = {
  type: 'string',
  minLength: 1,
  maxLength: 200,
  description: 'Stable caller-supplied idempotency key for this Action execution.',
};

const DESTRUCTIVE_ACTION_EFFECTS = new Set([
  'external_mutation',
  'payment',
  'cancellation',
  'irreversible_commit',
  'internal_destructive',
]);

const OPEN_WORLD_ACTION_EFFECTS = new Set([
  'external_mutation',
  'payment',
  'cancellation',
  'external_read',
]);

export interface ConsumerToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export function classifyConsumerActionAnnotations(
  action: Pick<OntologyDocument['actionTypes'][number], 'effects' | 'typeClasses' | 'rules'> & { apiName?: string },
  backingFunction?: Pick<OntologyDocument['functionTypes'][number], 'source' | 'typeClasses'>,
): ConsumerToolAnnotations {
  const effectTags = (action.typeClasses ?? [])
    .filter(tag => tag.kind === 'effect')
    .map(tag => tag.name);
  if (effectTags.length === 0 && action.apiName) {
    const pinnedEffect = ACTION_EFFECT_BY_NAME.get(action.apiName);
    if (pinnedEffect) effectTags.push(pinnedEffect);
  }
  const hasDeclaredEffects = Boolean(action.effects?.length);
  const hasDestructiveRule = Boolean(
    action.rules?.some(rule => rule.op === 'deleteObject' || rule.op === 'applyScenario'),
  );
  const destructiveHint = hasDeclaredEffects
    || hasDestructiveRule
    || effectTags.some(name => DESTRUCTIVE_ACTION_EFFECTS.has(name));
  const openWorldHint = hasDeclaredEffects
    || Boolean(backingFunction?.source)
    || effectTags.some(name => OPEN_WORLD_ACTION_EFFECTS.has(name));
  return {
    readOnlyHint: false,
    destructiveHint,
    idempotentHint: true,
    openWorldHint,
  };
}

export function classifyConsumerFunctionAnnotations(
  fn: Pick<OntologyDocument['functionTypes'][number], 'source' | 'typeClasses'>,
): ConsumerToolAnnotations {
  const hasExternalReadTag = Boolean(
    fn.typeClasses?.some(tag => tag.kind === 'effect' && OPEN_WORLD_ACTION_EFFECTS.has(tag.name)),
  );
  return {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: Boolean(fn.source) || hasExternalReadTag,
  };
}

function normalizeJsonSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(normalizeJsonSchemaNode);
  if (!node || typeof node !== 'object') return node;

  const input = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === '$schema') continue;
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const normalizedProps: Record<string, unknown> = {};
      for (const [propKey, propSchema] of Object.entries(value as Record<string, unknown>)) {
        normalizedProps[propKey] = normalizeJsonSchemaNode(propSchema);
      }
      out[key] = normalizedProps;
    } else if (key === 'patternProperties' || key === '$defs' || key === 'definitions') {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        out[key] = Object.fromEntries(
          Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, normalizeJsonSchemaNode(v)]),
        );
      }
    } else if (key === 'items' || key === 'additionalProperties' || key === 'anyOf' || key === 'oneOf' || key === 'allOf' || key === 'prefixItems') {
      out[key] = normalizeJsonSchemaNode(value);
    } else {
      out[key] = structuredClone(value);
    }
  }

  if (Array.isArray(out.required) && out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)) {
    const props = out.properties as Record<string, unknown>;
    const required = (out.required as unknown[]).filter((name): name is string => {
      if (typeof name !== 'string') return false;
      const prop = props[name];
      return !(prop && typeof prop === 'object' && !Array.isArray(prop) && Object.hasOwn(prop, 'default'));
    });
    if (required.length > 0) {
      out.required = required;
    } else {
      delete out.required;
    }
  }

  return out;
}

export function normalizeOntologyInputJsonSchema(
  rawSchema: Record<string, unknown>,
  objectParameters?: Record<string, string>,
  concreteTypesFor?: (targetType: string) => readonly string[] | undefined,
): Record<string, unknown> {
  const normalized = (normalizeJsonSchemaNode(rawSchema) ?? { type: 'object', properties: {} }) as Record<string, unknown>;
  if (!objectParameters || Object.keys(objectParameters).length === 0) {
    return normalized;
  }

  const annotateObjectRef = (schema: Record<string, unknown>, targetType: string): Record<string, unknown> => {
    const concrete = concreteTypesFor?.(targetType);
    const hint = concrete?.length
      ? `ObjectRef implementing ${targetType} ({ type, id }; allowed types: ${concrete.join(', ')}).`
      : `ObjectRef for ${targetType} ({ type: "${targetType}", id }).`;
    const copy: Record<string, unknown> = { ...schema };
    if (typeof copy.description !== 'string' || !copy.description.trim()) {
      copy.description = hint;
    }
    if (copy.properties && typeof copy.properties === 'object' && !Array.isArray(copy.properties)) {
      const props = { ...(copy.properties as Record<string, unknown>) };
      if (props.type && typeof props.type === 'object' && !Array.isArray(props.type)) {
        const typeProp = { ...(props.type as Record<string, unknown>) };
        if (typeof typeProp.description !== 'string') {
          typeProp.description = concrete?.length
            ? `Concrete ObjectType implementing ${targetType}: ${concrete.join(', ')}.`
            : `ObjectType API name ("${targetType}").`;
        }
        props.type = typeProp;
      }
      copy.properties = props;
    }
    return copy;
  };

  if (normalized.type === 'object' || (normalized.properties && typeof normalized.properties === 'object')) {
    const props = normalized.properties && typeof normalized.properties === 'object' && !Array.isArray(normalized.properties)
      ? { ...(normalized.properties as Record<string, unknown>) }
      : {};
    for (const [paramName, targetType] of Object.entries(objectParameters)) {
      const existing = props[paramName];
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
        props[paramName] = annotateObjectRef(existing as Record<string, unknown>, targetType);
      } else {
        props[paramName] = annotateObjectRef({
          type: 'object',
          properties: {
            type: { type: 'string', minLength: 1 },
            id: { type: 'string', minLength: 1 },
          },
          required: ['type', 'id'],
          additionalProperties: false,
        }, targetType);
      }
    }
    normalized.properties = props;
  }
  return normalized;
}

function buildOntologyInputValidator(rawParameters: Record<string, unknown>): z.ZodType<Record<string, unknown>> {
  try {
    return z.fromJSONSchema(rawParameters as Parameters<typeof z.fromJSONSchema>[0]) as z.ZodType<Record<string, unknown>>;
  } catch {
    return z.record(z.string(), z.unknown());
  }
}

export function buildConsumerActionInputSchema(
  rawParameters: Record<string, unknown>,
  objectParameters?: Record<string, string>,
  concreteTypesFor?: (targetType: string) => readonly string[] | undefined,
): StandardSchemaWithJSON<{ requestId: string; input: Record<string, unknown> }, { requestId: string; input: Record<string, unknown> }> {
  const inputValidator = buildOntologyInputValidator(rawParameters);
  const acceptsEmpty = inputValidator.safeParse({}).success;
  const normalizedInput = normalizeOntologyInputJsonSchema(rawParameters, objectParameters, concreteTypesFor);
  const outerZod = z.strictObject({
    requestId: submitSchema.shape.requestId,
    input: acceptsEmpty ? inputValidator.default({}) : inputValidator,
  });
  const outerJsonSchema: Record<string, unknown> = {
    type: 'object',
    properties: {
      requestId: requestIdJsonSchema,
      input: normalizedInput,
    },
    required: acceptsEmpty ? ['requestId'] : ['requestId', 'input'],
    additionalProperties: false,
  };
  return {
    '~standard': {
      version: 1,
      vendor: 'eigos-ontology-json-schema',
      jsonSchema: {
        input: () => outerJsonSchema,
        output: () => outerJsonSchema,
      },
      validate: value => outerZod['~standard'].validate(value),
    },
  };
}

export function buildConsumerFunctionInputSchema(
  rawParameters: Record<string, unknown>,
): StandardSchemaWithJSON<{ input: Record<string, unknown> }, { input: Record<string, unknown> }> {
  const inputValidator = buildOntologyInputValidator(rawParameters);
  const acceptsEmpty = inputValidator.safeParse({}).success;
  const normalizedInput = normalizeOntologyInputJsonSchema(rawParameters);
  const outerZod = z.strictObject({
    input: acceptsEmpty ? inputValidator.default({}) : inputValidator,
  });
  const outerJsonSchema: Record<string, unknown> = {
    type: 'object',
    properties: {
      input: normalizedInput,
    },
    ...(acceptsEmpty ? {} : { required: ['input'] }),
    additionalProperties: false,
  };
  return {
    '~standard': {
      version: 1,
      vendor: 'eigos-ontology-json-schema',
      jsonSchema: {
        input: () => outerJsonSchema,
        output: () => outerJsonSchema,
      },
      validate: value => outerZod['~standard'].validate(value),
    },
  };
}

function profileInstructionsFor(
  agentProfiles: readonly { instructions?: readonly { action?: string; function?: string; text: string }[] }[] | undefined,
  kind: 'action' | 'function',
  apiName: string,
): string {
  if (!agentProfiles?.length) return '';
  const notes: string[] = [];
  for (const profile of agentProfiles) {
    for (const hint of profile.instructions ?? []) {
      if ((kind === 'action' ? hint.action : hint.function) === apiName) {
        notes.push(hint.text);
      }
    }
  }
  return notes.join(' ');
}

function extractParameterNames(schema: Record<string, unknown>): string[] {
  const names: string[] = [];
  if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
    names.push(...Object.keys(schema.properties as Record<string, unknown>));
  }
  for (const branchKey of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = schema[branchKey];
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        if (branch && typeof branch === 'object' && !Array.isArray(branch)) {
          names.push(...extractParameterNames(branch as Record<string, unknown>));
        }
      }
    }
  }
  return names;
}

function summarizeParameters(parameters: Record<string, unknown>, objectParameters?: Record<string, string>): string {
  const keys = [...extractParameterNames(parameters), ...Object.keys(objectParameters ?? {})];
  if (keys.length === 0) return '';
  const unique = [...new Set(keys)];
  return ` Parameters: ${unique.join(', ')}.`;
}

export interface ConsumerMcpContext {
  server: McpServer;
  db: Database;
  tasks: Tasks;
  metadata: Metadata;
  capabilities: InstalledRuntime;
  p: Principal;
  response: (operation: () => Promise<unknown>) => Promise<CallToolResult>;
  authorize: (client: Sql) => Promise<void>;
  publicTask: (task: Task) => unknown;
  publicUrl?: string;
  allowLoopbackHttp?: boolean;
  venueDiscovery?: VenueDiscoveryProvider;
}

function needsDynamicTools(body: unknown, matches: (name: string) => boolean): boolean {
  if (!body || typeof body !== 'object') return false;
  if (Array.isArray(body)) return body.some(item => needsDynamicTools(item, matches));
  const message = body as { method?: unknown; params?: { name?: unknown } };
  if (message.method === 'tools/list') return true;
  if (message.method === 'tools/call') {
    const name = message.params?.name;
    return typeof name === 'string' && matches(name);
  }
  return false;
}

/**
 * Registers consumer-grade Ontology MCP tools for Beta / member accounts:
 * - `cancel_task` for cancelling pending or awaiting-input tasks with active-account authorization
 * - Per-Action `action_<ApiName>` tools for every Action authorized by `Access.load(db, p)`
 * - Per-Function `function_<apiName>` tools for every read-only Function authorized by `Access.load(db, p)`
 *
 * Because `BusinessAdapter.registerTools` is invoked synchronously before `await server.connect(transport)`,
 * dynamic Ontology tool registration hooks into `server.connect` / `transport.handleRequest` so only
 * `tools/list` and `action_*` / `function_*` tool calls load live permissions and the active published
 * `Eigos` release — keeping `get_task` and other calls at zero extra DB overhead.
 */
export function registerConsumerMcpTools(ctx: ConsumerMcpContext): void {
  const { server, db, tasks, p, response, authorize, publicTask } = ctx;

  server.registerTool('cancel_task', {
    description: 'Cancel a pending, working, or awaiting-input task owned by this account.',
    inputSchema: z.strictObject({ taskId: z.uuid() }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, ({ taskId }) => response(async () => {
    await db.transaction(client => authorize(client));
    return publicTask(await tasks.cancel(p, taskId));
  }));

  registerServiceDiscovery(ctx);
  registerPeerConsumerTools(ctx);

  onToolRequest(server, name => name.startsWith('action_') || name.startsWith('function_'),
    () => registerAuthorizedOntologyTools(ctx));
}

export function registerOperatorDiscovery(ctx: DiscoveryContext) {
  onToolRequest(ctx.server, name => name === 'discover_capabilities' || name === 'describe_capability', async () => {
    // Legacy operator grants can outlive account approval. Omit discovery on
    // list and call in that case, without disabling the operator's other tools.
    try {
      await ctx.db.transaction(client => ctx.authorize(client));
    } catch (error) {
      if (error instanceof PermissionDenied) return;
      throw error;
    }
    registerServiceDiscovery(ctx, 'operator');
  });
}

function onToolRequest(server: McpServer, matches: (name: string) => boolean, register: () => Promise<void>) {
  let dynamicRegistered = false;
  const ensureDynamic = async () => {
    if (dynamicRegistered) return;
    dynamicRegistered = true;
    await register();
  };

  const originalConnect = server.connect.bind(server);
  server.connect = async (transport) => {
    const candidate = transport as unknown as {
      handleRequest?: (req: unknown, res: unknown, parsedBody?: unknown) => Promise<void>;
    };
    if (typeof candidate.handleRequest === 'function') {
      const originalHandle = candidate.handleRequest.bind(transport);
      candidate.handleRequest = async (req, res, parsedBody) => {
        if (needsDynamicTools(parsedBody, matches)) {
          await ensureDynamic();
        }
        return originalHandle(req, res, parsedBody);
      };
    } else {
      await ensureDynamic();
    }
    return originalConnect(transport);
  };
}

function buildAmapVenueDiscovery(ctx: ConsumerMcpContext): VenueDiscoveryProvider {
  const { db, metadata, capabilities, p } = ctx;
  return {
    async discoverVenues(query): Promise<VenueCandidate[]> {
      try {
        const [access, model] = await Promise.all([Access.load(db, p), metadata.active('Eigos')]);
        access.function(model, 'searchMapPlaces');
        const keyword = query.preferredCuisines.length > 0
          ? `${query.preferredCuisines[0]} 餐厅`
          : query.district
            ? `${query.district} 餐厅`
            : '餐厅';
        const raw = await capabilities.functions.invoke(model, 'searchMapPlaces', {
          query: keyword,
          city: query.city,
        }, {
          principal: p,
          objects: new Objects(db, model, access),
          signal: AbortSignal.timeout(5_000),
        });
        const parsed = mapPlaceResult.safeParse(raw);
        if (!parsed.success || parsed.data.places.length === 0) return [];
        const fallbackPrice = query.maxBudgetMinor ?? 18_000;
        const limit = Math.min(12, Math.max(1, query.limit ?? 10));
        return parsed.data.places.slice(0, limit).map((place) => ({
          id: `amap:${place.id}`,
          name: place.name,
          city: place.city ?? query.city,
          ...(place.district ? { district: place.district } : {}),
          ...(place.address ? { address: place.address } : {}),
          cuisines: query.preferredCuisines.length > 0 ? [query.preferredCuisines[0]!] : [],
          allergens: [],
          tags: [],
          estimatedPerPersonMinor: fallbackPrice,
          currency: query.currency,
          ...(place.point ? { lat: place.point.latitude, lng: place.point.longitude } : {}),
          provider: 'Amap',
          bookingUrl: `https://ditu.amap.com/place/${encodeURIComponent(place.id)}`,
        }));
      } catch {
        return [];
      }
    },
  };
}

function registerPeerConsumerTools(ctx: ConsumerMcpContext): void {
  const { server, db, metadata, p, response, authorize, publicUrl, allowLoopbackHttp } = ctx;
  const peerService = new PeerA2AService(db, {
    publicUrl,
    allowLoopbackHttp,
    metadata,
    venueDiscovery: ctx.venueDiscovery ?? buildAmapVenueDiscovery(ctx),
  });

  const requireMember = async (scope: 'tasks:read' | 'tasks:write') => {
    requireScope(p, scope);
    await db.transaction((client) => authorize(client));
  };

  server.registerTool('peer_register_profile', {
    description: 'Register or update your EIGOS Peer A2A handle, display name, discoverability, capabilities, optional A2A push endpoint, and default coarse area or dietary preferences.',
    inputSchema: upsertPeerProfileInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => response(async () => {
    await requireMember('tasks:write');
    return peerService.upsertPeerProfile(p.owner, input);
  }));

  server.registerTool('peer_create_invite', {
    description: 'Generate a one-time peer connection invite code and link (stored only as a SHA-256 digest).',
    inputSchema: createPeerInviteInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (input) => response(async () => {
    await requireMember('tasks:write');
    return peerService.createPeerInvite(p.owner, input);
  }));

  server.registerTool('peer_accept_invite', {
    description: 'Redeem a one-time peer invite code to establish a mutually consented peer connection.',
    inputSchema: acceptPeerInviteInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (input) => response(async () => {
    await requireMember('tasks:write');
    return peerService.acceptPeerInvite(p.owner, input);
  }));

  server.registerTool('peer_request_connection', {
    description: 'Request a bidirectional peer connection with an exact handle whose discoverability permits direct requests.',
    inputSchema: requestPeerConnectionInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => response(async () => {
    await requireMember('tasks:write');
    return peerService.requestPeerConnection(p.owner, input);
  }));

  server.registerTool('peer_respond_connection', {
    description: 'Accept, decline, block, or revoke a peer connection.',
    inputSchema: respondPeerConnectionInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => response(async () => {
    await requireMember('tasks:write');
    return peerService.respondPeerConnection(p.owner, input);
  }));

  server.registerTool('peer_discover_agents', {
    description: 'Discover consented peer agents by capability or query. Returns only handle, display name, capabilities, delivery mode, and city.',
    inputSchema: discoverPeerAgentsInputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => response(async () => {
    await requireMember('tasks:read');
    return peerService.discoverPeerAgents(p.owner, input);
  }));

  server.registerTool('peer_propose_dinner', {
    description: 'Create a multi-user dinner coordination session inviting consented peers and/or generating one-time external guest links.',
    inputSchema: proposeDinnerCoordinationInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, (input) => response(async () => {
    await requireMember('tasks:write');
    return peerService.proposeDinnerCoordination(p.owner, input);
  }));

  server.registerTool('peer_list_coordinations', {
    description: 'List active peer coordination sessions in your hosted inbox (Mode 1 delivery).',
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, () => response(async () => {
    await requireMember('tasks:read');
    return peerService.listPendingCoordinations(p.owner);
  }));

  server.registerTool('peer_respond_coordination', {
    description: 'Submit your privacy-bounded free windows, dietary preferences, and coarse area (or decline) for a coordination session.',
    inputSchema: submitCoordinationResponseInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => response(async () => {
    await requireMember('tasks:write');
    return peerService.submitCoordinationResponse(p.owner, input);
  }));

  server.registerTool('peer_compute_proposals', {
    description: 'Compute deterministic Top-3 dinner proposals with canonical SHA-256 termsDigest values for a coordination session. When venueCandidates is omitted, automatically discovers venues around the multi-party midpoint via Amap with graceful fallback.',
    inputSchema: computeCoordinationProposalsInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, (input) => response(async () => {
    await requireMember('tasks:write');
    return peerService.computeProposals(p.owner, input);
  }));

  server.registerTool('peer_confirm_coordination', {
    description: 'Confirm an exact proposal termsDigest. Unanimous confirmation locks the session and emits an RFC 5545 .ics calendar artifact and Route 1 handoffs.',
    inputSchema: confirmCoordinationProposalInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => response(async () => {
    await requireMember('tasks:write');
    return peerService.confirmCoordinationProposal(p.owner, input);
  }));

  server.registerTool('peer_cancel_coordination', {
    description: 'Cancel a coordination session you host.',
    inputSchema: cancelCoordinationSessionInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, (input) => response(async () => {
    await requireMember('tasks:write');
    return peerService.cancelCoordinationSession(p.owner, input);
  }));
}

async function registerAuthorizedOntologyTools(ctx: ConsumerMcpContext): Promise<void> {
  const { server, db, tasks, metadata, capabilities, p, response, authorize, publicTask } = ctx;
  const [access, model] = await Promise.all([Access.load(db, p), metadata.active('Eigos')]);
  const document = access.describe(model, true);
  const fnByName = new Map(document.functionTypes.map(fn => [fn.apiName, fn]));
  const concreteTypesFor = (targetType: string): readonly string[] | undefined =>
    model.interfaces.has(targetType) ? model.concreteTypes(targetType) : undefined;

  for (const action of document.actionTypes) {
    if (orgScopedPeerCoordinationActions.has(action.apiName)) continue;
    const toolName = `action_${action.apiName}`;
    const guidance = profileInstructionsFor(document.agentProfiles, 'action', action.apiName);
    const paramHint = summarizeParameters(action.parameters, action.objectParameters);
    const description = [action.description, guidance].filter(Boolean).join(' ') + paramHint;
    const backingFunction = action.function
      ? (fnByName.get(action.function) ?? model.functions.get(action.function))
      : undefined;

    server.registerTool(toolName, {
      description,
      inputSchema: buildConsumerActionInputSchema(action.parameters, action.objectParameters, concreteTypesFor),
      annotations: classifyConsumerActionAnnotations(action, backingFunction),
    }, ({ requestId, input }) => response(async () => publicTask(
      await tasks.submit(
        p,
        { requestId, message: `Execute ${action.apiName}` },
        { actionInvocation: { action: { action: action.apiName, input } }, authorize },
      ),
    )));
  }

  for (const fn of document.functionTypes) {
    if (fn.edits) continue;
    const toolName = `function_${fn.apiName}`;
    const guidance = profileInstructionsFor(document.agentProfiles, 'function', fn.apiName);
    const paramHint = summarizeParameters(fn.parameters);
    const description = [fn.description, guidance].filter(Boolean).join(' ') + paramHint;

    server.registerTool(toolName, {
      description,
      inputSchema: buildConsumerFunctionInputSchema(fn.parameters),
      annotations: classifyConsumerFunctionAnnotations(fn),
    }, ({ input }) => response(async () => {
      requireScope(p, 'tasks:read');
      await db.transaction(client => authorize(client));
      const [liveAccess, liveModel] = await Promise.all([Access.load(db, p), metadata.active('Eigos')]);
      liveAccess.function(liveModel, fn.apiName);
      if (liveModel.functions.get(fn.apiName)?.edits) {
        throw new PermissionDenied('Editing Functions must be called through a published Action');
      }
      const result = await capabilities.functions.invoke(liveModel, fn.apiName, input, {
        principal: p,
        objects: new Objects(db, liveModel, liveAccess),
        signal: AbortSignal.timeout(30000),
      });
      if (!await liveAccess.canReturn(liveAccess.dataRequirements())) {
        throw new PermissionDenied('Result permissions changed');
      }
      return result;
    }));
  }
}

/**
 * Resolves the target Ontology service map for `/mcp/builder`, validating `_ontology`
 * against the canonical `ontologyName` pattern (`/^[A-Za-z][A-Za-z0-9]*$/`, max 80)
 * BEFORE calling `serviceCache.get(...)` so malformed inputs never churn `OntologyServiceCache`.
 */
export function resolveBuilderServiceNamespace<T>(
  serviceCache: { get(name: string): T },
  defaultServices: T,
  rawOntology: unknown,
): T {
  if (rawOntology === undefined) return defaultServices;
  return serviceCache.get(ontologyName.parse(rawOntology));
}

/**
 * Mounts `/mcp/builder` for first-party operator modeling & Ontology administration.
 * Rejects Beta / member tokens (`memberAccess` or `memberAudience`) with 403 and
 * exposes only builder/modeling `ontology_*` services plus read-only `describe_ontology`.
 */
export function mountBuilderMcp(
  app: express.Express,
  config: Config,
  db: Database,
  metadata: Metadata,
  capabilities: InstalledRuntime,
  principal: (request: Request) => Principal,
  options?: Pick<HostAppOptions, 'dataConnections' | 'compute' | 'maxCachedOntologies' | 'workflowLlmDriver'>,
): void {
  const configuredDataConnections = options?.dataConnections
    ?? configuredDataConnectionOptions({
      FOUNDRY_PIPELINE_SNAPSHOT_DIR: config.EIGOS_PIPELINE_SNAPSHOT_DIR,
      FOUNDRY_PIPELINE_INPUT_ROOTS: config.EIGOS_PIPELINE_INPUT_ROOTS,
      FOUNDRY_COMPONENT_SOURCE_SECRETS_FILE: foundryEnv('COMPONENT_SOURCE_SECRETS_FILE'),
      FOUNDRY_COMPONENT_SOURCE_SECRETS_KEY_FILE: foundryEnv('COMPONENT_SOURCE_SECRETS_KEY_FILE'),
    });
  const computeSecrets = options?.compute?.secrets
    ?? configuredDataConnections?.secrets
    ?? configuredComponentSourceSecrets();
  const computeRegistry = new ComputeRegistry(db, {
    secrets: computeSecrets,
    allowLocalHttp: options?.compute?.allowLocalHttp ?? configuredDataConnections?.allowLocalHttp,
    dnsLookup: options?.compute?.dnsLookup ?? configuredDataConnections?.dnsLookup,
  });
  const serviceOptions = {
    ...(configuredDataConnections ? { dataConnections: configuredDataConnections } : {}),
    computeRegistry,
    ...(options?.workflowLlmDriver ? { workflowLlmDriver: options.workflowLlmDriver } : {}),
  };
  const serviceCache = new OntologyServiceCache(
    'Eigos',
    name => ontologyServices(db, metadata, capabilities, capabilities.functions, capabilities.effects, capabilities.actions, name, serviceOptions),
    options?.maxCachedOntologies,
  );
  const services = serviceCache.defaultServices;

  app.get('/mcp/builder', (_req, res) => res.set('Allow', 'POST').sendStatus(405));
  app.post('/mcp/builder', async (req, res) => {
    const p = principal(req);
    if (p.memberAccess || p.memberAudience) {
      res.status(403).json({
        error: 'Builder MCP requires a first-party operator token',
        reason: 'client_not_allowed',
      });
      return;
    }

    const readScope = p.scopes.includes('ontology:read');
    const matchesOperator = (binding: string | undefined) =>
      Boolean(p.clientId && p.scopes.includes('tasks:read') && binding === `${p.clientId}:${p.owner}`);

    const server = new McpServer(
      { name: 'eigos-builder', version: '0.2.0' },
      { instructions: 'EIGOS Builder MCP for first-party operators: Ontology definitions, branches, releases, indexing, evaluation, Machinery, and Compute/ML lifecycle. Business Actions are executed on /mcp.' },
    );

    const response = async (operation: () => Promise<unknown>): Promise<CallToolResult> => {
      try {
        const result = await operation();
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        const { status, message, requestId } = publicError(error);
        return {
          isError: true,
          content: [{ type: 'text', text: requestId ? `${message} (request ID: ${requestId})` : message }],
          structuredContent: { status, error: message, ...(requestId ? { requestId } : {}) },
        };
      }
    };

    server.registerTool('describe_ontology', {
      description: 'Inspect published Ontology definitions. ' + mcpDescription,
      inputSchema: discoverySchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, ({ ontology, query, names }) => response(async () => {
      if (!readScope) {
        const operatorCatalog = (ontology ?? 'Eigos') === 'Eigos' && matchesOperator(config.EIGOS_MCP_OPERATOR_CATALOG);
        if (!operatorCatalog) requireScope(p, 'ontology:read');
      }
      if (query && names) throw new InvalidInput('Provide either query or names');
      const [access, model] = await Promise.all([Access.load(db, p), metadata.active(ontology)]);
      if (!readScope) access.require('Eigos', 'view_definition', 'Eigos');
      const document = access.describe(model, false);
      return query || names ? discoverOntology(model, document, { query, names }) : ontologyIndex(model, document);
    }));

    for (const [name, service] of services) {
      if (service.httpOnly || !BUILDER_SERVICE_NAMES.has(name)) continue;
      server.registerTool('ontology_' + name, {
        description: service.description,
        inputSchema: service.mcpInputSchema,
        annotations: {
          readOnlyHint: !service.write,
          destructiveHint: service.write,
          openWorldHint: false,
        },
      }, input => response(() => {
        const { _ontology, _organization, ...args } = input as {
          _ontology?: unknown;
          _organization?: unknown;
          [key: string]: unknown;
        };
        const selected = resolveBuilderServiceNamespace(serviceCache, services, _ontology);
        const org = _organization !== undefined ? organizationIdSchema.parse(_organization) : undefined;
        const operation = selected.get(name);
        if (!operation || operation.httpOnly) throw new NotFound('Ontology service is unavailable');
        if (!readScope && operation.invokeForMcpOperator && matchesOperator(config.EIGOS_MCP_OPERATOR_MACHINERY)) {
          return operation.invokeForMcpOperator(p, args, org);
        }
        return operation.invoke(p, args, org);
      }));
    }

    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    res.on('close', () => { void server.close(); });
    await transport.handleRequest(req, res, req.body);
  });
}

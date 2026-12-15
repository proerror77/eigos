import { completeWithActionRequestSchema } from '../../packages/ontology/invocation.js';
import { SHOPIFY_AGENT_PROFILE_PATH, shopifyCatalogProfile } from '../../packages/capabilities/shopify/read-only.js';
import type { RuntimeExtensions } from '../../packages/runtime/extensions.js';
import { restaurantSearchInput, restaurantVenueType, restaurantVenueRecord, visitInput } from '../../packages/ontology/restaurant-services.js';
import { amapRide, amapRideInput } from '../../packages/ontology/amap-ride.js';
import { HotelWorkflows } from '../../packages/capabilities/services/hotel-workflows.js';
import { amendMapPlace } from '../../packages/capabilities/amap/task-correction.js';
import { configuredCapabilities } from '../../packages/capabilities/index.js';
import { configuredDidiAccountCredentials } from '../../packages/capabilities/didi/account-credentials.js';
import { withDidiAccountQuote } from '../../packages/capabilities/didi/pa-read.js';
import type { SourceResolver } from '../../packages/capabilities/didi/functions.js';
import { PeerA2AService, createLiveVenueDiscoveryProvider } from '../../packages/capabilities/peer-a2a/index.js';
import { z } from 'zod';
import { Conflict, InvalidInput, PermissionDenied, requireScope, type Principal } from '../../packages/core/identity.js';
import type { Config } from '../../packages/core/config.js';
import { Access } from '../../packages/runtime/access.js';
import { Objects } from '../../packages/runtime/objects.js';
import type { Metadata, PublishedOntology } from '../../packages/runtime/metadata.js';
import type { Database } from '../../packages/runtime/database.js';
import { Tasks, taskPlaceAmendmentSchema, placeSelectionSchema, taskInputAnswerSchema, submitSchema, routeInputSchema } from '../../packages/runtime/tasks.js';
import { withoutExternalDispatch } from '../../packages/runtime/external-operations.js';
import { mountWorkbench } from './workbench.js';
import { mountWorkbenchLiveStream } from './workbench-live.js';
import { mountAccountPortal, type AccountPortalPeerA2A, type auth0AccountLogin } from './account-portal.js';
import { auth0Management, type Auth0Management } from './auth0-management.js';
import { verifier, type VerifyToken } from './auth.js';
import { createHostApp, type BusinessAdapter, type HostAppOptions } from './host.js';
import { eigosAgentCard } from './a2a-eigos.js';
import { mountBuilderMcp, registerConsumerMcpTools, registerOperatorDiscovery } from './mcp-consumer.js';
import { registerRideCard, rideCardInstructions } from './ride-card.js';

const didiQuote = {
  action: 'EstimateRide', prepare: 'prepareRideInquiry', read: 'readRideEstimates', parameter: 'request',
} as const;
const amapQuote = { ...amapRide, parameter: 'plan' } as const;
const rideQuoteRequestSchema = completeWithActionRequestSchema.pick({ requestId: true }).extend({
  ontology: z.literal('Eigos').optional(),
  action: z.union([z.strictObject({
    interface: z.strictObject({ type: z.literal('RideInquiry'), action: z.literal('estimate'), implementation: z.literal('RideRequest') }),
    input: routeInputSchema,
  }), z.strictObject({
    interface: z.strictObject({ type: z.literal(amapRide.interface), action: z.literal('estimate'), implementation: z.literal(amapRide.object) }),
    input: amapRideInput,
  })]),
  read: z.union([
    z.strictObject({ function: z.literal(didiQuote.read), resultParameter: z.literal(didiQuote.parameter) }),
    z.strictObject({ function: z.literal(amapQuote.read), resultParameter: z.literal(amapQuote.parameter) }),
  ]),
});
const rideQuoteInstructions = `When available, start with discover_capabilities and describe_capability for flight, hotel, restaurant and ride fare inquiries. For fare-only queries with known pickup, destination and city, use complete_with_action in the current conversation. Use DiDi for an unspecified provider and ${amapRide.interface}.estimate when the user requests Amap. Pass the confirmed venue names and report the provider result. If the Action needs a more specific place, ask for it before retrying. Use submit_task for general or incomplete travel requests.`;

const paTravelInstructions = [
  'For user-authorized travel reminders, keep the object reference from StartCalendarJourney or StartFlightWatch.',
  'Use your own PA notification capability and the channel selected by the user. EIGOS owns travel scheduling and computes notices.',
  'When EIGOS sends a travel_reminder event, use its authoritative reference, version, and operation. Keep only the newest version and withdraw pending notices on withdraw.',
  'Use readCalendarJourney, readFlightWatch or readDidiRideWatch via evaluate_ontology for independent readback with the original typed reference.',
  'If EIGOS requests calendar.journey.read, respond to the original taskId and requestId with only the required source fields.',
  'Withdraw pending notifications when the current reminder or alert is null. Discard expired calendar timing using validUntil.',
  'Report notification delivery only after your PA channel confirms it.',
].join(' ');

type EigosGatewayConfig = Config & {
  EIGOS_AMAP_RIDE_CONNECTION_FILE?: string;
  EIGOS_QWEATHER_CONNECTION_FILE?: string;
  EIGOS_ACCOUNT_CREDENTIALS_SECRET?: string;
  EIGOS_AUTH0_FEDERATED_LOGOUT?: string;
};

export function createApp(config: EigosGatewayConfig, db: Database, source: SourceResolver, verify: VerifyToken = verifier(config), extensions: RuntimeExtensions = {},
  providerFetch: { amapFetch?: typeof fetch; amapRideFetch?: typeof fetch; qweatherFetch?: typeof fetch; variFlightFetch?: typeof fetch; calendarFetch?: typeof fetch; travelPAFetch?: typeof fetch;
    dianpingFetch?: typeof fetch; tableCheckFetch?: typeof fetch; marketplaceFetch?: typeof fetch; localDeliveryFetch?: typeof fetch;
    accountLogin?: ReturnType<typeof auth0AccountLogin>; management?: Auth0Management } = {},
  options?: HostAppOptions) {
  const { accountLogin, management, ...fetchers } = providerFetch;
  const capabilities = configuredCapabilities(db, config, extensions, source, fetchers);
  const result = buildEigosApp(config, db, capabilities, verify, accountLogin, management, options, fetchers.amapFetch);
  return { ...result, capabilities };
}

export function eigosApp(config: EigosGatewayConfig, db: Database, capabilities: import('../../packages/runtime/installation.js').InstalledRuntime,
  options?: HostAppOptions) {
  return buildEigosApp(config, db, capabilities, verifier(config), undefined, undefined, options);
}

function buildEigosApp(config: EigosGatewayConfig, db: Database, capabilities: import('../../packages/runtime/installation.js').InstalledRuntime,
  verify = verifier(config), accountLogin?: ReturnType<typeof auth0AccountLogin>, management?: Auth0Management, options?: HostAppOptions,
  amapFetch?: typeof fetch) {
  const amendPlace = (tasks: Tasks, metadata: Metadata, p: Principal, id: string, raw: unknown) => {
    const input = taskPlaceAmendmentSchema.parse(raw);
    return 'source' in input ? amendMapPlace(tasks, metadata, capabilities.functions, p, id, input) : tasks.amendPlace(p, id, input);
  };
  const adapter: BusinessAdapter = {
    instructions(member, quoteOnly) {
      const taskInstructions = member ? `Start with discover_capabilities for flight, hotel, restaurant and ride fare inquiries. Use describe_capability for the authorized invocation and describe_ontology for other business Actions. Discovery does not verify supplier availability. Keep the original task ID. When it is waiting for your PA, use respond_to_task with its exact request ID and response schema. For didi.authorize, if input.accountUrl is provided, prefer directing the user to bind their DiDi MCP key once on input.accountUrl (and show input.authorizationUrl if they need to create a key), keep the request pending while they bind it, and reply { "status": "account_bound" } once they return. If this PA directly holds the user's DiDi MCP key, you may instead reply { "status": "token_provided", "token": "<DiDi MCP key>" }. EIGOS then executes the DiDi search, fare estimate, or ride order directly and returns the result. For ride.confirm_immediate_order, get human confirmation of the exact current fare and vehicle before EIGOS places the order. ${paTravelInstructions}` : paTravelInstructions;
      return [quoteOnly ? rideQuoteInstructions : '', taskInstructions, rideCardInstructions].filter(Boolean).join(' ');
    },
    card: eigosAgentCard(config.PUBLIC_URL, capabilities),
    profile(app) {
      app.get(SHOPIFY_AGENT_PROFILE_PATH, (_req, res) => res.json(shopifyCatalogProfile()));
    },
    mountPortal: (app, members) => {
      const rawDidiCredentials = configuredDidiAccountCredentials(db, {
        credentialsSecret: config.EIGOS_ACCOUNT_CREDENTIALS_SECRET ?? process.env.EIGOS_ACCOUNT_CREDENTIALS_SECRET,
        portalSecret: config.EIGOS_PORTAL_SECRET ?? process.env.EIGOS_PORTAL_SECRET,
      });
      const didiCredentials = rawDidiCredentials
        ? {
            status: (owner: string) => db.withOwner(owner, () => rawDidiCredentials.status(owner)),
            save: (owner: string, rawToken: string) => db.withOwner(owner, () => rawDidiCredentials.save(owner, rawToken)),
            remove: (owner: string) => db.withOwner(owner, () => rawDidiCredentials.remove(owner)),
          }
        : undefined;
      const sharedVenueDiscovery = createLiveVenueDiscoveryProvider({
        betaConnectionFile: config.EIGOS_BETA_AMAP_CONNECTION_FILE,
        fetcher: amapFetch,
      });
      const rawPeerA2A = new PeerA2AService(db, {
        publicUrl: config.PUBLIC_URL,
        allowLoopbackHttp: db.sandboxEnabled,
        venueDiscovery: sharedVenueDiscovery,
      });
      const ownerPeerA2A = (owner: string) =>
        config.EIGOS_AMAP_CONNECTION_FILE
          ? new PeerA2AService(db, {
              publicUrl: config.PUBLIC_URL,
              allowLoopbackHttp: db.sandboxEnabled,
              venueDiscovery: createLiveVenueDiscoveryProvider({
                connectionFile: config.EIGOS_AMAP_CONNECTION_FILE,
                connectionOwner: owner,
                betaConnectionFile: config.EIGOS_BETA_AMAP_CONNECTION_FILE,
                fetcher: amapFetch,
              }),
            })
          : rawPeerA2A;
      const peerA2A: AccountPortalPeerA2A = {
        getPeerProfile: (owner) => db.withOwner(owner, () => rawPeerA2A.getPeerProfile(owner)),
        upsertPeerProfile: (owner, input) => db.withOwner(owner, () => rawPeerA2A.upsertPeerProfile(owner, input)),
        createPeerInvite: (owner, input) => db.withOwner(owner, () => rawPeerA2A.createPeerInvite(owner, input)),
        acceptPeerInvite: (owner, input) => db.withOwner(owner, () => rawPeerA2A.acceptPeerInvite(owner, input)),
        requestPeerConnection: (owner, input) => db.withOwner(owner, () => rawPeerA2A.requestPeerConnection(owner, input)),
        respondPeerConnection: (owner, input) => db.withOwner(owner, () => rawPeerA2A.respondPeerConnection(owner, input)),
        listPeerConnections: (owner) => db.withOwner(owner, () => rawPeerA2A.listPeerConnections(owner)),
        proposeDinnerCoordination: (owner, input) => db.withOwner(owner, () => rawPeerA2A.proposeDinnerCoordination(owner, input)),
        listPendingCoordinations: (owner) => db.withOwner(owner, () => rawPeerA2A.listPendingCoordinations(owner)),
        getCoordinationSession: (owner, sessionId) => db.withOwner(owner, () => rawPeerA2A.getCoordinationSession(owner, sessionId)),
        computeCoordinationProposals: (owner, input) => db.withOwner(owner, () => ownerPeerA2A(owner).computeCoordinationProposals(owner, input)),
        computeProposals: (owner, input) => db.withOwner(owner, () => ownerPeerA2A(owner).computeProposals(owner, input)),
        confirmCoordinationProposal: (owner, input) => db.withOwner(owner, () => rawPeerA2A.confirmCoordinationProposal(owner, input)),
        cancelCoordinationSession: (owner, input) => db.withOwner(owner, () => rawPeerA2A.cancelCoordinationSession(owner, input)),
        readGuestCoordinationByToken: (token) => rawPeerA2A.readGuestCoordinationByToken(token),
        submitGuestCoordinationResponse: (token, input) => rawPeerA2A.submitGuestCoordinationResponse(token, input),
        confirmGuestCoordinationProposal: (token, input) => rawPeerA2A.confirmGuestCoordinationProposal(token, input),
      };
      return mountAccountPortal(app, config, members, accountLogin, management ?? auth0Management(config), didiCredentials, peerA2A);
    },
    mountWorkbench: app => mountWorkbench(app, config, verify),
    submitDescription: 'Submit a natural-language goal. To batch rapid messages, pass the same conversationId from your chat host and a distinct, stable requestId per message. Set learnHotelWorkflow when asked to learn and save a hotel itinerary, or replayHotelWorkflow with a saved ID and new date when asked to reuse one. Forward the goal without proposing tool steps. PA information requests resume on the original task.',
    validateQuote(model, selected) {
      const action = model.action(selected);
      const contract = selected === amapQuote.action ? amapQuote : selected === didiQuote.action ? didiQuote : undefined;
      if (!contract || action.function !== contract.prepare || action.rules?.length || action.effects?.length)
        throw new PermissionDenied('The published quote-only Action is unavailable');
    },
    taskRead: name => ['readCalendarJourney', 'readFlightWatch', 'readDidiRideWatch'].includes(name),
    mountTasks(app, tasks, metadata, principal, publicTask) {
      const hotelWorkflows = new HotelWorkflows(db, metadata, capabilities.functions, capabilities.actions);
      app.post('/tasks/:id/hotel-simulation-approval', async (req, res) => {
        res.json(await hotelWorkflows.approve(principal(req), { ...req.body, taskId: req.params.id }));
      });
      app.post('/tasks/:id/places', async (req, res) => res.json(publicTask(await tasks.selectPlaces(principal(req), String(req.params.id), req.body))));
      app.post('/tasks/:id/input', async (req, res) =>
        res.json(publicTask(await tasks.answerInput(principal(req), String(req.params.id), req.body))));
      app.post('/tasks/:id/place-amendment', async (req, res) =>
        res.json(publicTask(await amendPlace(tasks, metadata, principal(req), String(req.params.id), req.body))));
      mountWorkbenchLiveStream(app, db, metadata, tasks, capabilities, principal, publicTask);
      mountBuilderMcp(app, config, db, metadata, capabilities, principal, options);
    },
    registerTools({ server, tasks, metadata, p, member, quoteOnly, response, publicTask, authorize, completeQuote }) {
      const readRideCardFunction = async (fnName: 'readRideEstimates' | 'readDidiRideWatch', input: Record<string, unknown>) => {
        if (member) await db.transaction(client => authorize(client));
        if (!p.scopes.includes('tasks:read')) requireScope(p, 'ontology:read');
        const model = await metadata.active('Eigos');
        const access = await Access.load(db, p, undefined, [model.document.id]);
        access.function(model, fnName);
        const result = await capabilities.functions.invoke(model, fnName, input, {
          principal: p,
          objects: new Objects(db, model, access),
          signal: AbortSignal.timeout(30000),
        });
        if (!await access.canReturn(access.dataRequirements())) throw new PermissionDenied('Result permissions changed');
        return result;
      };
      // Keep the existing operator catalog's client/owner boundary. The host checks
      // the legacy OAuth audience and both task scopes before entering this path.
      const catalogQuote = quoteOnly && config.OAUTH_MEMBER_MCP_CLIENT_ID && !p.memberAudience && p.clientId &&
        config.EIGOS_MCP_OPERATOR_CATALOG === `${p.clientId}:${p.owner}`;
      const withQuoteSource = <T>(read: () => Promise<T>) =>
        catalogQuote && config.EIGOS_DIDI_PA_READS_ENABLED === 'true'
          ? withDidiAccountQuote(p.owner, () => db.transaction(client => authorize(client)), read)
          : read();
      registerRideCard(server, {
        task: async id => {
          if (member) await db.transaction(client => authorize(client));
          return publicTask(await tasks.get(p, id));
        },
        quote: request => withQuoteSource(() => readRideCardFunction('readRideEstimates', { request })),
        watch: watch => readRideCardFunction('readDidiRideWatch', { watch }),
      });
      if (catalogQuote)
        registerOperatorDiscovery({ server, db, metadata, p, response, authorize });
      if (quoteOnly) server.registerTool('complete_with_action', {
        description: `Return a DiDi or Amap fare estimate in one call for named places and known cities. Use RideInquiry for DiDi and ${amapRide.interface} for Amap.`,
        inputSchema: rideQuoteRequestSchema,
      }, input => response(async () => {
        const contract = input.action.interface.type === amapRide.interface ? amapQuote : didiQuote;
        if (input.read.function !== contract.read || input.read.resultParameter !== contract.parameter)
          throw new InvalidInput('Use the read Function published for this ride quote Action');
        return contract === didiQuote ? withQuoteSource(() => completeQuote(input)) : completeQuote(input);
      }));
      if (member) {
        registerConsumerMcpTools({
          server,
          db,
          tasks,
          metadata,
          capabilities,
          p,
          response,
          authorize,
          publicTask,
          publicUrl: config.PUBLIC_URL,
          allowLoopbackHttp: db.sandboxEnabled,
          venueDiscovery: createLiveVenueDiscoveryProvider({
            connectionFile: config.EIGOS_AMAP_CONNECTION_FILE,
            connectionOwner: p.owner,
            betaConnectionFile: config.EIGOS_BETA_AMAP_CONNECTION_FILE,
            fetcher: amapFetch,
          }),
        });
        server.registerTool('select_task_places', {
          description: 'Confirm the original task’s current place candidates after the user has reviewed them.',
          inputSchema: z.strictObject({ taskId: z.uuid(), places: placeSelectionSchema }),
        }, ({ taskId, places }) => response(async () => {
          await db.transaction(client => authorize(client));
          return publicTask(await tasks.selectPlaces(p, taskId, places));
        }));
        server.registerTool('supply_task_input', {
          description: 'Supply a requested city or endpoint, or retry a supplier read when the original task permits it.',
          inputSchema: z.strictObject({ taskId: z.uuid(), answer: taskInputAnswerSchema }),
        }, ({ taskId, answer }) => response(async () => {
          await db.transaction(client => authorize(client));
          return publicTask(await tasks.answerInput(p, taskId, answer));
        }));
      } else {
        const hotelWorkflows = new HotelWorkflows(db, metadata, capabilities.functions);
        server.registerTool('list_learned_hotel_workflows', {
          description: 'Find previously saved hotel itinerary workflows for the signed-in owner. To reuse, submit a task with the workflow ID and the new check-in date. Every proposal needs separate approval in EIGOS.',
          inputSchema: z.strictObject({}),
        }, () => response(() => hotelWorkflows.list(p)));
        server.registerTool('select_task_places', { description: 'Confirm endpoints from the original task’s current candidates. Present their formal names and addresses to the user. A PA may select a previously confirmed address; if uncertain it must ask the user.', inputSchema: z.strictObject({ taskId: z.uuid(), places: placeSelectionSchema }) }, input => response(async () => publicTask(await tasks.selectPlaces(p, input.taskId, input.places))));
        server.registerTool('supply_task_input', {
          description: 'Supply the city, pickup or destination requested by the original Action. Retry only when the task explicitly returns retry-source.',
          inputSchema: z.strictObject({ taskId: z.uuid(), answer: taskInputAnswerSchema }),
        }, input => response(async () => publicTask(await tasks.answerInput(p, input.taskId, input.answer))));
        server.registerTool('amend_task_place', {
          description: 'Continue the original task with a user-confirmed endpoint. For ride Actions use an address or landmark and pass keep if the unchanged side has multiple candidates. For an older Amap clarification use the confirmed Amap place ID, a fresh request ID and the original task updatedAt. Restore a canceled task only with specific user authorization.',
          inputSchema: z.strictObject({ taskId: z.uuid(), amendment: taskPlaceAmendmentSchema }),
        }, input => response(async () => publicTask(await amendPlace(tasks, metadata, p, input.taskId, input.amendment))));
      }
      const restaurantAccess = async (provider: 'Amap' | 'TableCheck') => {
        requireScope(p, 'tasks:read');
        requireScope(p, 'tasks:write');
        const access = await Access.load(db, p), model = await metadata.active('Eigos');
        access.source(model, provider);
        return { access, model };
      };
      const completeRestaurantRead = async (access: Access, model: PublishedOntology, requestId: string,
        operation: 'search' | 'availability', input: Record<string, unknown>) => {
        const contract = operation === 'search'
          ? { type: 'RestaurantDiscovery', action: 'search', implementation: 'RestaurantSearchResult',
              actionName: 'FindRestaurants', function: 'findRestaurants', read: 'readRestaurantSearch', resultParameter: 'search' }
          : { type: 'RestaurantVisitReview', action: 'review', implementation: 'RestaurantVisitOption',
              actionName: 'ReviewRestaurantVisit', function: 'reviewRestaurantVisit', read: 'readRestaurantVisit', resultParameter: 'visit' };
        const { type, action, implementation } = contract;
        const selected = capabilities.actions.resolve(access, model, { interface: { type, action, implementation }, input });
        const definition = model.action(selected.action);
        if (selected.action !== contract.actionName || definition.function !== contract.function || definition.effects?.length)
          throw new Conflict('The published restaurant query is unavailable');
        const result = await withoutExternalDispatch(() => capabilities.actions.complete(access, model, selected, requestId,
          { function: contract.read, resultParameter: contract.resultParameter }, undefined, AbortSignal.timeout(30000),
          member ? { authorize: authorize } : {}));
        if (!await access.canReturn(access.dataRequirements())) throw new PermissionDenied('Result permissions changed');
        return result;
      };
      server.registerTool('search_restaurants', {
        description: member ? 'Find Amap restaurant listings and addresses by city and keyword.' :
          'Find Amap restaurant listings or TableCheck venues by city and keyword. Amap is the default. Preserve the returned TableCheck venue ID for an availability query.',
        inputSchema: restaurantSearchInput.pick({ city: true, query: true, limit: true })
          .extend({ requestId: submitSchema.shape.requestId, provider: (member ? z.literal('Amap') : z.enum(['Amap', 'TableCheck'])).optional() }),
      }, ({ requestId, provider = 'Amap', ...input }) => response(async () => {
        const { access, model } = await restaurantAccess(provider);
        if (provider === 'Amap') access.function(model, 'searchMapPlaces');
        return completeRestaurantRead(access, model, requestId, 'search', { ...input, providers: [provider] });
      }));
      if (!member) server.registerTool('check_restaurant_availability', {
        description: 'Read TableCheck availability for a venue returned by search_restaurants, on an exact local date and for a specified party size. Reuse the same request ID to read the original result.',
        inputSchema: visitInput.pick({ date: true, partySize: true })
          .extend({ venueId: z.string().regex(/^[a-f0-9]{64}$/), requestId: submitSchema.shape.requestId }),
      }, ({ requestId, venueId, ...input }) => response(async () => {
        const { access, model } = await restaurantAccess('TableCheck');
        const venue = { type: restaurantVenueType, id: venueId };
        const snapshot = await new Objects(db, model, access).read(venue);
        if (restaurantVenueRecord.parse(snapshot.properties).provider !== 'TableCheck')
          throw new InvalidInput('Use the venue ID returned from a TableCheck search');
        return completeRestaurantRead(access, model, requestId, 'availability', { ...input, venue, channel: 'provider' });
      }));
    },
  };
  return createHostApp(config, db, capabilities, 'Eigos', verify, adapter, options);
}

import { z } from 'zod';
import { NotFound, PermissionDenied, requireScope } from '../../packages/core/identity.js';
import { amapRide } from '../../packages/ontology/amap-ride.js';
import { restaurantSearchInput, restaurantSearchType } from '../../packages/ontology/restaurant-services.js';
import { travelOfferSources } from '../../packages/ontology/services.js';
import type { OntologyDocument } from '../../packages/ontology/schema.js';
import { submitSchema } from '../../packages/runtime/tasks.js';
import { Access } from '../../packages/runtime/access.js';
import type { ConsumerMcpContext } from './mcp-consumer.js';

interface Route {
  type: string;
  implementation: string;
  operation: 'search' | 'estimate';
  action: string;
  handler: string;
  source: string;
  sourceRead?: string;
  read: string;
  parameter: string;
}

interface Service {
  id: string;
  name: string;
  description: string;
  tags: string[];
  matches: RegExp;
  routes: Route[];
}

function travelRoutes(type: 'HotelSearch' | 'FlightSearch'): Route[] {
  return travelOfferSources.filter(service => service.searchInterface === type).map(service => ({
    type, implementation: service.result, operation: 'search', action: service.action, handler: service.search,
    source: service.provider, sourceRead: service.read, read: 'readServiceSearch', parameter: 'search',
  }));
}

// Public product vocabulary. Neither a skill on an Agent Card nor a keyword match grants execution.
export const inquiryServices: Service[] = [
  {
    id: 'travel.flight.search', name: 'Flight search · 机票查询',
    description: 'Find dated flights and displayed fares. No booking, payment or ticket issuance.',
    tags: ['机票', '航班', '飞机', 'flight', 'airfare'],
    matches: /机票|航班|飞机|飞往|飞到|飞去|飞(?!猪)[\p{Script=Han}]{2}|\b(?:flights?|flying|fly|airfares?|air tickets?)\b/u,
    routes: travelRoutes('FlightSearch'),
  },
  {
    id: 'travel.hotel.search', name: 'Hotel search · 酒店查询',
    description: 'Find hotel offers by place, check-in date, nights and adults. Rates do not guarantee availability.',
    tags: ['酒店', '住宿', '住两晚', 'hotel', 'lodging'],
    matches: /酒店|住宿|住哪|宾馆|民宿|旅馆|客房|房价|住[上个]?([一两二三四五六七八九十几多]+|[0-9]+)[晚夜天]|\b(?:hotels?|lodging|stay|accommodation)\b/u,
    routes: travelRoutes('HotelSearch'),
  },
  {
    id: 'dining.restaurant.search', name: 'Restaurant search · 餐厅查询',
    description: 'Find restaurants by city, name or cuisine. Results do not confirm table availability.',
    tags: ['餐厅', '餐馆', '吃饭', 'restaurant', 'dining'],
    matches: /餐厅|餐馆|咖啡店|咖啡馆|饭店|吃饭|吃什么|想吃|美食|寿司|火锅|早[餐饭]|午[餐饭]|晚[餐饭]|\b(?:restaurants?|coffee shops?|cafés?|cafes?|dining|dinner|lunch|breakfast|sushi|eat)\b/u,
    routes: [{ type: 'RestaurantDiscovery', implementation: restaurantSearchType, operation: 'search',
      action: 'FindRestaurants', handler: 'findRestaurants', source: 'Amap', sourceRead: 'searchMapPlaces', read: 'readRestaurantSearch', parameter: 'search' }],
  },
  {
    id: 'mobility.ride.quote', name: 'Ride quote · 打车估价',
    description: 'Estimate a ride fare between confirmed endpoints. No car is dispatched.',
    tags: ['打车估价', '打车', '车费', 'ride', 'taxi'],
    matches: /打[个辆]?车|车费|车价|出租车|网约车|滴滴|接送机|接机|送机|\b(?:rides?|taxis?|cabs?|didi|airport transfer)\b/u,
    routes: [
      { type: 'RideInquiry', implementation: 'RideRequest', operation: 'estimate',
        action: 'EstimateRide', handler: 'prepareRideInquiry', source: 'Didi', read: 'readRideEstimates', parameter: 'request' },
      { type: amapRide.interface, implementation: amapRide.object, operation: 'estimate',
        action: amapRide.action, handler: amapRide.prepare, source: amapRide.source, read: amapRide.read, parameter: 'plan' },
    ],
  },
];

export function matchInquiries(query?: string) {
  if (!query) return inquiryServices;
  const text = query.normalize('NFKC').trim().toLowerCase();
  // Do not substitute an inquiry for a transaction or an existing order status.
  // Refundable offers and explicit no-purchase instructions are search qualifiers.
  const requests = text
    .replace(/免费取消|可取消|(?:不需要|不要|不用|不必|不)(?:出票|退票|退款|取消|改签)|\bfree cancellation\b/gu, '')
    .split(/[，,；;。！？!?]|然后|顺便|再帮我|\b(?:and then|and|but)\b(?=\s+(?:find|search|show|check|compare|estimate|quote|book|cancel|skip|do not)\b)/u)
    .filter(part =>
      !/(?:不要|不用|不必|别|无需)(?:再|帮我)?(?:查|找|搜|看|比价|估价)|\b(?:skip|exclude|(?:do not|don’t|don't) (?:find|search|check|show|estimate))\b/u.test(part) &&
      !/订单|出票|退票|退款|取消|改签|\b(?:status|refund|cancel|reschedule)\b/u.test(part) &&
      (!/预订|预定|[订买购][个一两家间张票房酒机餐座位]|叫车|下单|付款|支付|\b(?:book|reserve|pay|purchase|buy)\b/u.test(part) ||
       /只查|查询|搜[索一下]|多少钱|比价|估价|不[要用]?(?:预订|下单|付款)|\b(?:search|find|estimate|quote|compare)\b/u.test(part)));
  return inquiryServices.filter(service => text === service.id || requests.some(part => service.matches.test(part)));
}

function recipe(document: OntologyDocument, route: Route) {
  const object = document.objectTypes.find(item => item.apiName === route.implementation);
  const mapping = object?.interfaces[route.type]?.actions[route.operation];
  const constraint = document.interfaceTypes.find(item => item.apiName === route.type)?.actions[route.operation];
  const action = document.actionTypes.find(item => item.apiName === route.action);
  const read = document.functionTypes.find(item => item.apiName === route.read);
  if (!constraint || mapping?.action !== route.action || !action || action.function !== route.handler ||
      action.effects?.length || action.rules?.length || !read || read.edits ||
      !Object.hasOwn(read.parameters.properties ?? {}, route.parameter)) return;

  // The member route authorizes Amap city search, not arbitrary providers or nearby search.
  const inputSchema = structuredClone(constraint.parameters);
  if (route.action === 'FindRestaurants' && typeof inputSchema.properties === 'object' && inputSchema.properties) {
    for (const field of ['providers', 'center', 'radiusMeters']) Reflect.deleteProperty(inputSchema.properties, field);
  }
  return {
    tool: 'complete_with_action',
    source: route.source,
    action: { interface: { type: route.type, action: route.operation, implementation: route.implementation } },
    inputSchema,
    read: { function: read.apiName, resultParameter: route.parameter },
  };
}

// The legacy task client can only invoke ride Actions directly. Do not
// suggest an Action for a trip request or promise a task ID for a direct read.
function operatorRecipes(id: string, routes: NonNullable<ReturnType<typeof recipe>>[]) {
  if (!routes.length) return [];
  if (id === 'travel.flight.search' || id === 'travel.hotel.search') {
    return [{ tool: 'submit_task', sources: routes.map(route => route.source),
      inputSchema: z.toJSONSchema(submitSchema.pick({ requestId: true, message: true })) }];
  }
  if (id === 'dining.restaurant.search') {
    return [{ tool: 'search_restaurants', source: 'Amap',
      inputSchema: z.toJSONSchema(restaurantSearchInput.pick({ city: true, query: true, limit: true })
        .extend({ requestId: submitSchema.shape.requestId, provider: z.literal('Amap').optional() }), { io: 'input' }) }];
  }
  return id === 'mobility.ride.quote' ? routes : [];
}

function operatorInstructions(tool: string) {
  const common = 'Use one stable requestId per inquiry. Report only observed results and supplier outcomes. Never book, order or pay.';
  if (tool === 'submit_task') return `Send the inquiry as a natural-language message to submit_task. Include travel dates and locations. Poll get_task({taskId: returned id}) on the same task. ${common}`;
  if (tool === 'search_restaurants') return `Call search_restaurants with city and query. Read its response directly. ${common}`;
  return `Choose one recipe. Call complete_with_action with action: {interface: recipe.action.interface, input: values matching recipe.inputSchema}, and read: recipe.read. Read the quote directly. ${common}`;
}

export type DiscoveryContext = Pick<ConsumerMcpContext, 'server' | 'db' | 'p' | 'response' | 'authorize' | 'metadata'>;

export function registerServiceDiscovery({ server, db, p, response, authorize, metadata }: DiscoveryContext, mode: 'member' | 'operator' = 'member') {
  const catalogue = async () => {
    requireScope(p, 'tasks:read');
    await db.transaction(client => authorize(client));
    const [access, model] = await Promise.all([Access.load(db, p), metadata.active('Eigos')]);
    if (mode === 'operator') access.require('Eigos', 'view_definition', 'Eigos');
    const document = access.describe(model, true);

    const describe = (service: Service) => {
      const routes = service.routes.flatMap(route => {
        if (!p.scopes.includes('tasks:write')) return [];
        const details = recipe(document, route);
        if (!details) return [];
        try {
          access.action(model, route.action);
          access.function(model, route.read);
          access.source(model, route.source);
          if (route.sourceRead) access.function(model, route.sourceRead);
        } catch (error) {
          if (error instanceof PermissionDenied) return [];
          throw error;
        }
        return [details];
      });
      const { id, name, description } = service;
      const recipes = mode === 'operator' ? operatorRecipes(id, routes) : routes;
      return {
        id, name, description,
        access: recipes.length ? 'permitted' : 'access_required',
        supplierAvailability: 'unverified',
        recipes,
      };
    };
    return { version: document.version, definition: model.digest, describe };
  };

  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  server.registerTool('discover_capabilities', {
    description: 'Start here to discover flight, hotel, restaurant and ride fare inquiries. Omit query for the full list or supply a Chinese or English goal. No supplier call, reservation or payment.',
    inputSchema: z.strictObject({ query: z.string().trim().min(1).max(1000).optional() }), annotations,
  }, ({ query }) => response(async () => {
    const { version, definition, describe } = await catalogue();
    return {
      version, definition,
      capabilities: matchInquiries(query).map(service => {
        const { recipes: _, ...summary } = describe(service);
        return summary;
      }),
      next: 'Use describe_capability with a permitted id. Matches are inquiries only. Supplier access and live results are checked during execution.',
    };
  }));
  server.registerTool('describe_capability', {
    description: 'Get the currently authorized inquiry inputs and execution options for one id from discover_capabilities.',
    inputSchema: z.strictObject({ id: z.string().trim().min(1).max(120) }), annotations,
  }, ({ id }) => response(async () => {
    const { version, definition, describe } = await catalogue();
    const service = inquiryServices.find(item => item.id === id);
    if (!service) throw new NotFound('Unknown inquiry capability');
    const result = describe(service);
    return {
      version, definition, ...result,
      next: !result.recipes.length ? 'No inquiry route is available to this account. Do not attempt execution.'
        : mode === 'operator' ? operatorInstructions(result.recipes[0]!.tool)
        : 'Choose one recipe. Call complete_with_action with a unique stable requestId, action: {interface: recipe.action.interface, input: values matching recipe.inputSchema}, and read: recipe.read. Poll get_task({taskId: returned id}) on that same task. Ask for missing details. If input-required, follow the original task request. Report supplier outcomes and evidence. Never book, order or pay.',
    };
  }));
}

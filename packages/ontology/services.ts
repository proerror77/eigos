import { z } from 'zod';
import {
  defineLink,
  defineObject,
  defineProperties,
  identityMap,
  jsonSchema,
  optionalPropertyNames,
  shortText,
  toFunctionName,
} from './primitives.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';
import {
  attachServiceInput,
  commonOffer,
  eventFacts,
  hotelFacts,
  fliggyHotelFacts,
  flightFacts,
  productFacts,
  marketplaceFacts,
  marketplaceComparisonInput,
  marketplaceComparisonOutcomes,
  marketplacePriceGroup,
  readMarketplaceComparisonInput,
  marketplaceObservation,
  marketplacePurchaseFacts,
  prepareMarketplacePurchaseInput,
  readMarketplacePurchaseInput,
  eventSearchInput,
  hotelSearchInput,
  flightSearchInput,
  productSearchInput,
  serviceObservation,
  fliggyAccessMode,
  fliggyHotelObservation,
  fliggyFlightObservation,
  readServiceInput,
  readServiceSearchPagesInput,
  readTravelOfferSearchInput,
  travelOfferSearchInput,
  travelOfferSearchOutcomes,
  time,
  evidence,
} from './service-contracts.js';

export const searchLinkRole = (resultType: string) => toFunctionName(resultType);

/** Business interfaces are shared; these are the concrete source implementations. */
const searchContracts = {
  EventSearch: eventSearchInput,
  HotelSearch: hotelSearchInput,
  ProductSearch: productSearchInput,
};
const coreServiceCatalog = [
  {
    provider: 'Luma',
    object: 'LumaEvent',
    result: 'LumaEventSearch',
    searchInterface: 'EventSearch',
    source: 'LumaEvents',
    read: 'readLumaEvents',
    search: 'searchLumaEvents',
    action: 'SearchLumaEvents',
    parameters: eventSearchInput,
    facts: eventFacts,
    observation: serviceObservation,
  },
  {
    provider: 'RollingGo',
    object: 'RollingGoHotelOffer',
    result: 'RollingGoHotelSearch',
    searchInterface: 'HotelSearch',
    source: 'RollingGoHotels',
    read: 'readRollingGoHotels',
    search: 'searchRollingGoHotels',
    action: 'SearchRollingGoHotels',
    parameters: hotelSearchInput,
    facts: hotelFacts,
    observation: serviceObservation,
  },
  {
    provider: 'Shopify',
    object: 'ShopifyProductOffer',
    result: 'ShopifyProductSearch',
    searchInterface: 'ProductSearch',
    source: 'ShopifyProducts',
    read: 'readShopifyProducts',
    search: 'searchShopifyProducts',
    action: 'SearchShopifyProducts',
    parameters: productSearchInput,
    facts: productFacts,
    observation: serviceObservation,
  },
] as const;
const fliggyServiceCatalog = [
  {
    provider: 'Fliggy',
    object: 'FliggyHotelOffer',
    result: 'FliggyHotelSearch',
    searchInterface: 'HotelSearch',
    source: 'FliggyHotels',
    read: 'readFliggyHotels',
    search: 'searchFliggyHotels',
    action: 'SearchFliggyHotels',
    parameters: hotelSearchInput,
    facts: fliggyHotelFacts,
    observation: fliggyHotelObservation,
    terms: 'FlyAI finds hotels by place and dates. Use CNY. Adults is requested occupancy and FlyAI has not verified it. Keep masked and starting prices as displayed.',
  },
  {
    provider: 'Fliggy',
    object: 'FliggyFlightOffer',
    result: 'FliggyFlightSearch',
    searchInterface: 'FlightSearch',
    source: 'FliggyFlights',
    read: 'readFliggyFlights',
    search: 'searchFliggyFlights',
    action: 'SearchFliggyFlights',
    parameters: flightSearchInput,
    facts: flightFacts,
    observation: fliggyFlightObservation,
    terms: 'FlyAI returns dated flight candidates with local times and displayed fares. Passenger totals, taxes, seats and fare terms require provider confirmation.',
  },
] as const;
export const marketplaceServiceCatalog = [
  {
    provider: 'Taobao',
    object: 'TaobaoProductOffer',
    result: 'TaobaoProductSearch',
    searchInterface: 'ProductSearch',
    source: 'TaobaoProducts',
    read: 'readTaobaoProducts',
    search: 'searchTaobaoProducts',
    action: 'SearchTaobaoProducts',
    prepare: 'prepareTaobaoPurchase',
    purchase: 'PrepareTaobaoPurchase',
    parameters: productSearchInput,
    facts: marketplaceFacts,
    observation: marketplaceObservation,
    terms: 'Search the eligible Taobao and Tmall affiliate catalog in CN. Prices are reference amounts; inventory, options and checkout total require buyer verification.',
  },
  {
    provider: 'JD',
    object: 'JdProductOffer',
    result: 'JdProductSearch',
    searchInterface: 'ProductSearch',
    source: 'JdProducts',
    read: 'readJdProducts',
    search: 'searchJdProducts',
    action: 'SearchJdProducts',
    prepare: 'prepareJdPurchase',
    purchase: 'PrepareJdPurchase',
    parameters: productSearchInput,
    facts: marketplaceFacts,
    observation: marketplaceObservation,
    terms: 'Search the eligible JD Union catalog in CN. Prices are reference amounts; inventory, delivery and checkout total require buyer verification.',
  },
] as const;
export const serviceCatalog = [...coreServiceCatalog, ...fliggyServiceCatalog, ...marketplaceServiceCatalog] as const;
export const travelOfferSources = serviceCatalog.filter(service =>
  service.searchInterface === 'HotelSearch' || service.searchInterface === 'FlightSearch',
);
export const travelOfferSearchType = 'TravelOfferSearch';

const serviceOfferingShape = {
  ...commonOffer.shape,
  provider: z.string(),
  observedAt: time,
  expiresAt: time,
  evidence,
};
const serviceOfferingKeys = Object.keys(serviceOfferingShape);
const common = {
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  bindingId: z.string(),
  observedAt: time,
  expiresAt: time,
  evidence,
  nativeId: z.string(),
  url: z.url().optional(),
};
const searchProperties = {
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  bindingId: z.string(),
  observedAt: time,
  expiresAt: time,
  evidence,
  complete: z.boolean(),
  cursor: z.string().nullable(),
  inputDigest: z.string(),
  contentDigest: z.string(),
  proofDigest: z.string().optional(),
};
const searchPropertyKeys = Object.keys(searchProperties);
const object = (
  apiName: string,
  description: string,
  shape: Record<string, z.ZodType>,
): OntologyDocument['objectTypes'][number] => defineObject({ apiName, description, shape });

type ProviderServices = Pick<OntologyDocument, 'objectTypes' | 'linkTypes' | 'functionTypes' | 'actionTypes' | 'dataSources'>;
const providerServices = (catalog: readonly (typeof serviceCatalog)[number][]): ProviderServices => ({
  objectTypes: catalog.flatMap((service) => {
    const offer = object(
      service.object,
      `${service.provider} account-scoped service facts. Not a reservation or fulfillment receipt.`,
      { ...common, ...service.facts.shape },
    );
    // Specialized offer Interfaces extend ServiceOffering; only LumaEvent maps ServiceOffering directly.
    if (service.object === 'LumaEvent') {
      offer.interfaces.ServiceOffering = {
        properties: identityMap(serviceOfferingKeys),
        links: { source: 'source', plans: 'plans' },
        actions: {},
      };
    }
    const result = object(
      service.result,
      `A bounded ${service.provider} result page; complete=false is not proof of absence.`,
      service.provider === 'Fliggy' ? { ...searchProperties, accessMode: fliggyAccessMode } : searchProperties,
    );
    // Search Interfaces extend ServiceSearchResult, so compileTypes() derives ServiceSearchResult automatically.
    result.interfaces[service.searchInterface] = {
      properties: identityMap(searchPropertyKeys),
      links: { results: 'results' },
      actions: { search: { action: service.action, parameters: identityMap(Object.keys(service.parameters.shape)) } },
    };
    return [offer, result];
  }),
  linkTypes: catalog.flatMap((service) => [
    defineLink({
      apiName: `${service.object}Source`,
      description: 'Current source supporting this canonical provider object.',
      from: { type: service.object, name: 'source', cardinality: 'one' },
      to: { type: service.result, name: 'currentObjects', cardinality: 'many' },
    }),
    defineLink({
      apiName: `${service.object}SearchResult`,
      description: 'Original page membership; current values retain their own source link.',
      from: { type: service.result, name: 'results', cardinality: 'many' },
      to: { type: service.object, name: 'searches', cardinality: 'many' },
    }),
    defineLink({
      apiName: `${service.object}Plan`,
      description: 'Service option selected in a plan without an external commitment.',
      from: { type: service.object, name: 'plans', cardinality: 'many' },
      to: { type: 'SchedulePlan', name: `${toFunctionName(service.object)}s`, cardinality: 'many' },
    }),
  ]),
  functionTypes: catalog.flatMap((service) => [
    {
      apiName: service.read,
      description: `Read a bounded ${service.provider} ${service.searchInterface} page.${'terms' in service ? ' ' + service.terms : ''}`,
      parameters: jsonSchema(service.parameters),
      returns: jsonSchema(service.observation),
      source: service.provider,
      ...('terms' in service ? { dependencies: {} } : {}),
    },
    {
      apiName: service.search,
      description: `Read ${service.provider} and atomically project its business objects and source evidence.`,
      parameters: jsonSchema(service.parameters),
      returns: jsonSchema(objectRefSchema),
      edits: true,
      ...('terms' in service ? { dependencies: {
        objectTypes: [service.object, service.result],
        linkTypes: [service.object + 'Source', service.object + 'SearchResult'],
        dataSources: [service.source],
        functions: [service.read],
      } } : {}),
    },
  ]),
  actionTypes: catalog.map((service) => ({
    apiName: service.action,
    description: `Query and retain ${service.provider} facts. No booking, order or payment.${'terms' in service ? ' ' + service.terms : ''}`,
    parameters: jsonSchema(service.parameters),
    objectParameters: {},
    submissionCriteria: [],
    function: service.search,
  })),
  dataSources: catalog.map((service) => ({
    apiName: service.source,
    objectType: service.object,
    function: service.read,
    properties: identityMap(Object.keys({ ...service.facts.shape, ...common })),
  })),
});

function searchInterface(
  apiName: string,
  parameters: z.ZodType,
  extendsSearchResult = true,
): OntologyDocument['interfaceTypes'][number] {
  return {
    apiName,
    ...(extendsSearchResult ? { extends: ['ServiceSearchResult'] } : {}),
    description: 'Business search contract; choose an authorized implementing source, independently of its MCP transport.',
    properties: extendsSearchResult ? {} : defineProperties({ name: z.string() }),
    optionalProperties: [],
    links: {},
    actions: { search: { parameters: jsonSchema(parameters), objectParameters: {}, required: true } },
  };
}

const coreServices = providerServices(coreServiceCatalog);
export const servicesDefinition: OntologyDocument = {
  id: 'EigosServices',
  version: '1',
  ...coreServices,
  interfaceTypes: [
    {
      apiName: 'ServiceOffering',
      description:
        'A selectable service with source identity, freshness and plan relationships. Selection does not reserve or purchase it.',
      properties: defineProperties(serviceOfferingShape),
      optionalProperties: ['url'],
      links: {
        source: { target: 'ServiceSearchResult', cardinality: 'one', required: true },
        plans: { target: 'SchedulePlan', cardinality: 'many', required: true },
      },
      actions: {},
    },
    {
      apiName: 'ServiceSearchResult',
      description: 'Provider-neutral bounded search output with concrete source identity and pagination.',
      properties: defineProperties(searchProperties),
      optionalProperties: ['proofDigest'],
      links: { results: { target: 'ServiceOffering', cardinality: 'many', required: true } },
      actions: {},
    },
    ...Object.entries(searchContracts).map(([name, parameters]) => searchInterface(name, parameters)),
  ],
  functionTypes: [
    ...coreServices.functionTypes,
    {
      apiName: 'attachPlanService',
      description:
        'Select a service option in a plan. Hotel stays and products do not automatically occupy calendar time.',
      parameters: jsonSchema(attachServiceInput),
      returns: jsonSchema(objectRefSchema),
      edits: true,
    },
    {
      apiName: 'readServiceOffering',
      description: 'Read a current service with source and freshness.',
      parameters: jsonSchema(readServiceInput),
      returns: jsonSchema(
        z.object({ ref: objectRefSchema, revision: z.number(), properties: z.record(z.string(), z.unknown()) }),
      ),
    },
    {
      apiName: 'readServiceSearch',
      description:
        'Read a result page with completeness, cursor and evidence. Superseded pages do not become empty results.',
      parameters: jsonSchema(z.strictObject({ search: objectRefSchema })),
      returns: jsonSchema(z.record(z.string(), z.unknown())),
    },
    {
      apiName: 'evaluateServiceOffering',
      description:
        'Check business-specific planning and commitment conditions without assuming inventory, room terms, delivery or authority.',
      parameters: jsonSchema(readServiceInput),
      returns: jsonSchema(
        z.strictObject({
          service: objectRefSchema,
          planning: z.enum(['available', 'unavailable', 'unknown']),
          commitment: z.enum(['requires_authorization', 'unavailable', 'unknown']),
          reasons: z.array(z.string()),
          externalEffect: z.literal(false),
        }),
      ),
    },
  ],
  actionTypes: [
    ...coreServices.actionTypes,
    {
      apiName: 'AttachPlanService',
      description: 'Select a service option for this plan.',
      parameters: jsonSchema(attachServiceInput),
      objectParameters: { plan: 'SchedulePlan', service: 'ServiceOffering' },
      submissionCriteria: [],
      function: 'attachPlanService',
    },
  ],
};

// Compose these providers into Eigos without changing the original service Function contracts.
export const fliggyServicesDefinition = {
  ...providerServices(fliggyServiceCatalog),
  interfaceTypes: [searchInterface('FlightSearch', flightSearchInput)],
};
fliggyServicesDefinition.functionTypes.push({
  apiName: 'readServiceSearchPages',
  description: 'Return several exact service search pages together, retaining each provider, freshness, and completeness.',
  parameters: jsonSchema(readServiceSearchPagesInput),
  returns: jsonSchema(z.strictObject({ pages: z.array(z.record(z.string(), z.unknown())).min(1).max(5) })),
  dependencies: { functions: ['readServiceSearch'] },
});

const travelOfferLinks: OntologyDocument['linkTypes'] = travelOfferSources.map(service => defineLink({
  apiName: travelOfferSearchType + service.result,
  description: 'The exact supplier result page returned for this travel search.',
  from: { type: travelOfferSearchType, name: searchLinkRole(service.result), cardinality: 'one' },
  to: { type: service.result, name: 'travelSearches', cardinality: 'many' },
}));
const travelOfferDependencies = {
  objectTypes: [travelOfferSearchType, ...travelOfferSources.flatMap(service => [service.result, service.object])],
  linkTypes: [...travelOfferLinks.map(link => link.apiName),
    ...travelOfferSources.flatMap(service => [service.object + 'Source', service.object + 'SearchResult'])],
  dataSources: travelOfferSources.map(service => service.source),
};
const travelOfferSearch = object(travelOfferSearchType, 'A search for dated flight and hotel offers with one outcome per supplier source.', {
  id: z.string(), name: z.string(), outcomes: travelOfferSearchOutcomes,
});
travelOfferSearch.interfaces.TravelOfferInquiry = {
  properties: { name: 'name' },
  links: {},
  actions: { search: { action: 'SearchTravelOffers', parameters: { hotel: 'hotel', flight: 'flight' } } },
};
fliggyServicesDefinition.objectTypes.push(travelOfferSearch);
fliggyServicesDefinition.interfaceTypes.push(searchInterface('TravelOfferInquiry', travelOfferSearchInput, false));
fliggyServicesDefinition.linkTypes.push(...travelOfferLinks);
fliggyServicesDefinition.functionTypes.push(
  {
    apiName: 'searchTravelOffers',
    description: 'Query the authorized hotel and flight sources concurrently and retain each successful result page.',
    parameters: jsonSchema(travelOfferSearchInput),
    returns: jsonSchema(objectRefSchema),
    edits: true,
    dependencies: { ...travelOfferDependencies, functions: travelOfferSources.map(service => service.read) },
  },
  {
    apiName: 'readTravelOfferSearch',
    description: 'Read the retained supplier pages plus the outcome of every requested source.',
    parameters: jsonSchema(readTravelOfferSearchInput),
    returns: jsonSchema(z.strictObject({
      search: objectRefSchema,
      outcomes: travelOfferSearchOutcomes,
      pages: z.array(z.record(z.string(), z.unknown())).max(3),
    })),
    dependencies: { ...travelOfferDependencies, functions: ['readServiceSearch'] },
  },
);
fliggyServicesDefinition.actionTypes.push({
  apiName: 'SearchTravelOffers',
  description: 'Find flights from Fliggy and compare hotels from RollingGo and Fliggy with concurrent supplier reads. Supply hotel criteria, flight criteria, or both. Preserves separate prices and availability evidence.',
  parameters: jsonSchema(travelOfferSearchInput),
  objectParameters: {},
  submissionCriteria: [],
  function: 'searchTravelOffers',
});

const hotelDomainShape = {
  ...hotelFacts.omit({ nativeId: true, name: true, url: true }).shape,
  priceKind: z.enum(['reference', 'room_rate']),
};
const flightDomainShape = flightFacts.omit({ nativeId: true, name: true, url: true }).shape;
const productDomainShape = productFacts.omit({ nativeId: true, name: true, url: true }).partial({
  variantId: true,
  sellerId: true,
  merchantDomain: true,
}).shape;

for (const [types, apiName, shape] of [
  [['RollingGoHotelOffer', 'FliggyHotelOffer'], 'HotelOffer', hotelDomainShape],
  [['FliggyFlightOffer'], 'FlightOffer', flightDomainShape],
  [['ShopifyProductOffer'], 'ProductOffer', productDomainShape],
] as const) {
  const definition = apiName === 'FlightOffer' ? fliggyServicesDefinition : servicesDefinition;
  definition.interfaceTypes.push({
    apiName,
    extends: ['ServiceOffering'],
    description: `Provider-neutral ${apiName} selection. Concrete implementations bind source-specific identity and Actions.`,
    properties: defineProperties(shape),
    optionalProperties: optionalPropertyNames(shape),
    links: {},
    actions: {
      select: {
        parameters: jsonSchema(attachServiceInput),
        objectParameters: { service: apiName, plan: 'SchedulePlan' },
        required: true,
      },
    },
  });
  for (const type of types) {
    const offer = [...servicesDefinition.objectTypes, ...fliggyServicesDefinition.objectTypes].find(item => item.apiName === type)!;
    offer.interfaces[apiName] = {
      properties: identityMap([...serviceOfferingKeys, ...Object.keys(shape)]),
      links: { source: 'source', plans: 'plans' },
      actions: { select: { action: 'AttachPlanService', parameters: { service: 'service', plan: 'plan' } } },
    };
  }
}

export const marketplacePurchaseType = 'MarketplacePurchaseHandoff';
export const marketplaceOfferType = 'MarketplaceProductOffer';
const marketplaceExtraShape = {
  sellerName: shortText.optional(),
  priceKind: z.literal('reference'),
};
const marketplaceMappedProps = [
  ...serviceOfferingKeys,
  ...Object.keys(marketplaceFacts.omit({ nativeId: true, name: true, url: true }).shape),
];
export const marketplaceDefinition = {
  ...providerServices(marketplaceServiceCatalog),
  interfaceTypes: [{
    apiName: marketplaceOfferType,
    extends: ['ProductOffer'],
    description: 'A marketplace catalog observation with optional seller, variant and product link.',
    properties: defineProperties(marketplaceExtraShape),
    optionalProperties: optionalPropertyNames(marketplaceExtraShape),
    links: {},
    actions: {},
  }] as OntologyDocument['interfaceTypes'],
};
const purchaseHandoff = object(marketplacePurchaseType, 'A buyer handoff for one current marketplace offer.', {
  id: z.string(),
  ...marketplacePurchaseFacts.omit({ url: true }).shape,
  offerRevision: z.number().int().positive(),
});
marketplaceDefinition.objectTypes.push(purchaseHandoff);
for (const service of marketplaceServiceCatalog) {
  const offer = marketplaceDefinition.objectTypes.find(item => item.apiName === service.object)!;
  offer.interfaces[marketplaceOfferType] = {
    properties: identityMap(marketplaceMappedProps),
    links: { source: 'source', plans: 'plans' },
    actions: { select: { action: 'AttachPlanService', parameters: { service: 'service', plan: 'plan' } } },
  };
  const link = service.object + 'PurchaseHandoff';
  marketplaceDefinition.linkTypes.push(defineLink({
    apiName: link,
    description: 'The exact source offer the buyer selected for handoff.',
    from: { type: marketplacePurchaseType, name: service.provider === 'Taobao' ? 'taobaoOffer' : 'jdOffer', cardinality: 'one' },
    to: { type: service.object, name: 'purchaseHandoffs', cardinality: 'many' },
  }));
  marketplaceDefinition.functionTypes.push({
    apiName: service.prepare,
    description: 'Record a handoff for a current marketplace offer so the buyer can open the platform and confirm the purchase.',
    parameters: jsonSchema(prepareMarketplacePurchaseInput),
    returns: jsonSchema(objectRefSchema),
    source: service.provider,
    edits: true,
    dependencies: { objectTypes: [service.object, marketplacePurchaseType], linkTypes: [link, service.object + 'Source'] },
  });
  marketplaceDefinition.actionTypes.push({
    apiName: service.purchase,
    description: 'Prepare a verified product link for the buyer to review and complete on the marketplace.',
    parameters: jsonSchema(prepareMarketplacePurchaseInput),
    objectParameters: { offer: service.object },
    submissionCriteria: [],
    function: service.prepare,
  });
}
marketplaceDefinition.functionTypes.push({
  apiName: 'readMarketplacePurchaseHandoff',
  description: 'Return the product, reference price and approved marketplace URL while the original offer remains current.',
  parameters: jsonSchema(readMarketplacePurchaseInput),
  returns: jsonSchema(marketplacePurchaseFacts.extend({ offer: objectRefSchema })),
  dependencies: {
    objectTypes: [marketplacePurchaseType, ...marketplaceServiceCatalog.map(service => service.object)],
    linkTypes: marketplaceServiceCatalog.flatMap(service => [service.object + 'PurchaseHandoff', service.object + 'Source']),
  },
});

export const marketplaceComparisonType = 'MarketplaceProductComparison';
const comparisonLinks: OntologyDocument['linkTypes'] = marketplaceServiceCatalog.map(service => defineLink({
  apiName: marketplaceComparisonType + service.result,
  description: 'The original result page for this marketplace in the comparison.',
  from: { type: marketplaceComparisonType, name: searchLinkRole(service.result), cardinality: 'one' },
  to: { type: service.result, name: 'comparisons', cardinality: 'many' },
}));
const comparisonDependencies = {
  objectTypes: [marketplaceComparisonType, ...marketplaceServiceCatalog.flatMap(service => [service.result, service.object])],
  linkTypes: [...comparisonLinks.map(link => link.apiName),
    ...marketplaceServiceCatalog.flatMap(service => [service.object + 'Source', service.object + 'SearchResult'])],
  dataSources: marketplaceServiceCatalog.map(service => service.source),
};
const comparison = object(marketplaceComparisonType, 'A comparison with one independent outcome per marketplace.', {
  id: z.string(), name: z.string(), outcomes: marketplaceComparisonOutcomes,
});
comparison.interfaces.MarketplaceComparisonInquiry = {
  properties: { name: 'name' },
  links: {},
  actions: { search: { action: 'CompareMarketplaceProducts', parameters: { query: 'query', limit: 'limit' } } },
};
marketplaceDefinition.interfaceTypes.push(searchInterface('MarketplaceComparisonInquiry', marketplaceComparisonInput, false));
marketplaceDefinition.objectTypes.push(comparison);
marketplaceDefinition.linkTypes.push(...comparisonLinks);
marketplaceDefinition.functionTypes.push(
  {
    apiName: 'compareMarketplaceProducts',
    description: 'Search Taobao and JD concurrently with one query and retain each authorized source response independently.',
    parameters: jsonSchema(marketplaceComparisonInput),
    returns: jsonSchema(objectRefSchema),
    edits: true,
    dependencies: { ...comparisonDependencies, functions: marketplaceServiceCatalog.map(service => service.read) },
  },
  {
    apiName: 'readMarketplaceProductComparison',
    description: 'Return provider outcomes, source pages, comparable reference-price groups and unmatched candidates.',
    parameters: jsonSchema(readMarketplaceComparisonInput),
    returns: jsonSchema(z.strictObject({
      search: objectRefSchema,
      outcomes: marketplaceComparisonOutcomes,
      pages: z.array(z.record(z.string(), z.unknown())).max(2),
      groups: z.array(marketplacePriceGroup).max(10),
      unmatched: z.array(objectRefSchema).max(20),
    })),
    dependencies: { ...comparisonDependencies, functions: ['readServiceSearch'] },
  },
);
marketplaceDefinition.actionTypes.push({
  apiName: 'CompareMarketplaceProducts',
  description: 'Search Taobao and JD simultaneously and compare reference offers with the same advertised model and specification. Return every available result even when a marketplace has no match or is unavailable. Use readMarketplaceProductComparison to return the comparison.',
  parameters: jsonSchema(marketplaceComparisonInput),
  objectParameters: {},
  submissionCriteria: [],
  function: 'compareMarketplaceProducts',
});

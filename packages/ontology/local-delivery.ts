import { z } from 'zod';
import { objectRefSchema, type OntologyDocument } from './schema.js';
import {
  bindDeliveryAddressInput, deliveryAddressList, deliveryAddressNames, deliveryAddressRecord,
  deliveryAddressRef, deliveryAddressType, deliveryDestination, localDeliverySearchAddressLink,
  localDeliverySearchVersionLink, personalDeliveryAddressLink, personalDeliveryLink,
} from './delivery-addresses.js';
import { currentPersonalPlaceVersionLink, personalPlaceType, personalPlaceVersionType, privateLocation } from './personal-places.js';
import {
  cents, defineLink, defineObject, defineProperties, evidenceOf, identityMap,
  isoTimestamp, jsonSchema, sha256Digest, trimmedText,
} from './primitives.js';

const text = trimmedText(300);
const limit = z.number().int().min(1).max(20).default(8);

export const localDeliveryProviders = ['TaobaoInstantDelivery', 'Hema'] as const;
export type LocalDeliveryProvider = (typeof localDeliveryProviders)[number];
export const localDeliveryProviderSchema = z.enum(localDeliveryProviders);

export const localDeliverySearchType = 'LocalDeliverySearch';
export const localDeliveryInquiryInterface = 'LocalDeliveryInquiry';
export const localDeliverySearchAction = 'SearchLocalDelivery';
export const localDeliveryAddressedSearchAction = 'SearchLocalDeliveryAtAddress';
export const localDeliverySearchEdit = 'recordLocalDeliverySearch';
export const localDeliveryAddressedSearchEdit = 'recordLocalDeliveryAddressedSearch';
export const localDeliverySearchRead = 'readLocalDeliverySearch';
export const localDeliveryAddressedSearchRead = 'readLocalDeliveryAddressedSearch';

export const deliveryMerchantId = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
export const localDeliveryReadEvidence = evidenceOf(['live_readonly', 'provider_mock']);

export const localDeliverySearchInput = z.strictObject({
  provider: localDeliveryProviderSchema,
  mode: z.enum(['products', 'stores', 'menu']).optional(),
  query: text.max(100).optional(),
  merchantId: deliveryMerchantId.optional(),
  limit,
}).superRefine(({ provider, mode, query, merchantId }, ctx) => {
  if (provider === 'Hema') {
    if (mode && mode !== 'products')
      ctx.addIssue({ code: 'custom', path: ['mode'], message: 'Hema search only supports product queries' });
    if (!query)
      ctx.addIssue({ code: 'custom', path: ['query'], message: 'Enter a product keyword' });
    if (merchantId)
      ctx.addIssue({ code: 'custom', path: ['merchantId'], message: 'Hema search does not accept a merchantId' });
    return;
  }
  if ((!mode || mode === 'products') && !query)
    ctx.addIssue({ code: 'custom', path: ['query'], message: 'Enter a product or dish keyword' });
  if ((mode === 'menu') !== Boolean(merchantId))
    ctx.addIssue({ code: 'custom', path: ['merchantId'], message: 'Supply a merchant reference when reading a menu' });
});

export const localDeliveryAddressedSearchInput = localDeliverySearchInput.safeExtend({
  destination: deliveryDestination,
});

const availability = z.enum(['available', 'sold_out', 'outside_sale_time', 'unknown']);
const stockEvidence = z.enum(['verified', 'verification_required', 'unavailable', 'unknown']);
const quantity = z.number().nonnegative().finite();
const store = z.strictObject({ merchantId: deliveryMerchantId, name: text.nullable() });
const item = z.strictObject({
  merchantId: deliveryMerchantId,
  itemId: deliveryMerchantId,
  name: text,
  merchantName: text.nullable(),
  listedPriceMinor: cents.nullable(),
  priceUnit: text.nullable(),
  availability,
  stockEvidence,
  stockQuantity: quantity.nullable(),
  variants: z.array(z.strictObject({
    name: text,
    quantity,
    saleUnit: text.nullable(),
  })).max(100),
});

export const deliverySearchReport = z.strictObject({
  provider: localDeliveryProviderSchema,
  scope: z.enum(['delivery_area', 'nearby_recommendations', 'selected_store', 'delivery_groups']),
  status: z.enum(['available', 'partial', 'verification_required', 'address_required', 'authorization_required', 'unavailable']),
  query: text.max(100).nullable(),
  complete: z.boolean(),
  observedAt: isoTimestamp,
  expiresAt: isoTimestamp,
  evidence: localDeliveryReadEvidence,
  currency: z.literal('CNY'),
  stores: z.array(store).max(20),
  items: z.array(item).max(20),
});
const deliverySearchRead = deliverySearchReport.extend({ search: objectRefSchema });
export const addressedDeliveryReport = deliverySearchRead.extend({ deliveryAddress: deliveryAddressRef.nullable() });
export const deliveryReportRef = z.strictObject({ search: objectRefSchema });
export const deliveryRecord = z.strictObject({
  id: sha256Digest,
  name: text,
  bindingId: sha256Digest,
  ...deliverySearchReport.shape,
});

export const localDeliveryServices = {
  TaobaoInstantDelivery: {
    platformId: 'taobao',
    displayName: '淘宝闪购',
    description: 'Search Taobao Instant Delivery (淘宝闪购) for food and local retail at the connected account’s current delivery address. Use products for keyword search, stores for one nearby recommendation page, or menu with the returned merchantId.',
  },
  Hema: {
    platformId: 'hema',
    displayName: '盒马',
    description: 'Search Hema (盒马) products in the connected account’s current delivery groups. Report listed prices and independently returned SKU stock when available.',
  },
} as const;

const noObjectParameters: Record<string, string> = {};
const inquiryPropertyNames = ['name', 'provider', 'scope', 'status', 'observedAt', 'expiresAt', 'evidence'] as const;
const inquiryProperties = defineProperties({
  name: deliveryRecord.shape.name,
  provider: deliverySearchReport.shape.provider,
  scope: deliverySearchReport.shape.scope,
  status: deliverySearchReport.shape.status,
  observedAt: deliverySearchReport.shape.observedAt,
  expiresAt: deliverySearchReport.shape.expiresAt,
  evidence: deliverySearchReport.shape.evidence,
});
const addressServices = localDeliveryProviders.map(provider => ({ provider, addresses: deliveryAddressNames(provider) }));

export const localDeliveryDefinition: Pick<OntologyDocument, 'objectTypes' | 'interfaceTypes' | 'linkTypes' | 'actionTypes' | 'functionTypes'> = {
  objectTypes: [
    defineObject({
      apiName: deliveryAddressType,
      displayName: '配送地址',
      description: 'An opaque address identity observed in an authorized supplier account.',
      schema: deliveryAddressRecord,
      propertyOverrides: { address: { classification: privateLocation } },
    }),
    defineObject({
      apiName: localDeliverySearchType,
      displayName: '即时配送查询结果',
      description: 'An owner-scoped and time-bounded observation of the selected local delivery area for a specific supplier.',
      schema: deliveryRecord,
      interfaces: {
        [localDeliveryInquiryInterface]: {
          properties: identityMap(inquiryPropertyNames),
          links: { deliveryAddress: 'deliveryAddress', personalPlaceVersion: 'personalPlaceVersion' },
          actions: {
            search: {
              action: localDeliverySearchAction,
              parameters: identityMap(Object.keys(localDeliverySearchInput.shape)),
            },
            searchAt: {
              action: localDeliveryAddressedSearchAction,
              parameters: identityMap(Object.keys(localDeliveryAddressedSearchInput.shape)),
            },
          },
        },
      },
    }),
  ],
  linkTypes: [
    personalDeliveryLink,
    defineLink({
      apiName: localDeliverySearchAddressLink,
      description: 'Supplier address actually used for the local delivery search observation.',
      from: { type: localDeliverySearchType, name: 'deliveryAddress', cardinality: 'one' },
      to: { type: deliveryAddressType, name: 'searches', cardinality: 'many' },
    }),
    defineLink({
      apiName: localDeliverySearchVersionLink,
      description: 'Confirmed personal address version used for this local delivery search.',
      from: { type: localDeliverySearchType, name: 'personalPlaceVersion', cardinality: 'one' },
      to: { type: personalPlaceVersionType, name: 'localDeliverySearches', cardinality: 'many' },
    }),
  ],
  interfaceTypes: [
    {
      apiName: localDeliveryInquiryInterface,
      description: 'Search local delivery products, nearby stores, or store menus through an authorized supplier account at its selected or linked personal delivery address.',
      properties: inquiryProperties,
      optionalProperties: [],
      links: {
        deliveryAddress: { target: deliveryAddressType, cardinality: 'one', required: false },
        personalPlaceVersion: { target: personalPlaceVersionType, cardinality: 'one', required: false },
      },
      actions: {
        search: { parameters: jsonSchema(localDeliverySearchInput), objectParameters: noObjectParameters, required: true },
        searchAt: { parameters: jsonSchema(localDeliveryAddressedSearchInput), objectParameters: noObjectParameters, required: true },
      },
    },
  ],
  actionTypes: [
    {
      apiName: localDeliverySearchAction,
      description: 'Search local delivery products, stores, or menus for the selected provider at the connected account’s current delivery address.',
      parameters: jsonSchema(localDeliverySearchInput),
      objectParameters: noObjectParameters,
      submissionCriteria: [],
      function: localDeliverySearchEdit,
    },
    {
      apiName: localDeliveryAddressedSearchAction,
      description: 'Search at the account’s selected delivery address, or at a verified address linked to the chosen personal place.',
      parameters: jsonSchema(localDeliveryAddressedSearchInput),
      objectParameters: noObjectParameters,
      submissionCriteria: [],
      function: localDeliveryAddressedSearchEdit,
    },
    ...addressServices.map(({ addresses }): OntologyDocument['actionTypes'][number] => ({
      apiName: addresses.bind,
      description: 'Link a reviewed address from this supplier account to the owner-confirmed personal place.',
      parameters: jsonSchema(bindDeliveryAddressInput),
      objectParameters: { place: personalPlaceType },
      submissionCriteria: [],
      function: addresses.editBinding,
      classification: privateLocation,
    })),
  ],
  functionTypes: [
    {
      apiName: localDeliverySearchEdit,
      description: 'Record a provider-scoped local delivery search observation.',
      parameters: jsonSchema(localDeliverySearchInput),
      returns: jsonSchema(objectRefSchema),
      edits: true,
      dependencies: { objectTypes: [localDeliverySearchType] },
    },
    {
      apiName: localDeliverySearchRead,
      description: 'Read the current saved local delivery search observation. Inventory and listed prices are time-bound.',
      parameters: jsonSchema(deliveryReportRef),
      returns: jsonSchema(deliverySearchRead),
      dependencies: { objectTypes: [localDeliverySearchType] },
    },
    {
      apiName: localDeliveryAddressedSearchEdit,
      description: 'Record an address-bound local delivery search observation.',
      parameters: jsonSchema(localDeliveryAddressedSearchInput),
      returns: jsonSchema(objectRefSchema),
      edits: true,
      dependencies: {
        objectTypes: [localDeliverySearchType, deliveryAddressType, personalPlaceType, personalPlaceVersionType],
        linkTypes: [localDeliverySearchAddressLink, localDeliverySearchVersionLink, personalDeliveryAddressLink, currentPersonalPlaceVersionLink],
      },
    },
    {
      apiName: localDeliveryAddressedSearchRead,
      description: 'Read the local delivery search result together with the verified supplier delivery address reference.',
      parameters: jsonSchema(deliveryReportRef),
      returns: jsonSchema(addressedDeliveryReport),
      dependencies: { objectTypes: [localDeliverySearchType, deliveryAddressType], linkTypes: [localDeliverySearchAddressLink] },
    },
    ...addressServices.flatMap<OntologyDocument['functionTypes'][number]>(({ provider, addresses }) => [
      {
        apiName: addresses.list,
        description: 'Read delivery addresses from the authorized supplier account. Review the returned address before binding it to a personal place.',
        parameters: jsonSchema(z.strictObject({})),
        returns: jsonSchema(deliveryAddressList),
        source: provider,
        classification: privateLocation,
        dependencies: {},
      },
      {
        apiName: addresses.editBinding,
        description: 'Bind a reviewed supplier address to the exact revision of a personal place.',
        parameters: jsonSchema(bindDeliveryAddressInput),
        returns: jsonSchema(deliveryAddressRef),
        edits: true,
        source: provider,
        classification: privateLocation,
        dependencies: {
          objectTypes: [personalPlaceType, personalPlaceVersionType, deliveryAddressType],
          linkTypes: [currentPersonalPlaceVersionLink, personalDeliveryAddressLink],
        },
      },
    ]),
  ],
};

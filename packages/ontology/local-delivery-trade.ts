import { z } from 'zod';
import {
  deliveryAddressType, localDeliveryCheckoutAddressLink, localDeliveryCheckoutVersionLink,
  localDeliverySearchAddressLink, localDeliverySearchVersionLink,
} from './delivery-addresses.js';
import {
  deliveryMerchantId, localDeliveryProviderSchema, localDeliveryProviders, localDeliveryReadEvidence,
  localDeliverySearchType, localDeliveryServices, type LocalDeliveryProvider,
} from './local-delivery.js';
import { currentPersonalPlaceVersionLink, personalPlaceType, personalPlaceVersionType } from './personal-places.js';
import {
  cents, defineLink, defineObject, defineProperties, evidenceOf, identityMap,
  isoTimestamp, jsonSchema, positiveCents, sha256Digest, toFunctionName, trimmedText,
} from './primitives.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';

const text = trimmedText(500);
const label = trimmedText(200);
const count = z.number().int().min(1).max(100);
const units = z.number().positive().finite();
const nativeId = z.string().regex(/^\d{1,40}$/);

export const localDeliveryCartChangeType = 'LocalDeliveryCartChange';
export const localDeliveryCheckoutType = 'LocalDeliveryCheckout';
export const localDeliveryOrderType = 'LocalDeliveryOrder';
export const localDeliveryCartEditingInterface = 'LocalDeliveryCartEditing';
export const localDeliveryOrderingInterface = 'LocalDeliveryOrdering';

export const localDeliverySearchCartLink = 'LocalDeliverySearchCart';
export const localDeliveryCartCheckoutLink = 'LocalDeliveryCartCheckout';
export const localDeliveryCheckoutOrderLink = 'LocalDeliveryCheckoutOrder';
export const localDeliveryCheckoutStateLogType = 'LocalDeliveryCheckoutStateLog';
export const localDeliveryCheckoutObservationLogType = 'LocalDeliveryCheckoutObservationLog';
export const localDeliveryOrderFulfillmentLogType = 'LocalDeliveryOrderFulfillmentLog';

export const localDeliveryWriteEvidence = evidenceOf(['provider', 'provider_mock']);
export const tradeChannel = z.enum(['taobao_meal', 'taobao_retail', 'hema']);
export type TradeChannel = z.infer<typeof tradeChannel>;

export function channelProvider(channel: TradeChannel): LocalDeliveryProvider {
  return channel === 'hema' ? 'Hema' : 'TaobaoInstantDelivery';
}

export const deliveryScope = z.strictObject({
  channel: tradeChannel,
  merchantId: deliveryMerchantId.optional(),
});
export const deliveryItemInput = deliveryScope.extend({
  itemId: deliveryMerchantId,
  query: label.max(100).optional(),
});
export const deliveryCartChange = deliveryScope.extend({
  itemId: deliveryMerchantId.optional(),
  query: label.max(100).optional(),
  quantity: count.optional(),
  variantRef: z.string().max(80).optional(),
  choiceRefs: z.array(sha256Digest).max(30).optional(),
  removeLine: sha256Digest.optional(),
  search: objectRefSchema.optional(),
  cartRevision: sha256Digest,
});
export const deliveryPreviewInput = deliveryScope.extend({
  cartRevision: sha256Digest,
  maxAmountMinor: positiveCents,
  lineIds: z.array(nativeId).min(1).max(50).optional(),
  retailDelivery: z.enum(['platform', 'earliest']).optional(),
  cartChange: objectRefSchema.optional(),
});
export const deliveryCheckoutInput = z.strictObject({ checkout: objectRefSchema });
export const deliveryWindowInput = deliveryCheckoutInput.extend({ optionIndex: z.number().int().nonnegative().max(49) });

export const deliveryLine = z.strictObject({
  lineId: z.string().min(1).max(160).nullable(),
  name: text,
  specification: z.string().max(500).nullable(),
  quantity: units,
  unitPriceMinor: cents.nullable(),
  lineTotalMinor: cents.nullable(),
});
export const deliveryCartReport = z.strictObject({
  channel: tradeChannel,
  merchantId: deliveryMerchantId.nullable(),
  revision: sha256Digest,
  currency: z.literal('CNY'),
  items: z.array(deliveryLine.extend({ selected: z.boolean(), available: z.boolean() })).max(500),
  observedAt: isoTimestamp,
  evidence: localDeliveryReadEvidence,
});
const choice = z.strictObject({ ref: sha256Digest, name: text, amountMinor: cents, available: z.boolean() });
export const deliveryItemReport = z.strictObject({
  channel: tradeChannel,
  merchantId: deliveryMerchantId,
  itemId: deliveryMerchantId,
  name: text,
  minimumQuantity: units,
  variants: z.array(z.strictObject({
    ref: z.string().min(1).max(80),
    name: text,
    listedPriceMinor: cents.nullable(),
    stockQuantity: z.number().nonnegative().nullable(),
    available: z.boolean(),
    groups: z.array(z.strictObject({
      name: text,
      minimum: z.number().int().nonnegative(),
      maximum: z.number().int().nonnegative(),
      choices: z.array(choice).max(100),
    })).max(50),
  })).max(100),
  currency: z.literal('CNY'),
});
export const deliveryHistoryEntry = z.strictObject({
  id: nativeId,
  status: text,
  merchant: text,
  amountMinor: cents.nullable(),
});
export const deliveryHistoryReport = z.strictObject({
  provider: localDeliveryProviderSchema,
  orders: z.array(deliveryHistoryEntry).max(20),
  complete: z.boolean(),
  observedAt: isoTimestamp,
  evidence: localDeliveryReadEvidence,
});

const identity = {
  id: sha256Digest,
  name: text,
  provider: localDeliveryProviderSchema,
  channel: tradeChannel,
  bindingId: sha256Digest,
  observedAt: isoTimestamp,
  evidence: localDeliveryWriteEvidence,
};

export const deliveryCartChangeRecord = z.strictObject({
  ...identity,
  operationRef: z.uuid(),
  state: z.enum(['changed', 'declined', 'unknown']),
  cart: deliveryCartReport.nullable(),
});
const cartChangeRead = deliveryCartChangeRecord.omit({ bindingId: true, operationRef: true }).extend({ change: objectRefSchema });
const readCartChange = z.strictObject({ change: objectRefSchema });

export const deliveryFulfillment = z.enum(['unknown', 'in_progress', 'completed', 'canceled']);
export const deliveryOrderRecord = z.strictObject({
  ...identity,
  nativeOrderId: nativeId,
  state: z.enum(['submitted', 'observed']),
  supplierStatus: text.nullable(),
  amountMinor: cents.nullable(),
  fulfillment: deliveryFulfillment,
});

export const localDeliveryCheckoutStates = [
  'quoted', 'declined', 'order_unknown', 'awaiting_payment', 'payment_handoff',
  'payment_unknown', 'payment_verification', 'payment_failed', 'paid',
] as const;
export const hemaCheckoutStates = ['quoted', 'declined', 'order_unknown', 'awaiting_payment', 'payment_handoff'] as const;
export const localDeliveryObservationStates = ['idle', 'watching', 'finished', 'timed_out', 'source_unavailable', 'stopped'] as const;

export const deliveryCheckoutRecord = z.strictObject({
  ...identity,
  sourceTaskId: z.uuid().nullable(),
  scope: deliveryScope,
  addressDigest: sha256Digest,
  version: sha256Digest,
  quoteRef: z.uuid(),
  expiresAt: isoTimestamp,
  maxAmountMinor: positiveCents,
  totalMinor: positiveCents,
  currency: z.literal('CNY'),
  items: z.array(deliveryLine).min(1).max(500),
  fees: z.array(z.strictObject({ name: text, amountMinor: cents })).max(50),
  discountMinor: cents.nullable(),
  deliveryTime: z.string().max(500).nullable(),
  requiresDeliveryChoice: z.boolean(),
  windows: z.array(z.strictObject({ source: z.uuid(), label: text, feeMinor: cents, selected: z.boolean() })).max(50),
  state: z.enum(localDeliveryCheckoutStates),
  orderIds: z.array(nativeId).max(50),
  supplierOrders: z.array(deliveryHistoryEntry).max(50),
  supplierObservedAt: isoTimestamp.nullable().optional(),
  observation: z.enum(localDeliveryObservationStates).optional(),
});
const checkoutRead = deliveryCheckoutRecord.omit({
  bindingId: true, sourceTaskId: true, addressDigest: true, version: true, quoteRef: true, windows: true,
}).extend({
  checkout: objectRefSchema,
  windows: z.array(z.strictObject({ index: z.number().int().nonnegative(), label: text, feeMinor: cents, selected: z.boolean() })).max(50),
  paymentEntry: z.enum(['taobao_private_checkout', 'hema_official_app']).nullable(),
  orders: z.array(deliveryOrderRecord.omit({ bindingId: true }).extend({ order: objectRefSchema })).max(50),
});

export const deliveryApproval = z.strictObject({ decision: z.enum(['approve', 'decline']), termsDigest: sha256Digest });

export const localDeliveryTradeActions = {
  change: 'ChangeLocalDeliveryCart',
  preview: 'PreviewLocalDeliveryCheckout',
  submit: 'SubmitLocalDeliveryOrder',
  preparePayment: 'PrepareLocalDeliveryPayment',
  refresh: 'RefreshLocalDeliveryOrder',
  stopObservation: 'StopLocalDeliveryOrderObservation',
  pay: 'PayTaobaoInstantDeliveryOrder',
  selectWindow: 'SelectHemaDeliveryWindow',
} as const;

export const localDeliveryTradeReads = {
  cartChange: 'readLocalDeliveryCartChange',
  checkout: 'readLocalDeliveryCheckout',
} as const;

export const deliveryEditFunction = toFunctionName;

const channels = { TaobaoInstantDelivery: z.enum(['taobao_meal', 'taobao_retail']), Hema: z.literal('hema') } as const;
const sourceReadInputs = {
  TaobaoInstantDelivery: {
    cart: deliveryScope.extend({ channel: channels.TaobaoInstantDelivery, merchantId: deliveryMerchantId }),
    item: deliveryItemInput.extend({ channel: channels.TaobaoInstantDelivery, merchantId: deliveryMerchantId }),
  },
  Hema: {
    cart: deliveryScope.omit({ channel: true }),
    item: deliveryItemInput.omit({ channel: true }).extend({ merchantId: deliveryMerchantId, query: label.max(100) }),
  },
} as const;

function tradeService(provider: LocalDeliveryProvider) {
  const search = localDeliveryServices[provider];
  const channel = channels[provider], hema = provider === 'Hema';
  const read = {
    cart: 'read' + provider + 'Cart',
    item: 'read' + provider + 'ItemOptions',
    recentOrders: 'read' + provider + 'RecentOrders',
  };
  const approvals = {
    cart: hema ? 'hema.cart_approval' : 'taobao_instant_delivery.cart_approval',
    order: hema ? 'hema.order_approval' : 'taobao_instant_delivery.order_approval',
    payment: 'taobao_instant_delivery.payment_approval',
  };
  return { provider, search, channel, input: sourceReadInputs[provider], read, approvals };
}

export const deliveryTradeServices = {
  TaobaoInstantDelivery: tradeService('TaobaoInstantDelivery'),
  Hema: tradeService('Hema'),
};

type Definition = Pick<OntologyDocument, 'objectTypes' | 'interfaceTypes' | 'linkTypes' | 'functionTypes' | 'actionTypes'>;

const cartEditingPropertyNames = ['name', 'provider', 'channel', 'state', 'observedAt', 'evidence'] as const;
const cartEditingProperties = defineProperties({
  name: deliveryCartChangeRecord.shape.name,
  provider: deliveryCartChangeRecord.shape.provider,
  channel: deliveryCartChangeRecord.shape.channel,
  state: deliveryCartChangeRecord.shape.state,
  observedAt: deliveryCartChangeRecord.shape.observedAt,
  evidence: deliveryCartChangeRecord.shape.evidence,
});

const orderingPropertyNames = ['name', 'provider', 'channel', 'state', 'totalMinor', 'currency', 'observedAt', 'expiresAt', 'evidence'] as const;
const orderingProperties = defineProperties({
  name: deliveryCheckoutRecord.shape.name,
  provider: deliveryCheckoutRecord.shape.provider,
  channel: deliveryCheckoutRecord.shape.channel,
  state: deliveryCheckoutRecord.shape.state,
  totalMinor: deliveryCheckoutRecord.shape.totalMinor,
  currency: deliveryCheckoutRecord.shape.currency,
  observedAt: deliveryCheckoutRecord.shape.observedAt,
  expiresAt: deliveryCheckoutRecord.shape.expiresAt,
  evidence: deliveryCheckoutRecord.shape.evidence,
});

interface OperationSpec {
  alias: keyof typeof localDeliveryTradeActions;
  apiName: string;
  schema: z.ZodObject;
  description: string;
  required: boolean;
  source?: LocalDeliveryProvider;
}

const cartOp: OperationSpec = {
  alias: 'change',
  apiName: localDeliveryTradeActions.change,
  schema: deliveryCartChange,
  description: 'Change the selected local delivery cart after approval on the original PA task.',
  required: true,
};

const checkoutOps: OperationSpec[] = [
  {
    alias: 'preview',
    apiName: localDeliveryTradeActions.preview,
    schema: deliveryPreviewInput,
    description: 'Obtain a time-bounded checkout quote for the bound local delivery cart revision.',
    required: true,
  },
  {
    alias: 'submit',
    apiName: localDeliveryTradeActions.submit,
    schema: deliveryCheckoutInput,
    description: 'Create one supplier order after approval of the original local delivery checkout.',
    required: true,
  },
  {
    alias: 'preparePayment',
    apiName: localDeliveryTradeActions.preparePayment,
    schema: deliveryCheckoutInput,
    description: 'Verify the original local delivery order and prepare the account’s payment handoff.',
    required: true,
  },
  {
    alias: 'refresh',
    apiName: localDeliveryTradeActions.refresh,
    schema: deliveryCheckoutInput,
    description: 'Read the original supplier order status without dispatching any transaction.',
    required: true,
  },
  {
    alias: 'stopObservation',
    apiName: localDeliveryTradeActions.stopObservation,
    schema: deliveryCheckoutInput,
    description: 'Stop the scheduled original-order readback.',
    required: true,
  },
  {
    alias: 'pay',
    apiName: localDeliveryTradeActions.pay,
    schema: deliveryCheckoutInput,
    description: 'Pay the original Taobao Instant Delivery order after separate approval.',
    required: false,
    source: 'TaobaoInstantDelivery',
  },
  {
    alias: 'selectWindow',
    apiName: localDeliveryTradeActions.selectWindow,
    schema: deliveryWindowInput,
    description: 'Select a Hema delivery window from the original quote and reprice.',
    required: false,
    source: 'Hema',
  },
];

const allOps = [cartOp, ...checkoutOps].map(op => ({
  ...op,
  fn: deliveryEditFunction(op.apiName),
  existing: 'checkout' in op.schema.shape,
}));

function editDependencies(alias: OperationSpec['alias']): NonNullable<Definition['functionTypes'][number]['dependencies']> {
  if (alias === 'change') {
    return {
      objectTypes: [localDeliveryCartChangeType, localDeliverySearchType, deliveryAddressType, personalPlaceType, personalPlaceVersionType],
      linkTypes: [localDeliverySearchCartLink, localDeliverySearchAddressLink, localDeliverySearchVersionLink, currentPersonalPlaceVersionLink],
    };
  }
  if (alias === 'preview') {
    return {
      objectTypes: [localDeliveryCheckoutType, localDeliveryCartChangeType, localDeliverySearchType, deliveryAddressType, personalPlaceType, personalPlaceVersionType],
      linkTypes: [
        localDeliveryCartCheckoutLink, localDeliverySearchCartLink, localDeliverySearchAddressLink, localDeliverySearchVersionLink,
        currentPersonalPlaceVersionLink, localDeliveryCheckoutAddressLink, localDeliveryCheckoutVersionLink,
      ],
    };
  }
  if (alias === 'submit') {
    return {
      objectTypes: [localDeliveryCheckoutType, localDeliveryOrderType, deliveryAddressType, personalPlaceType, personalPlaceVersionType],
      linkTypes: [localDeliveryCheckoutOrderLink, localDeliveryCheckoutAddressLink, localDeliveryCheckoutVersionLink, currentPersonalPlaceVersionLink],
    };
  }
  if (alias === 'refresh') {
    return {
      objectTypes: [localDeliveryCheckoutType, localDeliveryOrderType],
      linkTypes: [localDeliveryCheckoutOrderLink],
    };
  }
  if (alias === 'pay' || alias === 'selectWindow') {
    return {
      objectTypes: [localDeliveryCheckoutType, deliveryAddressType],
      linkTypes: [localDeliveryCheckoutAddressLink],
    };
  }
  return { objectTypes: [localDeliveryCheckoutType] };
}

export const localDeliveryTradeDefinition: Definition = {
  objectTypes: [
    defineObject({
      apiName: localDeliveryOrderType,
      displayName: '即时配送订单',
      description: 'Confirmed local delivery supplier order and its independently observed fulfillment.',
      schema: deliveryOrderRecord,
    }),
    defineObject({
      apiName: localDeliveryCartChangeType,
      displayName: '即时配送购物车变更',
      description: 'Change to the bound local delivery supplier account cart.',
      schema: deliveryCartChangeRecord,
      interfaces: {
        [localDeliveryCartEditingInterface]: {
          properties: identityMap(cartEditingPropertyNames),
          links: { search: 'search' },
          actions: {
            change: {
              action: cartOp.apiName,
              parameters: identityMap(Object.keys(cartOp.schema.shape)),
            },
          },
        },
      },
    }),
    defineObject({
      apiName: localDeliveryCheckoutType,
      displayName: '即时配送结算',
      description: 'Original local delivery checkout quote, payment handoff, and order lifecycle.',
      schema: deliveryCheckoutRecord,
      interfaces: {
        [localDeliveryOrderingInterface]: {
          properties: identityMap(orderingPropertyNames),
          links: {
            deliveryAddress: 'deliveryAddress',
            personalPlaceVersion: 'personalPlaceVersion',
            orders: 'orders',
          },
          actions: Object.fromEntries(checkoutOps.map(op => [
            op.alias,
            { action: op.apiName, parameters: identityMap(Object.keys(op.schema.shape)) },
          ])),
        },
      },
    }),
  ],
  linkTypes: [
    defineLink({
      apiName: localDeliverySearchCartLink,
      description: 'Cart change attributed to the original local delivery search.',
      from: { type: localDeliverySearchType, name: 'cartChanges', cardinality: 'many' },
      to: { type: localDeliveryCartChangeType, name: 'search', cardinality: 'one' },
    }),
    defineLink({
      apiName: localDeliveryCartCheckoutLink,
      description: 'Checkout that used the exact cart revision produced by the original change.',
      from: { type: localDeliveryCartChangeType, name: 'checkouts', cardinality: 'many' },
      to: { type: localDeliveryCheckoutType, name: 'cartChange', cardinality: 'one' },
    }),
    defineLink({
      apiName: localDeliveryCheckoutAddressLink,
      description: 'Supplier delivery address used to quote this local delivery checkout.',
      from: { type: localDeliveryCheckoutType, name: 'deliveryAddress', cardinality: 'one' },
      to: { type: deliveryAddressType, name: 'checkouts', cardinality: 'many' },
    }),
    defineLink({
      apiName: localDeliveryCheckoutVersionLink,
      description: 'Confirmed personal place version used to quote this local delivery checkout.',
      from: { type: localDeliveryCheckoutType, name: 'personalPlaceVersion', cardinality: 'one' },
      to: { type: personalPlaceVersionType, name: 'localDeliveryCheckouts', cardinality: 'many' },
    }),
    defineLink({
      apiName: localDeliveryCheckoutOrderLink,
      description: 'Supplier orders produced by this approved local delivery checkout.',
      from: { type: localDeliveryCheckoutType, name: 'orders', cardinality: 'many' },
      to: { type: localDeliveryOrderType, name: 'checkout', cardinality: 'one' },
    }),
  ],
  interfaceTypes: [
    {
      apiName: localDeliveryCartEditingInterface,
      description: 'Provider-neutral local delivery cart editing contract with explicit PA approval.',
      properties: cartEditingProperties,
      optionalProperties: [],
      links: {
        search: { target: localDeliverySearchType, cardinality: 'one', required: false },
      },
      actions: {
        change: { parameters: jsonSchema(cartOp.schema), objectParameters: {}, required: true },
      },
    },
    {
      apiName: localDeliveryOrderingInterface,
      description: 'Provider-neutral local delivery checkout, ordering, payment handoff, and original-order readback contract.',
      properties: orderingProperties,
      optionalProperties: [],
      links: {
        deliveryAddress: { target: deliveryAddressType, cardinality: 'one', required: false },
        personalPlaceVersion: { target: personalPlaceVersionType, cardinality: 'one', required: false },
        orders: { target: localDeliveryOrderType, cardinality: 'many', required: false },
      },
      actions: Object.fromEntries(checkoutOps.map(op => {
        const objectParameters: Record<string, string> = 'checkout' in op.schema.shape
          ? { checkout: localDeliveryOrderingInterface } : {};
        return [op.alias, { parameters: jsonSchema(op.schema), objectParameters, required: op.required }];
      })),
    },
  ],
  actionTypes: allOps.map((op): Definition['actionTypes'][number] => ({
    apiName: op.apiName,
    description: op.description,
    parameters: jsonSchema(op.schema),
    function: op.fn,
    objectParameters: op.existing ? { checkout: localDeliveryCheckoutType } : {},
    submissionCriteria: [],
    ...(op.alias === 'refresh' ? { typeClasses: [{ kind: 'observation', name: 'readback' }] } : {}),
  })),
  functionTypes: [
    ...localDeliveryProviders.flatMap<Definition['functionTypes'][number]>(provider => {
      const service = deliveryTradeServices[provider];
      const cart = deliveryCartReport.extend({ channel: service.channel });
      return [
        {
          apiName: service.read.cart,
          description: 'Read the bound cart revision, selection and prices.',
          source: provider,
          parameters: jsonSchema(service.input.cart),
          returns: jsonSchema(cart),
          dependencies: {},
        },
        {
          apiName: service.read.item,
          description: 'Read current product options for the bound delivery account.',
          source: provider,
          parameters: jsonSchema(service.input.item),
          returns: jsonSchema(deliveryItemReport.extend({ channel: service.channel })),
          dependencies: {},
        },
        {
          apiName: service.read.recentOrders,
          description: 'Read the bound account’s first page of official orders.',
          source: provider,
          parameters: jsonSchema(z.strictObject({})),
          returns: jsonSchema(deliveryHistoryReport.extend({ provider: z.literal(provider) })),
          dependencies: {},
        },
      ];
    }),
    {
      apiName: localDeliveryTradeReads.cartChange,
      description: 'Read the result of an approved or unresolved local delivery cart change.',
      parameters: jsonSchema(readCartChange),
      returns: jsonSchema(cartChangeRead),
      dependencies: { objectTypes: [localDeliveryCartChangeType] },
    },
    {
      apiName: localDeliveryTradeReads.checkout,
      description: 'Read the original local delivery checkout and linked supplier orders.',
      parameters: jsonSchema(deliveryCheckoutInput),
      returns: jsonSchema(checkoutRead),
      dependencies: { objectTypes: [localDeliveryCheckoutType, localDeliveryOrderType], linkTypes: [localDeliveryCheckoutOrderLink] },
    },
    ...allOps.map((op): Definition['functionTypes'][number] => ({
      apiName: op.fn,
      description: op.description,
      parameters: jsonSchema(op.schema),
      returns: jsonSchema(objectRefSchema),
      edits: true,
      ...(op.source ? { source: op.source } : {}),
      dependencies: editDependencies(op.alias),
    })),
  ],
};

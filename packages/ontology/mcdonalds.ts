import { z } from 'zod';
import { identityMap } from './primitives.js';
import { foodServiceOrderInterfaceName, foodServiceOrderPropertyNames } from './order-contracts.js';
import { json, time } from './service-contracts.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';

const text = z.string().trim().min(1).max(300);
const shortCode = z.string().trim().min(1).max(120);
const longText = z.string().trim().min(1).max(4000);
const minor = z.number().int().nonnegative().safe();
const dateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const reservationDateString = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

export const mcdonaldsSource = 'McDonalds';
export const mcdonaldsOrderType = 'McDonaldsDeliveryOrder';
export const mcdonaldsStoreType = 'McDonaldsStore';
export const mcdonaldsCouponClaimType = 'McDonaldsCouponClaim';
export const mcdonaldsDeliveryStoreLink = 'McDonaldsDeliveryStore';
export const mcdonaldsProofHash = z.string().regex(/^[a-f0-9]{64}$/);
export const mcdonaldsOrderId = z.string().trim().min(1).max(80);

export const mcdonaldsCampaign = z.strictObject({
  title: text,
  date: text.optional(),
  summary: longText.optional(),
  status: text.optional(),
});
export const mcdonaldsCampaignList = z.strictObject({
  specifiedDate: dateString.nullable(),
  summary: longText,
  campaigns: z.array(mcdonaldsCampaign).max(60),
});

export const mcdonaldsCoupon = z.strictObject({
  couponId: shortCode.optional(),
  title: text,
  status: text.optional(),
  validUntil: text.optional(),
  summary: longText.optional(),
});
export const mcdonaldsCouponList = z.strictObject({
  summary: longText,
  coupons: z.array(mcdonaldsCoupon).max(100),
});

export const mcdonaldsNutritionItem = z.strictObject({
  name: text,
  energyKcal: z.number().nonnegative().finite().nullable().optional(),
  proteinGrams: z.number().nonnegative().finite().nullable().optional(),
  fatGrams: z.number().nonnegative().finite().nullable().optional(),
  carbohydrateGrams: z.number().nonnegative().finite().nullable().optional(),
  sodiumMg: z.number().nonnegative().finite().nullable().optional(),
  summary: longText.optional(),
});
export const mcdonaldsNutritionList = z.strictObject({
  summary: longText,
  items: z.array(mcdonaldsNutritionItem).max(200),
});

export const mcdonaldsAddress = z.strictObject({
  addressId: shortCode,
  address: text,
  storeCode: shortCode.optional(),
  beCode: shortCode.optional(),
  storeName: text.optional(),
  contactName: text.optional(),
  city: text.optional(),
  isDefault: z.boolean().optional(),
});

export const mcdonaldsDeliveryStore = z.strictObject({
  storeCode: shortCode,
  beCode: shortCode,
  name: text,
  address: text.optional(),
  businessStatus: z.boolean().optional(),
  businessStartTime: text.optional(),
  businessEndTime: text.optional(),
  reservation: z.boolean().optional(),
});

export const mcdonaldsOrderSummary = z.strictObject({
  orderId: mcdonaldsOrderId,
  storeCode: shortCode.optional(),
  storeName: text.optional(),
  orderStatus: text,
  realTotalMinor: minor.nullable(),
  createTime: text.optional(),
});

export const mcdonaldsMeal = z.strictObject({
  productCode: shortCode,
  name: text,
  category: text.optional(),
  priceMinor: minor.nullable(),
  originalPriceMinor: minor.nullable(),
  available: z.boolean().nullable(),
  tags: z.array(text).max(20).optional(),
});

export const mcdonaldsMealDetail = z.strictObject({
  productCode: shortCode,
  name: text,
  description: longText.optional(),
  priceMinor: minor.nullable(),
  originalPriceMinor: minor.nullable(),
  summary: longText.optional(),
  components: z.array(z.strictObject({
    groupName: text,
    options: z.array(z.strictObject({
      productCode: shortCode,
      name: text,
      surchargeMinor: minor.nullable(),
      selected: z.boolean().nullable(),
    })).max(80),
  })).max(30),
});

export const mcdonaldsStore = z.strictObject({
  storeCode: shortCode,
  beCode: shortCode,
  name: text,
  address: text.optional(),
});

export const mcdonaldsLine = z.strictObject({
  productCode: shortCode,
  quantity: z.number().int().min(1).max(20),
});

export const mcdonaldsDeliveryInput = z.strictObject({
  storeCode: shortCode,
  beCode: shortCode,
  addressId: shortCode,
  items: z.array(mcdonaldsLine).min(1).max(20),
  reservationDate: reservationDateString.optional(),
  currency: z.literal('CNY'),
});

export const mcdonaldsDeliveryQuote = z.strictObject({
  store: mcdonaldsStore,
  addressId: shortCode,
  deliveryAddress: text.optional(),
  reservationDate: reservationDateString.nullable(),
  items: z.array(mcdonaldsLine.extend({
    name: text,
    unitPriceMinor: minor.nullable().optional(),
  })).min(1).max(20),
  productTotalMinor: minor,
  deliveryFeeMinor: minor,
  packingFeeMinor: minor,
  discountMinor: minor,
  totalMinor: minor,
  originalTotalMinor: minor,
  currency: z.literal('CNY'),
  couponDigest: mcdonaldsProofHash,
});

export const mcdonaldsDeliveryCreated = z.strictObject({
  orderId: mcdonaldsOrderId,
  paymentRequired: z.boolean(),
  totalMinor: minor.nullable(),
  dispatchedAt: time,
  quoteDigest: mcdonaldsProofHash,
  currency: z.literal('CNY'),
});

export const mcdonaldsOrderStatus = z.strictObject({
  orderId: mcdonaldsOrderId,
  providerStatus: z.enum(['awaiting_payment', 'placed', 'preparing', 'delivering', 'completed', 'canceled']),
  statusLabel: text.nullable(),
  pickupCode: z.string().trim().min(1).max(40).nullable(),
});

export const mcdonaldsDeliveryRefInput = z.strictObject({ order: objectRefSchema });
export const mcdonaldsDeliveryConfirmation = z.strictObject({
  order: objectRefSchema,
  quote: mcdonaldsDeliveryQuote,
  quoteDigest: mcdonaldsProofHash,
  connectionRef: mcdonaldsProofHash,
  expiresAt: time,
});

export const mcdonaldsCouponClaimInput = z.strictObject({
  reason: text.optional(),
});
export const mcdonaldsCouponClaimResult = z.strictObject({
  claimedCount: z.number().int().nonnegative().safe(),
  summary: longText,
  coupons: z.array(mcdonaldsCoupon).max(100),
  dispatchedAt: time,
});
export const mcdonaldsCouponClaimRefInput = z.strictObject({ claim: objectRefSchema });

export const mcdonaldsEvidence = z.strictObject({
  connectionRef: mcdonaldsProofHash,
  observedAt: time,
  evidence: z.literal('pa_reported'),
});
export const mcdonaldsReply = (data: z.ZodType) => z.discriminatedUnion('status', [
  mcdonaldsEvidence.extend({ status: z.literal('available'), data }),
  z.strictObject({ status: z.enum(['not_connected', 'unavailable', 'declined', 'changed', 'unknown']) }),
]);

export const mcdonaldsReads = {
  readMcDonaldsCampaigns: {
    capability: 'mcdonalds.campaigns.read',
    input: z.strictObject({ specifiedDate: dateString.optional() }),
    result: mcdonaldsCampaignList,
    description: 'Read McDonald’s China promotional campaign calendar from the authenticated PA’s official MCP connection.',
  },
  listMcDonaldsAvailableCoupons: {
    capability: 'mcdonalds.coupons.available',
    input: z.strictObject({}),
    result: mcdonaldsCouponList,
    description: 'Read claimable McDonald’s China coupons currently offered to the authenticated PA account.',
  },
  listMcDonaldsMyCoupons: {
    capability: 'mcdonalds.coupons.mine',
    input: z.strictObject({
      page: z.number().int().min(1).max(5).optional(),
      pageSize: z.number().int().min(1).max(200).optional(),
    }),
    result: mcdonaldsCouponList,
    description: 'Read coupons currently held by the authenticated PA’s McDonald’s China account.',
  },
  listMcDonaldsStoreCoupons: {
    capability: 'mcdonalds.coupons.store',
    input: z.strictObject({
      storeCode: shortCode,
      beCode: shortCode,
      reservationDate: reservationDateString.optional(),
    }),
    result: mcdonaldsCouponList,
    description: 'Read McDelivery coupons usable at a specific McDonald’s storeCode and beCode.',
  },
  listMcDonaldsNutritionFoods: {
    capability: 'mcdonalds.nutrition.list',
    input: z.strictObject({ query: text.optional() }),
    result: mcdonaldsNutritionList,
    description: 'Read official McDonald’s China food nutrition data (calories, protein, fat, carbohydrates, sodium).',
  },
  listMcDonaldsDeliveryAddresses: {
    capability: 'mcdonalds.addresses.list',
    input: z.strictObject({}),
    result: z.array(mcdonaldsAddress).max(50),
    description: 'Read saved McDelivery addresses from the authenticated PA. Phone numbers stay on the PA. Follow with listMcDonaldsDeliveryStores using addressId to resolve storeCode and beCode.',
  },
  listMcDonaldsDeliveryStores: {
    capability: 'mcdonalds.stores.list',
    input: z.strictObject({ addressId: shortCode }),
    result: z.array(mcdonaldsDeliveryStore).max(50),
    description: 'Resolve deliverable McDonald’s stores (storeCode and beCode) for a saved McDelivery addressId.',
  },
  listMcDonaldsMeals: {
    capability: 'mcdonalds.meals.list',
    input: z.strictObject({
      storeCode: shortCode,
      beCode: shortCode,
      query: text.optional(),
      reservationDate: reservationDateString.optional(),
    }),
    result: z.array(mcdonaldsMeal).max(150),
    description: 'Read available McDelivery meals and product codes for a selected storeCode and beCode.',
  },
  readMcDonaldsMealDetail: {
    capability: 'mcdonalds.meal.read',
    input: z.strictObject({
      storeCode: shortCode,
      beCode: shortCode,
      productCode: shortCode,
      reservationDate: reservationDateString.optional(),
    }),
    result: mcdonaldsMealDetail,
    description: 'Read detailed composition and customizable options for a specific McDonald’s productCode.',
  },
  listMcDonaldsOrders: {
    capability: 'mcdonalds.orders.list',
    input: z.strictObject({}),
    result: z.array(mcdonaldsOrderSummary).max(50),
    description: 'Read recent non-mall McDonald’s orders from the authenticated PA account.',
  },
  readMcDonaldsDeliveryStatus: {
    capability: 'mcdonalds.delivery.status',
    input: z.strictObject({ orderId: mcdonaldsOrderId }),
    result: mcdonaldsOrderStatus,
    description: 'Read the current provider status of an original McDonald’s delivery order through the owner’s PA.',
  },
} as const;

export const mcdonaldsCouponClaimCapability = 'mcdonalds.coupons.claim';
export const mcdonaldsPreviewCapability = 'mcdonalds.delivery.preview';
export const mcdonaldsCreateCapability = 'mcdonalds.delivery.create';

export const mcdonaldsDeliveryState = z.enum([
  'previewed', 'awaiting_payment', 'placed', 'price_changed',
  'preparing', 'delivering', 'completed', 'canceled',
]);
const deliveryProgress = ['awaiting_payment', 'placed', 'preparing', 'delivering', 'completed'] as const;
export const mcdonaldsStatusTransitions = [
  ...deliveryProgress.slice(0, -1).flatMap((from, index) =>
    [...deliveryProgress.slice(index + 1), 'canceled'].map(to => ({ from, to }))),
  ...[...deliveryProgress.slice(1), 'canceled'].map(to => ({ from: 'price_changed', to })),
];

const orderShape = {
  id: z.string(),
  name: text,
  quote: mcdonaldsDeliveryQuote,
  quoteDigest: mcdonaldsProofHash,
  connectionRef: mcdonaldsProofHash,
  sourceTaskId: z.uuid(),
  observedAt: time,
  expiresAt: time,
  state: mcdonaldsDeliveryState,
  merchantAmountMinor: minor.nullable(),
  merchantOrderId: mcdonaldsOrderId.nullable(),
  evidence: z.literal('pa_reported'),
};
export const mcdonaldsDeliveryOrder = z.strictObject(orderShape);
const orderProperties = Object.fromEntries(Object.entries(orderShape).map(([name, schema]) =>
  [name, { description: name, required: true, schema: json(schema) }]));

const couponClaimShape = {
  id: z.string(),
  name: text,
  connectionRef: mcdonaldsProofHash,
  sourceTaskId: z.uuid(),
  observedAt: time,
  state: z.enum(['claimed', 'declined']),
  claimedCount: z.number().int().nonnegative().safe(),
  summary: longText,
  coupons: z.array(mcdonaldsCoupon).max(100),
  evidence: z.literal('pa_reported'),
};
export const mcdonaldsCouponClaim = z.strictObject(couponClaimShape);
const couponClaimProperties = Object.fromEntries(Object.entries(couponClaimShape).map(([name, schema]) =>
  [name, { description: name, required: true, schema: json(schema) }]));

const actionDefinitions = [
  {
    action: 'ClaimMcDonaldsCoupons',
    fn: 'claimMcDonaldsCoupons',
    parameters: json(mcdonaldsCouponClaimInput),
    objectParameters: {},
    dependencies: { objectTypes: [mcdonaldsCouponClaimType] },
    description: 'Request the authenticated PA’s explicit confirmation to auto-bind available McDonald’s coupons to the owner’s account and record the result.',
  },
  {
    action: 'PreviewMcDonaldsDelivery',
    fn: 'previewMcDonaldsDelivery',
    parameters: json(mcdonaldsDeliveryInput),
    objectParameters: {},
    dependencies: { objectTypes: [mcdonaldsOrderType, mcdonaldsStoreType], linkTypes: [mcdonaldsDeliveryStoreLink] },
    description: 'Calculate and record an official McDonald’s McDelivery price preview for confirmed storeCode, beCode, addressId and items on the original PA task.',
  },
  {
    action: 'SubmitMcDonaldsDelivery',
    fn: 'submitMcDonaldsDelivery',
    parameters: json(mcdonaldsDeliveryRefInput),
    objectParameters: { order: mcdonaldsOrderType },
    dependencies: { objectTypes: [mcdonaldsOrderType, mcdonaldsStoreType], linkTypes: [mcdonaldsDeliveryStoreLink] },
    description: 'On the original McDelivery task, obtain the authenticated PA’s explicit approval of this exact preview and record the original McDonald’s order ID. Payment URLs remain on the PA.',
  },
  {
    action: 'RefreshMcDonaldsDeliveryStatus',
    fn: 'refreshMcDonaldsDeliveryStatus',
    parameters: json(mcdonaldsDeliveryRefInput),
    objectParameters: { order: mcdonaldsOrderType },
    dependencies: { objectTypes: [mcdonaldsOrderType, mcdonaldsStoreType], linkTypes: [mcdonaldsDeliveryStoreLink] },
    description: 'Read the same McDonald’s order through the authorized PA and record the observed delivery state.',
  },
];

export const mcdonaldsDefinition: Pick<OntologyDocument, 'objectTypes' | 'linkTypes' | 'functionTypes' | 'actionTypes'> = {
  objectTypes: [
    {
      apiName: mcdonaldsOrderType,
      displayName: '麦当劳麦乐送订单',
      description: 'Supplier-backed McDonald’s McDelivery price preview, approved terms and, after PA confirmation, the original merchant order ID.',
      primaryKey: 'id',
      titleProperty: 'name',
      properties: orderProperties,
      interfaces: {
        [foodServiceOrderInterfaceName]: {
          properties: identityMap(foodServiceOrderPropertyNames),
          links: {},
          actions: {
            submit: { action: 'SubmitMcDonaldsDelivery', parameters: { order: 'order' } },
            refresh: { action: 'RefreshMcDonaldsDeliveryStatus', parameters: { order: 'order' } },
          },
        },
      },
    },
    {
      apiName: mcdonaldsStoreType,
      displayName: '麦当劳门店',
      description: 'A McDonald’s store observed in a verified McDelivery quote.',
      primaryKey: 'id',
      titleProperty: 'name',
      interfaces: {},
      properties: Object.fromEntries(Object.entries({ id: mcdonaldsProofHash, ...mcdonaldsStore.shape, observedAt: time }).map(([name, schema]) =>
        [name, { description: name, schema: json(schema), required: !schema.isOptional() }])),
    },
    {
      apiName: mcdonaldsCouponClaimType,
      displayName: '麦当劳领券记录',
      description: 'PA-confirmed McDonald’s coupon auto-binding record.',
      primaryKey: 'id',
      titleProperty: 'name',
      properties: couponClaimProperties,
      interfaces: {},
    },
  ],
  linkTypes: [{
    apiName: mcdonaldsDeliveryStoreLink,
    description: 'The McDonald’s store that issued this McDelivery quote.',
    from: { type: mcdonaldsOrderType, name: 'store', cardinality: 'one' },
    to: { type: mcdonaldsStoreType, name: 'deliveryOrders', cardinality: 'many' },
  }],
  functionTypes: [
    ...Object.entries(mcdonaldsReads).map(([apiName, operation]) => ({
      apiName,
      source: mcdonaldsSource,
      parameters: json(operation.input),
      returns: json(mcdonaldsEvidence.extend({ data: operation.result })),
      dependencies: {},
      description: operation.description,
    })),
    ...actionDefinitions.map(operation => ({
      apiName: operation.fn,
      source: mcdonaldsSource,
      edits: true,
      parameters: operation.parameters,
      returns: json(objectRefSchema),
      dependencies: operation.dependencies,
      description: operation.description,
    })),
    {
      apiName: 'readMcDonaldsDelivery',
      source: mcdonaldsSource,
      parameters: json(mcdonaldsDeliveryRefInput),
      returns: json(z.strictObject({
        order: objectRefSchema,
        details: mcdonaldsDeliveryOrder.omit({ connectionRef: true, sourceTaskId: true }),
      })),
      description: 'Read the recorded McDonald’s McDelivery exact quote and original merchant order ID. Awaiting payment remains separate from paid and delivered.',
      dependencies: { objectTypes: [mcdonaldsOrderType] },
    },
    {
      apiName: 'readMcDonaldsCouponClaim',
      source: mcdonaldsSource,
      parameters: json(mcdonaldsCouponClaimRefInput),
      returns: json(z.strictObject({
        claim: objectRefSchema,
        details: mcdonaldsCouponClaim.omit({ connectionRef: true, sourceTaskId: true }),
      })),
      description: 'Read the recorded McDonald’s coupon claim outcome.',
      dependencies: { objectTypes: [mcdonaldsCouponClaimType] },
    },
  ],
  actionTypes: actionDefinitions.map(operation => ({
    apiName: operation.action,
    parameters: operation.parameters,
    objectParameters: operation.objectParameters as Record<string, string>,
    submissionCriteria: [],
    function: operation.fn,
    description: operation.description,
  })),
};

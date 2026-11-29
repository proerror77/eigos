import { z } from 'zod';
import {
  cancelCommitmentInput,
  commitmentApproval,
  commitmentContact,
  commitmentState,
  merchantSignedReceipt,
  tableReservationTerms,
  termsDigest,
} from './network-contract.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';
import { json, time } from './service-contracts.js';

export const merchantAgentType = 'MerchantAgent';
export const merchantAgentBookingType = 'MerchantAgentBooking';
export const merchantAgentBookingLink = 'MerchantAgentBookings';

const label = z.string().trim().min(1).max(160);
const endpointUrl = z.url({ protocol: /^https?$/ }).max(1000);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

export const merchantAgentStatus = z.enum(['pending_verification', 'verified', 'rejected', 'suspended']);

export const merchantAgentData = z.strictObject({
  id: z.string().trim().min(1).max(128),
  name: label,
  agentCardUrl: endpointUrl,
  a2aEndpoint: endpointUrl,
  jwksUri: endpointUrl,
  contractId: z.string().trim().min(1).max(128),
  contractVersion: z.string().trim().min(1).max(64),
  contractDigest: sha256,
  supportedInterfaces: z.array(z.string().trim().min(1).max(128)).min(1).max(32),
  status: merchantAgentStatus,
  routable: z.boolean(),
  verifiedSteps: z.array(z.enum(['hold', 'confirm', 'cancel', 'reconcile'])).max(4),
  lastVerifiedAt: time.optional(),
  verificationDigest: sha256.optional(),
  rejectionReason: z.string().max(500).nullable().optional(),
});

export const registerMerchantAgentInput = z.strictObject({
  id: z.string().trim().min(1).max(128),
  name: label,
  agentCardUrl: endpointUrl,
  a2aEndpoint: endpointUrl,
  jwksUri: endpointUrl,
});

export const merchantAgentRefInput = z.strictObject({
  agent: objectRefSchema,
});

export const prepareMerchantAgentBookingInput = z.strictObject({
  agent: objectRefSchema,
  terms: tableReservationTerms,
  expiresAt: time.optional(),
});

export const merchantAgentBookingData = z.strictObject({
  id: z.string().trim().min(1).max(128),
  name: label,
  merchantAgentId: z.string().trim().min(1).max(128),
  merchantAgentUrl: endpointUrl,
  state: commitmentState,
  termsDigest,
  expiresAt: time.optional(),
  receipts: z.array(merchantSignedReceipt).max(20),
  ...tableReservationTerms.shape,
});

export const merchantAgentBookingRefInput = z.strictObject({
  booking: objectRefSchema,
});

export const confirmMerchantAgentBookingInput = merchantAgentBookingRefInput.extend({
  approval: commitmentApproval,
  contact: commitmentContact,
});

export const cancelMerchantAgentBookingInput = merchantAgentBookingRefInput.extend({
  reason: cancelCommitmentInput.shape.reason,
});

const shapeToProperties = (shape: Record<string, z.ZodType>) =>
  Object.fromEntries(
    Object.entries(shape).map(([name, schema]) =>
      schema instanceof z.ZodOptional
        ? [name, { description: name, required: false, schema: json(schema.unwrap() as z.ZodType) }]
        : [name, { description: name, required: true, schema: json(schema) }],
    ),
  );

const bookingStepActions = [
  {
    apiName: 'HoldMerchantAgentBooking',
    fn: 'holdMerchantAgentBooking',
    step: 'hold',
    input: merchantAgentBookingRefInput,
    description: 'Request a signed hold from a verified MerchantAgent over A2A.',
    paramsMap: { commitment: 'booking' },
  },
  {
    apiName: 'ConfirmMerchantAgentBooking',
    fn: 'confirmMerchantAgentBooking',
    step: 'confirm',
    input: confirmMerchantAgentBookingInput,
    description: 'Confirm a MerchantAgentBooking with user approval and contact, verifying the Ed25519 JWS receipt.',
    paramsMap: { commitment: 'booking', approval: 'approval', contact: 'contact' },
  },
  {
    apiName: 'CancelMerchantAgentBooking',
    fn: 'cancelMerchantAgentBooking',
    step: 'cancel',
    input: cancelMerchantAgentBookingInput,
    description: 'Cancel a MerchantAgentBooking and verify the signed cancellation receipt.',
    paramsMap: { commitment: 'booking', reason: 'reason' },
  },
  {
    apiName: 'ReconcileMerchantAgentBooking',
    fn: 'reconcileMerchantAgentBooking',
    step: 'reconcile',
    input: merchantAgentBookingRefInput,
    description: 'Reconcile a MerchantAgentBooking by original reference without re-submitting.',
    paramsMap: { commitment: 'booking' },
  },
] as const;

const tablePropertyNames = Object.keys(tableReservationTerms.shape);
const identityMap = (names: readonly string[]) => Object.fromEntries(names.map(name => [name, name]));

export const merchantAgentDefinition: Pick<OntologyDocument, 'objectTypes' | 'linkTypes' | 'functionTypes' | 'actionTypes'> = {
  objectTypes: [
    {
      apiName: merchantAgentType,
      displayName: '商户智能体',
      description: 'Registered external merchant agent subject to synthetic contract and JWS receipt admission verification.',
      primaryKey: 'id',
      titleProperty: 'name',
      interfaces: {},
      properties: shapeToProperties(merchantAgentData.shape),
    },
    {
      apiName: merchantAgentBookingType,
      displayName: '商户智能体预订',
      description: 'A NetTableReservation executed with a verified external MerchantAgent carrying JWS-signed receipts.',
      primaryKey: 'id',
      titleProperty: 'name',
      bitemporal: true,
      properties: shapeToProperties(merchantAgentBookingData.shape),
      interfaces: {
        NetTableReservation: {
          properties: identityMap(['state', 'termsDigest', 'expiresAt', 'receipts', ...tablePropertyNames]),
          links: {},
          actions: Object.fromEntries(
            bookingStepActions.map(item => [item.step, { action: item.apiName, parameters: item.paramsMap }]),
          ),
        },
      },
    },
  ],
  linkTypes: [
    {
      apiName: merchantAgentBookingLink,
      description: 'Bookings fulfilled by this registered MerchantAgent.',
      from: { type: merchantAgentType, name: 'bookings', cardinality: 'many' },
      to: { type: merchantAgentBookingType, name: 'agent', cardinality: 'one' },
    },
  ],
  functionTypes: [
    {
      apiName: 'registerMerchantAgent',
      description: 'Register a MerchantAgent in pending_verification state (routable=false until admission passes).',
      parameters: json(registerMerchantAgentInput),
      returns: json(objectRefSchema),
      edits: true,
      dependencies: { objectTypes: [merchantAgentType] },
    },
    {
      apiName: 'verifyMerchantAgentAdmission',
      description: 'Run synthetic hold/confirm/cancel/reconcile admission rehearsal and verify Agent Card contract + Ed25519 JWS receipts before marking routable.',
      parameters: json(merchantAgentRefInput),
      returns: json(objectRefSchema),
      edits: true,
      dependencies: { objectTypes: [merchantAgentType] },
    },
    {
      apiName: 'prepareMerchantAgentBooking',
      description: 'Prepare an offered MerchantAgentBooking bound to a verified, routable MerchantAgent.',
      parameters: json(prepareMerchantAgentBookingInput),
      returns: json(objectRefSchema),
      edits: true,
      dependencies: { objectTypes: [merchantAgentType, merchantAgentBookingType], linkTypes: [merchantAgentBookingLink] },
    },
    ...bookingStepActions.map(item => ({
      apiName: item.fn,
      description: item.description,
      parameters: json(item.input),
      returns: json(objectRefSchema),
      edits: true,
      dependencies: { objectTypes: [merchantAgentType, merchantAgentBookingType], linkTypes: [merchantAgentBookingLink] },
    })),
  ],
  actionTypes: [
    {
      apiName: 'RegisterMerchantAgent',
      description: 'Register an external merchant agent for admission testing.',
      parameters: json(registerMerchantAgentInput),
      objectParameters: {},
      submissionCriteria: [],
      function: 'registerMerchantAgent',
    },
    {
      apiName: 'VerifyMerchantAgentAdmission',
      description: 'Execute the synthetic hold/confirm/cancel/reconcile admission gate and JWS receipt verification.',
      parameters: json(merchantAgentRefInput),
      objectParameters: { agent: merchantAgentType },
      submissionCriteria: [],
      function: 'verifyMerchantAgentAdmission',
    },
    {
      apiName: 'PrepareMerchantAgentBooking',
      description: 'Create an offered MerchantAgentBooking with canonical termsDigest for a verified MerchantAgent.',
      parameters: json(prepareMerchantAgentBookingInput),
      objectParameters: { agent: merchantAgentType },
      submissionCriteria: [],
      function: 'prepareMerchantAgentBooking',
    },
    ...bookingStepActions.map(item => ({
      apiName: item.apiName,
      description: item.description,
      parameters: json(item.input),
      objectParameters: { booking: merchantAgentBookingType },
      submissionCriteria: [],
      function: item.fn,
    })),
  ],
};

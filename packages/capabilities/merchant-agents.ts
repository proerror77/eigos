import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Conflict, InvalidInput, PermissionDenied, digest } from '../core/identity.js';
import {
  cancelMerchantAgentBookingInput,
  confirmMerchantAgentBookingInput,
  merchantAgentBookingData,
  merchantAgentBookingLink,
  merchantAgentBookingRefInput,
  merchantAgentBookingType,
  merchantAgentData,
  merchantAgentRefInput,
  merchantAgentType,
  prepareMerchantAgentBookingInput,
  registerMerchantAgentInput,
} from '../ontology/merchant-agents.js';
import { Ontology } from '../ontology/model.js';
import { networkContract, tableReservationTerms } from '../ontology/network-contract.js';
import type { Database, Sql } from '../runtime/database.js';
import { ExternalOperations, UnknownExternalOperation } from '../runtime/external-operations.js';
import type { FunctionContext, FunctionHandler } from '../runtime/functions.js';
import {
  canonicalTermsDigest,
  readAgentCardContracts,
  recordReceiptVerificationTrace,
  safeOutboundHttpRequest,
  signedCommitmentReceiptSchema,
  verifyCommitmentReceipt,
  type SignedCommitmentReceipt,
  type VerifiedCommitmentReceipt,
} from '../runtime/network-federation.js';
import { Objects } from '../runtime/objects.js';

const pinnedContractDigest = new Ontology(networkContract).digest;
const MAX_MERCHANT_RESPONSE_BYTES = 1 << 20; // 1 MiB
const MAX_MERCHANT_RECEIPTS = 20;
const MAX_APPROVAL_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_APPROVAL_FUTURE_SKEW_MS = 60 * 1000;

const merchantStepResponseSchema = z.object({
  state: z.enum(['offered', 'held', 'confirmed', 'fulfilled', 'canceled', 'expired', 'unknown']),
  receipt: signedCommitmentReceiptSchema.optional(),
  receipts: z.array(signedCommitmentReceiptSchema).max(MAX_MERCHANT_RECEIPTS).optional(),
});

function sanitizeRejectionReason(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500) || 'Merchant agent admission check failed';
}

function parseValidatedMerchantUrl(rawUrl: string, allowLoopbackHttp: boolean): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new InvalidInput('Invalid merchant agent URL');
  }
  if (url.username || url.password || url.hash) {
    throw new InvalidInput('Merchant agent URL must not contain credentials or fragment');
  }
  if (url.protocol !== 'https:' && !(allowLoopbackHttp && url.protocol === 'http:')) {
    throw new PermissionDenied('Merchant agent endpoints must use HTTPS outside development sandbox');
  }
  return url;
}

function assertSameOriginEndpoints(cardUrl: string, a2aEndpoint: string, jwksUri: string, allowLoopbackHttp: boolean) {
  const card = parseValidatedMerchantUrl(cardUrl, allowLoopbackHttp);
  const a2a = parseValidatedMerchantUrl(a2aEndpoint, allowLoopbackHttp);
  const jwks = parseValidatedMerchantUrl(jwksUri, allowLoopbackHttp);
  if (a2a.origin !== card.origin || jwks.origin !== card.origin) {
    throw new Conflict('MerchantAgent agentCardUrl, a2aEndpoint, and jwksUri must share the same origin');
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Conflict('Merchant agent response exceeds maximum allowed size');
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Conflict('Merchant agent response exceeds maximum allowed size');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

async function merchantHttpRequest(
  rawUrl: string,
  options: {
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    allowLoopbackHttp: boolean;
    customFetcher?: typeof fetch;
  },
): Promise<{ status: number; body: string }> {
  parseValidatedMerchantUrl(rawUrl, options.allowLoopbackHttp);
  const timeoutSignal = AbortSignal.timeout(15_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  if (options.customFetcher) {
    const response = await options.customFetcher(rawUrl, {
      method: options.method,
      headers: options.headers,
      body: options.body,
      redirect: 'error',
      signal,
    });
    const body = await readBoundedText(response, MAX_MERCHANT_RESPONSE_BYTES);
    return { status: response.status, body };
  }
  const reply = await safeOutboundHttpRequest(rawUrl, {
    method: options.method,
    headers: options.headers,
    body: options.body,
    allowLoopbackHttp: options.allowLoopbackHttp,
    timeoutMs: 15_000,
    maxBytes: MAX_MERCHANT_RESPONSE_BYTES,
    signal,
  });
  return { status: reply.status, body: reply.body };
}

async function callMerchantA2a(
  endpoint: string,
  payload: Record<string, unknown>,
  options: { signal?: AbortSignal; allowLoopbackHttp: boolean; customFetcher?: typeof fetch },
): Promise<z.infer<typeof merchantStepResponseSchema>> {
  const messageId = randomUUID();
  const reply = await merchantHttpRequest(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'a2a-version': '1.0',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: messageId,
      method: 'SendMessage',
      params: {
        message: {
          messageId,
          role: 'ROLE_USER',
          parts: [{ data: payload }],
        },
      },
    }),
    signal: options.signal,
    allowLoopbackHttp: options.allowLoopbackHttp,
    customFetcher: options.customFetcher,
  });
  if (reply.status < 200 || reply.status >= 300) {
    throw new Conflict(`Merchant agent A2A call failed with HTTP ${reply.status}`);
  }
  let rpc: {
    error?: { message?: string };
    result?: {
      task?: { artifacts?: { parts?: { data?: unknown }[] }[] };
      artifacts?: { parts?: { data?: unknown }[] }[];
      data?: unknown;
    };
  };
  try {
    rpc = JSON.parse(reply.body);
  } catch {
    throw new Conflict('Merchant agent returned invalid JSON');
  }
  if (rpc.error) throw new Conflict(`Merchant agent rejected A2A call: ${rpc.error.message ?? 'unknown error'}`);
  const rawData =
    rpc.result?.task?.artifacts?.[0]?.parts?.[0]?.data ??
    rpc.result?.artifacts?.[0]?.parts?.[0]?.data ??
    rpc.result?.data;
  const parsed = merchantStepResponseSchema.safeParse(rawData);
  if (!parsed.success) {
    throw new Conflict(`Merchant agent response violated contract schema: ${parsed.error.issues[0]?.message ?? 'invalid payload'}`);
  }
  return parsed.data;
}

function assertFreshApproval(approvedAtIso: string, nowMs = Date.now()) {
  const approvedMs = Date.parse(approvedAtIso);
  if (!Number.isFinite(approvedMs)) {
    throw new Conflict('Approval approvedAt timestamp is invalid');
  }
  if (approvedMs > nowMs + MAX_APPROVAL_FUTURE_SKEW_MS || nowMs - approvedMs > MAX_APPROVAL_AGE_MS) {
    throw new Conflict('Approval timestamp is stale or outside the permitted clock skew window');
  }
}

function bookingTermsOf(booking: z.infer<typeof merchantAgentBookingData>) {
  return tableReservationTerms.parse({
    restaurant: booking.restaurant,
    city: booking.city,
    ...(booking.branch !== undefined ? { branch: booking.branch } : {}),
    date: booking.date,
    time: booking.time,
    partySize: booking.partySize,
    ...(booking.seating !== undefined ? { seating: booking.seating } : {}),
  });
}

function cardSupportsEndpoint(cardJson: unknown, expectedEndpoint: string): boolean {
  if (!cardJson || typeof cardJson !== 'object') return false;
  const interfaces = (cardJson as { supportedInterfaces?: unknown }).supportedInterfaces;
  if (!Array.isArray(interfaces)) return false;
  return interfaces.some(
    entry => entry && typeof entry === 'object' && (entry as { url?: unknown }).url === expectedEndpoint,
  );
}

function expectedStateForStep(step: 'hold' | 'confirm' | 'cancel'): 'held' | 'confirmed' | 'canceled' {
  return step === 'hold' ? 'held' : step === 'confirm' ? 'confirmed' : 'canceled';
}

function requiredReceiptStepForState(state: string): 'hold' | 'confirm' | 'cancel' | undefined {
  if (state === 'held') return 'hold';
  if (state === 'confirmed') return 'confirm';
  if (state === 'canceled') return 'cancel';
  return undefined;
}

export function merchantAgentFunctions(
  db: Database,
  customFetcher?: typeof fetch,
): ReadonlyMap<string, FunctionHandler> {
  const effects = new ExternalOperations(db);
  const allowLoopbackHttp = () => db.sandboxEnabled || Boolean(customFetcher);

  const traceAnchorFor = (context: FunctionContext) => ({
    owner: context.principal.owner,
    release: context.objects.model.release,
    projection: context.objects.model.projection,
    ...(context.taskId ? { taskId: context.taskId } : {}),
    ...(context.operationId ? { requestId: context.operationId } : {}),
  });

  const executeBookingStep = (
    step: 'hold' | 'confirm' | 'cancel' | 'reconcile',
  ): FunctionHandler => async (raw, context: FunctionContext) => {
    if (!context.edit || context.objects.model.scenario) {
      throw new Conflict('Apply a formal MerchantAgentBooking Action');
    }
    if (step !== 'reconcile' && !context.assertDispatch) {
      throw new Conflict(`MerchantAgentBooking ${step} requires a committed Action dispatch grant`);
    }
    const parsedInput =
      step === 'confirm'
        ? confirmMerchantAgentBookingInput.parse(raw)
        : step === 'cancel'
          ? cancelMerchantAgentBookingInput.parse(raw)
          : merchantAgentBookingRefInput.parse(raw);

    const bookingRef = parsedInput.booking;
    if (bookingRef.type !== merchantAgentBookingType) {
      throw new Conflict('Reference a MerchantAgentBooking');
    }
    const bookingObj = await context.objects.read(bookingRef);
    const current = merchantAgentBookingData.parse(bookingObj.properties);

    // Recompute canonical termsDigest to detect tampering.
    const storedTermsDigest = canonicalTermsDigest(bookingTermsOf(current));
    if (storedTermsDigest !== current.termsDigest) {
      throw new Conflict('MerchantAgentBooking termsDigest does not match stored reservation terms');
    }

    // Enforce state machine preconditions before any outbound dispatch.
    if (step === 'hold') {
      if (current.state === 'held') return bookingRef;
      if (current.state !== 'offered') {
        throw new Conflict(`Cannot hold MerchantAgentBooking in state=${current.state}`);
      }
      if (current.expiresAt && Date.parse(current.expiresAt) <= Date.now()) {
        throw new Conflict('MerchantAgentBooking offer has expired');
      }
    } else if (step === 'confirm') {
      if (current.state === 'confirmed') return bookingRef;
      if (current.state !== 'offered' && current.state !== 'held') {
        throw new Conflict(`Cannot confirm MerchantAgentBooking in state=${current.state}`);
      }
      if (current.expiresAt && Date.parse(current.expiresAt) <= Date.now()) {
        throw new Conflict('MerchantAgentBooking offer or hold has expired');
      }
      const { approval } = parsedInput as z.infer<typeof confirmMerchantAgentBookingInput>;
      if (approval.termsDigest !== current.termsDigest) {
        throw new Conflict('Approval termsDigest does not match the offered MerchantAgentBooking terms');
      }
      assertFreshApproval(approval.approvedAt);
    } else if (step === 'cancel') {
      if (current.state === 'canceled') return bookingRef;
      if (current.state === 'unknown') {
        throw new Conflict('Reconcile an unknown MerchantAgentBooking before canceling');
      }
      if (current.state !== 'offered' && current.state !== 'held' && current.state !== 'confirmed') {
        throw new Conflict(`Cannot cancel MerchantAgentBooking in state=${current.state}`);
      }
    }

    const agentRef = { type: merchantAgentType, id: current.merchantAgentId };
    const agent = merchantAgentData.parse((await context.objects.read(agentRef)).properties);
    if (!agent.routable || agent.status !== 'verified') {
      throw new Conflict(`MerchantAgent ${agent.id} is not verified and routable (status=${agent.status})`);
    }
    if (agent.contractDigest !== pinnedContractDigest) {
      throw new Conflict('MerchantAgent contract digest no longer matches the pinned EigosNetwork contract');
    }
    const loopbackAllowed = allowLoopbackHttp();
    assertSameOriginEndpoints(agent.agentCardUrl, agent.a2aEndpoint, agent.jwksUri, loopbackAllowed);

    const a2aPayload: Record<string, unknown> = {
      kind: 'ontology.interface_action_call',
      contractDigest: pinnedContractDigest,
      interface: 'TableReservation',
      action: step,
      object: bookingRef,
      termsDigest: current.termsDigest,
      input: {
        commitment: bookingRef,
        ...(step === 'confirm'
          ? {
              approval: (parsedInput as z.infer<typeof confirmMerchantAgentBookingInput>).approval,
              contact: (parsedInput as z.infer<typeof confirmMerchantAgentBookingInput>).contact,
            }
          : {}),
        ...(step === 'cancel'
          ? { reason: (parsedInput as z.infer<typeof cancelMerchantAgentBookingInput>).reason }
          : {}),
      },
    };

    const owner = context.principal.owner;
    const original = new Objects(db, context.objects.model, context.objects.access);
    let reply: z.infer<typeof merchantStepResponseSchema> | undefined;

    if (step === 'reconcile') {
      reply = await callMerchantA2a(agent.a2aEndpoint, a2aPayload, {
        signal: context.signal,
        allowLoopbackHttp: loopbackAllowed,
        customFetcher,
      });
    } else {
      const opKey = digest([merchantAgentBookingType, bookingRef.id, step]);
      const scope = {
        booking: bookingRef,
        step,
        merchantAgentId: agent.id,
        a2aEndpoint: agent.a2aEndpoint,
        termsDigest: current.termsDigest,
      };
      const origin = { taskId: context.taskId, requestId: context.operationId };
      const guard = async (client: Sql) => {
        await context.assertDispatch!(client);
        const latestObj = await new Objects(db, original.model, original.access, client).read(bookingRef);
        const latestBooking = merchantAgentBookingData.parse(latestObj.properties);
        if (latestBooking.termsDigest !== current.termsDigest || latestBooking.merchantAgentId !== current.merchantAgentId) {
          throw new Conflict('MerchantAgentBooking terms or merchant binding changed');
        }
        if (step === 'hold' && latestBooking.state !== 'offered') {
          throw new Conflict(`MerchantAgentBooking state changed to ${latestBooking.state}`);
        }
        if (step === 'confirm' && latestBooking.state !== 'offered' && latestBooking.state !== 'held') {
          throw new Conflict(`MerchantAgentBooking state changed to ${latestBooking.state}`);
        }
        if (step === 'cancel' && latestBooking.state !== 'offered' && latestBooking.state !== 'held' && latestBooking.state !== 'confirmed') {
          throw new Conflict(`MerchantAgentBooking state changed to ${latestBooking.state}`);
        }
      };

      try {
        reply = await effects.run(
          owner,
          opKey,
          scope,
          guard,
          async () => {
            await context.assertCurrent?.();
            return callMerchantA2a(agent.a2aEndpoint, a2aPayload, {
              signal: context.signal,
              allowLoopbackHttp: loopbackAllowed,
              customFetcher,
            });
          },
          original,
          origin,
        );
      } catch (error) {
        if (!(error instanceof UnknownExternalOperation)) throw error;
        // Ambiguous transport outcome: transition to 'unknown' so caller reconciles instead of double-booking.
        return context.edit(bookingRef, async graph => {
          const latest = await graph.read(bookingRef);
          const latestData = merchantAgentBookingData.parse(latest.properties);
          if (latestData.state === expectedStateForStep(step) || latestData.state === 'unknown') return;
          await graph.edit(bookingRef, latest.revision, { state: 'unknown' });
        });
      }
    }

    if (step !== 'reconcile') {
      const expectedState = expectedStateForStep(step);
      if (reply.state !== expectedState) {
        throw new Conflict(`MerchantAgent returned state=${reply.state} for step=${step}, expected ${expectedState}`);
      }
    }

    const receiptsToVerify: SignedCommitmentReceipt[] = reply.receipt
      ? [reply.receipt]
      : (reply.receipts ?? []);

    const requiredStep = step === 'reconcile' ? requiredReceiptStepForState(reply.state) : step;
    if (requiredStep && receiptsToVerify.length === 0) {
      throw new Conflict(`MerchantAgent did not return a merchant_signed JWS receipt for state=${reply.state}`);
    }

    const verifiedReceipts: { receipt: SignedCommitmentReceipt; verified: VerifiedCommitmentReceipt }[] = [];
    for (const candidate of receiptsToVerify) {
      const verified = await verifyCommitmentReceipt(candidate, {
        expectedTermsDigest: current.termsDigest,
        expectedStep: step === 'reconcile' ? undefined : step,
        expectedContractDigest: pinnedContractDigest,
        jwksUri: agent.jwksUri,
        allowLoopbackHttp: loopbackAllowed,
        signal: context.signal,
        fetcher: customFetcher,
      });
      verifiedReceipts.push({ receipt: candidate, verified });
    }
    if (requiredStep && !verifiedReceipts.some(v => v.verified.step === requiredStep)) {
      throw new Conflict(`MerchantAgent response for state=${reply.state} did not include a verified ${requiredStep} receipt`);
    }

    const anchor = traceAnchorFor(context);
    const hasTraceAnchor = Boolean(anchor.taskId || anchor.requestId);

    return context.edit(bookingRef, async graph => {
      const latest = await graph.read(bookingRef);
      const latestData = merchantAgentBookingData.parse(latest.properties);
      if (latestData.termsDigest !== current.termsDigest || latestData.merchantAgentId !== current.merchantAgentId) {
        throw new Conflict('MerchantAgentBooking terms or merchant binding changed concurrently');
      }
      const existingSignatures = new Set(latestData.receipts.map(r => r.signature));
      const newlyAppended = verifiedReceipts.filter(v => !existingSignatures.has(v.receipt.signature));
      const mergedReceipts = [
        ...latestData.receipts,
        ...newlyAppended.map(v => v.receipt),
      ];
      if (mergedReceipts.length > MAX_MERCHANT_RECEIPTS) {
        throw new Conflict(`MerchantAgentBooking exceeds maximum of ${MAX_MERCHANT_RECEIPTS} receipts`);
      }
      await graph.edit(bookingRef, latest.revision, {
        state: reply.state,
        receipts: mergedReceipts,
      });
      if (hasTraceAnchor) {
        for (const item of newlyAppended) {
          await recordReceiptVerificationTrace(db, anchor, item.verified, agent.id, graph.client);
        }
      }
    });
  };

  return new Map<string, FunctionHandler>([
    ['registerMerchantAgent', async (raw, context) => {
      if (!context.edit || context.objects.model.scenario) {
        throw new Conflict('Apply a formal RegisterMerchantAgent Action');
      }
      context.objects.access.require(context.objects.model.document.id, 'manage_definition', context.objects.model.document.id);
      const input = registerMerchantAgentInput.parse(raw);
      assertSameOriginEndpoints(input.agentCardUrl, input.a2aEndpoint, input.jwksUri, allowLoopbackHttp());
      const ref = { type: merchantAgentType, id: input.id };
      return context.edit(ref, async graph => {
        await graph.create(ref, merchantAgentData.parse({
          id: input.id,
          name: input.name,
          agentCardUrl: input.agentCardUrl,
          a2aEndpoint: input.a2aEndpoint,
          jwksUri: input.jwksUri,
          contractId: networkContract.id,
          contractVersion: networkContract.version,
          contractDigest: pinnedContractDigest,
          supportedInterfaces: ['Commitment', 'TableReservation'],
          status: 'pending_verification',
          routable: false,
          verifiedSteps: [],
        }));
      });
    }],

    ['verifyMerchantAgentAdmission', async (raw, context) => {
      if (!context.edit || context.objects.model.scenario) {
        throw new Conflict('Apply a formal VerifyMerchantAgentAdmission Action');
      }
      context.objects.access.require(context.objects.model.document.id, 'manage_definition', context.objects.model.document.id);
      const { agent: agentRef } = merchantAgentRefInput.parse(raw);
      if (agentRef.type !== merchantAgentType) throw new Conflict('Reference a MerchantAgent');
      const agent = merchantAgentData.parse((await context.objects.read(agentRef)).properties);
      if (agent.status === 'suspended') {
        throw new Conflict('Suspended MerchantAgent cannot be re-admitted without administrative unsuspension');
      }

      const loopbackAllowed = allowLoopbackHttp();
      const failAdmission = (reason: string) =>
        context.edit!(agentRef, async graph => {
          const latest = await graph.read(agentRef);
          await graph.edit(agentRef, latest.revision, {
            status: 'rejected',
            routable: false,
            verifiedSteps: [],
            rejectionReason: sanitizeRejectionReason(reason),
          });
        });

      try {
        assertSameOriginEndpoints(agent.agentCardUrl, agent.a2aEndpoint, agent.jwksUri, loopbackAllowed);

        // 1. Fetch & validate Agent Card ontologyContracts extension and A2A endpoint binding against pinned EigosNetwork v2 digest.
        const cardReply = await merchantHttpRequest(agent.agentCardUrl, {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal: context.signal,
          allowLoopbackHttp: loopbackAllowed,
          customFetcher,
        });
        if (cardReply.status < 200 || cardReply.status >= 300) {
          return failAdmission(`Failed to fetch Agent Card (HTTP ${cardReply.status})`);
        }
        let cardJson: unknown;
        try {
          cardJson = JSON.parse(cardReply.body);
        } catch {
          return failAdmission('Agent Card response is not valid JSON');
        }
        if (!cardSupportsEndpoint(cardJson, agent.a2aEndpoint)) {
          return failAdmission('Agent Card supportedInterfaces does not declare the registered a2aEndpoint');
        }
        const contracts = readAgentCardContracts(cardJson);
        const matched = contracts.find(
          c => c.id === networkContract.id && c.digest === pinnedContractDigest && c.interfaces.includes('TableReservation'),
        );
        if (!matched) {
          return failAdmission(`Agent Card does not declare pinned ${networkContract.id} v${networkContract.version} (${pinnedContractDigest}) with TableReservation`);
        }
        const effectiveJwksUri = matched.jwksUri ?? agent.jwksUri;
        assertSameOriginEndpoints(agent.agentCardUrl, agent.a2aEndpoint, effectiveJwksUri, loopbackAllowed);

        // 2. Run synthetic hold -> confirm -> cancel -> reconcile admission rehearsal with a dynamic future date & unique ref.
        const futureDate = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
        const syntheticTerms = tableReservationTerms.parse({
          restaurant: agent.name,
          city: 'Shanghai',
          branch: 'Synthetic Admission Branch',
          date: futureDate,
          time: '19:00',
          partySize: 2,
          seating: 'hall',
        });
        const syntheticDigest = canonicalTermsDigest(syntheticTerms);
        const syntheticRef = { type: merchantAgentBookingType, id: `synthetic-admission-${agent.id}-${randomUUID().slice(0, 8)}` };
        const nowIso = new Date().toISOString();

        const steps: {
          step: 'hold' | 'confirm' | 'cancel' | 'reconcile';
          expectedState: string;
          requiredReceiptStep: 'hold' | 'confirm' | 'cancel';
          input: Record<string, unknown>;
        }[] = [
          {
            step: 'hold',
            expectedState: 'held',
            requiredReceiptStep: 'hold',
            input: { commitment: syntheticRef, synthetic: true, terms: syntheticTerms },
          },
          {
            step: 'confirm',
            expectedState: 'confirmed',
            requiredReceiptStep: 'confirm',
            input: {
              commitment: syntheticRef,
              synthetic: true,
              approval: { termsDigest: syntheticDigest, approvedAt: nowIso },
              contact: { name: 'Synthetic Admission', phone: 'relay-0000' },
            },
          },
          {
            step: 'cancel',
            expectedState: 'canceled',
            requiredReceiptStep: 'cancel',
            input: { commitment: syntheticRef, synthetic: true, reason: 'Synthetic admission verification cleanup' },
          },
          {
            step: 'reconcile',
            expectedState: 'canceled',
            requiredReceiptStep: 'cancel',
            input: { commitment: syntheticRef, synthetic: true },
          },
        ];

        const verifiedSteps: ('hold' | 'confirm' | 'cancel' | 'reconcile')[] = [];
        const evidenceHashes: string[] = [];
        const admissionVerifications: VerifiedCommitmentReceipt[] = [];
        const seenAdmissionSignatures = new Set<string>();
        for (const spec of steps) {
          const reply = await callMerchantA2a(
            agent.a2aEndpoint,
            {
              kind: 'ontology.interface_action_call',
              contractDigest: pinnedContractDigest,
              interface: 'TableReservation',
              action: spec.step,
              object: syntheticRef,
              termsDigest: syntheticDigest,
              input: spec.input,
            },
            {
              signal: context.signal,
              allowLoopbackHttp: loopbackAllowed,
              customFetcher,
            },
          );
          if (reply.state !== spec.expectedState) {
            return failAdmission(`Admission step ${spec.step} returned state=${reply.state}, expected ${spec.expectedState}`);
          }
          const receipts = reply.receipt ? [reply.receipt] : (reply.receipts ?? []);
          if (!receipts.length) {
            return failAdmission(`Admission step ${spec.step} returned no signed receipt`);
          }
          let sawRequiredReceipt = false;
          for (const candidate of receipts) {
            const verified = await verifyCommitmentReceipt(candidate, {
              expectedTermsDigest: syntheticDigest,
              expectedStep: spec.step === 'reconcile' ? undefined : spec.step,
              expectedContractDigest: pinnedContractDigest,
              jwksUri: effectiveJwksUri,
              allowLoopbackHttp: loopbackAllowed,
              signal: context.signal,
              fetcher: customFetcher,
            });
            if (verified.step === spec.requiredReceiptStep) sawRequiredReceipt = true;
            evidenceHashes.push(digest(verified));
            if (!seenAdmissionSignatures.has(candidate.signature)) {
              seenAdmissionSignatures.add(candidate.signature);
              admissionVerifications.push(verified);
            }
          }
          if (!sawRequiredReceipt) {
            return failAdmission(`Admission step ${spec.step} did not return a verified ${spec.requiredReceiptStep} receipt`);
          }
          verifiedSteps.push(spec.step);
        }

        const verifiedAt = new Date().toISOString();
        const verificationDigest = digest({
          agentId: agent.id,
          contractDigest: pinnedContractDigest,
          jwksUri: effectiveJwksUri,
          verifiedSteps,
          evidenceHashes,
        });

        const anchor = traceAnchorFor(context);
        const hasTraceAnchor = Boolean(anchor.taskId || anchor.requestId);
        return context.edit(agentRef, async graph => {
          const latest = await graph.read(agentRef);
          await graph.edit(agentRef, latest.revision, {
            jwksUri: effectiveJwksUri,
            supportedInterfaces: matched.interfaces,
            status: 'verified',
            routable: true,
            verifiedSteps,
            lastVerifiedAt: verifiedAt,
            verificationDigest,
            rejectionReason: null,
          });
          if (hasTraceAnchor) {
            for (const verified of admissionVerifications) {
              await recordReceiptVerificationTrace(db, anchor, verified, agent.id, graph.client);
            }
          }
        });
      } catch (error) {
        if (error instanceof PermissionDenied) throw error;
        return failAdmission(error instanceof Error ? error.message : 'Merchant agent admission failed');
      }
    }],

    ['prepareMerchantAgentBooking', async (raw, context) => {
      if (!context.edit || context.objects.model.scenario || !context.operationId) {
        throw new Conflict('Apply a formal PrepareMerchantAgentBooking Action');
      }
      const input = prepareMerchantAgentBookingInput.parse(raw);
      if (input.agent.type !== merchantAgentType) throw new Conflict('Reference a MerchantAgent');
      const agent = merchantAgentData.parse((await context.objects.read(input.agent)).properties);
      if (!agent.routable || agent.status !== 'verified') {
        throw new Conflict(`MerchantAgent ${agent.id} must pass synthetic admission verification before accepting bookings`);
      }
      if (agent.contractDigest !== pinnedContractDigest) {
        throw new Conflict('MerchantAgent contract digest no longer matches the pinned EigosNetwork contract');
      }
      const tDigest = canonicalTermsDigest(input.terms);
      const bookingRef = {
        type: merchantAgentBookingType,
        id: digest([context.principal.owner, context.operationId, merchantAgentBookingType]),
      };
      return context.edit(bookingRef, async graph => {
        await graph.create(bookingRef, merchantAgentBookingData.parse({
          id: bookingRef.id,
          name: `${input.terms.restaurant} ${input.terms.date} ${input.terms.time}`,
          merchantAgentId: agent.id,
          merchantAgentUrl: agent.a2aEndpoint,
          state: 'offered',
          termsDigest: tDigest,
          ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
          receipts: [],
          ...input.terms,
        }));
        await graph.link({ type: merchantAgentBookingLink, from: input.agent, to: bookingRef });
      });
    }],

    ['holdMerchantAgentBooking', executeBookingStep('hold')],
    ['confirmMerchantAgentBooking', executeBookingStep('confirm')],
    ['cancelMerchantAgentBooking', executeBookingStep('cancel')],
    ['reconcileMerchantAgentBooking', executeBookingStep('reconcile')],
  ]);
}

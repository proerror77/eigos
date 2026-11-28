import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Conflict, digest } from '../core/identity.js';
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
import type { Database } from '../runtime/database.js';
import type { FunctionContext, FunctionHandler } from '../runtime/functions.js';
import {
  canonicalTermsDigest,
  readAgentCardContracts,
  recordReceiptVerificationTrace,
  signedCommitmentReceiptSchema,
  verifyCommitmentReceipt,
  type SignedCommitmentReceipt,
} from '../runtime/network-federation.js';

const pinnedContractDigest = new Ontology(networkContract).digest;

const merchantStepResponseSchema = z.object({
  state: z.enum(['offered', 'held', 'confirmed', 'fulfilled', 'canceled', 'expired', 'unknown']),
  receipt: signedCommitmentReceiptSchema.optional(),
  receipts: z.array(signedCommitmentReceiptSchema).optional(),
});

async function callMerchantA2a(
  fetcher: typeof fetch,
  endpoint: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<z.infer<typeof merchantStepResponseSchema>> {
  const messageId = randomUUID();
  const response = await fetcher(endpoint, {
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
    signal,
  });
  if (!response.ok) throw new Conflict(`Merchant agent A2A call failed with HTTP ${response.status}`);
  const rpc = (await response.json()) as {
    error?: { message?: string };
    result?: {
      task?: { artifacts?: { parts?: { data?: unknown }[] }[] };
      artifacts?: { parts?: { data?: unknown }[] }[];
      data?: unknown;
    };
  };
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

export function merchantAgentFunctions(
  db: Database,
  fetcher: typeof fetch = fetch,
): ReadonlyMap<string, FunctionHandler> {
  const executeBookingStep = (
    step: 'hold' | 'confirm' | 'cancel' | 'reconcile',
  ): FunctionHandler => async (raw, context: FunctionContext) => {
    if (!context.edit || context.objects.model.scenario) {
      throw new Conflict('Apply a formal MerchantAgentBooking Action');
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

    if (step === 'confirm') {
      const { approval } = parsedInput as z.infer<typeof confirmMerchantAgentBookingInput>;
      if (approval.termsDigest !== current.termsDigest) {
        throw new Conflict('Approval termsDigest does not match the offered MerchantAgentBooking terms');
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

    const reply = await callMerchantA2a(fetcher, agent.a2aEndpoint, a2aPayload, context.signal);
    const receiptsToVerify: SignedCommitmentReceipt[] = reply.receipt
      ? [reply.receipt]
      : (reply.receipts ?? []);

    if (step !== 'reconcile' && receiptsToVerify.length === 0) {
      throw new Conflict(`MerchantAgent did not return a merchant_signed JWS receipt for step=${step}`);
    }

    const verifiedReceipts: { receipt: SignedCommitmentReceipt; verified: Awaited<ReturnType<typeof verifyCommitmentReceipt>> }[] = [];
    for (const candidate of receiptsToVerify) {
      const verified = await verifyCommitmentReceipt(candidate, {
        expectedTermsDigest: current.termsDigest,
        expectedStep: step === 'reconcile' ? undefined : step,
        expectedContractDigest: pinnedContractDigest,
        jwksUri: agent.jwksUri,
        fetcher,
      });
      verifiedReceipts.push({ receipt: candidate, verified });
    }

    const existingSignatures = new Set(current.receipts.map(r => r.signature));
    const mergedReceipts = [
      ...current.receipts,
      ...verifiedReceipts.map(v => v.receipt).filter(r => !existingSignatures.has(r.signature)),
    ];

    const result = await context.edit(bookingRef, async graph => {
      const latest = await graph.read(bookingRef);
      await graph.edit(bookingRef, latest.revision, {
        state: reply.state,
        receipts: mergedReceipts,
      });
    });
    if (context.operationId || context.taskId) {
      for (const item of verifiedReceipts) {
        await recordReceiptVerificationTrace(
          db,
          {
            owner: context.principal.owner,
            release: context.objects.model.release,
            projection: context.objects.model.projection,
            ...(context.taskId ? { taskId: context.taskId } : { requestId: context.operationId }),
          },
          item.verified,
          agent.a2aEndpoint,
        );
      }
    }
    return result;
  };

  return new Map<string, FunctionHandler>([
    ['registerMerchantAgent', async (raw, context) => {
      if (!context.edit || context.objects.model.scenario) {
        throw new Conflict('Apply a formal RegisterMerchantAgent Action');
      }
      const input = registerMerchantAgentInput.parse(raw);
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
      const { agent: agentRef } = merchantAgentRefInput.parse(raw);
      if (agentRef.type !== merchantAgentType) throw new Conflict('Reference a MerchantAgent');
      const agent = merchantAgentData.parse((await context.objects.read(agentRef)).properties);

      const failAdmission = (reason: string) =>
        context.edit!(agentRef, async graph => {
          const latest = await graph.read(agentRef);
          await graph.edit(agentRef, latest.revision, {
            status: 'rejected',
            routable: false,
            verifiedSteps: [],
            rejectionReason: reason.slice(0, 500),
          });
        });

      try {
        // 1. Fetch & validate Agent Card ontologyContracts extension against pinned EigosNetwork v2 digest.
        const cardRes = await fetcher(agent.agentCardUrl, { headers: { accept: 'application/json' }, signal: context.signal });
        if (!cardRes.ok) return failAdmission(`Failed to fetch Agent Card (${cardRes.status})`);
        const cardJson = await cardRes.json();
        const contracts = readAgentCardContracts(cardJson);
        const matched = contracts.find(
          c => c.id === networkContract.id && c.digest === pinnedContractDigest && c.interfaces.includes('TableReservation'),
        );
        if (!matched) {
          return failAdmission(`Agent Card does not declare pinned ${networkContract.id} v${networkContract.version} (${pinnedContractDigest}) with TableReservation`);
        }
        const effectiveJwksUri = matched.jwksUri ?? agent.jwksUri;

        // 2. Run synthetic hold -> confirm -> cancel -> reconcile admission rehearsal.
        const syntheticTerms = tableReservationTerms.parse({
          restaurant: agent.name,
          city: 'Shanghai',
          branch: 'Synthetic Admission Branch',
          date: '2026-12-28',
          time: '19:00',
          partySize: 2,
          seating: 'hall',
        });
        const syntheticDigest = canonicalTermsDigest(syntheticTerms);
        const syntheticRef = { type: merchantAgentBookingType, id: `synthetic-admission-${agent.id}` };
        const nowIso = new Date().toISOString();

        const steps: {
          step: 'hold' | 'confirm' | 'cancel' | 'reconcile';
          expectedState: string;
          input: Record<string, unknown>;
        }[] = [
          {
            step: 'hold',
            expectedState: 'held',
            input: { commitment: syntheticRef, synthetic: true, terms: syntheticTerms },
          },
          {
            step: 'confirm',
            expectedState: 'confirmed',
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
            input: { commitment: syntheticRef, synthetic: true, reason: 'Synthetic admission verification cleanup' },
          },
          {
            step: 'reconcile',
            expectedState: 'canceled',
            input: { commitment: syntheticRef, synthetic: true },
          },
        ];

        const verifiedSteps: ('hold' | 'confirm' | 'cancel' | 'reconcile')[] = [];
        const evidenceHashes: string[] = [];
        for (const spec of steps) {
          const reply = await callMerchantA2a(
            fetcher,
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
            context.signal,
          );
          if (reply.state !== spec.expectedState) {
            return failAdmission(`Admission step ${spec.step} returned state=${reply.state}, expected ${spec.expectedState}`);
          }
          const receipts = reply.receipt ? [reply.receipt] : (reply.receipts ?? []);
          if (!receipts.length) {
            return failAdmission(`Admission step ${spec.step} returned no signed receipt`);
          }
          for (const candidate of receipts) {
            const verified = await verifyCommitmentReceipt(candidate, {
              expectedTermsDigest: syntheticDigest,
              expectedStep: spec.step === 'reconcile' ? undefined : spec.step,
              expectedContractDigest: pinnedContractDigest,
              jwksUri: effectiveJwksUri,
              fetcher,
            });
            evidenceHashes.push(digest(verified));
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
          });
        });
      } catch (error) {
        return failAdmission(error instanceof Error ? error.message : String(error));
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

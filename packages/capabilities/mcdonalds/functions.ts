import type { z } from 'zod';
import { Conflict, digest } from '../../core/identity.js';
import {
  mcdonaldsCouponClaim, mcdonaldsCouponClaimCapability, mcdonaldsCouponClaimInput,
  mcdonaldsCouponClaimRefInput, mcdonaldsCouponClaimResult, mcdonaldsCouponClaimType,
  mcdonaldsCreateCapability, mcdonaldsDeliveryConfirmation, mcdonaldsDeliveryCreated,
  mcdonaldsDeliveryInput, mcdonaldsDeliveryOrder, mcdonaldsDeliveryQuote,
  mcdonaldsDeliveryRefInput, mcdonaldsDeliveryStoreLink, mcdonaldsOrderType,
  mcdonaldsPreviewCapability, mcdonaldsReads, mcdonaldsReply, mcdonaldsSource,
  mcdonaldsStatusTransitions, mcdonaldsStoreType,
} from '../../ontology/mcdonalds.js';
import type { ObjectRef } from '../../ontology/schema.js';
import type { Objects } from '../../runtime/objects.js';
import { json } from '../../ontology/service-contracts.js';
import type { FunctionContext, FunctionHandler } from '../../runtime/functions.js';
import { PARequests } from '../../runtime/pa.js';

async function request(ctx: FunctionContext, capability: string, input: Record<string, unknown>, schema: z.ZodType) {
  const execution = ctx.execution;
  if (!execution) throw new Conflict('Use the original authenticated PA task for McDonald’s');
  const reply = mcdonaldsReply(schema);
  const answer = reply.parse(await new PARequests(execution.tasks).request(
    execution.task, capability, capability, input, json(reply),
  ));
  if (answer.status !== 'available') throw new Conflict(`McDonald’s PA result: ${answer.status}`);
  const observed = Date.parse(answer.observedAt);
  const longRunning = capability === mcdonaldsCreateCapability || capability === mcdonaldsCouponClaimCapability;
  if (observed > Date.now() + 5000 || (!longRunning && observed < Date.now() - 300000))
    throw new Conflict('McDonald’s PA evidence is outside its freshness window');
  const { status: _status, ...observation } = answer;
  return observation;
}

const terms = (items: (z.infer<typeof mcdonaldsDeliveryInput>['items'][number])[]) =>
  items.map(({ productCode, quantity }) => ({ productCode, quantity }));

function requireEdit(ctx: FunctionContext) {
  if (!ctx.edit || !ctx.execution || ctx.objects.model.scenario)
    throw new Conflict('Use a live McDonald’s Action on the original authenticated PA task');
  return { stage: ctx.edit, taskId: ctx.execution.task.id };
}

type DeliveryOrder = z.infer<typeof mcdonaldsDeliveryOrder>;

async function linkStore(graph: Objects, order: ObjectRef, quote: z.infer<typeof mcdonaldsDeliveryQuote>, observedAt: string) {
  const store = { type: mcdonaldsStoreType, id: digest([mcdonaldsStoreType, quote.store.storeCode, quote.store.beCode]) };
  await graph.ingestBatch([{ ref: store, properties: { ...quote.store, id: store.id, observedAt } }], mcdonaldsSource, observedAt);
  await graph.link({ type: mcdonaldsDeliveryStoreLink, from: order, to: store });
}

async function ensureStore(graph: Objects, order: ObjectRef, current: DeliveryOrder) {
  if (!(await graph.follow(order, 'store')).length)
    await linkStore(graph, order, current.quote, new Date(Date.parse(current.expiresAt) - 300000).toISOString());
}

export function mcdonaldsFunctions(): ReadonlyMap<string, FunctionHandler> {
  const handlers = new Map<string, FunctionHandler>();
  for (const [name, operation] of Object.entries(mcdonaldsReads)) {
    handlers.set(name, async (raw, ctx) => {
      const input = operation.input.parse(raw);
      const observation = await request(ctx, operation.capability, input, operation.result);
      const result = observation.data as { productCode?: string; orderId?: string };
      if (('productCode' in input && result.productCode !== input.productCode) ||
          ('orderId' in input && result.orderId !== input.orderId))
        throw new Conflict('The McDonald’s PA returned a different product or order');
      return observation;
    });
  }

  handlers.set('claimMcDonaldsCoupons', async (raw, ctx) => {
    const { stage, taskId } = requireEdit(ctx), input = mcdonaldsCouponClaimInput.parse(raw);
    const answer = await request(ctx, mcdonaldsCouponClaimCapability, input, mcdonaldsCouponClaimResult);
    const receipt = mcdonaldsCouponClaimResult.parse(answer.data);
    if (Date.parse(receipt.dispatchedAt) > Date.parse(answer.observedAt) + 5000)
      throw new Conflict('McDonald’s coupon claim timestamp is invalid');
    const claim = { type: mcdonaldsCouponClaimType, id: digest([ctx.principal.owner, taskId, answer.connectionRef]) };
    return stage(claim, async graph => {
      await graph.create(claim, {
        id: claim.id,
        name: `麦当劳领券（${receipt.claimedCount} 张）`,
        connectionRef: answer.connectionRef,
        sourceTaskId: taskId,
        observedAt: answer.observedAt,
        state: 'claimed',
        claimedCount: receipt.claimedCount,
        summary: receipt.summary,
        coupons: receipt.coupons,
        evidence: answer.evidence,
      });
    });
  });

  handlers.set('previewMcDonaldsDelivery', async (raw, ctx) => {
    const { stage, taskId } = requireEdit(ctx), input = mcdonaldsDeliveryInput.parse(raw);
    if (new Set(input.items.map(item => item.productCode)).size !== input.items.length)
      throw new Conflict('Combine quantities for identical McDonald’s product codes');
    const answer = await request(ctx, mcdonaldsPreviewCapability, input, mcdonaldsDeliveryQuote);
    const quote = mcdonaldsDeliveryQuote.parse(answer.data);
    if (quote.store.storeCode !== input.storeCode || quote.store.beCode !== input.beCode ||
        quote.addressId !== input.addressId || digest(terms(quote.items)) !== digest(input.items) ||
        (quote.reservationDate ?? undefined) !== input.reservationDate)
      throw new Conflict('McDonald’s preview differs from the selected store, address or items');
    if (quote.totalMinor > quote.originalTotalMinor)
      throw new Conflict('McDonald’s preview returned inconsistent pricing');
    const quoteDigest = digest(quote);
    const order = { type: mcdonaldsOrderType, id: digest([ctx.principal.owner, taskId, quoteDigest]) };
    return stage(order, async graph => {
      await graph.create(order, {
        id: order.id,
        name: quote.store.name,
        quote,
        quoteDigest,
        connectionRef: answer.connectionRef,
        sourceTaskId: taskId,
        observedAt: answer.observedAt,
        expiresAt: new Date(Date.parse(answer.observedAt) + 300000).toISOString(),
        state: 'previewed',
        merchantOrderId: null,
        merchantAmountMinor: null,
        evidence: answer.evidence,
      });
      await linkStore(graph, order, quote, answer.observedAt);
    });
  });

  handlers.set('submitMcDonaldsDelivery', async (raw, ctx) => {
    const { stage, taskId } = requireEdit(ctx), { order } = mcdonaldsDeliveryRefInput.parse(raw);
    if (order.type !== mcdonaldsOrderType) throw new Conflict('Reference the original McDonald’s delivery preview');
    const current = await ctx.objects.read(order), p = mcdonaldsDeliveryOrder.parse(current.properties);
    if (p.sourceTaskId !== taskId || p.state !== 'previewed')
      throw new Conflict('Use the McDonald’s preview from this original PA task');
    const confirmation = mcdonaldsDeliveryConfirmation.parse({
      order, quote: p.quote, quoteDigest: p.quoteDigest, connectionRef: p.connectionRef, expiresAt: p.expiresAt,
    });
    const answer = await request(ctx, mcdonaldsCreateCapability, confirmation, mcdonaldsDeliveryCreated);
    const receipt = mcdonaldsDeliveryCreated.parse(answer.data);
    if (answer.connectionRef !== p.connectionRef || receipt.quoteDigest !== p.quoteDigest ||
        Date.parse(receipt.dispatchedAt) > Date.parse(p.expiresAt) ||
        Date.parse(receipt.dispatchedAt) < Date.parse(p.observedAt) ||
        Date.parse(receipt.dispatchedAt) > Date.parse(answer.observedAt))
      throw new Conflict('McDonald’s order receipt differs from the approved preview; read the original merchant order');
    return stage(order, async graph => {
      const latest = await graph.read(order);
      if (latest.revision !== current.revision) throw new Conflict('The original McDonald’s preview has changed');
      const priceChanged = receipt.totalMinor !== null && receipt.totalMinor !== p.quote.totalMinor;
      const state = priceChanged ? 'price_changed' : receipt.paymentRequired ? 'awaiting_payment' : 'placed';
      await ensureStore(graph, order, p);
      await graph.edit(order, latest.revision, {
        state,
        merchantOrderId: receipt.orderId,
        merchantAmountMinor: receipt.totalMinor,
        observedAt: answer.observedAt,
      });
    });
  });

  handlers.set('refreshMcDonaldsDeliveryStatus', async (raw, ctx) => {
    const { stage } = requireEdit(ctx), { order } = mcdonaldsDeliveryRefInput.parse(raw);
    if (order.type !== mcdonaldsOrderType) throw new Conflict('Reference the original McDonald’s delivery order');
    const previous = mcdonaldsDeliveryOrder.parse((await ctx.objects.read(order)).properties);
    if (!previous.merchantOrderId) throw new Conflict('Use a McDonald’s order with an original merchant ID');
    const operation = mcdonaldsReads.readMcDonaldsDeliveryStatus;
    const observed = await request(ctx, operation.capability, { orderId: previous.merchantOrderId }, operation.result);
    const status = operation.result.parse(observed.data);
    if (status.orderId !== previous.merchantOrderId || observed.connectionRef !== previous.connectionRef)
      throw new Conflict('McDonald’s delivery status belongs to a different order or PA connection');
    return stage(order, async graph => {
      const row = await graph.read(order), current = mcdonaldsDeliveryOrder.parse(row.properties);
      if (current.merchantOrderId !== status.orderId || current.connectionRef !== observed.connectionRef)
        throw new Conflict('The original McDonald’s merchant authority changed');
      await ensureStore(graph, order, current);
      if (Date.parse(observed.observedAt) < Date.parse(current.observedAt) ||
          !mcdonaldsStatusTransitions.some(({ from, to }) => from === current.state && to === status.providerStatus))
        return;
      await graph.edit(order, row.revision, { state: status.providerStatus, observedAt: observed.observedAt });
    });
  });

  handlers.set('readMcDonaldsDelivery', async (raw, ctx) => {
    const { order } = mcdonaldsDeliveryRefInput.parse(raw);
    if (order.type !== mcdonaldsOrderType) throw new Conflict('Reference a McDonald’s delivery order');
    const { connectionRef: _connection, sourceTaskId: _task, ...details } =
      mcdonaldsDeliveryOrder.parse((await ctx.objects.read(order)).properties);
    return { order, details };
  });

  handlers.set('readMcDonaldsCouponClaim', async (raw, ctx) => {
    const { claim } = mcdonaldsCouponClaimRefInput.parse(raw);
    if (claim.type !== mcdonaldsCouponClaimType) throw new Conflict('Reference a McDonald’s coupon claim');
    const { connectionRef: _connection, sourceTaskId: _task, ...details } =
      mcdonaldsCouponClaim.parse((await ctx.objects.read(claim)).properties);
    return { claim, details };
  });

  return handlers;
}

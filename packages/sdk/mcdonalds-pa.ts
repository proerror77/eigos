import { lstat, mkdir, open, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { Conflict, digest } from '../core/identity.js';
import { readPrivateSourceFile } from '../core/private-source.js';
import {
  mcdonaldsCouponClaimCapability, mcdonaldsCouponClaimInput, mcdonaldsCouponClaimResult,
  mcdonaldsCreateCapability, mcdonaldsDeliveryConfirmation, mcdonaldsDeliveryCreated,
  mcdonaldsDeliveryInput, mcdonaldsEvidence, mcdonaldsOrderType,
  mcdonaldsPreviewCapability, mcdonaldsReads,
} from '../ontology/mcdonalds.js';
import type { OntologyClient } from './client.js';
import { McDonaldsMcp } from './mcdonalds-mcp.js';

const requestSchema = z.object({
  kind: z.literal('pa-request'),
  taskId: z.uuid(),
  requestId: z.uuid(),
  capability: z.string(),
  input: z.record(z.string(), z.unknown()),
});
const orderReceiptSchema = z.strictObject({
  response: mcdonaldsEvidence.extend({ status: z.literal('available'), data: mcdonaldsDeliveryCreated }),
  paymentLink: z.string().optional(),
  priceChanged: z.boolean(),
});
const claimReceiptSchema = z.strictObject({
  response: mcdonaldsEvidence.extend({ status: z.literal('available'), data: mcdonaldsCouponClaimResult }),
});

type OrderReceipt = z.infer<typeof orderReceiptSchema>;
type ClaimReceipt = z.infer<typeof claimReceiptSchema>;
type Result = { response: Record<string, unknown>; paymentLink?: string; priceChanged?: boolean };
type Request = z.infer<typeof requestSchema>;
type Client = Pick<OntologyClient, 'request'>;
export type McDonaldsPAMode = 'read' | 'claim' | 'submit';

export interface McDonaldsPAOptions {
  ontology: Client;
  provider: McDonaldsMcp;
  /** Stable, random ID of the PA’s local connection, unique to that PA installation. */
  localConnectionId: string;
  privateDirectory: string;
  /** The PA host asks its human user using these exact terms, outside the EIGOS execution Agent. */
  confirm?: (preview: z.infer<typeof mcdonaldsDeliveryConfirmation>, signal: AbortSignal) => boolean | Promise<boolean>;
  /** Explicit human confirmation before binding coupons to the user’s McDonald’s account. */
  confirmClaim?: (request: z.infer<typeof mcdonaldsCouponClaimInput>, signal: AbortSignal) => boolean | Promise<boolean>;
}

export class McDonaldsPA {
  private readonly connectionRef: string;
  constructor(private readonly options: McDonaldsPAOptions) {
    if (!isAbsolute(options.privateDirectory) || !/^[0-9a-f]{64}$/.test(options.localConnectionId))
      throw new Conflict('Configure an owned private PA directory and connection identity');
    this.connectionRef = options.provider.connectionRef(options.localConnectionId);
  }

  /** Load the waiting task from EIGOS and reply through the existing authenticated PA continuation. */
  async answer(taskId: string, signal = AbortSignal.timeout(90000), mode: McDonaldsPAMode = 'read') {
    z.uuid().parse(taskId);
    const task = await this.options.ontology.request<{ id: string; state: string; result: unknown }>(`tasks/${taskId}`, undefined, signal);
    const request = requestSchema.parse(task.result);
    if (task.id !== taskId || request.taskId !== taskId || task.state !== 'input-required')
      throw new Conflict('The original McDonald’s task is not waiting for this PA response');
    const result = await this.dispatch(request, signal, mode);
    const continuation = await this.options.ontology.request(
      `tasks/${taskId}/pa-response`, { requestId: request.requestId, response: result.response }, signal,
    );
    // Payment links remain strictly on the PA host speaking to the user.
    return { continuation, paymentLink: result.paymentLink, priceChanged: result.priceChanged };
  }

  private available(data: unknown) {
    return {
      status: 'available' as const,
      connectionRef: this.connectionRef,
      observedAt: new Date().toISOString(),
      evidence: 'pa_reported' as const,
      data,
    };
  }

  private async ensurePrivateDirectory() {
    const directory = this.options.privateDirectory;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.())
      throw new Conflict('The PA journal requires an owned private directory');
    return directory;
  }

  private async dispatch(request: Request, signal: AbortSignal, mode: McDonaldsPAMode): Promise<Result> {
    if (request.capability === mcdonaldsCreateCapability) {
      if (mode !== 'submit' || !this.options.confirm)
        throw new Conflict('The PA host must present this exact McDonald’s preview for user confirmation');
      return this.submit(request, signal);
    }
    if (request.capability === mcdonaldsCouponClaimCapability) {
      if (mode !== 'claim' || !this.options.confirmClaim)
        throw new Conflict('The PA host must confirm coupon binding with the user before mutating the account');
      return this.claim(request, signal);
    }
    const provider = this.options.provider;
    const read = async () => {
      switch (request.capability) {
        case mcdonaldsReads.readMcDonaldsCampaigns.capability:
          return provider.campaigns(mcdonaldsReads.readMcDonaldsCampaigns.input.parse(request.input), signal);
        case mcdonaldsReads.listMcDonaldsAvailableCoupons.capability:
          mcdonaldsReads.listMcDonaldsAvailableCoupons.input.parse(request.input);
          return provider.availableCoupons(signal);
        case mcdonaldsReads.listMcDonaldsMyCoupons.capability:
          return provider.myCoupons(mcdonaldsReads.listMcDonaldsMyCoupons.input.parse(request.input), signal);
        case mcdonaldsReads.listMcDonaldsStoreCoupons.capability:
          return provider.storeCoupons(mcdonaldsReads.listMcDonaldsStoreCoupons.input.parse(request.input), signal);
        case mcdonaldsReads.listMcDonaldsNutritionFoods.capability:
          return provider.nutritionFoods(mcdonaldsReads.listMcDonaldsNutritionFoods.input.parse(request.input), signal);
        case mcdonaldsReads.listMcDonaldsDeliveryAddresses.capability:
          mcdonaldsReads.listMcDonaldsDeliveryAddresses.input.parse(request.input);
          return provider.addresses(signal);
        case mcdonaldsReads.listMcDonaldsDeliveryStores.capability:
          return provider.deliveryStores(mcdonaldsReads.listMcDonaldsDeliveryStores.input.parse(request.input), signal);
        case mcdonaldsReads.listMcDonaldsMeals.capability:
          return provider.meals(mcdonaldsReads.listMcDonaldsMeals.input.parse(request.input), signal);
        case mcdonaldsReads.readMcDonaldsMealDetail.capability:
          return provider.mealDetail(mcdonaldsReads.readMcDonaldsMealDetail.input.parse(request.input), signal);
        case mcdonaldsReads.listMcDonaldsOrders.capability:
          mcdonaldsReads.listMcDonaldsOrders.input.parse(request.input);
          return provider.orders(signal);
        case mcdonaldsReads.readMcDonaldsDeliveryStatus.capability:
          return provider.status(mcdonaldsReads.readMcDonaldsDeliveryStatus.input.parse(request.input).orderId, signal);
        case mcdonaldsPreviewCapability: {
          const { quote } = await provider.preview(mcdonaldsDeliveryInput.parse(request.input), signal);
          return quote;
        }
        default:
          throw new Conflict('The PA request is outside the McDonald’s capabilities');
      }
    };
    return { response: this.available(await read()) };
  }

  private async claim(request: Request, signal: AbortSignal): Promise<Result> {
    const input = mcdonaldsCouponClaimInput.parse(request.input);
    const directory = await this.ensurePrivateDirectory();
    const key = digest([this.options.localConnectionId, request.taskId, 'claim']);
    const filename = join(directory, key + '.json');
    const dispatchFile = join(directory, key + '.dispatched');
    const loadReceipt = async (): Promise<ClaimReceipt | undefined> => {
      try { return claimReceiptSchema.parse(JSON.parse(await readPrivateSourceFile(filename))); }
      catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return;
        throw error;
      }
    };
    const unresolved = () => new Conflict('The original McDonald’s coupon claim is unresolved. Check your coupons in McDonald’s before retrying');
    const previous = await loadReceipt();
    if (previous) {
      if (previous.response.connectionRef !== this.connectionRef)
        throw new Conflict('This task already claimed coupons under a different PA connection');
      return { response: previous.response };
    }
    const existingClaim = await lstat(dispatchFile).catch(error => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return;
      throw error;
    });
    if (existingClaim) throw unresolved();
    if (!await this.options.confirmClaim!(input, signal)) return { response: { status: 'declined' } };

    let dispatchedAt: string | undefined;
    const beforeDispatch = async () => {
      const task = await this.options.ontology.request<{ id: string; state: string; result: unknown }>(
        `tasks/${request.taskId}`, undefined, signal,
      );
      const waiting = requestSchema.parse(task.result);
      if (task.id !== request.taskId || task.state !== 'input-required' || digest(waiting) !== digest(request))
        throw new Conflict('The original McDonald’s coupon claim approval is no longer pending');
      signal.throwIfAborted();
      try {
        const claimed = await open(dispatchFile, 'wx', 0o600);
        try { await claimed.sync(); } finally { await claimed.close(); }
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') throw unresolved();
        throw error;
      }
      dispatchedAt = new Date().toISOString();
    };
    const claimed = await this.options.provider.claimCoupons(signal, beforeDispatch);
    if (!dispatchedAt) throw new Conflict('The McDonald’s coupon claim dispatch was not recorded');
    const stored = claimReceiptSchema.parse({
      response: this.available({ ...claimed, dispatchedAt }),
    });
    await writeFile(filename + '.pending', JSON.stringify(stored), { mode: 0o600, flag: 'wx' });
    await rename(filename + '.pending', filename);
    return { response: stored.response };
  }

  private async submit(request: Request, signal: AbortSignal): Promise<Result> {
    const preview = mcdonaldsDeliveryConfirmation.parse(request.input);
    const { quote, quoteDigest, order } = preview;
    if (order.type !== mcdonaldsOrderType || digest(quote) !== quoteDigest ||
        preview.connectionRef !== this.connectionRef)
      throw new Conflict('The McDonald’s quote does not belong to this PA connection');
    const directory = await this.ensurePrivateDirectory();
    const key = digest([this.options.localConnectionId, request.taskId]);
    const filename = join(directory, key + '.json');
    const dispatchFile = join(directory, key + '.dispatched');
    const receipt = async (): Promise<OrderReceipt | undefined> => {
      try { return orderReceiptSchema.parse(JSON.parse(await readPrivateSourceFile(filename))); }
      catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return;
        throw error;
      }
    };
    const result = (stored: OrderReceipt) => {
      if (stored.response.connectionRef !== this.connectionRef || stored.response.data.quoteDigest !== quoteDigest)
        throw new Conflict('This task already submitted a different McDonald’s delivery preview');
      return { response: stored.response, paymentLink: stored.paymentLink, priceChanged: stored.priceChanged };
    };
    const unresolved = () => new Conflict('The original McDonald’s submission is unresolved. Check it in McDonald’s before any further submission');

    const previous = await receipt();
    if (previous) return result(previous);
    const claim = await lstat(dispatchFile).catch(error => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return;
      throw error;
    });
    if (claim) throw unresolved();
    const deadline = Date.parse(preview.expiresAt);
    if (deadline <= Date.now()) return { response: { status: 'changed' } };
    if (!await this.options.confirm!(preview, signal)) return { response: { status: 'declined' } };
    if (deadline <= Date.now()) return { response: { status: 'changed' } };

    const provider = this.options.provider;
    const { coupons, quote: current } = await provider.preview({
      storeCode: quote.store.storeCode,
      beCode: quote.store.beCode,
      addressId: quote.addressId,
      items: quote.items.map(({ productCode, quantity }) => ({ productCode, quantity })),
      ...(quote.reservationDate ? { reservationDate: quote.reservationDate } : {}),
      currency: quote.currency,
    }, signal);
    if (digest(current) !== quoteDigest || deadline <= Date.now())
      return { response: { status: 'changed' } };

    let dispatchedAt: string | undefined;
    const beforeDispatch = async () => {
      const task = await this.options.ontology.request<{ id: string; state: string; result: unknown }>(
        `tasks/${request.taskId}`, undefined, signal,
      );
      const waiting = requestSchema.parse(task.result);
      if (task.id !== request.taskId || task.state !== 'input-required' || digest(waiting) !== digest(request))
        throw new Conflict('The original McDonald’s approval is no longer pending');
      signal.throwIfAborted();
      if (deadline <= Date.now()) throw new Conflict('The McDonald’s quote expired before dispatch');
      try {
        const claimed = await open(dispatchFile, 'wx', 0o600);
        try { await claimed.sync(); } finally { await claimed.close(); }
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') throw unresolved();
        throw error;
      }
      if (deadline <= Date.now()) throw new Conflict('The McDonald’s quote expired before dispatch');
      dispatchedAt = new Date().toISOString();
    };
    const created = await provider.create(quote, coupons, signal, beforeDispatch);
    if (!dispatchedAt) throw new Conflict('The McDonald’s dispatch was not recorded');
    const { paymentLink, ...data } = created;
    const priceChanged = data.totalMinor !== null && data.totalMinor !== quote.totalMinor;
    const stored = orderReceiptSchema.parse({
      response: this.available({ ...data, quoteDigest, dispatchedAt, currency: quote.currency }),
      priceChanged,
      ...(!priceChanged && paymentLink ? { paymentLink } : {}),
    });
    await writeFile(filename + '.pending', JSON.stringify(stored), { mode: 0o600, flag: 'wx' });
    await rename(filename + '.pending', filename);
    return result(stored);
  }
}

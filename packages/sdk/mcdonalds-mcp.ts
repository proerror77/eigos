import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { Conflict, digest } from '../core/identity.js';
import { yuanToFen } from '../core/private-source.js';
import {
  mcdonaldsAddress, mcdonaldsCampaignList, mcdonaldsCoupon, mcdonaldsCouponList,
  mcdonaldsDeliveryInput, mcdonaldsDeliveryQuote, mcdonaldsMeal, mcdonaldsMealDetail,
  mcdonaldsNutritionList, mcdonaldsOrderStatus,
} from '../ontology/mcdonalds.js';

export const mcdonaldsMcpEndpoint = 'https://mcp.mcd.cn';
const mcdonaldsMcpHref = new URL(mcdonaldsMcpEndpoint).href;

type Route =
  | 'campaign-calender'
  | 'available-coupons'
  | 'auto-bind-coupons'
  | 'query-my-coupons'
  | 'list-nutrition-foods'
  | 'delivery-query-addresses'
  | 'query-meals'
  | 'query-meal-detail'
  | 'calculate-price'
  | 'create-order'
  | 'query-order';

type RawPayload = { kind: 'json'; value: unknown; text?: string } | { kind: 'text'; text: string };
type RecordLike = Record<string, unknown>;

const isRecord = (value: unknown): value is RecordLike =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const firstString = (row: RecordLike, keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return undefined;
};

const firstBoolean = (row: RecordLike, keys: readonly string[]): boolean | undefined => {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'boolean') return value;
    if (value === 0 || value === 1) return Boolean(value);
  }
  return undefined;
};

const firstNumber = (row: RecordLike, keys: readonly string[]): number | undefined => {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) return Number(value.trim());
  }
  return undefined;
};

function amountMinor(value: unknown, unit: 'fen' | 'yuan'): number | null {
  if (value == null || value === '') return null;
  if (typeof value === 'string') {
    const cleaned = value.trim().replace(/^[¥￥]\s*/, '');
    if (unit === 'fen' && /^\d+$/.test(cleaned)) {
      const fen = Number(cleaned);
      if (!Number.isSafeInteger(fen)) throw new Conflict('McDonald’s amount exceeds supported range');
      return fen;
    }
    return yuanToFen(cleaned);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new Conflict('McDonald’s amount is invalid');
    if (unit === 'fen' && Number.isSafeInteger(value)) return value;
    return yuanToFen(value);
  }
  throw new Conflict('McDonald’s amount is invalid');
}

const trimSummary = (text: string) => text.trim().slice(0, 4000) || 'No details returned';

function unwrapJson(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  if (raw.success === false) throw new Conflict('McDonald’s MCP returned an error');
  if (typeof raw.code === 'number' && raw.code !== 0) throw new Conflict('McDonald’s MCP returned a non-zero code');
  if (typeof raw.code === 'string' && raw.code !== '0' && raw.code !== '200' && raw.code.toUpperCase() !== 'SUCCESS')
    throw new Conflict('McDonald’s MCP returned an error code');
  if ('data' in raw && raw.data !== undefined) return raw.data;
  return raw;
}

function arrayFrom(raw: unknown, keys: readonly string[]): RecordLike[] {
  if (Array.isArray(raw)) return raw.filter(isRecord);
  if (isRecord(raw)) {
    for (const key of keys) {
      if (Array.isArray(raw[key])) return (raw[key] as unknown[]).filter(isRecord);
    }
  }
  return [];
}

function markdownBullets(text: string): string[] {
  return text.split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !/^[-=]{3,}$/.test(line))
    .map(line => line.replace(/^(?:[-*•]+|\d+[.)、]|#{1,6})\s*/, '').trim())
    .filter(line => line.length > 0);
}

function pickCoupon(row: RecordLike) {
  const title = firstString(row, ['title', 'couponName', 'name', 'couponTitle', 'activityName']);
  if (!title) return;
  return mcdonaldsCoupon.parse({
    couponId: firstString(row, ['couponId', 'couponCode', 'id', 'code']),
    title: title.slice(0, 300),
    status: firstString(row, ['status', 'couponStatus', 'statusDesc', 'state'])?.slice(0, 300),
    validUntil: firstString(row, ['validUntil', 'expireTime', 'endTime', 'validDate', 'validity'])?.slice(0, 300),
    summary: firstString(row, ['summary', 'description', 'desc', 'rule'])?.slice(0, 4000),
  });
}

function mapOrderStatus(rawStatus: unknown): z.infer<typeof mcdonaldsOrderStatus>['providerStatus'] {
  if (typeof rawStatus === 'number') {
    if (rawStatus === 10 || rawStatus === 0) return 'awaiting_payment';
    if (rawStatus === 20 || rawStatus === 1) return 'placed';
    if (rawStatus === 30 || rawStatus === 2) return 'preparing';
    if (rawStatus === 40 || rawStatus === 3) return 'delivering';
    if (rawStatus === 50 || rawStatus === 80 || rawStatus === 4) return 'completed';
    if (rawStatus === 60 || rawStatus === 100 || rawStatus === 5 || rawStatus === -1) return 'canceled';
  }
  const normalized = String(rawStatus ?? '').trim().toUpperCase();
  if (/WAIT.?PAY|UNPAID|PENDING.?PAY|待支付|未支付/.test(normalized)) return 'awaiting_payment';
  if (/CANCEL|CLOSED|REFUND|取消|已关闭/.test(normalized)) return 'canceled';
  if (/COMPLET|FINISH|DELIVERED|SIGNED|已完成|已送达/.test(normalized)) return 'completed';
  if (/DELIVER|DISPATCH|RIDING|ON.?THE.?WAY|配送中|派送中|骑手/.test(normalized)) return 'delivering';
  if (/PREPAR|COOK|MAKING|KITCHEN|制作中|备餐/.test(normalized)) return 'preparing';
  if (/PAID|PLACED|CONFIRM|ACCEPT|已支付|已下单|已接单/.test(normalized)) return 'placed';
  throw new Conflict('McDonald’s returned an unrecognized order status');
}

function safePaymentLink(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  try {
    const url = new URL(candidate);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        (url.hostname === 'mcd.cn' || url.hostname.endsWith('.mcd.cn') ||
         url.hostname === 'mcdonalds.com.cn' || url.hostname.endsWith('.mcdonalds.com.cn')))
      return candidate;
  } catch { /* Keep the original order ID even when a payment link is invalid. */ }
  return undefined;
}

/** Official McDonald’s China MCP is called only from the owner’s PA host. */
export class McDonaldsMcp {
  constructor(private readonly token: string, private readonly fetcher: typeof fetch = fetch) {
    if (!/^\S{16,8192}$/.test(token)) throw new Conflict('Configure the owner’s McDonald’s MCP token on the PA');
  }

  connectionRef(localId: string) { return digest(['mcdonalds-pa', localId, this.token]); }

  private async call(name: Route, args: Record<string, unknown>, signal: AbortSignal,
    beforeDispatch?: () => Promise<void>): Promise<RawPayload> {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
    let calls = 0;
    let guardFailure: unknown;
    const guarded: typeof fetch = async (input, init) => {
      if (String(input) !== mcdonaldsMcpHref) throw new Conflict('Unexpected McDonald’s MCP target');
      if (init?.method === 'POST') {
        const rpc = JSON.parse(String(init.body));
        if (rpc.method === 'tools/call') {
          if (rpc.params?.name !== name || ++calls !== 1)
            throw new Conflict('Unexpected McDonald’s tool or repeated dispatch');
          try { await beforeDispatch?.(); }
          catch (error) { guardFailure = error; throw error; }
          limit.throwIfAborted();
        } else if (!['initialize', 'notifications/initialized', 'notifications/cancelled', 'tools/list', 'ping'].includes(rpc.method))
          throw new Conflict('Unsupported McDonald’s MCP request');
      }
      const response = await this.fetcher(input, { ...init, redirect: 'error', signal: limit });
      if (!response.body) return response;
      let bytes = 0;
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > 1024 * 1024) throw new Conflict('McDonald’s MCP response exceeded its size limit');
          controller.enqueue(chunk);
        },
      }));
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    };

    const client = new Client({ name: 'eigos-mcdonalds-pa', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(mcdonaldsMcpEndpoint), {
      fetch: guarded,
      requestInit: { headers: { Authorization: `Bearer ${this.token}` } },
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    });
    try {
      await client.connect(transport, { signal: limit, timeout: 8000 });
      let cursor: string | undefined;
      let descriptor: Awaited<ReturnType<Client['listTools']>>['tools'][number] | undefined;
      for (let page = 0; page < 4; page++) {
        const list = await client.listTools(cursor ? { cursor } : {}, { signal: limit, timeout: 5000 });
        const found = list.tools.filter(tool => tool.name === name);
        if (found.length > 1 || (found.length && descriptor)) throw new Error('Duplicate provider descriptor');
        descriptor ??= found[0];
        cursor = list.nextCursor;
        if (!cursor) break;
      }
      if (cursor || !descriptor) throw new Error('Provider descriptor unavailable');
      const allowedProps = descriptor.inputSchema.properties ?? {};
      const input: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(args)) {
        if (value === undefined) continue;
        if (Object.hasOwn(allowedProps, key)) input[key] = value;
      }
      if ((descriptor.inputSchema.required ?? []).some(key => !Object.hasOwn(input, key)))
        throw new Error('Provider input schema differs');
      const result = await client.callTool({ name, arguments: input }, { signal: limit, timeout: 14000 });
      if (result.isError || JSON.stringify(result).includes(this.token)) throw new Error('Provider rejected request');
      if (result.structuredContent !== undefined) return { kind: 'json', value: unwrapJson(result.structuredContent) };
      const blocks = result.content.filter((block): block is { type: 'text'; text: string } => block.type === 'text');
      if (!blocks.length) throw new Error('Provider returned no text content');
      const text = blocks.map(block => block.text).join('\n').trim();
      if (!text) throw new Error('Provider returned empty content');
      try {
        return { kind: 'json', value: unwrapJson(JSON.parse(text)), text };
      } catch {
        return { kind: 'text', text };
      }
    } catch {
      if (guardFailure instanceof Conflict) throw guardFailure;
      signal.throwIfAborted();
      throw new Conflict('McDonald’s MCP connection, permissions or response could not be verified');
    } finally {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    }
  }

  async campaigns(input: { specifiedDate?: string }, signal: AbortSignal) {
    const payload = await this.call('campaign-calender', input.specifiedDate ? { specifiedDate: input.specifiedDate } : {}, signal);
    if (payload.kind === 'text') {
      const lines = markdownBullets(payload.text).slice(0, 60);
      return mcdonaldsCampaignList.parse({
        specifiedDate: input.specifiedDate ?? null,
        summary: trimSummary(payload.text),
        campaigns: lines.map(line => ({ title: line.slice(0, 300) })),
      });
    }
    const rows = arrayFrom(payload.value, ['campaigns', 'activities', 'list', 'items']);
    const campaigns = rows.slice(0, 60).flatMap(row => {
      const title = firstString(row, ['title', 'name', 'activityName', 'campaignName']);
      if (!title) return [];
      return [{
        title: title.slice(0, 300),
        date: firstString(row, ['date', 'activityDate', 'startDate', 'timeRange'])?.slice(0, 300),
        summary: firstString(row, ['summary', 'description', 'desc', 'content'])?.slice(0, 4000),
        status: firstString(row, ['status', 'state'])?.slice(0, 300),
      }];
    });
    const summary = (isRecord(payload.value) && firstString(payload.value, ['summary', 'message'])) ||
      campaigns.map(item => item.title).join('；') || payload.text || JSON.stringify(payload.value);
    return mcdonaldsCampaignList.parse({
      specifiedDate: input.specifiedDate ?? null,
      summary: trimSummary(summary),
      campaigns,
    });
  }

  private parseCouponList(payload: RawPayload) {
    if (payload.kind === 'text') {
      const lines = markdownBullets(payload.text).slice(0, 100);
      return mcdonaldsCouponList.parse({
        summary: trimSummary(payload.text),
        coupons: lines.map(line => ({ title: line.slice(0, 300) })),
      });
    }
    const rows = arrayFrom(payload.value, ['coupons', 'list', 'items', 'couponList']);
    const coupons = rows.slice(0, 100).flatMap(row => {
      const parsed = pickCoupon(row);
      return parsed ? [parsed] : [];
    });
    const summary = (isRecord(payload.value) && firstString(payload.value, ['summary', 'message'])) ||
      (coupons.length ? coupons.map(item => item.title).join('；') : '当前暂无可用优惠券');
    return mcdonaldsCouponList.parse({ summary: trimSummary(summary), coupons });
  }

  async availableCoupons(signal: AbortSignal) {
    return this.parseCouponList(await this.call('available-coupons', {}, signal));
  }

  async myCoupons(input: { page?: number; pageSize?: number }, signal: AbortSignal) {
    return this.parseCouponList(await this.call('query-my-coupons', input, signal));
  }

  async claimCoupons(signal: AbortSignal, beforeDispatch: () => Promise<void>) {
    const payload = await this.call('auto-bind-coupons', {}, signal, beforeDispatch);
    if (payload.kind === 'text') {
      const lines = markdownBullets(payload.text).slice(0, 100);
      const match = payload.text.match(/(\d+)\s*张/);
      const claimedCount = match ? Number(match[1]) : lines.length;
      return {
        claimedCount: Number.isSafeInteger(claimedCount) ? claimedCount : lines.length,
        summary: trimSummary(payload.text),
        coupons: lines.map(line => ({ title: line.slice(0, 300) })),
      };
    }
    const list = this.parseCouponList(payload);
    const explicit = isRecord(payload.value) ? firstNumber(payload.value, ['claimedCount', 'successCount', 'count', 'boundCount']) : undefined;
    const claimedCount = explicit !== undefined && Number.isSafeInteger(explicit) && explicit >= 0
      ? explicit : list.coupons.length;
    return { claimedCount, summary: list.summary, coupons: list.coupons };
  }

  async nutritionFoods(input: { query?: string }, signal: AbortSignal) {
    const payload = await this.call('list-nutrition-foods', input.query ? { query: input.query } : {}, signal);
    const needle = input.query?.trim().toLowerCase();
    if (payload.kind === 'text') {
      const lines = markdownBullets(payload.text)
        .filter(line => !needle || line.toLowerCase().includes(needle))
        .slice(0, 200);
      return mcdonaldsNutritionList.parse({
        summary: trimSummary(lines.length ? lines.join('\n') : payload.text),
        items: lines.map(line => ({ name: line.slice(0, 300) })),
      });
    }
    const rows = arrayFrom(payload.value, ['foods', 'items', 'list', 'nutritionList']);
    const items = rows.flatMap(row => {
      const name = firstString(row, ['name', 'foodName', 'productName', 'title']);
      if (!name) return [];
      if (needle && !name.toLowerCase().includes(needle)) return [];
      return [{
        name: name.slice(0, 300),
        energyKcal: firstNumber(row, ['energyKcal', 'energy', 'calories', 'kcal']) ?? null,
        proteinGrams: firstNumber(row, ['proteinGrams', 'protein']) ?? null,
        fatGrams: firstNumber(row, ['fatGrams', 'fat']) ?? null,
        carbohydrateGrams: firstNumber(row, ['carbohydrateGrams', 'carbohydrate', 'carbs']) ?? null,
        sodiumMg: firstNumber(row, ['sodiumMg', 'sodium']) ?? null,
        summary: firstString(row, ['summary', 'description'])?.slice(0, 4000),
      }];
    }).slice(0, 200);
    const summary = items.length ? items.map(item => item.name).join('；') : '未匹配到餐品营养数据';
    return mcdonaldsNutritionList.parse({ summary: trimSummary(summary), items });
  }

  async addresses(signal: AbortSignal) {
    const payload = await this.call('delivery-query-addresses', {}, signal);
    if (payload.kind !== 'json') throw new Conflict('McDonald’s address list returned non-JSON payload');
    const rows = arrayFrom(payload.value, ['addresses', 'addressList', 'list', 'items']);
    return rows.slice(0, 50).map(row => {
      // Phone/mobile fields stay on the PA host and are intentionally dropped here.
      const addressId = firstString(row, ['addressId', 'id']);
      const address = firstString(row, ['fullAddress', 'address', 'addressDetail', 'detailAddress']);
      const storeCode = firstString(row, ['storeCode', 'storeId']);
      const beCode = firstString(row, ['beCode', 'businessEntityCode']);
      if (!addressId || !address || !storeCode || !beCode)
        throw new Conflict('McDonald’s delivery address is missing required routing fields');
      return mcdonaldsAddress.parse({
        addressId,
        address: address.slice(0, 300),
        storeCode,
        beCode,
        storeName: firstString(row, ['storeName', 'shopName'])?.slice(0, 300),
        contactName: firstString(row, ['contactName', 'receiverName', 'name'])?.slice(0, 300),
        city: firstString(row, ['city', 'cityName'])?.slice(0, 300),
        isDefault: firstBoolean(row, ['isDefault', 'defaultFlag']),
      });
    });
  }

  async meals(input: { storeCode: string; beCode: string; query?: string }, signal: AbortSignal) {
    const payload = await this.call('query-meals', {
      storeCode: input.storeCode, beCode: input.beCode, ...(input.query ? { query: input.query } : {}),
    }, signal);
    if (payload.kind !== 'json') throw new Conflict('McDonald’s menu returned non-JSON payload');
    const flattened: { row: RecordLike; category?: string }[] = [];
    const topCategories = arrayFrom(payload.value, ['categories', 'menuList', 'categoryList']);
    if (topCategories.length && topCategories.some(cat => Array.isArray(cat.meals) || Array.isArray(cat.items) || Array.isArray(cat.products))) {
      for (const cat of topCategories) {
        const category = firstString(cat, ['name', 'categoryName', 'title']);
        for (const item of arrayFrom(cat, ['meals', 'items', 'products', 'list'])) flattened.push({ row: item, category });
      }
    } else {
      for (const item of arrayFrom(payload.value, ['meals', 'items', 'products', 'list'])) flattened.push({ row: item });
    }
    const needle = input.query?.trim().toLowerCase();
    return flattened.flatMap(({ row, category }) => {
      const productCode = firstString(row, ['productCode', 'code', 'mealCode', 'id']);
      const name = firstString(row, ['name', 'productName', 'mealName', 'title']);
      if (!productCode || !name) return [];
      const cat = category ?? firstString(row, ['category', 'categoryName']);
      if (needle && !name.toLowerCase().includes(needle) && !(cat?.toLowerCase().includes(needle))) return [];
      const priceMinor = row.priceMinor !== undefined ? amountMinor(row.priceMinor, 'fen')
        : amountMinor(row.price ?? row.currentPrice ?? row.salePrice, 'yuan');
      const originalPriceMinor = row.originalPriceMinor !== undefined ? amountMinor(row.originalPriceMinor, 'fen')
        : amountMinor(row.originalPrice ?? row.originPrice ?? row.listPrice, 'yuan');
      const tags = Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0).slice(0, 20) : undefined;
      return [mcdonaldsMeal.parse({
        productCode,
        name: name.slice(0, 300),
        category: cat?.slice(0, 300),
        priceMinor,
        originalPriceMinor,
        available: firstBoolean(row, ['available', 'canOrder', 'inStock']) ?? null,
        ...(tags?.length ? { tags } : {}),
      })];
    }).slice(0, 150);
  }

  async mealDetail(input: { storeCode: string; beCode: string; productCode: string }, signal: AbortSignal) {
    const payload = await this.call('query-meal-detail', input, signal);
    if (payload.kind !== 'json' || !isRecord(payload.value))
      throw new Conflict('McDonald’s meal detail returned non-JSON payload');
    const row = payload.value;
    const productCode = firstString(row, ['productCode', 'code', 'mealCode', 'id']) ?? input.productCode;
    const name = firstString(row, ['name', 'productName', 'mealName', 'title']);
    if (!name || productCode !== input.productCode)
      throw new Conflict('McDonald’s returned a different product detail');
    const groups = arrayFrom(row, ['components', 'groups', 'choices', 'optionGroups', 'choiceGroups']);
    const components = groups.slice(0, 30).flatMap(group => {
      const groupName = firstString(group, ['groupName', 'name', 'title']);
      if (!groupName) return [];
      const options = arrayFrom(group, ['options', 'items', 'products', 'choices']).slice(0, 80).flatMap(opt => {
        const optCode = firstString(opt, ['productCode', 'code', 'id']);
        const optName = firstString(opt, ['name', 'productName', 'title']);
        if (!optCode || !optName) return [];
        const surchargeMinor = opt.surchargeMinor !== undefined ? amountMinor(opt.surchargeMinor, 'fen')
          : amountMinor(opt.surcharge ?? opt.addPrice ?? opt.extraPrice, 'yuan');
        return [{
          productCode: optCode,
          name: optName.slice(0, 300),
          surchargeMinor,
          selected: firstBoolean(opt, ['selected', 'isDefault']) ?? null,
        }];
      });
      return [{ groupName: groupName.slice(0, 300), options }];
    });
    return mcdonaldsMealDetail.parse({
      productCode,
      name: name.slice(0, 300),
      description: firstString(row, ['description', 'desc'])?.slice(0, 4000),
      priceMinor: row.priceMinor !== undefined ? amountMinor(row.priceMinor, 'fen')
        : amountMinor(row.price ?? row.currentPrice, 'yuan'),
      originalPriceMinor: row.originalPriceMinor !== undefined ? amountMinor(row.originalPriceMinor, 'fen')
        : amountMinor(row.originalPrice ?? row.originPrice, 'yuan'),
      summary: firstString(row, ['summary'])?.slice(0, 4000),
      components,
    });
  }

  async preview(input: z.infer<typeof mcdonaldsDeliveryInput>, signal: AbortSignal) {
    const payload = await this.call('calculate-price', {
      storeCode: input.storeCode,
      beCode: input.beCode,
      addressId: input.addressId,
      items: input.items.map(({ productCode, quantity }) => ({ productCode, quantity })),
      ...(input.reservationDate ? { reservationDate: input.reservationDate } : {}),
    }, signal);
    if (payload.kind !== 'json' || !isRecord(payload.value))
      throw new Conflict('McDonald’s price calculation returned non-JSON payload');
    const data = payload.value;
    const returnedStoreCode = firstString(data, ['storeCode']) ?? (isRecord(data.store) ? firstString(data.store, ['storeCode']) : undefined);
    const returnedBeCode = firstString(data, ['beCode']) ?? (isRecord(data.store) ? firstString(data.store, ['beCode']) : undefined);
    const returnedAddressId = firstString(data, ['addressId']);
    if ((returnedStoreCode && returnedStoreCode !== input.storeCode) ||
        (returnedBeCode && returnedBeCode !== input.beCode) ||
        (returnedAddressId && returnedAddressId !== input.addressId))
      throw new Conflict('McDonald’s returned a different store or delivery address');
    const rawItems = arrayFrom(data, ['items', 'products', 'productList', 'orderItems']);
    const items = input.items.map(requested => {
      const matches = rawItems.filter(row =>
        firstString(row, ['productCode', 'code']) === requested.productCode &&
        (firstNumber(row, ['quantity', 'amount', 'count']) ?? requested.quantity) === requested.quantity);
      if (matches.length !== 1) throw new Conflict('McDonald’s returned different delivery items');
      const row = matches[0]!;
      const name = firstString(row, ['name', 'productName', 'title']);
      if (!name) throw new Conflict('McDonald’s preview item is missing its name');
      const unitPriceMinor = amountMinor(row.price ?? row.unitPrice ?? row.salePrice, 'fen');
      return { ...requested, name: name.slice(0, 300), ...(unitPriceMinor !== null ? { unitPriceMinor } : {}) };
    });
    if (rawItems.length !== items.length) throw new Conflict('McDonald’s returned unexpected extra items');

    // Per McDonald’s MCP docs, calculate-price amounts are returned in fen (cents).
    const productTotalMinor = amountMinor(data.productPrice ?? data.productTotal ?? data.subtotal, 'fen');
    const deliveryFeeMinor = amountMinor(data.deliveryPrice ?? data.deliveryFee ?? 0, 'fen') ?? 0;
    const totalMinor = amountMinor(data.price ?? data.totalPrice ?? data.payablePrice ?? data.payPrice, 'fen');
    if (productTotalMinor === null || totalMinor === null)
      throw new Conflict('McDonald’s price calculation is missing required totals');
    const originalTotalMinor = amountMinor(data.originalPrice ?? data.originPrice ?? data.totalOriginalPrice, 'fen')
      ?? (productTotalMinor + deliveryFeeMinor);
    const discountMinor = amountMinor(data.discountPrice ?? data.discountAmount, 'fen')
      ?? Math.max(0, originalTotalMinor - totalMinor);
    const coupons = Array.isArray(data.couponCodes) ? data.couponCodes.filter((c): c is string => typeof c === 'string')
      : Array.isArray(data.coupons) ? data.coupons.map(c => typeof c === 'string' ? c : isRecord(c) ? firstString(c, ['couponId', 'couponCode', 'id']) ?? '' : '').filter(Boolean)
      : [];
    const storeName = firstString(data, ['storeName']) ?? (isRecord(data.store) ? firstString(data.store, ['name', 'storeName']) : undefined) ?? `麦当劳门店 ${input.storeCode}`;
    const storeAddress = firstString(data, ['storeAddress']) ?? (isRecord(data.store) ? firstString(data.store, ['address']) : undefined);
    const quote = mcdonaldsDeliveryQuote.parse({
      store: {
        storeCode: input.storeCode,
        beCode: input.beCode,
        name: storeName.slice(0, 300),
        ...(storeAddress ? { address: storeAddress.slice(0, 300) } : {}),
      },
      addressId: input.addressId,
      ...(firstString(data, ['deliveryAddress', 'address']) ? { deliveryAddress: firstString(data, ['deliveryAddress', 'address'])!.slice(0, 300) } : {}),
      reservationDate: input.reservationDate ?? null,
      items,
      productTotalMinor,
      deliveryFeeMinor,
      discountMinor,
      totalMinor,
      originalTotalMinor,
      currency: 'CNY',
      couponDigest: digest(coupons),
    });
    return { coupons, quote };
  }

  async create(quote: z.infer<typeof mcdonaldsDeliveryQuote>, coupons: string[], signal: AbortSignal,
    beforeDispatch: () => Promise<void>) {
    const payload = await this.call('create-order', {
      storeCode: quote.store.storeCode,
      beCode: quote.store.beCode,
      addressId: quote.addressId,
      items: quote.items.map(({ productCode, quantity }) => ({ productCode, quantity })),
      ...(quote.reservationDate ? { reservationDate: quote.reservationDate } : {}),
      ...(coupons.length ? { couponCodes: coupons } : {}),
    }, signal, beforeDispatch);
    if (payload.kind !== 'json' || !isRecord(payload.value))
      throw new Conflict('McDonald’s create-order returned non-JSON payload');
    const data = payload.value;
    const orderId = firstString(data, ['orderId', 'orderNo', 'orderCode', 'id']);
    if (!orderId) throw new Conflict('McDonald’s create-order did not return an order ID');
    const totalMinor = amountMinor(data.price ?? data.totalPrice ?? data.payPrice ?? data.payablePrice, 'fen');
    const paymentLink = safePaymentLink(firstString(data, ['payUrl', 'h5PayUrl', 'payOrderQrCodeUrl', 'paymentUrl']));
    const paymentRequired = firstBoolean(data, ['needPay', 'paymentRequired']) ?? Boolean(paymentLink || (totalMinor ?? quote.totalMinor) > 0);
    return { orderId, paymentRequired, totalMinor, paymentLink };
  }

  async status(orderId: string, signal: AbortSignal) {
    const payload = await this.call('query-order', { orderId }, signal);
    if (payload.kind !== 'json' || !isRecord(payload.value))
      throw new Conflict('McDonald’s order status returned non-JSON payload');
    const data = payload.value;
    const returnedOrderId = firstString(data, ['orderId', 'orderNo', 'orderCode', 'id']) ?? orderId;
    if (returnedOrderId !== orderId) throw new Conflict('McDonald’s returned a different order');
    const providerStatus = mapOrderStatus(data.orderStatus ?? data.status ?? data.state ?? data.statusDesc);
    const statusLabel = firstString(data, ['statusDesc', 'orderStatusDesc', 'statusLabel']) ?? null;
    const pickupCode = ['placed', 'preparing', 'delivering', 'completed'].includes(providerStatus)
      ? firstString(data, ['pickupCode', 'takeMealCode', 'mealCode']) ?? null
      : null;
    return mcdonaldsOrderStatus.parse({ orderId: returnedOrderId, providerStatus, statusLabel, pickupCode });
  }
}

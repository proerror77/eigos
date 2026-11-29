import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Conflict, digest, SourceReadFailure } from '../../core/identity.js';
import { readPrivateSourceFile } from '../../core/private-source.js';
import type { FunctionContext } from '../../runtime/functions.js';

const webRoutes = [
  '/v3/assistant/coordinate/convert', '/v3/geocode/regeo', '/v3/weather/weatherInfo', '/v3/geocode/geo',
  '/v3/place/text', '/v3/place/detail', '/v3/place/around',
  '/v5/direction/walking', '/v5/direction/driving', '/v5/direction/bicycling', '/v5/direction/transit/integrated',
  '/v3/distance', '/v3/traffic/status/rectangle',
] as const;
type WebService = typeof webRoutes[number];

const setup = z.strictObject({
  owner: z.string().min(1), active: z.boolean(), expiresAt: z.iso.datetime(),
  keyFile: z.string().min(1), keySha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const sharedSetup = setup.omit({ owner: true });
type BetaAmap = { path: string; eligible(owner: string): Promise<boolean> };
type AmapGuard = (options?: { prechecked?: boolean }) => Promise<void>;
const status = z.object({ status: z.literal('1') }).passthrough();

function bounded(response: Response) {
  if (response.redirected) throw new Error('Unexpected Amap redirect');
  if (!response.body) return response;
  let bytes = 0;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > 1024 * 1024) throw new Error('Amap response too large');
      controller.enqueue(chunk);
    },
  }));
  return new Response(body, { headers: response.headers, status: response.status, statusText: response.statusText });
}

export class AmapClient {
  constructor(private readonly key: string, private readonly fetcher: typeof fetch, private readonly guard: AmapGuard,
    readonly authorityId?: string, readonly mocked = false) {}

  private async fetchResponse(target: string | URL | Request, init: RequestInit) {
    const response = await this.fetcher(target, init).catch((error: unknown) => {
      if (error instanceof TypeError || init.signal?.aborted)
        throw new SourceReadFailure('高德来源暂时不可用。', { unavailable: true });
      throw error;
    });
    if ([429, 503, 504].includes(response.status)) {
      await response.body?.cancel();
      throw new SourceReadFailure('高德来源暂时不可用。', { unavailable: true });
    }
    return bounded(response);
  }

  async web(path: WebService, args: Record<string, string>, outer: AbortSignal, options?: { prechecked?: boolean }) {
    if (!webRoutes.includes(path)) throw new Conflict('This Amap operation is outside the published read contract');
    const url = new URL(path, 'https://restapi.amap.com');
    url.search = new URLSearchParams({ ...args, key: this.key, output: 'JSON' }).toString();
    const signal = AbortSignal.any([outer, AbortSignal.timeout(10000)]);
    await this.guard(options);
    signal.throwIfAborted();
    let result: z.infer<typeof status>;
    try {
      const response = await this.fetchResponse(url, { method: 'GET', signal, redirect: 'error' });
      if (!response.ok) throw new Error('Unexpected Amap HTTP status');
      result = status.parse(await response.json());
      if (JSON.stringify(result).includes(this.key)) throw new Error('Unexpected Amap response');
    } catch (error) {
      outer.throwIfAborted();
      if (error instanceof SourceReadFailure) throw error;
      throw new SourceReadFailure('高德 Web 服务查询失败，请检查来源授权和接口权限。', { unavailable: signal.aborted });
    }
    await this.guard();
    return result;
  }
}

export function configuredAmap(path?: string, fetcher: typeof fetch = fetch, beta?: BetaAmap) {
  return async (ctx: FunctionContext) => {
    const { access, model } = ctx.objects;
    const { owner, memberAccess } = ctx.principal;
    const checkAccess = async () => {
      ctx.signal.throwIfAborted();
      if (ctx.assertCurrent) await ctx.assertCurrent();
      else await access.refresh();
    };
    await checkAccess();
    access.source(model, 'Amap');
    let rawOtherOwn: string | undefined;
    let cached: {
      source: 'own' | 'beta';
      rawConfig: string;
      keyFile: string;
      rawKey: string;
      expiresAtMs: number;
      key: string;
      binding: string;
    } | undefined;
    const resolveBinding = async (source: 'own' | 'beta', rawConfig: string) => {
      if (source === 'own' && rawOtherOwn === rawConfig) return undefined;
      if (cached && cached.source === source && cached.rawConfig === rawConfig) {
        if (cached.expiresAtMs <= Date.now()) throw new Error('Invalid Amap binding');
        const rawKey = await readPrivateSourceFile(cached.keyFile);
        if (rawKey === cached.rawKey) return { key: cached.key, binding: cached.binding };
      }
      const parsed = source === 'own'
        ? setup.parse(JSON.parse(rawConfig))
        : sharedSetup.parse(JSON.parse(rawConfig));
      if (source === 'own' && (parsed as z.infer<typeof setup>).owner !== owner) {
        rawOtherOwn = rawConfig;
        return undefined;
      }
      const expiresAtMs = Date.parse(parsed.expiresAt);
      if (!parsed.active || expiresAtMs <= Date.now()) throw new Error('Invalid Amap binding');
      const rawKey = await readPrivateSourceFile(parsed.keyFile);
      const key = rawKey.trim();
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(key) || createHash('sha256').update(key).digest('hex') !== parsed.keySha256)
        throw new Error('Amap key missing or changed');
      const binding = source === 'own' ? digest(parsed) : digest([owner, parsed]);
      cached = { source, rawConfig, keyFile: parsed.keyFile, rawKey, expiresAtMs, key, binding };
      return { key, binding };
    };
    const connection = async () => {
      if (path) {
        const own = await resolveBinding('own', await readPrivateSourceFile(path));
        if (own) return own;
      }
      if (beta && memberAccess && await beta.eligible(owner)) {
        const shared = await resolveBinding('beta', await readPrivateSourceFile(beta.path));
        if (shared) return shared;
      }
      throw new Error('Invalid Amap binding');
    };
    const read = () => connection().catch(() => {
      throw new SourceReadFailure('此账号尚未配置有效的高德 Web 服务连接。', { unavailable: true });
    });
    const { key, binding } = await read();
    return new AmapClient(key, fetcher, async options => {
      ctx.signal.throwIfAborted();
      if (options?.prechecked) return;
      await checkAccess();
      if ((await read()).binding !== binding) throw new Conflict('高德来源权限已变化。');
    }, binding, fetcher !== fetch);
  };
}

export type AmapResolver = ReturnType<typeof configuredAmap>;

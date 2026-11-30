import { constants } from 'node:fs';
import { open, mkdir, writeFile, appendFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { Conflict, digest, PermissionDenied, SourceReadFailure } from '../../core/identity.js';
import { timeOperation } from '../../core/operation-timing.js';
import { didiBindingSchema, didiEndpoint, didiReceiptSchema, didiToolInputs, DIDI_REQUIRED_TOOLS, DIDI_TOOLS, type DidiBinding, type DidiData, type DidiEvidenceKind, type DidiReceipt, type DidiTool } from './contracts.js';
import { mapDidiResult } from './mapping.js';

export class DidiReadError extends SourceReadFailure {
  constructor(readonly code: string) {
    super(code === 'RATE_LIMITED'
      ? 'DiDi read quota is exhausted (RATE_LIMITED); wait for the provider window to reset before a new read. No business operation was sent.'
      : code === 'AUTH_REJECTED'
        ? 'DiDi rejected the MCP token (AUTH_REJECTED); check or regenerate the DiDi MCP key and try again. No business operation was sent.'
        : `DiDi read failed (${code}); check the private connection or choose a new read. No business operation was sent.`, {
      unavailable: ['RATE_LIMITED', 'SOURCE_UNAVAILABLE', 'PRIVATE_CREDENTIAL_UNAVAILABLE', 'ABORTED'].includes(code),
    });
  }
}
export interface DidiCallContext { requestId: string; requestRevision: number }
export interface DidiReadResult { data: DidiData; receipt: DidiReceipt }
type DidiDirectory = { name: string; inputSchema: object }[];
export interface DidiConnector {
  readonly evidenceKind: DidiEvidenceKind;
  readonly transportDigest?: string;
  invoke(context: DidiCallContext, tool: DidiTool, input: Record<string, unknown>, signal: AbortSignal, beforeCall?: (phase?: 'prepare'|'dispatch') => void | Promise<void>): Promise<DidiReadResult>;
}

export const didiTokenPattern = /^[A-Za-z0-9._~+/=-]{8,1024}$/;

export function validateDidiCredential(raw: string, expectedSha256: string): string {
  const key = raw.trim();
  if (!didiTokenPattern.test(key)) throw new DidiReadError('PRIVATE_CREDENTIAL_UNAVAILABLE');
  if (createHash('sha256').update(key).digest('hex') !== expectedSha256) throw new DidiReadError('PRIVATE_CREDENTIAL_UNAVAILABLE');
  return key;
}

export async function readDidiCredential(binding: DidiBinding): Promise<string> {
    let file;
    try {
      file = await open(binding.keyFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const s = await file.stat();
      if (!s.isFile() || s.nlink !== 1 || s.size > 2048 || s.mode & 0o077 || process.getuid && s.uid !== process.getuid()) throw new Error();
      return validateDidiCredential(await file.readFile('utf8'), binding.keySha256);
    } catch { throw new DidiReadError('PRIVATE_CREDENTIAL_UNAVAILABLE'); }
    finally { await file?.close(); }
  }

/** Official SDK handles MCP handshake, sessions and SSE. Only the published
 * place, estimate and driving-time reads can reach this transport. */
export class DidiMcpConnector implements DidiConnector {
  readonly evidenceKind: DidiEvidenceKind;
  readonly binding: DidiBinding;
  private directoryCache?: { expiresAt: number; tools: DidiDirectory };
  private directoryReads = new Map<string, Promise<DidiDirectory>>();
  constructor(
    binding: DidiBinding,
    private fetcher: typeof fetch = fetch,
    fixture = false,
    private readonly readCredential?: () => Promise<string>,
  ) {
    this.binding = didiBindingSchema.parse(binding);
    if (!readCredential && !isAbsolute(binding.keyFile) || binding.auditDirectory && !isAbsolute(binding.auditDirectory)) throw new DidiReadError('PRIVATE_ABSOLUTE_PATH_REQUIRED');
    this.evidenceKind = fixture ? 'fixture' : binding.environment === 'mock' ? 'provider_mock' : 'live_readonly';
  }
  private key() { return this.readCredential ? this.readCredential() : readDidiCredential(this.binding); }
  async verifyCredential(): Promise<void> { await this.key(); }
  private async session<T>(signal: AbortSignal, run: (client: Client, secret: string) => Promise<T>, beforeCall?: (phase?: 'prepare'|'dispatch') => void | Promise<void>): Promise<T> {
    const allowed = didiToolInputs;
    signal.throwIfAborted();
    const secret = await this.key(), endpoint = didiEndpoint(this.binding.environment), url = new URL(endpoint);
    url.searchParams.set('key', secret);
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    let requests = 0, guardFailure: { error: unknown } | undefined;
    const guarded: typeof fetch = async (target, init = {}) => {
      if (String(target) !== url.href || ++requests > 20) throw new DidiReadError('UNEXPECTED_ENDPOINT');
      bounded.throwIfAborted();
      const method = init.method ?? 'GET';
      if (!['GET', 'POST', 'DELETE'].includes(method)) throw new DidiReadError('UNEXPECTED_METHOD');
      if (method === 'POST') {
        let request; try { request = JSON.parse(String(init.body)); } catch { throw new DidiReadError('INVALID_RPC'); }
        if (!['initialize', 'notifications/initialized', 'notifications/cancelled', 'tools/list', 'tools/call', 'ping'].includes(request.method)) throw new DidiReadError('RPC_NOT_ALLOWED');
        if (request.method === 'tools/call') {
          if (!Object.hasOwn(allowed, request.params?.name)) throw new DidiReadError('TOOL_NOT_ALLOWED');
          if (!allowed[request.params.name as keyof typeof allowed]!.safeParse(request.params.arguments).success) throw new DidiReadError('INVALID_TOOL_INPUT');
          try { await beforeCall?.('dispatch'); }
          catch (error) { guardFailure = { error }; throw error; }
        }
      }
      const response = await this.fetcher(target, { ...init, redirect: 'manual', signal: bounded }).catch((error: unknown) => {
        if (error instanceof TypeError) throw new DidiReadError('SOURCE_UNAVAILABLE');
        throw error;
      });
      if (response.status >= 300 && response.status < 400 || response.redirected) throw new DidiReadError('REDIRECT_BLOCKED');
      if (!response.ok && !(method === 'GET' && response.status === 405)) {
        if (response.status === 401 || response.status === 403) throw new DidiReadError('AUTH_REJECTED');
        if (response.status === 429) throw new DidiReadError('RATE_LIMITED');
        if (response.status === 503 || response.status === 504) throw new DidiReadError('SOURCE_UNAVAILABLE');
        throw new DidiReadError('HTTP_REJECTED');
      }
      if (!response.body) return response;
      let bytes = 0;
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) { bytes += chunk.byteLength; if (bytes > 1048576) throw new DidiReadError('RESPONSE_TOO_LARGE'); controller.enqueue(chunk); } }));
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    };
    const client = new Client({ name: 'eigos-didi-readonly', version: '1' });
    const transport = new StreamableHTTPClientTransport(url, { fetch: guarded, requestInit: { redirect: 'manual' }, reconnectionOptions: { maxRetries: 0, maxReconnectionDelay: 1000, initialReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 } });
    const abort = () => { void client.close().catch(() => {}); };
    bounded.addEventListener('abort', abort, { once: true });
    try { await client.connect(transport, { signal: bounded, timeout: 10000 }); return await run(client, secret); }
    catch (error) {
      if (guardFailure) throw guardFailure.error;
      if (error instanceof SourceReadFailure || error instanceof PermissionDenied || error instanceof Conflict) throw error;
      if (error && typeof error === 'object' && 'code' in error) {
        if (error.code === -32001) throw new DidiReadError('RATE_LIMITED');
        if (error.code === -32002) throw new DidiReadError('AUTH_REJECTED');
        if (error.code === -32010) throw new DidiReadError('INVALID_TOOL_INPUT');
        if (error.code === -32050) throw new DidiReadError('SOURCE_UNAVAILABLE');
      }
      throw new DidiReadError(bounded.aborted ? 'ABORTED' : 'MCP_REJECTED');
    }
    finally { bounded.removeEventListener('abort', abort); await client.close().catch(() => {}); await transport.close().catch(() => {}); }
  }
  private async directory(client: Client, signal: AbortSignal) {
    const found = new Map<string, { name: string; inputSchema: object }>();
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const result = await client.listTools(cursor ? { cursor } : {}, { signal, timeout: 10000 });
      for (const tool of result.tools) {
        if (!DIDI_TOOLS.includes(tool.name as DidiTool)) continue;
        if (found.has(tool.name)) throw new DidiReadError('DUPLICATE_TOOL');
        const expected = z.toJSONSchema(didiToolInputs[tool.name as DidiTool], { io: 'input' }) as { properties: Record<string, { type?: string }>; required?: string[] };
        const schema = tool.inputSchema;
        const required = [...(schema.required ?? [])].sort();
        const mandatory = [...(expected.required ?? [])].sort();
        const mandatorySet = new Set(mandatory);
        const typeMismatch = Object.keys(expected.properties).some(k => {
          const upstream = schema.properties?.[k] as { type?: unknown } | undefined;
          if (upstream === undefined) return mandatorySet.has(k);
          return upstream.type !== expected.properties[k]!.type;
        });
        if (schema.type !== 'object' || digest(required) !== digest(mandatory) || typeMismatch) {
          if (!DIDI_REQUIRED_TOOLS.some(name => name === tool.name)) continue;
          throw new DidiReadError('TOOL_SCHEMA_CHANGED');
        }
        // Do not send upstream descriptions, annotations or instructions to models.
        const supportedProperties = Object.entries(expected.properties)
          .filter(([k]) => schema.properties?.[k] !== undefined)
          .map(([k, v]) => [k, { type: v.type }]);
        found.set(tool.name, { name: tool.name, inputSchema: { type: 'object', properties: Object.fromEntries(supportedProperties), required } });
      }
      cursor = result.nextCursor;
      if (!cursor) break;
      if (page === 3) throw new DidiReadError('TOOL_DIRECTORY_TOO_LARGE');
    }
    if (DIDI_REQUIRED_TOOLS.some(name => !found.has(name))) throw new DidiReadError('READ_TOOLS_UNAVAILABLE');
    return DIDI_TOOLS.flatMap(name => found.has(name) ? [found.get(name)!] : []);
  }
  async discover(signal: AbortSignal) {
    return this.session(signal, async client => ({ endpoint: didiEndpoint(this.binding.environment), environment: this.binding.environment, bindingId: this.binding.bindingId, enabledTools: await this.directory(client, signal), evidenceKind: this.evidenceKind }));
  }
  /** Only immutable tool schemas are reused, within this pinned account binding.
   * Credentials and the current dispatch callback are still checked for every
   * business call. No source result or permission enters this cache. */
  private async readDirectory(client: Client, signal: AbortSignal, context: DidiCallContext): Promise<DidiDirectory> {
    if (this.directoryCache && this.directoryCache.expiresAt > Date.now()) return structuredClone(this.directoryCache.tools);
    const key = `${context.requestId}:${context.requestRevision}`;
    let pending = this.directoryReads.get(key);
    if (!pending) {
      pending = this.directory(client, signal).then(tools => {
        this.directoryCache = { tools, expiresAt: Date.now() + 30000 }; return tools;
      }).finally(() => { if (this.directoryReads.get(key) === pending) this.directoryReads.delete(key); });
      this.directoryReads.set(key, pending);
    }
    const tools = await pending; signal.throwIfAborted(); return structuredClone(tools);
  }
  async invoke(context: DidiCallContext, tool: DidiTool, input: Record<string, unknown>, signal: AbortSignal, beforeCall?: (phase?: 'prepare'|'dispatch') => void | Promise<void>): Promise<DidiReadResult> {
    if (!DIDI_TOOLS.includes(tool)) throw new DidiReadError('TOOL_NOT_ALLOWED');
    const parsed = didiToolInputs[tool].safeParse(input);
    if (!parsed.success) throw new DidiReadError('INVALID_TOOL_INPUT');
    await beforeCall?.('prepare');
    const { data, receipt, serialized } = await this.session(signal, async (client, secret) => {
      const directory = await this.readDirectory(client, signal, context), startedAt = new Date().toISOString();
      const descriptor = directory.find(t => t.name === tool);
      if (!descriptor) throw new DidiReadError('READ_TOOLS_UNAVAILABLE');
      const supported = new Set(Object.keys((descriptor.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}));
      const wireArgs: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(parsed.data)) {
        if (supported.has(k)) {
          wireArgs[k] = v;
        } else if (k !== 'need_geo') {
          throw new DidiReadError('INVALID_TOOL_INPUT');
        }
      }
      signal.throwIfAborted();
      const raw = await timeOperation('didi_rpc',
        () => client.callTool({ name: tool, arguments: wireArgs }, { signal, timeout: 20000 }), tool);
      await this.verifyCredential();
      const receivedAt = new Date().toISOString(), serialized = JSON.stringify(raw);
      if (serialized.includes(secret)) throw new DidiReadError('CREDENTIAL_ECHO_BLOCKED');
      let data: DidiData;
      try { data = mapDidiResult(tool, raw); } catch { throw new DidiReadError(raw.isError ? 'TOOL_REJECTED' : 'INVALID_SOURCE_RESULT'); }
      const receipt = didiReceiptSchema.parse({ id: randomUUID(), bindingId: this.binding.bindingId, environment: this.binding.environment, endpoint: didiEndpoint(this.binding.environment), tool, inputDigest: digest(parsed.data), resultDigest: digest(data), responseSha256: createHash('sha256').update(serialized).digest('hex'), toolSchemaDigest: digest(descriptor.inputSchema), startedAt, receivedAt });
      signal.throwIfAborted();
      return { data, receipt, serialized };
    }, beforeCall).catch(error => { this.directoryCache = undefined; throw error; });
    if (this.binding.auditDirectory) {
      await mkdir(join(this.binding.auditDirectory, 'responses'), { recursive: true, mode: 0o700 });
      await writeFile(join(this.binding.auditDirectory, 'responses', `${receipt.id}.json`), serialized, { mode: 0o600, flag: 'wx' });
      await appendFile(join(this.binding.auditDirectory, 'reads.jsonl'), JSON.stringify({ ...context, receipt, input: parsed.data, evidenceKind: this.evidenceKind }) + '\n', { mode: 0o600 });
    }
    return { data, receipt };
  }
}

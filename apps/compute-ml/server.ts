import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Conflict, InvalidInput } from '../../packages/core/identity.js';
import { sha256Digest, trimmedText } from '../../packages/ontology/primitives.js';
import { generateMultiLegReplanCandidates } from '../../packages/capabilities/scheduling/multi-leg-replan-candidates.js';
import {
  ArtifactIntegrityError,
  replanScoreRequestSchema,
  replanScoreResponseSchema,
  scoreReplanCandidates,
  timingSafeHexEquals,
  verifyArtifactIntegrity,
  type ReplanRankerArtifact,
} from '../../packages/capabilities/scheduling/multi-leg-replan-model.js';
import {
  peerDinnerScoreRequestSchema,
  peerDinnerScoreResponseSchema,
  scorePeerDinnerCandidates,
  verifyPeerDinnerArtifactIntegrity,
  type PeerDinnerRankerArtifact,
} from '../../packages/capabilities/peer-a2a/dinner-ranker-model.js';

export const DEFAULT_COMPUTE_ML_HOST = '127.0.0.1';
export const DEFAULT_COMPUTE_ML_PORT = 3271;
export const DEFAULT_MAX_BODY_BYTES = 512 * 1024;
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;

export const PREDICT_ROUTE = '/v1/models/multileg-replan-ranker/predict';
export const RELOAD_ROUTE = '/v1/models/multileg-replan-ranker/reload';
export const MULTILEG_HEALTH_ROUTE = '/v1/models/multileg-replan-ranker/healthz';

export const PEER_DINNER_PREDICT_ROUTE = '/v1/models/peer-dinner-ranker/predict';
export const PEER_DINNER_RELOAD_ROUTE = '/v1/models/peer-dinner-ranker/reload';
export const PEER_DINNER_HEALTH_ROUTE = '/v1/models/peer-dinner-ranker/healthz';

export const HEALTH_ROUTE = '/healthz';

export const MODEL_KEY_MULTILEG = 'multileg-replan-ranker';
export const MODEL_KEY_PEER_DINNER = 'peer-dinner-ranker';

export interface ComputeMlServerConfig {
  host?: string;
  port?: number;
  artifactDir: string;
  artifactPath?: string;
  expectedArtifactDigest?: string;
  peerDinnerArtifactPath?: string;
  expectedPeerDinnerArtifactDigest?: string;
  authToken?: string;
  allowUnauthenticatedDev?: boolean;
  maxBodyBytes?: number;
  keepAliveTimeoutMs?: number;
}

export interface ActiveModelState {
  artifact: ReplanRankerArtifact;
  artifactPath: string;
  loadedAt: string;
}

export interface ActivePeerDinnerModelState {
  artifact: PeerDinnerRankerArtifact;
  artifactPath: string;
  loadedAt: string;
}

export interface ComputeMlServerHandle {
  server: Server;
  host: string;
  port: number;
  baseUrl: string;
  getActiveModel: () => ActiveModelState;
  getActivePeerDinnerModel: () => ActivePeerDinnerModelState | null;
  close: () => Promise<void>;
}

class HttpRouteError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;
  readonly extraHeaders?: Record<string, string>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    options?: { details?: unknown; extraHeaders?: Record<string, string> },
  ) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = options?.details;
    this.extraHeaders = options?.extraHeaders;
  }
}

const reloadRequestSchema = z.strictObject({
  endpointRid: trimmedText(256).nullable().optional(),
  endpointId: trimmedText(128).nullable().optional(),
  endpointName: trimmedText(128).nullable().optional(),
  endpointVersion: trimmedText(64).nullable().optional(),
  modelArtifactRid: trimmedText(256).nullable().optional(),
  artifactDigest: sha256Digest.nullable().optional(),
  expectedDigest: sha256Digest.nullable().optional(),
  modelName: trimmedText(120).nullable().optional(),
  modelVersion: trimmedText(64).nullable().optional(),
  artifactUri: trimmedText(2048).nullable().optional(),
  artifactPath: trimmedText(2048).nullable().optional(),
  bundleDigest: sha256Digest.nullable().optional(),
  apolloDeliveryId: trimmedText(256).nullable().optional(),
  transition: trimmedText(64).nullable().optional(),
  idempotencyKey: trimmedText(128).nullable().optional(),
  expectedBindingId: trimmedText(128).nullable().optional(),
  expectedBindingSequence: z.number().int().nonnegative().nullable().optional(),
  transitionLeaseId: trimmedText(128).nullable().optional(),
});

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function verifyBearerToken(authHeader: string | string[] | undefined, expectedToken: string): boolean {
  if (typeof authHeader !== 'string') return false;
  if (!authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice('Bearer '.length);
  if (provided.length === 0) return false;
  // Hash both sides to fixed 32-byte digests so timingSafeEqual reveals neither bytes nor length
  return timingSafeEqual(sha256Buffer(provided), sha256Buffer(expectedToken));
}

function isWithinDirectory(realBaseDir: string, candidatePath: string): boolean {
  if (candidatePath === realBaseDir) return false; // Must be a file inside the directory, not the dir itself
  const prefix = realBaseDir.endsWith(sep) ? realBaseDir : realBaseDir + sep;
  return candidatePath.startsWith(prefix);
}

/**
 * Resolves an artifact path or `file://` / relative URI strictly within the allowlisted artifact directory,
 * enforcing `fs.realpathSync` containment to prevent both `../` traversal and symlink escapes.
 */
export function resolveArtifactPathWithinDir(
  artifactDirRealPath: string,
  rawPathOrUri: string,
  artifactDirLexicalPath?: string,
): string {
  const trimmed = rawPathOrUri.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new HttpRouteError(400, 'invalid_artifact_path', 'Artifact path or URI must be a non-empty string');
  }

  let candidateFsPath: string;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      throw new HttpRouteError(400, 'invalid_artifact_uri', `Malformed artifactUri: ${trimmed}`);
    }
    if (parsedUrl.protocol !== 'file:') {
      throw new HttpRouteError(
        400,
        'unsupported_artifact_uri_scheme',
        `Unsupported artifactUri scheme '${parsedUrl.protocol}'; only local file:// or relative filenames within EIGOS_ML_ARTIFACT_DIR are allowed`,
      );
    }
    try {
      candidateFsPath = fileURLToPath(parsedUrl);
    } catch {
      throw new HttpRouteError(400, 'invalid_artifact_uri', `Unable to resolve file URI: ${trimmed}`);
    }
  } else {
    candidateFsPath = isAbsolute(trimmed) ? resolve(trimmed) : resolve(artifactDirRealPath, trimmed);
  }

  // First enforce lexical containment (against both canonical and configured symlink-alias base dir)
  // before touching the filesystem, so outside paths cannot be probed.
  const lexicallyInsideReal = isWithinDirectory(artifactDirRealPath, candidateFsPath);
  const lexicallyInsideAlias =
    artifactDirLexicalPath !== undefined && isWithinDirectory(resolve(artifactDirLexicalPath), candidateFsPath);
  if (!lexicallyInsideReal && !lexicallyInsideAlias) {
    throw new HttpRouteError(
      403,
      'artifact_path_outside_allowlist',
      'Requested artifact path escapes the allowlisted EIGOS_ML_ARTIFACT_DIR',
    );
  }

  if (!existsSync(candidateFsPath)) {
    throw new HttpRouteError(400, 'artifact_not_found', 'Requested artifact file does not exist');
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(candidateFsPath);
  } catch {
    throw new HttpRouteError(400, 'artifact_not_readable', 'Requested artifact path could not be resolved');
  }

  // Authoritative canonical realpath containment check (blocks symlink escapes out of EIGOS_ML_ARTIFACT_DIR)
  if (!isWithinDirectory(artifactDirRealPath, realTarget)) {
    throw new HttpRouteError(
      403,
      'artifact_path_outside_allowlist',
      'Resolved artifact symlink escapes the allowlisted EIGOS_ML_ARTIFACT_DIR',
    );
  }

  const stat = statSync(realTarget);
  if (!stat.isFile()) {
    throw new HttpRouteError(400, 'artifact_not_a_file', 'Resolved artifact path is not a regular file');
  }

  return realTarget;
}

function readJsonArtifactFile(
  artifactDirRealPath: string,
  rawPathOrUri: string,
  artifactDirLexicalPath?: string,
): { parsedJson: unknown; resolvedPath: string } {
  const resolvedPath = resolveArtifactPathWithinDir(artifactDirRealPath, rawPathOrUri, artifactDirLexicalPath);
  let rawText: string;
  try {
    rawText = readFileSync(resolvedPath, 'utf8');
  } catch (err) {
    throw new HttpRouteError(
      400,
      'artifact_read_failed',
      `Failed to read artifact file: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    return { parsedJson: JSON.parse(rawText), resolvedPath };
  } catch (err) {
    throw new HttpRouteError(
      400,
      'artifact_invalid_json',
      `Artifact JSON parse error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function loadVerifiedArtifactFromDisk(
  artifactDirRealPath: string,
  rawPathOrUri: string,
  expectedDigest?: string,
  artifactDirLexicalPath?: string,
): { artifact: ReplanRankerArtifact; resolvedPath: string } {
  const { parsedJson, resolvedPath } = readJsonArtifactFile(
    artifactDirRealPath,
    rawPathOrUri,
    artifactDirLexicalPath,
  );
  try {
    const artifact = verifyArtifactIntegrity(parsedJson, expectedDigest);
    return { artifact, resolvedPath };
  } catch (err) {
    if (err instanceof ArtifactIntegrityError) {
      throw new HttpRouteError(409, err.code, err.message);
    }
    if (err instanceof InvalidInput) {
      throw new HttpRouteError(400, 'artifact_schema_invalid', err.message);
    }
    throw err;
  }
}

export function loadVerifiedPeerDinnerArtifactFromDisk(
  artifactDirRealPath: string,
  rawPathOrUri: string,
  expectedDigest?: string,
  artifactDirLexicalPath?: string,
): { artifact: PeerDinnerRankerArtifact; resolvedPath: string } {
  const { parsedJson, resolvedPath } = readJsonArtifactFile(
    artifactDirRealPath,
    rawPathOrUri,
    artifactDirLexicalPath,
  );
  try {
    const artifact = verifyPeerDinnerArtifactIntegrity(parsedJson, expectedDigest);
    return { artifact, resolvedPath };
  } catch (err) {
    if (err instanceof ArtifactIntegrityError) {
      throw new HttpRouteError(409, err.code, err.message);
    }
    if (err instanceof InvalidInput) {
      throw new HttpRouteError(400, 'artifact_schema_invalid', err.message);
    }
    throw err;
  }
}

async function readJsonBody(req: IncomingMessage, maxBodyBytes: number): Promise<unknown> {
  const contentLengthHeader = req.headers['content-length'];
  if (contentLengthHeader !== undefined) {
    const rawLength = Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader;
    const declaredLength = Number(rawLength);
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      req.resume();
      throw new HttpRouteError(
        413,
        'payload_too_large',
        `Declared Content-Length (${declaredLength} bytes) exceeds maximum allowed size of ${maxBodyBytes} bytes`,
      );
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBodyBytes) {
      throw new HttpRouteError(
        413,
        'payload_too_large',
        `Request body exceeds maximum allowed size of ${maxBodyBytes} bytes`,
      );
    }
    chunks.push(buf);
  }

  const rawText = Buffer.concat(chunks).toString('utf8').trim();
  if (!rawText) {
    throw new HttpRouteError(400, 'empty_body', 'Request body must be non-empty JSON');
  }
  try {
    return JSON.parse(rawText);
  } catch (err) {
    throw new HttpRouteError(
      400,
      'invalid_json',
      `Malformed JSON body: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  headers?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload, 'utf8'),
    ...headers,
  });
  res.end(payload);
}

function unwrapPredictPayload(
  rawBody: unknown,
  req: IncomingMessage,
): { payload: unknown; invocationId: string | null; bodyModelArtifactDigest: string | null } {
  const headerInvocationId =
    typeof req.headers['x-mdn-compute-invocation-id'] === 'string' &&
    req.headers['x-mdn-compute-invocation-id'].trim().length > 0
      ? req.headers['x-mdn-compute-invocation-id'].trim()
      : null;

  if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
    const record = rawBody as Record<string, unknown>;
    const bodyInvocationId =
      typeof record.invocationId === 'string' && record.invocationId.trim().length > 0
        ? record.invocationId.trim()
        : null;
    const bodyModelArtifactDigest =
      typeof record.modelArtifactDigest === 'string' && record.modelArtifactDigest.trim().length > 0
        ? record.modelArtifactDigest.trim()
        : null;

    // Seamless Foundry ComputeRegistry envelope unwrap: { invocationId, ontology, endpointRid, input: { ... } }
    if (
      'input' in record &&
      record.input &&
      typeof record.input === 'object' &&
      !Array.isArray(record.input) &&
      !('trip' in record) &&
      !('candidates' in record)
    ) {
      return {
        payload: record.input,
        invocationId: bodyInvocationId ?? headerInvocationId,
        bodyModelArtifactDigest,
      };
    }

    return {
      payload: rawBody,
      invocationId: bodyInvocationId ?? headerInvocationId,
      bodyModelArtifactDigest,
    };
  }

  return { payload: rawBody, invocationId: headerInvocationId, bodyModelArtifactDigest: null };
}

function extractReloadExpectedDigest(
  req: IncomingMessage,
  body: z.infer<typeof reloadRequestSchema>,
): string | undefined {
  const bodyArtifactDigest = body.artifactDigest ?? undefined;
  const bodyExpectedDigest = body.expectedDigest ?? undefined;
  const headerDigestRaw = req.headers['x-mdn-model-artifact-digest'];
  const headerDigest =
    typeof headerDigestRaw === 'string' && headerDigestRaw.trim().length > 0
      ? headerDigestRaw.trim()
      : undefined;

  if (
    bodyArtifactDigest &&
    bodyExpectedDigest &&
    !timingSafeHexEquals(bodyArtifactDigest, bodyExpectedDigest)
  ) {
    throw new HttpRouteError(
      400,
      'conflicting_expected_digests',
      'artifactDigest and expectedDigest both supplied with different values',
    );
  }
  const expectedDigest = bodyExpectedDigest ?? bodyArtifactDigest ?? headerDigest;
  if (headerDigest && expectedDigest && !timingSafeHexEquals(headerDigest, expectedDigest)) {
    throw new HttpRouteError(
      409,
      'conflicting_expected_digests',
      'Header x-mdn-model-artifact-digest does not match reload payload artifactDigest',
    );
  }
  return expectedDigest;
}

function assertPredictHeaderDigestMatches(req: IncomingMessage, activeDigest: string): void {
  const expectedHeader = req.headers['x-mdn-model-artifact-digest'];
  if (typeof expectedHeader === 'string' && expectedHeader.trim().length > 0) {
    if (!timingSafeHexEquals(expectedHeader, activeDigest)) {
      throw new HttpRouteError(
        409,
        'model_artifact_digest_mismatch',
        `Header x-mdn-model-artifact-digest '${expectedHeader.trim()}' does not match active artifact '${activeDigest}'`,
        {
          details: {
            expectedDigest: expectedHeader.trim(),
            activeArtifactDigest: activeDigest,
          },
          extraHeaders: {
            'x-mdn-active-model-digest': activeDigest,
          },
        },
      );
    }
  }
}

function assertPredictBodyDigestMatches(bodyModelArtifactDigest: string | null, activeDigest: string): void {
  if (bodyModelArtifactDigest !== null && !timingSafeHexEquals(bodyModelArtifactDigest, activeDigest)) {
    throw new HttpRouteError(
      409,
      'model_artifact_digest_mismatch',
      `Body modelArtifactDigest '${bodyModelArtifactDigest}' does not match active artifact '${activeDigest}'`,
      {
        details: {
          expectedDigest: bodyModelArtifactDigest,
          activeArtifactDigest: activeDigest,
        },
        extraHeaders: {
          'x-mdn-active-model-digest': activeDigest,
        },
      },
    );
  }
}

function formatModelHealthSummary(
  slot: {
    active: {
      artifact: {
        artifactDigest: string;
        modelName: string;
        modelVersion: string;
        featureSpecDigest: string;
      };
      loadedAt: string;
    } | null;
    requestCount: number;
    reloadCount: number;
  },
) {
  if (!slot.active) return null;
  const a = slot.active.artifact;
  return {
    activeArtifactDigest: a.artifactDigest,
    active_artifact_digest: a.artifactDigest,
    modelName: a.modelName,
    modelVersion: a.modelVersion,
    featureSpecDigest: a.featureSpecDigest,
    loadedAt: slot.active.loadedAt,
    requestCount: slot.requestCount,
    reloadCount: slot.reloadCount,
  };
}

/**
 * Creates and starts the standalone stateless EIGOS ML Compute HTTP service supporting
 * multi-model routing (`multileg-replan-ranker` + `peer-dinner-ranker`) on a single port (`3271`).
 * Fully compatible with MDN-Foundry v0.20.0 PR B lock-free two-phase `reloadUrl` -> `healthUrl` -> atomic cutover.
 */
export async function startComputeMlServer(
  config: ComputeMlServerConfig,
): Promise<ComputeMlServerHandle> {
  const host = config.host ?? DEFAULT_COMPUTE_ML_HOST;
  const port = config.port ?? DEFAULT_COMPUTE_ML_PORT;
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const keepAliveTimeoutMs = config.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
  const authToken = config.authToken?.trim() ?? '';

  if (!authToken && !config.allowUnauthenticatedDev) {
    throw new InvalidInput('EIGOS_ML_COMPUTE_TOKEN is required unless allowUnauthenticatedDev is explicitly enabled');
  }

  if (!config.artifactPath && !config.peerDinnerArtifactPath) {
    throw new InvalidInput('At least one of artifactPath or peerDinnerArtifactPath is required');
  }

  if (!config.artifactDir || !existsSync(config.artifactDir)) {
    throw new InvalidInput(`Allowlisted artifact directory does not exist: ${config.artifactDir}`);
  }
  const artifactDirLexicalPath = resolve(config.artifactDir);
  const artifactDirRealPath = realpathSync(config.artifactDir);
  if (!statSync(artifactDirRealPath).isDirectory()) {
    throw new InvalidInput(`Allowlisted artifact path is not a directory: ${artifactDirRealPath}`);
  }

  // Fail closed at startup if any configured initial artifact is outside allowlist, malformed, or digest mismatches
  const initialMultileg = config.artifactPath
    ? loadVerifiedArtifactFromDisk(
        artifactDirRealPath,
        config.artifactPath,
        config.expectedArtifactDigest,
        artifactDirLexicalPath,
      )
    : null;

  const initialPeerDinner = config.peerDinnerArtifactPath
    ? loadVerifiedPeerDinnerArtifactFromDisk(
        artifactDirRealPath,
        config.peerDinnerArtifactPath,
        config.expectedPeerDinnerArtifactDigest,
        artifactDirLexicalPath,
      )
    : null;

  const nowIso = new Date().toISOString();
  const state: {
    multileg: {
      active: ActiveModelState | null;
      requestCount: number;
      reloadCount: number;
    };
    peerDinner: {
      active: ActivePeerDinnerModelState | null;
      requestCount: number;
      reloadCount: number;
    };
  } = {
    multileg: {
      active: initialMultileg
        ? {
            artifact: initialMultileg.artifact,
            artifactPath: initialMultileg.resolvedPath,
            loadedAt: nowIso,
          }
        : null,
      requestCount: 0,
      reloadCount: 0,
    },
    peerDinner: {
      active: initialPeerDinner
        ? {
            artifact: initialPeerDinner.artifact,
            artifactPath: initialPeerDinner.resolvedPath,
            loadedAt: nowIso,
          }
        : null,
      requestCount: 0,
      reloadCount: 0,
    },
  };

  const requireAuth = (req: IncomingMessage): void => {
    if (!authToken && config.allowUnauthenticatedDev) return;
    if (!verifyBearerToken(req.headers.authorization, authToken)) {
      throw new HttpRouteError(401, 'unauthorized', 'Valid Bearer token is required');
    }
  };

  const buildModelsMap = () => ({
    [MODEL_KEY_MULTILEG]: formatModelHealthSummary(state.multileg),
    [MODEL_KEY_PEER_DINNER]: formatModelHealthSummary(state.peerDinner),
  });

  const writeHealthResponse = (
    res: ServerResponse,
    selectedSlot: {
      active: {
        artifact: {
          artifactDigest: string;
          modelName: string;
          modelVersion: string;
          featureSpecDigest: string;
        };
        loadedAt: string;
      } | null;
      requestCount: number;
      reloadCount: number;
    },
    modelLabel: string,
  ): void => {
    const active = selectedSlot.active;
    if (!active) {
      throw new HttpRouteError(503, 'model_not_loaded', `Model '${modelLabel}' is not currently loaded`, {
        details: { models: buildModelsMap() },
      });
    }
    const digestHex = active.artifact.artifactDigest;
    writeJson(
      res,
      200,
      {
        ok: true,
        healthy: true,
        status: 'ok',
        activeArtifactDigest: digestHex,
        active_artifact_digest: digestHex,
        active_model_digest: digestHex,
        active_candidate_digest: digestHex,
        modelArtifactDigest: digestHex,
        artifactDigest: digestHex,
        modelName: active.artifact.modelName,
        modelVersion: active.artifact.modelVersion,
        featureSpecDigest: active.artifact.featureSpecDigest,
        loadedAt: active.loadedAt,
        requestCount: selectedSlot.requestCount,
        reloadCount: selectedSlot.reloadCount,
        models: buildModelsMap(),
      },
      {
        'x-mdn-active-model-digest': digestHex,
        'x-eigos-model-name': active.artifact.modelName,
        'x-eigos-model-version': active.artifact.modelVersion,
      },
    );
  };

  const buildReloadResponseBody = (
    body: z.infer<typeof reloadRequestSchema>,
    artifact: {
      artifactDigest: string;
      modelName: string;
      modelVersion: string;
      featureSpecDigest: string;
    },
    loadedAt: string,
  ) => ({
    ok: true,
    healthy: true,
    status: 'reloaded',
    activeArtifactDigest: artifact.artifactDigest,
    active_artifact_digest: artifact.artifactDigest,
    active_model_digest: artifact.artifactDigest,
    loaded_model_digest: artifact.artifactDigest,
    artifactDigest: artifact.artifactDigest,
    modelArtifactDigest: artifact.artifactDigest,
    modelName: artifact.modelName,
    modelVersion: artifact.modelVersion,
    featureSpecDigest: artifact.featureSpecDigest,
    loadedAt,
    transition: body.transition ?? null,
    idempotencyKey: body.idempotencyKey ?? null,
    models: buildModelsMap(),
    ...(body.endpointRid ? { endpointRid: body.endpointRid } : {}),
    ...(body.endpointId ? { endpointId: body.endpointId } : {}),
    ...(body.endpointName ? { endpointName: body.endpointName } : {}),
    ...(body.endpointVersion ? { endpointVersion: body.endpointVersion } : {}),
    ...(body.modelArtifactRid ? { modelArtifactRid: body.modelArtifactRid } : {}),
    ...(body.bundleDigest ? { bundleDigest: body.bundleDigest } : {}),
    ...(body.apolloDeliveryId ? { apolloDeliveryId: body.apolloDeliveryId } : {}),
    ...(body.expectedBindingId !== undefined ? { expectedBindingId: body.expectedBindingId } : {}),
    ...(body.expectedBindingSequence !== undefined
      ? { expectedBindingSequence: body.expectedBindingSequence }
      : {}),
    ...(body.transitionLeaseId !== undefined ? { transitionLeaseId: body.transitionLeaseId } : {}),
  });

  const server = createServer((req, res) => {
    void (async () => {
      const startedNs = process.hrtime.bigint();
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const pathname = url.pathname;
        const method = (req.method ?? 'GET').toUpperCase();

        // 1. Health endpoints (unauthenticated read-only metadata, zero secrets)
        if (pathname === HEALTH_ROUTE) {
          if (method !== 'GET') {
            throw new HttpRouteError(405, 'method_not_allowed', 'Use GET for /healthz');
          }
          const requestedModel = url.searchParams.get('model')?.trim();
          if (requestedModel === MODEL_KEY_PEER_DINNER) {
            writeHealthResponse(res, state.peerDinner, MODEL_KEY_PEER_DINNER);
            return;
          }
          if (requestedModel === MODEL_KEY_MULTILEG) {
            writeHealthResponse(res, state.multileg, MODEL_KEY_MULTILEG);
            return;
          }
          if (requestedModel) {
            throw new HttpRouteError(404, 'unknown_model', `Unknown model query parameter '${requestedModel}'`);
          }
          if (state.multileg.active) {
            writeHealthResponse(res, state.multileg, MODEL_KEY_MULTILEG);
          } else {
            writeHealthResponse(res, state.peerDinner, MODEL_KEY_PEER_DINNER);
          }
          return;
        }

        if (pathname === MULTILEG_HEALTH_ROUTE) {
          if (method !== 'GET') {
            throw new HttpRouteError(405, 'method_not_allowed', `Use GET for ${MULTILEG_HEALTH_ROUTE}`);
          }
          writeHealthResponse(res, state.multileg, MODEL_KEY_MULTILEG);
          return;
        }

        if (pathname === PEER_DINNER_HEALTH_ROUTE) {
          if (method !== 'GET') {
            throw new HttpRouteError(405, 'method_not_allowed', `Use GET for ${PEER_DINNER_HEALTH_ROUTE}`);
          }
          writeHealthResponse(res, state.peerDinner, MODEL_KEY_PEER_DINNER);
          return;
        }

        // 2. POST /v1/models/multileg-replan-ranker/predict
        if (pathname === PREDICT_ROUTE) {
          if (method !== 'POST') {
            throw new HttpRouteError(405, 'method_not_allowed', `Use POST for ${PREDICT_ROUTE}`);
          }
          requireAuth(req);

          const active = state.multileg.active;
          if (!active) {
            throw new HttpRouteError(
              503,
              'model_not_loaded',
              `Model '${MODEL_KEY_MULTILEG}' is not loaded; call ${RELOAD_ROUTE} first`,
            );
          }
          const activeDigest = active.artifact.artifactDigest;
          assertPredictHeaderDigestMatches(req, activeDigest);

          const rawBody = await readJsonBody(req, maxBodyBytes);
          const { payload, invocationId, bodyModelArtifactDigest } = unwrapPredictPayload(rawBody, req);
          assertPredictBodyDigestMatches(bodyModelArtifactDigest, activeDigest);

          const parsedReq = replanScoreRequestSchema.safeParse(payload);
          if (!parsedReq.success) {
            throw new HttpRouteError(400, 'invalid_predict_request', 'Invalid prediction request payload', {
              details: parsedReq.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
            });
          }

          const scoreReq = parsedReq.data;
          if (
            'featureSpecDigest' in scoreReq &&
            scoreReq.featureSpecDigest !== undefined &&
            !timingSafeHexEquals(scoreReq.featureSpecDigest, active.artifact.featureSpecDigest)
          ) {
            throw new HttpRouteError(
              409,
              'feature_spec_digest_mismatch',
              `Request featureSpecDigest '${scoreReq.featureSpecDigest}' does not match active model '${active.artifact.featureSpecDigest}'`,
            );
          }
          const candidates =
            'trip' in scoreReq
              ? generateMultiLegReplanCandidates(scoreReq.trip, scoreReq.disruption)
              : scoreReq.candidates;
          const rankedCandidates = scoreReplanCandidates(active.artifact, candidates);
          const elapsedMs = Number(process.hrtime.bigint() - startedNs) / 1_000_000;
          const latencyMs = Math.round(elapsedMs * 1000) / 1000;
          state.multileg.requestCount += 1;

          const responsePayload = replanScoreResponseSchema.parse({
            modelName: active.artifact.modelName,
            modelVersion: active.artifact.modelVersion,
            modelArtifactDigest: activeDigest,
            featureSpecDigest: active.artifact.featureSpecDigest,
            invocationId: scoreReq.invocationId ?? invocationId,
            rankedCandidates,
            topStrategyKind: rankedCandidates[0]!.strategyKind,
            latencyMs,
          });

          writeJson(res, 200, responsePayload, {
            'x-mdn-served-model-digest': activeDigest,
            'x-eigos-model-name': active.artifact.modelName,
            'x-eigos-model-version': active.artifact.modelVersion,
            'x-eigos-model-artifact-digest': activeDigest,
          });
          return;
        }

        // 3. POST /v1/models/multileg-replan-ranker/reload
        if (pathname === RELOAD_ROUTE) {
          if (method !== 'POST') {
            throw new HttpRouteError(405, 'method_not_allowed', `Use POST for ${RELOAD_ROUTE}`);
          }
          requireAuth(req);

          const rawBody = await readJsonBody(req, maxBodyBytes);
          const parsedReload = reloadRequestSchema.safeParse(rawBody);
          if (!parsedReload.success) {
            throw new HttpRouteError(400, 'invalid_reload_request', 'Invalid reload request payload', {
              details: parsedReload.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
            });
          }

          const body = parsedReload.data;
          const pathOrUri = body.artifactPath ?? body.artifactUri ?? undefined;
          if (!pathOrUri) {
            throw new HttpRouteError(
              400,
              'missing_artifact_location',
              'Provide artifactPath or artifactUri to reload an immutable artifact',
            );
          }

          const expectedDigest = extractReloadExpectedDigest(req, body);

          // Validate completely BEFORE mutating state.multileg.active (fail closed, preserve prior active artifact!)
          const loaded = loadVerifiedArtifactFromDisk(
            artifactDirRealPath,
            pathOrUri,
            expectedDigest,
            artifactDirLexicalPath,
          );

          if (body.modelName && loaded.artifact.modelName !== body.modelName) {
            throw new HttpRouteError(
              409,
              'artifact_metadata_mismatch',
              `Loaded artifact modelName '${loaded.artifact.modelName}' does not match requested '${body.modelName}'`,
            );
          }
          if (body.modelVersion && loaded.artifact.modelVersion !== body.modelVersion) {
            throw new HttpRouteError(
              409,
              'artifact_metadata_mismatch',
              `Loaded artifact modelVersion '${loaded.artifact.modelVersion}' does not match requested '${body.modelVersion}'`,
            );
          }

          const loadedAt = new Date().toISOString();
          state.multileg.active = {
            artifact: loaded.artifact,
            artifactPath: loaded.resolvedPath,
            loadedAt,
          };
          state.multileg.reloadCount += 1;

          writeJson(res, 200, buildReloadResponseBody(body, loaded.artifact, loadedAt), {
            'x-mdn-active-model-digest': loaded.artifact.artifactDigest,
            'x-eigos-model-name': loaded.artifact.modelName,
            'x-eigos-model-version': loaded.artifact.modelVersion,
          });
          return;
        }

        // 4. POST /v1/models/peer-dinner-ranker/predict
        if (pathname === PEER_DINNER_PREDICT_ROUTE) {
          if (method !== 'POST') {
            throw new HttpRouteError(405, 'method_not_allowed', `Use POST for ${PEER_DINNER_PREDICT_ROUTE}`);
          }
          requireAuth(req);

          const active = state.peerDinner.active;
          if (!active) {
            throw new HttpRouteError(
              503,
              'model_not_loaded',
              `Model '${MODEL_KEY_PEER_DINNER}' is not loaded; call ${PEER_DINNER_RELOAD_ROUTE} first`,
            );
          }
          const activeDigest = active.artifact.artifactDigest;
          assertPredictHeaderDigestMatches(req, activeDigest);

          const rawBody = await readJsonBody(req, maxBodyBytes);
          const { payload, invocationId, bodyModelArtifactDigest } = unwrapPredictPayload(rawBody, req);
          assertPredictBodyDigestMatches(bodyModelArtifactDigest, activeDigest);

          const parsedReq = peerDinnerScoreRequestSchema.safeParse(payload);
          if (!parsedReq.success) {
            throw new HttpRouteError(400, 'invalid_predict_request', 'Invalid peer dinner prediction request payload', {
              details: parsedReq.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
            });
          }

          const scoreReq = parsedReq.data;
          if (
            scoreReq.featureSpecDigest !== undefined &&
            !timingSafeHexEquals(scoreReq.featureSpecDigest, active.artifact.featureSpecDigest)
          ) {
            throw new HttpRouteError(
              409,
              'feature_spec_digest_mismatch',
              `Request featureSpecDigest '${scoreReq.featureSpecDigest}' does not match active model '${active.artifact.featureSpecDigest}'`,
            );
          }

          const rankedCandidates = scorePeerDinnerCandidates(active.artifact, scoreReq.candidates);
          const elapsedMs = Number(process.hrtime.bigint() - startedNs) / 1_000_000;
          const latencyMs = Math.round(elapsedMs * 1000) / 1000;
          state.peerDinner.requestCount += 1;

          const top = rankedCandidates[0]!;
          const responsePayload = peerDinnerScoreResponseSchema.parse({
            modelName: active.artifact.modelName,
            modelVersion: active.artifact.modelVersion,
            modelArtifactDigest: activeDigest,
            featureSpecDigest: active.artifact.featureSpecDigest,
            invocationId: scoreReq.invocationId ?? invocationId,
            rankedCandidates,
            topCandidateIndex: top.candidateIndex,
            topTermsDigest: top.termsDigest,
            latencyMs,
          });

          writeJson(res, 200, responsePayload, {
            'x-mdn-served-model-digest': activeDigest,
            'x-eigos-model-name': active.artifact.modelName,
            'x-eigos-model-version': active.artifact.modelVersion,
            'x-eigos-model-artifact-digest': activeDigest,
          });
          return;
        }

        // 5. POST /v1/models/peer-dinner-ranker/reload
        if (pathname === PEER_DINNER_RELOAD_ROUTE) {
          if (method !== 'POST') {
            throw new HttpRouteError(405, 'method_not_allowed', `Use POST for ${PEER_DINNER_RELOAD_ROUTE}`);
          }
          requireAuth(req);

          const rawBody = await readJsonBody(req, maxBodyBytes);
          const parsedReload = reloadRequestSchema.safeParse(rawBody);
          if (!parsedReload.success) {
            throw new HttpRouteError(400, 'invalid_reload_request', 'Invalid reload request payload', {
              details: parsedReload.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
            });
          }

          const body = parsedReload.data;
          const pathOrUri = body.artifactPath ?? body.artifactUri ?? undefined;
          if (!pathOrUri) {
            throw new HttpRouteError(
              400,
              'missing_artifact_location',
              'Provide artifactPath or artifactUri to reload an immutable artifact',
            );
          }

          const expectedDigest = extractReloadExpectedDigest(req, body);

          // Validate completely BEFORE mutating state.peerDinner.active (never touches state.multileg!)
          const loaded = loadVerifiedPeerDinnerArtifactFromDisk(
            artifactDirRealPath,
            pathOrUri,
            expectedDigest,
            artifactDirLexicalPath,
          );

          if (body.modelName && loaded.artifact.modelName !== body.modelName) {
            throw new HttpRouteError(
              409,
              'artifact_metadata_mismatch',
              `Loaded artifact modelName '${loaded.artifact.modelName}' does not match requested '${body.modelName}'`,
            );
          }
          if (body.modelVersion && loaded.artifact.modelVersion !== body.modelVersion) {
            throw new HttpRouteError(
              409,
              'artifact_metadata_mismatch',
              `Loaded artifact modelVersion '${loaded.artifact.modelVersion}' does not match requested '${body.modelVersion}'`,
            );
          }

          const loadedAt = new Date().toISOString();
          state.peerDinner.active = {
            artifact: loaded.artifact,
            artifactPath: loaded.resolvedPath,
            loadedAt,
          };
          state.peerDinner.reloadCount += 1;

          writeJson(res, 200, buildReloadResponseBody(body, loaded.artifact, loadedAt), {
            'x-mdn-active-model-digest': loaded.artifact.artifactDigest,
            'x-eigos-model-name': loaded.artifact.modelName,
            'x-eigos-model-version': loaded.artifact.modelVersion,
          });
          return;
        }

        throw new HttpRouteError(404, 'not_found', `Route not found: ${pathname}`);
      } catch (err) {
        if (err instanceof HttpRouteError) {
          writeJson(
            res,
            err.statusCode,
            {
              error: err.code,
              message: err.message,
              ...(err.details !== undefined ? { details: err.details } : {}),
            },
            err.statusCode === 413 ? { connection: 'close', ...err.extraHeaders } : err.extraHeaders,
          );
          return;
        }
        if (err instanceof InvalidInput) {
          writeJson(res, 400, { error: 'invalid_input', message: err.message });
          return;
        }
        if (err instanceof Conflict) {
          writeJson(res, 409, { error: 'conflict', message: err.message });
          return;
        }
        writeJson(res, 500, {
          error: 'internal_error',
          message: err instanceof Error ? err.message : 'Unexpected server error',
        });
      }
    })();
  });

  server.keepAliveTimeout = keepAliveTimeoutMs;
  server.headersTimeout = Math.max(keepAliveTimeoutMs + 1_000, 10_000);

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr === 'string') {
    throw new Error('Compute ML HTTP server failed to bind to a TCP address');
  }

  return {
    server,
    host: addr.address,
    port: addr.port,
    baseUrl: `http://${addr.address}:${addr.port}`,
    getActiveModel: () => {
      if (!state.multileg.active) {
        throw new Conflict(`Model '${MODEL_KEY_MULTILEG}' is not loaded`);
      }
      return state.multileg.active;
    },
    getActivePeerDinnerModel: () => state.peerDinner.active,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) rejectClose(err);
          else resolveClose();
        });
      }),
  };
}

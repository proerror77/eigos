import { randomUUID } from 'node:crypto';
import { InvalidInput, PermissionDenied } from '../../core/identity.js';
import { safeOutboundHttpRequest } from '../../runtime/network-federation.js';
import type { FreeWindow } from './types.js';

export const PEER_PUSH_TIMEOUT_MS = 5_000;
export const PEER_PUSH_MAX_BYTES = 64 * 1024;

export interface PeerA2aInquiryPayload {
  kind: 'eigos.peer.coordination_inquiry';
  version: '1';
  sessionId: string;
  title: string;
  city: string;
  durationMinutes: number;
  candidateWindows: FreeWindow[];
  hostHandle: string;
  hostDisplayName: string;
  budgetMinorMax?: number | null;
  currency: string;
  expiresAt: string;
  replyInstructions: string;
}

export interface PeerA2aPushResult {
  status: 'delivered' | 'fallback_inbox';
  httpStatus?: number;
  reason?: string;
}

/**
 * Validates a peer's A2A endpoint or JWKS URL.
 * Requires HTTPS in production; permits loopback HTTP only when `allowLoopbackHttp` is explicitly enabled.
 */
export function validatePeerEndpointUrl(
  rawUrl: string,
  allowLoopbackHttp: boolean,
  label = 'Peer A2A endpoint URL',
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new InvalidInput(`Invalid ${label}`);
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new InvalidInput(`${label} must not contain credentials or fragment`);
  }
  if (parsed.protocol !== 'https:' && !(allowLoopbackHttp && parsed.protocol === 'http:')) {
    throw new PermissionDenied(`${label} must use HTTPS`);
  }
  return parsed;
}

/** Validates optional same-origin pairing between `a2aEndpointUrl` and `a2aJwksUri`. */
export function validatePeerEndpoints(
  a2aEndpointUrl: string | null | undefined,
  a2aJwksUri: string | null | undefined,
  allowLoopbackHttp: boolean,
): void {
  if (!a2aEndpointUrl && a2aJwksUri) {
    throw new InvalidInput('a2aJwksUri requires a2aEndpointUrl');
  }
  if (!a2aEndpointUrl) return;
  const endpoint = validatePeerEndpointUrl(a2aEndpointUrl, allowLoopbackHttp, 'a2aEndpointUrl');
  if (a2aJwksUri) {
    const jwks = validatePeerEndpointUrl(a2aJwksUri, allowLoopbackHttp, 'a2aJwksUri');
    if (jwks.origin !== endpoint.origin) {
      throw new InvalidInput('a2aJwksUri must share the same origin as a2aEndpointUrl');
    }
  }
}

/**
 * Mode 2 Federated A2A Push dispatcher.
 * Uses EIGOS's DNS-pinned, SSRF-safe `safeOutboundHttpRequest` with strict 5s timeout & 64 KiB cap.
 * Never throws on unreachable/failed peers; always degrades cleanly to `fallback_inbox`.
 */
export async function dispatchPeerA2aPush(
  endpointUrl: string,
  inquiry: PeerA2aInquiryPayload,
  options: { allowLoopbackHttp: boolean; signal?: AbortSignal; timeoutMs?: number },
): Promise<PeerA2aPushResult> {
  try {
    validatePeerEndpointUrl(endpointUrl, options.allowLoopbackHttp, 'a2aEndpointUrl');
    const messageId = randomUUID();
    const reply = await safeOutboundHttpRequest(endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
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
            parts: [{ data: inquiry }],
          },
        },
      }),
      allowLoopbackHttp: options.allowLoopbackHttp,
      timeoutMs: options.timeoutMs ?? PEER_PUSH_TIMEOUT_MS,
      maxBytes: PEER_PUSH_MAX_BYTES,
      signal: options.signal,
    });
    if (reply.status >= 200 && reply.status < 300) {
      return { status: 'delivered', httpStatus: reply.status };
    }
    return {
      status: 'fallback_inbox',
      httpStatus: reply.status,
      reason: `Peer A2A endpoint returned HTTP ${reply.status}`,
    };
  } catch (error) {
    return {
      status: 'fallback_inbox',
      reason: error instanceof Error ? error.message.slice(0, 200) : 'Peer A2A push failed',
    };
  }
}

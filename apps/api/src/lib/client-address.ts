import { normalizeIP } from '@fastify/rate-limit';
import type { FastifyRequest } from 'fastify';

/**
 * The address a per-client cap counts on. An IPv6 customer holds a whole /64
 * and can send from any address in it, so the block counts as one client, the
 * way the request limiter already counts it; an IPv4 address is itself.
 */
export function clientAddress(request: FastifyRequest): string {
  return normalizeIP(request.ip);
}

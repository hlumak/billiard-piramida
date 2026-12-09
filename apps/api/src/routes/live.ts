import { isIsoDate, type IsoDate } from '@repo/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppInstance } from '../app.ts';
import { clientAddress } from '../lib/client-address.ts';
import type { AllowedOrigin } from '../lib/config.ts';

/** A single viewer rarely watches more than a couple of dates. */
const MAX_SUBSCRIPTIONS = 4;
/** Open sockets per client address (a household or a club Wi-Fi is several tabs). */
const MAX_SOCKETS_PER_IP = 20;
/** Policy violation: the close code for "too many connections from you". */
const CLOSE_POLICY_VIOLATION = 1008;
const PING_INTERVAL_MS = 30_000;

interface ClientMessage {
  type?: unknown;
  date?: unknown;
}

/** Any JSON value parses — `null`, numbers, arrays — so only a plain object counts. */
function parseClientMessage(raw: string): ClientMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? (parsed as ClientMessage)
    : null;
}

/**
 * Whether a page on `origin` may open the socket: the site itself (the host
 * the request names; the port is not compared, since the proxy in front
 * passes the name on without it) or an origin CORS already lets in. Browsers do not apply
 * CORS to a WebSocket handshake, so without this any page on the web could
 * hold sockets open from its visitors' browsers and spend their cap.
 */
export function isAllowedSocketOrigin(
  origin: string,
  hostname: string,
  allowedOrigins: AllowedOrigin[] | undefined
): boolean {
  let originHostname: string;
  try {
    originHostname = new URL(origin).hostname;
  } catch {
    return false;
  }
  if (originHostname === hostname) return true;
  return (allowedOrigins ?? []).some(allowed =>
    typeof allowed === 'string' ? allowed === origin : allowed.test(origin)
  );
}

export function liveRoutes(
  app: AppInstance,
  { allowedOrigins }: { allowedOrigins: AllowedOrigin[] | undefined }
) {
  // Each socket is held for up to an hour; without a cap one client could
  // open them until memory or file descriptors run out
  const socketsByIp = new Map<string, number>();

  // Not counted by the global request limiter: a handshake per page load would
  // spend the visitor's budget on a socket that is capped per IP right here
  // (and by nginx), and a refused handshake only feeds the client's retry loop
  const route = {
    websocket: true,
    config: { rateLimit: false },
    // Every browser names the page's origin on the handshake; a client that
    // sends none is not a browser and has no visitor to borrow
    preValidation: async (request: FastifyRequest, reply: FastifyReply) => {
      const { origin } = request.headers;
      if (
        origin !== undefined &&
        !isAllowedSocketOrigin(origin, request.hostname, allowedOrigins)
      ) {
        return reply.code(403).send({ error: 'forbidden' });
      }
      return undefined;
    }
  } as const;

  app.get('/api/ws', route, (socket, request) => {
    const ip = clientAddress(request);
    const open = socketsByIp.get(ip) ?? 0;
    if (open >= MAX_SOCKETS_PER_IP) {
      socket.close(CLOSE_POLICY_VIOLATION, 'too many connections');
      return;
    }
    socketsByIp.set(ip, open + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const left = (socketsByIp.get(ip) ?? 1) - 1;
      if (left <= 0) socketsByIp.delete(ip);
      else socketsByIp.set(ip, left);
    };

    const subscribed = new Set<IsoDate>();

    // Heartbeat: ping keeps the connection alive through nginx, and a missed pong
    // reaps a dead-but-TCP-alive peer (sleep/partition) so its subscription can't
    // leak. terminate() fires 'close', which clears the timer and drops the socket.
    let isAlive = true;
    socket.on('pong', () => {
      isAlive = true;
    });
    const ping = setInterval(() => {
      if (!isAlive) {
        socket.terminate();
        return;
      }
      isAlive = false;
      socket.ping();
    }, PING_INTERVAL_MS);

    socket.on('message', (raw: unknown) => {
      // ws emits 'message' outside any try/catch of ours: a throw here is an
      // uncaughtException that takes the whole process down, so nothing a
      // client sends may escape this handler.
      try {
        const message = parseClientMessage(String(raw));
        if (message === null) return;
        const { type, date } = message;
        if (typeof date !== 'string' || !isIsoDate(date)) return;

        if (type === 'subscribe' && subscribed.size < MAX_SUBSCRIPTIONS) {
          subscribed.add(date);
          app.availabilityHub.subscribe(date, socket);
        } else if (type === 'unsubscribe') {
          subscribed.delete(date);
          app.availabilityHub.unsubscribe(date, socket);
        }
      } catch (err) {
        request.log.warn({ err }, 'dropping websocket client after a bad message');
        socket.terminate();
      }
    });

    socket.on('close', () => {
      clearInterval(ping);
      app.availabilityHub.drop(socket);
      release();
    });

    socket.on('error', (error: Error) => {
      request.log.warn({ err: error }, 'websocket error');
      clearInterval(ping);
      app.availabilityHub.drop(socket);
    });
  });
}

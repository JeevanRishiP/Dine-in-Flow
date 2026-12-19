/**
 * SSE Controller — Server-Sent Events for customer order tracking.
 *
 * Protected by GuestSession / Customer JWT + tenant/session ownership verification.
 * Uses reply.hijack() for proper Fastify stream lifecycle, supports Last-Event-ID replay,
 * and cleans up connection maps deterministically on disconnect.
 *
 * Reference: ARCH §10 (SSE for customers), D8
 */

import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Req,
  Res,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { Permission, ErrorCode } from '@dineflow/contracts';
import {
  Require,
  CurrentUser,
  type CustomerJwtPayload,
  type GuestSessionJwtPayload,
} from '../../common/decorators/auth.decorators.js';
import { domainError } from '../../common/errors/domain-error.js';
import {
  assertCustomerAccessScope,
  toCustomerAccessScope,
} from '../../common/utils/ownership.utils.js';
import { withTenantContextRaw } from '../../db/client.js';
import { RealtimeService } from './realtime.service.js';
import { Subject } from 'rxjs';

const HEARTBEAT_INTERVAL_MS = 25_000;
const MAX_SSE_CONNECTIONS_PER_ORDER = 3;
const MAX_SSE_CONNECTIONS_PER_SESSION = 3;

const connectionCount = new Map<string, number>();
const sessionConnectionCount = new Map<string, number>();

@Controller()
export class SseController {
  private readonly logger = new Logger(SseController.name);

  constructor(private readonly realtimeService: RealtimeService) {}

  @Get('customer/session/:orgId/:sessionId/events')
  @Require(Permission.GUEST_SESSION)
  async sessionEvents(
    @CurrentUser() user: GuestSessionJwtPayload | CustomerJwtPayload,
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    if (user.org !== orgId) {
      throw domainError(ErrorCode.FORBIDDEN, 'Access denied for this tenant.', 403);
    }

    const scope = toCustomerAccessScope(user);
    const callerCustomerId = scope.customerId ?? null;
    const callerTempCustomerId = scope.tempCustomerId ?? null;

    await withTenantContextRaw(orgId, async (db) => {
      const { rows } = await db.query<{
        id: string;
        customer_id: string | null;
        temp_customer_id: string | null;
        table_sharing_mode: string | null;
        is_participant: boolean;
      }>(
        `SELECT ts.id,
                ts.customer_id,
                ts.temp_customer_id,
                ou.table_sharing_mode,
                EXISTS (
                  SELECT 1 FROM table_session_participants tsp
                  WHERE tsp.org_id = ts.org_id
                    AND tsp.table_session_id = ts.id
                    AND tsp.status = 'ACTIVE'
                    AND (
                      ($3::uuid IS NOT NULL AND (tsp.customer_id = $3::uuid OR tsp.diner_key = 'customer:' || $3::text))
                      OR ($4::uuid IS NOT NULL AND (tsp.temp_customer_id = $4::uuid OR tsp.diner_key = 'temp:' || $4::text))
                    )
                ) AS is_participant
         FROM table_sessions ts
         LEFT JOIN outlets ou ON ou.id = ts.outlet_id AND ou.org_id = ts.org_id
         WHERE ts.id = $1::uuid AND ts.org_id = $2::uuid`,
        [sessionId, orgId, callerCustomerId, callerTempCustomerId],
      );
      if (!rows[0]) {
        throw domainError(ErrorCode.NOT_FOUND, 'Table session not found.', 404);
      }
      if (!rows[0].is_participant) {
        assertCustomerAccessScope(scope, {
          session_id: rows[0].id,
          session_customer_id: rows[0].customer_id,
          session_temp_customer_id: rows[0].temp_customer_id,
          table_sharing_mode: rows[0].table_sharing_mode,
          is_session_check: true,
        });
      }
    });

    await openFilteredSseStream({
      realtimeService: this.realtimeService,
      logger: this.logger,
      orgId,
      targetKey: sessionId,
      counterMap: sessionConnectionCount,
      maxConnections: MAX_SSE_CONNECTIONS_PER_SESSION,
      limitErrorMessage: 'Too many connections for this session.',
      replayMessages: [],
      matchesTarget: (msg) => {
        const pSessionId =
          msg.payload && typeof msg.payload === 'object'
            ? ((msg.payload['sessionId'] ?? msg.payload['session_id']) as string | undefined)
            : undefined;
        return msg.aggregateId === sessionId || pSessionId === sessionId;
      },
      req,
      reply,
    });
  }

  @Get('customer/orders/:orgId/:orderId/events')
  @Require(Permission.GUEST_SESSION)
  async orderEvents(
    @CurrentUser() user: GuestSessionJwtPayload | CustomerJwtPayload,
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    if (user.org !== orgId) {
      throw domainError(ErrorCode.FORBIDDEN, 'Access denied for this tenant.', 403);
    }

    const scope = toCustomerAccessScope(user);
    const lastEventIdHeader = req.headers['last-event-id'];
    const lastEventId =
      typeof lastEventIdHeader === 'string' && /^[0-9a-f-]{36}$/i.test(lastEventIdHeader)
        ? lastEventIdHeader
        : undefined;

    const replayMessages = await withTenantContextRaw(orgId, async (db) => {
      const { rows } = await db.query<{
        id: string;
        session_id: string | null;
        customer_id: string | null;
        session_customer_id: string | null;
        temp_customer_id: string | null;
        session_temp_customer_id: string | null;
        table_sharing_mode: string | null;
      }>(
        `SELECT o.id, o.session_id, o.customer_id, ts.customer_id AS session_customer_id,
                o.temp_customer_id, ts.temp_customer_id AS session_temp_customer_id,
                ou.table_sharing_mode
         FROM orders o
         LEFT JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         WHERE o.id = $1 AND o.org_id = $2`,
        [orderId, orgId],
      );
      if (!rows[0]) {
        throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);
      }
      assertCustomerAccessScope(scope, rows[0]);

      if (!lastEventId) return [];

      const { rows: replay } = await db.query<{
        id: string;
        org_id: string;
        aggregate: string;
        aggregate_id: string;
        event_type: string;
        payload: unknown;
        created_at: Date;
      }>(
        `SELECT id, org_id, aggregate, aggregate_id, event_type, payload, created_at
         FROM outbox_events
         WHERE org_id = $1
           AND (
             aggregate_id = $2
             OR payload->>'orderId' = $2
             OR payload->>'order_id' = $2
           )
           AND created_at > COALESCE(
             (SELECT created_at FROM outbox_events WHERE id = $3 AND org_id = $1 LIMIT 1),
             '-infinity'::timestamptz
           )
         ORDER BY created_at ASC
         LIMIT 50`,
        [orgId, orderId, lastEventId],
      );
      return replay;
    });

    await openFilteredSseStream({
      realtimeService: this.realtimeService,
      logger: this.logger,
      orgId,
      targetKey: orderId,
      counterMap: connectionCount,
      maxConnections: MAX_SSE_CONNECTIONS_PER_ORDER,
      limitErrorMessage: 'Too many connections for this order.',
      replayMessages,
      matchesTarget: (msg) => {
        const payloadOrderId =
          msg.payload && typeof msg.payload === 'object'
            ? ((msg.payload['orderId'] ?? msg.payload['order_id']) as string | undefined)
            : undefined;
        return msg.aggregateId === orderId || payloadOrderId === orderId;
      },
      req,
      reply,
    });
  }
}

async function openFilteredSseStream(opts: {
  realtimeService: RealtimeService;
  logger: Logger;
  orgId: string;
  targetKey: string;
  counterMap: Map<string, number>;
  maxConnections: number;
  limitErrorMessage: string;
  replayMessages: Array<{
    id: string;
    org_id: string;
    aggregate: string;
    aggregate_id: string;
    event_type: string;
    payload: unknown;
    created_at: Date;
  }>;
  matchesTarget: (msg: { aggregateId?: string; id?: string; payload?: Record<string, unknown> }) => boolean;
  req: FastifyRequest;
  reply: FastifyReply;
}): Promise<void> {
  const {
    realtimeService,
    logger,
    orgId,
    targetKey,
    counterMap,
    maxConnections,
    limitErrorMessage,
    replayMessages,
    matchesTarget,
    req,
    reply,
  } = opts;

  const count = counterMap.get(targetKey) ?? 0;
  if (count >= maxConnections) {
    await reply.status(HttpStatus.TOO_MANY_REQUESTS).send({
      error: limitErrorMessage,
    });
    return;
  }
  counterMap.set(targetKey, count + 1);

  reply.hijack();
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  for (const ev of replayMessages) {
    const data = JSON.stringify({
      id: ev.id,
      org_id: ev.org_id,
      aggregate: ev.aggregate,
      aggregateId: ev.aggregate_id,
      eventType: ev.event_type,
      payload: ev.payload,
      ts: new Date(ev.created_at).toISOString(),
    });
    if (!reply.raw.writableEnded) {
      reply.raw.write(`id: ${ev.id}\ndata: ${data}\n\n`);
    }
  }

  const subject = new Subject<{ data: string; id?: string }>();
  const deregister = realtimeService.registerSseSubject(orgId, subject);

  const heartbeat = setInterval(() => {
    if (!reply.raw.writableEnded) {
      reply.raw.write(': heartbeat\n\n');
    }
  }, HEARTBEAT_INTERVAL_MS);

  const subscription = subject.subscribe({
    next: ({ data, id }) => {
      if (!reply.raw.writableEnded) {
        try {
          const msg = JSON.parse(data) as {
            aggregateId?: string;
            id?: string;
            payload?: Record<string, unknown>;
          };
          if (!matchesTarget(msg)) return;
          const eventId = id ?? msg.id;
          if (eventId) {
            reply.raw.write(`id: ${eventId}\ndata: ${data}\n\n`);
          } else {
            reply.raw.write(`data: ${data}\n\n`);
          }
        } catch {
          return;
        }
      }
    },
    error: (err: unknown) => {
      logger.error('SSE subject error', err);
    },
  });

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeat);
    subscription.unsubscribe();
    deregister();
    const next = Math.max(0, (counterMap.get(targetKey) ?? 1) - 1);
    if (next === 0) {
      counterMap.delete(targetKey);
    } else {
      counterMap.set(targetKey, next);
    }
    logger.debug(`SSE connection closed for target ${targetKey}`);
  };

  req.raw.on('close', cleanup);
  req.raw.on('error', cleanup);
}

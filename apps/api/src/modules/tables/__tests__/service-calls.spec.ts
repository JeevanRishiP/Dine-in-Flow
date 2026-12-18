import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { ZodValidationPipe } from 'nestjs-zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import { ErrorCode, Permission } from '@dineflow/contracts';
import * as dbClient from '../../../db/client.js';
import { PERMISSION_KEY, PUBLIC_KEY } from '../../../common/decorators/auth.decorators.js';
import { AllExceptionsFilter } from '../../../common/filters/all-exceptions.filter.js';
import { ServiceCallsService } from '../service-calls.service.js';
import {
  ConsoleServiceCallsController,
  ConsoleTableServiceCallsController,
  CustomerServiceCallsController,
  CustomerTableServiceCallsController,
} from '../service-calls.controller.js';
import { CustomerSessionController } from '../tables.controller.js';
import { TablesService } from '../tables.service.js';
import { CreateServiceCallSchema } from '../service-calls.dto.js';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const OUTLET_A = '33333333-3333-4333-8333-333333333333';
const OUTLET_B = '44444444-4444-4444-8444-444444444444';
const TABLE_A = '55555555-5555-4555-8555-555555555555';
const SESSION_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SESSION_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TEMP_A = '99999999-9999-4999-8999-999999999999';
const CALL_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const STAFF_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

describe('ServiceCallsService & Controllers (Call Waiter)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('enforces @Require permissions on every customer & console service-call handler', () => {
    const custProto = CustomerServiceCallsController.prototype as unknown as Record<string, object>;
    expect(Reflect.getMetadata(PUBLIC_KEY, custProto['createServiceCall'])).toBeUndefined();
    expect(Reflect.getMetadata(PERMISSION_KEY, custProto['createServiceCall'])).toBe(Permission.GUEST_SESSION);

    const custTableProto = CustomerTableServiceCallsController.prototype as unknown as Record<string, object>;
    expect(Reflect.getMetadata(PUBLIC_KEY, custTableProto['listCustomerServiceCalls'])).toBeUndefined();
    expect(Reflect.getMetadata(PERMISSION_KEY, custTableProto['listCustomerServiceCalls'])).toBe(
      Permission.GUEST_SESSION,
    );
    expect(Reflect.getMetadata(PUBLIC_KEY, custTableProto['cancelServiceCall'])).toBeUndefined();
    expect(Reflect.getMetadata(PERMISSION_KEY, custTableProto['cancelServiceCall'])).toBe(
      Permission.GUEST_SESSION,
    );
    expect(Reflect.getMetadata(PUBLIC_KEY, custTableProto['recallServiceCall'])).toBeUndefined();
    expect(Reflect.getMetadata(PERMISSION_KEY, custTableProto['recallServiceCall'])).toBe(
      Permission.GUEST_SESSION,
    );

    const consoleProto = ConsoleServiceCallsController.prototype as unknown as Record<string, object>;
    expect(Reflect.getMetadata(PUBLIC_KEY, consoleProto['listServiceCalls'])).toBeUndefined();
    expect(Reflect.getMetadata(PERMISSION_KEY, consoleProto['listServiceCalls'])).toBe(Permission.TABLE_READ);
    expect(Reflect.getMetadata(PERMISSION_KEY, consoleProto['acknowledgeServiceCall'])).toBe(
      Permission.TABLE_FLOOR_OPS,
    );
    expect(Reflect.getMetadata(PERMISSION_KEY, consoleProto['patchAcknowledgeServiceCall'])).toBe(
      Permission.TABLE_FLOOR_OPS,
    );
    expect(Reflect.getMetadata(PERMISSION_KEY, consoleProto['unclaimServiceCall'])).toBe(
      Permission.TABLE_FLOOR_OPS,
    );
    expect(Reflect.getMetadata(PERMISSION_KEY, consoleProto['resolveServiceCall'])).toBe(
      Permission.TABLE_FLOOR_OPS,
    );

    const consoleTablesProto = ConsoleTableServiceCallsController.prototype as unknown as Record<
      string,
      object
    >;
    expect(Reflect.getMetadata(PERMISSION_KEY, consoleTablesProto['acknowledgeServiceCall'])).toBe(
      Permission.TABLE_FLOOR_OPS,
    );
    expect(
      Reflect.getMetadata(PERMISSION_KEY, consoleTablesProto['patchAcknowledgeServiceCall']),
    ).toBe(Permission.TABLE_FLOOR_OPS);
    expect(Reflect.getMetadata(PERMISSION_KEY, consoleTablesProto['unclaimServiceCall'])).toBe(
      Permission.TABLE_FLOOR_OPS,
    );
    expect(Reflect.getMetadata(PERMISSION_KEY, consoleTablesProto['resolveServiceCall'])).toBe(
      Permission.TABLE_FLOOR_OPS,
    );
  });

  it('validates CreateServiceCallSchema strictly with pgUuid and requires options or custom message', () => {
    expect(
      CreateServiceCallSchema.safeParse({
        session_id: 'not-a-uuid',
        reasons: ['Water'],
      }).success,
    ).toBe(false);

    expect(
      CreateServiceCallSchema.safeParse({
        session_id: SESSION_A,
      }).success,
    ).toBe(false);

    expect(
      CreateServiceCallSchema.safeParse({
        session_id: SESSION_A,
        reasons: ['Water', 'Cutlery / Plates'],
        message: 'Extra cold glasses please',
      }).success,
    ).toBe(true);

    expect(
      CreateServiceCallSchema.safeParse({
        session_id: SESSION_A,
        message: 'Could someone clean spilled chai?',
      }).success,
    ).toBe(true);
  });

  it('creates a service call with multi-select reasons & custom message and writes outlet-scoped outbox_events in same TX', async () => {
    const queryMock = vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('FROM table_sessions ts')) {
        return {
          rows: [
            {
              session_id: SESSION_A,
              org_id: ORG_A,
              outlet_id: OUTLET_A,
              table_id: TABLE_A,
              status: 'OPEN',
              customer_id: null,
              temp_customer_id: TEMP_A,
              table_number: 'T01',
              section: 'Patio',
            },
          ],
        };
      }
      if (sql.includes('FROM table_session_participants')) {
        return { rows: [{ display_label: 'Guest 1' }] };
      }
      if (sql.includes('INSERT INTO service_calls')) {
        return {
          rows: [
            {
              id: CALL_A,
              org_id: ORG_A,
              outlet_id: OUTLET_A,
              table_id: TABLE_A,
              session_id: SESSION_A,
              table_number: 'T01',
              section: 'Patio',
              customer_id: null,
              temp_customer_id: TEMP_A,
              diner_label: 'Guest 1',
              reasons: ['Water', 'Cutlery / Plates'],
              reason: 'Water, Cutlery / Plates',
              message: 'Please bring warm water too',
              status: 'PENDING',
              acknowledged_by_staff_id: null,
              acknowledged_at: null,
              resolved_by_staff_id: null,
              resolved_at: null,
              created_at: '2026-12-06T12:00:00.000Z',
              updated_at: '2026-12-06T12:00:00.000Z',
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
      async <T>(_org: string, fn: (c: PoolClient) => Promise<T>) =>
        fn({ query: queryMock } as unknown as PoolClient),
    );

    const service = new ServiceCallsService();
    const res = await service.createServiceCall(
      ORG_A,
      {
        session_id: SESSION_A,
        reasons: ['Water', 'Cutlery / Plates'],
        message: 'Please bring warm water too',
      },
      TEMP_A,
      { sessionId: SESSION_A, tempCustomerId: TEMP_A },
    );

    expect(res.id).toBe(CALL_A);
    expect(res.tableNumber).toBe('T01');
    expect(res.outletId).toBe(OUTLET_A);
    expect(res.reasons).toEqual(['Water', 'Cutlery / Plates']);
    expect(res.message).toBe('Please bring warm water too');
    expect(res.status).toBe('PENDING');

    const outboxCall = queryMock.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes('INSERT INTO outbox_events'),
    );
    expect(outboxCall).toBeDefined();
    expect(outboxCall?.[1]?.[2]).toBe('service_call.created');
    const payload = JSON.parse(String(outboxCall?.[1]?.[3]));
    expect(payload.outletId).toBe(OUTLET_A);
    expect(payload.outlet_id).toBe(OUTLET_A);
    expect(payload.tableId).toBe(TABLE_A);
    expect(payload.tableNumber).toBe('T01');
    expect(payload.reason).toBe('Water, Cutlery / Plates');
    expect(payload.message).toBe('Please bring warm water too');
  });

  it('rejects cross-session service calls with 403 FORBIDDEN', async () => {
    const queryMock = vi.fn().mockResolvedValueOnce({
      rows: [
        {
          session_id: SESSION_A,
          org_id: ORG_A,
          outlet_id: OUTLET_A,
          table_id: TABLE_A,
          status: 'OPEN',
          customer_id: null,
          temp_customer_id: TEMP_A,
          table_number: 'T01',
          section: 'Main',
        },
      ],
    });
    vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
      async <T>(_org: string, fn: (c: PoolClient) => Promise<T>) =>
        fn({ query: queryMock } as unknown as PoolClient),
    );

    const service = new ServiceCallsService();
    await expect(
      service.createServiceCall(
        ORG_A,
        { session_id: SESSION_A, reasons: ['Water'] },
        SESSION_B,
        { sessionId: SESSION_B, tempCustomerId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' },
      ),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });
  });

  it('acknowledges and resolves calls while enforcing outlet scope', async () => {
    const queryMock = vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              id: CALL_A,
              org_id: ORG_A,
              outlet_id: OUTLET_A,
              table_id: TABLE_A,
              session_id: SESSION_A,
              table_number: 'T01',
              section: 'Main',
              customer_id: null,
              temp_customer_id: TEMP_A,
              diner_label: 'Guest 1',
              reasons: ['Water'],
              reason: 'Water',
              message: null,
              status: 'PENDING',
              acknowledged_by_staff_id: null,
              acknowledged_at: null,
              resolved_by_staff_id: null,
              resolved_at: null,
              created_at: '2026-12-06T12:00:00.000Z',
              updated_at: '2026-12-06T12:00:00.000Z',
            },
          ],
        };
      }
      if (sql.includes('UPDATE service_calls')) {
        const nextStatus = sql.includes("status = 'RESOLVED'") ? 'RESOLVED' : 'ACKNOWLEDGED';
        return {
          rows: [
            {
              id: CALL_A,
              org_id: ORG_A,
              outlet_id: OUTLET_A,
              table_id: TABLE_A,
              session_id: SESSION_A,
              table_number: 'T01',
              section: 'Main',
              customer_id: null,
              temp_customer_id: TEMP_A,
              diner_label: 'Guest 1',
              reasons: ['Water'],
              reason: 'Water',
              message: null,
              status: nextStatus,
              acknowledged_by_staff_id: STAFF_A,
              acknowledged_at: '2026-12-06T12:01:00.000Z',
              resolved_by_staff_id: nextStatus === 'RESOLVED' ? STAFF_A : null,
              resolved_at: nextStatus === 'RESOLVED' ? '2026-12-06T12:02:00.000Z' : null,
              created_at: '2026-12-06T12:00:00.000Z',
              updated_at: '2026-12-06T12:02:00.000Z',
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
      async <T>(_org: string, fn: (c: PoolClient) => Promise<T>) =>
        fn({ query: queryMock } as unknown as PoolClient),
    );

    const service = new ServiceCallsService();
    await expect(
      service.acknowledgeServiceCall(ORG_A, CALL_A, STAFF_A, OUTLET_B),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    const acked = await service.acknowledgeServiceCall(ORG_A, CALL_A, STAFF_A, OUTLET_A);
    expect(acked.status).toBe('ACKNOWLEDGED');

    const resolved = await service.resolveServiceCall(ORG_A, CALL_A, STAFF_A, OUTLET_A);
    expect(resolved.status).toBe('RESOLVED');
  });

  it('serves POST /v1/customer/session/service-call and /v1/console/service-calls over Fastify + ZodValidationPipe without route collision or HTTP 500', async () => {
    const queryMock = vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('FROM table_sessions ts')) {
        return {
          rows: [
            {
              session_id: SESSION_A,
              org_id: ORG_A,
              outlet_id: OUTLET_A,
              table_id: TABLE_A,
              status: 'OPEN',
              customer_id: null,
              temp_customer_id: TEMP_A,
              table_number: 'T01',
              section: 'Ground Floor Indoor',
            },
          ],
        };
      }
      if (sql.includes('FROM table_session_participants')) {
        return { rows: [{ display_label: 'Guest 1' }] };
      }
      if (sql.includes('INSERT INTO service_calls')) {
        return {
          rows: [
            {
              id: CALL_A,
              org_id: ORG_A,
              outlet_id: OUTLET_A,
              table_id: TABLE_A,
              session_id: SESSION_A,
              table_number: 'T01',
              section: 'Ground Floor Indoor',
              customer_id: null,
              temp_customer_id: TEMP_A,
              diner_label: 'Guest 1',
              reasons: ['Cutlery / Plates'],
              reason: 'Cutlery / Plates',
              message: null,
              status: 'PENDING',
              acknowledged_by_staff_id: null,
              acknowledged_at: null,
              resolved_by_staff_id: null,
              resolved_at: null,
              created_at: '2026-12-06T12:45:00.000Z',
              updated_at: '2026-12-06T12:45:00.000Z',
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
      async <T>(_org: string, fn: (c: PoolClient) => Promise<T>) =>
        fn({ query: queryMock } as unknown as PoolClient),
    );

    const moduleRef = await Test.createTestingModule({
      controllers: [
        CustomerSessionController,
        CustomerServiceCallsController,
        ConsoleServiceCallsController,
      ],
      providers: [
        ServiceCallsService,
        { provide: TablesService, useValue: {} },
      ],
    }).compile();

    const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useGlobalPipes(new ZodValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    app.setGlobalPrefix('v1');
    const fastify = app.getHttpAdapter().getInstance();
    // Simulate RbacGuard injecting verified guest_session payload and /api/v1 rewrite
    fastify.addHook('preHandler', async (req: unknown) => {
      const r = req as { url: string; user?: Record<string, unknown> };
      r.user = {
        sub: SESSION_A,
        org: ORG_A,
        outlet: OUTLET_A,
        table: TABLE_A,
        sessionId: SESSION_A,
        tempCustomerId: TEMP_A,
        type: 'guest_session',
      };
    });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    try {
      const createRes = await app.inject({
        method: 'POST',
        url: '/v1/customer/session/service-call',
        payload: {
          session_id: SESSION_A,
          table_id: TABLE_A,
          reasons: ['Cutlery / Plates'],
          reason: 'Cutlery / Plates',
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json();
      expect(created.id).toBe(CALL_A);
      expect(created.tableNumber).toBe('T01');
      expect(created.reason).toBe('Cutlery / Plates');

      const invalidRes = await app.inject({
        method: 'POST',
        url: '/v1/customer/session/service-call',
        payload: {
          session_id: SESSION_A,
        },
      });
      expect(invalidRes.statusCode).toBe(422);
    } finally {
      await app.close();
    }
  });

  it('lists caller session calls, cancels active call with outbox event, and rejects communal stranger cancel with 403', async () => {
    const OTHER_TEMP = '77777777-7777-4777-8777-777777777777';
    let currentCallStatus = 'PENDING';
    const queryMock = vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('FROM service_calls sc') && sql.includes('ORDER BY sc.created_at DESC')) {
        return {
          rows: [
            {
              id: CALL_A,
              org_id: ORG_A,
              outlet_id: OUTLET_A,
              table_id: TABLE_A,
              session_id: SESSION_A,
              table_number: 'T01',
              section: 'Main',
              customer_id: null,
              temp_customer_id: TEMP_A,
              diner_label: 'Guest 1',
              reasons: ['Water'],
              reason: 'Water',
              message: null,
              status: currentCallStatus,
              acknowledged_by_staff_id: null,
              acknowledged_at: null,
              resolved_by_staff_id: null,
              resolved_at: null,
              cancelled_at: currentCallStatus === 'CANCELLED' ? '2026-12-06T12:05:00.000Z' : null,
              created_at: '2026-12-06T12:00:00.000Z',
              updated_at: '2026-12-06T12:00:00.000Z',
            },
          ],
        };
      }
      if (sql.includes('FROM service_calls sc') && sql.includes('FOR UPDATE OF sc')) {
        return {
          rows: [
            {
              id: CALL_A,
              org_id: ORG_A,
              outlet_id: OUTLET_A,
              table_id: TABLE_A,
              session_id: SESSION_A,
              table_number: 'T01',
              section: 'Main',
              customer_id: null,
              temp_customer_id: TEMP_A,
              diner_label: 'Guest 1',
              reasons: ['Water'],
              reason: 'Water',
              message: null,
              status: currentCallStatus,
              acknowledged_by_staff_id: null,
              acknowledged_at: null,
              resolved_by_staff_id: null,
              resolved_at: null,
              cancelled_at: currentCallStatus === 'CANCELLED' ? '2026-12-06T12:05:00.000Z' : null,
              created_at: '2026-12-06T12:00:00.000Z',
              updated_at: '2026-12-06T12:00:00.000Z',
              session_customer_id: null,
              session_temp_customer_id: TEMP_A,
              session_status: 'OPEN',
              table_sharing_mode: 'SHARED_COMMUNAL',
            },
          ],
        };
      }
      if (sql.includes("SET status = 'CANCELLED'")) {
        currentCallStatus = 'CANCELLED';
        return {
          rows: [
            {
              id: CALL_A,
              org_id: ORG_A,
              outlet_id: OUTLET_A,
              table_id: TABLE_A,
              session_id: SESSION_A,
              table_number: 'T01',
              section: 'Main',
              customer_id: null,
              temp_customer_id: TEMP_A,
              diner_label: 'Guest 1',
              reasons: ['Water'],
              reason: 'Water',
              message: null,
              status: 'CANCELLED',
              acknowledged_by_staff_id: null,
              acknowledged_at: null,
              resolved_by_staff_id: null,
              resolved_at: null,
              cancelled_at: '2026-12-06T12:05:00.000Z',
              created_at: '2026-12-06T12:00:00.000Z',
              updated_at: '2026-12-06T12:05:00.000Z',
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
      async <T>(_org: string, fn: (c: PoolClient) => Promise<T>) =>
        fn({ query: queryMock } as unknown as PoolClient),
    );

    const moduleRef = await Test.createTestingModule({
      controllers: [CustomerTableServiceCallsController],
      providers: [ServiceCallsService],
    }).compile();

    const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useGlobalPipes(new ZodValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    app.setGlobalPrefix('v1');
    const fastify = app.getHttpAdapter().getInstance();
    let activeTempId = TEMP_A;
    fastify.addHook('preHandler', async (req: unknown) => {
      const r = req as { user?: Record<string, unknown> };
      r.user = {
        sub: SESSION_A,
        org: ORG_A,
        outlet: OUTLET_A,
        table: TABLE_A,
        sessionId: SESSION_A,
        tempCustomerId: activeTempId,
        type: 'guest_session',
      };
    });
    await app.init();
    await fastify.ready();

    try {
      const listRes = await app.inject({
        method: 'GET',
        url: '/v1/customer/tables/service-calls',
      });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json()).toHaveLength(1);
      expect(listRes.json()[0].status).toBe('PENDING');

      // Non-UUID callId rejected by ParseUUIDPipe
      const badUuidRes = await app.inject({
        method: 'POST',
        url: '/v1/customer/tables/service-calls/not-a-uuid/cancel',
      });
      expect(badUuidRes.statusCode).toBe(400);

      // Stranger on same shared/communal table session MUST receive 403 FORBIDDEN
      activeTempId = OTHER_TEMP;
      const strangerCancelRes = await app.inject({
        method: 'POST',
        url: `/v1/customer/tables/service-calls/${CALL_A}/cancel`,
      });
      expect(strangerCancelRes.statusCode).toBe(403);

      // Owner cancels call cleanly -> CANCELLED + outbox event
      activeTempId = TEMP_A;
      const cancelRes = await app.inject({
        method: 'POST',
        url: `/v1/customer/tables/service-calls/${CALL_A}/cancel`,
      });
      expect(cancelRes.statusCode).toBe(200);
      expect(cancelRes.json().status).toBe('CANCELLED');
      expect(cancelRes.json().cancelledAt).toBeTruthy();

      const outboxCancel = queryMock.mock.calls.find(
        (c) =>
          typeof c[0] === 'string' &&
          c[0].includes('INSERT INTO outbox_events') &&
          c[1]?.[2] === 'service_call.cancelled',
      );
      expect(outboxCancel).toBeDefined();

      // Re-cancelling already-cancelled call -> 409 CONFLICT
      const duplicateCancelRes = await app.inject({
        method: 'POST',
        url: `/v1/customer/tables/service-calls/${CALL_A}/cancel`,
      });
      expect(duplicateCancelRes.statusCode).toBe(409);
    } finally {
      await app.close();
    }
  });

  it('rejects duplicate staff acknowledge with 409 ALREADY_ACKNOWLEDGED, supports unclaim, and enforces 10-min recall cooldown', async () => {
    const STAFF_B = '88888888-8888-4888-8888-888888888888';
    const OTHER_TEMP = '77777777-7777-4777-8777-777777777777';
    let callStatus: 'PENDING' | 'ACKNOWLEDGED' = 'PENDING';
    let claimedBy: string | null = null;
    let claimedName: string | null = null;
    let elapsedSeconds = 120;
    let recallCount = 0;

    const queryMock = vi.fn().mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM service_calls') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              id: CALL_A,
              org_id: ORG_A,
              outlet_id: OUTLET_A,
              table_id: TABLE_A,
              session_id: SESSION_A,
              table_number: 'T01',
              section: 'Main',
              customer_id: null,
              temp_customer_id: TEMP_A,
              diner_label: 'Guest 1',
              reasons: ['WATER', 'NAPKINS'],
              reason: 'WATER',
              message: 'Warm water',
              status: callStatus,
              acknowledged_by_staff_id: claimedBy,
              acknowledged_by_name: claimedName,
              acknowledged_at: claimedBy ? '2026-12-06T12:01:00.000Z' : null,
              recall_count: recallCount,
              recalled_at: recallCount > 0 ? '2026-12-06T12:10:00.000Z' : null,
              resolved_by_staff_id: null,
              resolved_at: null,
              session_customer_id: null,
              session_temp_customer_id: TEMP_A,
              session_status: 'OPEN',
              table_sharing_mode: 'SHARED_COMMUNAL',
              elapsed_seconds: elapsedSeconds,
              created_at: '2026-12-06T12:00:00.000Z',
              updated_at: '2026-12-06T12:00:00.000Z',
            },
          ],
        };
      }
      if (sql.includes('FROM staff_users')) {
        return { rows: [{ display_name: 'Captain Aarav' }] };
      }
      if (sql.includes('UPDATE service_calls') && sql.includes("status = 'ACKNOWLEDGED'")) {
        callStatus = 'ACKNOWLEDGED';
        claimedBy = String(params?.[0] ?? STAFF_A);
        claimedName = String(params?.[1] ?? 'Captain Aarav');
        return {
          rows: [
            {
              id: CALL_A,
              org_id: ORG_A,
              outlet_id: OUTLET_A,
              table_id: TABLE_A,
              session_id: SESSION_A,
              table_number: 'T01',
              section: 'Main',
              customer_id: null,
              temp_customer_id: TEMP_A,
              diner_label: 'Guest 1',
              reasons: ['WATER', 'NAPKINS'],
              reason: 'WATER',
              message: 'Warm water',
              status: 'ACKNOWLEDGED',
              acknowledged_by_staff_id: claimedBy,
              acknowledged_by_name: claimedName,
              acknowledged_at: '2026-12-06T12:01:00.000Z',
              recall_count: recallCount,
              recalled_at: null,
              resolved_by_staff_id: null,
              resolved_at: null,
              created_at: '2026-12-06T12:00:00.000Z',
              updated_at: '2026-12-06T12:01:00.000Z',
            },
          ],
        };
      }
      if (sql.includes('UPDATE service_calls') && sql.includes('acknowledged_by_name = NULL')) {
        callStatus = 'PENDING';
        claimedBy = null;
        claimedName = null;
        return {
          rows: [
            {
              id: CALL_A,
              org_id: ORG_A,
              outlet_id: OUTLET_A,
              table_id: TABLE_A,
              session_id: SESSION_A,
              table_number: 'T01',
              section: 'Main',
              customer_id: null,
              temp_customer_id: TEMP_A,
              diner_label: 'Guest 1',
              reasons: ['WATER', 'NAPKINS'],
              reason: 'WATER',
              message: 'Warm water',
              status: 'PENDING',
              acknowledged_by_staff_id: null,
              acknowledged_by_name: null,
              acknowledged_at: null,
              recall_count: recallCount,
              recalled_at: null,
              resolved_by_staff_id: null,
              resolved_at: null,
              created_at: '2026-12-06T12:00:00.000Z',
              updated_at: '2026-12-06T12:02:00.000Z',
            },
          ],
        };
      }
      if (sql.includes('UPDATE service_calls') && sql.includes('recall_count = recall_count + 1')) {
        callStatus = 'PENDING';
        claimedBy = null;
        recallCount += 1;
        return {
          rows: [
            {
              id: CALL_A,
              org_id: ORG_A,
              outlet_id: OUTLET_A,
              table_id: TABLE_A,
              session_id: SESSION_A,
              table_number: 'T01',
              section: 'Main',
              customer_id: null,
              temp_customer_id: TEMP_A,
              diner_label: 'Guest 1',
              reasons: ['WATER', 'NAPKINS'],
              reason: 'WATER',
              message: 'Warm water',
              status: 'PENDING',
              acknowledged_by_staff_id: null,
              acknowledged_by_name: 'Captain Aarav',
              acknowledged_at: '2026-12-06T12:01:00.000Z',
              recall_count: recallCount,
              recalled_at: '2026-12-06T12:11:00.000Z',
              resolved_by_staff_id: null,
              resolved_at: null,
              created_at: '2026-12-06T12:00:00.000Z',
              updated_at: '2026-12-06T12:11:00.000Z',
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
      async <T>(_org: string, fn: (c: PoolClient) => Promise<T>) =>
        fn({ query: queryMock } as unknown as PoolClient),
    );

    const service = new ServiceCallsService();
    const acked = await service.acknowledgeServiceCall(ORG_A, CALL_A, STAFF_A, OUTLET_A);
    expect(acked.acknowledgedByStaffId).toBe(STAFF_A);
    expect(acked.acknowledgedByName).toBe('Captain Aarav');

    await expect(
      service.acknowledgeServiceCall(ORG_A, CALL_A, STAFF_B, OUTLET_A),
    ).rejects.toMatchObject({
      status: 409,
      code: ErrorCode.ALREADY_ACKNOWLEDGED,
      details: { acknowledgedByStaffId: STAFF_A, acknowledgedByName: 'Captain Aarav' },
    });

    await expect(
      service.unclaimServiceCall(ORG_A, CALL_A, STAFF_B, OUTLET_A, 'WAITER'),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });
    const unclaimed = await service.unclaimServiceCall(ORG_A, CALL_A, STAFF_A, OUTLET_A, 'WAITER');
    expect(unclaimed.status).toBe('PENDING');
    expect(unclaimed.acknowledgedByName).toBeNull();

    await service.acknowledgeServiceCall(ORG_A, CALL_A, STAFF_A, OUTLET_A);
    await expect(
      service.recallServiceCall(ORG_A, CALL_A, {
        sessionId: SESSION_A,
        tempCustomerId: OTHER_TEMP,
      }),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    await expect(
      service.recallServiceCall(ORG_A, CALL_A, {
        sessionId: SESSION_A,
        tempCustomerId: TEMP_A,
      }),
    ).rejects.toMatchObject({
      status: 429,
      code: ErrorCode.RECALL_COOLDOWN,
      details: { retryAfterSeconds: 480 },
    });

    elapsedSeconds = 605;
    const recalled = await service.recallServiceCall(ORG_A, CALL_A, {
      sessionId: SESSION_A,
      tempCustomerId: TEMP_A,
    });
    expect(recalled.status).toBe('PENDING');
    expect(recalled.recallCount).toBe(1);
    expect(recalled.acknowledgedByName).toBe('Captain Aarav');
    expect(recalled.acknowledgedByStaffId).toBeNull();

    const recallOutbox = queryMock.mock.calls.find(
      (c) =>
        typeof c[0] === 'string' &&
        c[0].includes('INSERT INTO outbox_events') &&
        c[1]?.[2] === 'table.waiter_call_recalled',
    );
    expect(recallOutbox).toBeDefined();
  });
});

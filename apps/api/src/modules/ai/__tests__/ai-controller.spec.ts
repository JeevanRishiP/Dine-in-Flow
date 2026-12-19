import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { ZodValidationPipe } from 'nestjs-zod';
import { AllExceptionsFilter } from '../../../common/filters/all-exceptions.filter.js';
import { CustomerAiController, ConsoleAiController } from '../ai.controller.js';
import { AiService } from '../ai.service.js';
import type { StaffJwtPayload } from '../../../common/decorators/auth.decorators.js';
import type { CustomerJwtPayload, GuestSessionJwtPayload } from '../../auth/token.service.js';

describe('AI Controllers Dispatching & RBAC (Phase 10)', () => {
  let mockAiService: Partial<AiService>;
  let customerController: CustomerAiController;
  let consoleController: ConsoleAiController;

  const orgId = '00000000-0000-0000-0000-000000000001';
  const outletId = '00000000-0000-0000-0000-000000000002';
  const customerId = '00000000-0000-0000-0000-000000000003';
  const staffUserId = '00000000-0000-0000-0000-000000000004';

  beforeEach(() => {
    mockAiService = {
      chat: vi.fn().mockResolvedValue({
        sessionId: 'session-123',
        answer: 'Here are our recommendations.',
        tokensUsed: 45,
      }),
      reindexOutletMenu: vi.fn().mockResolvedValue({ itemsIndexed: 15 }),
    };

    customerController = new CustomerAiController(mockAiService as AiService);
    consoleController = new ConsoleAiController(mockAiService as AiService);
  });

  describe('CustomerAiController', () => {
    it('dispatches chatPublic for guest table session with JWT org/outlet/sessionId', async () => {
      const guestUser: GuestSessionJwtPayload = {
        sub: '00000000-0000-0000-0000-000000000099',
        org: orgId,
        outlet: outletId,
        table: '00000000-0000-0000-0000-000000000088',
        sessionId: '00000000-0000-0000-0000-000000000099',
        type: 'guest_session',
      };
      const body = {
        message: 'What is your specialty?',
      };

      const result = await customerController.chatPublic(guestUser, body);

      expect(mockAiService.chat).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId,
          outletId,
          tableSessionId: guestUser.sessionId,
          message: 'What is your specialty?',
        }),
        null,
      );
      expect(result.sessionId).toBe('session-123');
    });

    it('dispatches chatAuth for authenticated diner with their customer sub', async () => {
      const user: CustomerJwtPayload = {
        sub: customerId,
        org: orgId,
        phone: '+919876543210',
        type: 'customer_access',
      };

      const body = {
        orgId,
        outletId,
        message: 'Any vegan desserts?',
      };

      const result = await customerController.chatAuth(user, body);

      expect(mockAiService.chat).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId,
          outletId,
          message: 'Any vegan desserts?',
        }),
        customerId,
      );
      expect(result.sessionId).toBe('session-123');
    });

    it('rejects unrecognized org_id under .strict() DTO and accepts clean Customer Web payload with 200 OK', async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [CustomerAiController],
        providers: [{ provide: AiService, useValue: mockAiService }],
      }).compile();

      const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
      app.useGlobalPipes(new ZodValidationPipe());
      app.useGlobalFilters(new AllExceptionsFilter());
      app.setGlobalPrefix('v1');
      const fastify = app.getHttpAdapter().getInstance();
      fastify.addHook('preHandler', async (req: unknown) => {
        const r = req as { user?: Record<string, unknown> };
        r.user = {
          sub: '00000000-0000-0000-0000-000000000099',
          org: orgId,
          outlet: outletId,
          table: '00000000-0000-0000-0000-000000000088',
          sessionId: '00000000-0000-0000-0000-000000000099',
          type: 'guest_session',
        };
      });
      await app.init();
      await fastify.ready();

      try {
        const rejectedRes = await app.inject({
          method: 'POST',
          url: '/v1/public/ai/chat',
          payload: {
            org_id: orgId,
            outlet_id: outletId,
            message: 'call the waiter',
          },
        });
        expect(rejectedRes.statusCode).toBe(422);
        expect(rejectedRes.json().detail).toBe('One or more request fields failed validation.');

        const okRes = await app.inject({
          method: 'POST',
          url: '/v1/public/ai/chat',
          payload: {
            outletId,
            tableSessionId: '00000000-0000-0000-0000-000000000099',
            sessionId: '00000000-0000-0000-0000-000000000011',
            message: 'call the waiter',
            wishlistDishNames: ['Butter Chicken'],
          },
        });
        expect(okRes.statusCode).toBe(200);
        expect(mockAiService.chat).toHaveBeenCalledWith(
          expect.objectContaining({
            orgId,
            outletId,
            tableSessionId: '00000000-0000-0000-0000-000000000099',
            sessionId: '00000000-0000-0000-0000-000000000011',
            message: 'call the waiter',
            wishlistDishNames: ['Butter Chicken'],
          }),
          null,
        );
      } finally {
        await app.close();
      }
    });
  });

  describe('ConsoleAiController', () => {
    it('dispatches reindexOutletMenu with authenticated staff org and outletId', async () => {
      const user: StaffJwtPayload = {
        sub: staffUserId,
        org: orgId,
        role: 'MANAGER',
        outletId,
      };

      const body = { outletId };

      const result = await consoleController.reindexOutletMenu(user, body);

      expect(mockAiService.reindexOutletMenu).toHaveBeenCalledWith(orgId, outletId);
      expect(result.itemsIndexed).toBe(15);
    });
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CustomerProfilesController } from '../customer-profiles.controller.js';
import { CustomerOtpService } from '../customer-otp.service.js';
import type { CustomerJwtPayload, TokenService } from '../token.service.js';
import type { MessagingProvider } from '../messaging.provider.js';
import type Redis from 'ioredis';

const ORG_ID = '7762b6af-d052-4e74-b917-39e3c56e7914';
const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const PROFILE_ID = '22222222-2222-4222-8222-222222222222';
const ITEM_ID = 'd4d75486-bbc6-449e-8366-f6697cc14301';

const { mockClient } = vi.hoisted(() => ({
  mockClient: { query: vi.fn() },
}));

vi.mock('../../../db/client.js', () => ({
  getPool: vi.fn(() => ({ connect: vi.fn() })),
  withTenantContextRaw: vi.fn(
    async (_orgId: string, fn: (client: typeof mockClient) => Promise<unknown>) =>
      fn(mockClient),
  ),
}));

describe('CustomerProfilesController — Saved Taste Profile & History Auto-Fill', () => {
  let controller: CustomerProfilesController;
  let service: CustomerOtpService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new CustomerOtpService(
      {} as TokenService,
      {} as MessagingProvider,
      {} as Redis,
    );
    controller = new CustomerProfilesController(service);
  });

  it('forbids non-customer principals (e.g. restaurant staff/guest)', () => {
    expect(() =>
      controller.getCustomizationDefaults(
        { type: 'staff_access', sub: 'staff-1', org: ORG_ID } as unknown as CustomerJwtPayload,
        PROFILE_ID,
      ),
    ).toThrow();
  });

  it('returns 404 if diner_profile_id does not belong to authenticated customer', async () => {
    mockClient.query
      .mockResolvedValueOnce({ rows: [] }) // set_config
      .mockResolvedValueOnce({ rows: [] }); // SELECT FROM diner_profiles

    await expect(
      controller.getCustomizationDefaults(
        {
          type: 'customer_access',
          sub: CUSTOMER_ID,
          org: ORG_ID,
          phone: '+919876543210',
          iat: 1,
          exp: 9999999999,
        } as CustomerJwtPayload,
        PROFILE_ID,
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('returns profilePreferences and lastOrderModifiersByItem for owned diner profile', async () => {
    const orderedAt = new Date('2026-11-28T12:00:00.000Z');
    mockClient.query
      .mockResolvedValueOnce({ rows: [] }) // set_config app.customer_id
      .mockResolvedValueOnce({
        rows: [
          {
            id: PROFILE_ID,
            preferences: { SPICE_LEVEL: 'MILD', OIL_LEVEL: 'LESS_OIL' },
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            menu_item_id: ITEM_ID,
            modifiers: [{ modifier_id: 'mod-mild' }, { modifier_id: 'mod-less-oil' }],
            combo_selections: null,
            notes: 'Less salt please',
            created_at: orderedAt,
          },
        ],
      });

    const res = await controller.getCustomizationDefaults(
      {
        type: 'customer_access',
        sub: CUSTOMER_ID,
        org: ORG_ID,
        phone: '+919876543210',
        iat: 1,
        exp: 9999999999,
      } as CustomerJwtPayload,
      PROFILE_ID,
    );

    expect(res).toEqual({
      profileId: PROFILE_ID,
      profilePreferences: {
        SPICE_LEVEL: 'MILD',
        OIL_LEVEL: 'LESS_OIL',
      },
      lastOrderModifiersByItem: {
        [ITEM_ID]: {
          modifierIds: ['mod-mild', 'mod-less-oil'],
          notes: 'Less salt please',
          orderedAt: orderedAt.toISOString(),
        },
      },
    });
  });
});

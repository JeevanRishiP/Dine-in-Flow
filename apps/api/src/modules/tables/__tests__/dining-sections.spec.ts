import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  CreateDiningSectionSchema,
  UpdateDiningSectionSchema,
} from '../tables.dto.js';
import { TablesService } from '../tables.service.js';
import { ConsoleTablesController } from '../tables.controller.js';
import { PERMISSION_KEY } from '../../../common/decorators/auth.decorators.js';
import { Permission } from '@dineflow/contracts';

const ORG_ID = '7762b6af-d052-4e74-b917-39e3c56e7914';
const OUTLET_ID = '71ad00a6-d79b-4035-b563-bf9543fcfa86';
const OTHER_OUTLET_ID = '88ad00a6-d79b-4035-b563-bf9543fcfa99';
const SECTION_ID = 'aa000000-0000-4000-8000-000000000001';
const TABLE_ID = 'bb000000-0000-4000-8000-000000000001';

const { mockClient } = vi.hoisted(() => ({
  mockClient: { query: vi.fn() },
}));

vi.mock('../../../db/client.js', () => ({
  getPool: vi.fn(() => ({ connect: vi.fn() })),
  withTenantContextRaw: vi.fn(
    async (_orgId: string, fn: (db: typeof mockClient) => Promise<unknown>) => fn(mockClient),
  ),
}));

vi.mock('../../../config/config.js', () => ({
  getConfig: vi.fn(() => ({
    QR_TOKEN_SECRET: 'test-qr-secret-key-for-dining-sections',
  })),
}));

describe('Dining Sections — DTOs, Controller RBAC & Multi-Tenant Service', () => {
  let service: TablesService;
  let controller: ConsoleTablesController;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new TablesService();
    controller = new ConsoleTablesController(service);
  });

  it('validates CreateDiningSectionSchema & UpdateDiningSectionSchema strictly', () => {
    const validCreate = CreateDiningSectionSchema.parse({
      outlet_id: OUTLET_ID,
      name: '  Rooftop Deck  ',
      sort_order: 2,
    });
    expect(validCreate.name).toBe('Rooftop Deck');
    expect(validCreate.sort_order).toBe(2);

    expect(() =>
      CreateDiningSectionSchema.parse({
        outlet_id: OUTLET_ID,
        name: '   ',
      }),
    ).toThrow();

    expect(() =>
      CreateDiningSectionSchema.parse({
        outlet_id: OUTLET_ID,
        name: 'Patio',
        unknownField: true,
      }),
    ).toThrow();

    expect(() =>
      UpdateDiningSectionSchema.parse({
        name: 'Patio',
        org_id: ORG_ID,
      }),
    ).toThrow();
  });

  it('declares permissions on all dining section controller endpoints and blocks cross-outlet staff', async () => {
    const listPerms = Reflect.getMetadata(
      PERMISSION_KEY,
      ConsoleTablesController.prototype.listDiningSections,
    );
    const createPerms = Reflect.getMetadata(
      PERMISSION_KEY,
      ConsoleTablesController.prototype.createDiningSection,
    );
    const updatePerms = Reflect.getMetadata(
      PERMISSION_KEY,
      ConsoleTablesController.prototype.updateDiningSection,
    );
    const deletePerms = Reflect.getMetadata(
      PERMISSION_KEY,
      ConsoleTablesController.prototype.deleteDiningSection,
    );

    expect(listPerms).toBe(Permission.TABLE_READ);
    expect(createPerms).toBe(Permission.TABLE_CREATE);
    expect(updatePerms).toBe(Permission.TABLE_UPDATE);
    expect(deletePerms).toBe(Permission.TABLE_DELETE);

    const outletScopedManager = {
      sub: 'staff-1',
      org: ORG_ID,
      outletId: OUTLET_ID,
      role: 'MANAGER',
      perms: [Permission.TABLE_READ, Permission.TABLE_CREATE],
    };

    expect(() =>
      controller.listDiningSections(outletScopedManager as never, OTHER_OUTLET_ID),
    ).toThrow();
  });

  it('lists active dining sections scoped by org and outlet', async () => {
    mockClient.query.mockResolvedValueOnce({
      rows: [
        {
          id: SECTION_ID,
          org_id: ORG_ID,
          outlet_id: OUTLET_ID,
          name: 'Garden Terrace',
          sort_order: 0,
          is_active: true,
          table_count: 3,
        },
      ],
    });

    const rows = await service.listDiningSections(ORG_ID, OUTLET_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Garden Terrace', table_count: 3 });
    expect(mockClient.query.mock.calls[0]?.[1]).toEqual([ORG_ID, OUTLET_ID]);
  });

  it('rejects duplicate dining section creation (case-insensitive per outlet)', async () => {
    mockClient.query.mockResolvedValueOnce({ rows: [{ id: SECTION_ID }] });

    await expect(
      service.createDiningSection(ORG_ID, {
        outlet_id: OUTLET_ID,
        name: 'main dining hall',
        sort_order: 0,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('propagates dining section rename to assigned active tables in the same outlet', async () => {
    mockClient.query
      .mockResolvedValueOnce({
        rows: [{ id: SECTION_ID, outlet_id: OUTLET_ID, name: 'Patio', sort_order: 0 }],
      })
      .mockResolvedValueOnce({ rows: [] }) // duplicate check
      .mockResolvedValueOnce({ rowCount: 1 }) // UPDATE dining_sections
      .mockResolvedValueOnce({ rowCount: 2 }) // UPDATE tables SET section = ...
      .mockResolvedValueOnce({
        rows: [{ id: SECTION_ID, outlet_id: OUTLET_ID, name: 'Courtyard Patio', sort_order: 1, table_count: 2 }],
      });

    const updated = await service.updateDiningSection(
      ORG_ID,
      SECTION_ID,
      { name: 'Courtyard Patio', sort_order: 1 },
      undefined,
    );

    expect(updated).toMatchObject({ name: 'Courtyard Patio', table_count: 2 });
    const tablePropagateCall = mockClient.query.mock.calls[3];
    expect(String(tablePropagateCall?.[0])).toContain('UPDATE tables');
    expect(tablePropagateCall?.[1]).toEqual([ORG_ID, OUTLET_ID, 'Patio', 'Courtyard Patio']);
  });

  it('auto-registers a newly entered section into dining_sections on createTable', async () => {
    mockClient.query
      .mockResolvedValueOnce({ rowCount: 1 }) // ensureDiningSectionExistsInTx
      .mockResolvedValueOnce({ rows: [{ id: TABLE_ID }] }) // INSERT INTO tables
      .mockResolvedValueOnce({
        rows: [{ id: TABLE_ID, org_id: ORG_ID, outlet_id: OUTLET_ID, table_number: 'T99', section: 'Sky Deck' }],
      });

    const table = await service.createTable(ORG_ID, {
      outlet_id: OUTLET_ID,
      table_number: 'T99',
      capacity: 4,
      section: 'Sky Deck',
    });

    expect(table).toMatchObject({ table_number: 'T99', section: 'Sky Deck' });
    expect(String(mockClient.query.mock.calls[0]?.[0])).toContain('INSERT INTO dining_sections');
  });
});

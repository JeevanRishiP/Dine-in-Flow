import { Injectable, Optional } from '@nestjs/common';
import { getPool, withTenantContext } from '../../db/client.js';
import { getRedis } from '../../common/redis/redis.client.js';
import { domainError } from '../../common/errors/domain-error.js';
import { assertStaffOutletAccess, resolveScopedOutletId } from '../../common/utils/outlet-scope.utils.js';
import { ErrorCode, FeatureKey } from '@dineflow/contracts';
import { MediaService } from './media.service.js';
import { EntitlementsService } from '../entitlements/entitlements.service.js';
import type {
  CreateCategoryDto,
  UpdateCategoryDto,
  CreateMenuItemDto,
  UpdateMenuItemDto,
  SetComboComponentsDto,
  StockUpdateDto,
  CreateModifierGroupDto,
  UpdateModifierGroupDto,
  CreateModifierDto,
  UpdateModifierDto,
  MenuQueryDto,
  CreateKitchenStationDto,
  UpdateKitchenStationDto,
} from './menu.dto.js';
import type { z } from 'zod';
import type { ComboComponentInputSchema } from './menu.dto.js';

type ComboComponentInput = z.infer<typeof ComboComponentInputSchema>;

/**
 * MenuService — all reads/writes happen inside withTenantContext()
 * which sets `app.org_id` for RLS enforcement.
 * Reference: ARCH §7, §13, §16 ; AGENTS §2 rule 2
 */
@Injectable()
export class MenuService {
  constructor(
    private readonly mediaService: MediaService,
    @Optional() private readonly entitlementsService?: EntitlementsService,
  ) {}

  // ─── Kitchen Stations (Multi-Station KDS) ───────────────────────────────────

  async listKitchenStations(
    orgId: string,
    outletId?: string,
    includeInactive = false,
  ) {
    if (this.entitlementsService) {
      const enabled = await this.entitlementsService.isFeatureEnabled(
        orgId,
        FeatureKey.MULTI_STATION_KDS,
      );
      if (!enabled) {
        return [];
      }
    }

    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const params: unknown[] = [orgId];
      const clauses = ['ks.org_id = $1'];
      if (outletId) {
        params.push(outletId);
        clauses.push(`ks.outlet_id = $${params.length}`);
      }
      if (!includeInactive) {
        clauses.push('ks.is_active = true');
      }
      const { rows } = await client.query(
        `SELECT ks.id, ks.org_id, ks.outlet_id, ks.name, ks.code,
                ks.color_hex, ks.color_hex AS "colorHex",
                ks.sort_order, ks.sort_order AS "sortOrder",
                ks.is_active, ks.is_active AS "isActive",
                COUNT(mi.id) FILTER (WHERE mi.is_active = true)::int AS assigned_items_count,
                ks.created_at, ks.updated_at
         FROM kitchen_stations ks
         LEFT JOIN menu_items mi ON mi.station_id = ks.id AND mi.org_id = ks.org_id
         WHERE ${clauses.join(' AND ')}
         GROUP BY ks.id
         ORDER BY ks.sort_order ASC, ks.name ASC`,
        params,
      );
      return rows;
    });
  }

  async createKitchenStation(
    orgId: string,
    dto: CreateKitchenStationDto,
    actorId: string,
    staffOutletId?: string,
  ) {
    const targetOutletId = resolveScopedOutletId(
      staffOutletId,
      dto.outlet_id ?? dto.outletId,
    );
    if (!targetOutletId) {
      throw domainError(
        ErrorCode.VALIDATION_ERROR,
        'outlet_id is required to create a kitchen station.',
        400,
      );
    }

    const name = dto.name.trim();
    const code = dto.code.trim().toUpperCase();
    const colorHex = dto.color_hex ?? dto.colorHex ?? '#38bdf8';
    const sortOrder = dto.sort_order ?? dto.sortOrder ?? 0;
    const isActive = dto.is_active ?? dto.isActive ?? true;

    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const { rows: dupRows } = await client.query(
        `SELECT id FROM kitchen_stations
         WHERE org_id = $1 AND outlet_id = $2 AND LOWER(code) = LOWER($3)
         LIMIT 1`,
        [orgId, targetOutletId, code],
      );
      if (dupRows[0]) {
        throw domainError(
          ErrorCode.CONFLICT,
          `Kitchen station with code '${code}' already exists for this outlet.`,
          409,
        );
      }

      const { rows } = await client.query(
        `INSERT INTO kitchen_stations (org_id, outlet_id, name, code, color_hex, sort_order, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, org_id, outlet_id, name, code,
                   color_hex, color_hex AS "colorHex",
                   sort_order, sort_order AS "sortOrder",
                   is_active, is_active AS "isActive",
                   created_at, updated_at`,
        [orgId, targetOutletId, name, code, colorHex, sortOrder, isActive],
      );
      const created = rows[0] as Record<string, unknown>;
      await this._auditLog(client, orgId, actorId, 'kitchen_stations', String(created['id']), 'INSERT', null, created);
      return created;
    });
  }

  async updateKitchenStation(
    orgId: string,
    id: string,
    dto: UpdateKitchenStationDto,
    actorId: string,
    staffOutletId?: string,
  ) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const { rows: curRows } = await client.query(
        `SELECT id, org_id, outlet_id, name, code, color_hex, sort_order, is_active
         FROM kitchen_stations
         WHERE id = $1 AND org_id = $2`,
        [id, orgId],
      );
      const current = curRows[0] as Record<string, unknown> | undefined;
      if (!current) {
        throw domainError(ErrorCode.NOT_FOUND, 'Kitchen station not found.', 404);
      }
      const stationOutletId = current['outlet_id'] as string;
      assertStaffOutletAccess(staffOutletId, stationOutletId);

      const nextCode = dto.code !== undefined ? dto.code.trim().toUpperCase() : undefined;
      if (nextCode && nextCode.toLowerCase() !== String(current['code']).toLowerCase()) {
        const { rows: dupRows } = await client.query(
          `SELECT id FROM kitchen_stations
           WHERE org_id = $1 AND outlet_id = $2 AND LOWER(code) = LOWER($3) AND id <> $4
           LIMIT 1`,
          [orgId, stationOutletId, nextCode, id],
        );
        if (dupRows[0]) {
          throw domainError(
            ErrorCode.CONFLICT,
            `Kitchen station with code '${nextCode}' already exists for this outlet.`,
            409,
          );
        }
      }

      const { rows } = await client.query(
        `UPDATE kitchen_stations
         SET name       = COALESCE($2, name),
             code       = COALESCE($3, code),
             color_hex  = COALESCE($4, color_hex),
             sort_order = COALESCE($5, sort_order),
             is_active  = COALESCE($6, is_active),
             updated_at = now()
         WHERE id = $1 AND org_id = $7
         RETURNING id, org_id, outlet_id, name, code,
                   color_hex, color_hex AS "colorHex",
                   sort_order, sort_order AS "sortOrder",
                   is_active, is_active AS "isActive",
                   created_at, updated_at`,
        [
          id,
          dto.name?.trim() ?? null,
          nextCode ?? null,
          dto.color_hex ?? dto.colorHex ?? null,
          dto.sort_order ?? dto.sortOrder ?? null,
          dto.is_active ?? dto.isActive ?? null,
          orgId,
        ],
      );
      const updated = rows[0] as Record<string, unknown>;
      await this._bumpMenuVersion(client, orgId, stationOutletId);
      await this._auditLog(client, orgId, actorId, 'kitchen_stations', id, 'UPDATE', current, updated);
      return updated;
    });
  }

  async deleteKitchenStation(
    orgId: string,
    id: string,
    actorId: string,
    staffOutletId?: string,
  ) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const { rows: curRows } = await client.query(
        `SELECT id, outlet_id, name, code FROM kitchen_stations WHERE id = $1 AND org_id = $2`,
        [id, orgId],
      );
      const current = curRows[0] as Record<string, unknown> | undefined;
      if (!current) {
        throw domainError(ErrorCode.NOT_FOUND, 'Kitchen station not found.', 404);
      }
      const stationOutletId = current['outlet_id'] as string;
      assertStaffOutletAccess(staffOutletId, stationOutletId);

      await client.query(
        `UPDATE menu_items SET station_id = NULL, updated_at = now()
         WHERE org_id = $1 AND station_id = $2`,
        [orgId, id],
      );
      await client.query(
        `UPDATE order_items SET station_id = NULL, updated_at = now()
         WHERE org_id = $1 AND station_id = $2 AND status NOT IN ('SERVED', 'CANCELLED')`,
        [orgId, id],
      );
      await client.query(
        `DELETE FROM kitchen_stations WHERE id = $1 AND org_id = $2`,
        [id, orgId],
      );
      await this._bumpMenuVersion(client, orgId, stationOutletId);
      await this._auditLog(client, orgId, actorId, 'kitchen_stations', id, 'DELETE', current, null);
      return { deleted: true, id };
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async _validateStationForOutlet(
    client: any,
    orgId: string,
    stationId: string,
    expectedOutletId?: string | null,
  ) {
    const { rows } = await client.query(
      `SELECT id, outlet_id, is_active FROM kitchen_stations WHERE id = $1 AND org_id = $2`,
      [stationId, orgId],
    );
    const st = rows[0] as { id: string; outlet_id: string; is_active: boolean } | undefined;
    if (!st) {
      throw domainError(ErrorCode.NOT_FOUND, 'Kitchen station not found.', 404);
    }
    if (!st.is_active) {
      throw domainError(ErrorCode.CONFLICT, 'Kitchen station is inactive.', 409);
    }
    if (expectedOutletId && st.outlet_id !== expectedOutletId) {
      throw domainError(
        ErrorCode.VALIDATION_ERROR,
        'Kitchen station belongs to a different outlet.',
        400,
      );
    }
  }

  async getPresignedUploadUrl(
    orgId: string, itemId: string,
    contentType: string, mediaType: 'IMAGE' | 'VIDEO', actorId: string,
  ) {
    return this.mediaService.getPresignedUploadUrl(orgId, itemId, contentType, mediaType, actorId);
  }

  // ─── Categories ─────────────────────────────────────────────────────────────

  async getCategories(orgId: string, outletId?: string) {
    return withTenantContext(orgId, async (db) => {
      // Raw SQL via the underlying client from drizzle
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- drizzle wraps pg client
      const client = (db as any).session?.client ?? (db as any);
      const sql = outletId
        ? `SELECT id, name, name_i18n, outlet_id, sort_order, gst_rate_bps, is_active, created_at
           FROM menu_categories
           WHERE org_id = $1
             AND is_active = true
             AND (outlet_id IS NULL OR outlet_id = $2)
           ORDER BY sort_order, name`
        : `SELECT id, name, name_i18n, outlet_id, sort_order, gst_rate_bps, is_active, created_at
           FROM menu_categories
           WHERE org_id = $1
             AND is_active = true
           ORDER BY sort_order, name`;
      const params = outletId ? [orgId, outletId] : [orgId];
      const { rows } = await client.query(sql, params);
      return rows as Record<string, unknown>[];
    });
  }

  async createCategory(orgId: string, dto: CreateCategoryDto, actorId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const gstRateBps = dto.gst_rate_bps !== undefined ? dto.gst_rate_bps : dto.gstRateBps;
      const { rows } = await client.query(
        `INSERT INTO menu_categories (org_id, outlet_id, name, name_i18n, sort_order, gst_rate_bps)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, gst_rate_bps`,
        [
          orgId,
          dto.outlet_id ?? null,
          dto.name,
          JSON.stringify(dto.name_i18n ?? {}),
          dto.sort_order,
          gstRateBps ?? null,
        ],
      );
      await this._bumpMenuVersion(client, orgId, dto.outlet_id);
      await this._auditLog(client, orgId, actorId, 'menu_categories', (rows[0] as { id: string }).id, 'INSERT', null, dto);
      return rows[0] as { id: string; gst_rate_bps: number | null };
    });
  }

  async updateCategory(orgId: string, id: string, dto: UpdateCategoryDto, actorId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const existing = await this._findCategory(client, id);
      const hasGstRateUpdate = dto.gst_rate_bps !== undefined || dto.gstRateBps !== undefined;
      const requestedGstRateBps =
        dto.gst_rate_bps !== undefined ? dto.gst_rate_bps : dto.gstRateBps;
      const { rows } = await client.query(
        `UPDATE menu_categories
         SET name = COALESCE($2, name),
             name_i18n = COALESCE($3::jsonb, name_i18n),
             sort_order = COALESCE($4, sort_order),
             is_active = COALESCE($5, is_active),
             gst_rate_bps = CASE WHEN $6::boolean THEN $7 ELSE gst_rate_bps END,
             updated_at = now()
         WHERE id = $1
         RETURNING id, gst_rate_bps`,
        [
          id,
          dto.name ?? null,
          dto.name_i18n ? JSON.stringify(dto.name_i18n) : null,
          dto.sort_order ?? null,
          dto.is_active ?? null,
          hasGstRateUpdate,
          requestedGstRateBps ?? null,
        ],
      );
      await this._bumpMenuVersion(client, orgId, existing['outlet_id'] as string | undefined);
      await this._auditLog(client, orgId, actorId, 'menu_categories', id, 'UPDATE', existing, dto);
      return rows[0] as { id: string; gst_rate_bps: number | null };
    });
  }

  async deleteCategory(orgId: string, id: string, actorId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const existing = await this._findCategory(client, id);
      // Soft-delete category by setting is_active = false
      const { rows } = await client.query(
        `UPDATE menu_categories
         SET is_active = false, updated_at = now()
         WHERE id = $1
         RETURNING id`,
        [id],
      );
      await this._bumpMenuVersion(client, orgId, existing['outlet_id'] as string | undefined);
      await this._auditLog(client, orgId, actorId, 'menu_categories', id, 'DELETE', existing, { is_active: false });
      return rows[0] as { id: string };
    });
  }

  // ─── Menu Items ──────────────────────────────────────────────────────────────

  async getConsoleMenu(orgId: string, query: MenuQueryDto) {
    const [categories, items] = await Promise.all([
      this.getCategories(orgId, query.outlet_id),
      this.getItems(orgId, query),
    ]);
    return { categories, items };
  }

  async getItems(orgId: string, query: MenuQueryDto) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const params: unknown[] = [orgId];
      let where = 'WHERE mi.org_id = $1 AND mi.is_active = true';

      if (query.outlet_id) {
        params.push(query.outlet_id);
        where += ` AND (mi.outlet_id IS NULL OR mi.outlet_id = $${params.length})`;
      }
      if (query.category_id) {
        params.push(query.category_id);
        where += ` AND mi.category_id = $${params.length}`;
      }
      if (query.veg_only) {
        where += ` AND mi.veg_type IN ('VEG', 'VEGAN')`;
      }
      if (query.q) {
        params.push(query.q);
        where += ` AND mi.search_vector @@ plainto_tsquery('simple', $${params.length})`;
      }

      const { rows } = await client.query(
        `SELECT mi.id, mi.category_id, mi.outlet_id, mi.name, mi.name_i18n,
                mi.description_i18n, mi.price_paise, mi.veg_type, mi.allergens,
                mi.is_available, mi.sort_order, mi.prep_time_min, mi.calories,
                mi.spice_level, mi.rating, mi.orders_count, mi.allow_half_portion, mi.half_price_paise,
                mi.is_combo, mi.combo_discount_bps, mi.gst_rate_bps,
                COALESCE(mi.default_serve_timing, 'IMMEDIATE') AS default_serve_timing,
                COALESCE(mi.default_serve_timing, 'IMMEDIATE') AS "defaultServeTiming",
                mi.station_id, mi.station_id AS "stationId",
                ks.name AS station_name, ks.name AS "stationName",
                ks.color_hex AS station_color, ks.color_hex AS "stationColor",
                mi.image_url, mi.created_at,
                COALESCE(
                  json_agg(
                    json_build_object('key', im.raw_key, 'type', im.media_type, 'status', im.status)
                    ORDER BY im.sort_order
                  ) FILTER (WHERE im.id IS NOT NULL AND im.is_active = true),
                  '[]'
                ) AS media,
                COALESCE(
                  jsonb_agg(DISTINCT
                    jsonb_build_object(
                      'group_id', mg.id,
                      'id', mg.id,
                      'name', mg.name,
                      'name_i18n', mg.name_i18n,
                      'selection_type', mg.selection_type,
                      'min_select', COALESCE(mg.min_select, mg.min_selections, 0),
                      'max_select', COALESCE(mg.max_select, mg.max_selections, 1),
                      'is_required', mg.is_required,
                      'sort_order', img.sort_order,
                      'preference_key', mg.preference_key,
                      'preferenceKey', mg.preference_key,
                      'options', (
                        SELECT COALESCE(jsonb_agg(jsonb_build_object(
                          'id', m2.id,
                          'group_id', m2.group_id,
                          'name', m2.name,
                          'name_i18n', m2.name_i18n,
                          'price_paise', m2.price_paise,
                          'is_default', m2.is_default,
                          'is_available', m2.is_available,
                          'sort_order', m2.sort_order,
                          'preference_value', m2.preference_value,
                          'preferenceValue', m2.preference_value
                        ) ORDER BY m2.sort_order, m2.created_at), '[]'::jsonb)
                        FROM modifiers m2 WHERE m2.group_id = mg.id
                      ),
                      'modifiers', (
                        SELECT COALESCE(jsonb_agg(jsonb_build_object(
                          'id', m2.id,
                          'group_id', m2.group_id,
                          'name', m2.name,
                          'name_i18n', m2.name_i18n,
                          'price_paise', m2.price_paise,
                          'is_default', m2.is_default,
                          'is_available', m2.is_available,
                          'sort_order', m2.sort_order,
                          'preference_value', m2.preference_value,
                          'preferenceValue', m2.preference_value
                        ) ORDER BY m2.sort_order, m2.created_at), '[]'::jsonb)
                        FROM modifiers m2 WHERE m2.group_id = mg.id AND m2.is_available = true
                      )
                    )
                  ) FILTER (WHERE mg.id IS NOT NULL),
                  '[]'::jsonb
                ) AS modifier_groups
         FROM menu_items mi
         LEFT JOIN kitchen_stations ks ON ks.id = mi.station_id AND ks.org_id = mi.org_id AND ks.is_active = true
         LEFT JOIN item_media im ON im.item_id = mi.id
         LEFT JOIN item_modifier_groups img ON img.item_id = mi.id
         LEFT JOIN modifier_groups mg ON mg.id = img.group_id AND mg.is_active = true
         ${where}
         GROUP BY mi.id, ks.id
         ORDER BY mi.sort_order, mi.name`,
        params,
      );
      const items = rows as Record<string, unknown>[];
      await this._hydrateComboComponents(client, orgId, items, false);
      return items;
    });
  }

  async createItem(orgId: string, dto: CreateMenuItemDto, actorId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const category = await this._findCategory(client, dto.category_id);
      const catName = String(category['name'] ?? '');
      const isCombo = dto.is_combo ?? catName.toLowerCase().includes('combo');
      const requestedStationId =
        dto.station_id !== undefined ? dto.station_id : dto.stationId;
      const requestedGstRateBps =
        dto.gst_rate_bps !== undefined ? dto.gst_rate_bps : dto.gstRateBps;
      const requestedServeTiming =
        dto.default_serve_timing ?? dto.defaultServeTiming ?? 'IMMEDIATE';
      const targetOutletId = dto.outlet_id ?? (category['outlet_id'] as string | null | undefined);
      if (typeof requestedStationId === 'string' && requestedStationId.length > 0) {
        await this._validateStationForOutlet(client, orgId, requestedStationId, targetOutletId);
      }

      const { rows } = await client.query(
        `INSERT INTO menu_items
           (org_id, outlet_id, category_id, name, name_i18n, description_i18n,
            price_paise, veg_type, allergens, is_available, is_active, sort_order,
            prep_time_min, calories, spice_level, allow_half_portion, half_price_paise,
            is_combo, combo_discount_bps, image_url, station_id, gst_rate_bps, default_serve_timing)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
         RETURNING id, image_url, station_id, station_id AS "stationId", gst_rate_bps, default_serve_timing, default_serve_timing AS "defaultServeTiming"`,
        [
          orgId, dto.outlet_id ?? null, dto.category_id,
          dto.name, JSON.stringify(dto.name_i18n ?? {}), JSON.stringify(dto.description_i18n ?? {}),
          dto.price_paise, dto.veg_type, dto.allergens ?? [],
          dto.is_available ?? true, dto.is_active ?? true, dto.sort_order ?? 0,
          dto.prep_time_min ?? null, dto.calories ?? null, dto.spice_level ?? 0,
          dto.allow_half_portion ?? false, dto.half_price_paise ?? null,
          isCombo, dto.combo_discount_bps ?? 1000,
          dto.image_url ?? null,
          requestedStationId ?? null,
          requestedGstRateBps ?? null,
          requestedServeTiming,
        ],
      );
      const created = rows[0] as { id: string; image_url?: string | null; station_id?: string | null };
      if (dto.combo_components !== undefined) {
        await this._replaceComboComponents(
          client,
          orgId,
          created.id,
          dto.outlet_id ?? (category['outlet_id'] as string | null | undefined),
          dto.combo_components,
        );
      }
      await this._bumpMenuVersion(client, orgId, dto.outlet_id);
      await this._auditLog(client, orgId, actorId, 'menu_items', created.id, 'INSERT', null, dto);
      return created;
    });
  }

  async updateItem(orgId: string, id: string, dto: UpdateMenuItemDto, actorId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const existing = await this._findItem(client, id);
      if (dto.category_id !== undefined) {
        await this._findCategory(client, dto.category_id);
      }
      const hasImageUrlUpdate = dto.image_url !== undefined;
      const hasHalfPriceUpdate = dto.half_price_paise !== undefined;
      const requestedStationId =
        dto.station_id !== undefined ? dto.station_id : dto.stationId;
      const hasStationIdUpdate = dto.station_id !== undefined || dto.stationId !== undefined;
      const hasGstRateUpdate = dto.gst_rate_bps !== undefined || dto.gstRateBps !== undefined;
      const requestedGstRateBps =
        dto.gst_rate_bps !== undefined ? dto.gst_rate_bps : dto.gstRateBps;
      const requestedServeTiming =
        dto.default_serve_timing !== undefined
          ? dto.default_serve_timing
          : dto.defaultServeTiming;
      if (typeof requestedStationId === 'string' && requestedStationId.length > 0) {
        const expectedOutletId =
          dto.outlet_id ?? (existing['outlet_id'] as string | null | undefined);
        await this._validateStationForOutlet(client, orgId, requestedStationId, expectedOutletId);
      }

      const { rows } = await client.query(
        `UPDATE menu_items
         SET category_id        = COALESCE($2, category_id),
             name               = COALESCE($3, name),
             name_i18n          = COALESCE($4::jsonb, name_i18n),
             description_i18n   = COALESCE($5::jsonb, description_i18n),
             price_paise        = COALESCE($6, price_paise),
             veg_type           = COALESCE($7, veg_type),
             allergens          = COALESCE($8, allergens),
             is_available       = COALESCE($9, is_available),
             is_active          = COALESCE($10, is_active),
             sort_order         = COALESCE($11, sort_order),
             prep_time_min      = COALESCE($12, prep_time_min),
             calories           = COALESCE($13, calories),
             spice_level        = COALESCE($14, spice_level),
             allow_half_portion = COALESCE($15, allow_half_portion),
             half_price_paise   = CASE WHEN $16::boolean THEN $17 ELSE half_price_paise END,
             image_url          = CASE WHEN $18::boolean THEN $19 ELSE image_url END,
             is_combo           = COALESCE($20, is_combo),
             combo_discount_bps = COALESCE($21, combo_discount_bps),
             station_id         = CASE WHEN $22::boolean THEN $23 ELSE station_id END,
             gst_rate_bps       = CASE WHEN $24::boolean THEN $25 ELSE gst_rate_bps END,
             default_serve_timing = COALESCE($26, default_serve_timing),
             updated_at         = now()
         WHERE id = $1
         RETURNING id, image_url, station_id, station_id AS "stationId", gst_rate_bps, default_serve_timing, default_serve_timing AS "defaultServeTiming"`,
        [
          id,
          dto.category_id ?? null,
          dto.name ?? null,
          dto.name_i18n ? JSON.stringify(dto.name_i18n) : null,
          dto.description_i18n ? JSON.stringify(dto.description_i18n) : null,
          dto.price_paise ?? null,
          dto.veg_type ?? null,
          dto.allergens ?? null,
          dto.is_available ?? null,
          dto.is_active ?? null,
          dto.sort_order ?? null,
          dto.prep_time_min ?? null,
          dto.calories ?? null,
          dto.spice_level ?? null,
          dto.allow_half_portion ?? null,
          hasHalfPriceUpdate,
          dto.half_price_paise ?? null,
          hasImageUrlUpdate,
          dto.image_url ?? null,
          dto.is_combo ?? null,
          dto.combo_discount_bps ?? null,
          hasStationIdUpdate,
          requestedStationId ?? null,
          hasGstRateUpdate,
          requestedGstRateBps ?? null,
          requestedServeTiming ?? null,
        ],
      );
      if (dto.combo_components !== undefined) {
        await this._replaceComboComponents(
          client,
          orgId,
          id,
          dto.outlet_id ?? (existing['outlet_id'] as string | null | undefined),
          dto.combo_components,
        );
      }
      await this._bumpMenuVersion(client, orgId, existing['outlet_id'] as string | undefined);
      await this._auditLog(client, orgId, actorId, 'menu_items', id, 'UPDATE', existing, dto);
      return rows[0] as { id: string; image_url?: string | null };
    });
  }

  async setComboComponents(orgId: string, comboItemId: string, dto: SetComboComponentsDto, actorId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const existing = await this._findItem(client, comboItemId);
      const targetOutletId = dto.outlet_id ?? (existing['outlet_id'] as string | null | undefined);
      await this._replaceComboComponents(client, orgId, comboItemId, targetOutletId, dto.components);
      await this._bumpMenuVersion(client, orgId, existing['outlet_id'] as string | undefined);
      await this._auditLog(client, orgId, actorId, 'menu_combo_components', comboItemId, 'UPSERT', null, dto);

      const holder: Array<Record<string, unknown>> = [{ id: comboItemId, is_combo: true }];
      await this._hydrateComboComponents(client, orgId, holder, false);
      return {
        comboItemId,
        comboComponents: holder[0]?.['comboComponents'] ?? [],
      };
    });
  }

  async uploadItemPhoto(
    orgId: string,
    itemId: string,
    dataUrl: string,
    actorId: string,
  ): Promise<{ itemId: string; imageUrl: string }> {
    const { mimeType, buffer } = await this.mediaService.sanitizeAndEncodePhoto(dataUrl);
    const version = Date.now();
    const imageUrl = `/api/v1/public/menu/photos/${itemId}?v=${version}`;

    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const existing = await this._findItem(client, itemId);

      await client.query(
        `INSERT INTO menu_item_photos (org_id, item_id, mime_type, image_bytes)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (item_id) DO UPDATE
           SET mime_type = EXCLUDED.mime_type,
               image_bytes = EXCLUDED.image_bytes,
               updated_at = now()`,
        [orgId, itemId, mimeType, buffer],
      );

      await client.query(
        `UPDATE menu_items SET image_url = $2, updated_at = now() WHERE id = $1`,
        [itemId, imageUrl],
      );

      await this._bumpMenuVersion(client, orgId, existing['outlet_id'] as string | undefined);
      await this._auditLog(client, orgId, actorId, 'menu_item_photos', itemId, 'PHOTO_UPSERT', null, {
        mimeType,
        sizeBytes: buffer.byteLength,
        imageUrl,
      });

      return { itemId, imageUrl };
    });
  }

  async clearItemPhoto(
    orgId: string,
    itemId: string,
    actorId: string,
  ): Promise<{ itemId: string; imageUrl: null }> {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const existing = await this._findItem(client, itemId);

      await client.query(
        `UPDATE menu_items SET image_url = NULL, updated_at = now() WHERE id = $1`,
        [itemId],
      );
      await this._bumpMenuVersion(client, orgId, existing['outlet_id'] as string | undefined);
      await this._auditLog(client, orgId, actorId, 'menu_item_photos', itemId, 'PHOTO_CLEAR', null, {
        imageUrl: null,
      });

      return { itemId, imageUrl: null };
    });
  }

  async getPublicPhoto(
    itemId: string,
  ): Promise<{ mimeType: string; buffer: Buffer; updatedAt: Date } | null> {
    const pool = getPool();
    const res = await pool.query<{
      mime_type: string;
      image_bytes: Buffer;
      updated_at: Date;
    }>(
      `SELECT mime_type, image_bytes, updated_at FROM get_public_menu_item_photo($1)`,
      [itemId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      mimeType: row.mime_type,
      buffer: Buffer.isBuffer(row.image_bytes) ? row.image_bytes : Buffer.from(row.image_bytes),
      updatedAt: new Date(row.updated_at),
    };
  }

  async updateStock(orgId: string, id: string, dto: StockUpdateDto, actorId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const existing = await this._findItem(client, id);
      await client.query(
        `UPDATE menu_items SET is_available = $2, updated_at = now() WHERE id = $1`,
        [id, dto.is_available],
      );
      await this._bumpMenuVersion(client, orgId, existing['outlet_id'] as string | undefined);
      await this._auditLog(client, orgId, actorId, 'menu_items', id, 'STOCK_UPDATE',
        { is_available: existing['is_available'] }, dto);
    });
  }

  // ─── Modifier Groups ─────────────────────────────────────────────────────────

  async listModifierGroups(orgId: string, outletId?: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const params: unknown[] = [orgId];
      let outletFilter = '';
      if (outletId) {
        params.push(outletId);
        outletFilter = `AND (mg.outlet_id IS NULL OR mg.outlet_id = $${params.length})`;
      }
      const { rows } = await client.query(
        `SELECT mg.id, mg.org_id, mg.outlet_id, mg.name, mg.name_i18n, mg.selection_type,
                COALESCE(mg.min_select, mg.min_selections, 0) AS min_select,
                COALESCE(mg.max_select, mg.max_selections, 1) AS max_select,
                mg.is_required, mg.sort_order, mg.is_active,
                mg.preference_key, mg.preference_key AS "preferenceKey",
                mg.created_at, mg.updated_at,
                COALESCE(
                  jsonb_agg(
                    jsonb_build_object(
                      'id', m.id,
                      'group_id', m.group_id,
                      'name', m.name,
                      'name_i18n', m.name_i18n,
                      'price_paise', m.price_paise,
                      'is_default', m.is_default,
                      'is_available', m.is_available,
                      'sort_order', m.sort_order,
                      'preference_value', m.preference_value,
                      'preferenceValue', m.preference_value,
                      'created_at', m.created_at
                    ) ORDER BY m.sort_order, m.created_at
                  ) FILTER (WHERE m.id IS NOT NULL),
                  '[]'::jsonb
                ) AS modifiers,
                COALESCE(
                  jsonb_agg(
                    jsonb_build_object(
                      'id', m.id,
                      'group_id', m.group_id,
                      'name', m.name,
                      'name_i18n', m.name_i18n,
                      'price_paise', m.price_paise,
                      'is_default', m.is_default,
                      'is_available', m.is_available,
                      'sort_order', m.sort_order,
                      'preference_value', m.preference_value,
                      'preferenceValue', m.preference_value,
                      'created_at', m.created_at
                    ) ORDER BY m.sort_order, m.created_at
                  ) FILTER (WHERE m.id IS NOT NULL),
                  '[]'::jsonb
                ) AS options
         FROM modifier_groups mg
         LEFT JOIN modifiers m ON m.group_id = mg.id
         WHERE mg.org_id = $1 ${outletFilter}
         GROUP BY mg.id
         ORDER BY mg.sort_order, mg.name`,
        params,
      );
      return rows as Record<string, unknown>[];
    });
  }

  async getModifierGroup(orgId: string, groupId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const { rows } = await client.query(
        `SELECT mg.id, mg.org_id, mg.outlet_id, mg.name, mg.name_i18n, mg.selection_type,
                COALESCE(mg.min_select, mg.min_selections, 0) AS min_select,
                COALESCE(mg.max_select, mg.max_selections, 1) AS max_select,
                mg.is_required, mg.sort_order, mg.is_active,
                mg.preference_key, mg.preference_key AS "preferenceKey",
                mg.created_at, mg.updated_at,
                COALESCE(
                  jsonb_agg(
                    jsonb_build_object(
                      'id', m.id,
                      'group_id', m.group_id,
                      'name', m.name,
                      'name_i18n', m.name_i18n,
                      'price_paise', m.price_paise,
                      'is_default', m.is_default,
                      'is_available', m.is_available,
                      'sort_order', m.sort_order,
                      'preference_value', m.preference_value,
                      'preferenceValue', m.preference_value,
                      'created_at', m.created_at
                    ) ORDER BY m.sort_order, m.created_at
                  ) FILTER (WHERE m.id IS NOT NULL),
                  '[]'::jsonb
                ) AS modifiers,
                COALESCE(
                  jsonb_agg(
                    jsonb_build_object(
                      'id', m.id,
                      'group_id', m.group_id,
                      'name', m.name,
                      'name_i18n', m.name_i18n,
                      'price_paise', m.price_paise,
                      'is_default', m.is_default,
                      'is_available', m.is_available,
                      'sort_order', m.sort_order,
                      'preference_value', m.preference_value,
                      'preferenceValue', m.preference_value,
                      'created_at', m.created_at
                    ) ORDER BY m.sort_order, m.created_at
                  ) FILTER (WHERE m.id IS NOT NULL),
                  '[]'::jsonb
                ) AS options
         FROM modifier_groups mg
         LEFT JOIN modifiers m ON m.group_id = mg.id
         WHERE mg.org_id = $1 AND mg.id = $2
         GROUP BY mg.id`,
        [orgId, groupId],
      );
      if (!rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Modifier group not found', 404);
      return rows[0] as Record<string, unknown>;
    });
  }

  async createModifierGroup(orgId: string, dto: CreateModifierGroupDto, actorId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const minVal = dto.min_select ?? dto.min_selections ?? 0;
      const maxVal = dto.max_select ?? dto.max_selections ?? 1;
      const { rows } = await client.query(
        `INSERT INTO modifier_groups
           (org_id, outlet_id, name, name_i18n, selection_type, min_selections, max_selections, min_select, max_select, is_required, sort_order, is_active, preference_key)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING id, preference_key, preference_key AS "preferenceKey"`,
        [
          orgId,
          dto.outlet_id ?? null,
          dto.name,
          JSON.stringify(dto.name_i18n ?? {}),
          dto.selection_type,
          minVal,
          maxVal,
          minVal,
          maxVal,
          dto.is_required,
          dto.sort_order ?? 0,
          dto.is_active ?? true,
          dto.preference_key ?? null,
        ],
      );
      await this._bumpMenuVersion(client, orgId, dto.outlet_id);
      await this._auditLog(client, orgId, actorId, 'modifier_groups', (rows[0] as { id: string }).id, 'INSERT', null, dto);
      return rows[0] as { id: string; preference_key: string | null; preferenceKey: string | null };
    });
  }

  async updateModifierGroup(orgId: string, groupId: string, dto: UpdateModifierGroupDto, actorId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const current = await this.getModifierGroup(orgId, groupId);
      const sets: string[] = [];
      const params: unknown[] = [orgId, groupId];

      if (dto.name !== undefined) {
        params.push(dto.name);
        sets.push(`name = $${params.length}`);
      }
      if (dto.name_i18n !== undefined) {
        params.push(JSON.stringify(dto.name_i18n));
        sets.push(`name_i18n = $${params.length}::jsonb`);
      }
      if (dto.selection_type !== undefined) {
        params.push(dto.selection_type);
        sets.push(`selection_type = $${params.length}`);
      }
      if (dto.min_select !== undefined || dto.min_selections !== undefined) {
        const val = dto.min_select ?? dto.min_selections;
        params.push(val);
        sets.push(`min_selections = $${params.length}`);
        sets.push(`min_select = $${params.length}`);
      }
      if (dto.max_select !== undefined || dto.max_selections !== undefined) {
        const val = dto.max_select ?? dto.max_selections;
        params.push(val);
        sets.push(`max_selections = $${params.length}`);
        sets.push(`max_select = $${params.length}`);
      }
      if (dto.is_required !== undefined) {
        params.push(dto.is_required);
        sets.push(`is_required = $${params.length}`);
      }
      if (dto.sort_order !== undefined) {
        params.push(dto.sort_order);
        sets.push(`sort_order = $${params.length}`);
      }
      if (dto.is_active !== undefined) {
        params.push(dto.is_active);
        sets.push(`is_active = $${params.length}`);
      }
      if (dto.outlet_id !== undefined) {
        params.push(dto.outlet_id);
        sets.push(`outlet_id = $${params.length}`);
      }
      if (dto.preference_key !== undefined) {
        params.push(dto.preference_key);
        sets.push(`preference_key = $${params.length}`);
      }

      if (sets.length === 0) return current;

      sets.push(`updated_at = now()`);
      await client.query(
        `UPDATE modifier_groups SET ${sets.join(', ')} WHERE org_id = $1 AND id = $2`,
        params,
      );
      await this._bumpMenuVersion(client, orgId, current['outlet_id'] as string | undefined);
      await this._auditLog(client, orgId, actorId, 'modifier_groups', groupId, 'UPDATE', current, dto);
      return this.getModifierGroup(orgId, groupId);
    });
  }

  async deleteModifierGroup(orgId: string, groupId: string, actorId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const current = await this.getModifierGroup(orgId, groupId);
      await client.query(`DELETE FROM modifier_groups WHERE org_id = $1 AND id = $2`, [orgId, groupId]);
      await this._bumpMenuVersion(client, orgId, current['outlet_id'] as string | undefined);
      await this._auditLog(client, orgId, actorId, 'modifier_groups', groupId, 'DELETE', current, null);
      return { success: true, id: groupId };
    });
  }

  async createModifier(orgId: string, dto: CreateModifierDto, actorId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      await this.getModifierGroup(orgId, dto.group_id);
      const { rows } = await client.query(
        `INSERT INTO modifiers (org_id, group_id, name, name_i18n, price_paise, is_default, is_available, sort_order, preference_value)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9)
         RETURNING id, group_id, name, name_i18n, price_paise, is_default, is_available, sort_order, preference_value, preference_value AS "preferenceValue"`,
        [
          orgId,
          dto.group_id,
          dto.name,
          JSON.stringify(dto.name_i18n ?? {}),
          dto.price_paise,
          dto.is_default ?? false,
          dto.is_available ?? true,
          dto.sort_order ?? 0,
          dto.preference_value ?? null,
        ],
      );
      await this._bumpMenuVersion(client, orgId, undefined);
      await this._auditLog(client, orgId, actorId, 'modifiers', (rows[0] as { id: string }).id, 'INSERT', null, dto);
      return rows[0] as Record<string, unknown>;
    });
  }

  async updateModifier(orgId: string, modifierId: string, dto: UpdateModifierDto, actorId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const existing = await client.query(
        `SELECT id, group_id, name, price_paise, is_default, is_available, sort_order, preference_value
         FROM modifiers WHERE org_id = $1 AND id = $2`,
        [orgId, modifierId],
      );
      if (!existing.rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Modifier option not found', 404);

      const sets: string[] = [];
      const params: unknown[] = [orgId, modifierId];

      if (dto.name !== undefined) {
        params.push(dto.name);
        sets.push(`name = $${params.length}`);
      }
      if (dto.name_i18n !== undefined) {
        params.push(JSON.stringify(dto.name_i18n));
        sets.push(`name_i18n = $${params.length}::jsonb`);
      }
      if (dto.price_paise !== undefined) {
        params.push(dto.price_paise);
        sets.push(`price_paise = $${params.length}`);
      }
      if (dto.is_default !== undefined) {
        params.push(dto.is_default);
        sets.push(`is_default = $${params.length}`);
      }
      if (dto.is_available !== undefined) {
        params.push(dto.is_available);
        sets.push(`is_available = $${params.length}`);
      }
      if (dto.sort_order !== undefined) {
        params.push(dto.sort_order);
        sets.push(`sort_order = $${params.length}`);
      }
      if (dto.preference_value !== undefined) {
        params.push(dto.preference_value);
        sets.push(`preference_value = $${params.length}`);
      }

      if (sets.length > 0) {
        await client.query(
          `UPDATE modifiers SET ${sets.join(', ')} WHERE org_id = $1 AND id = $2`,
          params,
        );
        await this._bumpMenuVersion(client, orgId, undefined);
        await this._auditLog(client, orgId, actorId, 'modifiers', modifierId, 'UPDATE', existing.rows[0], dto);
      }

      const updated = await client.query(
        `SELECT id, group_id, name, name_i18n, price_paise, is_default, is_available, sort_order, preference_value, preference_value AS "preferenceValue"
         FROM modifiers WHERE org_id = $1 AND id = $2`,
        [orgId, modifierId],
      );
      return updated.rows[0] as Record<string, unknown>;
    });
  }

  async deleteModifier(orgId: string, modifierId: string, actorId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      const existing = await client.query(
        `SELECT id, group_id, name FROM modifiers WHERE org_id = $1 AND id = $2`,
        [orgId, modifierId],
      );
      if (!existing.rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Modifier option not found', 404);
      await client.query(`DELETE FROM modifiers WHERE org_id = $1 AND id = $2`, [orgId, modifierId]);
      await this._bumpMenuVersion(client, orgId, undefined);
      await this._auditLog(client, orgId, actorId, 'modifiers', modifierId, 'DELETE', existing.rows[0], null);
      return { success: true, id: modifierId };
    });
  }

  async attachModifierGroup(orgId: string, itemId: string, groupId: string, sortOrder: number, actorId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      await client.query(
        `INSERT INTO item_modifier_groups (item_id, group_id, org_id, sort_order)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (item_id, group_id) DO UPDATE SET sort_order = EXCLUDED.sort_order`,
        [itemId, groupId, orgId, sortOrder],
      );
      await this._bumpMenuVersion(client, orgId, undefined);
      await this._auditLog(client, orgId, actorId, 'item_modifier_groups', itemId, 'ATTACH', null, { groupId });
    });
  }

  async detachModifierGroup(orgId: string, itemId: string, groupId: string, actorId: string) {
    return withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);
      await client.query(
        `DELETE FROM item_modifier_groups WHERE item_id = $1 AND group_id = $2 AND org_id = $3`,
        [itemId, groupId, orgId],
      );
      await this._bumpMenuVersion(client, orgId, undefined);
      await this._auditLog(client, orgId, actorId, 'item_modifier_groups', itemId, 'DETACH', null, { groupId });
      return { success: true, itemId, groupId };
    });
  }

  // ─── Public menu (ETag-ready) ─────────────────────────────────────────────────

  async getPublicMenu(orgId: string, outletId?: string): Promise<{
    version: string;
    categories: Record<string, unknown>[];
    items: Record<string, unknown>[];
  }> {
    const cacheKey = `menu:public:${orgId}:${outletId ?? 'all'}`;
    if (process.env['NODE_ENV'] !== 'test') {
      try {
        const cached = await getRedis().get(cacheKey);
        if (cached) {
          return JSON.parse(cached) as {
            version: string;
            categories: Record<string, unknown>[];
            items: Record<string, unknown>[];
          };
        }
      } catch {
        // Fallback cleanly to DB on cache read failure
      }
    }

    const menuData = await withTenantContext(orgId, async (db) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = (db as any).session?.client ?? (db as any);

      const versionRow = await client.query(
        `SELECT version FROM menu_versions WHERE org_id = $1
           AND (outlet_id = $2 OR outlet_id IS NULL)
         ORDER BY (outlet_id IS NOT NULL) DESC LIMIT 1`,
        [orgId, outletId ?? null],
      );
      const version = (versionRow.rows[0] as { version?: string } | undefined)?.version ?? '0';

      const catRes = await client.query(
        `SELECT id, name, name_i18n, sort_order FROM menu_categories
         WHERE org_id = $1 AND is_active = true AND (outlet_id IS NULL OR outlet_id = $2)
         ORDER BY sort_order`,
        [orgId, outletId ?? null],
      );

      const itemRes = await client.query(
        `SELECT mi.id, mi.category_id, mi.name, mi.name_i18n, mi.description_i18n,
                mi.price_paise, mi.veg_type, mi.allergens, mi.is_available,
                mi.sort_order, mi.prep_time_min, mi.spice_level, mi.rating, mi.orders_count,
                mi.allow_half_portion, mi.half_price_paise,
                mi.is_combo, mi.combo_discount_bps, mi.image_url,
                COALESCE(mi.default_serve_timing, 'IMMEDIATE') AS default_serve_timing,
                COALESCE(mi.default_serve_timing, 'IMMEDIATE') AS "defaultServeTiming",
                COALESCE(
                  json_agg(
                    json_build_object('key', im.processed_key, 'thumb', im.thumbnail_key, 'type', im.media_type)
                    ORDER BY im.sort_order
                  ) FILTER (WHERE im.id IS NOT NULL AND im.status = 'READY' AND im.is_active),
                  '[]'
                ) AS media,
                COALESCE(
                  jsonb_agg(DISTINCT
                    jsonb_build_object(
                      'group_id', mg.id,
                      'id', mg.id,
                      'name', COALESCE(mg.name, mg.name_i18n->>'en', ''),
                      'name_i18n', mg.name_i18n,
                      'selection_type', mg.selection_type,
                      'min', COALESCE(mg.min_select, mg.min_selections, 0),
                      'max', COALESCE(mg.max_select, mg.max_selections, 1),
                      'min_select', COALESCE(mg.min_select, mg.min_selections, 0),
                      'max_select', COALESCE(mg.max_select, mg.max_selections, 1),
                      'required', mg.is_required,
                      'is_required', mg.is_required,
                      'sort_order', img.sort_order,
                      'preference_key', mg.preference_key,
                      'preferenceKey', mg.preference_key,
                      'modifiers', (
                        SELECT COALESCE(jsonb_agg(jsonb_build_object(
                          'id', m2.id,
                          'group_id', m2.group_id,
                          'name', COALESCE(m2.name, m2.name_i18n->>'en', ''),
                          'name_i18n', m2.name_i18n,
                          'price_paise', m2.price_paise,
                          'is_default', m2.is_default,
                          'is_available', m2.is_available,
                          'sort_order', m2.sort_order,
                          'preference_value', m2.preference_value,
                          'preferenceValue', m2.preference_value
                        ) ORDER BY m2.sort_order, m2.created_at), '[]'::jsonb)
                        FROM modifiers m2 WHERE m2.group_id = mg.id AND m2.is_available = true
                      )
                    )
                  ) FILTER (WHERE mg.id IS NOT NULL),
                  '[]'::jsonb
                ) AS modifier_groups
         FROM menu_items mi
         LEFT JOIN item_media im ON im.item_id = mi.id
         LEFT JOIN item_modifier_groups img ON img.item_id = mi.id
         LEFT JOIN modifier_groups mg ON mg.id = img.group_id AND mg.is_active = true
         WHERE mi.org_id = $1 AND mi.is_active = true
           AND (mi.outlet_id IS NULL OR mi.outlet_id = $2)
         GROUP BY mi.id
         ORDER BY mi.sort_order, mi.name`,
        [orgId, outletId ?? null],
      );

      const items = itemRes.rows as Record<string, unknown>[];
      await this._hydrateComboComponents(client, orgId, items, true);

      return {
        version,
        categories: catRes.rows as Record<string, unknown>[],
        items,
      };
    });

    if (process.env['NODE_ENV'] !== 'test') {
      try {
        await getRedis().set(cacheKey, JSON.stringify(menuData), 'EX', 30);
      } catch {
        // Ignore cache write failures
      }
    }

    return menuData;
  }

  // ─── Private helpers ─────────────────────────────────────────────────────────

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async _hydrateComboComponents(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client: any,
    orgId: string,
    items: Array<Record<string, unknown>>,
    onlyAvailableModifiers: boolean,
  ): Promise<void> {
    if (items.length === 0) return;
    const itemIds = items.map((i) => String(i['id']));

    const { rows: compRows } = await client.query(
      `SELECT mcc.id,
              mcc.combo_item_id,
              mcc.component_item_id,
              mcc.outlet_id,
              mcc.default_quantity,
              mcc.is_removable,
              mcc.allow_extra_quantity,
              mcc.allow_size_change,
              mcc.sort_order,
              ci.name AS comp_name,
              ci.price_paise AS comp_price_paise,
              ci.veg_type AS comp_veg_type,
              ci.image_url AS comp_image_url,
              ci.is_available AS comp_is_available,
              ci.allow_half_portion AS comp_allow_half_portion,
              ci.half_price_paise AS comp_half_price_paise
       FROM menu_combo_components mcc
       JOIN menu_items ci ON ci.id = mcc.component_item_id AND ci.org_id = mcc.org_id
       WHERE mcc.org_id = $1
         AND mcc.combo_item_id = ANY($2)
         AND ci.is_active = true
       ORDER BY mcc.sort_order ASC, ci.name ASC`,
      [orgId, itemIds],
    );

    const componentItemIds = [
      ...new Set(
        (compRows as Array<Record<string, unknown>>).map((r) => String(r['component_item_id'])),
      ),
    ];
    const groupsByComponentId = new Map<string, Array<Record<string, unknown>>>();

    if (componentItemIds.length > 0) {
      const availClause = onlyAvailableModifiers ? 'AND m2.is_available = true' : '';
      const { rows: modGroupRows } = await client.query(
        `SELECT img.item_id AS component_item_id,
                mg.id,
                mg.id AS group_id,
                COALESCE(mg.name, mg.name_i18n->>'en', '') AS name,
                mg.name_i18n,
                mg.selection_type,
                COALESCE(mg.min_select, mg.min_selections, 0) AS min_select,
                COALESCE(mg.max_select, mg.max_selections, 1) AS max_select,
                mg.is_required,
                img.sort_order,
                mg.preference_key,
                (
                  SELECT COALESCE(jsonb_agg(jsonb_build_object(
                    'id', m2.id,
                    'group_id', m2.group_id,
                    'name', COALESCE(m2.name, m2.name_i18n->>'en', ''),
                    'name_i18n', m2.name_i18n,
                    'price_paise', m2.price_paise,
                    'pricePaise', m2.price_paise,
                    'is_default', m2.is_default,
                    'isDefault', m2.is_default,
                    'is_available', m2.is_available,
                    'isAvailable', m2.is_available,
                    'sort_order', m2.sort_order,
                    'preference_value', m2.preference_value,
                    'preferenceValue', m2.preference_value
                  ) ORDER BY m2.sort_order, m2.created_at), '[]'::jsonb)
                  FROM modifiers m2 WHERE m2.group_id = mg.id ${availClause}
                ) AS options
         FROM item_modifier_groups img
         JOIN modifier_groups mg ON mg.id = img.group_id AND mg.org_id = img.org_id AND mg.is_active = true
         WHERE img.org_id = $1 AND img.item_id = ANY($2)
         ORDER BY img.sort_order ASC, mg.name ASC`,
        [orgId, componentItemIds],
      );

      for (const g of modGroupRows as Array<Record<string, unknown>>) {
        const compId = String(g['component_item_id']);
        const opts = Array.isArray(g['options']) ? g['options'] : [];
        const hydratedGroup = {
          id: g['id'],
          groupId: g['group_id'],
          name: g['name'],
          name_i18n: g['name_i18n'],
          selectionType: g['selection_type'],
          selection_type: g['selection_type'],
          minSelect: Number(g['min_select'] ?? 0),
          maxSelect: Number(g['max_select'] ?? 1),
          isRequired: Boolean(g['is_required']),
          sortOrder: Number(g['sort_order'] ?? 0),
          preferenceKey: (g['preference_key'] as string | null) ?? null,
          preference_key: (g['preference_key'] as string | null) ?? null,
          options: opts,
          modifiers: opts,
        };
        const arr = groupsByComponentId.get(compId) ?? [];
        arr.push(hydratedGroup);
        groupsByComponentId.set(compId, arr);
      }
    }

    const componentsByComboId = new Map<string, Array<Record<string, unknown>>>();
    for (const r of compRows as Array<Record<string, unknown>>) {
      const comboId = String(r['combo_item_id']);
      const compId = String(r['component_item_id']);
      const modGroups = groupsByComponentId.get(compId) ?? [];
      const hydratedComponent = {
        id: r['id'],
        comboItemId: comboId,
        componentItemId: compId,
        outletId: r['outlet_id'],
        defaultQuantity: Number(r['default_quantity'] ?? 1),
        isRemovable: Boolean(r['is_removable']),
        allowExtraQuantity: Boolean(r['allow_extra_quantity']),
        allowSizeChange: Boolean(r['allow_size_change']),
        sortOrder: Number(r['sort_order'] ?? 0),
        menuItem: {
          id: compId,
          name: r['comp_name'],
          pricePaise: Number(r['comp_price_paise']),
          allowHalfPortion: Boolean(r['comp_allow_half_portion']),
          halfPricePaise: r['comp_half_price_paise'] != null ? Number(r['comp_half_price_paise']) : null,
          dietaryType: r['comp_veg_type'],
          vegType: r['comp_veg_type'],
          imageUrl: (r['comp_image_url'] as string | null) ?? null,
          isAvailable: r['comp_is_available'] !== false,
          modifierGroups: modGroups,
        },
      };
      const arr = componentsByComboId.get(comboId) ?? [];
      arr.push(hydratedComponent);
      componentsByComboId.set(comboId, arr);
    }

    for (const item of items) {
      const id = String(item['id']);
      const hydrated = componentsByComboId.get(id) ?? [];
      item['isCombo'] = Boolean(item['is_combo']) || hydrated.length > 0;
      item['comboDiscountBps'] = Number(item['combo_discount_bps'] ?? 1000);
      item['comboComponents'] = hydrated;
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async _replaceComboComponents(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client: any,
    orgId: string,
    comboItemId: string,
    preferredOutletId: string | null | undefined,
    components: ComboComponentInput[],
  ): Promise<void> {
    const seen = new Set<string>();
    for (const c of components) {
      if (c.component_item_id === comboItemId) {
        throw domainError(ErrorCode.VALIDATION_ERROR, 'A combo cannot contain itself as a component.', 400);
      }
      if (seen.has(c.component_item_id)) {
        throw domainError(ErrorCode.VALIDATION_ERROR, 'Duplicate component_item_id in combo components.', 400);
      }
      seen.add(c.component_item_id);
    }

    if (components.length > 0) {
      const compIds = components.map((c) => c.component_item_id);
      const { rows: found } = await client.query(
        `SELECT id, is_combo FROM menu_items WHERE org_id = $1 AND id = ANY($2) AND is_active = true`,
        [orgId, compIds],
      );
      const foundMap = new Map(
        (found as Array<{ id: string; is_combo: boolean }>).map((r) => [r.id, r]),
      );
      for (const compId of compIds) {
        const rec = foundMap.get(compId);
        if (!rec) {
          throw domainError(ErrorCode.NOT_FOUND, `Component menu item ${compId} not found in this organization.`, 404);
        }
        if (rec.is_combo) {
          throw domainError(ErrorCode.VALIDATION_ERROR, 'Nested combos are not allowed as combo components.', 400);
        }
      }
    }

    let resolvedOutletId = preferredOutletId ?? null;
    if (!resolvedOutletId) {
      const { rows: outletRows } = await client.query(
        `SELECT id FROM outlets WHERE org_id = $1 AND is_active = true ORDER BY created_at ASC LIMIT 1`,
        [orgId],
      );
      resolvedOutletId = (outletRows[0] as { id: string } | undefined)?.id ?? null;
    }
    if (!resolvedOutletId && components.length > 0) {
      throw domainError(ErrorCode.VALIDATION_ERROR, 'An active outlet is required to save combo components.', 400);
    }

    await client.query(
      `DELETE FROM menu_combo_components WHERE org_id = $1 AND combo_item_id = $2`,
      [orgId, comboItemId],
    );

    for (let idx = 0; idx < components.length; idx++) {
      const c = components[idx]!;
      await client.query(
        `INSERT INTO menu_combo_components
           (org_id, outlet_id, combo_item_id, component_item_id, default_quantity, is_removable, allow_extra_quantity, allow_size_change, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          orgId,
          resolvedOutletId,
          comboItemId,
          c.component_item_id,
          c.default_quantity,
          c.is_removable,
          c.allow_extra_quantity,
          c.allow_size_change,
          c.sort_order ?? idx,
        ],
      );
    }

    if (components.length > 0) {
      await client.query(
        `UPDATE menu_items SET is_combo = true, updated_at = now() WHERE id = $1 AND org_id = $2`,
        [comboItemId, orgId],
      );
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async _findCategory(client: any, id: string): Promise<Record<string, unknown>> {
    const { rows } = await client.query(
      `SELECT id, outlet_id, name FROM menu_categories WHERE id = $1`,
      [id],
    );
    if (!rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Category not found', 404);
    return rows[0] as Record<string, unknown>;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async _findItem(client: any, id: string): Promise<Record<string, unknown>> {
    const { rows } = await client.query(
      `SELECT id, outlet_id, is_available FROM menu_items WHERE id = $1`,
      [id],
    );
    if (!rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Menu item not found', 404);
    return rows[0] as Record<string, unknown>;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async _bumpMenuVersion(client: any, orgId: string, outletId: string | undefined) {
    if (outletId) {
      await client.query(
        `INSERT INTO menu_versions (org_id, outlet_id, version, updated_at)
         VALUES ($1, $2, 1, now())
         ON CONFLICT (org_id, outlet_id) DO UPDATE
           SET version = menu_versions.version + 1, updated_at = now()`,
        [orgId, outletId],
      );
    } else {
      const { rows } = await client.query(
        `SELECT id FROM outlets WHERE org_id = $1`,
        [orgId],
      );
      for (const outlet of rows) {
        await client.query(
          `INSERT INTO menu_versions (org_id, outlet_id, version, updated_at)
           VALUES ($1, $2, 1, now())
           ON CONFLICT (org_id, outlet_id) DO UPDATE
             SET version = menu_versions.version + 1, updated_at = now()`,
          [orgId, (outlet as { id: string }).id],
        );
      }
    }
    if (process.env['NODE_ENV'] !== 'test') {
      try {
        const redis = getRedis();
        const keys = [`menu:public:${orgId}:all`];
        if (outletId) {
          keys.push(`menu:public:${orgId}:${outletId}`);
        } else {
          const { rows: outletRows } = await client.query(
            `SELECT id FROM outlets WHERE org_id = $1`,
            [orgId],
          );
          for (const out of outletRows) {
            keys.push(`menu:public:${orgId}:${(out as { id: string }).id}`);
          }
        }
        await redis.del(...keys);
      } catch {
        // Best-effort cache invalidation
      }
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async _auditLog(client: any, orgId: string, actorId: string,
    table: string, rowId: string, action: string, before: unknown, after: unknown) {
    const validActor =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actorId)
        ? actorId
        : null;
    await client.query(
      `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
       VALUES ($1, $2, 'staff', $3, $4, $5, $6::jsonb)`,
      [
        orgId,
        validActor,
        action,
        table,
        rowId,
        JSON.stringify({ before, after }),
      ],
    );
  }
}

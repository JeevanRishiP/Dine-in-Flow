import type { PoolClient } from 'pg';

export interface OrderPreferenceSyncCandidate {
  customer_id?: string | null;
  diner_profile_id?: string | null;
  save_preferences_to_profile?: boolean | null;
}

/**
 * Merges preference-linked modifiers from a completed PAID order into the
 * authenticated customer's active `diner_profiles.preferences` JSONB.
 *
 * Only runs when `orderMeta.save_preferences_to_profile === true` and
 * `orderMeta.customer_id` is present (defense-in-depth with RLS `app.customer_id`).
 */
export async function syncOrderPreferencesToDinerProfileInTx(
  db: PoolClient,
  orgId: string,
  orderId: string,
  orderMeta?: OrderPreferenceSyncCandidate,
): Promise<void> {
  if (!orderMeta?.save_preferences_to_profile || !orderMeta.customer_id) {
    return;
  }

  const customerId = orderMeta.customer_id;
  const orderProfileId = orderMeta.diner_profile_id ?? null;

  const { rows: itemRows } = await db.query<{
    diner_profile_id: string | null;
    modifiers: Array<{ modifier_id?: string }> | null;
    combo_selections: Array<{
      plates?: Array<{
        diner_profile_id?: string | null;
        modifier_ids?: string[];
      }>;
    }> | null;
  }>(
    `SELECT diner_profile_id, modifiers, combo_selections
     FROM order_items
     WHERE order_id = $1 AND org_id = $2`,
    [orderId, orgId],
  );

  const modifierIdsByProfile = new Map<string, Set<string>>();
  const addModifierForProfile = (profileId: string | null | undefined, modId: string | undefined) => {
    if (!profileId || !modId) return;
    const set = modifierIdsByProfile.get(profileId) ?? new Set<string>();
    set.add(modId);
    modifierIdsByProfile.set(profileId, set);
  };

  for (const item of itemRows) {
    const itemProfileId = item.diner_profile_id ?? orderProfileId;
    if (Array.isArray(item.modifiers)) {
      for (const m of item.modifiers) {
        addModifierForProfile(itemProfileId, m?.modifier_id);
      }
    }
    if (Array.isArray(item.combo_selections)) {
      for (const comp of item.combo_selections) {
        if (Array.isArray(comp?.plates)) {
          for (const plate of comp.plates) {
            const plateProfileId = plate?.diner_profile_id ?? itemProfileId;
            if (Array.isArray(plate?.modifier_ids)) {
              for (const modId of plate.modifier_ids) {
                addModifierForProfile(plateProfileId, modId);
              }
            }
          }
        }
      }
    }
  }

  if (modifierIdsByProfile.size === 0) return;

  const allModifierIds = [
    ...new Set([...modifierIdsByProfile.values()].flatMap((s) => [...s])),
  ];
  if (allModifierIds.length === 0) return;

  const { rows: linkedMods } = await db.query<{
    modifier_id: string;
    preference_key: string | null;
    preference_value: string | null;
    selection_type: string;
  }>(
    `SELECT m.id AS modifier_id,
            mg.preference_key,
            m.preference_value,
            mg.selection_type
     FROM modifiers m
     JOIN modifier_groups mg ON mg.id = m.group_id AND mg.org_id = m.org_id
     WHERE m.org_id = $1
       AND m.id = ANY($2)
       AND mg.preference_key IS NOT NULL
       AND m.preference_value IS NOT NULL`,
    [orgId, allModifierIds],
  );

  if (linkedMods.length === 0) return;

  const modLookup = new Map(linkedMods.map((r) => [r.modifier_id, r]));

  // Set transaction-local customer context so RLS on diner_profiles permits updating owned rows
  await db.query(`SELECT set_config('app.customer_id', $1, true)`, [customerId]);

  for (const [profileId, modIds] of modifierIdsByProfile.entries()) {
    const patch: Record<string, string | string[]> = {};
    const multiAccumulator = new Map<string, string[]>();

    for (const modId of modIds) {
      const link = modLookup.get(modId);
      if (!link || !link.preference_key || !link.preference_value) continue;

      if (link.selection_type === 'SINGLE') {
        patch[link.preference_key] = link.preference_value;
      } else {
        const list = multiAccumulator.get(link.preference_key) ?? [];
        if (!list.includes(link.preference_value)) {
          list.push(link.preference_value);
        }
        multiAccumulator.set(link.preference_key, list);
      }
    }

    for (const [key, values] of multiAccumulator.entries()) {
      patch[key] = values.length === 1 ? values[0]! : values;
    }

    if (Object.keys(patch).length === 0) continue;

    await db.query(
      `UPDATE diner_profiles
       SET preferences = COALESCE(preferences, '{}'::jsonb) || $4::jsonb,
           updated_at = now()
       WHERE org_id = $1 AND id = $2 AND customer_id = $3`,
      [orgId, profileId, customerId, JSON.stringify(patch)],
    );
  }
}

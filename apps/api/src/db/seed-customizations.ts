/**
 * Idempotent, multi-tenant seed & backfill script for:
 *  1. Tagging existing modifier_groups & modifiers with canonical preference_key / preference_value
 *  2. Creating & attaching profile-linked modifier groups (OIL_LEVEL, BUTTER_FINISHING,
 *     SERVING_TEMP, LESS_SALT, NO_ONION_GARLIC, EXTRA_ONION, CORIANDER_PREF, SPICE_LEVEL)
 *  3. Populating menu_combo_components for every seeded combo dish using real constituent menu_items
 *
 * Invariants:
 *  - Integer paise pricing only
 *  - Strict Veg / Non-Veg dietary isolation
 *  - Safe to execute repeatedly (`pnpm --filter @dineflow/api db:seed:customizations`)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { PreferenceKey } from '@dineflow/contracts';

const NAMESPACE_UUID = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d';

function deterministicUuid(seed: string): string {
  const nsBytes = Buffer.from(NAMESPACE_UUID.replace(/-/g, ''), 'hex');
  const hash = crypto
    .createHash('sha1')
    .update(nsBytes)
    .update(seed, 'utf8')
    .digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function loadEnvIfNeeded() {
  if (process.env['DATABASE_URL']) return;
  const candidatePaths = [
    path.resolve(__dirname, '../../.env'),
    path.resolve(__dirname, '../../../../.env'),
    path.resolve(process.cwd(), '.env'),
  ];
  for (const envPath of candidatePaths) {
    if (!fs.existsSync(envPath)) continue;
    const content = fs.readFileSync(envPath, 'utf8');
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim();
      const val = line.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
      if (!(key in process.env)) {
        process.env[key] = val;
      }
    }
    if (process.env['DATABASE_URL']) break;
  }
}

function inferPreferenceKeyFromGroupName(name: string): PreferenceKey | null {
  const n = name.toLowerCase();
  if (n.includes('spice') || n.includes('heat') || n.includes('mirch')) return PreferenceKey.SPICE_LEVEL;
  if (n.includes('oil')) return PreferenceKey.OIL_LEVEL;
  if (n.includes('butter') || n.includes('ghee')) return PreferenceKey.BUTTER_FINISHING;
  if (n.includes('temp')) return PreferenceKey.SERVING_TEMP;
  if (n.includes('sweet') || n.includes('sugar')) return PreferenceKey.SWEETNESS_LEVEL;
  if (n.includes('no onion') || n.includes('jain')) return PreferenceKey.NO_ONION_GARLIC;
  if (n.includes('extra onion') || n.includes('onion garnish')) return PreferenceKey.EXTRA_ONION;
  if (n.includes('salt')) return PreferenceKey.LESS_SALT;
  if (n.includes('coriander') || n.includes('dhania')) return PreferenceKey.CORIANDER_PREF;
  if (n.includes('cream')) return PreferenceKey.CREAM_RICHNESS;
  if (n.includes('gravy') || n.includes('consistency')) return PreferenceKey.GRAVY_CONSISTENCY;
  if (n.includes('roast') || n.includes('crisp') || n.includes('char') || n.includes('texture')) {
    return PreferenceKey.ROAST_TEXTURE;
  }
  if (n.includes('ginger') || n.includes('garlic')) return PreferenceKey.GARLIC_GINGER;
  if (n.includes('ice')) return PreferenceKey.ICE_LEVEL;
  if (n.includes('kid')) return PreferenceKey.KIDS_SAFE;
  return null;
}

function inferPreferenceValue(key: PreferenceKey, optionName: string): string | null {
  const n = optionName.toLowerCase();
  switch (key) {
    case PreferenceKey.SPICE_LEVEL:
      if (n.includes('extra') || n.includes('fiery') || n.includes('double')) return 'EXTRA_HOT';
      if (n.includes('mild') || n.includes('low') || n.includes('kid') || n.includes('none')) return 'MILD';
      if (n.includes('hot') || n.includes('spicy') || n.includes('high')) return 'HOT';
      if (n.includes('medium') || n.includes('regular') || n.includes('standard')) return 'MEDIUM';
      return null;
    case PreferenceKey.OIL_LEVEL:
      if (n.includes('less') || n.includes('low') || n.includes('light')) return 'LESS_OIL';
      if (n.includes('rich') || n.includes('extra')) return 'RICH_OIL';
      if (n.includes('regular') || n.includes('normal')) return 'REGULAR_OIL';
      return null;
    case PreferenceKey.BUTTER_FINISHING:
      if (n.includes('no')) return 'NO_BUTTER';
      if (n.includes('light') || n.includes('less')) return 'LIGHT_BUTTER';
      if (n.includes('extra')) return 'EXTRA_BUTTER';
      if (n.includes('regular') || n.includes('normal')) return 'REGULAR_BUTTER';
      return null;
    case PreferenceKey.SERVING_TEMP:
      if (n.includes('piping') || n.includes('steaming') || n.includes('hot')) return 'PIPING_HOT';
      if (n.includes('warm')) return 'WARM';
      if (n.includes('chill') || n.includes('cold')) return 'CHILLED';
      if (n.includes('room')) return 'ROOM_TEMP';
      return null;
    case PreferenceKey.SWEETNESS_LEVEL:
      if (n.includes('no sugar') || n.includes('sugar free') || n.includes('unsweet')) return 'SUGAR_FREE';
      if (n.includes('less')) return 'LESS_SWEET';
      if (n.includes('jaggery') || n.includes('gud')) return 'JAGGERY';
      if (n.includes('extra') || n.includes('more')) return 'EXTRA_SWEET';
      if (n.includes('regular') || n.includes('normal')) return 'REGULAR_SWEET';
      return null;
    case PreferenceKey.ICE_LEVEL:
      if (n.includes('no ice') || n.includes('without ice')) return 'NO_ICE';
      if (n.includes('less') || n.includes('light')) return 'LESS_ICE';
      if (n.includes('regular') || n.includes('normal') || n.includes('chilled')) return 'REGULAR_ICE';
      return null;
    case PreferenceKey.ROAST_TEXTURE:
      if (n.includes('soft') || n.includes('light')) return 'SOFT';
      if (n.includes('crisp') || n.includes('well') || n.includes('char')) return 'CRISPY_WELL_DONE';
      if (n.includes('regular') || n.includes('medium')) return 'REGULAR';
      return null;
    case PreferenceKey.CREAM_RICHNESS:
      if (n.includes('no')) return 'NO_CREAM';
      if (n.includes('light') || n.includes('less')) return 'LIGHT_CREAM';
      if (n.includes('extra')) return 'EXTRA_CREAM';
      if (n.includes('regular')) return 'REGULAR_CREAM';
      return null;
    case PreferenceKey.GRAVY_CONSISTENCY:
      if (n.includes('thick')) return 'THICK';
      if (n.includes('thin') || n.includes('light')) return 'THIN';
      if (n.includes('medium') || n.includes('regular')) return 'MEDIUM';
      return null;
    case PreferenceKey.GARLIC_GINGER:
      if (n.includes('no ginger')) return 'NO_GINGER';
      if (n.includes('light')) return 'LIGHT_GARLIC_GINGER';
      if (n.includes('extra')) return 'EXTRA_GARLIC';
      return null;
    case PreferenceKey.CORIANDER_PREF:
      if (n.includes('no')) return 'NO_CORIANDER';
      if (n.includes('extra')) return 'EXTRA_CORIANDER';
      if (n.includes('regular')) return 'REGULAR_CORIANDER';
      return null;
    case PreferenceKey.LESS_SALT:
      return n.includes('less') || n.includes('low') || n.includes('yes') ? 'YES' : 'NO';
    case PreferenceKey.NO_ONION_GARLIC:
      return n.includes('no onion') || n.includes('jain') || n.includes('yes') ? 'YES' : 'NO';
    case PreferenceKey.EXTRA_ONION:
      return n.includes('extra') || n.includes('yes') ? 'YES' : 'NO';
    case PreferenceKey.KIDS_SAFE:
      return n.includes('kid') || n.includes('yes') ? 'YES' : 'NO';
    default:
      return null;
  }
}

interface SeedGroupSpec {
  slug: string;
  name: string;
  preferenceKey: PreferenceKey;
  selectionType: 'SINGLE' | 'MULTI';
  options: Array<{
    slug: string;
    name: string;
    pricePaise: number;
    isDefault: boolean;
    preferenceValue: string;
  }>;
  matchesItem: (item: MenuItemRow, catName: string) => boolean;
}

interface MenuItemRow {
  id: string;
  name: string;
  outlet_id: string | null;
  veg_type: 'VEG' | 'NON_VEG' | 'EGG' | 'VEGAN';
  is_combo: boolean;
  price_paise: number;
  category_name: string | null;
}

const isBeverageOrDessert = (catName: string, itemName: string) => {
  const c = catName.toLowerCase();
  const i = itemName.toLowerCase();
  return (
    c.includes('beverage') ||
    c.includes('drink') ||
    c.includes('shake') ||
    c.includes('dessert') ||
    c.includes('sweet') ||
    i.includes('lassi') ||
    i.includes('chaas') ||
    i.includes('soda') ||
    i.includes('coffee') ||
    i.includes('chai') ||
    i.includes('tea') ||
    i.includes('shake') ||
    i.includes('jamun') ||
    i.includes('rasmalai') ||
    i.includes('kulfi') ||
    i.includes('sundae')
  );
};

const isCurryOrBiryaniOrStarterOrDosa = (catName: string, itemName: string) => {
  const c = catName.toLowerCase();
  const i = itemName.toLowerCase();
  if (c.includes('combo') || c.includes('bread') || isBeverageOrDessert(catName, itemName)) {
    return false;
  }
  return (
    c.includes('main') ||
    c.includes('curry') ||
    c.includes('biryani') ||
    c.includes('rice') ||
    c.includes('starter') ||
    c.includes('appetizer') ||
    c.includes('south indian') ||
    i.includes('dosa') ||
    i.includes('tikka') ||
    i.includes('kebab') ||
    i.includes('masala') ||
    i.includes('dal') ||
    i.includes('biryani') ||
    i.includes('curry') ||
    i.includes('korma')
  );
};

const NEW_PROFILE_LINKED_GROUPS: SeedGroupSpec[] = [
  {
    slug: 'spice_level',
    name: 'Spice Level',
    preferenceKey: PreferenceKey.SPICE_LEVEL,
    selectionType: 'SINGLE',
    options: [
      { slug: 'mild', name: 'Mild', pricePaise: 0, isDefault: false, preferenceValue: 'MILD' },
      { slug: 'medium', name: 'Medium Spice', pricePaise: 0, isDefault: true, preferenceValue: 'MEDIUM' },
      { slug: 'spicy', name: 'Spicy', pricePaise: 0, isDefault: false, preferenceValue: 'HOT' },
      { slug: 'extra_spicy', name: 'Extra Hot', pricePaise: 0, isDefault: false, preferenceValue: 'EXTRA_HOT' },
    ],
    matchesItem: (item, cat) => isCurryOrBiryaniOrStarterOrDosa(cat, item.name) || cat.toLowerCase().includes('burger'),
  },
  {
    slug: 'oil_level',
    name: 'Oil Level',
    preferenceKey: PreferenceKey.OIL_LEVEL,
    selectionType: 'SINGLE',
    options: [
      { slug: 'less_oil', name: 'Less Oil', pricePaise: 0, isDefault: false, preferenceValue: 'LESS_OIL' },
      { slug: 'regular_oil', name: 'Regular Oil', pricePaise: 0, isDefault: true, preferenceValue: 'REGULAR_OIL' },
      { slug: 'rich_oil', name: 'Rich', pricePaise: 0, isDefault: false, preferenceValue: 'RICH_OIL' },
    ],
    matchesItem: (item, cat) => isCurryOrBiryaniOrStarterOrDosa(cat, item.name),
  },
  {
    slug: 'butter_finishing',
    name: 'Butter / Ghee Finishing',
    preferenceKey: PreferenceKey.BUTTER_FINISHING,
    selectionType: 'SINGLE',
    options: [
      { slug: 'no_butter', name: 'No Butter', pricePaise: 0, isDefault: false, preferenceValue: 'NO_BUTTER' },
      { slug: 'light_butter', name: 'Light Butter', pricePaise: 0, isDefault: false, preferenceValue: 'LIGHT_BUTTER' },
      { slug: 'regular_butter', name: 'Regular', pricePaise: 0, isDefault: true, preferenceValue: 'REGULAR_BUTTER' },
      { slug: 'extra_butter', name: 'Extra Butter / Ghee', pricePaise: 3500, isDefault: false, preferenceValue: 'EXTRA_BUTTER' },
    ],
    matchesItem: (item, cat) => {
      if (item.veg_type === 'VEGAN' || item.is_combo) return false;
      const c = cat.toLowerCase();
      const i = item.name.toLowerCase();
      if (isBeverageOrDessert(cat, item.name)) return false;
      return (
        c.includes('main') ||
        c.includes('curry') ||
        c.includes('bread') ||
        i.includes('dal') ||
        i.includes('naan') ||
        i.includes('roti') ||
        i.includes('paratha') ||
        i.includes('kulcha') ||
        i.includes('dosa') ||
        i.includes('butter') ||
        i.includes('paneer')
      );
    },
  },
  {
    slug: 'serving_temp',
    name: 'Serving Temperature',
    preferenceKey: PreferenceKey.SERVING_TEMP,
    selectionType: 'SINGLE',
    options: [
      { slug: 'piping_hot', name: 'Piping Hot', pricePaise: 0, isDefault: true, preferenceValue: 'PIPING_HOT' },
      { slug: 'warm', name: 'Warm', pricePaise: 0, isDefault: false, preferenceValue: 'WARM' },
    ],
    matchesItem: (item, cat) => {
      if (item.is_combo) return false;
      const c = cat.toLowerCase();
      const i = item.name.toLowerCase();
      if (i.includes('lassi') || i.includes('chaas') || i.includes('soda') || i.includes('kulfi') || i.includes('shake') || i.includes('sundae') || i.includes('ice')) {
        return false;
      }
      return (
        c.includes('main') ||
        c.includes('curry') ||
        c.includes('soup') ||
        i.includes('coffee') ||
        i.includes('chai') ||
        i.includes('tea') ||
        i.includes('gulab jamun')
      );
    },
  },
  {
    slug: 'less_salt',
    name: 'Salt Preference',
    preferenceKey: PreferenceKey.LESS_SALT,
    selectionType: 'SINGLE',
    options: [
      { slug: 'regular_salt', name: 'Regular Salt', pricePaise: 0, isDefault: true, preferenceValue: 'NO' },
      { slug: 'less_salt', name: 'Less Salt', pricePaise: 0, isDefault: false, preferenceValue: 'YES' },
    ],
    matchesItem: (item, cat) => isCurryOrBiryaniOrStarterOrDosa(cat, item.name),
  },
  {
    slug: 'no_onion_garlic',
    name: 'Onion & Garlic Preparation',
    preferenceKey: PreferenceKey.NO_ONION_GARLIC,
    selectionType: 'SINGLE',
    options: [
      { slug: 'standard_prep', name: 'Regular Prep', pricePaise: 0, isDefault: true, preferenceValue: 'NO' },
      { slug: 'no_onion_garlic', name: 'No Onion / No Garlic (Jain Prep)', pricePaise: 0, isDefault: false, preferenceValue: 'YES' },
    ],
    matchesItem: (item, cat) =>
      (item.veg_type === 'VEG' || item.veg_type === 'VEGAN') &&
      isCurryOrBiryaniOrStarterOrDosa(cat, item.name) &&
      !item.name.toLowerCase().includes('garlic'),
  },
  {
    slug: 'extra_onion',
    name: 'Onion Garnish',
    preferenceKey: PreferenceKey.EXTRA_ONION,
    selectionType: 'SINGLE',
    options: [
      { slug: 'regular_onion', name: 'Regular Onion', pricePaise: 0, isDefault: true, preferenceValue: 'NO' },
      { slug: 'extra_onion', name: 'Extra Onion', pricePaise: 0, isDefault: false, preferenceValue: 'YES' },
    ],
    matchesItem: (item, cat) => isCurryOrBiryaniOrStarterOrDosa(cat, item.name),
  },
  {
    slug: 'coriander_pref',
    name: 'Coriander Garnish',
    preferenceKey: PreferenceKey.CORIANDER_PREF,
    selectionType: 'SINGLE',
    options: [
      { slug: 'no_coriander', name: 'No Coriander', pricePaise: 0, isDefault: false, preferenceValue: 'NO_CORIANDER' },
      { slug: 'regular_coriander', name: 'Regular Coriander', pricePaise: 0, isDefault: true, preferenceValue: 'REGULAR_CORIANDER' },
      { slug: 'extra_coriander', name: 'Extra Coriander', pricePaise: 0, isDefault: false, preferenceValue: 'EXTRA_CORIANDER' },
    ],
    matchesItem: (item, cat) => isCurryOrBiryaniOrStarterOrDosa(cat, item.name),
  },
];

interface ComboRecipeEntry {
  namePatterns: RegExp[];
  qty: number;
  isRemovable?: boolean;
  allowExtraQuantity?: boolean;
  allowSizeChange?: boolean;
}

const COMBO_BLUEPRINTS: Array<{ match: RegExp; components: ComboRecipeEntry[] }> = [
  {
    match: /classic north indian curry duo/i,
    components: [
      { namePatterns: [/butter chicken/i], qty: 1, isRemovable: false, allowExtraQuantity: true, allowSizeChange: true },
      { namePatterns: [/dal makhani/i], qty: 1, isRemovable: true, allowExtraQuantity: true, allowSizeChange: true },
      { namePatterns: [/butter naan/i, /garlic naan/i, /tandoori roti/i], qty: 2, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
      { namePatterns: [/masala chaas/i, /fresh lime soda/i], qty: 2, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
      { namePatterns: [/gulab jamun/i, /rasmalai/i], qty: 2, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
    ],
  },
  {
    match: /solo executive biryani box/i,
    components: [
      { namePatterns: [/hyderabadi chicken dum biryani/i, /chicken.*biryani/i], qty: 1, isRemovable: false, allowExtraQuantity: true, allowSizeChange: true },
      { namePatterns: [/masala chaas/i, /fresh lime soda/i], qty: 1, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
      { namePatterns: [/gulab jamun/i, /rasmalai/i], qty: 1, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
    ],
  },
  {
    match: /delhi highway veg thali/i,
    components: [
      { namePatterns: [/paneer butter masala/i, /paneer tikka/i], qty: 1, isRemovable: false, allowExtraQuantity: true, allowSizeChange: true },
      { namePatterns: [/dal makhani/i], qty: 1, isRemovable: true, allowExtraQuantity: true, allowSizeChange: true },
      { namePatterns: [/butter naan/i, /tandoori roti/i], qty: 2, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
      { namePatterns: [/masala chaas/i, /mango lassi/i], qty: 1, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
      { namePatterns: [/gulab jamun/i], qty: 2, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
    ],
  },
  {
    match: /awadhi.*feast|family feast/i,
    components: [
      { namePatterns: [/awadhi gosht/i, /mutton biryani/i, /rogan josh/i], qty: 1, isRemovable: false, allowExtraQuantity: true, allowSizeChange: true },
      { namePatterns: [/chicken tikka/i, /butter chicken/i], qty: 1, isRemovable: true, allowExtraQuantity: true, allowSizeChange: true },
      { namePatterns: [/garlic naan/i, /butter naan/i], qty: 2, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
      { namePatterns: [/gulab jamun/i, /rasmalai/i], qty: 2, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
    ],
  },
  {
    match: /paneer.*naan|veg.*duo/i,
    components: [
      { namePatterns: [/paneer butter masala/i], qty: 1, isRemovable: false, allowExtraQuantity: true, allowSizeChange: true },
      { namePatterns: [/dal makhani/i], qty: 1, isRemovable: true, allowExtraQuantity: true, allowSizeChange: true },
      { namePatterns: [/garlic naan/i, /butter naan/i], qty: 2, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
    ],
  },
  {
    match: /tandoori|grill|kebab/i,
    components: [
      { namePatterns: [/chicken tikka/i], qty: 1, isRemovable: false, allowExtraQuantity: true, allowSizeChange: true },
      { namePatterns: [/paneer tikka/i, /hara bhara kebab/i], qty: 1, isRemovable: true, allowExtraQuantity: true, allowSizeChange: true },
      { namePatterns: [/butter naan/i, /masala chaas/i], qty: 2, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
    ],
  },
  {
    match: /classic combo/i,
    components: [
      { namePatterns: [/classic smash burger/i], qty: 1, isRemovable: false, allowExtraQuantity: true, allowSizeChange: true },
      { namePatterns: [/classic salted fries/i, /fries/i], qty: 1, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
      { namePatterns: [/classic chocolate shake/i, /shake/i], qty: 1, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
    ],
  },
  {
    match: /double beast combo/i,
    components: [
      { namePatterns: [/double stack beast/i], qty: 1, isRemovable: false, allowExtraQuantity: true, allowSizeChange: true },
      { namePatterns: [/classic salted fries/i, /fries/i], qty: 1, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
      { namePatterns: [/classic chocolate shake/i, /shake/i], qty: 1, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
    ],
  },
  {
    match: /chicken combo/i,
    components: [
      { namePatterns: [/crispy chicken classic/i], qty: 1, isRemovable: false, allowExtraQuantity: true, allowSizeChange: true },
      { namePatterns: [/classic salted fries/i, /fries/i], qty: 1, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
      { namePatterns: [/classic chocolate shake/i, /shake/i], qty: 1, isRemovable: true, allowExtraQuantity: true, allowSizeChange: false },
    ],
  },
];

function isDietaryCompatible(
  parentVeg: MenuItemRow['veg_type'],
  componentVeg: MenuItemRow['veg_type'],
): boolean {
  if (parentVeg === 'VEGAN') return componentVeg === 'VEGAN';
  if (parentVeg === 'VEG') return componentVeg === 'VEG' || componentVeg === 'VEGAN';
  if (parentVeg === 'EGG') return componentVeg !== 'NON_VEG';
  return true;
}

async function seedCustomizations(): Promise<void> {
  loadEnvIfNeeded();
  const databaseUrl =
    process.env['DATABASE_URL'] || 'postgres://postgres:postgres@localhost:5433/dineflow_dev';

  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();

  let totalTaggedGroups = 0;
  let totalTaggedOptions = 0;
  let totalUpsertedGroups = 0;
  let totalAttachedLinks = 0;
  let totalComboComponents = 0;

  try {
    const { rows: orgs } = await client.query<{ id: string; name: string }>(
      `SELECT id, name FROM organizations WHERE is_active = true ORDER BY created_at ASC`,
    );

    for (const org of orgs) {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.org_id', $1, true)`, [org.id]);
      await client.query(`SELECT set_config('app.role', 'owner', true)`);

      try {
        const { rows: outlets } = await client.query<{ id: string }>(
          `SELECT id FROM outlets WHERE org_id = $1 AND is_active = true ORDER BY created_at ASC`,
          [org.id],
        );
        const primaryOutletId = outlets[0]?.id ?? null;
        if (!primaryOutletId) {
          await client.query('COMMIT');
          continue;
        }

        // 1. Tag existing modifier_groups & modifiers
        const { rows: existingGroups } = await client.query<{
          id: string;
          name: string;
          preference_key: string | null;
        }>(
          `SELECT id, name, preference_key FROM modifier_groups WHERE org_id = $1 AND is_active = true`,
          [org.id],
        );

        for (const grp of existingGroups) {
          const inferredKey =
            (grp.preference_key as PreferenceKey | null) ??
            inferPreferenceKeyFromGroupName(grp.name);
          if (!inferredKey) continue;

          if (grp.preference_key !== inferredKey) {
            await client.query(
              `UPDATE modifier_groups SET preference_key = $1, updated_at = now() WHERE id = $2 AND org_id = $3`,
              [inferredKey, grp.id, org.id],
            );
            totalTaggedGroups++;
          }

          const { rows: opts } = await client.query<{
            id: string;
            name: string;
            preference_value: string | null;
          }>(
            `SELECT id, name, preference_value FROM modifiers WHERE org_id = $1 AND group_id = $2`,
            [org.id, grp.id],
          );

          for (const opt of opts) {
            if (opt.preference_value) continue;
            const inferredVal = inferPreferenceValue(inferredKey, opt.name);
            if (inferredVal) {
              await client.query(
                `UPDATE modifiers SET preference_value = $1 WHERE id = $2 AND org_id = $3`,
                [inferredVal, opt.id, org.id],
              );
              totalTaggedOptions++;
            }
          }
        }

        // Load active menu items + existing group preference links
        const { rows: menuItems } = await client.query<MenuItemRow>(
          `SELECT mi.id, mi.name, mi.outlet_id, mi.veg_type, mi.is_combo, mi.price_paise,
                  mc.name AS category_name
           FROM menu_items mi
           LEFT JOIN menu_categories mc ON mc.id = mi.category_id
           WHERE mi.org_id = $1 AND mi.is_active = true
           ORDER BY mi.sort_order, mi.name`,
          [org.id],
        );

        const { rows: existingLinks } = await client.query<{
          item_id: string;
          group_id: string;
          preference_key: string | null;
        }>(
          `SELECT img.item_id, img.group_id, mg.preference_key
           FROM item_modifier_groups img
           JOIN modifier_groups mg ON mg.id = img.group_id
           WHERE mg.org_id = $1 AND mg.is_active = true`,
          [org.id],
        );

        const itemPrefKeys = new Map<string, Set<string>>();
        const itemGroupIds = new Map<string, Set<string>>();
        for (const l of existingLinks) {
          if (!itemGroupIds.has(l.item_id)) itemGroupIds.set(l.item_id, new Set());
          itemGroupIds.get(l.item_id)!.add(l.group_id);
          if (l.preference_key) {
            if (!itemPrefKeys.has(l.item_id)) itemPrefKeys.set(l.item_id, new Set());
            itemPrefKeys.get(l.item_id)!.add(l.preference_key);
          }
        }

        // 2. Upsert seeded preference-linked groups & attach cleanly
        for (const spec of NEW_PROFILE_LINKED_GROUPS) {
          // Reuse existing seeded deterministic group or upsert cleanly
          const detGroupId = deterministicUuid(`${org.id}:group:${spec.slug}`);
          const { rows: matchingNamed } = await client.query<{ id: string }>(
            `SELECT id FROM modifier_groups
             WHERE org_id = $1 AND is_active = true AND (id = $2 OR preference_key = $3)
             ORDER BY (id = $2) DESC, created_at ASC
             LIMIT 1`,
            [org.id, detGroupId, spec.preferenceKey],
          );

          let targetGroupId = matchingNamed[0]?.id ?? detGroupId;
          if (!matchingNamed[0]) {
            await client.query(
              `INSERT INTO modifier_groups
                 (id, org_id, outlet_id, name, name_i18n, selection_type, min_selections, max_selections,
                  min_select, max_select, is_required, sort_order, is_active, preference_key)
               VALUES ($1, $2, $3, $4, $5::jsonb, $6, 0, $7, 0, $7, false, 10, true, $8)
               ON CONFLICT (id) DO UPDATE
                 SET name = EXCLUDED.name,
                     preference_key = EXCLUDED.preference_key,
                     is_active = true,
                     updated_at = now()`,
              [
                targetGroupId,
                org.id,
                primaryOutletId,
                spec.name,
                JSON.stringify({ en: spec.name }),
                spec.selectionType,
                spec.selectionType === 'SINGLE' ? 1 : spec.options.length,
                spec.preferenceKey,
              ],
            );
            totalUpsertedGroups++;

            for (let idx = 0; idx < spec.options.length; idx++) {
              const opt = spec.options[idx]!;
              const detOptId = deterministicUuid(`${targetGroupId}:opt:${opt.slug}`);
              await client.query(
                `INSERT INTO modifiers
                   (id, org_id, group_id, name, name_i18n, price_paise, is_default, is_available, sort_order, preference_value)
                 VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, true, $8, $9)
                 ON CONFLICT (id) DO UPDATE
                   SET name = EXCLUDED.name,
                       price_paise = EXCLUDED.price_paise,
                       is_default = EXCLUDED.is_default,
                       preference_value = EXCLUDED.preference_value`,
                [
                  detOptId,
                  org.id,
                  targetGroupId,
                  opt.name,
                  JSON.stringify({ en: opt.name }),
                  opt.pricePaise,
                  opt.isDefault,
                  idx + 1,
                  opt.preferenceValue,
                ],
              );
            }
          }

          // Attach to qualifying dishes that do not yet have this preferenceKey
          for (const item of menuItems) {
            const cat = item.category_name || '';
            if (!spec.matchesItem(item, cat)) continue;
            const attachedKeys = itemPrefKeys.get(item.id);
            if (attachedKeys?.has(spec.preferenceKey)) continue;
            const attachedGroups = itemGroupIds.get(item.id);
            if (attachedGroups?.has(targetGroupId)) continue;

            await client.query(
              `INSERT INTO item_modifier_groups (item_id, group_id, org_id, sort_order)
               VALUES ($1, $2, $3, 10)
               ON CONFLICT (item_id, group_id) DO NOTHING`,
              [item.id, targetGroupId, org.id],
            );
            if (!itemPrefKeys.has(item.id)) itemPrefKeys.set(item.id, new Set());
            itemPrefKeys.get(item.id)!.add(spec.preferenceKey);
            totalAttachedLinks++;
          }
        }

        // 3. Populate menu_combo_components for every combo item in Postgres
        const nonComboItems = menuItems.filter(
          (i) => !i.is_combo && !(i.category_name || '').toLowerCase().includes('combo'),
        );
        const comboItems = menuItems.filter(
          (i) => i.is_combo || (i.category_name || '').toLowerCase().includes('combo'),
        );

        for (const combo of comboItems) {
          await client.query(
            `UPDATE menu_items SET is_combo = true, updated_at = now() WHERE id = $1 AND org_id = $2`,
            [combo.id, org.id],
          );

          const resolvedOutletId = combo.outlet_id ?? primaryOutletId;
          const blueprint = COMBO_BLUEPRINTS.find((bp) => bp.match.test(combo.name));
          const selectedComponents: Array<{
            item: MenuItemRow;
            qty: number;
            isRemovable: boolean;
            allowExtraQuantity: boolean;
            allowSizeChange: boolean;
          }> = [];
          const usedIds = new Set<string>();

          if (blueprint) {
            for (const entry of blueprint.components) {
              let matched: MenuItemRow | undefined;
              for (const pat of entry.namePatterns) {
                matched = nonComboItems.find(
                  (cand) =>
                    !usedIds.has(cand.id) &&
                    pat.test(cand.name) &&
                    isDietaryCompatible(combo.veg_type, cand.veg_type),
                );
                if (matched) break;
              }
              if (matched) {
                usedIds.add(matched.id);
                selectedComponents.push({
                  item: matched,
                  qty: entry.qty,
                  isRemovable: entry.isRemovable ?? true,
                  allowExtraQuantity: entry.allowExtraQuantity ?? true,
                  allowSizeChange: entry.allowSizeChange ?? true,
                });
              }
            }
          }

          // Fallback: if no blueprint matched, compose up to 3 compatible outlet items
          if (selectedComponents.length === 0) {
            const fallbacks = nonComboItems
              .filter(
                (cand) =>
                  cand.id !== combo.id &&
                  isDietaryCompatible(combo.veg_type, cand.veg_type) &&
                  (!cand.outlet_id || cand.outlet_id === resolvedOutletId),
              )
              .slice(0, 3);
            fallbacks.forEach((cand, idx) => {
              selectedComponents.push({
                item: cand,
                qty: 1,
                isRemovable: idx > 0,
                allowExtraQuantity: true,
                allowSizeChange: true,
              });
            });
          }

          for (let idx = 0; idx < selectedComponents.length; idx++) {
            const comp = selectedComponents[idx]!;
            await client.query(
              `INSERT INTO menu_combo_components
                 (org_id, outlet_id, combo_item_id, component_item_id, default_quantity,
                  is_removable, allow_extra_quantity, allow_size_change, sort_order)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
               ON CONFLICT (combo_item_id, component_item_id) DO UPDATE
                 SET default_quantity = EXCLUDED.default_quantity,
                     is_removable = EXCLUDED.is_removable,
                     allow_extra_quantity = EXCLUDED.allow_extra_quantity,
                     allow_size_change = EXCLUDED.allow_size_change,
                     sort_order = EXCLUDED.sort_order`,
              [
                org.id,
                resolvedOutletId,
                combo.id,
                comp.item.id,
                comp.qty,
                comp.isRemovable,
                comp.allowExtraQuantity,
                comp.allowSizeChange,
                idx,
              ],
            );
            totalComboComponents++;
          }
        }

        await client.query('COMMIT');
        console.log(`✅ Seeded/backfilled customizations & combos for org: ${org.name}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    console.log(
      JSON.stringify(
        {
          status: 'ok',
          orgsProcessed: orgs.length,
          taggedGroups: totalTaggedGroups,
          taggedOptions: totalTaggedOptions,
          createdOrUpdatedProfileGroups: totalUpsertedGroups,
          attachedItemGroupLinks: totalAttachedLinks,
          upsertedComboComponents: totalComboComponents,
        },
        null,
        2,
      ),
    );
  } finally {
    client.release();
    await pool.end();
  }
}

void seedCustomizations().catch((err) => {
  console.error('❌ seed-customizations failed:', err);
  process.exit(1);
});

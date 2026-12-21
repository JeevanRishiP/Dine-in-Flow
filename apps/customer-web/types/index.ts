// ============================================================================
// Core Domain Models & Types for Customer Web
// ============================================================================

export interface ModifierOption {
  id: string;
  name: string;
  pricePaise: number;
  groupId?: string;
  groupName?: string;
  isDefault?: boolean;
  isAvailable?: boolean;
  preferenceValue?: string | null;
}

export interface ModifierGroup {
  id: string;
  name: string;
  selectionType: 'SINGLE' | 'MULTIPLE';
  minSelections: number;
  maxSelections: number;
  isRequired: boolean;
  preferenceKey?: string | null;
  modifiers: ModifierOption[];
}

export interface ComboComponentItem {
  id: string;
  comboItemId: string;
  componentItemId: string;
  defaultQuantity: number;
  isRemovable: boolean;
  allowExtraQuantity: boolean;
  allowSizeChange: boolean;
  sortOrder: number;
  menuItem: {
    id: string;
    name: string;
    pricePaise: number;
    allowHalfPortion: boolean;
    halfPricePaise: number | null;
    dietaryType: 'VEG' | 'NON_VEG' | 'EGG' | 'VEGAN';
    imageUrl: string | null;
    isAvailable: boolean;
    modifierGroups: ModifierGroup[];
  };
}

export interface MenuItem {
  id: string;
  name: string;
  description: string;
  category: 'Combos' | 'Starters' | 'Main Course' | 'Biryani & Rice' | 'Breads' | 'Desserts' | 'Beverages';
  pricePaise: number;
  allowHalfPortion?: boolean;
  halfPricePaise?: number;
  dietaryTag: 'VEG' | 'NON_VEG';
  spiceLevel: 'MILD' | 'MEDIUM' | 'HOT' | 'NONE';
  cuisine: 'NORTH_INDIAN' | 'SOUTH_INDIAN' | 'OTHER';
  isHealthy: boolean;
  isAvailable: boolean;
  rating: number;
  ordersCount: number;
  prepTimeMinutes: number;
  defaultServeTiming?: 'IMMEDIATE' | 'SERVE_LATER';
  imageUrl: string;
  isCombo?: boolean;
  comboDiscountBps?: number;
  comboComponents?: ComboComponentItem[];
  modifiers?: ModifierOption[];
  modifierGroups?: ModifierGroup[];
}

export interface DinerPreferences {
  // Canonical PreferenceKey map ({ [preference_key]: string | string[] }) + optional legacy keys
  [key: string]: string | string[] | undefined;
}

export interface DinerProfile {
  id: string;
  name: string;
  relationshipTag?: 'ME' | 'PARTNER' | 'DAD' | 'MOM' | 'CHILD' | 'FRIEND' | 'GUEST';
  spicePreference: 'MILD' | 'MEDIUM' | 'HOT' | 'NONE';
  dietaryPreference?: 'ANY' | 'VEG' | 'NON_VEG' | 'JAIN' | 'VEGAN';
  kitchenInstructions: string[];
  notes?: string;
  preferences?: DinerPreferences;
}

export interface LastOrderComboSelection {
  component_item_id: string;
  name?: string;
  quantity: number;
  portion?: 'FULL' | 'HALF';
  modifier_ids?: string[];
  plates?: Array<{
    portion?: 'FULL' | 'HALF';
    modifier_ids?: string[];
    modifiers?: Array<{ modifier_id?: string; name: string; price_paise: number }>;
    notes?: string | null;
    diner_profile_id?: string | null;
    diner_label?: string | null;
  }>;
}

export interface LastOrderItemDefaults {
  modifierIds: string[];
  comboSelections?: LastOrderComboSelection[];
  notes?: string | null;
  orderedAt: string;
}

export interface ProfileCustomizationDefaults {
  profileId: string;
  profilePreferences: Record<string, string | string[]>;
  lastOrderModifiersByItem: Record<string, LastOrderItemDefaults>;
}

export interface ComboComponentConfig {
  id: string;
  name: string;
  categoryType: 'MAIN' | 'BREAD' | 'BEVERAGE' | 'DESSERT' | 'STARTER' | 'RICE';
  includedQty: number;
  extraPlatePricePaise: number;
  defaultPortion?: 'FULL' | 'HALF';
  allowPortionSwitch?: boolean;
  fullPricePaise?: number;
  halfPricePaise?: number;
  options?: string[];
  spiceChoice?: boolean;
  modifierId?: string;
}

export interface ComboDishPlate {
  plateId: string;
  plateNumber: number;
  customName: string;
  isExtraPlate: boolean;
  pricePaise: number;
  portion: 'FULL' | 'HALF';
  spice: 'MILD' | 'MEDIUM' | 'HOT' | 'NONE';
  notes: string;
  selectedModifiers: ModifierOption[];
}

export interface ComboOffer {
  id: string;
  name: string;
  tag: string;
  badge: string;
  comboPricePaise: number;
  originalPricePaise: number;
  savingsPaise: number;
  discountPercent: number;
  vegType: 'VEG' | 'NON_VEG';
  prepTimeMinutes: number;
  rating: number;
  imageUrl: string;
  description: string;
  components: ComboComponentConfig[];
}

export interface ComboSelectionPlateSummary {
  portion: 'FULL' | 'HALF';
  modifierIds: string[];
  modifiers?: ModifierOption[];
  notes?: string;
  dinerProfileId?: string | null;
  dinerLabel?: string | null;
  targetTableId?: string | null;
  targetTableNumber?: string | null;
  autoFillTier?: 'HISTORY' | 'PROFILE' | 'DEFAULT' | 'NONE';
  autoFillBadge?: string | null;
}

export interface ComboCartComponentSelection {
  componentItemId: string;
  componentName: string;
  defaultQuantity: number;
  quantity: number;
  isRemovable: boolean;
  allowExtraQuantity: boolean;
  allowSizeChange: boolean;
  targetTableId?: string | null;
  targetTableNumber?: string | null;
  plates: ComboSelectionPlateSummary[];
}

export interface CartLineItem {
  cartLineId: string;
  item: MenuItem;
  plateLabel?: string; // e.g. "Plate 1", "Plate 2" for per-plate customisation
  portion?: 'FULL' | 'HALF';
  quantity: number;
  spiceLevel?: 'MILD' | 'MEDIUM' | 'HOT' | 'NONE';
  notes?: string;
  chefNotes?: string;
  selectedModifiers: ModifierOption[];
  targetTableId?: string;
  targetTableNumber?: string;
  dinerProfileId?: string | null;
  dinerProfileName?: string | null;
  savePreferencesToProfile?: boolean;
  serveTiming?: 'IMMEDIATE' | 'SERVE_LATER';
  comboSelections?: ComboCartComponentSelection[];
  computedUnitPricePaise?: number;
  computedTotalPricePaise?: number;
}

export interface AvailableCoupon {
  id?: string;
  code: string;
  tag?: string;
  title?: string;
  description?: string;
  minOrderPaise: number;
  type: 'PERCENT' | 'FIXED' | 'PERCENTAGE' | 'FLAT';
  percent?: number;
  fixedPaise?: number;
  discountValue?: number;
  maxDiscountPaise?: number;
  value?: number;
  validity?: string;
  isActive?: boolean;
}

export type ActiveModalType =
  | 'cart'
  | 'table'
  | 'auth'
  | 'profile'
  | 'orders'
  | 'filter'
  | 'coupons'
  | 'customizer'
  | 'combo'
  | 'payment'
  | 'booking'
  | 'serve_later'
  | null;

// ============================================================================
// Orders & Plate Tracking Models
// ============================================================================

export interface TableOrderItemModifier {
  modifier_id?: string;
  name: string;
  price_paise: number;
}

export interface TableOrderItemRecord {
  id: string;
  name_snapshot: string;
  unit_price_paise: number;
  quantity: number;
  line_total_paise: number;
  notes?: string;
  status?: string;
  created_at?: string;
  target_table_id?: string | null;
  target_table_number?: string | null;
  course_sequence?: number;
  prep_time_minutes?: number;
  target_fire_at?: string | null;
  hold_status?: 'ACTIVE' | 'SCHEDULED_WAIT' | 'SERVE_LATER_HOLD' | 'RELEASED';
  is_combo_item?: boolean;
  combo_name?: string | null;
  combo_group_id?: string | null;
  parent_combo_item_id?: string | null;
  combo_component_item_id?: string | null;
  portion?: 'FULL' | 'HALF';
  diner_profile_id?: string | null;
  combo_selections?: LastOrderComboSelection[] | null;
  modifiers?: TableOrderItemModifier[];
  displayId?: string;
  display_id?: string;
  dinerId?: string | null;
  diner_id?: string | null;
  dinerLabel?: string | null;
  diner_label?: string | null;
}

export interface TableOrderRecord {
  id: string;
  session_id?: string | null;
  org_id?: string | null;
  displayId?: string;
  display_id?: string;
  dinerId?: string | null;
  diner_id?: string | null;
  dinerLabel?: string | null;
  diner_label?: string | null;
  table_number: string;
  status:
    | 'AWAITING_PAYMENT'
    | 'PENDING'
    | 'PREPARING'
    | 'CONFIRMED'
    | 'READY'
    | 'SERVED'
    | 'BILLED'
    | 'CANCELLED'
    | 'PAYMENT_FAILED'
    | 'PAYMENT_CANCELLED'
    | 'PAYMENT_EXPIRED';
  subtotal_paise: number;
  tax_paise: number;
  total_paise: number;
  created_at: string;
  payment_status?: 'PAID' | 'PENDING' | 'POSTPAID_OPEN' | 'FAILED' | 'AUTHORIZED' | 'REFUNDED' | null;
  payment_method?: string | null;
  payment_settled_at?: string | null;
  order_type?: 'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY';
  scheduled_for?: string | null;
  guest_count?: number | null;
  paid_at?: string | null;
  main_course_served_at?: string | null;
  serve_later_prompt_sent_at?: string | null;
  items: TableOrderItemRecord[];
}

export interface FlattenedPlateItem {
  plateKey: string;
  orderId: string;
  orderNumber: string;
  displayId?: string;
  dinerId?: string | null;
  dinerLabel?: string | null;
  tableId?: string | null;
  tableNumber: string;
  orderCreatedAt: string;
  itemCreatedAt: string;
  orderStatus: string;
  isPaid: boolean;
  paymentMethod: string | null;
  paymentSettledAt: string | null;
  itemId: string;
  itemName: string;
  plateName: string;
  portion: 'FULL' | 'HALF';
  plateIndex: number;
  totalPlatesForLine: number;
  basePricePaise: number;
  modifiers: Array<{ modifier_id?: string; name: string; price_paise: number }>;
  modifiersTotalPaise: number;
  plateTotalPaise: number;
  spiceLevel: string | null;
  kitchenNote: string | null;
  rawNotes?: string;
  isOnHold?: boolean;
  itemStatus?: string;
  courseSequence?: number;
  prepTimeMinutes?: number;
  targetFireAt?: string | null;
  holdStatus?: 'ACTIVE' | 'SCHEDULED_WAIT' | 'SERVE_LATER_HOLD' | 'RELEASED';
  isScheduledWait?: boolean;
  isComboItem?: boolean;
  comboName?: string | null;
  comboGroupId?: string | null;
  parentComboItemId?: string | null;
  comboComponentItemId?: string | null;
  isLegacyPackedCombo?: boolean;
  dinerProfileId?: string | null;
  comboSelections?: Array<{
    componentItemId: string;
    componentName: string;
    quantity: number;
    plates: Array<{
      portion: 'FULL' | 'HALF';
      modifierNames: string[];
      notes?: string | null;
    }>;
  }>;
  orderType?: string;
  scheduledFor?: string | null;
}


/**
 * Shared enums used across API and frontend.
 * Reference: ARCH §7
 */

export const VegType = {
  VEG: 'VEG',
  NON_VEG: 'NON_VEG',
  EGG: 'EGG',
  VEGAN: 'VEGAN',
} as const;
export type VegType = (typeof VegType)[keyof typeof VegType];

export const VerificationMode = {
  PAY_FIRST: 'PAY_FIRST',
  VERIFIED_PAY_LATER: 'VERIFIED_PAY_LATER',
  HYBRID: 'HYBRID',
} as const;
export type VerificationMode = (typeof VerificationMode)[keyof typeof VerificationMode];

export const OrderStatus = {
  AWAITING_PAYMENT: 'AWAITING_PAYMENT',
  PENDING: 'PENDING',
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  ACCEPTED: 'ACCEPTED',
  CONFIRMED: 'CONFIRMED',
  PREPARING: 'PREPARING',
  READY: 'READY',
  SERVED: 'SERVED',
  BILLED: 'BILLED',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
  REJECTED: 'REJECTED',
  PAYMENT_FAILED: 'PAYMENT_FAILED',
  PAYMENT_CANCELLED: 'PAYMENT_CANCELLED',
  PAYMENT_EXPIRED: 'PAYMENT_EXPIRED',
} as const;
export type OrderStatus = (typeof OrderStatus)[keyof typeof OrderStatus];

export const OrderType = {
  DINE_IN: 'DINE_IN',
  PRE_BOOK_DINE_IN: 'PRE_BOOK_DINE_IN',
  TAKEAWAY: 'TAKEAWAY',
} as const;
export type OrderType = (typeof OrderType)[keyof typeof OrderType];

export const OrderHoldStatus = {
  ACTIVE: 'ACTIVE',
  SCHEDULED_WAIT: 'SCHEDULED_WAIT',
  SERVE_LATER_HOLD: 'SERVE_LATER_HOLD',
  RELEASED: 'RELEASED',
} as const;
export type OrderHoldStatus = (typeof OrderHoldStatus)[keyof typeof OrderHoldStatus];

export const TableReservationStatus = {
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  CONFIRMED: 'CONFIRMED',
  SEATED: 'SEATED',
  COMPLETED: 'COMPLETED',
  NO_SHOW: 'NO_SHOW',
  CANCELLED: 'CANCELLED',
} as const;
export type TableReservationStatus = (typeof TableReservationStatus)[keyof typeof TableReservationStatus];

export const PaymentStatus = {
  UNPAID: 'UNPAID',
  PENDING: 'PENDING',
  POSTPAID_OPEN: 'POSTPAID_OPEN',
  PAID: 'PAID',
  FAILED: 'FAILED',
  PARTIALLY_REFUNDED: 'PARTIALLY_REFUNDED',
  REFUNDED: 'REFUNDED',
} as const;
export type PaymentStatus = (typeof PaymentStatus)[keyof typeof PaymentStatus];

export const BillingMode = {
  PAY_UPFRONT: 'PAY_UPFRONT',
  PAY_AT_END: 'PAY_AT_END',
} as const;
export type BillingMode = (typeof BillingMode)[keyof typeof BillingMode];

export const TableSharingMode = {
  PRIVATE_PARTY: 'PRIVATE_PARTY',
  SHARED_COMMUNAL: 'SHARED_COMMUNAL',
} as const;
export type TableSharingMode = (typeof TableSharingMode)[keyof typeof TableSharingMode];

export const FeatureKey = {
  QR_DINE_IN_ORDERING: 'QR_DINE_IN_ORDERING',
  PRE_BOOK_RESERVATIONS: 'PRE_BOOK_RESERVATIONS',
  TAKEAWAY_ORDERING: 'TAKEAWAY_ORDERING',
  PAY_AT_END_POSTPAID: 'PAY_AT_END_POSTPAID',
  SAVED_TASTE_PROFILES: 'SAVED_TASTE_PROFILES',
  COMPOSED_COMBOS: 'COMPOSED_COMBOS',
  COUPONS_LOYALTY: 'COUPONS_LOYALTY',
  CHEF_AI_ASSISTANT: 'CHEF_AI_ASSISTANT',
  SMART_KDS_SCHEDULER: 'SMART_KDS_SCHEDULER',
  FLOOR_TRANSFER_MERGE: 'FLOOR_TRANSFER_MERGE',
  MULTI_STATION_KDS: 'MULTI_STATION_KDS',
  OWNER_RED_FLAG_ALERTS: 'OWNER_RED_FLAG_ALERTS',
  SPLIT_MERGE_BILLING: 'SPLIT_MERGE_BILLING',
  SHIFT_Z_REPORTS: 'SHIFT_Z_REPORTS',
  THERMAL_PRINT_BRIDGE: 'THERMAL_PRINT_BRIDGE',
} as const;
export type FeatureKey = (typeof FeatureKey)[keyof typeof FeatureKey];

export const PlatformRole = {
  SUPER_ADMIN: 'SUPER_ADMIN',
  PLATFORM_ADMIN: 'PLATFORM_ADMIN',
} as const;
export type PlatformRole = (typeof PlatformRole)[keyof typeof PlatformRole];

export const TableSessionStatus = {
  OPEN: 'OPEN',
  CLOSED: 'CLOSED',
  EXPIRED: 'EXPIRED',
} as const;
export type TableSessionStatus = (typeof TableSessionStatus)[keyof typeof TableSessionStatus];

export const TableFloorState = {
  AVAILABLE: 'AVAILABLE',
  OCCUPIED: 'OCCUPIED',
  BILL_REQUESTED: 'BILL_REQUESTED',
  DIRTY: 'DIRTY',
  RESERVED: 'RESERVED',
} as const;
export type TableFloorState = (typeof TableFloorState)[keyof typeof TableFloorState];

export const ServeTiming = {
  IMMEDIATE: 'IMMEDIATE',
  SERVE_LATER: 'SERVE_LATER',
} as const;
export type ServeTiming = (typeof ServeTiming)[keyof typeof ServeTiming];

export const PrebookFireMode = {
  AUTO_ON_TIME: 'AUTO_ON_TIME',
  ON_GUEST_CHECKIN: 'ON_GUEST_CHECKIN',
} as const;
export type PrebookFireMode = (typeof PrebookFireMode)[keyof typeof PrebookFireMode];

export const OperationalAlertType = {
  UNSTARTED_KOT: 'UNSTARTED_KOT',
  PREP_SLA_BREACH: 'PREP_SLA_BREACH',
  POST_FIRE_VOID: 'POST_FIRE_VOID',
  VOID_SPIKE: 'VOID_SPIKE',
  PROLONGED_OCCUPANCY: 'PROLONGED_OCCUPANCY',
  UNCLOSED_BILL: 'UNCLOSED_BILL',
} as const;
export type OperationalAlertType = (typeof OperationalAlertType)[keyof typeof OperationalAlertType];

export const OperationalAlertSeverity = {
  WARNING: 'WARNING',
  CRITICAL: 'CRITICAL',
} as const;
export type OperationalAlertSeverity = (typeof OperationalAlertSeverity)[keyof typeof OperationalAlertSeverity];

export const OperationalAlertStatus = {
  OPEN: 'OPEN',
  ACKNOWLEDGED: 'ACKNOWLEDGED',
  RESOLVED: 'RESOLVED',
} as const;
export type OperationalAlertStatus = (typeof OperationalAlertStatus)[keyof typeof OperationalAlertStatus];

export const StaffRole = {
  OWNER: 'OWNER',
  MANAGER: 'MANAGER',
  CAPTAIN: 'CAPTAIN',
  KITCHEN: 'KITCHEN',
  CASHIER: 'CASHIER',
} as const;
export type StaffRole = (typeof StaffRole)[keyof typeof StaffRole];

export const ItemStatus = {
  AVAILABLE: 'AVAILABLE',
  OUT_OF_STOCK: 'OUT_OF_STOCK',
  HIDDEN: 'HIDDEN',
} as const;
export type ItemStatus = (typeof ItemStatus)[keyof typeof ItemStatus];

export const PaymentMethod = {
  UPI: 'UPI',
  CARD: 'CARD',
  NETBANKING: 'NETBANKING',
  WALLET: 'WALLET',
  CASH: 'CASH',
  DIRECT_UPI_STAFF: 'DIRECT_UPI_STAFF',
} as const;
export type PaymentMethod = (typeof PaymentMethod)[keyof typeof PaymentMethod];

export const GstRegime = {
  REGULAR: 'REGULAR',
  COMPOSITION: 'COMPOSITION',
  UNREGISTERED: 'UNREGISTERED',
} as const;
export type GstRegime = (typeof GstRegime)[keyof typeof GstRegime];

export const GstMode = {
  EXCLUSIVE: 'EXCLUSIVE',
  INCLUSIVE: 'INCLUSIVE',
} as const;
export type GstMode = (typeof GstMode)[keyof typeof GstMode];

export const PaymentTenderMethod = {
  CASH: 'CASH',
  COUNTER_UPI: 'COUNTER_UPI',
  CARD: 'CARD',
  ONLINE_GATEWAY: 'ONLINE_GATEWAY',
} as const;
export type PaymentTenderMethod = (typeof PaymentTenderMethod)[keyof typeof PaymentTenderMethod];

export const BillSplitStrategy = {
  EQUAL: 'EQUAL',
  BY_ITEMS: 'BY_ITEMS',
  CUSTOM_AMOUNT: 'CUSTOM_AMOUNT',
} as const;
export type BillSplitStrategy = (typeof BillSplitStrategy)[keyof typeof BillSplitStrategy];

export const BillSplitStatus = {
  OPEN: 'OPEN',
  PAID: 'PAID',
  CANCELLED: 'CANCELLED',
} as const;
export type BillSplitStatus = (typeof BillSplitStatus)[keyof typeof BillSplitStatus];

export const CashierShiftStatus = {
  OPEN: 'OPEN',
  CLOSED: 'CLOSED',
} as const;
export type CashierShiftStatus = (typeof CashierShiftStatus)[keyof typeof CashierShiftStatus];

export const CashDrawerMovementType = {
  FLOAT_TOP_UP: 'FLOAT_TOP_UP',
  SAFE_DROP: 'SAFE_DROP',
  PETTY_CASH_OUT: 'PETTY_CASH_OUT',
} as const;
export type CashDrawerMovementType =
  (typeof CashDrawerMovementType)[keyof typeof CashDrawerMovementType];

export const PrinterPaperWidth = {
  MM_58: 'MM_58',
  MM_80: 'MM_80',
} as const;
export type PrinterPaperWidth =
  (typeof PrinterPaperWidth)[keyof typeof PrinterPaperWidth];

export const PrinterRole = {
  RECEIPT_CASHIER: 'RECEIPT_CASHIER',
  KITCHEN_STATION: 'KITCHEN_STATION',
  EXPO_ALL: 'EXPO_ALL',
} as const;
export type PrinterRole = (typeof PrinterRole)[keyof typeof PrinterRole];

export const PrinterDeliveryMode = {
  BROWSER_FALLBACK: 'BROWSER_FALLBACK',
  LOCAL_BRIDGE_AGENT: 'LOCAL_BRIDGE_AGENT',
  ESCPOS_DOWNLOAD: 'ESCPOS_DOWNLOAD',
} as const;
export type PrinterDeliveryMode =
  (typeof PrinterDeliveryMode)[keyof typeof PrinterDeliveryMode];

export const PrintDocumentType = {
  GST_RECEIPT: 'GST_RECEIPT',
  KITCHEN_KOT: 'KITCHEN_KOT',
  Z_REPORT: 'Z_REPORT',
} as const;
export type PrintDocumentType =
  (typeof PrintDocumentType)[keyof typeof PrintDocumentType];

export const PrintJobStatus = {
  QUEUED: 'QUEUED',
  CLAIMED: 'CLAIMED',
  PRINTED: 'PRINTED',
  FAILED: 'FAILED',
} as const;
export type PrintJobStatus =
  (typeof PrintJobStatus)[keyof typeof PrintJobStatus];

export const Currency = {
  INR: 'INR',
  USD: 'USD',
  EUR: 'EUR',
  GBP: 'GBP',
} as const;
export type Currency = (typeof Currency)[keyof typeof Currency];

/**
 * Canonical taste/dietary preference keys linking menu modifier groups
 * to customer saved diner profiles (`diner_profiles.preferences`).
 */
export const PreferenceKey = {
  SPICE_LEVEL: 'SPICE_LEVEL',
  OIL_LEVEL: 'OIL_LEVEL',
  BUTTER_FINISHING: 'BUTTER_FINISHING',
  SERVING_TEMP: 'SERVING_TEMP',
  SWEETNESS_LEVEL: 'SWEETNESS_LEVEL',
  NO_ONION_GARLIC: 'NO_ONION_GARLIC',
  EXTRA_ONION: 'EXTRA_ONION',
  LESS_SALT: 'LESS_SALT',
  CORIANDER_PREF: 'CORIANDER_PREF',
  CREAM_RICHNESS: 'CREAM_RICHNESS',
  GRAVY_CONSISTENCY: 'GRAVY_CONSISTENCY',
  ROAST_TEXTURE: 'ROAST_TEXTURE',
  GARLIC_GINGER: 'GARLIC_GINGER',
  ICE_LEVEL: 'ICE_LEVEL',
  KIDS_SAFE: 'KIDS_SAFE',
  ALLERGEN_AVOID: 'ALLERGEN_AVOID',
} as const;
export type PreferenceKey = (typeof PreferenceKey)[keyof typeof PreferenceKey];

export const PREFERENCE_KEYS = Object.values(PreferenceKey) as [PreferenceKey, ...PreferenceKey[]];

export interface PreferenceOptionMeta {
  value: string;
  label: string;
}

export interface PreferenceKeyMeta {
  key: PreferenceKey;
  label: string;
  values: PreferenceOptionMeta[];
}

export const PREFERENCE_TAXONOMY: PreferenceKeyMeta[] = [
  {
    key: PreferenceKey.SPICE_LEVEL,
    label: 'Spice Level',
    values: [
      { value: 'MILD', label: 'Mild' },
      { value: 'MEDIUM', label: 'Medium' },
      { value: 'HOT', label: 'Hot / Spicy' },
      { value: 'EXTRA_HOT', label: 'Extra Hot' },
    ],
  },
  {
    key: PreferenceKey.OIL_LEVEL,
    label: 'Oil Level',
    values: [
      { value: 'LESS_OIL', label: 'Less Oil' },
      { value: 'REGULAR_OIL', label: 'Regular Oil' },
      { value: 'RICH_OIL', label: 'Rich' },
    ],
  },
  {
    key: PreferenceKey.BUTTER_FINISHING,
    label: 'Butter / Ghee Finishing',
    values: [
      { value: 'NO_BUTTER', label: 'No Butter' },
      { value: 'LIGHT_BUTTER', label: 'Light Butter' },
      { value: 'REGULAR_BUTTER', label: 'Regular Butter' },
      { value: 'EXTRA_BUTTER', label: 'Extra Butter / Ghee' },
    ],
  },
  {
    key: PreferenceKey.SERVING_TEMP,
    label: 'Serving Temperature',
    values: [
      { value: 'PIPING_HOT', label: 'Piping Hot' },
      { value: 'WARM', label: 'Warm' },
      { value: 'ROOM_TEMP', label: 'Room Temperature' },
      { value: 'CHILLED', label: 'Chilled' },
    ],
  },
  {
    key: PreferenceKey.SWEETNESS_LEVEL,
    label: 'Sweetness Level',
    values: [
      { value: 'SUGAR_FREE', label: 'Sugar Free / No Sugar' },
      { value: 'LESS_SWEET', label: 'Less Sweet' },
      { value: 'REGULAR_SWEET', label: 'Regular Sweetness' },
      { value: 'EXTRA_SWEET', label: 'Extra Sweet' },
      { value: 'JAGGERY', label: 'Jaggery (Gud)' },
    ],
  },
  {
    key: PreferenceKey.NO_ONION_GARLIC,
    label: 'No Onion / Garlic',
    values: [
      { value: 'YES', label: 'Yes (No Onion / No Garlic / Jain Prep)' },
      { value: 'NO', label: 'Standard (With Onion & Garlic)' },
    ],
  },
  {
    key: PreferenceKey.EXTRA_ONION,
    label: 'Extra Onion',
    values: [
      { value: 'YES', label: 'Yes (Extra Onions / Barista)' },
      { value: 'NO', label: 'Regular Onion' },
    ],
  },
  {
    key: PreferenceKey.LESS_SALT,
    label: 'Less Salt',
    values: [
      { value: 'YES', label: 'Yes (Less Salt)' },
      { value: 'NO', label: 'Regular Salt' },
    ],
  },
  {
    key: PreferenceKey.CORIANDER_PREF,
    label: 'Coriander',
    values: [
      { value: 'NO_CORIANDER', label: 'No Coriander' },
      { value: 'REGULAR_CORIANDER', label: 'Regular Coriander' },
      { value: 'EXTRA_CORIANDER', label: 'Extra Coriander' },
    ],
  },
  {
    key: PreferenceKey.CREAM_RICHNESS,
    label: 'Cream Richness',
    values: [
      { value: 'NO_CREAM', label: 'No Cream' },
      { value: 'LIGHT_CREAM', label: 'Light Cream' },
      { value: 'REGULAR_CREAM', label: 'Regular Cream' },
      { value: 'EXTRA_CREAM', label: 'Extra Cream' },
    ],
  },
  {
    key: PreferenceKey.GRAVY_CONSISTENCY,
    label: 'Gravy Consistency',
    values: [
      { value: 'THICK', label: 'Thick Gravy' },
      { value: 'MEDIUM', label: 'Regular Consistency' },
      { value: 'THIN', label: 'Light / Thin Gravy' },
    ],
  },
  {
    key: PreferenceKey.ROAST_TEXTURE,
    label: 'Roast Texture',
    values: [
      { value: 'SOFT', label: 'Soft' },
      { value: 'REGULAR', label: 'Regular' },
      { value: 'CRISPY_WELL_DONE', label: 'Crispy / Well Done' },
    ],
  },
  {
    key: PreferenceKey.GARLIC_GINGER,
    label: 'Garlic & Ginger',
    values: [
      { value: 'NO_GINGER', label: 'No Ginger Juliennes' },
      { value: 'LIGHT_GARLIC_GINGER', label: 'Light Garlic & Ginger' },
      { value: 'EXTRA_GARLIC', label: 'Extra Garlic' },
    ],
  },
  {
    key: PreferenceKey.ICE_LEVEL,
    label: 'Ice Level',
    values: [
      { value: 'NO_ICE', label: 'No Ice' },
      { value: 'LESS_ICE', label: 'Less Ice' },
      { value: 'REGULAR_ICE', label: 'Regular Ice' },
    ],
  },
  {
    key: PreferenceKey.KIDS_SAFE,
    label: 'Kids Safe',
    values: [
      { value: 'YES', label: 'Yes (Mild & Non-Spicy for Kids)' },
      { value: 'NO', label: 'Standard Adult Prep' },
    ],
  },
  {
    key: PreferenceKey.ALLERGEN_AVOID,
    label: 'Allergen Avoid',
    values: [
      { value: 'NO_NUTS', label: 'Without Nuts' },
      { value: 'NO_DAIRY', label: 'Dairy Free / Plant Milk' },
      { value: 'NO_GLUTEN', label: 'Gluten Free' },
      { value: 'NO_EGG', label: 'Eggless' },
    ],
  },
];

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
  PAID: 'PAID',
  FAILED: 'FAILED',
  PARTIALLY_REFUNDED: 'PARTIALLY_REFUNDED',
  REFUNDED: 'REFUNDED',
} as const;
export type PaymentStatus = (typeof PaymentStatus)[keyof typeof PaymentStatus];

export const TableSessionStatus = {
  OPEN: 'OPEN',
  CLOSED: 'CLOSED',
  EXPIRED: 'EXPIRED',
} as const;
export type TableSessionStatus = (typeof TableSessionStatus)[keyof typeof TableSessionStatus];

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

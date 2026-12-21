export interface UpiAppLinks {
  genericUpi: string;
  phonePe: string;
  googlePay: string;
  paytm: string;
}

/**
 * Validates that a gateway redirect URL uses https:// (or http://localhost in non-production).
 */
export function isSafeRedirectUrl(rawUrl?: string | null): boolean {
  if (!rawUrl || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'https:') return true;
    if (
      process.env.NODE_ENV !== 'production' &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Formats remaining milliseconds into `MM:SS` countdown (clamped at `00:00`).
 */
export function formatCountdownMmSs(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Detects Android / mobile browsers cleanly from userAgent so Cloudflare tunnel mobile
 * sessions prioritize native UPI app deep-links alongside the Sandbox Simulator.
 */
export function isMobileOrAndroidUserAgent(ua: string): { isMobile: boolean; isAndroid: boolean } {
  const normalized = (ua || '').toLowerCase();
  const isAndroid = /android/.test(normalized);
  const isMobile = isAndroid || /iphone|ipad|ipod|mobile/.test(normalized);
  return { isMobile, isAndroid };
}

/**
 * Builds standard UPI intent deep-links for Android UPI apps from a canonical `upi://pay?...` URI.
 */
export function buildUpiAppDeepLinks(upiUri: string): UpiAppLinks {
  const base = (upiUri || '').trim();
  if (!base.startsWith('upi://pay')) {
    return {
      genericUpi: base,
      phonePe: base,
      googlePay: base,
      paytm: base,
    };
  }
  return {
    genericUpi: base,
    phonePe: base.replace(/^upi:\/\/pay/i, 'phonepe://pay'),
    googlePay: base.replace(/^upi:\/\/pay/i, 'tez://upi/pay'),
    paytm: base.replace(/^upi:\/\/pay/i, 'paytmmp://pay'),
  };
}

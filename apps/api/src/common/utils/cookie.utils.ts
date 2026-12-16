import { getConfig } from '../../config/config.js';

export function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function getCookieSecurityAttributes(): { sameSite: 'Lax' | 'Strict' | 'None'; secureFlag: string } {
  let configuredSameSite: unknown;
  let isProd = process.env['NODE_ENV'] === 'production';
  try {
    const cfg = getConfig();
    configuredSameSite = cfg?.COOKIE_SAME_SITE;
    if (cfg?.NODE_ENV === 'production') isProd = true;
  } catch {
    configuredSameSite = process.env['COOKIE_SAME_SITE'];
  }

  const sameSite: 'Lax' | 'Strict' | 'None' =
    configuredSameSite === 'None' || configuredSameSite === 'Strict' || configuredSameSite === 'Lax'
      ? configuredSameSite
      : 'Lax';
  const secureFlag = isProd || sameSite === 'None' ? '; Secure' : '';
  return { sameSite, secureFlag };
}


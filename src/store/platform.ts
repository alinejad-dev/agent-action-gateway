// Which store platform this installation talks to, from STORE_PLATFORM in .env.
// Missing or empty = woocommerce, so an existing .env keeps working unchanged.

export const STORE_PLATFORMS = ['woocommerce', 'shopify'] as const;
export type StorePlatform = (typeof STORE_PLATFORMS)[number];

export const PLATFORM_VAR = 'STORE_PLATFORM';

export type StorePlatformResult = { ok: true; platform: StorePlatform } | { ok: false; problem: string };

/** Pure: reads STORE_PLATFORM. Anything but the two exact names is refused; the message never echoes the value. */
export function resolveStorePlatform(env: Readonly<Record<string, string | undefined>>): StorePlatformResult {
  const value = env[PLATFORM_VAR];
  if (value === undefined || value === '') {
    return { ok: true, platform: 'woocommerce' };
  }
  for (const platform of STORE_PLATFORMS) {
    if (value === platform) {
      return { ok: true, platform };
    }
  }
  return { ok: false, problem: `${PLATFORM_VAR}: must be "woocommerce" or "shopify" (empty means woocommerce)` };
}
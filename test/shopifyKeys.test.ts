import { describe, expect, it } from 'vitest';
import {
  describeClientIdProblem,
  describeClientSecretProblem,
  describeShopProblem,
  hasKnownSecretPrefix,
  normalizeShop,
  resolveShopifyCredentials,
} from '../src/shopify/keys.js';

const READ_ID = '0123456789abcdef0123456789abcdef';
const WRITE_ID = 'fedcba9876543210fedcba9876543210';
const READ_SECRET = 'shpss_' + 'a'.repeat(32);
const WRITE_SECRET = 'shpss_' + 'b'.repeat(32);

const full = {
  SHOPIFY_SHOP: 'lumio-gateway-demo',
  SHOPIFY_READ_CLIENT_ID: READ_ID,
  SHOPIFY_READ_CLIENT_SECRET: READ_SECRET,
  SHOPIFY_WRITE_CLIENT_ID: WRITE_ID,
  SHOPIFY_WRITE_CLIENT_SECRET: WRITE_SECRET,
};

describe('normalizeShop', () => {
  it.each([
    ['lumio-gateway-demo', 'lumio-gateway-demo'],
    ['  lumio-gateway-demo  ', 'lumio-gateway-demo'],
    ['Lumio-Gateway-Demo', 'lumio-gateway-demo'],
    ['lumio-gateway-demo.myshopify.com', 'lumio-gateway-demo'],
    ['LUMIO-GATEWAY-DEMO.MYSHOPIFY.COM', 'lumio-gateway-demo'],
    ['https://lumio-gateway-demo.myshopify.com', 'https://lumio-gateway-demo'],
  ])('%j -> %j', (input, expected) => {
    expect(normalizeShop(input)).toBe(expected);
  });
});

describe('describeShopProblem', () => {
  it('accepts a shop subdomain', () => {
    expect(describeShopProblem('lumio-gateway-demo')).toBeNull();
    expect(describeShopProblem('a')).toBeNull();
    expect(describeShopProblem('a'.repeat(60))).toBeNull();
  });

  it.each(['https://lumio-gateway-demo', 'lumio.gateway', '-lumio', 'lumio gateway', 'Lumio', 'a'.repeat(61), 'x/y'])(
    'refuses %j',
    (value) => {
      expect(describeShopProblem(value)).toContain('only the shop name before .myshopify.com');
    },
  );

  it('says when nothing was entered', () => {
    expect(describeShopProblem('')).toBe('nothing was entered');
  });
});

describe('describeClientIdProblem', () => {
  it('accepts 32 characters 0-9 a-f', () => {
    expect(describeClientIdProblem(READ_ID)).toBeNull();
  });

  it.each([READ_ID.slice(1), READ_ID + 'a', READ_ID.toUpperCase(), READ_ID.slice(1) + 'g', READ_SECRET])(
    'refuses %j and names only the length',
    (value) => {
      const problem = describeClientIdProblem(value);
      expect(problem).toBe(
        `expected 32 characters 0-9 a-f, as shown in the Dev Dashboard (got ${value.length} characters)`,
      );
    },
  );

  it('says when nothing was entered', () => {
    expect(describeClientIdProblem('')).toBe('nothing was entered');
  });
});

describe('describeClientSecretProblem', () => {
  it('accepts a secret with or without the shpss_ prefix', () => {
    expect(describeClientSecretProblem(READ_SECRET, READ_ID)).toBeNull();
    expect(describeClientSecretProblem('x'.repeat(16), READ_ID)).toBeNull();
    expect(describeClientSecretProblem('A-z.0_' + 'x'.repeat(250), READ_ID)).toBeNull();
  });

  it('refuses the client ID pasted into the secret prompt', () => {
    expect(describeClientSecretProblem(READ_ID, READ_ID)).toBe('this is the client ID, not the client secret');
  });

  const badSecrets = ['x'.repeat(15), 'x'.repeat(257), 'shpss_ ' + 'a'.repeat(20), 'shpss_' + 'a'.repeat(20) + '"'];
  it.each([...badSecrets, '\u00e4'.repeat(20)])(
    'refuses %j without echoing it',
    (value) => {
      const problem = describeClientSecretProblem(value, READ_ID) ?? '';
      expect(problem).toBe(
        `expected 16 to 256 characters A-Z, a-z, 0-9, ".", "_" or "-" (got ${value.length} characters)`,
      );
    },
  );

  it('says when nothing was entered', () => {
    expect(describeClientSecretProblem('', READ_ID)).toBe('nothing was entered');
  });
});

describe('hasKnownSecretPrefix', () => {
  it('only reports the prefix', () => {
    expect(hasKnownSecretPrefix(READ_SECRET)).toBe(true);
    expect(hasKnownSecretPrefix('x'.repeat(38))).toBe(false);
    expect(hasKnownSecretPrefix('SHPSS_' + 'a'.repeat(32))).toBe(false);
    expect(hasKnownSecretPrefix('shpssa' + 'a'.repeat(32))).toBe(false);
  });
});

describe('resolveShopifyCredentials', () => {
  it('nothing set -> no Shopify store', () => {
    expect(resolveShopifyCredentials({})).toEqual({ ok: true, credentials: null });
    expect(
      resolveShopifyCredentials({
        SHOPIFY_SHOP: '',
        SHOPIFY_READ_CLIENT_ID: '',
        SHOPIFY_READ_CLIENT_SECRET: '',
        SHOPIFY_WRITE_CLIENT_ID: '',
        SHOPIFY_WRITE_CLIENT_SECRET: '',
      }),
    ).toEqual({ ok: true, credentials: null });
  });

  it('everything set -> both apps', () => {
    expect(resolveShopifyCredentials(full)).toEqual({
      ok: true,
      credentials: {
        shop: 'lumio-gateway-demo',
        read: { clientId: READ_ID, clientSecret: READ_SECRET },
        write: { clientId: WRITE_ID, clientSecret: WRITE_SECRET },
      },
    });
  });

  it('shop + read app only -> write is null (setup in progress)', () => {
    const env = { ...full, SHOPIFY_WRITE_CLIENT_ID: '', SHOPIFY_WRITE_CLIENT_SECRET: undefined };
    expect(resolveShopifyCredentials(env)).toEqual({
      ok: true,
      credentials: {
        shop: 'lumio-gateway-demo',
        read: { clientId: READ_ID, clientSecret: READ_SECRET },
        write: null,
      },
    });
  });

  it('shop + write app only -> read is null', () => {
    const env = { ...full, SHOPIFY_READ_CLIENT_ID: '', SHOPIFY_READ_CLIENT_SECRET: '' };
    expect(resolveShopifyCredentials(env)).toEqual({
      ok: true,
      credentials: {
        shop: 'lumio-gateway-demo',
        read: null,
        write: { clientId: WRITE_ID, clientSecret: WRITE_SECRET },
      },
    });
  });

  it('shop alone -> no apps yet', () => {
    expect(resolveShopifyCredentials({ SHOPIFY_SHOP: 'lumio-gateway-demo' })).toEqual({
      ok: true,
      credentials: { shop: 'lumio-gateway-demo', read: null, write: null },
    });
  });

  it('an app without a shop is refused', () => {
    expect(resolveShopifyCredentials({ ...full, SHOPIFY_SHOP: '' })).toEqual({
      ok: false,
      problems: ['SHOPIFY_SHOP: empty, but a Shopify app is set'],
    });
  });

  it('half an app (secret only) counts as an app without a shop', () => {
    expect(resolveShopifyCredentials({ SHOPIFY_WRITE_CLIENT_SECRET: WRITE_SECRET })).toEqual({
      ok: false,
      problems: [
        'SHOPIFY_SHOP: empty, but a Shopify app is set',
        'SHOPIFY_WRITE_CLIENT_ID: empty, but SHOPIFY_WRITE_CLIENT_SECRET is set (set both or neither)',
      ],
    });
  });

  it('a bad shop name is refused first', () => {
    const result = resolveShopifyCredentials({ ...full, SHOPIFY_SHOP: 'lumio-gateway-demo.myshopify.com' });
    expect(result).toEqual({
      ok: false,
      problems: [
        'SHOPIFY_SHOP: expected only the shop name before .myshopify.com (a-z, 0-9 and -, e.g. lumio-gateway-demo)',
      ],
    });
  });

  it('half an app is refused (both directions)', () => {
    expect(resolveShopifyCredentials({ ...full, SHOPIFY_READ_CLIENT_SECRET: '' })).toEqual({
      ok: false,
      problems: ['SHOPIFY_READ_CLIENT_SECRET: empty, but SHOPIFY_READ_CLIENT_ID is set (set both or neither)'],
    });
    expect(resolveShopifyCredentials({ ...full, SHOPIFY_WRITE_CLIENT_ID: '' })).toEqual({
      ok: false,
      problems: ['SHOPIFY_WRITE_CLIENT_ID: empty, but SHOPIFY_WRITE_CLIENT_SECRET is set (set both or neither)'],
    });
  });

  it('bad formats are named per variable, never with the value', () => {
    const env = {
      ...full,
      SHOPIFY_READ_CLIENT_ID: 'not-an-id',
      SHOPIFY_WRITE_CLIENT_SECRET: WRITE_ID,
    };
    const result = resolveShopifyCredentials(env);
    expect(result).toEqual({
      ok: false,
      problems: [
        'SHOPIFY_READ_CLIENT_ID: expected 32 characters 0-9 a-f, as shown in the Dev Dashboard (got 9 characters)',
        'SHOPIFY_WRITE_CLIENT_SECRET: this is the client ID, not the client secret',
      ],
    });
    expect(JSON.stringify(result)).not.toContain('not-an-id');
  });

  it('a short secret is refused', () => {
    expect(resolveShopifyCredentials({ ...full, SHOPIFY_READ_CLIENT_SECRET: 'short' })).toEqual({
      ok: false,
      problems: [
        'SHOPIFY_READ_CLIENT_SECRET: expected 16 to 256 characters A-Z, a-z, 0-9, ".", "_" or "-" (got 5 characters)',
      ],
    });
  });

  it('the same app twice is refused', () => {
    const env = { ...full, SHOPIFY_WRITE_CLIENT_ID: READ_ID, SHOPIFY_WRITE_CLIENT_SECRET: READ_SECRET };
    expect(resolveShopifyCredentials(env)).toEqual({
      ok: false,
      problems: [
        'SHOPIFY_WRITE_CLIENT_ID: is the same as SHOPIFY_READ_CLIENT_ID (two different apps are needed)',
        'SHOPIFY_WRITE_CLIENT_SECRET: is the same as SHOPIFY_READ_CLIENT_SECRET',
      ],
    });
  });

  it('an app with a bad value is not compared with the other app', () => {
    const env = { ...full, SHOPIFY_READ_CLIENT_SECRET: 'short', SHOPIFY_WRITE_CLIENT_SECRET: 'short' };
    const rule = 'expected 16 to 256 characters A-Z, a-z, 0-9, ".", "_" or "-" (got 5 characters)';
    expect(resolveShopifyCredentials(env)).toEqual({
      ok: false,
      problems: [`SHOPIFY_READ_CLIENT_SECRET: ${rule}`, `SHOPIFY_WRITE_CLIENT_SECRET: ${rule}`],
    });
  });

  it('the same secret on two apps is refused', () => {
    expect(resolveShopifyCredentials({ ...full, SHOPIFY_WRITE_CLIENT_SECRET: READ_SECRET })).toEqual({
      ok: false,
      problems: ['SHOPIFY_WRITE_CLIENT_SECRET: is the same as SHOPIFY_READ_CLIENT_SECRET'],
    });
  });

  it('no message ever contains a secret', () => {
    const cases = [
      { ...full, SHOPIFY_SHOP: '' },
      { ...full, SHOPIFY_READ_CLIENT_ID: '' },
      { ...full, SHOPIFY_WRITE_CLIENT_SECRET: READ_SECRET },
      { ...full, SHOPIFY_READ_CLIENT_SECRET: READ_SECRET + '!' },
    ];
    for (const env of cases) {
      const text = JSON.stringify(resolveShopifyCredentials(env).ok ? [] : resolveShopifyCredentials(env));
      expect(text).not.toContain(READ_SECRET);
      expect(text).not.toContain(WRITE_SECRET);
    }
  });
});
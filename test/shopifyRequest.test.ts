import { describe, expect, it } from 'vitest';
import {
  graphqlUrl,
  readGraphqlDataOrThrow,
  SHOPIFY_API_VERSION,
  shopifyGraphql,
  shopifyRead,
  type GraphqlAnswer,
} from '../src/shopify/request.js';
import type { ShopifyTokenSource } from '../src/shopify/token.js';
import { StoreError, type StoreErrorKind } from '../src/store/errors.js';
import type { FetchLike } from '../src/woo/request.js';

// shopifyGraphql with a fake fetch: no network. The answers below are shaped like the ones measured on
// the Shopify dev store (M3, Dec 11, 2026), messages included, to prove the messages never come through.

const SHOP = 'lumio-gateway-demo';
const TOKEN = 'token-value-never-printed-0123456789';
const URL_TEXT = `https://${SHOP}.myshopify.com/admin/api/2026-10/graphql.json`;

type Call = { url: URL; init: RequestInit };

function fake(...answers: (Response | Error)[]): { fetchImpl: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (answer === undefined) throw new Error('no answer');
    if (answer instanceof Error) throw answer;
    return answer.clone();
  };
  return { fetchImpl, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const COST = { cost: { requestedQueryCost: 1, actualQueryCost: 1 } };

// M3 c2: HTTP 200, data with the hidden fields set to null, and ACCESS_DENIED errors next to it.
const HIDDEN_FIELDS = {
  errors: [
    {
      message: 'This app is not approved to use the email field. See https://shopify.dev/docs for more details.',
      locations: [{ line: 1, column: 61 }],
      extensions: {
        code: 'ACCESS_DENIED',
        requiredAccess: 'Shopify approval is required before using the email field.',
      },
      path: ['order', 'email'],
    },
    {
      message: 'This app is not approved to use the phone field.',
      extensions: { code: 'ACCESS_DENIED' },
      path: ['order', 'phone'],
    },
  ],
  data: { order: { id: 'gid://shopify/Order/19125480423660', name: '#1001', email: null, phone: null } },
  extensions: COST,
};

// M3 b: HTTP 401, "errors" is a string.
const WRONG_TOKEN = { errors: '[API] Invalid API key or access token (unrecognized login or wrong password)' };

async function ask(...answers: (Response | Error)[]) {
  const f = fake(...answers);
  const answer = await shopifyGraphql({ shop: SHOP, token: TOKEN, query: '{ shop { name } }' }, f.fetchImpl);
  return { answer, calls: f.calls };
}

describe('graphqlUrl', () => {
  it('one fixed URL per shop with the API version in the code', () => {
    expect(SHOPIFY_API_VERSION).toBe('2026-10');
    expect(graphqlUrl(SHOP).href).toBe(URL_TEXT);
  });

  it.each(['', 'Lumio', 'lumio.evil.com', 'lumio/x', 'a'.repeat(61), '-lumio'])('refuses the shop %j', (shop) => {
    expect(() => graphqlUrl(shop)).toThrow('the shop name has characters that are not allowed');
  });
});

describe('shopifyGraphql: the request', () => {
  it('POSTs the query and variables with the token header, no redirects', async () => {
    const f = fake(json({ data: { shop: { name: 'x' } } }));
    await shopifyGraphql(
      {
        shop: SHOP,
        token: TOKEN,
        query: 'query ($id: ID!) { order(id: $id) { id } }',
        variables: { id: 'gid://x/1' },
      },
      f.fetchImpl,
    );
    expect(f.calls).toHaveLength(1);
    const [call] = f.calls;
    expect(call?.url.href).toBe(URL_TEXT);
    expect(call?.init.method).toBe('POST');
    expect(call?.init.redirect).toBe('manual');
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
    expect(call?.init.headers).toEqual({
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Shopify-Access-Token': TOKEN,
    });
    expect(JSON.parse(String(call?.init.body))).toEqual({
      query: 'query ($id: ID!) { order(id: $id) { id } }',
      variables: { id: 'gid://x/1' },
    });
  });

  it('without variables the body has only the query', async () => {
    const { calls } = await ask(json({ data: {} }));
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ query: '{ shop { name } }' });
  });

  it.each(['', 'has space', 'line\nbreak', 'tab\there', 'token-\u00e9-not-ascii', 'x'.repeat(513)])(
    'refuses the token %j before sending anything',
    async (token) => {
      const f = fake(json({ data: {} }));
      await expect(shopifyGraphql({ shop: SHOP, token, query: '{ shop { name } }' }, f.fetchImpl)).rejects.toThrow(
        'the access token is empty or has characters that are not allowed',
      );
      expect(f.calls).toEqual([]);
    },
  );

  it('refuses a bad shop name before sending anything', async () => {
    const f = fake(json({ data: {} }));
    await expect(shopifyGraphql({ shop: 'evil.com/x', token: TOKEN, query: '{}' }, f.fetchImpl)).rejects.toThrow();
    expect(f.calls).toEqual([]);
  });
});

describe('shopifyGraphql: the answer', () => {
  it('HTTP 200 without errors: the data', async () => {
    const { answer } = await ask(json({ data: { shop: { name: 'Lumio Gateway Demo' } }, extensions: COST }));
    expect(answer).toEqual({
      status: 200,
      hasErrors: false,
      errorCodes: [],
      data: { shop: { name: 'Lumio Gateway Demo' } },
    });
    expect(Object.isFrozen(answer)).toBe(true);
  });

  it('measured: hidden fields come back as null next to ACCESS_DENIED -> the data is dropped', async () => {
    const { answer } = await ask(json(HIDDEN_FIELDS));
    expect(answer).toEqual({ status: 200, hasErrors: true, errorCodes: ['ACCESS_DENIED'], data: null });
  });

  it('measured: a wrong token gives 401 with "errors" as a string', async () => {
    const { answer } = await ask(json(WRONG_TOKEN, 401));
    expect(answer).toEqual({ status: 401, hasErrors: true, errorCodes: [], data: null });
  });

  it('measured: a field without the scope gives data null and ACCESS_DENIED', async () => {
    const body = {
      errors: [
        { message: 'Access denied for customers field.', extensions: { code: 'ACCESS_DENIED' }, path: ['customers'] },
      ],
      data: null,
    };
    const { answer } = await ask(json(body));
    expect(answer).toEqual({ status: 200, hasErrors: true, errorCodes: ['ACCESS_DENIED'], data: null });
  });

  it('never passes an error message on', async () => {
    for (const body of [HIDDEN_FIELDS, WRONG_TOKEN]) {
      const { answer } = await ask(json(body, body === WRONG_TOKEN ? 401 : 200));
      const text = JSON.stringify(answer);
      expect(text).not.toContain('approved');
      expect(text).not.toContain('Invalid API key');
      expect(text).not.toContain('shopify.dev');
    }
  });

  it('keeps only safe error codes, each once', async () => {
    const body = {
      errors: [
        { extensions: { code: 'THROTTLED' } },
        { extensions: { code: 'THROTTLED' } },
        { extensions: { code: 'access denied <script>' } },
        { extensions: { code: 42 } },
        { extensions: null },
        { message: 'no extensions' },
        'not an object',
        { extensions: { code: 'INTERNAL_SERVER_ERROR' } },
      ],
    };
    const { answer } = await ask(json(body));
    expect(answer).toEqual({
      status: 200,
      hasErrors: true,
      errorCodes: ['THROTTLED', 'INTERNAL_SERVER_ERROR'],
      data: null,
    });
  });

  it('an empty error list is no error', async () => {
    const { answer } = await ask(json({ data: { ok: true }, errors: [] }));
    expect(answer).toEqual({ status: 200, hasErrors: false, errorCodes: [], data: { ok: true } });
  });

  it('errors of any other shape still count as errors', async () => {
    for (const errors of [{ message: 'x' }, 'x', 0, false]) {
      const { answer } = await ask(json({ data: { ok: true }, errors }));
      expect(answer?.hasErrors).toBe(true);
      expect(answer?.data).toBeNull();
    }
  });

  it('data only for HTTP 200', async () => {
    for (const status of [201, 202, 400, 404, 500]) {
      const { answer } = await ask(json({ data: { ok: true } }, status));
      expect(answer).toEqual({ status, hasErrors: false, errorCodes: [], data: null });
    }
  });

  it('a redirect is not followed and carries no data', async () => {
    const { answer, calls } = await ask(
      new Response(null, { status: 301, headers: { Location: 'https://evil.example/' } }),
    );
    expect(answer).toEqual({ status: 301, hasErrors: true, errorCodes: [], data: null });
    expect(calls).toHaveLength(1);
  });

  it('JSON that is not an object: no data', async () => {
    const { answer } = await ask(json([1, 2]));
    expect(answer).toEqual({ status: 200, hasErrors: false, errorCodes: [], data: null });
  });

  it('an error page that is not JSON: the status only', async () => {
    const { answer } = await ask(new Response('<html>Bad Gateway</html>', { status: 502 }));
    expect(answer).toEqual({ status: 502, hasErrors: true, errorCodes: [], data: null });
  });

  it('no complete answer -> null: network error, a 2xx that is not JSON, a body cut off', async () => {
    expect((await ask(new TypeError('fetch failed'))).answer).toBeNull();
    expect((await ask(new Response('<html>ok</html>', { status: 200 }))).answer).toBeNull();
    expect((await ask(new Response('<html>accepted</html>', { status: 202 }))).answer).toBeNull();
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new Error('connection reset'));
      },
    });
    expect((await ask(new Response(broken, { status: 200 }))).answer).toBeNull();
  });
});

function kindOf(run: () => unknown): StoreErrorKind | 'no error' {
  try {
    run();
    return 'no error';
  } catch (error) {
    expect(error).toBeInstanceOf(StoreError);
    expect((error as StoreError).message).not.toContain('approved');
    return (error as StoreError).kind;
  }
}

function answer(change: Partial<GraphqlAnswer>): GraphqlAnswer {
  return { status: 200, hasErrors: false, errorCodes: [], data: { order: null }, ...change };
}

describe('readGraphqlDataOrThrow', () => {
  it('the data object', () => {
    expect(readGraphqlDataOrThrow(answer({}))).toEqual({ order: null });
  });

  it.each<[string, GraphqlAnswer | null, StoreErrorKind]>([
    ['no answer', null, 'UNAVAILABLE'],
    ['401', answer({ status: 401, hasErrors: true, data: null }), 'AUTH'],
    ['403', answer({ status: 403, data: null }), 'AUTH'],
    ['429', answer({ status: 429, data: null }), 'UNAVAILABLE'],
    ['500', answer({ status: 500, data: null }), 'UNAVAILABLE'],
    ['301', answer({ status: 301, data: null }), 'UNAVAILABLE'],
    ['ACCESS_DENIED: never "empty"', answer({ hasErrors: true, errorCodes: ['ACCESS_DENIED'], data: null }), 'AUTH'],
    ['THROTTLED', answer({ hasErrors: true, errorCodes: ['THROTTLED'], data: null }), 'UNAVAILABLE'],
    [
      'ACCESS_DENIED wins over THROTTLED',
      answer({ hasErrors: true, errorCodes: ['THROTTLED', 'ACCESS_DENIED'] }),
      'AUTH',
    ],
    ['another error', answer({ hasErrors: true, errorCodes: ['INTERNAL_SERVER_ERROR'], data: null }), 'BAD_RESPONSE'],
    ['an error without a code', answer({ hasErrors: true, data: null }), 'BAD_RESPONSE'],
    ['errors even with data', answer({ hasErrors: true, data: { order: { email: null } } }), 'BAD_RESPONSE'],
    ['no data', answer({ data: null }), 'BAD_RESPONSE'],
    ['data is a list', answer({ data: [] }), 'BAD_RESPONSE'],
    ['data is text', answer({ data: 'x' }), 'BAD_RESPONSE'],
  ])('%s', (_label, given, kind) => {
    expect(kindOf(() => readGraphqlDataOrThrow(given))).toBe(kind);
  });

  it('keeps the HTTP status on the error', () => {
    try {
      readGraphqlDataOrThrow(answer({ status: 429, data: null }));
    } catch (error) {
      expect((error as StoreError).status).toBe(429);
    }
  });
});

describe('shopifyRead', () => {
  function tokens(values: string[]): { source: ShopifyTokenSource; invalidated: string[]; asked: () => number } {
    let n = 0;
    const invalidated: string[] = [];
    const source: ShopifyTokenSource = {
      getToken: async () => values[Math.min(n++, values.length - 1)] ?? '',
      invalidate: (token) => {
        invalidated.push(token);
      },
    };
    return { source, invalidated, asked: () => n };
  }

  const ORDER = { data: { order: { id: 'gid://shopify/Order/1' } } };

  it('one request with the token, the data back, variables passed on', async () => {
    const t = tokens(['token-aaaaaaaaaaaaaaaaaaaa']);
    const f = fake(json(ORDER));
    const data = await shopifyRead(
      { shop: SHOP, tokens: t.source, fetchImpl: f.fetchImpl },
      'query ($id: ID!) { x }',
      {
        id: 'gid://shopify/Order/1',
      },
    );
    expect(data).toEqual(ORDER.data);
    expect(f.calls).toHaveLength(1);
    expect((f.calls[0]?.init.headers as Record<string, string>)['X-Shopify-Access-Token']).toBe(
      'token-aaaaaaaaaaaaaaaaaaaa',
    );
    expect(JSON.parse(String(f.calls[0]?.init.body)).variables).toEqual({ id: 'gid://shopify/Order/1' });
    expect(t.invalidated).toEqual([]);
  });

  it('a 401 drops that token and tries once more with a new one', async () => {
    const t = tokens(['token-old-aaaaaaaaaaaaaaaa', 'token-new-bbbbbbbbbbbbbbbb']);
    const f = fake(json(WRONG_TOKEN, 401), json(ORDER));
    expect(await shopifyRead({ shop: SHOP, tokens: t.source, fetchImpl: f.fetchImpl }, '{ x }')).toEqual(ORDER.data);
    expect(t.invalidated).toEqual(['token-old-aaaaaaaaaaaaaaaa']);
    expect(f.calls.map((c) => (c.init.headers as Record<string, string>)['X-Shopify-Access-Token'])).toEqual([
      'token-old-aaaaaaaaaaaaaaaa',
      'token-new-bbbbbbbbbbbbbbbb',
    ]);
  });

  it('a second 401 is AUTH, after exactly two requests', async () => {
    const t = tokens(['token-old-aaaaaaaaaaaaaaaa', 'token-new-bbbbbbbbbbbbbbbb']);
    const f = fake(json(WRONG_TOKEN, 401));
    await expect(
      shopifyRead({ shop: SHOP, tokens: t.source, fetchImpl: f.fetchImpl }, '{ x }'),
    ).rejects.toMatchObject({
      kind: 'AUTH',
    });
    expect(f.calls).toHaveLength(2);
    expect(t.invalidated).toEqual(['token-old-aaaaaaaaaaaaaaaa', 'token-new-bbbbbbbbbbbbbbbb']);
  });

  it.each<[string, Response | Error, StoreErrorKind]>([
    ['ACCESS_DENIED', json(HIDDEN_FIELDS), 'AUTH'],
    ['500', json({}, 500), 'UNAVAILABLE'],
    ['403', json({}, 403), 'AUTH'],
    ['network error', new TypeError('fetch failed'), 'UNAVAILABLE'],
  ])('no second try after %s', async (_label, reply, kind) => {
    const t = tokens(['token-aaaaaaaaaaaaaaaaaaaa']);
    const f = fake(reply);
    await expect(
      shopifyRead({ shop: SHOP, tokens: t.source, fetchImpl: f.fetchImpl }, '{ x }'),
    ).rejects.toMatchObject({
      kind,
    });
    expect(f.calls).toHaveLength(1);
    expect(t.asked()).toBe(1);
    expect(t.invalidated).toEqual([]);
  });

  it('a token error is passed on before any GraphQL request', async () => {
    const f = fake(json(ORDER));
    const source: ShopifyTokenSource = {
      getToken: async () => {
        throw new StoreError('AUTH', 'Store refused the app credentials', 401);
      },
      invalidate: () => {},
    };
    await expect(shopifyRead({ shop: SHOP, tokens: source, fetchImpl: f.fetchImpl }, '{ x }')).rejects.toMatchObject({
      kind: 'AUTH',
    });
    expect(f.calls).toEqual([]);
  });
});
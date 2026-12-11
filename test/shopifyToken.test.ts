import { describe, expect, it } from 'vitest';
import { createTokenSource } from '../src/shopify/token.js';
import { StoreError, type StoreErrorKind } from '../src/store/errors.js';
import type { FetchLike } from '../src/woo/request.js';

// The token source with a fake fetch and a fake clock: no network, no waiting.
// Measured on Shopify (M3, Dec 11, 2026): while a token is valid, a new request returns the SAME token
// with a lower expires_in (86399, then 86394 five seconds later).

const SHOP = 'lumio-gateway-demo';
const CLIENT = { clientId: '0123456789abcdef0123456789abcdef', clientSecret: 'shpss_secret_never_printed_42' };
const TOKEN_A = 'token-a-value-never-printed-00000000';
const TOKEN_B = 'token-b-value-never-printed-11111111';

type Call = { url: URL; init: RequestInit };

/** A fake Shopify token endpoint. Each call takes `takesMs` on the fake clock. */
function endpoint(answers: (Response | Error)[], clock: { t: number }, takesMs = 0) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    clock.t += takesMs;
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (answer === undefined) throw new Error('no answer');
    if (answer instanceof Error) throw answer;
    return answer.clone();
  };
  return { fetchImpl, calls };
}

function tokenAnswer(token: string, expiresIn: unknown): Response {
  return new Response(JSON.stringify({ access_token: token, scope: 'read_orders', expires_in: expiresIn }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function source(answers: (Response | Error)[], takesMs = 0) {
  const clock = { t: 1_000_000 };
  const e = endpoint(answers, clock, takesMs);
  const tokens = createTokenSource({ shop: SHOP, client: CLIENT, fetchImpl: e.fetchImpl, now: () => clock.t });
  return { tokens, clock, calls: e.calls };
}

async function errorOf(promise: Promise<unknown>): Promise<{ kind: StoreErrorKind | 'none'; message: string }> {
  try {
    await promise;
    return { kind: 'none', message: '' };
  } catch (error) {
    expect(error).toBeInstanceOf(StoreError);
    return { kind: (error as StoreError).kind, message: (error as StoreError).message };
  }
}

describe('token request', () => {
  it('POSTs the client credentials as a form to the shop, no redirects', async () => {
    const s = source([tokenAnswer(TOKEN_A, 86399)]);
    expect(await s.tokens.getToken()).toBe(TOKEN_A);
    expect(s.calls).toHaveLength(1);
    const [call] = s.calls;
    expect(call?.url.href).toBe(`https://${SHOP}.myshopify.com/admin/oauth/access_token`);
    expect(call?.init.method).toBe('POST');
    expect(call?.init.redirect).toBe('manual');
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
    expect(call?.init.headers).toEqual({
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    });
    expect(Object.fromEntries(new URLSearchParams(String(call?.init.body)))).toEqual({
      grant_type: 'client_credentials',
      client_id: CLIENT.clientId,
      client_secret: CLIENT.clientSecret,
    });
  });
});

describe('cache', () => {
  it('uses the token until 60 s before it expires, then asks again', async () => {
    const s = source([tokenAnswer(TOKEN_A, 100), tokenAnswer(TOKEN_B, 86399)]);
    expect(await s.tokens.getToken()).toBe(TOKEN_A);
    s.clock.t += 39_999; // 40 s before expiry minus 1 ms: still used
    expect(await s.tokens.getToken()).toBe(TOKEN_A);
    expect(s.calls).toHaveLength(1);
    s.clock.t += 1; // exactly 60 s before expiry: asks again
    expect(await s.tokens.getToken()).toBe(TOKEN_B);
    expect(s.calls).toHaveLength(2);
  });

  it('the expiry counts from when the request was sent, not when the answer arrived', async () => {
    const s = source([tokenAnswer(TOKEN_A, 100), tokenAnswer(TOKEN_B, 86399)], 5_000); // each answer takes 5 s
    const sentAt = s.clock.t;
    await s.tokens.getToken();
    s.clock.t = sentAt + 39_999;
    expect(await s.tokens.getToken()).toBe(TOKEN_A);
    s.clock.t = sentAt + 40_000;
    expect(await s.tokens.getToken()).toBe(TOKEN_B);
  });

  it('measured: Shopify may return the same token with a lower expires_in; it is used as given', async () => {
    const s = source([tokenAnswer(TOKEN_A, 100), tokenAnswer(TOKEN_A, 61)]);
    await s.tokens.getToken();
    s.clock.t += 40_000;
    expect(await s.tokens.getToken()).toBe(TOKEN_A); // 61 s left: more than 15 s, so used
    expect(s.calls).toHaveLength(2);
    s.clock.t += 999; // kept for 1 s (61 s minus the 60 s margin) ...
    expect(await s.tokens.getToken()).toBe(TOKEN_A);
    expect(s.calls).toHaveLength(2);
    s.clock.t += 1; // ... then asked again
    expect(await s.tokens.getToken()).toBe(TOKEN_A);
    expect(s.calls).toHaveLength(3);
  });

  it('callers at the same moment share one request', async () => {
    const s = source([tokenAnswer(TOKEN_A, 86399)]);
    const results = await Promise.all([s.tokens.getToken(), s.tokens.getToken(), s.tokens.getToken()]);
    expect(results).toEqual([TOKEN_A, TOKEN_A, TOKEN_A]);
    expect(s.calls).toHaveLength(1);
  });

  it('after a failed request the next call asks again', async () => {
    const s = source([new TypeError('fetch failed'), tokenAnswer(TOKEN_A, 86399)]);
    expect((await errorOf(s.tokens.getToken())).kind).toBe('UNAVAILABLE');
    expect(await s.tokens.getToken()).toBe(TOKEN_A);
    expect(s.calls).toHaveLength(2);
  });
});

describe('invalidate', () => {
  it('forgets that token: the next call asks again', async () => {
    const s = source([tokenAnswer(TOKEN_A, 86399), tokenAnswer(TOKEN_B, 86399)]);
    await s.tokens.getToken();
    s.tokens.invalidate(TOKEN_A);
    expect(await s.tokens.getToken()).toBe(TOKEN_B);
    expect(s.calls).toHaveLength(2);
  });

  it('keeps a newer token', async () => {
    const s = source([tokenAnswer(TOKEN_B, 86399)]);
    await s.tokens.getToken();
    s.tokens.invalidate(TOKEN_A);
    expect(await s.tokens.getToken()).toBe(TOKEN_B);
    expect(s.calls).toHaveLength(1);
  });

  it('before any token: nothing happens', () => {
    const s = source([tokenAnswer(TOKEN_A, 86399)]);
    expect(() => s.tokens.invalidate(TOKEN_A)).not.toThrow();
    expect(s.calls).toEqual([]);
  });
});

describe('errors (never a secret in the message)', () => {
  function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status });
  }

  it.each<[string, Response | Error, StoreErrorKind]>([
    ['network error', new TypeError('fetch failed'), 'UNAVAILABLE'],
    [
      '400 invalid_client',
      json({ error: 'invalid_client', error_description: `bad ${CLIENT.clientSecret}` }, 400),
      'AUTH',
    ],
    ['401', json({}, 401), 'AUTH'],
    ['403', json({}, 403), 'AUTH'],
    ['429', json({}, 429), 'UNAVAILABLE'],
    ['500', json({}, 500), 'UNAVAILABLE'],
    ['302', new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } }), 'UNAVAILABLE'],
    ['200 not JSON', new Response('<html>', { status: 200 }), 'BAD_RESPONSE'],
    ['200 JSON list', json([]), 'BAD_RESPONSE'],
    ['200 null', json(null), 'BAD_RESPONSE'],
    ['no token', json({ expires_in: 86399 }), 'BAD_RESPONSE'],
    ['token too short', tokenAnswer('short', 86399), 'BAD_RESPONSE'],
    ['token with a space', tokenAnswer('token with a space 0123456789', 86399), 'BAD_RESPONSE'],
    ['token not text', json({ access_token: 12345678901234567890, expires_in: 86399 }), 'BAD_RESPONSE'],
    ['no expires_in', json({ access_token: TOKEN_A }), 'BAD_RESPONSE'],
    ['expires_in as text', tokenAnswer(TOKEN_A, '86399'), 'BAD_RESPONSE'],
    ['expires_in not whole', tokenAnswer(TOKEN_A, 86399.5), 'BAD_RESPONSE'],
    ['expires_in 15 s: about to expire', tokenAnswer(TOKEN_A, 15), 'UNAVAILABLE'],
    ['expires_in 0', tokenAnswer(TOKEN_A, 0), 'UNAVAILABLE'],
    ['expires_in negative', tokenAnswer(TOKEN_A, -1), 'UNAVAILABLE'],
  ])('%s', async (_label, answer, kind) => {
    const s = source([answer]);
    const error = await errorOf(s.tokens.getToken());
    expect(error.kind).toBe(kind);
    for (const secret of [CLIENT.clientId, CLIENT.clientSecret, TOKEN_A]) {
      expect(error.message).not.toContain(secret);
    }
  });

  it('16 s left is enough', async () => {
    const s = source([tokenAnswer(TOKEN_A, 16)]);
    expect(await s.tokens.getToken()).toBe(TOKEN_A);
  });

  it('a token that is about to expire is not kept', async () => {
    const s = source([tokenAnswer(TOKEN_A, 15), tokenAnswer(TOKEN_B, 86399)]);
    expect((await errorOf(s.tokens.getToken())).kind).toBe('UNAVAILABLE');
    expect(await s.tokens.getToken()).toBe(TOKEN_B);
  });
});
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSlackLogger, formatLogLine, maskSecrets, type LogSink } from '../src/approvals/slackLog.js';

// Fake values used only in tests (not real tokens or URLs).
const APP_TOKEN = 'xapp-1-A0CRZTWH005-1234567890123-' + 'a'.repeat(64);
const BOT_TOKEN = 'xoxb-1234567890123-1234567890123-' + 'B'.repeat(24);
const WSS = 'wss://wss-primary.slack.com/link/?ticket=abcdef12-3456-7890&app_id=A0CRZTWH005';
const RESPONSE_URL = 'https://hooks.slack.com/actions/T0B9T3UEM0F/1234567890/AbCdEfGhIjKlMnOp';
const VERIFY = 'Zx9TestVerificationTok1';

function recorder() {
  const lines: [string, string][] = [];
  const sink: LogSink = (level, line) => lines.push([level, line]);
  return { lines, sink };
}

describe('maskSecrets', () => {
  it.each([
    [`app token ${APP_TOKEN} end`, 'app token <slack-token> end'],
    [`bot ${BOT_TOKEN}`, 'bot <slack-token>'],
    ['user xoxp-1-2-3-abc and refresh xoxe-1-xyz', 'user <slack-token> and refresh <slack-token>'],
    ['rotating xoxe.xapp-1-ABC', 'rotating xoxe.<slack-token>'],
    [`connecting to ${WSS} now`, 'connecting to <websocket-url> now'],
    ['plain ws://localhost:9000/socket?ticket=1 too', 'plain <websocket-url> too'],
    [`respond via ${RESPONSE_URL}`, 'respond via <response-url>'],
    ['Authorization: Bearer abc.def-ghi', 'Authorization: Bearer <masked>'],
    [`{"type":"block_actions","token":"${VERIFY}","x":1}`, '{"type":"block_actions","token":"<masked>","x":1}'],
    [`token=${VERIFY}&channel=C0CSZHM2K1N`, 'token=<masked>&channel=C0CSZHM2K1N'],
    [`'token': '${VERIFY}'`, "'token': '<masked>'"],
  ])('%s', (input, expected) => {
    expect(maskSecrets(input)).toBe(expected);
  });

  it('leaves ordinary lines alone (IDs are not secrets)', () => {
    const line = 'An API error occurred: invalid_auth (team T0B9T3UEM0F, channel C0CSZHM2K1N, user U0BB2S2Q456)';
    expect(maskSecrets(line)).toBe(line);
    expect(maskSecrets('Now connected to Slack')).toBe('Now connected to Slack');
  });
});

describe('formatLogLine', () => {
  it('joins text, numbers, booleans, null and undefined', () => {
    expect(formatLogLine(['a', 1, true, null, undefined, 10n])).toBe('a 1 true null undefined 10');
  });

  it('never prints an object, even one full of secrets', () => {
    const payload = { token: VERIFY, response_url: RESPONSE_URL, user: { id: 'U0BB2S2Q456', name: 'ali' } };
    const line = formatLogLine(['received', payload, ['array'], new Map()]);
    expect(line).toBe('received <object omitted> <object omitted> <object omitted>');
  });

  it('an Error: name, string code and masked message, no stack', () => {
    const error = Object.assign(new TypeError(`bad token ${BOT_TOKEN}`), { code: 'slack_webapi_platform_error' });
    expect(formatLogLine(['failed:', error])).toBe(
      'failed: TypeError (slack_webapi_platform_error): bad token <slack-token>',
    );
    const plain = new Error('timeout');
    expect(formatLogLine([plain])).toBe('Error: timeout');
    expect(formatLogLine([Object.assign(new Error('x'), { code: 42 })])).toBe('Error: x');
  });

  it('one entry is one line: control characters become one space', () => {
    expect(formatLogLine(['first\nsecond\r\n\tthird\u0000\u007fend'])).toBe('first second third end');
  });

  it('masks after joining, so a secret split over two arguments is still masked', () => {
    expect(formatLogLine(['token:', VERIFY])).toBe('token: <masked>');
  });

  it('cuts at 1000 characters', () => {
    expect(formatLogLine(['x'.repeat(1000)])).toBe('x'.repeat(1000));
    expect(formatLogLine(['x'.repeat(1001)])).toBe(`${'x'.repeat(1000)}...`);
  });
});

describe('createSlackLogger', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('info, warn and error go to the sink, masked; debug never does', () => {
    const { lines, sink } = recorder();
    const logger = createSlackLogger(sink);
    logger.debug('payload', `{"token":"${VERIFY}"}`);
    logger.info('Now connected to Slack');
    logger.warn('retrying', WSS);
    logger.error('failed', new Error(`bad ${APP_TOKEN}`));
    expect(lines).toEqual([
      ['info', 'Now connected to Slack'],
      ['warn', 'retrying <websocket-url>'],
      ['error', 'failed Error: bad <slack-token>'],
    ]);
  });

  it('cannot be switched to debug: setLevel is ignored, the level stays info', () => {
    const { lines, sink } = recorder();
    const logger = createSlackLogger(sink);
    logger.setLevel('debug' as Parameters<typeof logger.setLevel>[0]);
    logger.debug('still nothing');
    expect(lines).toEqual([]);
    expect(logger.getLevel()).toBe('info');
    logger.setName('bolt-app');
    logger.info('x');
    expect(lines).toEqual([['info', 'x']]);
  });

  it('by default writes one stderr line per entry with [slack] and the level', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const logger = createSlackLogger();
    logger.warn('socket closed', RESPONSE_URL);
    logger.debug('never');
    expect(spy.mock.calls).toEqual([['[slack] WARN socket closed <response-url>']]);
    expect(log).not.toHaveBeenCalled();
  });
});
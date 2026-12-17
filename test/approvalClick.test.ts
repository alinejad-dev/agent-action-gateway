import { describe, expect, it } from 'vitest';
import {
  decideClick,
  describeClickDecision,
  NOT_APPROVER_TEXT,
  readClick,
  type ClickConfig,
  type ClickFields,
} from '../src/approvals/click.js';
import { approvalMessage, type Block } from '../src/approvals/message.js';
import { describeApproverIdsProblem } from '../src/slack/keys.js';

const REQUEST_ID = 'f6393d45-808f-45f8-96b6-be02b28e3689';
const TEAM = 'T0B9T3UEM0F';
const CHANNEL = 'C0CSZHM2K1N';
const APPROVER = 'U0BB2S2Q456';
const VERIFICATION_TOKEN = 'verification-token-never-kept';
const RESPONSE_URL = 'https://hooks.slack.com/actions/T0B9T3UEM0F/1234567890/abcdefSECRETpart';

// The shape measured in S2 (Dec 17): a block_actions payload from a message button.
type Json = Record<string, unknown>;

function payload(change: Json = {}, action: Json = {}): Json {
  return {
    type: 'block_actions',
    token: VERIFICATION_TOKEN,
    api_app_id: 'A0CRZTWH005',
    team: { id: TEAM, domain: 'lumio' },
    user: { id: APPROVER, username: 'ali', name: 'ali', team_id: TEAM },
    channel: { id: CHANNEL, name: 'gateway-approvals' },
    container: { type: 'message', message_ts: '1797491738.218199', channel_id: CHANNEL, is_ephemeral: false },
    message: { ts: '1797491738.218199', text: 'Refund needs approval: order 22, 89.00 USD' },
    trigger_id: '123.456.abc',
    response_url: RESPONSE_URL,
    actions: [
      {
        type: 'button',
        action_id: 'approve_refund',
        block_id: 'xyz',
        value: REQUEST_ID,
        action_ts: '1797491800.123456',
        ...action,
      },
    ],
    ...change,
  };
}

const CLICK: ClickFields = {
  teamId: TEAM,
  channelId: CHANNEL,
  userId: APPROVER,
  messageTs: '1797491738.218199',
  actionId: 'approve_refund',
  value: REQUEST_ID,
};

const CONFIG: ClickConfig = { teamId: TEAM, channelId: CHANNEL, approverIds: [APPROVER, 'W0OTHER0001'] };

describe('readClick (only the listed fields of the Slack payload)', () => {
  it('reads a button click as measured in S2', () => {
    expect(readClick(payload())).toEqual({ click: CLICK, responseUrl: RESPONSE_URL });
  });

  it('keeps neither the verification token nor anything else that was not asked for', () => {
    const read = readClick(payload());
    const kept = JSON.stringify(read?.click);
    expect(kept).not.toContain(VERIFICATION_TOKEN);
    expect(kept).not.toContain('trigger');
    expect(kept).not.toContain('hooks.slack.com');
    expect(Object.keys(read?.click ?? {}).sort()).toEqual(
      ['actionId', 'channelId', 'messageTs', 'teamId', 'userId', 'value'].sort(),
    );
  });

  it.each([
    ['http instead of https', 'http://hooks.slack.com/actions/T/1/x'],
    ['another host', 'https://example.com/actions/T/1/x'],
    ['a look-alike host', 'https://hooks.slack.com.example.com/actions/T/1/x'],
    ['a host that only ends like Slack', 'https://evilhooks.slack.com/x'],
    ['another port', 'https://hooks.slack.com:8443/actions/T/1/x'],
    ['user info in front of the host', 'https://user@example.com/x'],
    ['a user name in front of the Slack host', 'https://user@hooks.slack.com/actions/T/1/x'],
    ['a password in front of the Slack host', 'https://:pw@hooks.slack.com/actions/T/1/x'],
    ['not a URL', 'hooks.slack.com/actions'],
    ['a number', 42],
    ['missing', undefined],
  ])('drops a response_url with %s, but still reads the click', (_name, url) => {
    const read = readClick(payload({ response_url: url }));
    expect(read?.click).toEqual(CLICK);
    expect(read?.responseUrl).toBeNull();
  });

  it.each([
    ['not an object', 'block_actions'],
    ['null', null],
    ['an array', [payload()]],
  ])('refuses %s', (_name, value) => {
    expect(readClick(value)).toBeNull();
  });

  it.each([
    ['another payload type', { type: 'view_submission' }],
    ['no actions', { actions: [] }],
    [
      'two actions',
      { actions: [{ action_id: 'approve_refund', value: REQUEST_ID }, { action_id: 'x', value: 'y' }] },
    ],
    ['actions not a list', { actions: { action_id: 'approve_refund', value: REQUEST_ID } }],
    ['no team', { team: undefined }],
    ['team id not a string', { team: { id: 5 } }],
    ['no channel (not a message button)', { channel: undefined }],
    ['empty channel id', { channel: { id: '' } }],
    ['no user', { user: undefined }],
    ['user id too long', { user: { id: `U${'A'.repeat(64)}` } }],
    ['no container', { container: undefined }],
    ['message_ts in another format', { container: { message_ts: '1797491738' } }],
    ['message_ts as a number', { container: { message_ts: 1797491738.218199 } }],
  ])('refuses %s', (_name, change) => {
    expect(readClick(payload(change))).toBeNull();
  });

  it.each([
    ['no action_id', { action_id: undefined }],
    ['no value', { value: undefined }],
    ['an empty value', { value: '' }],
    ['a value that is not a string', { value: 12 }],
    ['a value longer than Slack allows', { value: 'a'.repeat(2001) }],
  ])('refuses an action with %s', (_name, action) => {
    expect(readClick(payload({}, action))).toBeNull();
  });
});

describe('decideClick (fixed order: workspace, channel, action, request id, user id, approver list)', () => {
  it('an approver clicking Approve -> decide approve', () => {
    expect(decideClick(CLICK, CONFIG)).toEqual({
      kind: 'decide',
      requestId: REQUEST_ID,
      userId: APPROVER,
      decision: 'approve',
    });
  });

  it('an approver clicking Deny -> decide deny (W... member ids too)', () => {
    expect(decideClick({ ...CLICK, actionId: 'deny_refund', userId: 'W0OTHER0001' }, CONFIG)).toEqual({
      kind: 'decide',
      requestId: REQUEST_ID,
      userId: 'W0OTHER0001',
      decision: 'deny',
    });
  });

  it('someone not on the list -> not_approver, with the request to audit the refusal on', () => {
    expect(decideClick({ ...CLICK, userId: 'U0NOTALLOWED' }, CONFIG)).toEqual({
      kind: 'not_approver',
      requestId: REQUEST_ID,
      userId: 'U0NOTALLOWED',
    });
  });

  it('an empty approver list lets nobody decide', () => {
    expect(decideClick(CLICK, { ...CONFIG, approverIds: [] }).kind).toBe('not_approver');
  });

  it.each([
    ['OTHER_WORKSPACE', { teamId: 'T0OTHER0000' }],
    ['OTHER_CHANNEL', { channelId: 'C0OTHER0000' }],
    ['UNKNOWN_ACTION', { actionId: 'approve' }],
    ['UNKNOWN_ACTION', { actionId: 'APPROVE_REFUND' }],
    ['BAD_VALUE', { value: REQUEST_ID.toUpperCase() }],
    ['BAD_VALUE', { value: `${REQUEST_ID} ` }],
    ['BAD_VALUE', { value: 'not-a-uuid' }],
    ['BAD_USER', { userId: 'U123' }],
    ['BAD_USER', { userId: 'B0CSZPAE6GG' }],
    ['BAD_USER', { userId: 'u0bb2s2q456' }],
  ])('%s: %o', (reason, change) => {
    expect(decideClick({ ...CLICK, ...change }, CONFIG)).toEqual({ kind: 'ignore', reason });
  });

  it('a user id that is not a member id is ignored even if it is on the list', () => {
    expect(decideClick({ ...CLICK, userId: 'U123' }, { ...CONFIG, approverIds: ['U123'] })).toEqual({
      kind: 'ignore',
      reason: 'BAD_USER',
    });
  });

  it('checks in the fixed order (the first failing check is the reason)', () => {
    const everythingWrong = {
      teamId: 'T0OTHER0000',
      channelId: 'C0OTHER0000',
      userId: 'U123',
      messageTs: '1.1',
      actionId: 'x',
      value: 'y',
    };
    expect(decideClick(everythingWrong, CONFIG)).toEqual({ kind: 'ignore', reason: 'OTHER_WORKSPACE' });
    expect(decideClick({ ...everythingWrong, teamId: TEAM }, CONFIG)).toEqual({
      kind: 'ignore',
      reason: 'OTHER_CHANNEL',
    });
    const inChannel = { ...everythingWrong, teamId: TEAM, channelId: CHANNEL };
    expect(decideClick(inChannel, CONFIG)).toEqual({ kind: 'ignore', reason: 'UNKNOWN_ACTION' });
    expect(decideClick({ ...inChannel, actionId: 'deny_refund' }, CONFIG)).toEqual({
      kind: 'ignore',
      reason: 'BAD_VALUE',
    });
    expect(decideClick({ ...inChannel, actionId: 'deny_refund', value: REQUEST_ID }, CONFIG)).toEqual({
      kind: 'ignore',
      reason: 'BAD_USER',
    });
  });

  it('accepts every member id that slack-keys accepts for SLACK_APPROVER_IDS', () => {
    for (const id of ['U0BB2S2Q456', 'W12345678', `U${'A'.repeat(31)}`]) {
      expect(describeApproverIdsProblem([id])).toBeNull();
      expect(decideClick({ ...CLICK, userId: id }, { ...CONFIG, approverIds: [id] }).kind).toBe('decide');
    }
  });

  it('works on the buttons of a real approval message', () => {
    const message = approvalMessage(
      {
        requestId: REQUEST_ID,
        orderId: '22',
        amountCents: 8900,
        currency: 'USD',
        platform: 'woocommerce',
        storeId: 'lumio-demo',
        expiresAt: new Date('2026-12-18T09:05:00Z'),
      },
      null,
      { autoApproveMaxCents: 2500, policyCurrency: 'USD', deniedCooldownDays: 7, timeZone: 'UTC' },
      new Date('2026-12-17T09:00:00Z'),
    );
    const actions = message.blocks.find((b): b is Extract<Block, { type: 'actions' }> => b.type === 'actions');
    const decisions = actions?.elements.map((button) => {
      const read = readClick(payload({}, { action_id: button.action_id, value: button.value }));
      return read === null ? null : decideClick(read.click, CONFIG);
    });
    expect(decisions).toEqual([
      { kind: 'decide', requestId: REQUEST_ID, userId: APPROVER, decision: 'approve' },
      { kind: 'decide', requestId: REQUEST_ID, userId: APPROVER, decision: 'deny' },
    ]);
  });
});

describe('describeClickDecision (log lines) and the refusal text', () => {
  it('names only checked values', () => {
    expect(describeClickDecision({ kind: 'ignore', reason: 'BAD_VALUE' })).toBe('click ignored: BAD_VALUE');
    expect(describeClickDecision({ kind: 'not_approver', requestId: REQUEST_ID, userId: 'U0NOTALLOWED' })).toBe(
      `click refused: NOT_APPROVER, user U0NOTALLOWED, request ${REQUEST_ID}`,
    );
    expect(describeClickDecision({ kind: 'decide', requestId: REQUEST_ID, userId: APPROVER, decision: 'deny' })).toBe(
      `click: deny by ${APPROVER}, request ${REQUEST_ID}`,
    );
  });

  it('a click with a bad value never logs the value', () => {
    const decision = decideClick({ ...CLICK, value: 'secret-looking-value' }, CONFIG);
    expect(describeClickDecision(decision)).not.toContain('secret-looking-value');
  });

  it('tells the clicker that nothing changed', () => {
    expect(NOT_APPROVER_TEXT).toBe('You are not on the approver list. Nothing changed.');
  });
});
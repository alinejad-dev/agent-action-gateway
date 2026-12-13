import { describe, expect, it } from 'vitest';
import {
  ALL_SLACK_VARS,
  describeApproverIdsProblem,
  describeChannelProblem,
  describeTokenProblem,
  formatApproverIds,
  MAX_APPROVERS,
  missingForApprovals,
  normalizeApproverIds,
  resolveSlackSettings,
} from '../src/slack/keys.js';

// Fake values used only in tests (not real tokens).
const APP_TOKEN = 'xapp-1-A0CRZTWH005-1234567890123-' + 'a'.repeat(64);
const BOT_TOKEN = 'xoxb-1234567890123-1234567890123-' + 'B'.repeat(24);
const CHANNEL = 'C0ABCDEF123';
const ALI = 'U0ABCDEF123';
const OTHER = 'W0ZYXWV9876';

const full = {
  SLACK_APP_TOKEN: APP_TOKEN,
  SLACK_BOT_TOKEN: BOT_TOKEN,
  SLACK_APPROVAL_CHANNEL: CHANNEL,
  SLACK_APPROVER_IDS: `${ALI},${OTHER}`,
};

describe('variable names', () => {
  it('are the four names in .env.example', () => {
    expect(ALL_SLACK_VARS).toEqual([
      'SLACK_APP_TOKEN',
      'SLACK_BOT_TOKEN',
      'SLACK_APPROVAL_CHANNEL',
      'SLACK_APPROVER_IDS',
    ]);
  });
});

describe('describeTokenProblem', () => {
  it('accepts an app-level token and a bot token in their own slot', () => {
    expect(describeTokenProblem('app', APP_TOKEN)).toBeNull();
    expect(describeTokenProblem('bot', BOT_TOKEN)).toBeNull();
  });

  it('accepts the shortest and the longest length', () => {
    expect(describeTokenProblem('bot', 'xoxb-' + '1'.repeat(15))).toBeNull();
    expect(describeTokenProblem('app', 'xapp-' + '1'.repeat(251))).toBeNull();
  });

  it('says when nothing was entered', () => {
    expect(describeTokenProblem('app', '')).toBe('nothing was entered');
    expect(describeTokenProblem('bot', '')).toBe('nothing was entered');
  });

  it('names the other token when it is pasted into the wrong slot', () => {
    expect(describeTokenProblem('app', BOT_TOKEN)).toBe(
      'this is the bot token (starts with xoxb-), not the app-level token',
    );
    expect(describeTokenProblem('bot', APP_TOKEN)).toBe(
      'this is the app-level token (starts with xapp-), not the bot token',
    );
  });

  it('refuses rotating tokens (token rotation is off)', () => {
    for (const kind of ['app', 'bot'] as const) {
      expect(describeTokenProblem(kind, 'xoxe.xapp-1-' + 'a'.repeat(40))).toBe(
        'this is a rotating token (starts with xoxe.); token rotation is off for this app',
      );
      expect(describeTokenProblem(kind, 'xoxe.xoxb-1-' + 'a'.repeat(40))).toMatch(/rotating token/);
    }
  });

  it.each([
    ['a user token', 'xoxp-' + '1'.repeat(40)],
    ['a signing secret', 'f'.repeat(32)],
    ['the prefix in capitals', 'XOXB-' + '1'.repeat(40)],
    ['a space before the prefix', ' xoxb-' + '1'.repeat(40)],
  ])('refuses %s in the bot slot and names only the length', (_name, value) => {
    expect(describeTokenProblem('bot', value)).toBe(
      `expected a bot token that starts with xoxb- (got ${value.length} characters)`,
    );
  });

  it('names the expected prefix of the app-level token', () => {
    expect(describeTokenProblem('app', 'f'.repeat(32))).toBe(
      'expected an app-level token that starts with xapp- (got 32 characters)',
    );
  });

  it.each([
    ['too short', 'xoxb-' + '1'.repeat(14)],
    ['too long', 'xoxb-' + '1'.repeat(252)],
    ['a space', 'xoxb-123 456-' + '1'.repeat(20)],
    ['a dot', 'xoxb-123.456-' + '1'.repeat(20)],
    ['an underscore', 'xoxb-123_456-' + '1'.repeat(20)],
    ['a quote', 'xoxb-123"456-' + '1'.repeat(20)],
    ['a line break', 'xoxb-123\n456-' + '1'.repeat(20)],
  ])('refuses a bot token with %s', (_name, value) => {
    expect(describeTokenProblem('bot', value)).toBe(
      `expected 20 to 256 characters A-Z, a-z, 0-9 or "-" (got ${value.length} characters)`,
    );
  });

  it('never puts the token in a message', () => {
    const values = [
      APP_TOKEN,
      BOT_TOKEN,
      'xoxb-secret!value-1234567890',
      'xoxp-secretvalue1234567890',
      'secretvalue',
    ];
    for (const kind of ['app', 'bot'] as const) {
      for (const value of values) {
        const problem = describeTokenProblem(kind, value) ?? '';
        expect(problem).not.toContain('secret');
        expect(problem).not.toContain(value.slice(5, 15));
      }
    }
  });
});

describe('describeChannelProblem', () => {
  it('accepts a channel ID', () => {
    expect(describeChannelProblem(CHANNEL)).toBeNull();
    expect(describeChannelProblem('C' + 'A'.repeat(8))).toBeNull();
    expect(describeChannelProblem('C' + '9'.repeat(31))).toBeNull();
  });

  it('says when nothing was entered', () => {
    expect(describeChannelProblem('')).toBe('nothing was entered');
  });

  it('explains that the name is not the ID', () => {
    expect(describeChannelProblem('#gateway-approvals')).toBe(
      'expected the channel ID (e.g. C0123456789), not the channel name',
    );
  });

  it.each([
    'gateway-approvals',
    'c0abcdef123',
    'C0abcdef123',
    'C' + 'A'.repeat(7),
    'C' + 'A'.repeat(32),
    'G0ABCDEF123',
    'D0ABCDEF123',
    ALI,
    'C0ABC DEF12',
    ' C0ABCDEF123',
  ])('refuses %j and names only the length', (value) => {
    expect(describeChannelProblem(value)).toBe(
      `expected a channel ID: C and then 8 to 31 characters A-Z or 0-9 (got ${value.length} characters)`,
    );
  });
});

describe('normalizeApproverIds and formatApproverIds', () => {
  it.each([
    [ALI, [ALI]],
    [` ${ALI} `, [ALI]],
    [`${ALI},${OTHER}`, [ALI, OTHER]],
    [`${ALI}, ${OTHER}`, [ALI, OTHER]],
    [`${ALI},,${OTHER},`, [ALI, OTHER]],
    [`${OTHER},${ALI},${OTHER}`, [OTHER, ALI]],
    ['', []],
    [' , ', []],
  ])('%j -> %j', (input, expected) => {
    expect(normalizeApproverIds(input)).toEqual(expected);
  });

  it('writes the list with commas and no spaces', () => {
    expect(formatApproverIds([ALI, OTHER])).toBe(`${ALI},${OTHER}`);
    expect(formatApproverIds([ALI])).toBe(ALI);
  });
});

describe('describeApproverIdsProblem', () => {
  it('accepts U and W member IDs', () => {
    expect(describeApproverIdsProblem([ALI])).toBeNull();
    expect(describeApproverIdsProblem([ALI, OTHER])).toBeNull();
    expect(describeApproverIdsProblem(['U' + 'A'.repeat(8), 'U' + '9'.repeat(31)])).toBeNull();
  });

  it('says when nothing was entered', () => {
    expect(describeApproverIdsProblem([])).toBe('nothing was entered');
  });

  it(`allows at most ${MAX_APPROVERS} people`, () => {
    const ids = Array.from({ length: 11 }, (_, index) => `U0ABCDEF${String(index).padStart(3, '0')}`);
    expect(describeApproverIdsProblem(ids.slice(0, 10))).toBeNull();
    expect(describeApproverIdsProblem(ids)).toBe('at most 10 member IDs (got 11)');
  });

  it.each([
    ['a channel ID', CHANNEL],
    ['a bot user name', '@Action Gateway'],
    ['lower case', 'u0abcdef123'],
    ['too short', 'U' + 'A'.repeat(7)],
    ['too long', 'U' + 'A'.repeat(32)],
    ['a token pasted by mistake', BOT_TOKEN],
  ])('refuses %s and names the item by position, never its text', (_name, value) => {
    const problem = describeApproverIdsProblem([ALI, value]);
    expect(problem).toBe(
      `item 2: expected a member ID: U or W and then 8 to 31 characters A-Z or 0-9 (got ${value.length} characters)`,
    );
    expect(problem).not.toContain(value);
  });

  it('reports the first bad item', () => {
    expect(describeApproverIdsProblem(['bad', ALI, 'worse'])).toMatch(/^item 1: /);
  });
});

describe('resolveSlackSettings', () => {
  it('nothing set is valid (setup not started) and everything is missing', () => {
    const result = resolveSlackSettings({});
    expect(result).toEqual({
      ok: true,
      settings: { appToken: null, botToken: null, channel: null, approverIds: [] },
    });
    if (result.ok) {
      expect(missingForApprovals(result.settings)).toEqual(ALL_SLACK_VARS);
    }
  });

  it('empty strings count as not set', () => {
    const empty = Object.fromEntries(ALL_SLACK_VARS.map((name) => [name, '']));
    expect(resolveSlackSettings(empty)).toEqual(resolveSlackSettings({}));
  });

  it('everything set: complete for the approval process', () => {
    const result = resolveSlackSettings(full);
    expect(result).toEqual({
      ok: true,
      settings: { appToken: APP_TOKEN, botToken: BOT_TOKEN, channel: CHANNEL, approverIds: [ALI, OTHER] },
    });
    if (result.ok) {
      expect(missingForApprovals(result.settings)).toEqual([]);
    }
  });

  it.each(ALL_SLACK_VARS)('step by step: only %s missing', (name) => {
    const result = resolveSlackSettings({ ...full, [name]: '' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(missingForApprovals(result.settings)).toEqual([name]);
    }
  });

  it('reads a hand-written list with spaces and repeats', () => {
    const result = resolveSlackSettings({ ...full, SLACK_APPROVER_IDS: ` ${ALI} , ${ALI}` });
    expect(result.ok && result.settings.approverIds).toEqual([ALI]);
  });

  it('a list of only commas counts as invalid, not as missing', () => {
    expect(resolveSlackSettings({ SLACK_APPROVER_IDS: ',' })).toEqual({
      ok: false,
      problems: ['SLACK_APPROVER_IDS: nothing was entered'],
    });
  });

  it('lists every invalid value, by variable, without the values', () => {
    const env = {
      SLACK_APP_TOKEN: BOT_TOKEN,
      SLACK_BOT_TOKEN: 'xoxb-short',
      SLACK_APPROVAL_CHANNEL: '#gateway-approvals',
      SLACK_APPROVER_IDS: `${ALI},${CHANNEL}`,
    };
    const result = resolveSlackSettings(env);
    expect(result).toEqual({
      ok: false,
      problems: [
        'SLACK_APP_TOKEN: this is the bot token (starts with xoxb-), not the app-level token',
        'SLACK_BOT_TOKEN: expected 20 to 256 characters A-Z, a-z, 0-9 or "-" (got 10 characters)',
        'SLACK_APPROVAL_CHANNEL: expected the channel ID (e.g. C0123456789), not the channel name',
        'SLACK_APPROVER_IDS: item 2: expected a member ID: U or W and then 8 to 31 characters A-Z or 0-9 ' +
          '(got 11 characters)',
      ],
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain(BOT_TOKEN.slice(5));
    expect(text).not.toContain(CHANNEL);
  });

  it('one invalid value makes the whole result invalid', () => {
    expect(resolveSlackSettings({ ...full, SLACK_BOT_TOKEN: APP_TOKEN }).ok).toBe(false);
    expect(resolveSlackSettings({ ...full, SLACK_APPROVAL_CHANNEL: 'C1' }).ok).toBe(false);
  });

  it('ignores unrelated variables', () => {
    expect(resolveSlackSettings({ ...full, SLACK_SIGNING_SECRET: 'x', SLACK_CLIENT_SECRET: 'y' })).toEqual(
      resolveSlackSettings(full),
    );
  });
});
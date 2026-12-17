import { describe, expect, it } from 'vitest';
import {
  isKnownTimeZone,
  loadPolicy,
  parsePolicyFile,
  PolicyFileError,
} from '../src/policy/policyFile.js';

// A valid file; each invalid case below changes exactly one thing.
function validFile(): Record<string, any> {
  return {
    policyVersion: 'test-1',
    refund: {
      currency: 'USD',
      autoApproveMaxCents: 2500,
      returnWindowDays: 30,
      timeZone: 'UTC',
      refundableStatuses: ['completed'],
      allowPartialRefunds: true,
    },
    approval: {
      expiresAfterMinutes: 1440,
      deniedCooldownDays: 7,
    },
    cancel: {
      cancellableStatuses: ['pending', 'on_hold', 'processing'],
    },
    store: {
      storeId: 'lumio-demo',
      deliveredMetaKey: 'lumio_delivered_date',
      apiRefund: false,
      apiRestock: false,
    },
  };
}

function problemsOf(text: string): readonly string[] {
  try {
    parsePolicyFile(text);
  } catch (error) {
    expect(error).toBeInstanceOf(PolicyFileError);
    return (error as PolicyFileError).problems;
  }
  throw new Error('expected PolicyFileError');
}

describe('the committed config/policy.json', () => {
  it('loads with the agreed rules', () => {
    const policy = loadPolicy();
    expect(policy.refund).toMatchObject({
      currency: 'USD',
      autoApproveMaxCents: 2500,
      returnWindowDays: 30,
      timeZone: 'UTC', // the store's WordPress setting is UTC+0 (checked Nov 24)
      refundableStatuses: ['completed'],
      allowPartialRefunds: true,
    });
    expect(policy.refund.policyVersion).toMatch(/^2026-12-17\.1\+[0-9a-f]{12}$/);
    expect(policy.approval).toEqual({
      expiresAfterMinutes: 1440, // 24 hours to decide (P3-1)
      deniedCooldownDays: 7, // a denied order cannot be asked again for 7 days, any amount (A3)
      policyVersion: policy.refund.policyVersion,
    });
    expect(policy.cancel).toEqual({
      cancellableStatuses: ['pending', 'on_hold', 'processing'], // never completed (P2-5)
      policyVersion: policy.refund.policyVersion,
    });
    expect(policy.store).toEqual({
      storeId: 'lumio-demo',
      deliveredMetaKey: 'lumio_delivered_date',
      apiRefund: false,
      apiRestock: false,
    });
  });
});

describe('parsePolicyFile', () => {
  it('returns the rules, with the store settings kept apart', () => {
    const policy = parsePolicyFile(JSON.stringify(validFile()));
    expect(policy.refund.currency).toBe('USD');
    expect(policy.refund.refundableStatuses).toEqual(['completed']);
    expect(policy.store.deliveredMetaKey).toBe('lumio_delivered_date');
    expect('deliveredMetaKey' in policy.refund).toBe(false);
    expect('apiRefund' in policy.refund).toBe(false);
  });

  it('freezes the result so the rules cannot be changed at runtime', () => {
    const policy = parsePolicyFile(JSON.stringify(validFile()));
    expect(Object.isFrozen(policy)).toBe(true);
    expect(Object.isFrozen(policy.refund)).toBe(true);
    expect(Object.isFrozen(policy.refund.refundableStatuses)).toBe(true);
    expect(Object.isFrozen(policy.approval)).toBe(true);
    expect(Object.isFrozen(policy.cancel)).toBe(true);
    expect(Object.isFrozen(policy.cancel.cancellableStatuses)).toBe(true);
    expect(Object.isFrozen(policy.store)).toBe(true);
  });

  it('builds the version from the label and the file hash', () => {
    const text = JSON.stringify(validFile());
    const a = parsePolicyFile(text).refund.policyVersion;
    expect(a).toMatch(/^test-1\+[0-9a-f]{12}$/);
    expect(parsePolicyFile(text).refund.policyVersion).toBe(a);
  });

  it('gives refund and cancel the same version (one file, one version)', () => {
    const policy = parsePolicyFile(JSON.stringify(validFile()));
    expect(policy.cancel.policyVersion).toBe(policy.refund.policyVersion);
    expect('refundableStatuses' in policy.cancel).toBe(false);
    expect('cancellableStatuses' in policy.refund).toBe(false);
  });

  it('gives the approval rules the same version, kept apart from the refund rules', () => {
    const policy = parsePolicyFile(JSON.stringify(validFile()));
    expect(policy.approval).toEqual({
      expiresAfterMinutes: 1440,
      deniedCooldownDays: 7,
      policyVersion: policy.refund.policyVersion,
    });
    expect('expiresAfterMinutes' in policy.refund).toBe(false);
    expect('autoApproveMaxCents' in policy.approval).toBe(false);
  });

  it('gives a new version when only an approval rule changes', () => {
    const changed = validFile();
    changed.approval.expiresAfterMinutes = 60;
    const before = parsePolicyFile(JSON.stringify(validFile())).approval.policyVersion;
    const after = parsePolicyFile(JSON.stringify(changed)).approval.policyVersion;
    expect(after).not.toBe(before);
  });

  it.each([
    [5, 1],
    [10080, 365],
  ])('accepts the limits: %i minutes, %i days', (minutes, days) => {
    const file = validFile();
    file.approval = { expiresAfterMinutes: minutes, deniedCooldownDays: days };
    expect(parsePolicyFile(JSON.stringify(file)).approval).toMatchObject({
      expiresAfterMinutes: minutes,
      deniedCooldownDays: days,
    });
  });

  it('gives a new version when only a cancel rule changes', () => {
    const changed = validFile();
    changed.cancel.cancellableStatuses = ['pending'];
    const before = parsePolicyFile(JSON.stringify(validFile())).cancel.policyVersion;
    const after = parsePolicyFile(JSON.stringify(changed)).cancel.policyVersion;
    expect(after).not.toBe(before);
  });

  it('accepts a shorter cancel status list', () => {
    const file = validFile();
    file.cancel.cancellableStatuses = ['on_hold'];
    expect(parsePolicyFile(JSON.stringify(file)).cancel.cancellableStatuses).toEqual(['on_hold']);
  });

  it('gives a new version when a rule changes but the label does not', () => {
    const changed = validFile();
    changed.refund.autoApproveMaxCents = 2501;
    const before = parsePolicyFile(JSON.stringify(validFile())).refund.policyVersion;
    const after = parsePolicyFile(JSON.stringify(changed)).refund.policyVersion;
    expect(after.startsWith('test-1+')).toBe(true);
    expect(after).not.toBe(before);
  });

  it('gives the same version for CRLF, BOM and LF copies of the same file', () => {
    const lf = JSON.stringify(validFile(), null, 2);
    const crlf = lf.replace(/\n/g, '\r\n');
    const bom = `\uFEFF${lf}`;
    const version = parsePolicyFile(lf).refund.policyVersion;
    expect(parsePolicyFile(crlf).refund.policyVersion).toBe(version);
    expect(parsePolicyFile(bom).refund.policyVersion).toBe(version);
  });

  it.each(['Europe/Istanbul', 'UTC', 'Etc/UTC', '+03:00'])('accepts the time zone %j', (timeZone) => {
    const file = validFile();
    file.refund.timeZone = timeZone;
    expect(parsePolicyFile(JSON.stringify(file)).refund.timeZone).toBe(timeZone);
  });

  it('accepts several statuses and partial refunds switched off', () => {
    const file = validFile();
    file.refund.refundableStatuses = ['completed', 'processing'];
    file.refund.allowPartialRefunds = false;
    const policy = parsePolicyFile(JSON.stringify(file));
    expect(policy.refund.refundableStatuses).toEqual(['completed', 'processing']);
    expect(policy.refund.allowPartialRefunds).toBe(false);
  });

  it.each(['lumio-demo', 'shop_2', 'a', 'a'.repeat(64)])('accepts the store id %j', (storeId) => {
    const file = validFile();
    file.store.storeId = storeId;
    expect(parsePolicyFile(JSON.stringify(file)).store.storeId).toBe(storeId);
  });

  it('refuses text that is not JSON', () => {
    expect(problemsOf('{ "policyVersion": ')).toEqual(['the file is not valid JSON']);
  });

  it('refuses a JSON array', () => {
    expect(problemsOf('[]')[0]).toMatch(/^\(top level\): /);
  });

  const cancelStatuses = (value: unknown) => (file: Record<string, any>) => {
    file.cancel.cancellableStatuses = value;
  };

  // [name, change, path that must be named in the problem]
  const invalid: Array<[string, (file: Record<string, any>) => void, string]> = [
    ['unknown top-level field', (f) => { f.extra = 1; }, '(top level)'],
    ['unknown field in refund', (f) => { f.refund.maxRefund = 1; }, 'refund'],
    ['unknown field in store', (f) => { f.store.apiKey = 'x'; }, 'store'],
    ['missing refund section', (f) => { delete f.refund; }, 'refund'],
    ['missing store section', (f) => { delete f.store; }, 'store'],
    ['missing cancel section', (f) => { delete f.cancel; }, 'cancel'],
    ['missing approval section', (f) => { delete f.approval; }, 'approval'],
    ['unknown field in approval', (f) => { f.approval.autoApproveAfterExpiry = true; }, 'approval'],
    ['missing expiresAfterMinutes', (f) => { delete f.approval.expiresAfterMinutes; }, 'approval.expiresAfterMinutes'],
    ['expiry of 0 minutes', (f) => { f.approval.expiresAfterMinutes = 0; }, 'approval.expiresAfterMinutes'],
    ['expiry below 5 minutes', (f) => { f.approval.expiresAfterMinutes = 4; }, 'approval.expiresAfterMinutes'],
    ['expiry above 7 days', (f) => { f.approval.expiresAfterMinutes = 10081; }, 'approval.expiresAfterMinutes'],
    ['expiry with a fraction', (f) => { f.approval.expiresAfterMinutes = 60.5; }, 'approval.expiresAfterMinutes'],
    ['expiry as a string', (f) => { f.approval.expiresAfterMinutes = '1440'; }, 'approval.expiresAfterMinutes'],
    ['missing deniedCooldownDays', (f) => { delete f.approval.deniedCooldownDays; }, 'approval.deniedCooldownDays'],
    ['cooldown of 0 days', (f) => { f.approval.deniedCooldownDays = 0; }, 'approval.deniedCooldownDays'],
    ['cooldown above 365 days', (f) => { f.approval.deniedCooldownDays = 366; }, 'approval.deniedCooldownDays'],
    ['cooldown with a fraction', (f) => { f.approval.deniedCooldownDays = 1.5; }, 'approval.deniedCooldownDays'],
    ['approval as an array', (f) => { f.approval = []; }, 'approval'],
    ['unknown field in cancel', (f) => { f.cancel.autoCancelPaid = true; }, 'cancel'],
    ['missing policyVersion', (f) => { delete f.policyVersion; }, 'policyVersion'],
    ['empty policyVersion', (f) => { f.policyVersion = ''; }, 'policyVersion'],
    ['policyVersion with a space', (f) => { f.policyVersion = 'v 1'; }, 'policyVersion'],
    ['policyVersion longer than 40', (f) => { f.policyVersion = 'a'.repeat(41); }, 'policyVersion'],
    ['lowercase currency', (f) => { f.refund.currency = 'usd'; }, 'refund.currency'],
    ['2-letter currency', (f) => { f.refund.currency = 'US'; }, 'refund.currency'],
    ['currency symbol', (f) => { f.refund.currency = '$'; }, 'refund.currency'],
    ['missing currency', (f) => { delete f.refund.currency; }, 'refund.currency'],
    ['negative cap', (f) => { f.refund.autoApproveMaxCents = -1; }, 'refund.autoApproveMaxCents'],
    ['cap with a fraction', (f) => { f.refund.autoApproveMaxCents = 25.5; }, 'refund.autoApproveMaxCents'],
    ['cap as a string', (f) => { f.refund.autoApproveMaxCents = '2500'; }, 'refund.autoApproveMaxCents'],
    ['cap above the safe integer range', (f) => { f.refund.autoApproveMaxCents = 2 ** 53; }, 'refund.autoApproveMaxCents'],
    ['negative window', (f) => { f.refund.returnWindowDays = -1; }, 'refund.returnWindowDays'],
    ['window above 365', (f) => { f.refund.returnWindowDays = 366; }, 'refund.returnWindowDays'],
    ['window with a fraction', (f) => { f.refund.returnWindowDays = 1.5; }, 'refund.returnWindowDays'],
    ['unknown time zone', (f) => { f.refund.timeZone = 'Mars/Base'; }, 'refund.timeZone'],
    ['city without region', (f) => { f.refund.timeZone = 'Istanbul'; }, 'refund.timeZone'],
    ['WordPress-style offset', (f) => { f.refund.timeZone = 'UTC+3'; }, 'refund.timeZone'],
    ['empty time zone', (f) => { f.refund.timeZone = ''; }, 'refund.timeZone'],
    ['empty status list', (f) => { f.refund.refundableStatuses = []; }, 'refund.refundableStatuses'],
    ['status "other"', (f) => { f.refund.refundableStatuses = ['other']; }, 'refund.refundableStatuses.0'],
    ['WooCommerce spelling "on-hold"', (f) => { f.refund.refundableStatuses = ['on-hold']; }, 'refund.refundableStatuses.0'],
    ['status listed twice', (f) => { f.refund.refundableStatuses = ['completed', 'completed']; }, 'refund.refundableStatuses'],
    ['empty cancel status list', cancelStatuses([]), 'cancel.cancellableStatuses'],
    ['cancel from "completed"', cancelStatuses(['completed']), 'cancel.cancellableStatuses.0'],
    ['cancel from "cancelled"', cancelStatuses(['cancelled']), 'cancel.cancellableStatuses.0'],
    ['cancel from "refunded"', cancelStatuses(['refunded']), 'cancel.cancellableStatuses.0'],
    ['cancel from "failed"', cancelStatuses(['failed']), 'cancel.cancellableStatuses.0'],
    ['cancel from "other"', cancelStatuses(['other']), 'cancel.cancellableStatuses.0'],
    ['cancel WooCommerce spelling "on-hold"', cancelStatuses(['on-hold']), 'cancel.cancellableStatuses.0'],
    ['cancel status listed twice', cancelStatuses(['pending', 'pending']), 'cancel.cancellableStatuses'],
    ['cancel statuses as a string', cancelStatuses('pending'), 'cancel.cancellableStatuses'],
    ['partial flag as a string', (f) => { f.refund.allowPartialRefunds = 'yes'; }, 'refund.allowPartialRefunds'],
    ['missing storeId', (f) => { delete f.store.storeId; }, 'store.storeId'],
    ['empty storeId', (f) => { f.store.storeId = ''; }, 'store.storeId'],
    ['storeId with uppercase', (f) => { f.store.storeId = 'Lumio-demo'; }, 'store.storeId'],
    ['storeId with a space', (f) => { f.store.storeId = 'lumio demo'; }, 'store.storeId'],
    ['storeId with a dot', (f) => { f.store.storeId = 'lumio.demo'; }, 'store.storeId'],
    ['storeId longer than 64', (f) => { f.store.storeId = 'a'.repeat(65); }, 'store.storeId'],
    ['storeId as a number', (f) => { f.store.storeId = 1; }, 'store.storeId'],
    ['meta key with a space', (f) => { f.store.deliveredMetaKey = 'delivered date'; }, 'store.deliveredMetaKey'],
    ['empty meta key', (f) => { f.store.deliveredMetaKey = ''; }, 'store.deliveredMetaKey'],
    ['apiRefund as a string', (f) => { f.store.apiRefund = 'false'; }, 'store.apiRefund'],
    ['missing apiRestock', (f) => { delete f.store.apiRestock; }, 'store.apiRestock'],
  ];

  it.each(invalid)('refuses: %s', (_name, change, path) => {
    const file = validFile();
    change(file);
    const problems = problemsOf(JSON.stringify(file));
    expect(problems.some((problem) => problem.startsWith(`${path}: `))).toBe(true);
  });

  it('lists every problem, not only the first', () => {
    const file = validFile();
    file.refund.currency = 'usd';
    file.store.apiRefund = 'no';
    const problems = problemsOf(JSON.stringify(file));
    expect(problems).toHaveLength(2);
  });
});

describe('loadPolicy', () => {
  it('refuses a missing file with a clear message', () => {
    expect(() => loadPolicy('/no/such/folder/policy.json')).toThrow(
      /cannot read the policy file at \/no\/such\/folder\/policy\.json/,
    );
  });
});

describe('isKnownTimeZone', () => {
  it('knows real zones and refuses made-up ones', () => {
    expect(isKnownTimeZone('Europe/Istanbul')).toBe(true);
    expect(isKnownTimeZone('Mars/Base')).toBe(false);
  });
});
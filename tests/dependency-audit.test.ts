import { describe, expect, it } from 'vitest';
import { unapprovedAdvisories, validateAllowlist } from '../scripts/dependency-audit.mjs';

const exception = {
  advisoryId: 'GHSA-abcd-efgh-ijkl',
  reason: 'The affected code cannot execute here.',
  expiresOn: '2026-12-01',
};

describe('dependency audit allowlist', () => {
  it('accepts unique, documented exceptions before the UTC expiry date', () => {
    expect(validateAllowlist([exception], '2026-11-30')).toEqual(new Set([exception.advisoryId]));
  });

  it('rejects exceptions on their expiry date', () => {
    expect(() => validateAllowlist([exception], '2026-12-01')).toThrow('expired');
  });

  it.each([{ advisoryId: 'invalid' }, { reason: ' ' }, { expiresOn: '2026-02-30' }])(
    'rejects invalid exceptions %j',
    (change) => {
      expect(() => validateAllowlist([{ ...exception, ...change }], '2026-01-01')).toThrow();
    },
  );

  it('rejects duplicate exceptions', () => {
    expect(() => validateAllowlist([exception, exception], '2026-11-01')).toThrow('Duplicate');
  });
});

describe('production dependency audit', () => {
  const report = {
    vulnerabilities: {
      parent: { severity: 'high', via: ['child'] },
      child: {
        severity: 'high',
        via: [{ severity: 'high', url: `https://github.com/advisories/${exception.advisoryId}` }],
      },
      other: { severity: 'moderate', via: [{ severity: 'moderate' }] },
    },
    metadata: { vulnerabilities: { high: 2, moderate: 1 } },
  };

  it('blocks the underlying high advisory even when it appears through another package', () => {
    expect(unapprovedAdvisories(report, new Set())).toEqual([`child (${exception.advisoryId})`]);
  });

  it('allows the exact reviewed advisory', () => {
    expect(unapprovedAdvisories(report, new Set([exception.advisoryId]))).toEqual([]);
  });

  it('fails closed on invalid responses and unresolved advisory chains', () => {
    expect(() => unapprovedAdvisories({ error: 'failed' }, new Set())).toThrow(
      'valid advisory report',
    );
    expect(
      unapprovedAdvisories(
        { ...report, vulnerabilities: { missing: { severity: 'critical', via: ['gone'] } } },
        new Set(),
      ),
    ).toEqual(['missing (unresolved high or critical advisory)']);
  });
});

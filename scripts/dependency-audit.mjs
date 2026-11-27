import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const highSeverity = new Set(['high', 'critical']);

export function validateAllowlist(entries, today = new Date().toISOString().slice(0, 10)) {
  if (!Array.isArray(entries)) throw new Error('Audit allowlist must be an array.');
  const approved = new Set();
  for (const { advisoryId, reason, expiresOn } of entries) {
    if (typeof advisoryId !== 'string' || !/^GHSA(?:-[a-z0-9]{4}){3}$/.test(advisoryId)) {
      throw new Error('Each exception requires a GitHub advisory ID.');
    }
    if (approved.has(advisoryId)) throw new Error(`Duplicate audit exception for ${advisoryId}.`);
    if (typeof reason !== 'string' || !reason.trim()) {
      throw new Error(`Missing reason for ${advisoryId}.`);
    }
    const epoch = Date.parse(expiresOn);
    if (
      typeof expiresOn !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(expiresOn) ||
      !Number.isFinite(epoch) ||
      new Date(epoch).toISOString().slice(0, 10) !== expiresOn
    ) {
      throw new Error(`Invalid expiry date for ${advisoryId}.`);
    }
    if (expiresOn <= today)
      throw new Error(`Audit exception expired for ${advisoryId} on ${expiresOn}.`);
    approved.add(advisoryId);
  }
  return approved;
}

export function unapprovedAdvisories(report, approved) {
  if (
    report.error ||
    !report.vulnerabilities ||
    typeof report.vulnerabilities !== 'object' ||
    !report.metadata?.vulnerabilities
  ) {
    throw new Error('npm audit did not return a valid advisory report.');
  }
  const findings = new Set();

  function visit(name, visited) {
    if (visited.has(name)) return false;
    visited.add(name);
    let located = false;
    for (const cause of report.vulnerabilities[name]?.via ?? []) {
      if (typeof cause === 'string') {
        if (visit(cause, visited)) located = true;
      } else if (highSeverity.has(cause?.severity)) {
        located = true;
        const advisory = cause.url?.match(/(?:^|\/)(GHSA(?:-[a-z0-9]{4}){3})(?:$|[/?#])/)?.[1];
        if (!advisory || !approved.has(advisory)) {
          findings.add(`${name} (${advisory ?? 'unidentified advisory'})`);
        }
      }
    }
    return located;
  }

  for (const [name, vulnerability] of Object.entries(report.vulnerabilities)) {
    if (highSeverity.has(vulnerability.severity) && !visit(name, new Set())) {
      findings.add(`${name} (unresolved high or critical advisory)`);
    }
  }
  return [...findings].sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const approved = validateAllowlist(JSON.parse(readFileSync('audit-allowlist.json', 'utf8')));
    const result = spawnSync('npm', ['audit', '--omit=dev', '--audit-level=high', '--json'], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.status !== 0 && result.status !== 1) throw new Error('npm audit could not run.');
    const findings = unapprovedAdvisories(JSON.parse(result.stdout), approved);
    if (findings.length)
      throw new Error(`Unapproved high or critical advisories:\n${findings.join('\n')}`);
    console.log('Production npm audit passed.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

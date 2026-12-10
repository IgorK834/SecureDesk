import { readFileSync } from 'node:fs';

const { allowScripts } = JSON.parse(readFileSync('package.json', 'utf8'));
const workspaces = new Set(['apps/backend', 'apps/frontend']);
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
if (lock.lockfileVersion !== 3 || !lock.packages || !Object.hasOwn(lock.packages, '')) {
  throw new Error('Expected an npm v3 lockfile.');
}

const findings = [];
for (const [location, entry] of Object.entries(lock.packages)) {
  if (!location || workspaces.has(location)) continue;
  if (entry.link && workspaces.has(entry.resolved)) continue;
  let source;
  try {
    source = new URL(entry.resolved);
  } catch {
    // Malformed, missing and local resolutions are reported together below.
  }
  if (source?.origin !== 'https://registry.npmjs.org' || source.username || source.password) {
    findings.push(`${location}: resolution must use the npm registry.`);
  }
  const name = location.split('node_modules/').at(-1);
  if (entry.hasInstallScript && typeof allowScripts[name] !== 'boolean') {
    findings.push(`${location}: install script requires review.`);
  }
}

if (findings.length) {
  console.error(findings.join('\n'));
  process.exitCode = 1;
} else {
  console.log('Lockfile sources and install-script decisions passed.');
}

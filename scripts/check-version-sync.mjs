import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
const expected = typeof pkg.version === 'string' ? pkg.version.trim() : '';

if (!expected) {
  console.error('Failed to read version from package.json');
  process.exit(1);
}

const checks = [
  {
    file: 'millennium.toml',
    pattern: /^version\s*=\s*"([^"]+)"/m,
  },
  {
    file: 'backend/main.lua',
    pattern: /"version"\s*:\s*"([^"]+)"/,
  },
];

let failed = false;
for (const { file, pattern } of checks) {
  const content = readFileSync(resolve(file), 'utf8');
  const match = content.match(pattern);
  const actual = match?.[1]?.trim();
  if (actual !== expected) {
    console.error(
      `Version mismatch in ${file}: expected "${expected}" (from package.json), found "${actual ?? 'missing'}"`,
    );
    failed = true;
  }
}

if (failed) {
  process.exit(1);
}

console.log(`Version sync OK: package.json, millennium.toml, backend/main.lua all at v${expected}`);

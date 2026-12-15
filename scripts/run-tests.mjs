import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const testsDir = resolve('tests');
const testFiles = readdirSync(testsDir)
  .filter((name) => name.endsWith('.test.ts'))
  .sort();

if (testFiles.length === 0) {
  throw new Error('No *.test.ts files found in tests/');
}

const entrySource = testFiles
  .map((name) => `import './tests/${name}';`)
  .join('\n');

const outFile = resolve('dist/.test-bundle.mjs');
mkdirSync(resolve('dist'), { recursive: true });

await build({
  stdin: {
    contents: entrySource,
    resolveDir: resolve('.'),
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: outFile,
});

try {
  execFileSync(process.execPath, ['--test', outFile], { stdio: 'inherit' });
} finally {
  rmSync(outFile, { force: true });
}

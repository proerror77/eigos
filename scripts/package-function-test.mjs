import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

// The generic harness and native client come from the checksummed Foundry SDK.
const source = 'packages/function-test';
const output = 'dist/function-test-package';
rmSync(output, { recursive: true, force: true });
mkdirSync(output + '/function-test', { recursive: true });
mkdirSync(output + '/core', { recursive: true });
for (const name of ['index.js', 'index.d.ts']) copyFileSync(source + '/' + name, output + '/function-test/' + name);
for (const name of ['env-compat.js', 'env-compat.d.ts']) copyFileSync('packages/core/' + name, output + '/core/' + name);
copyFileSync(source + '/README.md', output + '/README.md');
const pkg = JSON.parse(readFileSync(source + '/package.json', 'utf8'));
if (Array.isArray(pkg.files) && !pkg.files.includes('core')) pkg.files = ['core', ...pkg.files];
writeFileSync(output + '/package.json', JSON.stringify(pkg, null, 2) + '\n');
cpSync('packages/function-host', output + '/function-host', {
  recursive: true, filter: path => !path.endsWith('.ts') || path.endsWith('.d.ts'),
});

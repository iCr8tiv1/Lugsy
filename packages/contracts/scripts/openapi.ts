// Writes packages/contracts/openapi.json from the endpoint map. With --check, fails if the file is stale.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildOpenApi, endpoints } from '../src/index';

const file = resolve(import.meta.dirname, '../openapi.json');
const next = JSON.stringify(buildOpenApi(endpoints, '1.0.0'), null, 2) + '\n';

if (process.argv.includes('--check')) {
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (current !== next) {
    console.error('openapi.json is out of date. Run `pnpm contracts:generate` and commit the result.');
    process.exit(1);
  }
  console.warn('openapi.json is up to date');
} else {
  writeFileSync(file, next);
  console.warn(`wrote ${file}`);
}

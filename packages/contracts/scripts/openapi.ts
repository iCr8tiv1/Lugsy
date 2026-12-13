// Writes packages/contracts/openapi.json and src/routes.gen.ts from the endpoint map. With --check,
// fails if either is stale.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildOpenApi, endpoints } from '../src/index';
import { routesSource } from './routes';

const files = [
  { file: resolve(import.meta.dirname, '../openapi.json'), next: JSON.stringify(buildOpenApi(endpoints, '1.0.0'), null, 2) + '\n' },
  { file: resolve(import.meta.dirname, '../src/routes.gen.ts'), next: routesSource(endpoints) },
];

let stale = false;
for (const { file, next } of files) {
  if (process.argv.includes('--check')) {
    const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (current !== next) {
      console.error(`${file} is out of date. Run \`pnpm contracts:generate\` and commit the result.`);
      stale = true;
    }
  } else {
    writeFileSync(file, next);
    console.warn(`wrote ${file}`);
  }
}
if (stale) process.exit(1);

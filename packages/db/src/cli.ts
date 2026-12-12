import { resolve } from 'node:path';
import { migrate } from './migrate';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('Set DATABASE_URL to the database to migrate.');
  process.exit(1);
}
const root = resolve(import.meta.dirname, '../../..');
migrate(url, root, (line) => console.warn(line), { sslCa: process.env.DATABASE_SSL_CA }).catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});

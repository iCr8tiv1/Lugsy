// Bundles one app entry point and every workspace module it imports into a single ESM file for
// production, so the runtime image needs only Node and the file. Usage: node tools/bundle.mjs <entry> <outfile>
import { build } from 'esbuild';

const [entry, outfile] = process.argv.slice(2);
if (!entry || !outfile) {
  console.error('Usage: node tools/bundle.mjs <entry> <outfile>');
  process.exit(1);
}

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  legalComments: 'none',
  logLevel: 'warning',
  // pg loads its optional native binding lazily; LUGSY never uses it.
  external: ['pg-native'],
  // Bundled CommonJS packages (pg) call require() for Node built-ins; give ESM output a real one.
  banner: { js: "import { createRequire as __lugsyCreateRequire } from 'node:module';\nconst require = __lugsyCreateRequire(import.meta.url);" },
});
console.warn(`bundled ${entry} -> ${outfile}`);

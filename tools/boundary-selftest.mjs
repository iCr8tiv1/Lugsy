// Proves the boundary rules actually bite: plants a violating import, expects depcruise to fail, then cleans up.
import { execSync } from 'node:child_process';
import { writeFileSync, rmSync } from 'node:fs';

const cases = [
  {
    file: 'apps/api/src/__boundary_violation__.ts',
    code: "export { ORGANIZATION_KINDS } from '../../../modules/core/src/domain/organization';\n",
    rule: 'apps-use-module-public-only',
  },
  {
    file: 'engines/quote/src/__boundary_violation__.ts',
    code: "import { readFileSync } from 'node:fs';\nexport const x = readFileSync;\n",
    rule: 'engines-are-pure',
  },
  {
    file: 'modules/core/src/__boundary_violation__.ts',
    code: "export { app } from '../../../apps/api/src/app';\n",
    rule: 'modules-never-import-apps',
  },
  {
    file: 'modules/catalog/src/__boundary_violation__.ts',
    code: "export { createJwtVerifier } from '../../../adapters/identity/src/index';\n",
    rule: 'only-apps-wire-adapters',
  },
  {
    file: 'apps/api/src/__boundary_violation__.ts',
    code: "export { createMemoryTenancy } from '../../../modules/core/src/testing';\n",
    rule: 'test-doubles-only-in-tests',
  },
  {
    file: 'modules/jobs/src/__boundary_violation__.ts',
    code: "export { initTheme } from '../../../packages/design/src/theme';\n",
    rule: 'design-is-for-apps',
  },
];

let failed = false;
for (const c of cases) {
  writeFileSync(c.file, c.code);
  try {
    execSync('npx depcruise apps modules engines adapters packages --config .dependency-cruiser.cjs', { stdio: 'pipe' });
    console.error(`FAIL  ${c.rule}: violation was NOT caught`);
    failed = true;
  } catch (e) {
    const out = String(e.stdout ?? '');
    if (out.includes(c.rule)) console.warn(`PASS  ${c.rule} catches a planted violation`);
    else { console.error(`FAIL  ${c.rule}: depcruise failed for another reason\n${out}`); failed = true; }
  } finally {
    rmSync(c.file, { force: true });
  }
}
process.exit(failed ? 1 : 0);

/**
 * LUGSY module boundary rules. CI fails on any violation.
 * See docs/adr/0001-modular-monolith.md and CLAUDE.md.
 */
module.exports = {
  forbidden: [
    {
      name: 'apps-use-module-public-only',
      comment: 'Apps may import a module only through its src/public.ts.',
      severity: 'error',
      from: { path: '^apps/' },
      to: { path: '^modules/[^/]+/src/', pathNot: '^modules/[^/]+/src/public\\.ts$' },
    },
    {
      name: 'no-cross-module-internals',
      comment: 'A module may use another module only through that module\'s src/public.ts.',
      severity: 'error',
      from: { path: '^modules/([^/]+)/' },
      to: { path: '^modules/[^/]+/src/', pathNot: ['^modules/$1/', '^modules/[^/]+/src/public\\.ts$'] },
    },
    {
      name: 'modules-never-import-apps',
      severity: 'error',
      from: { path: '^(modules|engines|packages)/' },
      to: { path: '^apps/' },
    },
    {
      name: 'engines-are-pure',
      comment: 'Engines import no Node built-ins (fs, net, http, crypto…). Time and randomness are passed in.',
      severity: 'error',
      from: { path: '^engines/' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'engines-no-io-code',
      comment: 'Engines never import modules, apps or database code.',
      severity: 'error',
      from: { path: '^engines/' },
      to: { path: '^(modules|apps|packages/db)/' },
    },
    {
      name: 'engines-allowed-packages-only',
      comment: 'Engines may depend only on zod and @lugsy/contracts from outside their own folder.',
      severity: 'error',
      from: { path: '^engines/' },
      to: { dependencyTypes: ['npm', 'npm-dev'], pathNot: ['node_modules/zod/', 'node_modules/vitest/'] },
    },
    {
      name: 'packages-are-leaf',
      comment: 'Shared packages never import business modules.',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^modules/' },
    },
    { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(dist|coverage|\\.turbo)/' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.depcruise.json' },
    enhancedResolveOptions: { exportsFields: ['exports'], conditionNames: ['import', 'types', 'default'] },
    combinedDependencies: true,
  },
};

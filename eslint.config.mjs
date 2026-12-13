import js from '@eslint/js';
import tseslint from 'typescript-eslint';

// Money is integer cents. A variable named in dollars is a bug waiting to happen.
const moneyRule = {
  selector: 'Identifier[name=/^(price|amount|total)Dollars$/]',
  message: 'Store money as integer cents (…Cents), not dollars.',
};

// Engines are deterministic: time and randomness are passed in.
const engineRules = [
  { selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']", message: 'Engines take the time as input; do not call Date.now().' },
  { selector: "NewExpression[callee.name='Date'][arguments.length=0]", message: 'Engines take the time as input; do not call new Date().' },
  { selector: "CallExpression[callee.object.name='Math'][callee.property.name='random']", message: 'Engines take randomness as input; do not call Math.random().' },
];

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '**/.turbo/**', 'tools/**', '**/*.cjs'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': ['error', { allow: ['warn', 'error'] }],
      'no-restricted-syntax': ['error', moneyRule],
    },
  },
  {
    // The technician app's service worker runs in the worker scope, not a page or Node.
    files: ['apps/field/public/sw.js'],
    languageOptions: { globals: { self: 'readonly', caches: 'readonly', fetch: 'readonly', URL: 'readonly' } },
  },
  {
    files: ['engines/**/src/**/*.ts'],
    rules: { 'no-restricted-syntax': ['error', moneyRule, ...engineRules] },
  },
);

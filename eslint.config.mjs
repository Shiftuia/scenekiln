// Flat config. Two type-aware passes because the server and the UI tree are
// separate TS projects with different moduleResolution; projectService picks the
// nearest tsconfig, so each tree gets the rules that need type info.
import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

// node:test's test()/it()/describe() return a Promise that is deliberately not
// awaited -- the runner holds the handle, the caller must not.
const NODE_TEST = {
  from: 'package',
  package: 'node:test',
  name: ['test', 'it', 'describe', 'suite', 'bench', 'before', 'after', 'beforeEach', 'afterEach'],
};

const EXTRA_RULES = {
  '@typescript-eslint/no-explicit-any': 'error',
  '@typescript-eslint/no-floating-promises': [
    'error',
    { allowForKnownSafeCalls: [NODE_TEST] },
  ],
  // checksVoidReturn.arguments/attributes stay off: Express 4 types route
  // handlers as returning void, so every async route is flagged. Rejection
  // forwarding is an Express 5 migration, not a lint fix.
  '@typescript-eslint/no-misused-promises': [
    'error',
    { checksVoidReturn: { arguments: false, attributes: false } },
  ],
  '@typescript-eslint/switch-exhaustiveness-check': 'error',
  '@typescript-eslint/ban-ts-comment': 'error',
  // Signature-required params (Express handlers, interface impls) keep the
  // repo's existing leading-underscore convention instead of being deleted.
  '@typescript-eslint/no-unused-vars': [
    'error',
    { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
  ],
};

const typeAware = (tsconfigRootDir) => ({
  files: ['**/*.ts', '**/*.tsx'],
  extends: [tseslint.configs.recommended],
  languageOptions: {
    parserOptions: { projectService: true, tsconfigRootDir },
  },
  rules: EXTRA_RULES,
});

export default tseslint.config(
  {
    ignores: ['dist/**', 'coverage/**', 'node_modules/**', 'public/app/**', 'swagger-ui/**'],
  },
  js.configs.recommended,
  {
    // Pre-existing eslint-disable comments in the repo (no-console, and a
    // no-explicit-any inside a test where the rule is off) are not stale --
    // they simply have no matching rule here. Reporting them as unused would
    // be noise, and --fix would delete directives the authors meant to keep.
    linterOptions: { reportUnusedDisableDirectives: 'off' },
  },
  typeAware(import.meta.dirname),
  { ...typeAware(`${import.meta.dirname}/public-src`), files: ['public-src/**/*.{ts,tsx}'] },
  {
    files: ['public-src/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    files: ['**/*.test.ts', '**/*.test.tsx'],
    rules: {
      // Test fixtures legitimately reach into partial shapes; prod code must not.
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
);
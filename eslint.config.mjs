// @ts-check
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// ── Import rules (spec §1) ─────────────────────────────────────────────────────────────────────────────
const pkg = (name) => ({ group: [`@bulk/${name}`, `@bulk/${name}/*`], message: `do not import @bulk/${name} here` });
const rel = (dir) => ({ group: [`**/${dir}/src/**`, `../../${dir}/**`], message: `do not import ${dir} sources here` });
const repositories = {
  group: ['@bulk/shared/repositories', '**/repositories/**'],
  message: 'controllers/routes/domains never touch repositories — go through a service',
};
const io = {
  group: ['pg', 'express', 'fs', 'node:fs', 'http', 'node:http', 'net', 'node:net'],
  message: 'domains are pure: no I/O modules',
};
const restrict = (...patterns) => ({ 'no-restricted-imports': ['error', { patterns }] });

// Domains never read the clock themselves: time is passed in.
const noImplicitClock = {
  'no-restricted-syntax': [
    'error',
    { selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']", message: 'pass time in' },
    { selector: "NewExpression[callee.name='Date'][arguments.length=0]", message: 'pass time in' },
  ],
};

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      'bench-results/**',
      'coverage/**',
      '**/*.js',
      // legacy NestJS implementation, removed in the port's cleanup phase
      'apps/**',
      'libs/**',
      'test/**',
      'scripts/seed.ts',
      'scripts/bench/**',
      'jest.legacy.config.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  // Logging is pino only.
  { files: ['*/src/**/*.ts'], rules: { 'no-console': 'error' } },
  // Package boundaries.
  { files: ['shared/src/**/*.ts'], rules: restrict(pkg('api'), pkg('worker'), pkg('scripts'), rel('api'), rel('worker'), rel('scripts')) },
  { files: ['api/src/**/*.ts'], rules: restrict(pkg('worker'), pkg('scripts'), rel('worker'), rel('scripts')) },
  { files: ['worker/src/**/*.ts'], rules: restrict(pkg('api'), pkg('scripts'), rel('api'), rel('scripts')) },
  { files: ['scripts/src/**/*.ts'], rules: restrict(pkg('api'), pkg('worker'), rel('api'), rel('worker')) },
  // Layering inside a package.
  {
    files: ['api/src/controllers/**/*.ts', 'api/src/routes/**/*.ts'],
    rules: restrict(pkg('worker'), pkg('scripts'), rel('worker'), rel('scripts'), repositories),
  },
  {
    files: ['*/src/domains/**/*.ts'],
    rules: { ...restrict(pkg('api'), pkg('worker'), pkg('scripts'), repositories, io), ...noImplicitClock },
  },
  prettier,
);

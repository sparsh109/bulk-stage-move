import type { Config } from 'jest';

const config: Config = {
  displayName: 'legacy',
  rootDir: '.',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/test/**/*.spec.ts'],
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.legacy.json' }] },
  moduleFileExtensions: ['ts', 'js', 'json'],
  moduleNameMapper: {
    '^@app/db(|/.*)$': '<rootDir>/libs/db/src$1',
    '^@app/domain(|/.*)$': '<rootDir>/libs/domain/src$1',
  },
  // Migrates the test database once; every spec then truncates per test.
  globalSetup: '<rootDir>/test/helpers/global-setup.ts',
  // Points DATABASE_URL at the test database before any module reads config.
  setupFiles: ['<rootDir>/test/helpers/env.ts'],
  // All specs share one real database: never run files in parallel, even without --runInBand.
  maxWorkers: 1,
};

export default config;

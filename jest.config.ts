import type { Config } from 'jest';

// One run over every package. They share one real database: never run test files in parallel.
const config: Config = {
  projects: [
    '<rootDir>/shared/jest.config.ts',
    '<rootDir>/scripts/jest.config.ts',
    '<rootDir>/api/jest.config.ts',
    '<rootDir>/worker/jest.config.ts',
    '<rootDir>/jest.legacy.config.ts',
  ],
  maxWorkers: 1,
  testTimeout: 60000,
};

export default config;

import type { Config } from 'jest';
import * as path from 'node:path';

const ROOT = __dirname;

/** Jest config for one workspace package. All packages share the test database, so run in band. */
export function packageConfig(name: string): Config {
  return {
    displayName: name,
    rootDir: path.join(ROOT, name),
    testEnvironment: 'node',
    testMatch: ['<rootDir>/test/**/*.spec.ts'],
    transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: path.join(ROOT, 'tsconfig.json') }] },
    moduleFileExtensions: ['ts', 'js', 'json'],
    moduleNameMapper: {
      '^@bulk/shared$': path.join(ROOT, 'shared/src/index.ts'),
      '^@bulk/shared/repositories$': path.join(ROOT, 'shared/src/repositories/index.ts'),
      '^@bulk/shared/messaging$': path.join(ROOT, 'shared/src/messaging/index.ts'),
      '^@bulk/shared/fixtures$': path.join(ROOT, 'shared/test/fixtures/index.ts'),
    },
    // Points DATABASE_URL at the test database before any module reads config.
    setupFiles: [path.join(ROOT, 'shared/test/fixtures/env.ts')],
    // Brings the test database schema up to date (idempotent; cheap when already migrated).
    globalSetup: path.join(ROOT, 'shared/test/fixtures/global-setup.ts'),
  };
}

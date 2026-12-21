import { Migrator } from '../../src/repositories/migrator';
import { TEST_DATABASE_URL } from './env';

/** Runs once per Jest project: bring the test database schema up to date (idempotent). */
export default async function globalSetup(): Promise<void> {
  await new Migrator(TEST_DATABASE_URL).run();
}

import { migrate } from '../../libs/db/src/migrate';
import { TEST_DATABASE_URL } from './env';

/** Runs once before all spec files: bring the test database schema up to date. */
export default async function globalSetup(): Promise<void> {
  await migrate(TEST_DATABASE_URL, () => undefined);
}

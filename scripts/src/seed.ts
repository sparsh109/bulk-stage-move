/**
 * Deterministic seed, generated entirely inside Postgres. Fixed workspace ids + setseed() make benchmark
 * runs reproducible.
 *
 *   npm run seed -- --profile=small|full [--reset | --if-empty]
 */
import { createLogger, Logger } from '@bulk/shared';
import { SeedRepository } from '@bulk/shared/repositories';
import { Client } from 'pg';
import { loadScriptsConfig } from './config/env';

export const LARGE_WS = '11111111-1111-4111-8111-111111111111';

export const SMALL_WORKSPACES = [2000, 2500, 3000, 4000, 5000].map((size, i) => ({
  id: `22222222-2222-4222-8222-00000000000${i + 1}`,
  name: `Small ${i + 1}`,
  size,
}));

export const PROFILES = { small: 20_000, full: 500_000 } as const;
export type Profile = keyof typeof PROFILES;

/** Uneven but exact stage distribution, per mille. Sums to 1000. */
export const STAGE_PERMILLE: readonly (readonly [string, number])[] = [
  ['new_lead', 180],
  ['contacted', 140],
  ['qualified', 100],
  ['demo_scheduled', 80],
  ['needs_analysis', 70],
  ['proposal_sent', 90],
  ['negotiation', 60],
  ['contract_sent', 40],
  ['verbal_commit', 30],
  ['closed_won', 80],
  ['closed_lost', 100],
  ['on_hold', 30],
];

export interface SeedOptions {
  profile: Profile;
  reset: boolean;
  /** Seed only if none of the fixed workspaces has rows; otherwise exit 0 without changes. */
  ifEmpty?: boolean;
}

export class Seeder {
  /** The connection in use, so a signal handler can abort (closing it rolls back the open statement). */
  private client: Client | undefined;

  constructor(
    private readonly databaseUrl: string,
    private readonly repo: SeedRepository,
    private readonly logger: Logger,
  ) {}

  async run(opts: SeedOptions): Promise<void> {
    const workspaces = [{ id: LARGE_WS, name: 'Large', size: PROFILES[opts.profile] }, ...SMALL_WORKSPACES];
    // One client: setseed() is per session, and random() must run in the same session to be reproducible.
    const client = new Client({ connectionString: this.databaseUrl, application_name: 'seed' });
    this.client = client;
    await client.connect();
    try {
      if (opts.reset) {
        await this.repo.truncateAll(client);
      } else {
        const existing = await this.repo.workspacesWithRows(
          client,
          workspaces.map((w) => w.id),
        );
        if (existing.length && opts.ifEmpty) {
          // Safe re-run (docker compose re-runs this service whenever api/worker start): never touch data.
          this.logger.info({ workspaceId: existing[0] }, 'already seeded; skipping');
          return;
        }
        if (existing.length) {
          throw new Error(`workspace ${existing[0]} already has rows; re-run with --reset to start over`);
        }
      }

      await this.repo.setSeed(client, 0.42);
      const started = Date.now();
      for (const ws of workspaces) {
        await this.repo.upsertWorkspace(client, ws.id, ws.name);
        await this.repo.insertGenerated(client, ws.id, ws.size, STAGE_PERMILLE);
        this.logger.info({ workspace: ws.name, workspaceId: ws.id, rows: ws.size }, 'seeded workspace');
      }
      await this.repo.analyze(client);
      const counts = await this.repo.stageCounts(client, LARGE_WS);
      this.logger.info(
        {
          seconds: Math.round((Date.now() - started) / 100) / 10,
          largeWorkspaceStages: Object.fromEntries(STAGE_PERMILLE.map(([s]) => [s, counts.get(s) ?? 0])),
        },
        'seed done',
      );
    } finally {
      this.client = undefined;
      await client.end().catch(() => undefined);
    }
  }

  async abort(): Promise<void> {
    await this.client?.end().catch(() => undefined);
  }
}

/** Convenience used by tests and benchmarks. */
export async function seed(databaseUrl: string, opts: SeedOptions, logger?: Logger): Promise<void> {
  await new Seeder(
    databaseUrl,
    new SeedRepository(),
    logger ?? createLogger({ service: 'seed', level: 'silent' }),
  ).run(opts);
}

export function parseSeedArgs(argv: string[]): SeedOptions {
  const profileArg = argv.find((a) => a.startsWith('--profile='))?.split('=')[1] ?? 'small';
  if (!(profileArg in PROFILES))
    throw new Error(`--profile must be one of: ${Object.keys(PROFILES).join(', ')}`);
  const reset = argv.includes('--reset');
  const ifEmpty = argv.includes('--if-empty');
  if (reset && ifEmpty) throw new Error('--reset and --if-empty are mutually exclusive');
  return { profile: profileArg as Profile, reset, ifEmpty };
}

if (require.main === module) {
  const cfg = loadScriptsConfig();
  const logger = createLogger({ service: 'seed', level: cfg.LOG_LEVEL, pretty: cfg.LOG_PRETTY });
  const seeder = new Seeder(cfg.DATABASE_URL, new SeedRepository(), logger);
  seeder.run(parseSeedArgs(process.argv.slice(2))).then(
    () => process.exit(0),
    (e: Error) => {
      logger.error({ err: e }, 'seed failed');
      process.exit(1);
    },
  );
}

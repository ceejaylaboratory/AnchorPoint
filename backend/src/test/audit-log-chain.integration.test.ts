import { readFileSync } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';

/**
 * Exercises the triggers that make the audit trail tamper-evident. They only
 * exist in PostgreSQL, so set AUDIT_TEST_DATABASE_URL to a server where a
 * scratch schema may be created and dropped; the suite is skipped otherwise.
 */
const baseUrl = process.env.AUDIT_TEST_DATABASE_URL;
const describeWithDb = baseUrl ? describe : describe.skip;

const MIGRATIONS = path.join(__dirname, '../../prisma/migrations');
const sql = (migration: string) => readFileSync(path.join(MIGRATIONS, migration, 'migration.sql'), 'utf8');

/** Splits a script into statements, leaving dollar-quoted bodies whole. */
const statements = (script: string) => {
  const parts: string[] = [''];
  script
    .replace(/^\s*--.*$/gm, '')
    .split('$$')
    .forEach((chunk, i) => {
      if (i % 2 === 1) {
        parts[parts.length - 1] += `$$${chunk}$$`;
        return;
      }
      const [head, ...rest] = chunk.split(';');
      parts[parts.length - 1] += head;
      parts.push(...rest);
    });
  return parts.map((s) => s.trim()).filter(Boolean);
};

describeWithDb('audit log hash chain (PostgreSQL)', () => {
  const schema = `audit_${randomUUID().replace(/-/g, '')}`;
  let db: PrismaClient;

  const verify = async () =>
    (await db.$queryRawUnsafe<any[]>('SELECT * FROM "verify_admin_audit_chain"()'))[0];
  const append = (action: string, extra = {}) =>
    db.adminConfigAuditLog.create({ data: { action, ...extra } });
  /** Edits rows the way someone with owner rights on the database could. */
  const tamper = async (statement: string) => {
    await db.$executeRawUnsafe('ALTER TABLE "AdminConfigAuditLog" DISABLE TRIGGER USER');
    await db.$executeRawUnsafe(statement);
    await db.$executeRawUnsafe('ALTER TABLE "AdminConfigAuditLog" ENABLE TRIGGER USER');
  };

  beforeEach(async () => {
    const url = new URL(baseUrl!);
    url.searchParams.set('schema', schema);
    db = new PrismaClient({ datasources: { db: { url: url.toString() } } });
    await db.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    const setup = [
      `CREATE TYPE "AdminRole" AS ENUM ('SUPER_ADMIN', 'OPS', 'READ_ONLY')`,
      `CREATE TABLE "AdminUser" ("id" TEXT PRIMARY KEY, "role" "AdminRole" NOT NULL)`,
      ...statements(sql('20260727130000_add_admin_audit_and_recurring_retry')).filter((s) =>
        s.includes('AdminConfigAuditLog'),
      ),
      ...statements(sql('20261015000000_add_audit_log_fields')),
      // An entry that predates the chain.
      `INSERT INTO "AdminConfigAuditLog" ("id", "action", "metadata")
       VALUES ('legacy', 'CONFIG_UPDATE', '{"targetEntity":"config"}')`,
      ...statements(sql('20261223000000_audit_log_hash_chain')),
    ];
    for (const statement of setup) await db.$executeRawUnsafe(statement);
  });

  afterEach(async () => {
    await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await db.$disconnect();
  });

  it('chains existing and new entries, ignoring chain values sent by the client', async () => {
    const legacy = await db.adminConfigAuditLog.findUniqueOrThrow({ where: { id: 'legacy' } });
    const entry = await append('ADMIN_LOGIN', { sequence: 99, hash: 'forged', previousHash: 'forged' });

    expect(legacy).toMatchObject({ sequence: 1, targetEntity: 'config', previousHash: null });
    expect(entry).toMatchObject({ sequence: 2, previousHash: legacy.hash });
    expect(entry.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await verify()).toEqual({ valid: true, entries: 2, brokenAt: null, headHash: entry.hash });
  });

  it('keeps a single chain under concurrent writes', async () => {
    await Promise.all(Array.from({ length: 25 }, (_, i) => append(`A${i}`)));
    expect(await verify()).toMatchObject({ valid: true, entries: 26 });
  });

  it('rejects update, delete and truncate', async () => {
    await expect(db.adminConfigAuditLog.updateMany({ data: { actorId: 'x' } })).rejects.toThrow(/append-only/);
    await expect(db.adminConfigAuditLog.deleteMany()).rejects.toThrow(/append-only/);
    await expect(db.$executeRawUnsafe('TRUNCATE "AdminConfigAuditLog"')).rejects.toThrow(/append-only/);
  });

  it.each([
    ['an edited entry', `UPDATE "AdminConfigAuditLog" SET "actorId" = 'someone-else' WHERE "sequence" = 2`, 2],
    ['a removed entry', `DELETE FROM "AdminConfigAuditLog" WHERE "sequence" = 2`, 3],
  ])('detects %s', async (_name, statement, brokenAt) => {
    await append('A');
    await append('B');
    await tamper(statement);
    expect(await verify()).toMatchObject({ valid: false, brokenAt });
  });

  it('records admin role changes made directly in the database', async () => {
    await db.$executeRawUnsafe(`INSERT INTO "AdminUser" VALUES ('a1', 'READ_ONLY')`);
    await db.$executeRawUnsafe(`UPDATE "AdminUser" SET "role" = 'READ_ONLY'`); // no change, no entry
    await db.$executeRawUnsafe(`UPDATE "AdminUser" SET "role" = 'SUPER_ADMIN'`);

    const entries = await db.adminConfigAuditLog.findMany({
      where: { action: 'ADMIN_ROLE_CHANGE', targetEntity: 'admin:a1' },
      orderBy: { sequence: 'asc' },
    });
    expect(entries.map((e) => JSON.parse(e.diff!).role)).toEqual([
      { before: null, after: 'READ_ONLY' },
      { before: 'READ_ONLY', after: 'SUPER_ADMIN' },
    ]);
    expect(entries[0].actorId).toMatch(/^db:/);
    expect(await verify()).toMatchObject({ valid: true });
  });
});

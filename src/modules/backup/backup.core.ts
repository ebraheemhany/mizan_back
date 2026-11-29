// A whole copy of the database in one file, and putting it back. Used by the nightly
// backup (backup.service.ts) and by `npm run backup:restore` (which runs with only
// DATABASE_URL and BACKUP_PASSWORD, so nothing here reads the app's config).
//
// The file: "MZNBAK01", then the scrypt salt, the AES-256-GCM iv and tag, then the
// encrypted, gzipped text. The text is one line per batch of rows: the table's name, a
// tab, and the rows as Postgres itself wrote them in JSON (json_agg). Putting them back,
// Postgres reads that JSON again (json_populate_recordset), so amounts, dates, bytes and
// Arabic text come back exactly, never through JavaScript numbers.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import pg from "pg";

const MAGIC = Buffer.from("MZNBAK01", "ascii");
const SALT = 16;
const IV = 12;
const TAG = 16;
/** Rows per batch; tables holding files (bytea) go a few rows at a time. */
const BATCH = 500;
const FILE_BATCH = 5;

export type BackupHeader = { mizanBackup: 1; createdAt: string; migrations: string[]; tables: string[] };

/** Something wrong with the file or its password, said plainly. */
export class BackupError extends Error {
  override name = "BackupError";
}

// ---------------------------------------------------------------------------
// Locking the file
// ---------------------------------------------------------------------------

const keyOf = (password: string, salt: Buffer) => scryptSync(password, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

export function encryptBackup(plain: Buffer, password: string) {
  const salt = randomBytes(SALT);
  const iv = randomBytes(IV);
  const cipher = createCipheriv("aes-256-gcm", keyOf(password, salt), iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body]);
}

export function decryptBackup(file: Buffer, password: string) {
  if (file.length < MAGIC.length + SALT + IV + TAG || !file.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new BackupError("This isn't a Mizan backup file (or it's incomplete: join all its parts first)");
  }
  let at = MAGIC.length;
  const salt = file.subarray(at, (at += SALT));
  const iv = file.subarray(at, (at += IV));
  const tag = file.subarray(at, (at += TAG));
  const decipher = createDecipheriv("aes-256-gcm", keyOf(password, salt), iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(file.subarray(at)), decipher.final()]);
  } catch {
    throw new BackupError("Wrong password, or the file is damaged or missing a part");
  }
}

// ---------------------------------------------------------------------------
// Reading the database
// ---------------------------------------------------------------------------

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

function connect(databaseUrl: string) {
  // UTC, like the app's own connections.
  return new pg.Client({ connectionString: databaseUrl, options: "-c TimeZone=UTC" });
}

/** Every table of the app, and which ones hold files. */
async function tablesOf(db: pg.Client) {
  const tables = await db.query<{ name: string }>(
    "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations' ORDER BY tablename",
  );
  const withBytes = await db.query<{ name: string }>(
    "SELECT DISTINCT table_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND data_type = 'bytea'",
  );
  const heavy = new Set(withBytes.rows.map((r) => r.name));
  return tables.rows.map((r) => ({ name: r.name, heavy: heavy.has(r.name) }));
}

async function migrationsOf(db: pg.Client) {
  const rows = await db.query<{ name: string }>(
    "SELECT migration_name AS name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name",
  );
  return rows.rows.map((r) => r.name);
}

/** The whole database as one gzipped text, read in one consistent snapshot. */
export async function dumpDatabase(databaseUrl: string) {
  const db = connect(databaseUrl);
  await db.connect();
  const lines: string[] = [];
  let rows = 0;
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const tables = await tablesOf(db);
    const header: BackupHeader = {
      mizanBackup: 1,
      createdAt: new Date().toISOString(),
      migrations: await migrationsOf(db),
      tables: tables.map((t) => t.name),
    };
    lines.push(`#\t${JSON.stringify(header)}`);
    for (const table of tables) {
      const size = table.heavy ? FILE_BATCH : BATCH;
      for (let offset = 0; ; offset += size) {
        const batch = await db.query<{ rows: string | null; n: number }>(
          `SELECT json_agg(t)::text AS rows, count(*)::int AS n FROM (SELECT * FROM ${quote(table.name)} ORDER BY ctid LIMIT $1 OFFSET $2) t`,
          [size, offset],
        );
        const { rows: json, n } = batch.rows[0]!;
        if (!json || n === 0) break;
        // json_agg puts line breaks between rows (never inside a value: JSON escapes those).
        lines.push(`${table.name}\t${json.replace(/\n/g, " ")}`);
        rows += n;
        if (n < size) break;
      }
    }
    await db.query("COMMIT");
    return { data: gzipSync(Buffer.from(lines.join("\n"), "utf8")), rows, tables: tables.length };
  } finally {
    await db.end();
  }
}

// ---------------------------------------------------------------------------
// Putting it back
// ---------------------------------------------------------------------------

/** What a backup holds, without touching any database. */
export function readBackup(gzipped: Buffer) {
  const lines = gunzipSync(gzipped).toString("utf8").split("\n");
  const first = lines[0] ?? "";
  if (!first.startsWith("#\t")) throw new BackupError("This backup has no header");
  const header = JSON.parse(first.slice(2)) as BackupHeader;
  if (header.mizanBackup !== 1) throw new BackupError("This backup is from a newer Mizan");
  const batches = lines.slice(1).filter(Boolean).map((line) => {
    const tab = line.indexOf("\t");
    return { table: line.slice(0, tab), json: line.slice(tab + 1) };
  });
  return { header, batches };
}

/**
 * Loads a backup into a database whose tables already exist (`prisma migrate deploy`
 * first). The tables must be empty, unless `replace` empties them first. One transaction:
 * it all goes in, or nothing does.
 */
export async function loadDatabase(databaseUrl: string, gzipped: Buffer, { replace = false }: { replace?: boolean } = {}) {
  const { header, batches } = readBackup(gzipped);
  const db = connect(databaseUrl);
  await db.connect();
  try {
    const have = new Set(await migrationsOf(db));
    const missing = header.migrations.filter((m) => !have.has(m));
    if (missing.length > 0) {
      throw new BackupError(`The database is older than the backup: run "npx prisma migrate deploy" on it first (missing ${missing.join(", ")})`);
    }
    const tables = await tablesOf(db);
    const columns = new Map<string, Set<string>>();
    const cols = await db.query<{ table_name: string; column_name: string }>(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'",
    );
    for (const c of cols.rows) columns.set(c.table_name, (columns.get(c.table_name) ?? new Set()).add(c.column_name));

    await db.query("BEGIN");
    // Rows go in table by table; foreign keys are checked by none of them meanwhile.
    await db.query("SET LOCAL session_replication_role = replica");
    if (replace) {
      await db.query(`TRUNCATE ${tables.map((t) => quote(t.name)).join(", ")} CASCADE`);
    } else {
      for (const table of tables) {
        const any = await db.query(`SELECT 1 FROM ${quote(table.name)} LIMIT 1`);
        if (any.rowCount) throw new BackupError(`The database isn't empty (${table.name} has rows): restore into an empty one, or use --replace`);
      }
    }
    let rows = 0;
    for (const { table, json } of batches) {
      const known = columns.get(table);
      if (!known) continue; // a table that no longer exists
      const first = (JSON.parse(json) as Record<string, unknown>[])[0] ?? {};
      // Only the columns both sides have: one added since then takes its default.
      const list = Object.keys(first).filter((c) => known.has(c)).map(quote).join(", ");
      const result = await db.query(
        `INSERT INTO ${quote(table)} (${list}) SELECT ${list} FROM json_populate_recordset(null::${quote(table)}, $1::json)`,
        [json],
      );
      rows += result.rowCount ?? 0;
    }
    // Counters (auto-numbered columns) carry on after the highest number restored.
    const serials = await db.query<{ table_name: string; column_name: string }>(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND column_default LIKE 'nextval(%'",
    );
    for (const s of serials.rows) {
      await db.query(
        `SELECT setval(pg_get_serial_sequence($1, $2), COALESCE((SELECT MAX(${quote(s.column_name)}) FROM ${quote(s.table_name)}), 0) + 1, false)`,
        [quote(s.table_name), s.column_name],
      );
    }
    await db.query("COMMIT");
    return { rows, tables: new Set(batches.map((b) => b.table)).size, createdAt: header.createdAt };
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    await db.end();
  }
}

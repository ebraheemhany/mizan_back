// Puts a nightly backup (emailed as mizan-backup-<day>.mzb, or .mzb.part01, .part02...)
// back into a database.
//
//   Check a backup (touches no database):
//     BACKUP_PASSWORD=... npm run backup:restore -- --check mizan-backup-2026-11-29.mzb
//
//   Restore into an EMPTY database (run "npx prisma migrate deploy" on it first):
//     BACKUP_PASSWORD=... DATABASE_URL=postgresql://... npm run backup:restore -- mizan-backup-2026-11-29.mzb
//
//   Replace everything in a database with the backup (asks no question: be sure):
//     ... npm run backup:restore -- --replace mizan-backup-2026-11-29.mzb.part*
//
// DATABASE_URL must be given on the command line: this doesn't read .env, so it can't
// land on the development database by accident.
import { readFile } from "node:fs/promises";
import { BackupError, decryptBackup, loadDatabase, readBackup } from "../modules/backup/backup.core.js";

async function main() {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const replace = args.includes("--replace");
  const files = args.filter((a) => !a.startsWith("--")).sort();
  const password = process.env["BACKUP_PASSWORD"];
  const databaseUrl = process.env["DATABASE_URL"];

  if (files.length === 0) throw new BackupError("Name the backup file (all its parts, if it came in several emails)");
  if (!password) throw new BackupError("Set BACKUP_PASSWORD (the one on Railway when the backup was made)");

  const file = Buffer.concat(await Promise.all(files.map((f) => readFile(f))));
  const gzipped = decryptBackup(file, password);
  const { header, batches } = readBackup(gzipped);
  const rows = batches.reduce((sum, b) => sum + (JSON.parse(b.json) as unknown[]).length, 0);
  console.log(`Backup of ${header.createdAt}: ${header.tables.length} tables, ${rows} rows, up to migration ${header.migrations.at(-1)}`);
  if (check) return;

  if (!databaseUrl) throw new BackupError("Set DATABASE_URL to the database to restore into");
  const done = await loadDatabase(databaseUrl, gzipped, { replace });
  console.log(`Restored ${done.rows} rows into ${done.tables} tables.`);
}

main().catch((err) => {
  console.error(err instanceof BackupError ? `Not restored: ${err.message}` : err);
  process.exit(1);
});

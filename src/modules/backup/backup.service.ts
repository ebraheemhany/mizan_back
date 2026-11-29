// The nightly backup: the whole database, locked with BACKUP_PASSWORD, emailed to Mizan's
// staff (PLATFORM_ADMIN_EMAILS). Free, and kept outside Railway: if the server or its
// database is lost, the copies are still in the inbox. Big files go in several emails.
import { config } from "../../config.js";
import { businessToday } from "../../lib/dates.js";
import { AppError } from "../../lib/errors.js";
import { reportError } from "../../lib/error-alerts.js";
import { logger } from "../../lib/logger.js";
import { sendMail } from "../../lib/mailer.js";
import { prisma } from "../../lib/prisma.js";
import { dumpDatabase, encryptBackup } from "./backup.core.js";

/** Each email carries at most this much of the file (Gmail takes 25 MB, base64 adds a third). */
export const PART_BYTES = 15 * 1024 * 1024;

export const backupEnabled = () => Boolean(config.BACKUP_PASSWORD) && config.PLATFORM_ADMIN_EMAILS.length > 0;

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;

function backupEmail(to: string, day: string, file: { name: string; data: Buffer }, part: number, parts: number, rows: number, total: number) {
  const partNote = parts > 1 ? ` (${part}/${parts})` : "";
  const text = [
    `نسخة احتياطية من قاعدة بيانات ميزان بتاريخ ${day}${partNote}.`,
    `الملف مقفول بالباسورد BACKUP_PASSWORD (المحفوظ على Railway). احتفظ بالإيميل ده، ولا تشاركه.`,
    `الحجم: ${megabytes(total)}، ${rows} سطر.${parts > 1 ? ` الملف مقسوم على ${parts} إيميلات: نزّل كل الأجزاء.` : ""}`,
    "",
    "للاسترجاع (من فولدر mizan back):",
    `  BACKUP_PASSWORD=... DATABASE_URL=... npm run backup:restore -- ${parts > 1 ? `${file.name.replace(/\.part\d+$/, "")}.part*` : file.name}`,
    "",
    `Mizan database backup for ${day}${partNote}. Locked with BACKUP_PASSWORD. Restore with npm run backup:restore.`,
  ].join("\n");
  return {
    to,
    subject: `نسخة ميزان الاحتياطية ${day}${partNote}`,
    text,
    html: `<pre dir="auto" style="font:14px/1.7 sans-serif;white-space:pre-wrap">${text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)}</pre>`,
    tag: "backup",
    attachments: [{ filename: file.name, contentType: "application/octet-stream", data: file.data }],
  };
}

/** Takes a backup now and emails it. Recorded either way; a failure is also reported. */
export async function runBackup({ manual = false, partBytes = PART_BYTES }: { manual?: boolean; partBytes?: number } = {}) {
  if (!backupEnabled()) throw new AppError(503, "BACKUP_OFF", "Backups need BACKUP_PASSWORD and PLATFORM_ADMIN_EMAILS");
  const day = businessToday();
  try {
    const dump = await dumpDatabase(config.DATABASE_URL);
    const file = encryptBackup(dump.data, config.BACKUP_PASSWORD!);
    const parts = Math.max(1, Math.ceil(file.length / partBytes));
    for (let i = 0; i < parts; i++) {
      const data = file.subarray(i * partBytes, (i + 1) * partBytes);
      const name = parts > 1 ? `mizan-backup-${day}.mzb.part${String(i + 1).padStart(2, "0")}` : `mizan-backup-${day}.mzb`;
      for (const to of config.PLATFORM_ADMIN_EMAILS) {
        await sendMail(backupEmail(to, day, { name, data }, i + 1, parts, dump.rows, file.length));
      }
    }
    const run = await prisma.backupRun.create({
      data: { day, status: "sent", bytes: file.length, parts, rows: dump.rows, manual },
    });
    logger.info({ bytes: file.length, parts, rows: dump.rows }, "Backup emailed");
    return run;
  } catch (err) {
    await prisma.backupRun
      .create({ data: { day, status: "failed", error: (err as Error).message.slice(0, 500), manual } })
      .catch(() => undefined);
    void reportError(err, { where: "backup" });
    throw err;
  }
}

/** The last runs, newest first (the admin page). */
export async function backupRuns() {
  const runs = await prisma.backupRun.findMany({ orderBy: { createdAt: "desc" }, take: 14 });
  return { enabled: backupEnabled(), runs };
}

/** The nightly job's question: is today's backup still to do? (Gives up after 3 failures a day.) */
export async function backupDue(day = businessToday()) {
  const today = await prisma.backupRun.findMany({ where: { day }, select: { status: true } });
  return !today.some((r) => r.status === "sent") && today.filter((r) => r.status === "failed").length < 3;
}

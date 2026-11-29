// How full the database is. Railway's free plan gives the database a small disk
// (500 MB), and uploaded files live in it: when it is full the database stops, and so
// does Mizan. Mizan's staff are emailed well before that (70% and 90%), and the admin
// page shows it.
import { config } from "../../config.js";
import { businessToday } from "../../lib/dates.js";
import { logger } from "../../lib/logger.js";
import { trySendMail } from "../../lib/mailer.js";
import { prisma } from "../../lib/prisma.js";

const MB = 1024 * 1024;

/** The database's size, the limit it is measured against, and its biggest tables. */
export async function storageUsage() {
  const [size] = await prisma.$queryRaw<{ bytes: bigint }[]>`SELECT pg_database_size(current_database()) AS bytes`;
  const tables = await prisma.$queryRaw<{ name: string; bytes: bigint }[]>`
    SELECT c.relname AS name, pg_total_relation_size(c.oid) AS bytes
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
    ORDER BY bytes DESC LIMIT 5`;
  const usedBytes = Number(size!.bytes);
  const limitBytes = config.DB_SIZE_LIMIT_MB * MB;
  return {
    usedBytes,
    limitBytes,
    percent: Math.round((usedBytes / limitBytes) * 100),
    tables: tables.map((t) => ({ name: t.name, bytes: Number(t.bytes) })),
  };
}

/** The levels that send an email, highest first, and how often each may repeat. */
const LEVELS = [
  { percent: 90, every: "day" },
  { percent: 70, every: "week" },
] as const;

/** A week's key: the Monday it started on (Cairo calendar). */
function weekOf(day: string) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

/**
 * Emails Mizan's staff when the database passes 70% of its limit (once a week while it
 * stays there) or 90% (once a day). Returns the level emailed, if any.
 */
export async function checkStorage(today = businessToday()) {
  if (config.PLATFORM_ADMIN_EMAILS.length === 0) return null;
  const usage = await storageUsage();
  const level = LEVELS.find((l) => usage.percent >= l.percent);
  if (!level) return null;

  const key = `db-size:${level.percent}:${level.every === "day" ? today : weekOf(today)}`;
  try {
    await prisma.platformNotice.create({ data: { key } });
  } catch {
    return null; // already sent for this day or week
  }

  const used = `${(usage.usedBytes / MB).toFixed(0)} MB`;
  const limit = `${config.DB_SIZE_LIMIT_MB} MB`;
  const biggest = usage.tables.map((t) => `  ${t.name}: ${(t.bytes / MB).toFixed(1)} MB`).join("\n");
  const text = [
    `قاعدة بيانات ميزان وصلت ${usage.percent}% من المساحة (${used} من ${limit}).`,
    level.percent >= 90
      ? "لو اتملت، قاعدة البيانات هتقف والبرنامج كله يقف. محتاج تكبّر المساحة على Railway (خطة أعلى) أو تنقل الملفات المرفوعة لمكان تاني قريب."
      : "لسه فيه وقت، بس خد بالك: الملفات المرفوعة (الإيصالات والمرفقات) هي اللي بتكبّرها غالباً.",
    "",
    "أكبر الجداول:",
    biggest,
    "",
    `Mizan's database is at ${usage.percent}% of its ${limit} limit (${used}).`,
  ].join("\n");
  for (const to of config.PLATFORM_ADMIN_EMAILS) {
    await trySendMail({
      to,
      subject: `ميزان: قاعدة البيانات وصلت ${usage.percent}% من المساحة`,
      text,
      html: `<pre dir="auto" style="font:14px/1.7 sans-serif;white-space:pre-wrap">${text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)}</pre>`,
      tag: "storage-alert",
    });
  }
  logger.warn({ percent: usage.percent, usedBytes: usage.usedBytes }, "Database storage alert sent");
  return level.percent;
}

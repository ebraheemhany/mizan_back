import { logger } from "../../lib/logger.js";
import { backupDue, backupEnabled, runBackup } from "./backup.service.js";

const HOUR_MS = 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 90_000;
/** From this hour (Cairo) on, the night's backup is taken: a quiet time. */
const FROM_HOUR = 3;

const cairoHour = (now = new Date()) =>
  Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Cairo", hour: "2-digit", hour12: false }).format(now));

/**
 * Emails the day's backup once, from 3:00 Cairo (checked every hour, and shortly after
 * the server starts, so a restart doesn't skip a day). Off without BACKUP_PASSWORD.
 */
export function startBackupJob() {
  let running = false;
  const run = async () => {
    if (running || !backupEnabled() || cairoHour() < FROM_HOUR) return;
    running = true;
    try {
      if (await backupDue()) await runBackup();
    } catch (err) {
      // runBackup recorded and reported it; the next hour tries again (3 times a day at most).
      logger.error({ err }, "Backup failed");
    } finally {
      running = false;
    }
  };
  const first = setTimeout(run, FIRST_RUN_DELAY_MS);
  const every = setInterval(run, HOUR_MS);
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}

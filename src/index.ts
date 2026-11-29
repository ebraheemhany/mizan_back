import { config } from "./config.js";
import { createApp } from "./app.js";
import { logger } from "./lib/logger.js";
import { reportError } from "./lib/error-alerts.js";
import { prisma } from "./lib/prisma.js";
import { startBillingJob } from "./modules/billing/billing.job.js";
import { startNoticesJob } from "./modules/notifications/notices.job.js";
import { startRecurringJob } from "./modules/recurring/recurring.job.js";
import { startBackupJob } from "./modules/backup/backup.job.js";

const server = createApp().listen(config.PORT, () => {
  logger.info(`Server running on http://localhost:${config.PORT}`);
});

// Makes the recurring invoices that are due (hourly).
const stopRecurringJob = startRecurringJob();
// Renews subscriptions (hourly).
const stopBillingJob = startBillingJob();
// Payment reminders to customers, the team's alerts and the weekly digest (hourly).
const stopNoticesJob = startNoticesJob();
// Emails the night's database backup to Mizan's staff (from 3:00 Cairo, once a day).
const stopBackupJob = startBackupJob();

function shutdown(signal: string) {
  logger.info(`${signal} received, shutting down`);
  stopRecurringJob();
  stopBillingJob();
  stopNoticesJob();
  stopBackupJob();
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

// A promise nobody caught: logged and emailed to Mizan's staff instead of stopping the server.
process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "Unhandled promise rejection");
  void reportError(reason, { where: "unhandled promise" });
});

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

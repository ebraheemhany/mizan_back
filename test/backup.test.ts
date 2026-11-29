import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { BackupError, decryptBackup, dumpDatabase, encryptBackup, loadDatabase, readBackup } from "../src/modules/backup/backup.core.js";
import { runBackup } from "../src/modules/backup/backup.service.js";
import { businessToday } from "../src/lib/dates.js";
import { testMail } from "../src/lib/mailer.js";
import { api, auth, login, ownerSession, prisma, registerUser, resetDatabase } from "./helpers.js";

const url = process.env["DATABASE_URL"]!;

beforeEach(async () => {
  await resetDatabase();
  await prisma.backupRun.deleteMany();
});
afterAll(() => prisma.$disconnect());

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082", "hex");

/** A company with a bit of everything: Arabic text, money, a file, an array, JSON. */
async function seed() {
  const { token, companyId } = await ownerSession();
  const customer = (await api().post("/api/customers").set(auth(token)).send({ name: "شركة النور للتجارة", city: "الإسكندرية" })).body.customer;
  const invoice = (
    await api()
      .post("/api/invoices")
      .set(auth(token))
      .send({ customerId: customer.id, issueDate: businessToday(), terms: 30, items: [{ description: "استشارة", quantity: "1.5", unitPrice: "1234.57" }], send: true })
  ).body.invoice;
  await api()
    .put(`/api/invoices/${invoice.number}/attachments`)
    .set(auth(token))
    .set("Content-Type", "application/octet-stream")
    .set("X-File-Name", encodeURIComponent("أمر شراء.png"))
    .send(PNG);
  await api().post("/api/roles").set(auth(token)).send({ name: "أمين خزنة", permissions: ["recordPayments", "viewCustomers"] });
  return { token, companyId, invoiceNumber: invoice.number as number };
}

async function counts() {
  const tables = await prisma.$queryRawUnsafe<{ name: string }[]>(
    "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations' ORDER BY tablename",
  );
  const result: Record<string, number> = {};
  for (const t of tables) {
    const [row] = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${t.name}"`);
    result[t.name] = row!.n;
  }
  return result;
}

describe("database backups", () => {
  it("a backup puts everything back exactly: amounts, Arabic, files, arrays", { timeout: 60_000 }, async () => {
    const { invoiceNumber } = await seed();
    const before = await counts();
    const invoice = await prisma.invoice.findFirstOrThrow({ where: { number: invoiceNumber } });
    const file = await prisma.storedFile.findFirstOrThrow({ where: { kind: "attachment" } });
    const role = await prisma.companyRole.findFirstOrThrow();

    const dump = await dumpDatabase(url);
    expect(dump.rows).toBeGreaterThan(5);
    const locked = encryptBackup(dump.data, "a long backup password");
    expect(locked.subarray(0, 8).toString()).toBe("MZNBAK01");
    // Nothing readable in the file.
    expect(locked.includes(Buffer.from("النور"))).toBe(false);

    const opened = decryptBackup(locked, "a long backup password");
    const { header } = readBackup(opened);
    expect(header.tables).toContain("invoices");
    expect(header.migrations.length).toBeGreaterThan(30);

    // Lose everything, then restore.
    await resetDatabase();
    expect((await counts())["invoices"]).toBe(0);
    const restored = await loadDatabase(url, opened, { replace: true });
    expect(restored.rows).toBe(dump.rows);
    expect(await counts()).toEqual(before);

    const back = await prisma.invoice.findFirstOrThrow({ where: { number: invoiceNumber } });
    expect(back.total.toString()).toBe(invoice.total.toString());
    expect(back.customerName).toBe("شركة النور للتجارة");
    expect(back.issueDate.toISOString()).toBe(invoice.issueDate.toISOString());
    expect(Buffer.from((await prisma.storedFile.findFirstOrThrow({ where: { id: file.id } })).data).equals(Buffer.from(file.data))).toBe(true);
    expect((await prisma.companyRole.findFirstOrThrow()).permissions).toEqual(role.permissions);

    // The app works on the restored data: the owner signs in again.
    const owner = await prisma.user.findFirstOrThrow({ where: { role: "owner" } });
    expect((await login(owner.email)).accessToken).toBeTruthy();
  });

  it("refuses a wrong password, a damaged file, and a database that isn't empty", async () => {
    await seed();
    const dump = await dumpDatabase(url);
    const locked = encryptBackup(dump.data, "a long backup password");
    expect(() => decryptBackup(locked, "another password!!")).toThrow(BackupError);
    expect(() => decryptBackup(locked.subarray(0, locked.length - 10), "a long backup password")).toThrow(BackupError);
    expect(() => decryptBackup(Buffer.from("hello"), "x")).toThrow(/isn't a Mizan backup/);
    await expect(loadDatabase(url, dump.data)).rejects.toThrow(/isn't empty/);
  });

  it("the night's backup is emailed to Mizan's staff, in parts when big, and logged", async () => {
    await seed();
    testMail.outbox.length = 0;
    const run = await runBackup({ manual: true, partBytes: 1000 });
    expect(run).toMatchObject({ status: "sent", manual: true, day: businessToday() });
    expect(run.parts).toBeGreaterThan(1);

    const mails = testMail.outbox.filter((m) => m.tag === "backup");
    // Every part to each of the two staff addresses.
    expect(mails).toHaveLength(run.parts * 2);
    const forOne = mails.filter((m) => m.to === "admin@mizan.test");
    expect(forOne[0]!.attachments![0]!.filename).toBe(`mizan-backup-${businessToday()}.mzb.part01`);
    const joined = Buffer.concat(forOne.map((m) => m.attachments![0]!.data));
    expect(joined.length).toBe(run.bytes);
    const { header } = readBackup(decryptBackup(joined, process.env["BACKUP_PASSWORD"]!));
    expect(header.tables).toContain("customers");
  });

  it("the admin page lists the backups and takes one now (Mizan's staff only)", async () => {
    await seed();
    const { email } = await registerUser("admin@mizan.test");
    const admin = await login(email);
    const owner = await ownerSession();

    expect((await api().get("/api/admin/backups").set(auth(owner.token))).status).toBe(404);
    const taken = await api().post("/api/admin/backups").set(auth(admin.accessToken));
    expect(taken.status).toBe(201);
    expect(taken.body.run).toMatchObject({ status: "sent", parts: 1 });
    const list = await api().get("/api/admin/backups").set(auth(admin.accessToken));
    expect(list.body).toMatchObject({ enabled: true, runs: [{ status: "sent", manual: true }] });
  });
});

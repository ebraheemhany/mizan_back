// The calendar link (tasks, invoices falling due, bills) and the database-size watch.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { businessToday, addDays } from "../src/lib/dates.js";
import { testMail } from "../src/lib/mailer.js";
import { checkStorage, storageUsage } from "../src/modules/admin/storage.js";
import { api, auth, login, ownerSession, prisma, registerUser, resetDatabase, teamMember } from "./helpers.js";

beforeEach(async () => {
  await resetDatabase();
  await prisma.platformNotice.deleteMany();
});
afterAll(() => prisma.$disconnect());

const feedPath = (url: string) => new URL(url).pathname;

describe("the calendar link", () => {
  it("shows open tasks, invoices falling due and (for expenses) bills to pay", async () => {
    const { token } = await ownerSession();
    const today = businessToday();
    const customer = (await api().post("/api/customers").set(auth(token)).send({ name: "شركة النور، للتجارة" })).body.customer;
    await api().post("/api/tasks").set(auth(token)).send({ title: "اتصال بالعميل; متابعة", due: addDays(today, 2), priority: "urgent" });
    const invoice = (
      await api()
        .post("/api/invoices")
        .set(auth(token))
        .send({ customerId: customer.id, issueDate: today, terms: 15, items: [{ description: "x", quantity: "1", unitPrice: "1000" }], send: true })
    ).body.invoice;
    await api().post("/api/expenses").set(auth(token)).send({ title: "إيجار المكتب", category: "rent", amount: "5000", date: today, status: "due", dueDate: addDays(today, 5) });

    const link = await api().post("/api/calendar").set(auth(token));
    expect(link.status).toBe(201);
    expect(link.body.url).toMatch(/\/api\/public\/calendar\/[\w-]{20,}\.ics$/);
    expect((await api().get("/api/calendar").set(auth(token))).body.url).toBe(link.body.url);

    const feed = await api().get(feedPath(link.body.url));
    expect(feed.status).toBe(200);
    expect(feed.headers["content-type"]).toContain("text/calendar");
    const text = feed.text;
    expect(text.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(text.match(/BEGIN:VEVENT/g)).toHaveLength(3);
    // Unfolded, the special characters are escaped.
    const unfolded = text.replace(/\r\n /g, "");
    expect(unfolded).toContain("مهمة: اتصال بالعميل\\; متابعة");
    expect(unfolded).toContain(`استحقاق فاتورة ${invoice.displayNumber}`);
    // The Arabic comma needs no escaping (only the ASCII one does).
    expect(unfolded).toContain("شركة النور، للتجارة");
    expect(unfolded).toContain(`DTSTART;VALUE=DATE:${addDays(today, 15).replace(/-/g, "")}`);
    expect(unfolded).toContain("سداد: إيجار المكتب");
    // No line is longer than 75 bytes.
    expect(text.split("\r\n").every((line) => Buffer.byteLength(line) <= 75)).toBe(true);

    // A sales member's own link: no bills (they don't handle expenses).
    const sales = await teamMember(token, "sales");
    const salesLink = (await api().post("/api/calendar").set(auth(sales.token))).body.url;
    const salesFeed = (await api().get(feedPath(salesLink))).text;
    expect(salesFeed.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(salesFeed).not.toContain("سداد");
  });

  it("a new link stops the old one; stopping it ends the feed; bad links are 404", async () => {
    const { token } = await ownerSession();
    const first = (await api().post("/api/calendar").set(auth(token))).body.url;
    const second = (await api().post("/api/calendar").set(auth(token))).body.url;
    expect(second).not.toBe(first);
    expect((await api().get(feedPath(first))).status).toBe(404);
    expect((await api().get(feedPath(second))).status).toBe(200);
    expect((await api().delete("/api/calendar").set(auth(token))).status).toBe(204);
    expect((await api().get(feedPath(second))).status).toBe(404);
    expect((await api().get("/api/calendar").set(auth(token))).body.url).toBeNull();
    expect((await api().get("/api/public/calendar/short.ics")).status).toBe(404);
    expect((await api().get("/api/calendar")).status).toBe(401);
  });
});

describe("the database-size watch", () => {
  it("emails Mizan's staff at 90% once a day, and the admin page shows the size", { timeout: 60_000 }, async () => {
    const usage = await storageUsage();
    expect(usage.usedBytes).toBeGreaterThan(0);
    expect(usage.tables.length).toBeGreaterThan(0);

    const limit = config.DB_SIZE_LIMIT_MB;
    // A tiny limit: the test database is far past 90% of it.
    (config as { DB_SIZE_LIMIT_MB: number }).DB_SIZE_LIMIT_MB = 1;
    try {
      testMail.outbox.length = 0;
      expect(await checkStorage("2026-12-01")).toBe(90);
      expect(await checkStorage("2026-12-01")).toBeNull();
      expect(await checkStorage("2026-12-02")).toBe(90);
      const alerts = testMail.outbox.filter((m) => m.tag === "storage-alert");
      expect(alerts).toHaveLength(4); // two days × two staff addresses
      expect(alerts[0]!.subject).toContain("قاعدة البيانات");
    } finally {
      (config as { DB_SIZE_LIMIT_MB: number }).DB_SIZE_LIMIT_MB = limit;
    }
    // Under 70%: nothing.
    expect(await checkStorage("2026-12-03")).toBeNull();

    const { email } = await registerUser("admin@mizan.test");
    const admin = await login(email);
    const res = await api().get("/api/admin/storage").set(auth(admin.accessToken));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ limitBytes: limit * 1024 * 1024 });
    const owner = await ownerSession();
    expect((await api().get("/api/admin/storage").set(auth(owner.token))).status).toBe(404);
  });
});

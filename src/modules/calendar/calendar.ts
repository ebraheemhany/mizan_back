// A calendar link for each user: Google Calendar, Apple Calendar or Outlook subscribe to
// it ("add calendar from URL") and show the company's open tasks, when invoices fall due
// and, for those who handle expenses, the bills to pay. The link carries a long secret
// instead of a login (calendar apps can't sign in); the user can change or stop it.
import { randomBytes } from "node:crypto";
import { Router, type RequestHandler } from "express";
import { config } from "../../config.js";
import { addDays, businessToday, toIso } from "../../lib/dates.js";
import { notFound } from "../../lib/params.js";
import { can, permissionsFor } from "../../lib/permissions.js";
import { prisma } from "../../lib/prisma.js";
import { authenticate } from "../../middleware/auth.js";

const linkOf = (token: string) => `${config.API_URL.replace(/\/+$/, "")}/api/public/calendar/${token}.ics`;

// ---------------------------------------------------------------------------
// The user's own link
// ---------------------------------------------------------------------------

export function createCalendarRouter() {
  const router = Router();
  router.use(authenticate);

  router.get("/", async (req, res) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id }, select: { calendarToken: true } });
    res.json({ url: user.calendarToken ? linkOf(user.calendarToken) : null });
  });

  /** A new link (the old one, if any, stops working). */
  router.post("/", async (req, res) => {
    const token = randomBytes(24).toString("base64url");
    await prisma.user.update({ where: { id: req.user!.id }, data: { calendarToken: token } });
    res.status(201).json({ url: linkOf(token) });
  });

  router.delete("/", async (req, res) => {
    await prisma.user.update({ where: { id: req.user!.id }, data: { calendarToken: null } });
    res.status(204).end();
  });

  return router;
}

// ---------------------------------------------------------------------------
// The feed itself (no login: the secret is the key)
// ---------------------------------------------------------------------------

/** Text as iCalendar wants it: backslash, semicolon, comma and line breaks escaped. */
const escapeText = (text: string) => text.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

/** Lines longer than 75 bytes are folded (a CRLF and a space), never inside a character. */
function fold(line: string) {
  const parts: string[] = [];
  let current = "";
  for (const char of line) {
    if (Buffer.byteLength(current + char) > (parts.length === 0 ? 75 : 74)) {
      parts.push(current);
      current = "";
    }
    current += char;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

const day = (iso: string) => iso.replace(/-/g, "");

type Item = { uid: string; date: string; title: string; description: string; url: string };

function allDayEvent(item: Item, stamp: string) {
  return [
    "BEGIN:VEVENT",
    `UID:${item.uid}@mizan`,
    `DTSTAMP:${stamp}`,
    `DTSTART;VALUE=DATE:${day(item.date)}`,
    `DTEND;VALUE=DATE:${day(addDays(item.date, 1))}`,
    `SUMMARY:${escapeText(item.title)}`,
    `DESCRIPTION:${escapeText(item.description)}`,
    `URL:${item.url}`,
    "TRANSP:TRANSPARENT",
    "END:VEVENT",
  ];
}

const money = (amount: string | number, currency: string) =>
  `${new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(amount))} ${currency}`;

/** The feed for one user, in the language of the app (Arabic). */
export async function calendarFeed(token: string) {
  const user = await prisma.user.findUnique({
    where: { calendarToken: token },
    select: {
      role: true,
      customRole: { select: { permissions: true } },
      company: { select: { id: true, name: true, currency: true } },
    },
  });
  if (!user) throw notFound("Calendar");
  const permissions = { permissions: permissionsFor(user.role, user.customRole?.permissions) };
  const company = user.company;
  const today = businessToday();
  // A window around today: what is late (two months back) and what is coming (a year).
  const from = new Date(`${addDays(today, -60)}T00:00:00Z`);
  const until = new Date(`${addDays(today, 365)}T00:00:00Z`);
  const app = (page: string) => new URL(`/ar/${page}`, config.APP_URL).toString();

  const items: Item[] = [];

  const tasks = await prisma.task.findMany({
    where: { companyId: company.id, completedOn: null, dueDate: { gte: from, lte: until } },
    select: { id: true, title: true, dueDate: true, priority: true, customer: { select: { name: true } } },
    orderBy: { dueDate: "asc" },
    take: 500,
  });
  for (const t of tasks) {
    items.push({
      uid: `task-${t.id}`,
      date: toIso(t.dueDate),
      title: `${t.priority === "urgent" ? "⚠️ " : ""}مهمة: ${t.title}`,
      description: t.customer ? `العميل: ${t.customer.name}` : "",
      url: app("tasks"),
    });
  }

  const invoices = await prisma.invoice.findMany({
    where: { companyId: company.id, status: { in: ["sent", "partial"] }, dueDate: { gte: from, lte: until } },
    select: { id: true, number: true, numberPrefix: true, customerName: true, dueDate: true, total: true, amountPaid: true, credited: true },
    orderBy: { dueDate: "asc" },
    take: 500,
  });
  for (const inv of invoices) {
    const remaining = inv.total.minus(inv.amountPaid).minus(inv.credited);
    if (remaining.lte(0)) continue;
    items.push({
      uid: `invoice-${inv.id}`,
      date: toIso(inv.dueDate),
      title: `استحقاق فاتورة ${inv.numberPrefix ?? ""}${inv.number} · ${inv.customerName}`,
      description: `المتبقي: ${money(remaining.toString(), company.currency)}`,
      url: app(`invoices/${inv.number}`),
    });
  }

  // Bills the company still has to pay: only for whoever handles expenses.
  if (can(permissions, "expenses")) {
    const bills = await prisma.expense.findMany({
      where: { companyId: company.id, status: "due", dueDate: { gte: from, lte: until } },
      select: { id: true, title: true, amount: true, dueDate: true, supplier: { select: { name: true } } },
      orderBy: { dueDate: "asc" },
      take: 500,
    });
    for (const bill of bills) {
      items.push({
        uid: `expense-${bill.id}`,
        date: toIso(bill.dueDate!),
        title: `سداد: ${bill.title}${bill.supplier ? ` · ${bill.supplier.name}` : ""}`,
        description: `المبلغ: ${money(bill.amount.toString(), company.currency)}`,
        url: app("expenses"),
      });
    }
  }

  const stamp = `${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Mizan//Calendar//AR",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(`ميزان · ${company.name}`)}`,
    "X-WR-TIMEZONE:Africa/Cairo",
    // How often calendar apps should look again (Google decides for itself, every few hours).
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
    "X-PUBLISHED-TTL:PT1H",
    ...items.flatMap((item) => allDayEvent(item, stamp)),
    "END:VCALENDAR",
  ];
  return `${lines.map(fold).join("\r\n")}\r\n`;
}

const TOKEN = /^[\w-]{20,100}$/;

/** GET /api/public/calendar/:token.ics — what calendar apps fetch. */
export function createPublicCalendarRouter() {
  const router = Router();
  const feed: RequestHandler = async (req, res) => {
    const token = String(req.params["token"] ?? "").replace(/\.ics$/, "");
    if (!TOKEN.test(token)) throw notFound("Calendar");
    const body = await calendarFeed(token);
    res.setHeader("Content-Type", "text/calendar; charset=utf-8");
    res.setHeader("Content-Disposition", 'inline; filename="mizan.ics"');
    res.setHeader("Cache-Control", "private, max-age=300");
    res.send(body);
  };
  router.get("/:token", feed);
  return router;
}

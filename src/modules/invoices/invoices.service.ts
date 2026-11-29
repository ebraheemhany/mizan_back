import { Prisma, type InvoiceStatus } from "../../generated/prisma/client.js";
import { generateToken } from "../../lib/crypto.js";
import { addDays, businessToday, daysBetween, monthRange, toDate, toIso, yearRange } from "../../lib/dates.js";
import { AppError } from "../../lib/errors.js";
import { Decimal, invoiceTotals, money, moneyString, ZERO } from "../../lib/money.js";
import { notFound } from "../../lib/params.js";
import { prisma } from "../../lib/prisma.js";
import { sendMail } from "../../lib/mailer.js";
import { audit } from "../audit/audit.service.js";
import { checkInvoiceLimit } from "../billing/plans.js";
import { customerMailSender, customerPageUrl, recipientOf } from "../email/customer-mail.js";
import { invoiceEmail, reminderEmail, type Locale } from "../email/templates.js";
import { checkBooksOpen, lockBooks } from "../ledger/ledger.periods.js";
import { markQuoteConverted } from "../quotes/quote-conversion.js";
import type {
  CreateInvoiceInput,
  EmailInvoiceInput,
  ListInvoicesQuery,
  RecordPaymentInput,
  ReminderInput,
  WhatsAppSendInput,
} from "./invoices.schemas.js";

/**
 * The VAT rate a new invoice or quote gets: the company's rate (14% in Egypt unless
 * changed in the settings), or 0 with VAT off. Each document keeps the rate it got.
 */
export const vatRateOf = (company: { vatEnabled: boolean; vatRate: Decimal }) => (company.vatEnabled ? company.vatRate : ZERO);
const EXPORT_LIMIT = 5000;

type Actor = { id: string; companyId: string };
/** Who records a payment: a user, or nobody (id null) when Paymob's callback records it. */
type PaymentActor = { id: string | null; companyId: string };
type Tx = Prisma.TransactionClient;
import { linesOf, moveStock, reverseMovements } from "../products/stock.js";
import { assertNotAtEta } from "../eta/eta.guard.js";

// ---------------------------------------------------------------------------
// Status: "overdue" is worked out from the due date, never stored
// ---------------------------------------------------------------------------

const OPEN: InvoiceStatus[] = ["sent", "partial"];

/** Sent or partly paid, and the due date is before today (Cairo). */
export const overdueWhere = (today = businessToday()): Prisma.InvoiceWhereInput => ({
  status: { in: OPEN },
  dueDate: { lt: toDate(today) },
});

function statusWhere(status: ListInvoicesQuery["status"], today: string): Prisma.InvoiceWhereInput {
  switch (status) {
    case "all":
      return {};
    case "overdue":
      return overdueWhere(today);
    // The "sent" and "partial" tabs exclude invoices that are already overdue.
    case "sent":
    case "partial":
      return { status, dueDate: { gte: toDate(today) } };
    default:
      return { status };
  }
}

function displayStatus(row: { status: InvoiceStatus; dueDate: Date }, today: string) {
  const due = toIso(row.dueDate);
  if (OPEN.includes(row.status) && due < today) {
    return { status: "overdue" as const, daysOverdue: daysBetween(due, today) };
  }
  return { status: row.status, daysOverdue: null };
}

/** What is still owed: nothing on a cancelled invoice; the total less payments and credit notes. */
function remainingOf(row: { status: InvoiceStatus; total: Prisma.Decimal; amountPaid: Prisma.Decimal; credited: Prisma.Decimal }) {
  return row.status === "cancelled" ? ZERO : row.total.minus(row.amountPaid).minus(row.credited);
}

/** Shown as CN-0001. */
export const creditNoteNumber = (n: number) => `CN-${String(n).padStart(4, "0")}`;

// ---------------------------------------------------------------------------
// Shapes sent to the frontend (money as 2-decimal strings, dates as yyyy-mm-dd)
// ---------------------------------------------------------------------------

const listSelect = {
  id: true,
  number: true,
  numberPrefix: true,
  status: true,
  issueDate: true,
  dueDate: true,
  customerId: true,
  customerName: true,
  total: true,
  amountPaid: true,
  credited: true,
} satisfies Prisma.InvoiceSelect;

type ListRow = Prisma.InvoiceGetPayload<{ select: typeof listSelect }>;

function toListDto(row: ListRow, today: string) {
  return {
    id: row.id,
    number: row.number,
    displayNumber: `${row.numberPrefix}${row.number}`,
    customerId: row.customerId,
    customer: row.customerName,
    issueDate: toIso(row.issueDate),
    dueDate: toIso(row.dueDate),
    total: moneyString(row.total),
    remaining: moneyString(remainingOf(row)),
    ...displayStatus(row, today),
  };
}

const detailSelect = {
  ...listSelect,
  paymentTermsDays: true,
  customerTaxNumber: true,
  customerEmail: true,
  customerPhone: true,
  customerCity: true,
  subtotal: true,
  vatRate: true,
  vat: true,
  notes: true,
  publicToken: true,
  sentAt: true,
  cancelledAt: true,
  createdAt: true,
  lines: {
    orderBy: { position: "asc" },
    select: { id: true, description: true, quantity: true, unitPrice: true, amount: true, productId: true },
  },
  payments: {
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    select: {
      id: true,
      number: true,
      amount: true,
      date: true,
      method: true,
      status: true,
      account: true,
      reference: true,
      note: true,
      proofFileId: true,
      claim: { select: { id: true } },
      onlinePayment: { select: { id: true } },
    },
  },
  events: {
    orderBy: { createdAt: "desc" },
    select: { id: true, type: true, values: true, createdAt: true },
  },
  // Receipts customers sent on the link that wait for review, and recent refusals.
  paymentClaims: {
    where: { status: { in: ["pending", "rejected"] } },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: {
      id: true,
      amount: true,
      date: true,
      method: true,
      reference: true,
      payerName: true,
      note: true,
      status: true,
      rejectReason: true,
      createdAt: true,
      receipt: { select: { contentType: true, name: true } },
    },
  },
  company: {
    select: {
      name: true,
      taxNumber: true,
      commercialRegister: true,
      address: true,
      phone: true,
      currency: true,
      invoiceTemplate: true,
      invoiceFooter: true,
      logoFileId: true,
    },
  },
  recurring: { select: { id: true, name: true } },
  creditNotes: {
    orderBy: [{ date: "desc" }, { number: "desc" }],
    select: {
      id: true,
      number: true,
      date: true,
      reason: true,
      note: true,
      subtotal: true,
      vat: true,
      total: true,
      refund: true,
      refundAccount: true,
      lines: { orderBy: { position: "asc" }, select: { description: true, quantity: true, unitPrice: true, amount: true, productId: true } },
    },
  },
} satisfies Prisma.InvoiceSelect;

type DetailRow = Prisma.InvoiceGetPayload<{ select: typeof detailSelect }>;

function toDetailDto(row: DetailRow, today: string, { publicView = false } = {}) {
  return {
    ...toListDto(row, today),
    terms: row.paymentTermsDays,
    currency: row.company.currency,
    template: row.company.invoiceTemplate,
    footer: row.company.invoiceFooter,
    issuer: {
      name: row.company.name,
      taxNumber: row.company.taxNumber,
      commercialRegister: row.company.commercialRegister,
      location: row.company.address,
      phone: row.company.phone,
      logoId: row.company.logoFileId,
    },
    client: {
      name: row.customerName,
      taxNumber: row.customerTaxNumber,
      location: row.customerCity,
      email: row.customerEmail,
      phone: row.customerPhone,
    },
    lines: row.lines.map((line) => ({
      id: line.id,
      title: line.description,
      quantity: line.quantity.toString(),
      unitPrice: moneyString(line.unitPrice),
      amount: moneyString(line.amount),
      productId: line.productId,
    })),
    subtotal: moneyString(row.subtotal),
    vatRate: row.vatRate.toFixed(2),
    vat: moneyString(row.vat),
    // Kept for the existing invoice layout; totals are exact, so it is always 0.
    rounding: "0.00",
    note: row.notes,
    // Taken off by credit notes (returns, discounts after the fact).
    credited: moneyString(row.credited),
    creditNotes: row.creditNotes.map((c) => ({
      id: c.id,
      number: creditNoteNumber(c.number),
      date: toIso(c.date),
      reason: c.reason,
      note: c.note,
      subtotal: moneyString(c.subtotal),
      vat: moneyString(c.vat),
      total: moneyString(c.total),
      refund: moneyString(c.refund),
      refundAccount: c.refundAccount,
      lines: c.lines.map((l) => ({
        description: l.description,
        quantity: l.quantity.toString(),
        unitPrice: moneyString(l.unitPrice),
        amount: moneyString(l.amount),
        productId: l.productId,
      })),
    })),
    payments: row.payments.map((p) => ({
      id: p.id,
      amount: moneyString(p.amount),
      date: toIso(p.date),
      method: p.method,
      number: paymentNumber(p.number),
      status: p.status,
      account: p.account,
      reference: p.reference,
      note: p.note,
      hasProof: p.proofFileId !== null,
      // Typed in by staff (null), accepted from a customer's receipt, or paid online.
      source: p.claim ? ("claim" as const) : p.onlinePayment ? ("online" as const) : null,
    })),
    sentAt: row.sentAt,
    cancelledAt: row.cancelledAt,
    createdAt: row.createdAt,
    // Internal details stay off the public page.
    ...(publicView
      ? {}
      : {
          publicToken: row.publicToken,
          // The recurring template that made it, if any.
          recurring: row.recurring,
          history: row.events.map((e) => ({ id: e.id, type: e.type, at: e.createdAt.toISOString(), values: e.values })),
          claims: row.paymentClaims.map((c) => ({
            id: c.id,
            amount: moneyString(c.amount),
            date: toIso(c.date),
            method: c.method,
            reference: c.reference,
            payerName: c.payerName,
            note: c.note,
            status: c.status,
            rejectReason: c.rejectReason,
            createdAt: c.createdAt.toISOString(),
            receipt: { contentType: c.receipt.contentType, name: c.receipt.name },
          })),
        }),
  };
}

export type InvoiceListDto = ReturnType<typeof toListDto>;
export type InvoiceDetailDto = ReturnType<typeof toDetailDto>;

// ---------------------------------------------------------------------------
// Finding an invoice: by id (uuid) or by its number (/invoices/1044)
// ---------------------------------------------------------------------------

export type InvoiceRef = { id: string } | { number: number };

export function parseInvoiceRef(value: unknown): InvoiceRef {
  const ref = String(value ?? "");
  if (/^\d{1,9}$/.test(ref)) return { number: Number(ref) };
  if (/^[0-9a-f-]{36}$/i.test(ref)) return { id: ref };
  throw notFound("Invoice");
}

export async function findRow<T extends Prisma.InvoiceSelect>(db: Tx, companyId: string, ref: InvoiceRef, select: T) {
  const row = await db.invoice.findFirst({ where: { companyId, ...ref }, select });
  if (!row) throw notFound("Invoice");
  return row as Prisma.InvoiceGetPayload<{ select: T }>;
}

export async function getInvoice(companyId: string, ref: InvoiceRef) {
  return toDetailDto(await findRow(prisma, companyId, ref, detailSelect), businessToday());
}

/** The public page behind the invoice link: no login, found by its secret token. */
export async function getPublicInvoice(token: string) {
  const row = await prisma.invoice.findFirst({
    where: { publicToken: token, status: { not: "draft" } },
    select: detailSelect,
  });
  if (!row) throw notFound("Invoice");
  return toDetailDto(row, businessToday(), { publicView: true });
}

// ---------------------------------------------------------------------------
// List, stats, export
// ---------------------------------------------------------------------------

function buildWhere(companyId: string, query: ListInvoicesQuery, today: string) {
  const and: Prisma.InvoiceWhereInput[] = [{ companyId }, statusWhere(query.status, today)];

  if (query.customerId) and.push({ customerId: query.customerId });

  const range =
    query.period === "thisMonth"
      ? monthRange(today)
      : query.period === "lastMonth"
        ? monthRange(today, -1)
        : query.period === "thisYear"
          ? yearRange(today)
          : null;
  if (range) and.push({ issueDate: { gte: toDate(range.start), lte: toDate(range.end) } });

  if (query.q) {
    const nameMatch: Prisma.InvoiceWhereInput = { customerName: { contains: query.q, mode: "insensitive" } };
    // "#1044", "1044" or "INV-1044" also find invoice 1044.
    const number = query.q.match(/^[A-Za-z-]*#?(\d{1,9})$/)?.[1];
    and.push(number ? { OR: [{ number: Number(number) }, nameMatch] } : nameMatch);
  }

  return { AND: and } satisfies Prisma.InvoiceWhereInput;
}

const ORDER_BY: Record<ListInvoicesQuery["sort"], Prisma.InvoiceOrderByWithRelationInput[]> = {
  recent: [{ number: "desc" }],
  oldest: [{ number: "asc" }],
  amount: [{ total: "desc" }, { number: "desc" }],
  due: [{ dueDate: "asc" }, { number: "asc" }],
};

export async function listInvoices(companyId: string, query: ListInvoicesQuery) {
  const today = businessToday();
  const where = buildWhere(companyId, query, today);
  const count = (status: ListInvoicesQuery["status"]) =>
    prisma.invoice.count({ where: { companyId, ...statusWhere(status, today) } });

  const [rows, total, ...counts] = await prisma.$transaction([
    prisma.invoice.findMany({
      where,
      select: listSelect,
      orderBy: ORDER_BY[query.sort],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.invoice.count({ where }),
    // Tab counts: the whole company, regardless of the other filters.
    count("all"),
    count("draft"),
    count("sent"),
    count("partial"),
    count("paid"),
    count("overdue"),
    count("cancelled"),
  ]);
  const [all, draft, sent, partial, paid, overdue, cancelled] = counts;

  return {
    items: rows.map((row) => toListDto(row, today)),
    total,
    page: query.page,
    pageSize: query.pageSize,
    counts: { all, draft, sent, partial, paid, overdue, cancelled },
  };
}

export async function exportInvoices(companyId: string, query: ListInvoicesQuery) {
  const today = businessToday();
  const rows = await prisma.invoice.findMany({
    where: buildWhere(companyId, query, today),
    select: listSelect,
    orderBy: ORDER_BY[query.sort],
    take: EXPORT_LIMIT,
  });
  return rows.map((row) => toListDto(row, today));
}

/** The numbers on top of the invoices page. */
export async function invoiceStats(companyId: string) {
  const today = businessToday();
  const thisMonth = monthRange(today);
  const lastMonth = monthRange(today, -1);
  const collected = (range: { start: string; end: string }) =>
    prisma.invoicePayment.aggregate({
      // A cheque counts as collected only once it has cleared.
      where: { companyId, status: "cleared", date: { gte: toDate(range.start), lte: toDate(range.end) } },
      _sum: { amount: true },
    });

  const [open, overdue, drafts, collectedNow, collectedBefore] = await Promise.all([
    prisma.invoice.aggregate({
      where: { companyId, status: { in: OPEN } },
      _sum: { total: true, amountPaid: true, credited: true },
      _count: true,
    }),
    prisma.invoice.aggregate({
      where: { companyId, ...overdueWhere(today) },
      _sum: { total: true, amountPaid: true, credited: true },
      _count: true,
    }),
    prisma.invoice.aggregate({ where: { companyId, status: "draft" }, _sum: { total: true }, _count: true }),
    collected(thisMonth),
    collected(lastMonth),
  ]);

  const owed = (agg: { _sum: { total: Prisma.Decimal | null; amountPaid: Prisma.Decimal | null; credited: Prisma.Decimal | null } }) =>
    (agg._sum.total ?? ZERO).minus(agg._sum.amountPaid ?? ZERO).minus(agg._sum.credited ?? ZERO);
  const now = collectedNow._sum.amount ?? ZERO;
  const before = collectedBefore._sum.amount ?? ZERO;

  return {
    outstanding: moneyString(owed(open)),
    unpaidCount: open._count,
    overdue: moneyString(owed(overdue)),
    overdueCount: overdue._count,
    collectedThisMonth: moneyString(now),
    // null when there was nothing to compare with last month.
    collectedChangePct: before.isZero() ? null : now.minus(before).dividedBy(before).times(100).round().toNumber(),
    draftsCount: drafts._count,
    draftsValue: moneyString(drafts._sum.total ?? ZERO),
  };
}

/** Totals for a customer's page: invoices that count (not drafts, not cancelled). */
export async function customerInvoiceSummary(companyId: string, customerId: string) {
  const agg = await prisma.invoice.aggregate({
    where: { companyId, customerId, status: { notIn: ["draft", "cancelled"] } },
    _sum: { total: true, amountPaid: true },
    _count: true,
  });
  return {
    billableCount: agg._count,
    totalInvoiced: moneyString(agg._sum.total ?? ZERO),
    collected: moneyString(agg._sum.amountPaid ?? ZERO),
  };
}

// ---------------------------------------------------------------------------
// Create and send
// ---------------------------------------------------------------------------

const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";

async function actorName(userId: string) {
  return (await prisma.user.findUnique({ where: { id: userId }, select: { fullName: true } }))?.fullName ?? "";
}

/** Adds to (or takes from) what a customer owes, and counts as activity. */
export function moveCustomerBalance(db: Tx, customerId: string, delta: Prisma.Decimal) {
  return db.customer.update({
    where: { id: customerId },
    data: { balance: { increment: delta }, lastActivityAt: new Date() },
  });
}

/** Set when a recurring template makes the invoice: which template, for which scheduled date. */
export type InvoiceOrigin = { recurringId: string; runDate: string };

export async function createInvoice(actor: Actor, input: CreateInvoiceInput, origin?: InvoiceOrigin) {
  const customer = await prisma.customer.findFirst({
    where: { id: input.customerId, companyId: actor.companyId },
    select: { id: true, name: true, taxNumber: true, email: true, phone: true, city: true },
  });
  if (!customer) throw new AppError(400, "INVALID_CUSTOMER", "Choose a customer of this company", { field: "customerId" });

  const productIds = [...new Set(input.items.flatMap((i) => (i.productId ? [i.productId] : [])))];
  if (productIds.length > 0) {
    const found = await prisma.product.count({ where: { id: { in: productIds }, companyId: actor.companyId } });
    if (found !== productIds.length) throw new AppError(400, "INVALID_PRODUCT", "An item is not in this company's catalog");
  }

  // An issued invoice can't be dated in the future (a draft may be, until it is sent).
  if (input.send && input.issueDate > businessToday()) throw futureIssueDate(400);

  const name = await actorName(actor.id);

  try {
    const id = await prisma.$transaction(async (tx) => {
      // Taking the number: the update locks the company row until this transaction
      // ends, so two invoices created at the same moment never get the same number.
      const company = await tx.company.update({
        where: { id: actor.companyId },
        data: { invoiceNextNumber: { increment: 1 } },
        select: { invoiceNextNumber: true, invoicePrefix: true, vatEnabled: true, vatRate: true, booksClosedThrough: true },
      });
      // An issued invoice goes into the books on its date, which must be open (a draft doesn't, yet).
      if (input.send) checkBooksOpen(company.booksClosedThrough, [input.issueDate]);
      // The plan's invoices for the month (counted while the company row is held, so two at once
      // can't both take the last one). Recurring templates are a paid feature: their runs don't count.
      if (!origin) await checkInvoiceLimit(tx, actor.companyId);
      const vatRate = vatRateOf(company);
      const { amounts, subtotal, vat, total } = invoiceTotals(input.items, vatRate);
      const now = Date.now();
      const number = company.invoiceNextNumber - 1;

      const invoice = await tx.invoice.create({
        data: {
          number,
          numberPrefix: company.invoicePrefix,
          status: input.send ? "sent" : "draft",
          issueDate: toDate(input.issueDate),
          dueDate: toDate(addDays(input.issueDate, input.terms)),
          paymentTermsDays: input.terms,
          customerName: customer.name,
          customerTaxNumber: customer.taxNumber,
          customerEmail: customer.email,
          customerPhone: customer.phone,
          customerCity: customer.city,
          subtotal,
          vatRate,
          vat,
          total,
          notes: input.notes ?? null,
          publicToken: input.send ? generateToken() : null,
          sentAt: input.send ? new Date(now) : null,
          companyId: actor.companyId,
          customerId: customer.id,
          createdById: actor.id,
          recurringId: origin?.recurringId ?? null,
          recurringRunDate: origin ? toDate(origin.runDate) : null,
          lines: {
            create: input.items.map((item, position) => ({
              position,
              description: item.description,
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              amount: amounts[position]!,
              productId: item.productId ?? null,
            })),
          },
          events: {
            create: [
              { type: "created", values: { name }, userId: actor.id, createdAt: new Date(now) },
              ...(input.send
                ? [{ type: "sent" as const, values: {}, userId: actor.id, createdAt: new Date(now + 1) }]
                : []),
            ],
          },
        },
        select: { id: true },
      });

      // Made from an accepted quote: mark it converted, or fail and roll this invoice back.
      if (input.fromQuote !== undefined) {
        await markQuoteConverted(tx, actor, input.fromQuote, {
          id: invoice.id,
          number,
          displayNumber: `${company.invoicePrefix}${number}`,
          customerId: customer.id,
        });
      }

      // A draft owes nothing yet; a sent invoice adds its total to the customer's balance,
      // and its products leave the stock.
      await moveCustomerBalance(tx, customer.id, input.send ? total : ZERO);
      if (input.send) {
        await moveStock(tx, actor.companyId, input.items, -1, {
          kind: "sale",
          date: input.issueDate,
          userId: actor.id,
          invoiceId: invoice.id,
        });
      }
      await audit(
        tx,
        actor.companyId,
        {
          action: "create",
          event: origin ? "invoiceMadeRecurring" : input.send ? "invoiceIssued" : "invoiceDrafted",
          item: { type: "invoice", id: invoice.id, ref: `${company.invoicePrefix}${number}` },
          values: {
            number,
            amount: moneyString(total),
            customer: customer.name,
            fromQuote: input.fromQuote !== undefined ? true : undefined,
          },
        },
        // A recurring template's invoice is made by the system, whoever's name it is issued under.
        origin ? { id: null, name: null } : undefined,
      );
      return invoice.id;
    });
    return getInvoice(actor.companyId, { id });
  } catch (err) {
    // Only possible if the "next number" in the settings was set to a used one.
    if (isUniqueViolation(err)) {
      throw new AppError(409, "INVOICE_NUMBER_USED", "The next invoice number is already used; change it in the settings");
    }
    throw err;
  }
}

const futureIssueDate = (status: 400 | 409) =>
  new AppError(status, "FUTURE_ISSUE_DATE", "An invoice can't be issued with a date after today", { field: "issueDate" });

/** Issues a draft: it gets its public link and starts counting in the customer's balance. */
export async function sendInvoice(actor: Actor, ref: InvoiceRef) {
  await prisma.$transaction(async (tx) => {
    const closedThrough = await lockBooks(tx, actor.companyId);
    const row = await findRow(tx, actor.companyId, ref, {
      id: true,
      status: true,
      total: true,
      customerId: true,
      issueDate: true,
      number: true,
      numberPrefix: true,
      customerName: true,
    });
    if (row.status === "draft" && toIso(row.issueDate) > businessToday()) throw futureIssueDate(409);
    if (row.status === "draft") checkBooksOpen(closedThrough, [toIso(row.issueDate)]);
    // The status condition makes this safe if two people press "send" at once.
    const { count } = await tx.invoice.updateMany({
      where: { id: row.id, status: "draft" },
      data: { status: "sent", sentAt: new Date(), publicToken: generateToken() },
    });
    if (count === 0) throw new AppError(409, "INVOICE_NOT_DRAFT", "Only a draft can be sent");
    await tx.invoiceEvent.create({ data: { invoiceId: row.id, type: "sent", userId: actor.id } });
    await moveCustomerBalance(tx, row.customerId, row.total);
    await moveStock(tx, actor.companyId, await linesOf(tx, row.id), -1, {
      kind: "sale",
      date: toIso(row.issueDate),
      userId: actor.id,
      invoiceId: row.id,
    });
    await audit(tx, actor.companyId, {
      action: "send",
      event: "invoiceSent",
      item: { type: "invoice", id: row.id, ref: `${row.numberPrefix}${row.number}` },
      values: { number: row.number, amount: moneyString(row.total), customer: row.customerName },
    });
  });
  return getInvoice(actor.companyId, ref);
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

/** Receipt number as shown: PAY-0001. */
export const paymentNumber = (n: number) => `PAY-${String(n).padStart(4, "0")}`;

/**
 * Records a payment on an invoice and returns the new payment's id.
 * Also used by the payments page (POST /api/payments).
 */
export async function applyPayment(actor: PaymentActor, ref: InvoiceRef, input: RecordPaymentInput) {
  return prisma.$transaction((tx) => applyPaymentTx(tx, actor, ref, input));
}

/**
 * The same, inside a transaction the caller holds (accepting a customer's receipt
 * records the payment and closes the claim together). It locks the company row
 * first, like every other write that numbers things.
 */
export async function applyPaymentTx(tx: Tx, actor: PaymentActor, ref: InvoiceRef, input: RecordPaymentInput) {
  const amount = money(input.amount);
  const today = businessToday();
  // Receipt number, taken the same way as invoice numbers (the update locks the
  // company row first: same lock order as everywhere else, and the closing date
  // read here can't change before this payment is saved).
  const company = await tx.company.update({
    where: { id: actor.companyId },
    data: { paymentNextNumber: { increment: 1 } },
    select: { paymentNextNumber: true, booksClosedThrough: true },
  });
  const row = await findRow(tx, actor.companyId, ref, {
    id: true,
    status: true,
    issueDate: true,
    customerId: true,
    number: true,
    numberPrefix: true,
    customerName: true,
  });
  if (!OPEN.includes(row.status)) {
    throw new AppError(409, "INVOICE_NOT_PAYABLE", "Payments can only be recorded on a sent, unpaid invoice");
  }
  if (input.date > today) {
    throw new AppError(400, "PAYMENT_DATE_IN_FUTURE", "The payment date can't be in the future", { field: "date" });
  }
  if (input.date < toIso(row.issueDate)) {
    throw new AppError(400, "PAYMENT_BEFORE_ISSUE", "The payment date can't be before the invoice date", { field: "date" });
  }
  checkBooksOpen(company.booksClosedThrough, [input.date]);

  // One statement adds the payment only if it fits in what is still owed.
  // Two payments recorded at the same moment can't together pay more than the total.
  const updated = await tx.$executeRaw`
    UPDATE "invoices"
    SET "amountPaid" = "amountPaid" + ${amount}::numeric,
        "status" = (CASE WHEN "amountPaid" + ${amount}::numeric + "credited" = "total" THEN 'paid' ELSE 'partial' END)::"InvoiceStatus",
        "updatedAt" = now()
    WHERE "id" = ${row.id}
      AND "status" IN ('sent', 'partial')
      AND "amountPaid" + ${amount}::numeric + "credited" <= "total"`;
  if (updated === 0) {
    throw new AppError(400, "PAYMENT_EXCEEDS_BALANCE", "The payment is more than what is still owed", { field: "amount" });
  }

  // A cheque lowers what is owed straight away but only counts as collected once it clears.
  const pending = input.method === "cheque";

  const payment = await tx.invoicePayment.create({
    data: {
      number: company.paymentNextNumber - 1,
      invoiceId: row.id,
      companyId: actor.companyId,
      amount,
      date: toDate(input.date),
      method: input.method,
      status: pending ? "pending" : "cleared",
      clearedAt: pending ? null : new Date(),
      account: input.account ?? null,
      reference: input.reference ?? null,
      note: input.note ?? null,
      createdById: actor.id,
    },
    select: { id: true, number: true },
  });
  await tx.invoiceEvent.create({
    data: {
      invoiceId: row.id,
      type: "payment",
      values: { amount: moneyString(amount), payment: paymentNumber(payment.number) },
      userId: actor.id,
    },
  });
  await moveCustomerBalance(tx, row.customerId, amount.negated());
  await audit(tx, actor.companyId, {
    action: "payment",
    event: "paymentRecorded",
    item: { type: "invoice", id: row.id, ref: `${row.numberPrefix}${row.number}` },
    values: {
      number: row.number,
      amount: moneyString(amount),
      payment: paymentNumber(payment.number),
      method: input.method,
      customer: row.customerName,
    },
  });
  return payment.id;
}

// ---------------------------------------------------------------------------
// Cancel and remind
// ---------------------------------------------------------------------------

const notCancellable = () =>
  new AppError(
    409,
    "INVOICE_NOT_CANCELLABLE",
    "Only a draft or a sent invoice with no payments can be cancelled",
  );

/**
 * Cancels a draft, or a sent invoice nobody has paid anything on. An invoice
 * with payments needs a credit note instead (not built yet).
 */
export async function cancelInvoice(actor: Actor, ref: InvoiceRef) {
  await prisma.$transaction(async (tx) => {
    const closedThrough = await lockBooks(tx, actor.companyId);
    const row = await findRow(tx, actor.companyId, ref, {
      id: true,
      status: true,
      total: true,
      amountPaid: true,
      customerId: true,
      issueDate: true,
      number: true,
      numberPrefix: true,
      customerName: true,
    });
    if ((row.status !== "draft" && row.status !== "sent") || !row.amountPaid.isZero()) throw notCancellable();
    // Registered at the tax authority: cancelled there first.
    await assertNotAtEta(tx, { invoiceId: row.id });
    if (row.status === "sent") checkBooksOpen(closedThrough, [toIso(row.issueDate)]);

    // Same status and still nothing paid, checked in the update itself.
    const { count } = await tx.invoice.updateMany({
      where: { id: row.id, status: row.status, amountPaid: 0 },
      data: { status: "cancelled", cancelledAt: new Date() },
    });
    if (count === 0) throw notCancellable();

    await tx.invoiceEvent.create({ data: { invoiceId: row.id, type: "cancelled", userId: actor.id } });
    // A sent invoice was counted in the customer's balance (and took its products out of
    // stock); a draft never was.
    if (row.status === "sent") {
      await moveCustomerBalance(tx, row.customerId, row.total.negated());
      await reverseMovements(tx, actor.companyId, { invoiceId: row.id, kind: "sale" }, {
        kind: "saleCancelled",
        date: businessToday(),
        userId: actor.id,
      });
    }
    await audit(tx, actor.companyId, {
      action: "cancel",
      event: row.status === "draft" ? "draftCancelled" : "invoiceCancelled",
      item: { type: "invoice", id: row.id, ref: `${row.numberPrefix}${row.number}` },
      values: { number: row.number, amount: moneyString(row.total), customer: row.customerName },
    });
  });
  return getInvoice(actor.companyId, ref);
}

/** Cancels every invoice that can be cancelled; the rest are skipped. */
export async function bulkCancel(actor: Actor, ids: string[]) {
  let cancelled = 0;
  for (const id of new Set(ids)) {
    try {
      await cancelInvoice(actor, { id });
      cancelled += 1;
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
    }
  }
  return { cancelled, skipped: new Set(ids).size - cancelled };
}

// ---------------------------------------------------------------------------
// Emailing the customer
// ---------------------------------------------------------------------------

const mailSelect = {
  id: true,
  status: true,
  credited: true,
  number: true,
  numberPrefix: true,
  issueDate: true,
  dueDate: true,
  total: true,
  amountPaid: true,
  customerName: true,
  customerEmail: true,
  publicToken: true,
  customer: { select: { email: true } },
  company: { select: { currency: true } },
} satisfies Prisma.InvoiceSelect;

type MailRow = Prisma.InvoiceGetPayload<{ select: typeof mailSelect }>;

/** The invoice as the email shows it, with the link to its public page. */
function mailFacts(row: MailRow, locale: Locale) {
  return {
    number: `${row.numberPrefix}${row.number}`,
    customer: row.customerName,
    issueDate: toIso(row.issueDate),
    dueDate: toIso(row.dueDate),
    total: moneyString(row.total),
    remaining: moneyString(remainingOf(row)),
    currency: row.company.currency,
    paid: row.status === "paid",
    overdue: displayStatus(row, businessToday()).status === "overdue",
    url: customerPageUrl(locale, `i/${row.publicToken}`),
  };
}

/**
 * Emails an issued invoice (a link to its page) to the customer. Drafts have no
 * page yet and cancelled invoices aren't owed: neither can be emailed.
 */
export async function emailInvoice(actor: Actor, ref: InvoiceRef, input: EmailInvoiceInput) {
  const row = await findRow(prisma, actor.companyId, ref, mailSelect);
  if (!["sent", "partial", "paid"].includes(row.status) || !row.publicToken) {
    throw new AppError(409, "INVOICE_NOT_EMAILABLE", "Only an issued invoice that isn't cancelled can be emailed");
  }
  const sender = await customerMailSender(actor);
  const to = recipientOf(input.to, row.customer.email, row.customerEmail);
  await sendMail(invoiceEmail(input.locale, to, sender, mailFacts(row, input.locale), input.message));

  await prisma.$transaction(async (tx) => {
    await tx.invoiceEvent.create({ data: { invoiceId: row.id, type: "emailed", values: { to }, userId: actor.id } });
    await audit(tx, actor.companyId, {
      action: "send",
      event: "invoiceEmailed",
      item: { type: "invoice", id: row.id, ref: `${row.numberPrefix}${row.number}` },
      values: { number: row.number, to, customer: row.customerName },
    });
  });
  return getInvoice(actor.companyId, ref);
}

/**
 * An issued invoice sent to the customer by WhatsApp: the app opens WhatsApp with the
 * message and the invoice's link, and this records it. In the history it is an "emailed"
 * event with its channel (like a reminder's), so the automatic reminders wait after it
 * as they do after an email.
 */
export async function recordWhatsAppSend(actor: Actor, ref: InvoiceRef, input: WhatsAppSendInput) {
  const row = await findRow(prisma, actor.companyId, ref, {
    id: true,
    status: true,
    number: true,
    numberPrefix: true,
    customerName: true,
    publicToken: true,
  });
  if (!["sent", "partial", "paid"].includes(row.status) || !row.publicToken) {
    throw new AppError(409, "INVOICE_NOT_EMAILABLE", "Only an issued invoice that isn't cancelled can be sent");
  }
  const to = input.recipient || undefined;
  await prisma.$transaction(async (tx) => {
    await tx.invoiceEvent.create({
      data: { invoiceId: row.id, type: "emailed", values: { channel: "whatsapp", ...(to ? { to } : {}) }, userId: actor.id },
    });
    await audit(tx, actor.companyId, {
      action: "send",
      event: "invoiceWhatsApp",
      item: { type: "invoice", id: row.id, ref: `${row.numberPrefix}${row.number}` },
      values: { number: row.number, channel: "whatsapp", customer: row.customerName, ...(to ? { to } : {}) },
    });
  });
  return getInvoice(actor.companyId, ref);
}

/**
 * A payment reminder. By email it is sent from here (the user's words, the
 * invoice and its link); by WhatsApp the app opens WhatsApp and this records it.
 */
export async function recordReminder(actor: Actor, ref: InvoiceRef, input: ReminderInput) {
  const row = await findRow(prisma, actor.companyId, ref, mailSelect);
  if (!OPEN.includes(row.status)) {
    throw new AppError(409, "INVOICE_NOT_REMINDABLE", "Reminders are only for sent invoices that aren't fully paid");
  }
  let to: string | undefined;
  if (input.channel === "email") {
    const sender = await customerMailSender(actor);
    to = recipientOf(input.to, row.customer.email, row.customerEmail);
    await sendMail(reminderEmail(input.locale, to, sender, mailFacts(row, input.locale), input.message));
  }
  await prisma.$transaction(async (tx) => {
    await tx.invoiceEvent.create({
      data: {
        invoiceId: row.id,
        type: "reminderSent",
        values: { channel: input.channel, ...(to ? { to } : {}) },
        userId: actor.id,
      },
    });
    await audit(tx, actor.companyId, {
      action: "send",
      event: "reminderSent",
      item: { type: "invoice", id: row.id, ref: `${row.numberPrefix}${row.number}` },
      values: { number: row.number, channel: input.channel, customer: row.customerName, ...(to ? { to } : {}) },
    });
  });
  return getInvoice(actor.companyId, ref);
}

/** No more emails than this from one "remind the selected customers". */
export const MAX_BULK_REMINDERS = 100;

/**
 * Reminds the chosen customers of what they still owe: the plain reminder email, once for
 * each of their issued, unpaid invoices. An invoice is skipped when the customer has no
 * email, or when it was emailed or reminded in the last 3 days (like automatic reminders).
 */
export async function remindCustomers(actor: Actor, customerIds: string[], locale: Locale) {
  const sender = await customerMailSender(actor);
  const quietSince = new Date(Date.now() - 3 * 86_400_000);
  const rows = await prisma.invoice.findMany({
    where: { companyId: actor.companyId, customerId: { in: customerIds }, status: { in: OPEN } },
    orderBy: { dueDate: "asc" },
    select: {
      ...mailSelect,
      customerId: true,
      events: { where: { type: { in: ["emailed", "reminderSent"] }, createdAt: { gte: quietSince } }, select: { id: true }, take: 1 },
    },
  });

  const result = { sent: 0, noEmail: 0, recent: 0, overLimit: 0, customers: new Set<string>() };
  for (const row of rows) {
    const to = row.customer.email ?? row.customerEmail;
    if (!row.publicToken || remainingOf(row).lte(0)) continue;
    if (!to) {
      result.noEmail++;
      continue;
    }
    if (row.events.length > 0) {
      result.recent++;
      continue;
    }
    if (result.sent >= MAX_BULK_REMINDERS) {
      result.overLimit++;
      continue;
    }
    await sendMail(reminderEmail(locale, to, sender, mailFacts(row, locale)));
    await prisma.$transaction(async (tx) => {
      await tx.invoiceEvent.create({ data: { invoiceId: row.id, type: "reminderSent", values: { channel: "email", to }, userId: actor.id } });
      await audit(tx, actor.companyId, {
        action: "send",
        event: "reminderSent",
        item: { type: "invoice", id: row.id, ref: `${row.numberPrefix}${row.number}` },
        values: { number: row.number, channel: "email", customer: row.customerName, to },
      });
    });
    result.sent++;
    result.customers.add(row.customerId);
  }
  const { customers, ...counts } = result;
  return { ...counts, customersReminded: customers.size };
}

/**
 * An automatic payment reminder (the company turned them on): the same email as a plain
 * manual one, in the history and the log as sent by the system. False when there's no
 * one to send it to or nothing left to remind about.
 */
export async function sendAutoReminder(
  companyId: string,
  invoiceId: string,
  from: { company: string; replyTo: string },
  locale: Locale = "ar",
) {
  const row = await prisma.invoice.findFirst({ where: { id: invoiceId, companyId }, select: mailSelect });
  const to = row?.customer.email ?? row?.customerEmail;
  if (!row || !to || !row.publicToken || !OPEN.includes(row.status) || remainingOf(row).lte(0)) return false;

  await sendMail(reminderEmail(locale, to, from, mailFacts(row, locale)));
  await prisma.$transaction(async (tx) => {
    await tx.invoiceEvent.create({
      data: { invoiceId: row.id, type: "reminderSent", values: { channel: "email", to, auto: true }, userId: null },
    });
    await audit(
      tx,
      companyId,
      {
        action: "send",
        event: "reminderSent",
        item: { type: "invoice", id: row.id, ref: `${row.numberPrefix}${row.number}` },
        values: { number: row.number, channel: "email", customer: row.customerName, to, auto: true },
      },
      { id: null, name: null },
    );
  });
  return true;
}

export { Decimal };

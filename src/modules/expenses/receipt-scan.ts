// Reading a receipt from a photo: a model that takes images (Groq's free vision model by
// default, or one on the company's own server) returns what's printed on it as JSON; we
// check it and hand back suggestions for the expense form. Nothing is saved but the line in
// the activity log (which is also the daily count: each plan has a share of the free quota).
//
// The model is told never to work numbers out; every value is checked here again (numbers in
// Arabic digits too, VAT below the total, no date ahead of today), and anything doubtful is
// left out rather than guessed: the person checks the form before saving it.
import { z } from "zod";
import { config } from "../../config.js";
import { businessToday, isIsoDate } from "../../lib/dates.js";
import { AppError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { prisma } from "../../lib/prisma.js";
import { audit } from "../audit/audit.service.js";
import { currentPlan } from "../billing/plans.js";
import { expenseCategories } from "./expenses.schemas.js";

type Actor = { id: string; companyId: string };
type Provider = { name: string; baseUrl: string; apiKey: string | undefined; model: string };

let providersOverride: Provider[] | null = null;
/** Tests point receipt reading at a local fake provider. */
export function setVisionProvidersForTests(list: Provider[] | null) {
  providersOverride = list;
}

function visionProviders(): Provider[] {
  if (providersOverride) return providersOverride;
  const list: Provider[] = [];
  if (config.LLM_BASE_URL && config.LLM_VISION_MODEL) {
    list.push({ name: "custom", baseUrl: config.LLM_BASE_URL, apiKey: config.LLM_API_KEY, model: config.LLM_VISION_MODEL });
  }
  if (config.GROQ_API_KEY) {
    for (const model of config.GROQ_VISION_MODEL) {
      list.push({ name: `groq:${model}`, baseUrl: "https://api.groq.com/openai/v1", apiKey: config.GROQ_API_KEY, model });
    }
  }
  return list;
}

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
/** The browser shrinks photos before sending; this is a ceiling, well under the providers' limits. */
const MAX_BYTES = 4 * 1024 * 1024;

const PROMPT = `You read photos of receipts, bills and invoices (Arabic or English, mostly from Egypt) for an accounting app.
Reply with ONLY one JSON object, no other text, with exactly these keys:
{"vendor": string|null, "date": "YYYY-MM-DD"|null, "total": string|null, "vat": string|null, "currency": string|null, "description": string|null, "category": string|null}
- vendor: the shop or company that issued it, as printed.
- date: the date printed on it, as YYYY-MM-DD (day/month order as used in Egypt).
- total: the final amount paid, VAT included (the grand total), copied exactly as printed: the same digits, separators and decimals (e.g. "١٬١٤٠٫٠٠" or "1,140.00").
- vat: the VAT amount (ضريبة القيمة المضافة / VAT / ض.ق.م) only if it is printed as an amount, copied exactly as printed; otherwise null.
- currency: ISO code (EGP for ج.م / جنيه / LE), or null if not shown.
- description: 2 to 6 words in Arabic saying what was bought.
- category: one of ${expenseCategories.join(", ")} (purchases = goods or supplies, utilities = electricity, water, internet, phone, software = apps and subscriptions), or null.
Never calculate, estimate or guess a value: if it isn't clearly printed, use null.`;

/**
 * An amount as copied from a receipt → a number, or null. Arabic digits too; ٫ is the
 * decimal point and ٬ separates thousands. With "." and ",", the last one is the decimal
 * point when one or two digits follow it (140,00 / 1.140,00 / 1,140.00: models write the
 * Arabic ٫ as a comma), otherwise they separate thousands (1,140 / 1.140): pounds have
 * two decimals.
 */
function amountOf(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? Math.round(value * 100) / 100 : null;
  if (typeof value !== "string") return null;
  const s = value
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[^\d.,٫]/g, "")
    .replace(/[.,٫]+$/, "");
  if (!/\d/.test(s)) return null;
  const arabic = s.lastIndexOf("٫");
  const latin = /[.,](\d{1,2})$/.exec(s);
  let whole = s;
  let fraction = "";
  if (arabic >= 0) {
    whole = s.slice(0, arabic);
    fraction = s.slice(arabic + 1);
  } else if (latin) {
    whole = s.slice(0, latin.index);
    fraction = latin[1]!;
  }
  whole = whole.replace(/[.,٫]/g, "");
  if (!/^\d*$/.test(fraction)) return null;
  const n = Number(`${whole || "0"}.${fraction || "0"}`);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

const text = (value: unknown, max: number) => (typeof value === "string" && value.trim() ? value.trim().replace(/\s+/g, " ").slice(0, max) : null);

const replySchema = z.object({}).passthrough();

/** What the photo says, checked: only values that hold up. */
export function suggestionFrom(raw: unknown) {
  const r = (replySchema.safeParse(raw).success ? raw : {}) as Record<string, unknown>;
  const total = amountOf(r.total);
  let vat = amountOf(r.vat);
  if (vat !== null && (total === null || vat >= total)) vat = null;
  const date = typeof r.date === "string" && isIsoDate(r.date) && r.date <= businessToday() ? r.date : null;
  const category = typeof r.category === "string" && (expenseCategories as readonly string[]).includes(r.category) ? r.category : null;
  const currency = typeof r.currency === "string" && /^[A-Za-z]{3}$/.test(r.currency.trim()) ? r.currency.trim().toUpperCase() : null;
  const vendor = text(r.vendor, 120);
  const description = text(r.description, 80);
  return {
    title: description ?? vendor,
    vendor,
    amount: total === null ? null : total.toFixed(2),
    vat: vat === null ? null : vat.toFixed(2),
    date,
    category,
    currency,
  };
}
export type ReceiptSuggestion = ReturnType<typeof suggestionFrom>;

/** The JSON object in a model's reply (some wrap it in a code fence or add a sentence). */
function jsonIn(content: string): unknown {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(content.slice(start, end + 1));
  } catch {
    return null;
  }
}

class ProviderFailure extends Error {
  constructor(public readonly kind: "limit" | "auth" | "down", message: string) {
    super(message);
  }
}

async function ask(provider: Provider, dataUrl: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const res = await fetch(`${provider.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}) },
      body: JSON.stringify({
        model: provider.model,
        temperature: 0,
        max_completion_tokens: 600,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: PROMPT },
          {
            role: "user",
            content: [
              { type: "text", text: "Read this receipt." },
              { type: "image_url", image_url: { url: dataUrl } },
            ],
          },
        ],
      }),
    });
    if (res.status === 429) throw new ProviderFailure("limit", `${provider.name}: 429`);
    if (res.status === 401 || res.status === 403) throw new ProviderFailure("auth", `${provider.name}: ${res.status}`);
    if (!res.ok) throw new ProviderFailure("down", `${provider.name}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const body = (await res.json()) as { choices?: { message?: { content?: string | null } }[] };
    const parsed = jsonIn(body.choices?.[0]?.message?.content ?? "");
    if (!parsed) throw new ProviderFailure("down", `${provider.name}: no JSON in the reply`);
    return parsed;
  } catch (err) {
    if (err instanceof ProviderFailure) throw err;
    throw new ProviderFailure("down", `${provider.name}: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Receipts read today (Cairo) by the company: its activity log lines. */
async function scansToday(companyId: string) {
  const [row] = await prisma.$queryRaw<{ count: number }[]>`
    SELECT COUNT(*)::int AS count FROM "audit_events"
    WHERE "companyId" = ${companyId} AND "event" = 'receiptScanned'
      AND ("createdAt" AT TIME ZONE 'Africa/Cairo')::date = ${businessToday()}::date`;
  return row?.count ?? 0;
}

/** What today's share is, and how much of it is used (for the form to say). */
export async function scanQuota(companyId: string) {
  const plan = await currentPlan(prisma, companyId);
  return { available: visionProviders().length > 0, used: await scansToday(companyId), limit: plan.receiptScansPerDay };
}

export async function scanReceipt(actor: Actor, body: Buffer, contentType: string) {
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  if (!IMAGE_TYPES.has(type)) {
    throw new AppError(415, "RECEIPT_SCAN_IMAGE_ONLY", "Send a photo of the receipt (JPEG, PNG or WebP)");
  }
  if (!body.length) throw new AppError(400, "VALIDATION_ERROR", "The photo is empty");
  if (body.length > MAX_BYTES) throw new AppError(413, "FILE_TOO_LARGE", "The photo is too large", { maxBytes: MAX_BYTES });

  const providers = visionProviders();
  if (providers.length === 0) throw new AppError(503, "RECEIPT_SCAN_OFF", "Reading receipts isn't set up on this server");
  const quota = await scanQuota(actor.companyId);
  if (quota.used >= quota.limit) {
    throw new AppError(429, "RECEIPT_SCAN_LIMIT", "Today's receipt reading is used up", { limit: quota.limit });
  }

  const dataUrl = `data:${type};base64,${body.toString("base64")}`;
  const failures: ProviderFailure[] = [];
  let raw: unknown = null;
  for (const provider of providers) {
    try {
      raw = await ask(provider, dataUrl);
      break;
    } catch (err) {
      failures.push(err as ProviderFailure);
      logger.warn({ err: (err as Error).message }, "receipt scan: provider failed");
    }
  }
  if (raw === null) {
    const limit = failures.length > 0 && failures.every((f) => f.kind === "limit");
    throw new AppError(503, "RECEIPT_SCAN_UNAVAILABLE", "The receipt couldn't be read now", { reason: limit ? "limit" : "down" });
  }

  const suggestion = suggestionFrom(raw);
  await audit(prisma, actor.companyId, {
    action: "create",
    event: "receiptScanned",
    item: { type: "expense", ref: suggestion.vendor ?? suggestion.title ?? null },
    values: { amount: suggestion.amount ?? undefined, vendor: suggestion.vendor ?? undefined },
  });
  return { suggestion, quota: { used: quota.used + 1, limit: quota.limit } };
}

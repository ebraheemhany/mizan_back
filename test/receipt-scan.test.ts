// Reading a receipt photo: against fake OpenAI-compatible vision providers.
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addDays, businessToday } from "../src/lib/dates.js";
import { setVisionProvidersForTests, suggestionFrom } from "../src/modules/expenses/receipt-scan.js";
import { api, auth, ownerSession, prisma, resetDatabase, teamMember } from "./helpers.js";

// Each fake provider answers with what `replies[name]` says: a status, or the model's text.
const replies: Record<string, { status?: number; content?: string }> = {};
const seen: { name: string; body: any }[] = [];
let server: http.Server;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: "10mb" }));
  app.post("/:name/chat/completions", (req, res) => {
    const name = String(req.params.name);
    seen.push({ name, body: req.body });
    const reply = replies[name] ?? { status: 500 };
    if (reply.status) return res.status(reply.status).json({ error: { message: "fake" } });
    res.json({ choices: [{ message: { role: "assistant", content: reply.content } }] });
  });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  setVisionProvidersForTests(null);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.$disconnect();
});
beforeEach(async () => {
  await resetDatabase();
  for (const k of Object.keys(replies)) delete replies[k];
  seen.length = 0;
  setVisionProvidersForTests([
    { name: "first", baseUrl: `${base}/first`, apiKey: "k1", model: "vision-a" },
    { name: "second", baseUrl: `${base}/second`, apiKey: "k2", model: "vision-b" },
  ]);
});

// A tiny valid-looking JPEG body (the fake doesn't look at it).
const PHOTO = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);
const scan = (token: string, body: Buffer = PHOTO, type = "image/jpeg") =>
  api().post("/api/expenses/scan").set(auth(token)).set("Content-Type", type).send(body);
const today = () => businessToday();

describe("reading a receipt photo", () => {
  it("returns what's printed, checked (Arabic digits, currency), and logs it; the image goes as a data URL in JSON mode", async () => {
    const { token } = await ownerSession({ plan: "free" });
    replies.first = {
      content: JSON.stringify({
        vendor: "مكتبة النور",
        date: today(),
        total: "١٬١٤٠٫٠٠",
        vat: 140,
        currency: "egp",
        description: "أدوات مكتبية",
        category: "purchases",
      }),
    };
    const res = await scan(token);
    expect(res.status).toBe(200);
    expect(res.body.suggestion).toEqual({
      title: "أدوات مكتبية",
      vendor: "مكتبة النور",
      amount: "1140.00",
      vat: "140.00",
      date: today(),
      category: "purchases",
      currency: "EGP",
    });
    expect(res.body.quota).toEqual({ used: 1, limit: 5 });

    const sent = seen[0]!.body;
    expect(sent).toMatchObject({ model: "vision-a", temperature: 0, response_format: { type: "json_object" } });
    expect(sent.messages[1].content[1].image_url.url).toBe(`data:image/jpeg;base64,${PHOTO.toString("base64")}`);
    const log = await prisma.auditEvent.findFirstOrThrow({ where: { event: "receiptScanned" } });
    expect(log.itemRef).toBe("مكتبة النور");
    expect((await api().get("/api/expenses/scan").set(auth(token))).body.quota).toEqual({ available: true, used: 1, limit: 5 });
    // Nothing else was saved.
    expect(await prisma.expense.count()).toBe(0);
  });

  it("leaves out what doesn't hold up: VAT not below the total, a date ahead, an unknown category, junk; JSON inside other text", async () => {
    const { token } = await ownerSession();
    replies.first = {
      content: `Here it is:\n\`\`\`json\n${JSON.stringify({ vendor: "  ", date: addDays(today(), 3), total: "abc", vat: 50, category: "food", currency: "pounds" })}\n\`\`\``,
    };
    const res = await scan(token);
    expect(res.status).toBe(200);
    expect(res.body.suggestion).toEqual({ title: null, vendor: null, amount: null, vat: null, date: null, category: null, currency: null });
  });

  it("reads amounts the way receipts and models write them (the Arabic decimal point copied as a comma)", () => {
    const amount = (total: unknown) => suggestionFrom({ total }).amount;
    expect(amount("١٬١٤٠٫٠٠")).toBe("1140.00");
    expect(amount("140,00")).toBe("140.00");
    expect(amount("1,140,00")).toBe("1140.00");
    expect(amount("1.140,00")).toBe("1140.00");
    expect(amount("1,140.00 ج.م")).toBe("1140.00");
    expect(amount("EGP 12,345.5")).toBe("12345.50");
    expect(amount("1,140")).toBe("1140.00");
    expect(amount("1.140")).toBe("1140.00");
    expect(amount("٩٩٫٥")).toBe("99.50");
    expect(amount(1140)).toBe("1140.00");
    expect(amount("0,00")).toBeNull();
    expect(amount("ج.م")).toBeNull();
    // Both copied with the comma: VAT stays below the total.
    expect(suggestionFrom({ total: "1,140,00", vat: "140,00" })).toMatchObject({ amount: "1140.00", vat: "140.00" });
  });

  it("the next model when one is out of quota; 'limit' when all are, 'down' otherwise", async () => {
    const { token } = await ownerSession();
    replies.first = { status: 429 };
    replies.second = { content: JSON.stringify({ total: 99.5 }) };
    expect((await scan(token)).body.suggestion.amount).toBe("99.50");
    expect(seen.map((s) => s.name)).toEqual(["first", "second"]);

    replies.second = { status: 429 };
    const limited = await scan(token);
    expect(limited.status).toBe(503);
    expect(limited.body.error).toMatchObject({ code: "RECEIPT_SCAN_UNAVAILABLE", details: { reason: "limit" } });
    replies.second = { status: 500 };
    expect((await scan(token)).body.error.details.reason).toBe("down");
  });

  it("photos only, not empty or too large; a daily share per plan; off without a provider; the expenses roles only", async () => {
    const { token } = await ownerSession({ plan: "free" });
    expect((await scan(token, PHOTO, "application/pdf")).body.error.code).toBe("RECEIPT_SCAN_IMAGE_ONLY");
    expect((await scan(token, Buffer.alloc(5 * 1024 * 1024 + 10, 1))).status).toBe(413);

    replies.first = { content: JSON.stringify({ total: 10 }) };
    for (let i = 0; i < 5; i++) expect((await scan(token)).status).toBe(200);
    const over = await scan(token);
    expect(over.status).toBe(429);
    expect(over.body.error).toMatchObject({ code: "RECEIPT_SCAN_LIMIT", details: { limit: 5 } });

    setVisionProvidersForTests([]);
    expect((await scan(token)).body.error.code).toBe("RECEIPT_SCAN_OFF");

    const sales = await teamMember(token, "sales");
    expect((await scan(sales.token)).status).toBe(403);
  });
});

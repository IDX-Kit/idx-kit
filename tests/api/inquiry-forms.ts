import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { InquiryInput } from "@idx-kit/client";
import { registerSecret } from "../logs.ts";
import { valid } from "./contract.ts";
import { type startEmailStub, waitForEmailLog } from "./email-stub.ts";
import { postInquiry } from "./inquiry-request.ts";

export async function checkInquiryForms(
  db: pg.Client,
  engine: { logs: () => string },
  stub: Awaited<ReturnType<typeof startEmailStub>>,
  secret: string,
) {
  const name = "Synthetic Form\r\nContact Name";
  const phone = "  +1 (202)\n555-0100   ext. 5  ";
  const email = "sales&leasing@example.invalid";
  const punycodeEmail = "buyer@example.xn--p1ai";
  const message = "Synthetic request for a showing.";
  [name, phone, email, punycodeEmail, message].forEach(registerSecret);
  const property = {
    listingId: "lst_demo_0001",
    context: { pagePath: "/properties/lst_demo_0001" },
  };
  const legacy = { ...property, visitor: { name, email }, message };
  const cases: InquiryInput[] = [
    { ...property, visitor: { name, phone }, message },
    { ...property, visitor: { name, email: punycodeEmail } },
    {
      form: "contact",
      visitor: { name, email, phone },
      context: { pagePath: "/contact" },
    },
    legacy,
  ];
  const keys: string[] = [];
  try {
    for (const body of cases) {
      const savedEmail =
        "email" in body.visitor ? body.visitor.email : undefined;
      const savedPhone =
        "phone" in body.visitor ? body.visitor.phone : undefined;
      const key = `"${randomUUID()}"`;
      keys.push(key);
      const sent = stub.sent.length;
      if (!body.listingId) await db.query("BEGIN");
      try {
        if (!body.listingId)
          await db.query("LOCK TABLE idx.listings IN ACCESS EXCLUSIVE MODE");
        // A listing read under the lock takes the two-second statement timeout.
        const { response, content } = await postInquiry(
          secret,
          key,
          body,
          201,
          {
            signal: body.listingId ? undefined : AbortSignal.timeout(1750),
          },
        );
        valid("/components/schemas/InquiryInput", body);
        const { rows } = await db.query(
          "SELECT form, listing_id, visitor_name, visitor_email, visitor_phone, message FROM idx.inquiries WHERE id=$1",
          [content.data.id],
        );
        assert.deepEqual(rows, [
          {
            form: body.form ?? null,
            listing_id: body.listingId ?? null,
            visitor_name: name,
            visitor_email: savedEmail ?? null,
            visitor_phone: savedPhone ?? null,
            message: body.message ?? null,
          },
        ]);
        const log = await waitForEmailLog(
          engine,
          response.headers.get("Request-Id"),
        );
        assert.equal(log.outcome, "success");
        await stub.waitForSends(sent + 1);
        const sentBody = stub.sent[sent].body;
        assert.equal(Object.hasOwn(sentBody, "reply_to"), Boolean(savedEmail));
        assert.equal(sentBody.reply_to, savedEmail);
        const lines = String(sentBody.text).split("\n");
        assert.ok(lines.includes("Name: Synthetic Form Contact Name"));
        assert.ok(lines.includes(`Page path: ${body.context.pagePath}`));
        assert.equal(
          lines.some((line) => line.startsWith("Listing ")),
          Boolean(body.listingId),
        );
        assert.equal(
          lines.includes(`Email: ${savedEmail}`),
          Boolean(savedEmail),
        );
        assert.equal(
          lines.includes("Phone: +1 (202) 555-0100 ext. 5"),
          Boolean(savedPhone),
        );
        assert.equal(
          lines.includes("Call the visitor using the phone number above."),
          !savedEmail,
        );
        assert.ok(lines.includes(body.message ?? "No message provided."));
        if (body.form) {
          assert.equal(sentBody.subject, `New inquiry from ${body.form}`);
          assert.ok(lines.includes(`Form: ${body.form}`));
        }
        if (body === legacy) {
          const replay = await postInquiry(secret, key, body, 201);
          assert.deepEqual(replay.content, content);
          assert.equal(
            replay.response.headers.get("Location"),
            response.headers.get("Location"),
          );
          await stub.waitForSends(sent + 1);
        }
      } finally {
        if (!body.listingId) await db.query("ROLLBACK");
      }
    }
    const sent = stub.sent.length;
    for (const [visitor, pointer, detail] of [
      [{ name }, "/visitor", "Enter an email address or phone number."],
      [
        { name, phone: " \r\n\t " },
        "/visitor/phone",
        "Use a valid value for this field.",
      ],
      [
        { name, email: "buyer@-sales.example.com" },
        "/visitor/email",
        "Use a valid value for this field.",
      ],
      [
        { name, email: "buyer@example" },
        "/visitor/email",
        "Enter an email address with a domain ending.",
      ],
    ] as const) {
      const key = `"${randomUUID()}"`;
      keys.push(key);
      const body = { ...property, visitor };
      assert.throws(() => valid("/components/schemas/InquiryInput", body));
      const { content } = await postInquiry(secret, key, body, 422);
      assert.equal(content.code, "invalid_input");
      assert.deepEqual(content.errors, [{ pointer, detail }]);
      const rejected = await db.query(
        "SELECT id FROM idx.inquiries WHERE idempotency_key=$1",
        [key],
      );
      assert.equal(rejected.rowCount, 0);
    }
    await stub.waitForSends(sent);
  } finally {
    await db.query("DELETE FROM idx.inquiries WHERE idempotency_key=ANY($1)", [
      keys,
    ]);
  }
}

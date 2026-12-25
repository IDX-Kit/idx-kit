import { ApiError } from "@idx-kit/client";
import { z } from "astro/zod";
import { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import {
  engineClient,
  isOpaqueId,
  logFailure,
  PageFailure,
  searchProblem,
} from "./engine.ts";
import { writeLog } from "./log.ts";

export const inquiryFields = ["name", "email", "phone", "message"] as const;
const propertyForm = "property";
const contactRequired = "Enter an email address or phone number.";
const limitInquiry = bodyLimit({ maxSize: 16 * 1024 });
const validationIssues = z.array(
  z.object({
    detail: z.string(),
    pointer: z.string().optional(),
    parameter: z.string().optional(),
    header: z.string().optional(),
  }),
);
type InquiryField = (typeof inquiryFields)[number];
export function emptyInquiry() {
  return {
    key: crypto.randomUUID() as string,
    formName: propertyForm as typeof propertyForm | null,
    values: { name: "", email: "", phone: "", message: "" },
    errors: {} as Partial<Record<InquiryField, string>>,
    message: "",
    retry: false,
    unavailable: false,
    missing: false,
    retryAfter: null as string | null,
  };
}
export type InquiryForm = ReturnType<typeof emptyInquiry>;

export function inquiryFailure(
  error: unknown,
  form: InquiryForm,
  retryAfter: string | null,
  isReceiptLookup = false,
) {
  const cause = error instanceof PageFailure ? error.cause : error;
  let status = cause instanceof ApiError ? cause.status : 503;
  if (error instanceof PageFailure && error.status === 404) status = 404;
  const problem = searchProblem(error);
  if (status === 422 && problem.code === "idempotency_mismatch") {
    form.key = crypto.randomUUID();
    form.message = "Your message has changed. Please send it again.";
  } else if (status === 400 || status === 422) {
    const issues = validationIssues.safeParse(problem.errors);
    for (const issue of issues.data ?? []) {
      if (issue.pointer === "/visitor") form.message = contactRequired;
      const field = inquiryFields.find(
        (name) =>
          issue.pointer ===
          (name === "message" ? "/message" : `/visitor/${name}`),
      );
      if (field) form.errors[field] = "Check this field.";
    }
    // Malformed errors and unrecognized fields still need a safe prompt.
    if (!form.message && !Object.keys(form.errors).length)
      form.message = "Check this field.";
  } else if (status === 401 || status === 403) {
    form.message = "This form isn't available right now.";
    form.unavailable = true;
  } else if (status === 404 && isReceiptLookup) {
    form.message = "Inquiry receipt not found.";
    form.missing = true;
  } else if (status === 409 || status === 429) {
    form.message = "Please wait, then retry.";
    form.retry = true;
    // Only a valid HTTP Retry-After value is visitor guidance, never raw details.
    if (
      retryAfter !== null &&
      (/^\d{1,10}$/.test(retryAfter) ||
        /^\w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retryAfter))
    )
      form.retryAfter = retryAfter;
  } else {
    form.message = "We can't confirm this was received.";
    form.retry = true;
  }
  return status;
}

export async function sendInquiry(request: Request, listingId: string) {
  const form = emptyInquiry();
  let engine: ReturnType<typeof engineClient> | undefined;
  try {
    // Astro's checkOrigin protects form content types before this page runs.
    // Run Hono's body limit directly because Astro handles this route.
    const context = new Context(request);
    await limitInquiry(context, async () => {});
    const body = await context.req.raw.formData();
    for (const field of inquiryFields) {
      const value = body.get(field);
      form.values[field] = typeof value === "string" ? value : "";
    }
    // Form encoding sends CRLF, while the textarea counts each newline as LF.
    form.values.message = form.values.message.replace(/\r\n?/g, "\n");
    const key = body.get("idempotencyKey");
    form.key = typeof key === "string" ? key : "";
    form.formName = body.get("form") === propertyForm ? propertyForm : null;
    if (body.get("website")) {
      writeLog({
        event: "demo_inquiry_rejected",
        errorType: "Honeypot",
        upstreamStatus: null,
        requestId: null,
      });
      form.message = "This form isn't available right now.";
      form.unavailable = true;
      return { form, status: 403 };
    }
    const { name, email, phone, message } = form.values;
    const contact = email.trim()
      ? { email, ...(phone.trim() ? { phone } : {}) }
      : phone.trim()
        ? { phone }
        : null;
    if (!contact) {
      form.message = contactRequired;
      return { form, status: 422 };
    }
    // Previous forms could save a message made entirely of whitespace.
    const hasMessage = form.formName ? message.trim() !== "" : message !== "";
    engine = engineClient();
    const receipt = await engine.createInquiry(
      {
        listingId,
        ...(form.formName ? { form: form.formName } : {}),
        visitor: { name, ...contact },
        ...(hasMessage ? { message } : {}),
        context: { pagePath: `/properties/${listingId}` },
      },
      form.key,
    );
    const data = receipt?.data;
    if (data && isOpaqueId(data.id)) return { receipt: data };
    throw new PageFailure(503, "missing_inquiry_receipt");
  } catch (error) {
    if (error instanceof HTTPException && error.status === 413) {
      form.message = "This inquiry is too large.";
      return { form, status: 413 };
    }
    logFailure(error, engine?.context());
    const status = inquiryFailure(
      error,
      form,
      engine?.context().retryAfter ?? null,
    );
    return { form, status };
  }
}

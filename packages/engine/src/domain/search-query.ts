import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { z } from "zod";
import { isValidListingText } from "./normalize.ts";
import { numberText, parseResoJson } from "./reso-json.ts";
import { HttpProblem } from "../http/problem.ts";

export const SEARCH_TERMS_MAX_BYTES = 2048;
// Allow long decimal positions while keeping cursor parsing bounded.
export const CURSOR_MAX_BYTES = 4096;

const decimal = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;
const amount = (value: string) =>
  value.includes(".") ? value.replace(/0+$/, "").replace(/\.$/, "") : value;
function compareAmounts(a: string, b: string) {
  const [ai, af = ""] = a.split("."),
    [bi, bf = ""] = b.split(".");
  return (
    ai.length - bi.length ||
    ai.localeCompare(bi) ||
    af.padEnd(bf.length, "0").localeCompare(bf.padEnd(af.length, "0"))
  );
}
const text = z.string().min(1).refine(isValidListingText);
const numeric = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;
const choice = z.union([
  text,
  z.boolean(),
  z.custom<number>((value) => numeric.test(numberText(value) ?? "")),
]);
const bounds = (bound: z.ZodType<string>) =>
  z
    .strictObject({
      field: text,
      atLeast: bound.optional(),
      atMost: bound.optional(),
    })
    .refine((item) => item.atLeast !== undefined || item.atMost !== undefined);
const marketDay = z.iso.date().refine((value) => !value.startsWith("0000"));
const filter = z.union([
  z.strictObject({ field: text, anyOf: z.array(choice).min(1).max(20) }),
  z.strictObject({ field: text, is: z.boolean() }),
  z.strictObject({ field: text, hasValue: z.literal(true) }),
  bounds(z.string().regex(numeric)),
  bounds(marketDay),
]);
const filters = z
  .string()
  .transform((raw, ctx) => {
    if (Buffer.byteLength(raw) <= 1500) {
      try {
        return parseResoJson(raw);
      } catch {
        // Report the same query error for malformed and oversized lists.
      }
    }
    ctx.addIssue({ code: "custom", message: "Invalid filters" });
    return z.NEVER;
  })
  .pipe(z.array(filter).min(1).max(10));

export const catalogSchema = z.strictObject({
  choices: z
    .string()
    .transform((value) => value.split(","))
    .pipe(z.array(text).max(5))
    .optional(),
});

const coordinate = (maximum: number) =>
  z
    .string()
    .regex(/^-?[0-9]+(\.[0-9]+)?$/)
    .transform(Number)
    .pipe(z.number().min(-maximum).max(maximum));
const longitude = coordinate(180);
const latitude = coordinate(90);
const mapBounds = z
  .string()
  .transform((value) => value.split(","))
  .pipe(z.tuple([longitude, latitude, longitude, latitude]))
  .refine(
    ([west, south, east, north]) =>
      south < north && west !== east && !(west === 180 && east === -180),
  );

export interface SearchContext {
  bounds?: z.output<typeof mapBounds>;
  street?: string;
  filters?: z.output<typeof filters>;
  site: string;
  city: string | null;
  minPrice: string | null;
  maxPrice: string | null;
  minBedrooms: number | null;
  sort: "price" | "-price" | "newest";
  limit: number;
}
export interface SearchQuery {
  context: SearchContext;
  last:
    | { price: string | null; id: string }
    | { date: string | null; id: string }
    | null;
  images?: "first";
  total?: "true";
}
const priceSchema = z
  .string()
  .regex(decimal)
  .transform(amount)
  .optional()
  .transform((value) => value ?? null);
const integerSchema = z
  .string()
  .regex(/^[0-9]+$/)
  .transform(Number)
  .pipe(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER));
export const pinsSchema = z
  .strictObject({
    bounds: mapBounds.optional(),
    street: z
      .string()
      .trim()
      .min(1)
      .refine(isValidListingText)
      .refine((value) => Array.from(value).length <= 200)
      .optional(),
    filters: filters.optional(),
    city: z
      .string()
      .trim()
      .toLowerCase()
      .min(1)
      .refine((value) => Array.from(value).length <= 100)
      .optional()
      .transform((value) => value ?? null),
    minPrice: priceSchema,
    maxPrice: priceSchema,
    minBedrooms: integerSchema
      .pipe(z.number().max(100))
      .optional()
      .transform((value) => value ?? null),
  })
  .refine(
    (query) =>
      query.minPrice === null ||
      query.maxPrice === null ||
      compareAmounts(query.minPrice, query.maxPrice) <= 0,
  );

export type PinQuery = z.output<typeof pinsSchema> & { site: string };
export const searchSchema = pinsSchema.safeExtend({
  sort: z.enum(["price", "-price", "newest"]).default("price"),
  limit: integerSchema
    .pipe(z.number().min(1))
    .default(20)
    .transform((value) => Math.min(value, 50)),
  after: z.string().optional(),
  total: z.literal("true").optional(),
  images: z.literal("first").optional(),
});

export const invalidQuery = () =>
  new HttpProblem(400, "invalid_query", "Use valid, unique search parameters.");

export const invalidCursor = () =>
  new HttpProblem(
    400,
    "cursor_invalid",
    "The cursor is invalid for this search. Restart the search.",
  );

export function searchCursor(
  context: SearchContext,
  last: NonNullable<SearchQuery["last"]>,
) {
  const value = "date" in last ? last.date : last.price;
  // Bind the context and position together. This checksum is not a signature.
  const hash = createHash("sha256")
    .update(JSON.stringify([context, value, last.id]))
    .digest()
    .subarray(0, 16)
    .toString("base64url");
  return Buffer.from(JSON.stringify([value, last.id, hash])).toString(
    "base64url",
  );
}
const cursorSchema = (newest: boolean) =>
  z.tuple([
    (newest ? marketDay : z.string().regex(decimal)).nullable(),
    z.string().regex(/^[A-Za-z0-9_-]+$/),
    z.string().length(22),
  ]);

export function searchQuery(
  query: z.output<typeof searchSchema>,
  site: string,
): SearchQuery {
  // Response options can change between pages without changing the cursor.
  const { after, images, total, ...filters } = query;
  const context: SearchContext = { site, ...filters };
  let last: SearchQuery["last"] = null;
  if (after !== undefined) {
    try {
      if (Buffer.byteLength(after) > CURSOR_MAX_BYTES)
        throw new Error("Cursor exceeds its byte limit");
      const newest = context.sort === "newest";
      const [value, id] = cursorSchema(newest).parse(
        JSON.parse(Buffer.from(after, "base64url").toString("utf8")),
      );
      last = newest ? { date: value, id } : { price: value, id };
      if (searchCursor(context, last) !== after)
        throw new Error("Cursor checksum mismatch");
    } catch {
      throw invalidCursor();
    }
  }
  return { context, last, images, total };
}

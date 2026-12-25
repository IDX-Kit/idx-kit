import { z } from "zod";
import fields from "./reso-fields.json" with { type: "json" };
import { isValidListingText, withheldStreet } from "./normalize.ts";
import { numberText } from "./reso-json.ts";
import { addressProtection } from "./withholding.ts";
import type { WithheldField } from "./normalize.ts";

const shown = new Set(fields.shown);
const nested = new Map(Object.entries(fields.records));
const withheldNames = {
  price: "ListPrice",
  bedrooms: "BedroomsTotal",
  status: "StandardStatus",
};
const addressNames = new Set(fields.addressFacts);
const excludedNames = new Set(
  [
    ...fields.agentOnly,
    ...addressNames,
    ...Object.values(withheldNames),
    "Media",
    "HistoryTransactional",
  ].map((name) => name.toLowerCase()),
);
const defaultNames = new Set(
  [...shown, ...fields.shownUnlessAddressWithheld, ...nested.keys()].filter(
    (name) => !excludedNames.has(name.toLowerCase()),
  ),
);

function detailLabel(input: unknown) {
  const name = typeof input === "string" ? input.trim() : "";
  return /^[A-Za-z_][\w.-]*$/.test(name) ? `"${name}"` : "with an invalid name";
}

export const detailSettings = z.strictObject({
  show: z
    .array(
      z
        .string()
        .refine(
          (name) =>
            name.trim() && !excludedNames.has(name.trim().toLowerCase()),
          { error: ({ input }) => `Cannot show detail ${detailLabel(input)}.` },
        ),
    )
    .optional(),
  hide: z
    .array(
      z.string().refine((name) => defaultNames.has(name), {
        error: ({ input }) =>
          `Cannot hide detail ${detailLabel(input)}. Use a default name.`,
      }),
    )
    .optional(),
});
export type DetailSettings = z.infer<typeof detailSettings>;

export function publicDetailNames({
  show = [],
  hide = [],
}: DetailSettings = {}) {
  const names = new Set([...defaultNames, ...show]);
  for (const name of hide) names.delete(name);
  return [...names].sort();
}

function scalar(value: unknown) {
  return (
    typeof value === "boolean" ||
    (typeof value === "string" &&
      Boolean(value.trim()) &&
      isValidListingText(value)) ||
    numberText(value) !== undefined
  );
}

function detail(value: unknown, allowed = scalar) {
  if (allowed(value)) return value;
  if (Array.isArray(value)) {
    const items: unknown[] = value.filter(allowed);
    if (items.length) return items;
  }
}

function nestedDetails(name: string, value: unknown, allowed: string[]) {
  if (!Array.isArray(value)) return;
  const records = value.flatMap((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (name === "OpenHouses" && record.OpenHouseType !== "Public") return [];
    const parts = Object.fromEntries(
      allowed.map((key) => [key, detail(record[key])]),
    );
    return Object.values(parts).some((value) => value !== undefined)
      ? [parts]
      : [];
  });
  if (records.length) return records;
}

export function propertyDetails(
  source: Record<string, unknown>,
  withheld: ReadonlySet<WithheldField>,
) {
  const addressHidden = withheld.has("address");
  const protection = addressHidden
    ? addressProtection({ line1: withheldStreet(source) })
    : null;
  const allowedScalar = (value: unknown) =>
    scalar(value) &&
    !(typeof value === "string" && protection?.containsStreet(value));
  const hidden = new Set<string>();
  for (const field of withheld) {
    if (field === "price" || field === "bedrooms" || field === "status")
      hidden.add(withheldNames[field]);
  }
  const parts = Object.entries(source).flatMap(([name, value]) => {
    if (
      name === "Media" ||
      !isValidListingText(name) ||
      (addressHidden && (!shown.has(name) || addressNames.has(name))) ||
      hidden.has(name)
    )
      return [];
    const allowed = nested.get(name);
    const stored = allowed
      ? nestedDetails(name, value, allowed)
      : detail(value, allowedScalar);
    return stored === undefined ? [] : [[name, stored] as const];
  });
  return JSON.stringify(Object.fromEntries(parts));
}

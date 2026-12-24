import fields from "./reso-fields.json" with { type: "json" };
import { numberText } from "./reso-json.ts";
import type { WithheldField } from "./normalize.ts";

const shown = new Set(fields.shown);
const nested = new Map(Object.entries(fields.records));
const withheldNames = {
  price: "ListPrice",
  bedrooms: "BedroomsTotal",
  status: "StandardStatus",
};

function scalar(value: unknown) {
  return (
    typeof value === "boolean" ||
    (typeof value === "string" && Boolean(value.trim())) ||
    numberText(value) !== undefined
  );
}

function detail(value: unknown) {
  if (scalar(value)) return value;
  if (Array.isArray(value)) {
    const items: unknown[] = value.filter(scalar);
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
  const hidden = new Set<string>();
  for (const field of withheld) {
    if (field === "price" || field === "bedrooms" || field === "status")
      hidden.add(withheldNames[field]);
  }
  const parts = Object.entries(source).flatMap(([name, value]) => {
    if (
      name === "Media" ||
      (addressHidden && !shown.has(name)) ||
      hidden.has(name)
    )
      return [];
    const allowed = nested.get(name);
    const stored = allowed
      ? nestedDetails(name, value, allowed)
      : detail(value);
    return stored === undefined ? [] : [[name, stored] as const];
  });
  return JSON.stringify(Object.fromEntries(parts));
}

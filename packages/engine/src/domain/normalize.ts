import type { Listing, DisplayBlock } from "@idx-kit/client";
import { z } from "zod";
import { addressProtection } from "./withholding.ts";
import { numberText } from "./reso-json.ts";

export function isValidListingText(value: string) {
  return !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value);
}

const text = z.string().refine(isValidListingText);
export const sourceKeySchema = text.min(1);
const boundedText = text.refine((value) => Buffer.byteLength(value) <= 1024);
const listingTimestampSchema = z.iso
  .datetime()
  .refine((value) => !value.startsWith("0000") && value.length <= 27);

function toUtcTimestamp(value: string) {
  // Convert whole seconds with Date and carry the fraction to microseconds.
  const fraction = /\.\d+/.exec(value)?.[0] ?? "";
  const utc = new Date(value.replace(fraction, "")).toISOString();
  return `${utc.slice(0, -5)}.${fraction.slice(1, 7).padEnd(6, "0")}Z`;
}

export const timestampSchema = z.iso
  .datetime({ offset: true })
  .transform(toUtcTimestamp)
  .refine((value) => value.length === 27 && !value.startsWith("0000"));
const imageFields = z.object({
  alt: boundedText.min(1),
  url: text.max(2048),
});
const mediaUrl = imageFields.shape.url.refine((value) => {
  if (/[\s\\]/.test(value) || /%(?![\da-f]{2})/i.test(value)) return false;
  if (value.startsWith("/") && !value.startsWith("//")) return true;
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password;
});
const imageSchema = imageFields.extend({ url: mediaUrl });
const genericPhotoAlt = "Property photo";
const photoInput = imageSchema.extend({
  alt: z
    .string()
    .nullish()
    .transform((value) => (value?.trim() ? value : genericPhotoAlt))
    .pipe(boundedText),
});
const shownStatuses = new Map([
  ["active", "active"],
  ["activeundercontract", "active under contract"],
  ["comingsoon", "coming soon"],
  ["pending", "pending"],
]);

export function listingStatus(value: unknown, fixture: boolean) {
  const name = typeof value === "string" ? value.trim().toLowerCase() : "";
  const shown = shownStatuses.get(name.replaceAll(" ", ""));
  if (fixture) {
    return {
      status: shown ?? (name === "closed" ? name : value),
      removed: name === "withdrawn" || name === "delete" || name === "deleted",
    };
  }
  return { status: shown ?? null, removed: shown === undefined };
}

const photoLimit = 128;
const photoPermissions = new Set(["public", "idx"]);
const privatePermissions = new Set([
  "agentonly",
  "firmonly",
  "officeonly",
  "private",
]);

function feedPhotos(value: unknown): Listing["images"] {
  if (!Array.isArray(value)) return null;
  return value
    .flatMap((item: unknown) => {
      if (!item || typeof item !== "object") return [];
      const photo = item as Record<string, unknown>;
      if (
        typeof photo.MediaCategory !== "string" ||
        photo.MediaCategory.trim().toLowerCase() !== "photo" ||
        (typeof photo.MediaStatus === "string" &&
          photo.MediaStatus.trim().toLowerCase() === "deleted")
      )
        return [];
      const permissions = Array.isArray(photo.Permission)
        ? photo.Permission
        : [photo.Permission];
      const names = permissions.flatMap((permission: unknown) =>
        typeof permission === "string"
          ? permission.toLowerCase().replace(/\s/g, "").split(",")
          : [],
      );
      if (
        !names.some((name) => photoPermissions.has(name)) ||
        names.some((name) => privatePermissions.has(name))
      )
        return [];
      const result = photoInput.safeParse({
        url: photo.MediaURL,
        alt: photo.ShortDescription,
      });
      const order = Number(numberText(photo.Order));
      return result.success
        ? [
            {
              image: result.data,
              order: Number.isFinite(order) ? order : Infinity,
            },
          ]
        : [];
    })
    .sort((a, b) => a.order - b.order)
    .slice(0, photoLimit)
    .map(({ image }) => image);
}

const blockSchema = z.object({
  id: z
    .string()
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/),
  text: text.min(1).max(8192),
  placement: z.enum(["adjacent", "afterListing", "pageFooter"]),
  prominence: z.enum(["normal", "medianListingText", "largestListingText"]),
  image: imageSchema.optional(),
});
const addressSchema = z.object({
  line1: boundedText,
  city: boundedText,
  region: boundedText,
  postalCode: boundedText,
  country: z.string().regex(/^[A-Z]{2}$/),
});
const disclosureSchema = z.array(blockSchema).max(32);
export const listingDisclosures = z.strictObject({
  approvedFeedBlocks: disclosureSchema.min(1),
  approvedListingBlocks: disclosureSchema.min(1),
  approvedPageBlocks: disclosureSchema.optional(),
});
const fieldsSchema = z
  .array(z.enum(["status", "price", "address", "bedrooms", "images"]))
  .max(5);
export type WithheldField = z.infer<typeof fieldsSchema>[number];

type Property = Record<string, unknown>;

export interface FixtureRecord {
  feedId: string;
  publicId: string;
  synthetic: true;
  ingestedAt: string;
  blocks: DisplayBlock[];
  pageBlocks: DisplayBlock[];
  withheldFields?: WithheldField[];
  source: Property & {
    ListingKey: string;
    ListPrice?: unknown;
    BedroomsTotal?: number | null;
    InternetAddressDisplayYN: boolean;
    InternetEntireListingDisplayYN: boolean;
    City?: string | null;
    UnparsedAddress?: string | null;
    Media?: Property[] | null;
  };
}

type ListingFactsInput = {
  synthetic: boolean;
  withheldFields?: WithheldField[];
  ingestedAt: string | null;
  source: Property;
};

const addressPart = boundedText.nullish();

function parseAddressPart(value: unknown) {
  return (addressPart.parse(value) ?? "").trim();
}

function streetLine(source: Property, part = parseAddressPart) {
  const name = part(source.StreetName);
  return name
    ? [
        part(source.StreetNumber) || numberText(source.StreetNumberNumeric),
        part(source.StreetDirPrefix),
        name,
        part(source.StreetSuffix),
        part(source.StreetSuffixModifier),
        part(source.StreetDirSuffix),
        part(source.StreetAdditionalInfo),
        part(source.UnitNumber),
      ]
        .filter(Boolean)
        .join(" ")
    : part(source.UnparsedAddress);
}

export function withheldStreet(source: Property) {
  return streetLine(
    source,
    (value) => addressPart.safeParse(value).data?.trim() ?? "",
  );
}

export function propertyAddress(source: Property): Listing["address"] {
  const line1 = streetLine(source);
  const city = parseAddressPart(source.City);
  const region = parseAddressPart(source.StateOrProvince);
  const postalCode = parseAddressPart(source.PostalCode);
  if (!line1 && !city && !region && !postalCode) return null;
  return addressSchema.parse({
    line1,
    city,
    region,
    postalCode,
    country: parseAddressPart(source.Country).toUpperCase() || "US",
  });
}

function priceAmount(value: unknown) {
  if (value === null || value === undefined) return null;
  const amount = numberText(value);
  if (amount === undefined) throw new Error("Invalid price");
  const parts = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:e([+-]?[0-9]+))?$/i.exec(
    amount,
  );
  if (parts) {
    const exponent = Number(parts[3] ?? 0);
    const whole = parts[1].length + exponent;
    const fraction = (parts[2]?.length ?? 0) - exponent;
    if (whole <= 64 && fraction <= 32) return amount;
  }
  throw new Error("Invalid price");
}

export function normalizeFacts(
  record: ListingFactsInput,
  feedRevision?: string,
) {
  const { source } = record;
  if (
    typeof source.InternetAddressDisplayYN !== "boolean" ||
    typeof source.InternetEntireListingDisplayYN !== "boolean"
  )
    throw new Error("Missing display permission");

  const fixture = feedRevision === undefined;
  const sourceUpdatedAt = fixture
    ? listingTimestampSchema.nullable().parse(source.ModificationTimestamp)
    : feedRevision;
  if (fixture || record.ingestedAt !== null)
    listingTimestampSchema.parse(record.ingestedAt);
  const amount = priceAmount(source.ListPrice);
  const bedrooms =
    source.BedroomsTotal == null
      ? null
      : Number(numberText(source.BedroomsTotal));
  if (bedrooms !== null && (!Number.isSafeInteger(bedrooms) || bedrooms < 0))
    throw new Error("Invalid bedrooms");
  const status = boundedText
    .nullish()
    .parse(listingStatus(source.StandardStatus, fixture).status);
  const fields = new Set(fieldsSchema.optional().parse(record.withheldFields));
  if (!source.InternetAddressDisplayYN) fields.add("address");
  const hideAddress = fields.has("address");
  const facts: Pick<
    Listing,
    "synthetic" | "status" | "price" | "address" | "bedrooms" | "images"
  > & { withheldFields: WithheldField[] } = {
    synthetic: record.synthetic,
    status: status ?? null,
    price: amount === null ? null : { amount, currency: "USD" },
    address: hideAddress ? null : propertyAddress(source),
    bedrooms,
    images: hideAddress ? [] : feedPhotos(source.Media),
    withheldFields: [...fields].sort(),
  };
  for (const field of fields) facts[field] = null;
  return {
    facts,
    sourceUpdatedAt:
      fixture && sourceUpdatedAt !== null
        ? toUtcTimestamp(sourceUpdatedAt)
        : sourceUpdatedAt,
    ingestedAt: record.ingestedAt,
  };
}
export type NormalizedFacts = ReturnType<typeof normalizeFacts>;

export function normalize(record: FixtureRecord) {
  if (!sourceKeySchema.safeParse(record.source.ListingKey).success)
    throw new Error("Invalid source key");
  const listing = normalizeFacts(record);
  const protection = addressProtection(
    listing.facts.withheldFields.includes("address")
      ? propertyAddress(record.source)
      : null,
  );
  return {
    ...listing,
    blocks: disclosureSchema.min(1).parse(protection.blocks(record.blocks)),
    pageBlocks: disclosureSchema.parse(protection.blocks(record.pageBlocks)),
  };
}
export type NormalizedListing = ReturnType<typeof normalize>;

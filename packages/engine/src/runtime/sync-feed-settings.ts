import { z } from "zod";
import { isResoAddress } from "../connectors/reso.ts";
import { listingDisclosures, sourceKeySchema } from "../domain/normalize.ts";
import { detailSettings } from "../domain/property-details.ts";

const feedSettings = z
  .strictObject({
    feedId: sourceKeySchema.refine((id) => id.trim().length > 0),
    propertyUrl: z.url().transform((value) => new URL(value)),
    changeField: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
      .default("ModificationTimestamp"),
    pageSize: z.int().min(1).max(200).optional(),
    synthetic: z.boolean(),
    keepListingHistory: z.boolean().optional(),
    disclosures: listingDisclosures,
    details: detailSettings.optional(),
  })
  .refine(
    ({ propertyUrl, synthetic }) =>
      isResoAddress(propertyUrl) &&
      (synthetic || propertyUrl.protocol === "https:"),
  );
export const feedTokenSchema = z.string().regex(/^[A-Za-z0-9._~+/-]+=*$/);

export class FeedSettingsError extends Error {}
export class DetailNameError extends FeedSettingsError {}

export function parseFeedSettings(value: unknown) {
  const result = feedSettings.safeParse(value);
  if (result.success) {
    const keys = [...result.data.propertyUrl.searchParams.keys()];
    const filters = keys.filter((key) => /filter/i.test(key));
    if (filters.length > 1 || filters.some((key) => key !== "$filter"))
      throw new FeedSettingsError(
        "In propertyUrl, use a single $filter query parameter.",
      );
    for (const key of keys) {
      const option = key.trim().toLowerCase();
      if (/^\$?(?:top|skip)$/.test(option))
        throw new FeedSettingsError(`Remove ${option} from propertyUrl.`);
    }
    return result.data;
  }
  for (const issue of result.error.issues) {
    if (issue.code === "custom" && issue.path[0] === "details")
      throw new DetailNameError(issue.message);
    if (
      issue.code === "unrecognized_keys" &&
      issue.path[0] === "disclosures" &&
      issue.keys.some(
        (key) =>
          key === "requiredListingBlockIds" || key === "requiredPageBlockIds",
      )
    ) {
      throw new FeedSettingsError(
        "Remove disclosures.requiredListingBlockIds and disclosures.requiredPageBlockIds. List the blocks to display in disclosures.approvedListingBlocks and optional disclosures.approvedPageBlocks.",
      );
    }
  }
  throw result.error;
}

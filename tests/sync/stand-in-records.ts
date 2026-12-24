interface Page {
  value: unknown[];
  "@odata.nextLink"?: string;
}

export const propertyPath = "/feed/Property";

export function page(records: unknown[], nextLink?: string): Page {
  return { value: records, "@odata.nextLink": nextLink };
}

export function changeFilter(url: URL) {
  const filter = url.searchParams.get("$filter") ?? "";
  const match =
    /(?:^|\) and )(ModificationTimestamp|ChangeTime) ge (\S+)(?: and \(\1 gt \2 or ListingKey gt '((?:[^']|'')*)'\))?$/.exec(
      filter,
    );
  if (
    !match &&
    /(?:ModificationTimestamp|ChangeTime) (?:ge|gt) |ListingKey gt /.test(
      filter,
    )
  )
    throw new Error("Unexpected change filter");
  return { since: match?.[2], afterKey: match?.[3]?.replaceAll("''", "'") };
}

export const propertyPath = "/feed/Property";

export function page(value: unknown[]) {
  return { value };
}

export function changeFilter(url: URL) {
  const filter = url.searchParams.get("$filter") ?? "";
  const continued =
    /\((\w+) gt (\S+) or \(\1 eq \2 and ListingKey gt '((?:[^']|'')*)'\)\)$/.exec(
      filter,
    );
  const first = /(?:^|\) and )\w+ ge (\S+)$/.exec(filter);
  const ids = /(?:^|\) and )ListingKey gt '((?:[^']|'')*)'$/.exec(filter);
  return {
    since: continued?.[2] ?? first?.[1],
    afterKey: (continued?.[3] ?? ids?.[1])?.replaceAll("''", "'"),
  };
}

export function replySize(url: URL, cap: number) {
  return Math.min(Number(url.searchParams.get("$top") ?? 10), cap);
}

export function feedPage(url: URL, rows: Record<string, unknown>[], cap = 20) {
  const order = url.searchParams.get("$orderby");
  const ids = url.searchParams.get("$select") === "ListingKey";
  const field = order?.split(" ")[0] ?? "";
  const { since = "", afterKey } = changeFilter(url);
  const exact = (time: string) =>
    time.replace(
      /(?:\.(\d+))?Z$/,
      (_, digits: string | undefined) => `.${(digits ?? "").padEnd(7, "0")}Z`,
    );
  const minimum = exact(since);
  const compare = (a: string, b: string) => (a < b ? -1 : Number(a > b));
  const matches = rows
    .map((row) => {
      const time = ids ? undefined : row[field];
      const key = typeof row.ListingKey === "string" ? row.ListingKey : "";
      return { row, key, time: typeof time === "string" ? exact(time) : "" };
    })
    .filter(
      ({ key, time }) =>
        time > minimum || (time === minimum && (!afterKey || key > afterKey)),
    );
  if (order)
    matches.sort((a, b) => compare(a.time, b.time) || compare(a.key, b.key));
  return page(
    matches
      .slice(0, replySize(url, cap))
      .map(({ row }) => (ids ? { ListingKey: row.ListingKey } : row)),
  );
}

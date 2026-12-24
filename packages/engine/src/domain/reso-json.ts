interface RawNumber {
  readonly rawJSON: string;
}

const json = JSON as typeof JSON & {
  rawJSON(source: string): RawNumber;
  isRawJSON(value: unknown): value is RawNumber;
};

export function parseResoJson(body: string): unknown {
  return JSON.parse(
    body,
    (_key, value: unknown, context?: { source?: string }) => {
      // Retain the token when a JS number would round it or change its scale.
      const source = context?.source;
      if (typeof value === "number" && source && source !== String(value))
        return json.rawJSON(source);
      return value;
    },
  );
}

export function numberText(value: unknown) {
  if (json.isRawJSON(value)) return value.rawJSON;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
}

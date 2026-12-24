import { parseResoJson } from "@idx-kit/engine/src/domain/reso-json.ts";

export function cloneRecords<T>(value: T): T {
  return parseResoJson(JSON.stringify(value)) as T;
}

export const configs: { engine: string; site: string; sync: string };
export const defaultEngineName: string;

export function readConfig(
  path: string,
): Promise<{ config: Record<string, unknown> }>;

export function checkConfig(
  config: Record<string, unknown>,
  kind: string,
  source?: boolean,
  hyperdriveId?: string,
  engineName?: string,
): void;

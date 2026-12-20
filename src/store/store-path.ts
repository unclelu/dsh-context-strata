// @ts-ignore -- Node paths are available at runtime (project lib is ES2022)
import { homedir } from 'node:os';
// @ts-ignore
import { join, resolve } from 'node:path';
import type { PluginConfig } from '../config.js';

/** Resolve the single durable state database using the host's DSH_HOME rule. */
export function resolveStorePath(config: Pick<PluginConfig, 'storePath'> | undefined, env: Record<string, string | undefined> = process.env): string {
  if (typeof config?.storePath === 'string' && config.storePath.trim().length > 0) return resolve(config.storePath.trim());
  const configuredHome = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim().length > 0
    ? env.DSH_HOME.trim() : join(homedir(), '.dsh');
  return join(resolve(configuredHome), 'state', 'dsh-context-strata', 'strata.sqlite3');
}

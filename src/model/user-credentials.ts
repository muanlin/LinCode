/**
 * Read a credential from the process environment or LinCode's shared user credential file.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function resolveUserCredential(
  envName: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): string | undefined {
  const fromEnv = env[envName]?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  const path =
    env["LINCODE_CREDENTIALS_PATH"]?.trim() || join(homedir(), ".lincode", "credentials.json");
  if (!existsSync(path)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    const value = (parsed as Record<string, unknown>)[envName];
    return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

import { readFileSync } from "node:fs";

type PackageJson = { version?: unknown };

function readVersion(): string {
  const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  const pkg = JSON.parse(raw) as PackageJson;
  if (typeof pkg.version !== "string" || pkg.version.length === 0) {
    throw new Error("package.json is missing a version");
  }
  return pkg.version;
}

export const VERSION = readVersion();

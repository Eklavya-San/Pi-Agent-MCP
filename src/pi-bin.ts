import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

let cachedBin: string | null | undefined;

export function resetPiBinaryCache(): void {
  cachedBin = undefined;
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) return false;
    if (process.platform === "win32") return true;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds an executable name in the provided PATH string (cross-platform,
 * supporting PATHEXT on Windows without spawning a shell).
 */
export function findBinaryInPath(
  name: string,
  pathEnv = process.env.PATH || "",
  pathExtEnv = process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM"
): string | null {
  if (!pathEnv) return null;
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  const candidates =
    process.platform === "win32"
      ? [
          name,
          ...pathExtEnv
            .split(";")
            .map((ext) => ext.trim())
            .filter(Boolean)
            .map((ext) =>
              name.toLowerCase().endsWith(ext.toLowerCase()) ? name : `${name}${ext}`
            ),
        ]
      : [name];

  for (const dir of dirs) {
    for (const candidate of candidates) {
      const fullPath = join(dir, candidate);
      if (isExecutableFile(fullPath)) return fullPath;
    }
  }
  return null;
}

/**
 * Resolves the Pi CLI binary in order of preference:
 * 1. Explicit PI_BIN environment variable
 * 2. Installed 'pi' executable in system PATH (cross-platform PATH/PATHEXT scan)
 * Results are cached in memory to avoid repeated filesystem lookups.
 */
export function resolvePiBinary(): string | null {
  if (cachedBin !== undefined) return cachedBin;

  if (process.env.PI_BIN && existsSync(process.env.PI_BIN)) {
    cachedBin = process.env.PI_BIN;
    return cachedBin;
  }

  const found = findBinaryInPath("pi");
  cachedBin = found;
  return found;
}

/**
 * Checks if Pi is installed and executable, returning version and path.
 */
export function checkPiInstalled(): { installed: boolean; path?: string; version?: string } {
  const bin = resolvePiBinary();
  if (!bin) {
    return { installed: false };
  }

  try {
    const version = execFileSync(bin, ["--version"], {
      encoding: "utf-8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
      shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(bin),
    }).trim();

    return {
      installed: true,
      path: bin,
      version: version || "unknown",
    };
  } catch {
    return {
      installed: true,
      path: bin,
      version: "unknown",
    };
  }
}

/** @deprecated Use `resolvePiBinary`. Will be removed in the next release. */
export interface ResolvedDshCommand {
  cmd: string;
  argsPrefix: string[];
  type: "binary" | "npx";
  display: string;
}

/** @deprecated Use `resolvePiBinary`. Will be removed in the next release. */
export function resolveDshCommand(): ResolvedDshCommand {
  const bin = resolvePiBinary() || "pi";
  return {
    cmd: bin,
    argsPrefix: [],
    type: "binary",
    display: bin,
  };
}

/** @deprecated Use `checkPiInstalled`. Will be removed in the next release. */
export function checkDshInstalled(): { installed: boolean; version: string; path?: string } {
  const piCheck = checkPiInstalled();
  return {
    installed: piCheck.installed,
    version: piCheck.version || "unknown",
    path: piCheck.path,
  };
}

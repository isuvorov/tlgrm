import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

const PATH_KEY = /path$/i;

export function isPathKey(key: string): boolean {
  return PATH_KEY.test(key);
}

export function mapPathArgs<T>(
  value: T,
  map: (path: unknown, key: string) => unknown,
): T {
  if (Array.isArray(value)) return value.map((item) => mapPathArgs(item, map)) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      isPathKey(key) && inner !== undefined ? map(inner, key) : mapPathArgs(inner, map),
    ]),
  ) as T;
}

export function hasPathArgs(value: unknown): boolean {
  let found = false;
  mapPathArgs(value, (path) => {
    found = true;
    return path;
  });
  return found;
}

function realTarget(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return resolve(path);
    }
  }
}

export function assertOutsideSessions(path: unknown, sessionBase: string): void {
  if (typeof path !== "string") return;
  const base = realTarget(sessionBase);
  const target = realTarget(path);
  if (target === base || target.startsWith(base + sep)) {
    throw new Error(`refusing ${path}: the folder holds Telegram sessions`);
  }
}

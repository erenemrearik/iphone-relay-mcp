import { resolve, sep } from "node:path";
import { RelayError } from "../errors.ts";

/**
 * Resolves `segments` below `root` and throws if the result is `root` itself or leaves it. The
 * root may be any folder, because IPHONE_RELAY_HOME can move the queue and build cache anywhere.
 * This compares path text only; symlinks are not resolved.
 */
export function resolveInside(root: string, ...segments: readonly string[]): string {
  const base = resolve(root);
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  const path = resolve(base, ...segments);
  if (!path.startsWith(prefix)) {
    throw new RelayError("invalid_input", "Refused a file path outside its allowed folder.");
  }
  return path;
}

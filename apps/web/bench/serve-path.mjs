/**
 * Path checks for the fault-matrix bench's static server. Plain Node, no dependencies: the bench
 * and the Vitest suite share them.
 */
import { realpathSync } from "node:fs";
import path from "node:path";

const contains = (root, file) => {
  const relative = path.relative(root, file);
  return !(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
};

/** The file for a request path, or null when the path is malformed or leaves `dist`. */
export function resolveServedPath(dist, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const root = path.resolve(dist);
  const file = path.join(root, decoded);
  return contains(root, file) ? file : null;
}

/** Whether `file` exists and, with every symlink followed, still sits inside `dist`. */
export function servedFileInside(dist, file) {
  try {
    return contains(realpathSync(dist), realpathSync(file));
  } catch {
    return false;
  }
}

/**
 * The file the fault-matrix bench's static server sends for a request path, or null when the
 * path is malformed or leaves `dist`. Plain Node, no dependencies: the bench and the Vitest
 * suite share it.
 */
import path from "node:path";

export function resolveServedPath(dist, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const root = path.resolve(dist);
  const file = path.join(root, decoded);
  const relative = path.relative(root, file);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return file;
}

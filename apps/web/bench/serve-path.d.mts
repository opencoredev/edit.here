/**
 * The file the fault-matrix bench's static server sends for a request path, or null when the
 * path is malformed or leaves `dist`.
 */
export declare function resolveServedPath(dist: string, pathname: string): string | null;

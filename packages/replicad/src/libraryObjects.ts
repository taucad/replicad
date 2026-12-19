/**
 * Objects the library constructed, for an operation cache that must tell a
 * library object from one that only looks like one (a `Proxy`, or an object
 * made with `Object.create`). Neither can be told apart by reading it, since
 * reading a `Proxy` runs user code.
 *
 * This module imports nothing, so every module can import it.
 */
const libraryObjects = new WeakSet<object>();

/** @ignore Records that the library constructed `value`, and returns it. */
export function _libraryMade<T extends object>(value: T): T {
  libraryObjects.add(value);
  return value;
}

/**
 * @ignore Seam for an operation cache; user code has no use for it.
 *
 * Whether the library constructed `value`: a shape or any other object that
 * owns a kernel value (a `Vector`, a `Transformation`), a `Plane`, a finder,
 * a `Sketcher` or a pen, the empty arrays a sketcher starts with, and the
 * arrays and objects an operation step's values are made of (see
 * {@link _plainCopy}). A `Proxy` of one is not, nor is an object made from
 * its prototype. Runs no user code. Says nothing about what was changed on
 * the object since.
 */
export function isLibraryObject(value: unknown): boolean {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    libraryObjects.has(value as object)
  );
}

/**
 * @ignore A copy of plain data, made by the library: numbers, strings,
 * booleans, `null` and `undefined` as they are, and plain arrays and objects
 * of them (four levels deep) copied, each copy recorded as one the library
 * made. Each property is read once, through its descriptor; `value` itself
 * when it holds anything else (a getter, a symbol key, another prototype).
 *
 * An operation step reads its inputs through such a copy and runs with the
 * same copy, so that a cache keys exactly what the kernel uses.
 */
export function _plainCopy<T>(value: T, level = 0): T {
  if (value === null || typeof value !== "object" || level >= 4) return value;
  const prototype = Object.getPrototypeOf(value) as unknown;
  const list = Array.isArray(value);
  if (
    list
      ? prototype !== Array.prototype
      : prototype !== Object.prototype && prototype !== null
  )
    return value;
  const copy: Record<PropertyKey, unknown> = list
    ? ([] as unknown as Record<PropertyKey, unknown>)
    : prototype === null
    ? Object.create(null)
    : {};
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key === "symbol" || !descriptor || !("value" in descriptor))
      return value;
    if (list && key === "length") continue;
    const item = _plainCopy(descriptor.value as unknown, level + 1);
    if (item !== null && typeof item === "object" && !libraryObjects.has(item))
      return value;
    Object.defineProperty(copy, key, { ...descriptor, value: item });
  }
  if (
    list &&
    (copy as unknown as unknown[]).length !== (value as unknown[]).length
  )
    return value;
  return _libraryMade(copy) as T;
}

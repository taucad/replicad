/**
 * Objects the library constructed, for an operation cache that must tell a
 * library object from one that only looks like one (a `Proxy`, or an object
 * made with `Object.create`). Neither can be told apart by reading it, since
 * reading a `Proxy` runs user code.
 *
 * This module imports nothing, so every module can import it.
 */
const libraryObjects = new WeakSet<object>();
/**
 * Intrinsics taken when this module loads: a model that replaces
 * `WeakSet.prototype.has` later does not change what the seam answers.
 */
const { apply } = Reflect;
const weakSetAdd = WeakSet.prototype.add;
const weakSetHas = WeakSet.prototype.has;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;

/** @ignore Records that the library constructed `value`, and returns it. */
export function _libraryMade<T extends object>(value: T): T {
  apply(weakSetAdd, libraryObjects, [value]);
  return value;
}

/** How many times each object's kernel value was changed in place. */
const versions = new WeakMap<object, number>();

/**
 * @ignore Records that a member changed `value`'s kernel value in place
 * (`Curve2D.reverse`, `BoundingBox2d.add`, a `Transformation` setter): a
 * change no field of `value` shows.
 */
export function _changedInPlace(value: object): void {
  const version = apply(weakMapGet, versions, [value]) as number | undefined;
  apply(weakMapSet, versions, [value, (version ?? 0) + 1]);
}

/**
 * @ignore Seam for an operation cache; user code has no use for it.
 *
 * How many times a member of `value` changed its kernel value in place, a
 * change that its fields do not show (see `_changedInPlace`): `0` for one
 * never changed so, and for anything else. Every other change the library
 * makes to an object, it makes to the object's fields, or to the arrays and
 * objects they hold. Runs no user code.
 */
export function libraryVersion(value: unknown): number {
  if (value === null || (typeof value !== "object" && typeof value !== "function"))
    return 0;
  return (apply(weakMapGet, versions, [value]) as number | undefined) ?? 0;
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
    (apply(weakSetHas, libraryObjects, [value]) as boolean)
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
    if (item !== null && typeof item === "object" && !isLibraryObject(item))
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

/**
 * Operation cache seam: the contract a host implements and the helpers the
 * library's operations call. `operationCache.ts` installs a cache and routes
 * the public API through it.
 *
 * This module imports no shape class, so every module can import it.
 */
import { iterTopo } from "./shapeFunctions/topology.js";
import { getOC } from "./oclib.js";
import { HASH_CODE_MAX } from "./constants.js";
import type { TopoDS_Shape } from "replicad-opencascadejs";
import { _libraryMade } from "./libraryObjects";

/**
 * How an operation treats its receiver.
 *
 * - `pure`: the receiver is unchanged; the result may be reused.
 * - `consumes`: the operation deletes its receiver (and possibly some of its
 *   arguments). A cache that reuses a result calls `consume` so the caller
 *   sees the same deletions as when the operation runs.
 * - `mutates`: the operation changes its receiver (pens, sketchers, finders,
 *   setters). It always runs; the receiver's identity advances. A routed
 *   constructor (`new Sketch`, op `new <Class>`, no receiver) is `mutates`
 *   too: it wraps its arguments and takes them over, so it always runs, and
 *   its result's identity is the call.
 * - `alias`: the result is a new handle on the receiver's geometry (`clone`).
 */
export type OperationEffect = "pure" | "consumes" | "mutates" | "alias";

/**
 * One public operation, described lazily: the library builds no key, copy or
 * canonical value; the cache reads what it needs.
 */
export interface OperationRequest<T> {
  /**
   * `Class.method`, `set:Class.property`, `new Class` for a routed
   * constructor, or the exported function name. The
   * class part names the table entry (`Shape` for every shape class, `Pen`
   * for every 2D pen).
   */
  readonly op: string;
  readonly effect: OperationEffect;
  /** `this` of a method; `undefined` for a free function. */
  readonly receiver: object | undefined;
  /**
   * The arguments as passed. Do not mutate them.
   *
   * Do not identify a finder instance (`EdgeFinder`, `FaceFinder`,
   * `CornerFinder`) by its object identity: its clause methods mutate it
   * without being routed, so the same object can select differently from one
   * call to the next. Describe it by its clauses, or let the operation's
   * step key the selection.
   */
  readonly args: readonly unknown[];
  /**
   * The arguments as `compute` runs with them: each one passed through
   * {@link OperationCache.resolve}, with its callbacks wrapped. `args` itself
   * when the cache has neither `resolve` nor `read`, or when nothing changed.
   *
   * `compute` and `consume` read this array when they run, and it is never
   * the caller's own. Before calling `compute`, a cache may replace an
   * argument with a copy that holds the same values, so that the library
   * runs with exactly what the cache read and keyed, and reads nothing user
   * code supplied again: plain arrays and objects copied, a `Vector` or a
   * `Plane` as a new one with the same coordinates, and library objects
   * (shapes, finders) by reference. It may also replace a finder callback
   * at a {@link finderArgs} position with one that returns the finder the
   * cache already ran that callback on, so that the callback runs once.
   * Nothing else may be changed.
   */
  readonly resolved: readonly unknown[];
  /**
   * Positions of finder arguments among `args`: a finder callback
   * (`(finder, shape) => finder`), or for some operations a finder or a face.
   */
  readonly finderArgs?: readonly number[];
  /**
   * The result is a mutable builder (a pen from `draw()`): its later calls
   * change it in place, so a cache must never hand back a kept one.
   */
  readonly returnsBuilder?: boolean;
  /**
   * The operation's errors are a deterministic function of its inputs (it
   * calls no user code that the inputs do not describe), so a cache may
   * reuse a failure. Resource, cancellation and native trap errors never are.
   */
  readonly deterministicErrors?: boolean;
  /**
   * For a builder (pen, sketcher) the cache has not seen: its state while it
   * is still as its constructor left it, so it can be identified by value.
   * `undefined` once it has drawn something.
   */
  readonly freshState?: () => readonly unknown[] | undefined;
  /** Runs the operation. */
  compute(): T;
  /** Deletes what the operation would have deleted. Call it on a reuse. */
  consume?(): void;
}

/**
 * The part of an operation that depends on a callback the cache could not
 * describe up front (a sweep factory, a finder predicate): the library calls
 * it once the callback has run, with the inputs it produced. It always belongs
 * to the innermost `operation` call that is still running.
 */
export interface OperationStep<T> {
  readonly op: string;
  readonly receiver: object | undefined;
  /** See {@link OperationRequest.deterministicErrors}. */
  readonly deterministicErrors?: boolean;
  /**
   * The inputs known after the callback ran (selected element ordinals and
   * radii, the factory's sketch), or `undefined` if they cannot be described
   * (a selected element is not part of the receiver).
   */
  values(): readonly unknown[] | undefined;
  compute(): T;
  consume?(): void;
}

/**
 * A host cache. Replicad never imports an implementation; see
 * `setOperationCache`.
 *
 * The library calls `operation` only for calls made by user code: calls made
 * while an operation runs (internal composition) go straight to the
 * implementation, except inside a user callback that the library invokes
 * (a sweep factory), where user code is routed again. Calls the cache makes
 * itself go through the routing too; wrap them in `bypassOperationCache`.
 */
export interface OperationCache {
  operation<T>(request: OperationRequest<T>): T;
  step<T>(request: OperationStep<T>): T;
  /**
   * Topological elements that user code took from `owner` (the `edges`,
   * `faces`, `wires` and `solids` getters, a finder's `find`). `ordinals`
   * gives each element's position in the owner's enumeration of that kind.
   */
  elements(
    owner: object,
    kind: string,
    elements: readonly object[],
    ordinals: () => readonly number[] | undefined
  ): void;
  /**
   * Optional, for a host that traces parameters: turns one value as user
   * code passed it (a number, or a traced scalar the host built, possibly
   * inside arrays or plain objects) into the plain value the implementation
   * runs with. A tracer returns anything it does not recognise unchanged.
   *
   * Called for every argument of every routed operation, routed constructor
   * (`new Sketcher`, `new Sketch`, `new CompoundSketch`, `new Vector`,
   * `new Plane`), setter, member that is not an operation (finder clauses,
   * `Vector`, `Plane`, `Transformation`, queries) and unrouted free function
   * that user code calls, and for every value a user callback returns to the
   * library (`drawParametricFunction`, `sketchParametricFunction`, fillet and
   * chamfer radius functions, finder `when` predicates). User code includes
   * the body of a callback the library calls (a finder function, a sweep
   * factory). Never called for a call the library makes itself.
   *
   * After `resolve`, a function argument (or a function inside an array or
   * plain object argument) is wrapped so that the calls it makes when the
   * library invokes it count as user calls.
   *
   * With neither `resolve` nor `read`, no argument is inspected, copied or
   * wrapped.
   */
  resolve?(value: unknown, site: ResolveSite): unknown;
  /**
   * Optional, for a host that traces parameters: a value user code read from
   * evaluated geometry (bounding boxes, measurements, curve and face point
   * queries, `UVBounds`, lengths, areas, volumes, distances). The return
   * value is handed to user code in its place, so a tracer can return an
   * opaque scalar. `op` is `Class.member`, `get:Class.member` or the
   * exported function name. Never called for a read the library makes
   * itself.
   *
   * Closure rule: besides the evaluated-geometry queries above, every member
   * or free function that is not an operation and returns a number to user
   * code (itself, or inside arrays and plain objects, three levels deep)
   * reports its result here: `Vector.x`, `get:Plane.origin`'s components
   * through `get:Vector.x`, `polysideInnerRadius`. Reads are defined by
   * exclusion: the only members that do not report are those the tracer
   * declares modelled ({@link OperationCache.modelled}).
   */
  read?(op: string, receiver: object | undefined, value: unknown): unknown;
  /**
   * Optional, for a host that traces parameters: whether the tracer models
   * the member or free function `op` (same names as `read`'s) itself. For a
   * modelled call from user code the seam neither resolves the arguments
   * nor reports the result: the implementation runs, as library code, with
   * the values user code passed, and the tracer answers for it (for
   * example by replacing the export, or by its scalars' own arithmetic).
   * Only a member or function that is not an operation can be modelled.
   */
  modelled?(op: string): boolean;
}

/** Where `OperationCache.resolve` is called. */
export interface ResolveSite {
  /**
   * `Class.member`, `set:Class.member`, `new Class`, the exported function
   * name, or `callback:<op>` for a value a user callback returned.
   */
  readonly op: string;
  /** Argument position; `-1` for a callback's return value. */
  readonly index: number;
}

let activeCache: OperationCache | undefined;
let depth = 0;
/** Counts the operations handed to a cache; see {@link _currentOperation}. */
let operationSerial = 0;
let currentOperation: number | undefined;

/**
 * The operation user code called that the installed cache is handling now
 * (a number no other one had), or `undefined` outside one.
 *
 * @ignore Used by operationCache.ts.
 */
export function _currentOperation(): number | undefined {
  return currentOperation;
}
/**
 * Resolution and reads apply to user code only: code that runs at
 * `userDepth` (0, or the depth at which the library invoked a user
 * callback) while no call from user code to a member or function that is
 * not an operation is running (`quiet`). Neither counter changes how
 * operations are routed.
 */
let userDepth = 0;
let quiet = 0;

/** Whether `cache` traces parameters (has `resolve` or `read`). */
export const _isTracingCache = (
  cache: OperationCache | undefined
): cache is OperationCache =>
  cache !== undefined &&
  (cache.resolve !== undefined || cache.read !== undefined);

/**
 * Whether the installed cache traces and the current call comes from user
 * code.
 *
 * @ignore Used by operationCache.ts.
 */
export function _tracingUserCall(): boolean {
  return _isTracingCache(activeCache) && depth === userDepth && quiet === 0;
}

/**
 * Runs the library code of a call that user code made to a member or
 * function that is not an operation: the calls it makes are not user calls.
 *
 * @ignore Used by operationCache.ts.
 */
export function _libraryCall<T>(fn: () => T): T {
  quiet += 1;
  try {
    return fn();
  } finally {
    quiet -= 1;
  }
}

/** Runs a user callback that the library invoked: its calls are user calls. */
const asUserCode = <T>(fn: () => T): T => {
  const savedUserDepth = userDepth;
  const savedQuiet = quiet;
  userDepth = depth;
  quiet = 0;
  try {
    return fn();
  } finally {
    userDepth = savedUserDepth;
    quiet = savedQuiet;
  }
};

// eslint-disable-next-line @typescript-eslint/ban-types
const scopedCallbacks = new WeakMap<Function, Function>();
const isPlainObject = (value: object): boolean => {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/**
 * Wraps the functions in `value` (itself, or inside arrays and plain
 * objects, three levels deep) so that the library's calls to them run as
 * user code. Returns `value` itself when it holds no function.
 */
const scopeCallbacks = (value: unknown, level = 0): unknown => {
  if (typeof value === "function") {
    const known = scopedCallbacks.get(value);
    if (known) return known;
    const callback = value as (...args: unknown[]) => unknown;
    const scoped = function (this: unknown, ...args: unknown[]): unknown {
      return asUserCode(() => callback.apply(this, args));
    };
    Object.defineProperty(scoped, "name", { value: callback.name });
    Object.defineProperty(scoped, "length", { value: callback.length });
    scopedCallbacks.set(value, scoped);
    scopedCallbacks.set(scoped, scoped);
    return scoped;
  }
  if (level >= 3 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const scoped = scopeCallbacks(item, level + 1);
      if (scoped !== item) changed = true;
      return scoped;
    });
    return changed ? out : value;
  }
  if (!isPlainObject(value)) return value;
  let out: Record<string, unknown> | undefined;
  for (const [key, item] of Object.entries(value)) {
    const scoped = scopeCallbacks(item, level + 1);
    if (scoped !== item) {
      out ??= { ...(value as Record<string, unknown>) };
      out[key] = scoped;
    }
  }
  return out ?? value;
};

/**
 * Resolves the arguments of a call from user code through the installed
 * cache's `resolve`, and scopes the callbacks among them (see
 * {@link OperationCache.resolve}). Returns `args` itself when the cache does
 * not trace, when the call does not come from user code, or when nothing
 * changed.
 *
 * @ignore Used by operationCache.ts.
 */
export function _resolveArgs(
  op: string,
  args: readonly unknown[]
): readonly unknown[] {
  const cache = activeCache;
  if (!_isTracingCache(cache) || depth !== userDepth || quiet !== 0)
    return args;
  let changed = false;
  const out = args.map((value, index) => {
    const plain = scopeCallbacks(
      cache.resolve ? cache.resolve(value, { op, index }) : value
    );
    if (plain !== value) changed = true;
    return plain;
  });
  return changed ? out : args;
}

/**
 * Resolves a value a user callback returned to the library. Called where the
 * library invokes the callback, inside the operation that took it.
 *
 * @ignore
 */
export function _resolveReturn<T>(op: string, value: T): T {
  const cache = activeCache;
  return cache?.resolve
    ? (scopeCallbacks(
        cache.resolve(value, { op: `callback:${op}`, index: -1 })
      ) as T)
    : value;
}

/**
 * `callback` itself when the installed cache has no `resolve`, otherwise a
 * function that calls it and resolves what it returns (see
 * {@link _resolveReturn}).
 *
 * @ignore
 */
export function _resolvingCallback<F extends (...args: any[]) => unknown>(
  op: string,
  callback: F
): F {
  if (!activeCache?.resolve) return callback;
  return function (this: unknown, ...args: unknown[]): unknown {
    return _resolveReturn(op, callback.apply(this, args));
  } as F;
}

/**
 * Hands a value user code read from evaluated geometry to the cache's `read`
 * and returns what user code receives.
 *
 * @ignore Used by operationCache.ts.
 */
export function _readValue<T>(
  op: string,
  receiver: object | undefined,
  value: T
): T {
  const cache = activeCache;
  return cache?.read && depth === userDepth && quiet === 0
    ? (cache.read(op, receiver, value) as T)
    : value;
}

/**
 * Whether the installed tracer declares `op` modelled (see
 * {@link OperationCache.modelled}).
 *
 * @ignore Used by operationCache.ts.
 */
export function _isModelled(op: string): boolean {
  return activeCache?.modelled?.(op) === true;
}

/**
 * Whether `value` is a number or holds one inside arrays or plain objects,
 * three levels deep: what the closure rule reports.
 *
 * @ignore Used by operationCache.ts.
 */
export function _holdsNumber(value: unknown, level = 0): boolean {
  if (typeof value === "number") return true;
  if (level >= 3 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value))
    return value.some((item) => _holdsNumber(item, level + 1));
  if (!isPlainObject(value)) return false;
  return Object.values(value).some((item) => _holdsNumber(item, level + 1));
}

/** @ignore Used by operationCache.ts. */
export function _setActiveOperationCache(
  cache: OperationCache | undefined
): void {
  if (depth !== 0)
    throw new Error(
      "The operation cache cannot be changed while an operation runs"
    );
  activeCache = cache;
}

/** The installed operation cache, if any. */
export function getOperationCache(): OperationCache | undefined {
  return activeCache;
}

/**
 * The installed cache if the current call comes from user code (not from
 * inside another operation).
 *
 * @ignore
 */
export function _topLevelCache(): OperationCache | undefined {
  return depth === 0 ? activeCache : undefined;
}

/**
 * Runs `fn` as library-internal work: the routed API it calls passes straight
 * through to the implementation. A cache uses it for its own calls into
 * Replicad (cloning a kept result, reading a value).
 */
export function bypassOperationCache<T>(fn: () => T): T {
  depth += 1;
  try {
    return fn();
  } finally {
    depth -= 1;
  }
}

/**
 * Runs a user callback that an operation invokes and whose result feeds the
 * operation (a sweep factory): the calls it makes are user calls again.
 *
 * @ignore
 */
export function _userCallback<T>(fn: () => T): T {
  const saved = depth;
  const savedUserDepth = userDepth;
  const savedQuiet = quiet;
  depth = 0;
  userDepth = 0;
  quiet = 0;
  try {
    return fn();
  } finally {
    depth = saved;
    userDepth = savedUserDepth;
    quiet = savedQuiet;
  }
}

/**
 * Calls the cache for an operation made by user code. Calls `compute`
 * directly inside another operation or with no cache installed.
 *
 * @ignore
 */
export function _runOperation<T>(
  request: Omit<
    OperationRequest<T>,
    "compute" | "freshState" | "consume" | "resolved"
  > & {
    resolved?: readonly unknown[];
    compute(): T;
    freshState?: () => readonly unknown[] | undefined;
    consume?: () => void;
  }
): T {
  const cache = activeCache;
  if (!cache) return request.compute();
  if (depth > 0) return bypassOperationCache(request.compute);
  const { compute, freshState, consume } = request;
  const outer = currentOperation;
  operationSerial += 1;
  currentOperation = operationSerial;
  try {
    return cache.operation({
      ...request,
      resolved: request.resolved ?? request.args,
      compute: () => bypassOperationCache(compute),
      freshState: freshState && (() => bypassOperationCache(freshState)),
      consume: consume && (() => bypassOperationCache(consume)),
    });
  } finally {
    currentOperation = outer;
  }
}

/**
 * Hands the cache the remainder of the current operation once its callback
 * has run. Calls `compute` directly unless the current operation was called by
 * user code with a cache installed.
 *
 * @ignore
 */
export function _runStep<T>(request: OperationStep<T>): T {
  const cache = activeCache;
  if (!cache || depth !== 1) return request.compute();
  const { values, consume } = request;
  return cache.step({
    ...request,
    values: () => bypassOperationCache(values),
    consume: consume && (() => bypassOperationCache(consume)),
  });
}

/**
 * Whether `_runStep` will hand a step to the cache: lets an operation skip
 * the copies a step needs.
 *
 * @ignore
 */
export function _stepWanted(): boolean {
  return activeCache !== undefined && depth === 1;
}

/**
 * Positions of `elements` in the enumeration of `kind` sub shapes of `owner`
 * (the order of `iterTopo`, which the `edges` and `faces` getters use), or
 * `undefined` if one of them is not a sub shape of `owner`.
 */
export function elementOrdinals(
  owner: TopoDS_Shape,
  kind: "edge" | "face" | "wire" | "solid" | "vertex",
  elements: readonly TopoDS_Shape[]
): number[] | undefined {
  const oc = getOC();
  const index = new Map<number, Array<[TopoDS_Shape, number]>>();
  // `iterTopo` hands over each handle it yields: delete them all once read.
  const owned: TopoDS_Shape[] = [];
  try {
    let position = 0;
    for (const item of iterTopo(owner, kind)) {
      owned.push(item);
      const hash = oc.ReplicadShapeHasher.HashCode(item, HASH_CODE_MAX);
      const bucket = index.get(hash);
      if (bucket) bucket.push([item, position]);
      else index.set(hash, [[item, position]]);
      position += 1;
    }
    const result: number[] = [];
    for (const element of elements) {
      const bucket = index.get(
        oc.ReplicadShapeHasher.HashCode(element, HASH_CODE_MAX)
      );
      const found = bucket?.find(([candidate]) => candidate.IsSame(element));
      if (!found) return undefined;
      result.push(found[1]);
    }
    return _libraryMade(result);
  } finally {
    owned.forEach((item) => item.delete());
  }
}

type Wrapped = { wrapped: TopoDS_Shape };
const raw = (value: TopoDS_Shape | Wrapped): TopoDS_Shape =>
  "wrapped" in value ? value.wrapped : value;

/** @ignore Ordinals of selected sub shapes of `owner`, for a step. */
export function _selectedOrdinals(
  owner: Wrapped,
  kind: "edge" | "face",
  elements: readonly (TopoDS_Shape | Wrapped)[]
): number[] | undefined {
  return elementOrdinals(owner.wrapped, kind, elements.map(raw));
}

/** @ignore Step values of a fillet: selected edge ordinals and their radii. */
export function _selectedEdgeValues(
  owner: Wrapped,
  selected: readonly { edge: TopoDS_Shape; radius: unknown }[]
): unknown[] | undefined {
  const ordinals = _selectedOrdinals(
    owner,
    "edge",
    selected.map(({ edge }) => edge)
  );
  return (
    ordinals &&
    _libraryMade([ordinals, _libraryMade(selected.map(({ radius }) => radius))])
  );
}

/**
 * @ignore Step values of a chamfer: edge ordinals, then per edge the face
 * ordinal (or null) and the remaining configuration.
 */
export function _selectedChamferValues(
  owner: Wrapped,
  configs: readonly Record<string, unknown>[]
): unknown[] | undefined {
  const edges = _selectedOrdinals(
    owner,
    "edge",
    configs.map((config) => config.edge as TopoDS_Shape | Wrapped)
  );
  if (!edges) return undefined;
  const values: unknown[] = _libraryMade([edges]);
  for (const config of configs) {
    const { edge: _edge, face, ...rest } = config;
    let faceOrdinal: number[] | null = null;
    if (face) {
      const found = _selectedOrdinals(owner, "face", [face as Wrapped]);
      if (!found) return undefined;
      faceOrdinal = found;
    }
    values.push(_libraryMade([faceOrdinal, _libraryMade(rest)]));
  }
  return values;
}

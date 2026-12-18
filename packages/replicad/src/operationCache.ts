/**
 * Operation cache seam: installation and routing.
 *
 * Replicad itself caches nothing. A host installs an {@link OperationCache}
 * with {@link setOperationCache}; while it is installed, every routed public
 * operation (see operationEffects.ts) calls it with a lazy description of the
 * operation and a callback that performs it, and the cache decides whether to
 * run the callback or return an equivalent value it computed before.
 *
 * A cache that traces parameters also has `resolve` and `read` (see
 * {@link OperationCache.resolve}). For such a cache, the members that are not
 * operations (finder clauses, `Vector`, `Plane`, queries) and the unrouted
 * free functions resolve their arguments too, and evaluated-geometry reads
 * report their values.
 *
 * With no cache installed nothing here runs: the prototypes hold their
 * original members (routing is installed by `setOperationCache` and removed
 * when the cache is), and an exported free function or routed constructor
 * reads one module variable before calling its implementation with the same
 * arguments.
 */
import type { TopoDS_Shape } from "replicad-opencascadejs";
import {
  _holdsNumber,
  _isModelled,
  _isTracingCache,
  _libraryCall,
  _readValue,
  _resolveArgs,
  _runOperation,
  _setActiveOperationCache,
  _topLevelCache,
  _tracingUserCall,
  bypassOperationCache,
  elementOrdinals,
  getOperationCache,
  type OperationCache,
} from "./operationCacheHook";
import {
  classEffects,
  finderClauses,
  functionEffects,
  ROUTED_CONSTRUCTORS,
  ROUTED_FUNCTION_NAMES,
  type ClassEffects,
  type FunctionEffects,
} from "./operationEffects";
import { Shape, isShape3D, isWire } from "./shapes";
import { Finder } from "./finders/definitions";
import { Plane, Vector } from "./geom";
import { Finder3d } from "./finders/generic3dfinder";
import { EdgeFinder } from "./finders/edgeFinder";
import { FaceFinder } from "./finders/faceFinder";
import { CornerFinder } from "./finders/cornerFinder";
import * as shapeHelpers from "./shapeHelpers";
import { makeBaseBox } from "./shortcuts";
import * as addThickness from "./addThickness";
import * as drawModule from "./draw";
import * as cannedSketches from "./sketches/cannedSketches";
import * as extrudeUntilModule from "./sketches/extrudeUntil";
import * as textModule from "./text";
import * as cannedBlueprints from "./blueprints/cannedBlueprints";
import * as boolean2D from "./blueprints/boolean2D";
import * as booleanOperations from "./blueprints/booleanOperations";
import { makeProjectedEdges } from "./projection/makeProjectedEdges";
import * as geom from "./geom";
import * as geomHelpers from "./geomHelpers";
import * as findersModule from "./finders";
import * as measureShape from "./measureShape";
import { isProjectionPlane, lookFromPlane } from "./projection/ProjectionCamera";
import { axis2d } from "./lib2d";
import { organiseBlueprints } from "./blueprints";
import { createAssembly, exportSTEP } from "./export/assemblyExporter";

type Restore = () => void;
let restores: Restore[] = [];
/** What is installed on the prototypes: nothing, routing, or routing and tracing. */
let installed: "routing" | "tracing" | undefined;

const deleteReceiver = (receiver: { delete(): void }): void =>
  receiver.delete();

/**
 * Evaluated-geometry queries, by member name, whose results user code
 * receives through `OperationCache.read`: methods and getters of shapes,
 * bounding boxes, curves, physical properties and distance queries. With the
 * four `measure*` functions they are the reads a tracer sees. `repr` is not
 * one: it returns a string.
 */
export const GEOMETRY_READS: ReadonlySet<string> = new Set(
  (
    "boundingBox center normalAt pointOnSurface uvCoordinates UVBounds " +
    "startPoint endPoint pointAt tangentAt bounds width height depth volume " +
    "area centerOfMass length firstPoint lastPoint distanceBetween distanceTo"
  ).split(" ")
);

/**
 * What a member or function that is not an operation hands back to user code
 * under the closure rule: a geometry read (`listed`), or any result holding a
 * number, goes through `read`.
 */
const closeRead = (
  op: string,
  receiver: object | undefined,
  value: unknown,
  listed: boolean
): unknown =>
  listed || _holdsNumber(value) ? _readValue(op, receiver, value) : value;

/**
 * A member that is not an operation, for a tracing cache: called from user
 * code, it resolves its arguments, runs the implementation as library code,
 * and reports its result through `read` when it is a geometry read or holds
 * a number (the closure rule), unless the tracer models the member.
 */
const userMember = (
  op: string,
  original: (...args: unknown[]) => unknown,
  reads: boolean
) =>
  function (this: object, ...args: unknown[]): unknown {
    if (!_tracingUserCall()) return original.apply(this, args);
    if (_isModelled(op)) return _libraryCall(() => original.apply(this, args));
    const resolved = _resolveArgs(op, args) as unknown[];
    const value = _libraryCall(() => original.apply(this, resolved));
    return closeRead(op, this, value, reads);
  };

const instrumentClass = (definition: ClassEffects, tracing: boolean): void => {
  // Described classes are instrumented only for a tracing cache, to resolve
  // arguments and report geometry reads.
  if (!definition.routed && !tracing) return;
  const prototype = definition.target.prototype as Record<string, unknown>;
  const unrouted = new Set(definition.unrouted ?? []);

  const replace = (key: string, descriptor: PropertyDescriptor): void => {
    const original = Object.getOwnPropertyDescriptor(prototype, key)!;
    Object.defineProperty(prototype, key, descriptor);
    restores.push(() => Object.defineProperty(prototype, key, original));
  };

  for (const key of Object.getOwnPropertyNames(prototype)) {
    if (key === "constructor" || key.startsWith("_")) continue;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, key)!;
    const op = `${definition.op}.${key}`;
    const reads = GEOMETRY_READS.has(key);

    if (typeof descriptor.value === "function") {
      const original = descriptor.value as (...args: unknown[]) => unknown;
      if (unrouted.has(key) || !definition.routed) {
        if (tracing)
          replace(key, { ...descriptor, value: userMember(op, original, reads) });
        continue;
      }
      const effect = definition.members[key];
      const finderArgs = definition.finderArgs?.[key];
      const deterministicErrors =
        definition.deterministicErrors?.includes(key) || undefined;
      const consumeMember =
        effect === "consumes"
          ? definition.consume?.[key] ??
            ((receiver: { delete(): void }) => deleteReceiver(receiver))
          : definition.releases?.[key];
      const freshState = definition.freshState;
      const routed = function (this: object, ...args: unknown[]): unknown {
        // Traced scalars become plain values here, before `compute` closes
        // over them: the implementation sees what an untraced build sees.
        const resolved = _resolveArgs(op, args) as unknown[];
        const value = _runOperation({
          op,
          effect,
          receiver: this,
          args,
          resolved,
          finderArgs,
          deterministicErrors,
          freshState: freshState && (() => freshState(this)),
          compute: () => original.apply(this, resolved),
          consume: consumeMember && (() => consumeMember(this, resolved)),
        });
        return reads ? _readValue(op, this, value) : value;
      };
      replace(key, { ...descriptor, value: routed });
      continue;
    }

    let { get, set } = descriptor;
    let changed = false;
    const kind = definition.elementGetters?.[key];
    if (get && kind) {
      const getter = get;
      get = function (this: object): unknown {
        const elements = getter.call(this) as object[];
        _topLevelCache()?.elements(this, kind, elements, () =>
          bypassOperationCache(() =>
            elementOrdinals(
              (this as Shape<TopoDS_Shape>).wrapped,
              kind as "edge",
              elements.map((element) => (element as Shape<TopoDS_Shape>).wrapped)
            )
          )
        );
        return elements;
      };
      changed = true;
    } else if (get && definition.routedGetters?.includes(key)) {
      const getter = get;
      const getOp = `get:${op}`;
      const effect = definition.members[key];
      const consumeGetter = definition.consume?.[key];
      get = function (this: object): unknown {
        return _runOperation({
          op: getOp,
          effect,
          receiver: this,
          args: [],
          compute: () => getter.call(this),
          consume: consumeGetter && (() => consumeGetter(this, [])),
        });
      };
      changed = true;
    }
    if (get && tracing) {
      // Every getter user code reads runs as library code; a geometry read,
      // or any value holding a number, reports it (the closure rule).
      const getter = get;
      const getOp = `get:${op}`;
      get = function (this: object): unknown {
        if (!_tracingUserCall()) return getter.call(this);
        const value = _libraryCall(() => getter.call(this));
        return _isModelled(getOp) ? value : closeRead(getOp, this, value, reads);
      };
      changed = true;
    }
    if (set && definition.routed && !unrouted.has(`set:${key}`)) {
      // A setter changes its receiver: route it so its identity advances.
      const setter = set;
      const setOp = `set:${op}`;
      set = function (this: object, value: unknown): void {
        const resolved = _resolveArgs(setOp, [value]);
        _runOperation({
          op: setOp,
          effect: "mutates",
          receiver: this,
          args: [value],
          resolved,
          compute: () => setter.call(this, resolved[0]),
        });
      };
      changed = true;
    } else if (set && tracing) {
      const setter = set;
      const setOp = `set:${op}`;
      set = function (this: object, value: unknown): void {
        if (!_tracingUserCall()) return setter.call(this, value);
        const [resolved] = _resolveArgs(setOp, [value]);
        _libraryCall(() => setter.call(this, resolved));
      };
      changed = true;
    }
    if (changed) replace(key, { ...descriptor, get, set });
  }
};

const instrumentFinders = (): void => {
  const prototype = Finder.prototype as unknown as Record<string, unknown>;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "find")!;
  const original = descriptor.value as (...args: unknown[]) => unknown;
  const routed = function (this: object, ...args: unknown[]): unknown {
    const result = original.apply(this, args);
    const cache = _topLevelCache();
    const owner = args[0];
    const kind =
      this instanceof EdgeFinder
        ? "edge"
        : this instanceof FaceFinder
        ? "face"
        : undefined;
    if (cache && kind && owner instanceof Shape) {
      const elements = (
        Array.isArray(result) ? result : [result]
      ) as Shape<TopoDS_Shape>[];
      cache.elements(owner, kind, elements, () =>
        bypassOperationCache(() =>
          elementOrdinals(
            owner.wrapped,
            kind,
            elements.map((element) => element.wrapped)
          )
        )
      );
    }
    return result;
  };
  Object.defineProperty(prototype, "find", { ...descriptor, value: routed });
  restores.push(() => Object.defineProperty(prototype, "find", descriptor));
};

/**
 * One clause user code called on a finder: its name, its arguments as they
 * ran (see {@link finderClauseLog}) and the finder's filter count once it
 * had run.
 */
export type FinderClause = readonly [
  name: string,
  args: readonly unknown[],
  filters: number
];

/**
 * A finder's log: its clauses, its filter count after the last one, and
 * checks that what the log assumes unchanged (arrays the library keeps,
 * finders a combinator built) still is.
 */
type ClauseRecord = {
  readonly clauses: readonly FinderClause[];
  readonly filters: number;
  readonly checks: readonly (() => boolean)[];
};

/**
 * Clause logs of finder instances, kept while a cache is installed. `false`
 * once the finder took a predicate (`when`), a clause threw, it was deleted
 * or it was seen to differ from its log.
 */
const clauseLogs = new WeakMap<object, ClauseRecord | false>();
/**
 * Finders inside a value clause: a clause the library calls inside another
 * one on the same finder (`inPlane` calls `parallelTo`) is part of it and is
 * not logged. Clauses on other finders are.
 */
const inClause = new Set<object>();

type FinderState = {
  filters: readonly unknown[];
  _resources: unknown;
};

const filterCount = (finder: object): number | undefined => {
  const { filters } = finder as unknown as Partial<FinderState>;
  return Array.isArray(filters) ? filters.length : undefined;
};

/**
 * The log of a finder, or `false` when it does not describe the finder: the
 * finder's filter count must be the log's plus `added` (the filter a
 * combinator just pushed) and every check must hold. A finder no clause has
 * changed gets an empty log.
 */
const recordOf = (finder: object, added = 0): ClauseRecord | false => {
  let record = clauseLogs.get(finder);
  if (record === undefined) {
    const state = finder as unknown as Partial<FinderState>;
    if (filterCount(finder) !== 0 || state._resources == null) return false;
    record = { clauses: [], filters: 0, checks: [] };
    clauseLogs.set(finder, record);
  }
  if (record === false) return false;
  if (
    filterCount(finder) !== record.filters + added ||
    !record.checks.every((check) => check())
  ) {
    clauseLogs.set(finder, false);
    return false;
  }
  return record;
};

/**
 * An argument as the clause ran with it, by value: a `Vector` becomes its
 * coordinates and a `Plane` its origin and directions, so a later change to
 * the object does not change the log (the library copies both). An array is
 * copied, and since the library may keep it (`inList`), a check that it is
 * unchanged is added. Anything else is kept as it is.
 */
const snapshotArgument = (
  value: unknown,
  checks: (() => boolean)[]
): unknown => {
  if (value instanceof Vector) return Object.freeze([value.x, value.y, value.z]);
  if (value instanceof Plane)
    return Object.freeze({
      origin: snapshotArgument(value.origin, checks),
      xDir: snapshotArgument(value.xDir, checks),
      zDir: snapshotArgument(value.zDir, checks),
    });
  if (Array.isArray(value)) {
    const items = [...value];
    checks.push(
      () =>
        value.length === items.length &&
        items.every((item, index) => value[index] === item)
    );
    return Object.freeze(items.map((item) => snapshotArgument(item, checks)));
  }
  return value;
};

/**
 * Records the clauses called on finder instances while a cache is installed
 * (see {@link finderClauseLog}). Installed innermost, so a tracing cache's
 * resolution runs first and the log holds the values the clauses ran with.
 */
const instrumentFinderClauses = (): void => {
  const values = new Set<string>(finderClauses.value);
  const predicates = new Set<string>(finderClauses.predicate);
  for (const target of [Finder, Finder3d, EdgeFinder, FaceFinder, CornerFinder]) {
    const prototype = target.prototype as unknown as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(prototype)) {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, key)!;
      if (typeof descriptor.value !== "function") continue;
      const original = descriptor.value as (...args: unknown[]) => unknown;
      let value: (this: object, ...args: unknown[]) => unknown;
      if (values.has(key) || predicates.has(key)) {
        // No user code runs inside a value clause.
        value = function (this: object, ...args: unknown[]): unknown {
          if (inClause.has(this)) return original.apply(this, args);
          const before = recordOf(this);
          const checks: (() => boolean)[] = [];
          const logged =
            before === false || predicates.has(key)
              ? undefined
              : bypassOperationCache(() =>
                  args.map((arg) => snapshotArgument(arg, checks))
                );
          inClause.add(this);
          let result: unknown;
          try {
            result = original.apply(this, args);
          } catch (error) {
            clauseLogs.set(this, false);
            throw error;
          } finally {
            inClause.delete(this);
          }
          const filters = filterCount(this);
          if (before === false || logged === undefined || filters === undefined)
            clauseLogs.set(this, false);
          else
            clauseLogs.set(this, {
              clauses: [...before.clauses, [key, logged, filters]],
              filters,
              checks: [...before.checks, ...checks],
            });
          return result;
        };
      } else if (key === "and") {
        // `and` runs its callbacks on the finder itself: their clauses are
        // logged on it as they run, and `and` adds nothing of its own.
        value = function (this: object, ...args: unknown[]): unknown {
          try {
            return original.apply(this, args);
          } catch (error) {
            clauseLogs.set(this, false);
            throw error;
          }
        };
      } else if (key === "not" || key === "either") {
        // The callbacks build new finders, whose clauses are logged on them;
        // the combinator is logged with those logs as they are when each
        // callback returns, and checked unchanged whenever it is read.
        value = function (this: object, ...args: unknown[]): unknown {
          if (inClause.has(this)) return original.apply(this, args);
          const built: { finder: object; record: ClauseRecord | false }[] = [];
          const capture =
            (callback: unknown) =>
            (finder: object, ...rest: unknown[]): unknown => {
              const returned = (callback as (...a: unknown[]) => unknown)(
                finder,
                ...rest
              );
              built.push({ finder, record: recordOf(finder) });
              return returned;
            };
          const [callbacks, ...rest] = args;
          const wrapped = Array.isArray(callbacks)
            ? callbacks.map((callback) =>
                typeof callback === "function" ? capture(callback) : callback
              )
            : typeof callbacks === "function"
            ? capture(callbacks)
            : callbacks;
          const before = recordOf(this);
          let result: unknown;
          try {
            result = original.apply(this, [wrapped, ...rest]);
          } catch (error) {
            clauseLogs.set(this, false);
            throw error;
          }
          const expected = Array.isArray(callbacks) ? callbacks.length : 1;
          const after = before === false ? false : recordOf(this, 1);
          const filters = filterCount(this);
          if (
            after === false ||
            filters === undefined ||
            built.length !== expected ||
            built.some(({ record }) => record === false)
          ) {
            clauseLogs.set(this, false);
            return result;
          }
          const logs = built.map(({ record }) => (record as ClauseRecord).clauses);
          clauseLogs.set(this, {
            clauses: [...after.clauses, [key, logs, filters]],
            filters,
            checks: [
              ...after.checks,
              ...built.map(
                ({ finder, record }) =>
                  () =>
                    recordOf(finder) === record
              ),
            ],
          });
          return result;
        };
      } else if (key === "clone") {
        value = function (this: object, ...args: unknown[]): unknown {
          const copy = original.apply(this, args);
          if (copy !== null && typeof copy === "object")
            clauseLogs.set(copy, recordOf(this));
          return copy;
        };
      } else if (key === "delete") {
        value = function (this: object, ...args: unknown[]): unknown {
          clauseLogs.set(this, false);
          return original.apply(this, args);
        };
      } else continue;
      Object.defineProperty(prototype, key, { ...descriptor, value });
      restores.push(() => Object.defineProperty(prototype, key, descriptor));
    }
  }
};

/**
 * @ignore Seam for an operation cache; user code has no use for it.
 *
 * The clauses user code called on a finder instance, in order, for a cache
 * that describes a finder passed inside an argument
 * (`fillet({ filter: new EdgeFinder().inDirection("Z"), radius })`) by its
 * clauses instead of its object identity.
 *
 * Each clause carries its arguments as it ran with them, by value: a
 * `Vector` as its coordinates, a `Plane` as `{ origin, xDir, zDir }`, arrays
 * copied. `and` is not logged: the clauses its callbacks call on the finder
 * are. `not` and `either` carry, in place of their callbacks, the clause logs
 * of the finders the callbacks built, one for each. Each clause also
 * carries the finder's filter count after it ran; the last one equals the
 * finder's filter count whenever a log is returned.
 *
 * `undefined` when the clauses cannot describe the finder: it is not a
 * finder, it took a predicate (`when`), a clause threw, it was deleted, it
 * was changed while no cache was installed (clauses are recorded only while
 * one is), or it, an array a clause kept, or a finder a combinator built
 * changed in a way its log does not show.
 *
 * Values are as the clause wrapper received them. With a tracing cache that
 * resolves user arguments before the library runs (every finder clause
 * today, since no tracer models them), they are resolved values. A tracer
 * that declared `Finder.*` modelled would skip that resolution, and the log
 * would hold the traced values.
 */
export const finderClauseLog = (
  finder: unknown
): readonly FinderClause[] | undefined => {
  if (!(finder instanceof Finder)) return undefined;
  const record = recordOf(finder);
  return record === false ? undefined : record.clauses;
};

/**
 * Installs an operation cache, or removes it with `undefined`, and returns the
 * one installed before.
 *
 * Routing is installed on the prototypes of the routed classes when a cache
 * is installed and removed when it is: with no cache, every member is the
 * original function. Replacing one cache with another keeps the routing.
 * Whether a cache traces (has `resolve` or `read`) is read when it is
 * installed; replacing a cache with one that differs in this reinstalls the
 * routing.
 */
export function setOperationCache(
  cache: OperationCache | undefined
): OperationCache | undefined {
  const previous = getOperationCache();
  // Throws while an operation runs, before anything is changed.
  _setActiveOperationCache(previous);
  const wanted = cache
    ? _isTracingCache(cache)
      ? "tracing"
      : "routing"
    : undefined;
  if (wanted !== installed) {
    restores.reverse().forEach((restore) => restore());
    restores = [];
    if (wanted) {
      const tracing = wanted === "tracing";
      instrumentFinderClauses();
      classEffects().forEach((definition) =>
        instrumentClass(definition, tracing)
      );
      instrumentFinders();
    }
    installed = wanted;
  }
  _setActiveOperationCache(cache);
  return previous;
}

// ---------------------------------------------------------------------------
// Exported free functions and constructors. index.ts exports these under the
// original names; library-internal callers keep calling the implementations.
// ---------------------------------------------------------------------------

/** @ignore Exported for tests. */
export const routeFunction = <F extends (...args: any[]) => any>(
  op: string,
  original: F,
  effects: FunctionEffects = { effect: "pure", routed: true }
): F => {
  const { effect, consume, returnsBuilder } = effects;
  const routed = function (this: unknown): ReturnType<F> {
    // No cache: call the implementation with the same arguments object,
    // without copying them or building a request.
    // eslint-disable-next-line prefer-rest-params
    if (!getOperationCache()) return original.apply(this, arguments as any);
    // eslint-disable-next-line prefer-rest-params
    const args = Array.prototype.slice.call(arguments) as Parameters<F>;
    const resolved = _resolveArgs(op, args) as Parameters<F>;
    return _runOperation({
      op,
      effect,
      receiver: undefined,
      args,
      resolved,
      returnsBuilder,
      compute: () => original(...resolved),
      consume: consume && (() => consume(resolved)),
    });
  };
  // Keep the implementation's name and arity.
  Object.defineProperty(routed, "name", { value: original.name || op });
  Object.defineProperty(routed, "length", { value: original.length });
  return routed as F;
};

/**
 * A free function that is not an operation, for a tracing cache: called from
 * user code, it resolves its arguments, runs as library code and reports its
 * result through `read` when `reads` (a geometry measurement) or when the
 * result holds a number (the closure rule), unless the tracer models it.
 * Otherwise it calls the implementation with the same arguments.
 *
 * @ignore Exported for tests.
 */
export const traceFunction = <F extends (...args: any[]) => any>(
  op: string,
  original: F,
  reads = false
): F => {
  const traced = function (this: unknown): ReturnType<F> {
    // eslint-disable-next-line prefer-rest-params
    if (!_tracingUserCall()) return original.apply(this, arguments as any);
    // eslint-disable-next-line prefer-rest-params
    const args = Array.prototype.slice.call(arguments);
    if (_isModelled(op)) return _libraryCall(() => original.apply(this, args));
    const resolved = _resolveArgs(op, args) as unknown[];
    const value = _libraryCall(() => original.apply(this, resolved));
    return closeRead(op, undefined, value, reads) as ReturnType<F>;
  };
  Object.defineProperty(traced, "name", { value: original.name || op });
  Object.defineProperty(traced, "length", { value: original.length });
  return traced as F;
};

/**
 * Routes a constructor for a tracing cache: `new <op>(...)` from user code
 * resolves its arguments (site `new <op>`) and runs the constructor body as
 * library code, so the library's own member calls in it are neither reported
 * through `read` nor fed opaque values. index.ts exports every public class
 * through it under the class's name. `instanceof`, statics, `prototype` and
 * subclassing are those of the class: the proxy only traps construction, and
 * an instance's `constructor` is the class. With no tracing cache it
 * constructs with the same arguments.
 *
 * The classes in `ROUTED_CONSTRUCTORS` wrap the values they are given without
 * making a kernel value (`new Sketch(wire)`, `new CompoundSketch(sketches)`).
 * With any cache installed, `new <op>(...)` from user code reaches
 * `OperationCache.operation` as the operation `new <op>`: effect `mutates`
 * with no receiver, so it always runs and a cache can identify the new object
 * by the call. With no cache it constructs with the same arguments.
 *
 * @ignore Exported for tests.
 */
export const routeConstructor = <C extends abstract new (...args: any) => any>(
  op: string,
  target: C
): C => {
  const operation = (ROUTED_CONSTRUCTORS as readonly string[]).includes(op);
  const proxy: C = new Proxy(target, {
    construct(constructor, args, newTarget) {
      // A routed operation (see ROUTED_CONSTRUCTORS): with any cache
      // installed, `new <op>` from user code reaches it as an operation of its
      // arguments. A subclass constructs as before.
      if (operation && newTarget === proxy && getOperationCache()) {
        const resolved = _resolveArgs(`new ${op}`, args) as unknown[];
        return _runOperation({
          op: `new ${op}`,
          effect: "mutates",
          receiver: undefined,
          args,
          resolved,
          compute: () => Reflect.construct(constructor, resolved, newTarget),
        });
      }
      if (!_tracingUserCall())
        return Reflect.construct(constructor, args, newTarget);
      const resolved = _resolveArgs(`new ${op}`, args) as unknown[];
      return _libraryCall(() =>
        Reflect.construct(constructor, resolved, newTarget)
      );
    },
  });
  return proxy;
};

const implementations = {
  ...shapeHelpers,
  ...addThickness,
  ...drawModule,
  ...cannedSketches,
  ...extrudeUntilModule,
  ...textModule,
  ...cannedBlueprints,
  ...boolean2D,
  ...booleanOperations,
  makeBaseBox,
  makeProjectedEdges,
};

type RoutedName = (typeof ROUTED_FUNCTION_NAMES)[number];

/** @ignore The routed free functions, exported by index.ts. */
export const routedFunctions = Object.fromEntries(
  ROUTED_FUNCTION_NAMES.map((name) => {
    const implementation = implementations[name];
    if (typeof implementation !== "function")
      throw new Error(`No implementation for routed function ${name}`);
    return [name, routeFunction(name, implementation, functionEffects[name])];
  })
) as unknown as { [K in RoutedName]: (typeof implementations)[K] };

/**
 * Unrouted free functions that take user values, for a tracing cache (see
 * {@link traceFunction}); `reads` are evaluated-geometry measurements.
 *
 * Not listed: raw OpenCascade handles (`cast`, `downcast`, `iterTopo`,
 * `shapeType`), configuration and memory helpers and the seam itself.
 *
 * `polysideInnerRadius` is a pure numeric helper. Under the closure rule it
 * resolves its arguments and reports its result through `read`, so the
 * dependency is never lost silently; a tracer that models it declares it
 * modelled, and the helper then runs with the scalars user code passed.
 */
const tracedImplementations = {
  asDir: geom.asDir,
  asPnt: geom.asPnt,
  makeAx1: geom.makeAx1,
  makeAx2: geom.makeAx2,
  makeAx3: geom.makeAx3,
  makeDirVector: geom.makeDirVector,
  makePln: geom.makePln,
  createNamedPlane: geom.createNamedPlane,
  resolveDirection: geom.resolveDirection,
  isPoint: geom.isPoint,
  makePlane: geomHelpers.makePlane,
  makePlaneFromFace: geomHelpers.makePlaneFromFace,
  translate: geomHelpers.translate,
  rotate: geomHelpers.rotate,
  mirror: geomHelpers.mirror,
  scale: geomHelpers.scale,
  getSingleFace: findersModule.getSingleFace,
  combineFinderFilters: findersModule.combineFinderFilters,
  atShapeExtremum: findersModule.atShapeExtremum,
  topMost: findersModule.topMost,
  bottomMost: findersModule.bottomMost,
  leftMost: findersModule.leftMost,
  rightMost: findersModule.rightMost,
  frontMost: findersModule.frontMost,
  backMost: findersModule.backMost,
  lookFromPlane,
  isProjectionPlane,
  axis2d,
  organiseBlueprints,
  polysideInnerRadius: cannedSketches.polysideInnerRadius,
  isShape3D,
  isWire,
  measureShapeLinearProperties: measureShape.measureShapeLinearProperties,
  measureShapeSurfaceProperties: measureShape.measureShapeSurfaceProperties,
  measureShapeVolumeProperties: measureShape.measureShapeVolumeProperties,
  exportSTEP,
  createAssembly,
};

const readImplementations = {
  measureVolume: measureShape.measureVolume,
  measureArea: measureShape.measureArea,
  measureLength: measureShape.measureLength,
  measureDistanceBetween: measureShape.measureDistanceBetween,
};

const traced = Object.fromEntries(
  Object.entries(tracedImplementations).map(([name, implementation]) => [
    name,
    traceFunction(name, implementation as (...args: any[]) => any),
  ])
) as unknown as typeof tracedImplementations;

/** @ignore Unrouted free functions that resolve for a tracing cache, exported by index.ts. */
export const tracedFunctions = {
  ...traced,
  // An alias of `resolveDirection`, and the same export.
  makeDirection: traced.resolveDirection as typeof geom.makeDirection,
  ...(Object.fromEntries(
    Object.entries(readImplementations).map(([name, implementation]) => [
      name,
      traceFunction(name, implementation as (...args: any[]) => any, true),
    ])
  ) as unknown as typeof readImplementations),
};

/** @ignore Names of the free functions that report through `read`. */
export const READ_FUNCTION_NAMES = Object.keys(readImplementations);

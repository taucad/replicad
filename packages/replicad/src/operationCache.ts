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
  _currentOperation,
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
import { Edge, Face, Shape, isShape3D, isWire } from "./shapes";
import { WrappingObj } from "./register";
import {
  Finder,
  PLANE_TO_DIR,
  constructedFinders,
} from "./finders/definitions";
import { Plane, Vector } from "./geom";
import { Finder3d } from "./finders/generic3dfinder";
import { isLibraryObject } from "./libraryObjects";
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

/**
 * Intrinsics the finder clause wrappers and checks use, taken when this module
 * loads, before any model runs: a model that replaces `Function.prototype.apply`
 * or `WeakMap.prototype.get` later does not reach them. Their originals are
 * also watched (see {@link takeMembers}), so such a replacement voids every
 * log, since the library itself uses them while it selects.
 */
const { apply, ownKeys } = Reflect;
const { getOwnPropertyDescriptor, getPrototypeOf } = Object;
const { isArray } = Array;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const weakMapDelete = WeakMap.prototype.delete;
const setHas = Set.prototype.has;
const setAdd = Set.prototype.add;
const setDelete = Set.prototype.delete;
const arraySlice = Array.prototype.slice;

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
    if (!_tracingUserCall()) return apply(original, this, args);
    if (_isModelled(op)) return _libraryCall(() => apply(original, this, args));
    const resolved = _resolveArgs(op, args) as unknown[];
    const value = _libraryCall(() => apply(original, this, resolved));
    return closeRead(op, this, value, reads);
  };

const instrumentClass = (definition: ClassEffects, tracing: boolean): void => {
  // Described classes are instrumented only for a tracing cache, to resolve
  // arguments and report geometry reads.
  if (!definition.routed && !tracing) return;
  const prototype = definition.target.prototype as Record<string, unknown>;
  const unrouted = new Set(definition.unrouted ?? []);

  const replace = (key: string, descriptor: PropertyDescriptor): void => {
    const original = getOwnPropertyDescriptor(prototype, key)!;
    Object.defineProperty(prototype, key, descriptor);
    restores.push(() => Object.defineProperty(prototype, key, original));
  };

  for (const key of Object.getOwnPropertyNames(prototype)) {
    if (key === "constructor" || key.startsWith("_")) continue;
    const descriptor = getOwnPropertyDescriptor(prototype, key)!;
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
          compute: () => apply(original, this, resolved),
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
        const elements = apply(getter, this, []) as object[];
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
          compute: () => apply(getter, this, []),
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
        if (!_tracingUserCall()) return apply(getter, this, []);
        const value = _libraryCall(() => apply(getter, this, []));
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
          compute: () => apply(setter, this, [resolved[0]]),
        });
      };
      changed = true;
    } else if (set && tracing) {
      const setter = set;
      const setOp = `set:${op}`;
      set = function (this: object, value: unknown): void {
        if (!_tracingUserCall()) return apply(setter, this, [value]);
        const [resolved] = _resolveArgs(setOp, [value]);
        _libraryCall(() => apply(setter, this, [resolved]));
      };
      changed = true;
    }
    if (changed) replace(key, { ...descriptor, get, set });
  }
};

const instrumentFinders = (): void => {
  const prototype = Finder.prototype as unknown as Record<string, unknown>;
  const descriptor = getOwnPropertyDescriptor(prototype, "find")!;
  const original = descriptor.value as (...args: unknown[]) => unknown;
  const routed = function (this: object, ...args: unknown[]): unknown {
    const result = apply(original, this, args);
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
        isArray(result) ? result : [result]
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
 * ran (see {@link finderClauseLog}), the finder's filter count once it
 * had run and, for a combinator, whether its callbacks came as a list.
 */
export type FinderClause = readonly [
  name: string,
  args: readonly unknown[],
  filters: number,
  listed?: boolean
];

/**
 * A finder's log: its clauses, the filters array the finder had when the log
 * started, the filters that array held after the last clause (by identity),
 * and checks, run when the log is read, that the finders a combinator built
 * still have the logs it took from them.
 */
type ClauseRecord = {
  readonly clauses: readonly FinderClause[];
  readonly array: readonly unknown[];
  readonly filters: readonly unknown[];
  readonly checks: readonly (() => boolean)[];
};

/**
 * Clause logs of finder instances, kept while a cache is installed. `false`
 * once the finder took a predicate (`when`) or an argument that is not plain
 * data, a clause threw, it was deleted or it was seen to differ from its log.
 */
const clauseLogs = new WeakMap<object, ClauseRecord | false>();
const getLog = (finder: object): ClauseRecord | false | undefined =>
  apply(weakMapGet, clauseLogs, [finder]) as ClauseRecord | false | undefined;
const setLog = (finder: object, record: ClauseRecord | false): void => {
  apply(weakMapSet, clauseLogs, [finder, record]);
};
/**
 * Finders inside a value clause: a clause the library calls inside another
 * one on the same finder (`inPlane` calls `parallelTo`) is part of it and is
 * not logged. A filter it adds that the clause does not is caught by the
 * clause's filter count.
 */
const inClause = new Set<object>();
const isInClause = (finder: object): boolean =>
  apply(setHas, inClause, [finder]) as boolean;
/**
 * For each finder, the refreshers of the arrays its clauses keep (`inList`,
 * a corner's point). While a cache is installed the library keeps a copy,
 * refreshed from the caller's array before each selection, so no user code
 * runs while it selects. A refresher returns `false` when it had to change
 * the copy.
 */
const keptCopies = new WeakMap<object, (() => boolean)[]>();
const getKept = (finder: object): (() => boolean)[] =>
  (apply(weakMapGet, keptCopies, [finder]) as (() => boolean)[] | undefined) ??
  [];
const addKept = (finder: object, refreshers: (() => boolean)[]): void => {
  apply(weakMapSet, keptCopies, [finder, [...getKept(finder), ...refreshers]]);
};
/** Depth of `find` and `shouldKeep` calls: the outermost one refreshes. */
let selecting = 0;
/**
 * Logs {@link finderClauseLog} returned, with the operation the cache read
 * each one for (see `_currentOperation`). While that operation runs, the
 * finder selects with the arrays as the log holds them: it does not read the
 * caller's arrays again, so no user code runs between the read and the
 * selection it describes. Afterwards it refreshes them again, as with no
 * cache.
 */
const served = new WeakMap<ClauseRecord, number>();
const servedNow = (record: ClauseRecord | false | undefined): boolean => {
  if (!record) return false;
  const operation = _currentOperation();
  return (
    operation !== undefined &&
    apply(weakMapGet, served, [record]) === operation
  );
};

/** The classes a finder with a log is an instance of, exactly. */
const finderPrototypes = new Set<unknown>([
  EdgeFinder.prototype,
  FaceFinder.prototype,
  CornerFinder.prototype,
]);
/** The own keys a finder with a log may have. */
const finderKeys = new Set<PropertyKey>(["filters", "_resources"]);
/** Argument positions the library keeps and reads when it selects. */
const keptArguments = new Map<unknown, Record<string, readonly number[]>>([
  [Finder3d.prototype, { inList: [0] }],
  [CornerFinder.prototype, { inList: [0], atDistance: [1], atPoint: [0] }],
]);
/**
 * Whether the finder classes' members and the array members a selection
 * uses are still those installed with the cache; `undefined` while none is.
 */
let membersIntact: (() => boolean) | undefined;

const missing = Symbol("missing");
const refused = Symbol("refused");

/** An own data property's value, without running a getter. */
const dataOf = (object: object, key: PropertyKey): unknown => {
  const descriptor = getOwnPropertyDescriptor(object, key);
  return descriptor && "value" in descriptor ? descriptor.value : missing;
};

/** A plain dense array: `Array.prototype`, data elements, no other keys. */
const isPlainArray = (value: unknown): value is unknown[] => {
  if (!isArray(value) || getPrototypeOf(value) !== Array.prototype)
    return false;
  const { length } = value;
  if (ownKeys(value).length !== length + 1) return false;
  for (let index = 0; index < length; index += 1)
    if (dataOf(value, index) === missing) return false;
  return true;
};

/** What a member is: its value, or its getter and setter. */
const memberOf = (object: object, key: PropertyKey): readonly unknown[] => {
  const descriptor = getOwnPropertyDescriptor(object, key);
  return descriptor === undefined
    ? [missing]
    : "value" in descriptor
    ? [descriptor.value]
    : [descriptor.get, descriptor.set];
};
const sameMember = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a.length === b.length && a.every((item, index) => item === b[index]);

const arrayIterator = getPrototypeOf([][Symbol.iterator]()) as object;

/**
 * The objects whose members a selection uses: the finder classes, the shape
 * and geometry classes their filters read, and the intrinsics the library and
 * the seam call while a finder selects. A model that replaces one of their
 * members can change a selection without changing a clause.
 */
const watchedObjects = (): object[] => [
  ...[Finder, Finder3d, EdgeFinder, FaceFinder, CornerFinder].map(
    (target) => target.prototype as object
  ),
  ...[Shape, Face, Edge, Vector, Plane, WrappingObj].map(
    (target) => target.prototype as object
  ),
  Array.prototype,
  arrayIterator,
  Object,
  Object.prototype,
  Function.prototype,
  Reflect,
  Math,
  Map.prototype,
  Set.prototype,
  WeakMap.prototype,
  WeakSet.prototype,
];

/** Takes the members {@link membersIntact} compares against. */
const takeMembers = (): (() => boolean) => {
  const taken = watchedObjects().map((object) => ({
    object,
    parent: getPrototypeOf(object) as unknown,
    members: ownKeys(object).map((key) => [key, memberOf(object, key)] as const),
  }));
  return () =>
    taken.every(
      ({ object, parent, members }) =>
        getPrototypeOf(object) === parent &&
        ownKeys(object).length === members.length &&
        members.every(([key, value]) => sameMember(memberOf(object, key), value))
    );
};

/**
 * The members as this module found them when it loaded, before any model
 * ran. A cache is installed with routing only on top of these: a member a
 * model replaced during an earlier build (and that uninstalling did not
 * restore, since the seam had not wrapped it) voids every log of the next
 * build too, instead of becoming what the next install compares against.
 */
const pristineMembers = takeMembers();

/**
 * Whether a finder is one a log can describe: one a finder constructor made
 * (not a `Proxy`), an `EdgeFinder`, `FaceFinder` or `CornerFinder` exactly
 * (not a subclass), with no member of its own (`shouldKeep`). None of this
 * runs user code.
 */
const isPlainFinder = (finder: object): boolean => {
  if (
    !constructedFinders.has(finder) ||
    !finderPrototypes.has(getPrototypeOf(finder))
  )
    return false;
  for (const key of ownKeys(finder))
    if (!finderKeys.has(key) || dataOf(finder, key) === missing) return false;
  return true;
};

/** Whether `array` can be cloned, which a `Proxy` cannot. */
const isClonable = (array: unknown[]): boolean => {
  try {
    structuredClone(array);
    return true;
  } catch {
    return false;
  }
};

/**
 * A finder's first log, empty: only for a plain finder no clause changed,
 * whose filters array is a real array (not a `Proxy`); this array is the one
 * the log describes from then on.
 */
const startRecord = (finder: object): ClauseRecord | false => {
  const array = dataOf(finder, "filters");
  const resources = dataOf(finder, "_resources");
  if (
    resources === missing ||
    resources == null ||
    !isPlainFinder(finder) ||
    !(membersIntact?.() ?? false) ||
    !isPlainArray(array) ||
    array.length !== 0 ||
    !isClonable(array)
  )
    return false;
  return { clauses: [], array, filters: [], checks: [] };
};

/**
 * The log of a finder, checked cheaply as a clause runs: `false` unless the
 * finder still has the log's filters array and that array holds the log's
 * filters plus `added` (the filter a combinator just pushed). See
 * {@link verifiedRecord} for the full check made when the log is read.
 */
const recordOf = (finder: object, added = 0): ClauseRecord | false => {
  let record = getLog(finder);
  if (record === undefined) {
    record = startRecord(finder);
    setLog(finder, record);
  }
  if (record === false) return false;
  if (
    dataOf(finder, "filters") !== record.array ||
    record.array.length !== record.filters.length + added
  ) {
    setLog(finder, false);
    return false;
  }
  return record;
};

/** Whether the log's filters array holds exactly its filters. */
const holdsFilters = ({ array, filters }: ClauseRecord): boolean =>
  getPrototypeOf(array) === Array.prototype &&
  array.length === filters.length &&
  ownKeys(array).length === filters.length + 1 &&
  filters.every((filter, index) => dataOf(array, index) === filter);

/** Refreshes the arrays a finder's clauses keep; `false` if one changed. */
const refreshKept = (finder: object): boolean => {
  let same = true;
  for (const refresh of getKept(finder)) same = refresh() && same;
  return same;
};

/**
 * The log of a finder if it still describes it, as far as reading the
 * finder tells: a plain finder (see {@link isPlainFinder}) with the log's
 * filters array holding the log's filters, and the finders its combinators
 * built unchanged. Runs no user code.
 */
const describedRecord = (finder: object): ClauseRecord | false => {
  const record = recordOf(finder);
  if (record === false) return false;
  if (
    !isPlainFinder(finder) ||
    !holdsFilters(record) ||
    !record.checks.every((check) => check())
  ) {
    setLog(finder, false);
    return false;
  }
  return record;
};

/**
 * The log of a finder, fully checked: the arrays its clauses keep (and those
 * of the finders its combinators built) unchanged, which reads the caller's
 * arrays, then, once no more user code runs, the finder classes and array
 * members as installed and {@link describedRecord}.
 */
const verifiedRecord = (finder: object): ClauseRecord | false => {
  if (recordOf(finder) === false) return false;
  if (!refreshKept(finder) || !(membersIntact?.() ?? false)) {
    setLog(finder, false);
    return false;
  }
  return describedRecord(finder);
};

/** Whether two prepared values are the same: by value for arrays. */
const sameValue = (a: unknown, b: unknown): boolean =>
  isArray(a) && isArray(b)
    ? a.length === b.length && a.every((item, index) => sameValue(item, b[index]))
    : Object.is(a, b);

type Prepared = { readonly logged: unknown; readonly passed: unknown };

/** Members a `Vector` or `Plane` is read through, as the module found them. */
const vectorToTuple = Vector.prototype.toTuple;
const planeOrigin = getOwnPropertyDescriptor(Plane.prototype, "origin")!.get!;

/**
 * The own keys the library gives a `Vector`, a `Plane` and a shape (by the
 * prototype of each; every shape class has those of a solid), once known.
 */
let fieldsOf: Map<unknown, ReadonlySet<PropertyKey>> | undefined;
let shapeFields: ReadonlySet<PropertyKey> | undefined;
const classFields = (): Map<unknown, ReadonlySet<PropertyKey>> => {
  if (fieldsOf) return fieldsOf;
  const [vector, plane, box] = bypassOperationCache(() => [
    new Vector(),
    new Plane([0, 0, 0]),
    makeBaseBox(1, 1, 1),
  ]);
  fieldsOf = new Map<unknown, ReadonlySet<PropertyKey>>(
    [vector, plane, box].map((probe) => [
      getPrototypeOf(probe),
      new Set(ownKeys(probe)),
    ])
  );
  shapeFields = new Set(ownKeys(box));
  bypassOperationCache(() =>
    [vector, plane, box].forEach((probe) => probe.delete())
  );
  return fieldsOf;
};

/**
 * Whether `value` is an object the library made, exactly an instance of the
 * class whose prototype is `prototype`, whose own keys are data properties
 * among the fields the library gives one. None of this runs user code.
 */
const isLibraryInstance = (value: object, prototype: object): boolean => {
  if (!isLibraryObject(value) || getPrototypeOf(value) !== prototype)
    return false;
  const fields = classFields().get(prototype) ?? shapeFields!;
  return ownKeys(value).every(
    (key) => fields.has(key) && dataOf(value, key) !== missing
  );
};

/**
 * A library `Vector`'s coordinates, read through the original `toTuple`, as
 * a new frozen array; `refused` for anything else.
 */
const coordinatesOf = (
  value: unknown
): readonly [number, number, number] | typeof refused => {
  if (
    value === null ||
    typeof value !== "object" ||
    !isLibraryInstance(value, Vector.prototype)
  )
    return refused;
  const tuple = apply(vectorToTuple, value, []) as unknown;
  if (!isPlainArray(tuple) || tuple.length !== 3) return refused;
  const coordinates = [0, 1, 2].map((index) => dataOf(tuple, index));
  if (coordinates.some((coordinate) => typeof coordinate !== "number"))
    return refused;
  return Object.freeze(coordinates) as unknown as readonly [
    number,
    number,
    number
  ];
};

/**
 * An argument as the log holds it and as the library is given it, read once,
 * so that no user code runs while the library uses it and the log holds what
 * it used: a number, string, boolean, `undefined` or `null` as it is; a shape
 * the library made by reference (shapes are not changed in place), unless it
 * has members of its own; an array copied (a plain one only, never the
 * caller's frozen); at the top level of an argument the library does not
 * keep, a `Vector` as its coordinates (the library reads only those) and a
 * `Plane` as `{ origin, xDir, zDir }`, given to the library as a new plane
 * with the same vectors (`cleanup` deletes it). A `Vector` or `Plane` must be
 * one the library made, with no member of its own; both are read through the
 * members the module found. Anything else is refused: the library is then
 * given the caller's argument and the finder has no log.
 */
const prepareArgument = (
  value: unknown,
  topLevel: boolean,
  cleanup: (() => void)[]
): Prepared | typeof refused => {
  if (typeof value === "function" || typeof value === "symbol") return refused;
  if (value === null || typeof value !== "object")
    return { logged: value, passed: value };
  if (isLibraryObject(value) && value instanceof Shape)
    return isLibraryInstance(value, getPrototypeOf(value) as object)
      ? { logged: value, passed: value }
      : refused;
  if (isArray(value)) {
    if (!isPlainArray(value)) return refused;
    const logged: unknown[] = [];
    const passed: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const item = prepareArgument(dataOf(value, index), false, cleanup);
      if (item === refused) return refused;
      logged.push(item.logged);
      passed.push(item.passed);
    }
    return { logged: Object.freeze(logged), passed };
  }
  if (!topLevel || !isLibraryObject(value)) return refused;
  const prototype = getPrototypeOf(value) as unknown;
  if (prototype === Vector.prototype) {
    const coordinates = coordinatesOf(value);
    return coordinates === refused
      ? refused
      : { logged: coordinates, passed: [...coordinates] };
  }
  if (prototype === Plane.prototype) {
    if (!isLibraryInstance(value, Plane.prototype)) return refused;
    const origin = coordinatesOf(apply(planeOrigin, value, []));
    const xDir = coordinatesOf(dataOf(value, "xDir"));
    const zDir = coordinatesOf(dataOf(value, "zDir"));
    if (origin === refused || xDir === refused || zDir === refused)
      return refused;
    const plane = new Plane([...origin], [...xDir], [...zDir]);
    cleanup.push(() => plane.delete());
    // The library reads a plane's origin and directions as they are: keep
    // them exact rather than normalized again.
    plane.xDir.delete();
    plane.xDir = new Vector([...xDir]);
    plane.zDir.delete();
    plane.zDir = new Vector([...zDir]);
    const logged = Object.freeze({ origin, xDir, zDir });
    return { logged, passed: plane };
  }
  return refused;
};

/**
 * Keeps the library's copy of a kept array in step with the caller's array:
 * `false`, after copying the caller's array again, when it changed.
 */
const keptRefresher =
  (source: unknown[], passed: unknown[], logged: unknown) => (): boolean =>
    bypassOperationCache(() => {
      const fresh = prepareArgument(source, false, []);
      if (fresh !== refused && sameValue(fresh.logged, logged)) return true;
      const items =
        fresh === refused
          ? Array.from({ length: source.length }, (_, index) => source[index])
          : (fresh.passed as unknown[]);
      passed.length = items.length;
      items.forEach((item, index) => {
        passed[index] = item;
      });
      return false;
    });

/**
 * The filters a value clause adds to its finder, counting those of the
 * clauses the library calls inside it.
 */
const filtersAdded = (key: string, passed: readonly unknown[]): number => {
  if (key === "inPlane") return 2;
  if (key !== "parallelTo") return 1;
  const [plane] = passed;
  if (typeof plane === "string")
    return Object.prototype.hasOwnProperty.call(PLANE_TO_DIR, plane) ? 1 : 0;
  return plane instanceof Plane || plane instanceof Face ? 1 : 0;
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
    const keptOf = keptArguments.get(prototype);
    for (const key of Object.getOwnPropertyNames(prototype)) {
      const descriptor = getOwnPropertyDescriptor(prototype, key)!;
      if (typeof descriptor.value !== "function") continue;
      const original = descriptor.value as (...args: unknown[]) => unknown;
      let value: (this: object, ...args: unknown[]) => unknown;
      if (predicates.has(key)) {
        value = function (this: object, ...args: unknown[]): unknown {
          setLog(this, false);
          return apply(original, this, args);
        };
      } else if (values.has(key)) {
        const kept = keptOf?.[key] ?? [];
        value = function (this: object, ...args: unknown[]): unknown {
          if (isInClause(this)) return apply(original, this, args);
          // The arguments are read before the log is: a clause user code
          // calls while they are read comes before this one, as its filters do.
          const cleanup: (() => void)[] = [];
          let prepared: (Prepared | typeof refused)[] | undefined;
          try {
            prepared = bypassOperationCache(() =>
              args.map((arg, index) =>
                prepareArgument(arg, !kept.includes(index), cleanup)
              )
            );
          } catch {
            prepared = undefined;
          }
          const ready =
            prepared !== undefined && !prepared.includes(refused)
              ? (prepared as Prepared[])
              : undefined;
          const passed = ready ? ready.map(({ passed }) => passed) : args;
          const before = ready ? recordOf(this) : false;
          apply(setAdd, inClause, [this]);
          let result: unknown;
          try {
            result = apply(original, this, passed);
          } catch (error) {
            setLog(this, false);
            throw error;
          } finally {
            apply(setDelete, inClause, [this]);
            bypassOperationCache(() => cleanup.forEach((clean) => clean()));
          }
          if (ready) {
            const refreshers = kept.flatMap((index) =>
              isArray(args[index]) && isArray(passed[index])
                ? [
                    keptRefresher(
                      args[index] as unknown[],
                      passed[index] as unknown[],
                      ready[index].logged
                    ),
                  ]
                : []
            );
            if (refreshers.length > 0)
              addKept(this, refreshers);
          }
          const array = dataOf(this, "filters");
          if (
            before === false ||
            !ready ||
            array !== before.array ||
            before.array.length !==
              before.filters.length + filtersAdded(key, passed)
          ) {
            setLog(this, false);
            return result;
          }
          const filters = [...before.filters];
          for (let index = filters.length; index < before.array.length; index += 1)
            filters.push(dataOf(before.array, index));
          setLog(this, {
            clauses: [
              ...before.clauses,
              [key, ready.map(({ logged }) => logged), filters.length],
            ],
            array: before.array,
            filters,
            checks: before.checks,
          });
          return result;
        };
      } else if (key === "and") {
        // `and` runs its callbacks on the finder itself: their clauses are
        // logged on it as they run, and `and` adds nothing of its own.
        value = function (this: object, ...args: unknown[]): unknown {
          try {
            return apply(original, this, args);
          } catch (error) {
            setLog(this, false);
            throw error;
          }
        };
      } else if (key === "not" || key === "either") {
        // The callbacks build new finders, whose clauses are logged on them;
        // the combinator is logged with those logs as they are when each
        // callback returns, and checked unchanged whenever it is read.
        value = function (this: object, ...args: unknown[]): unknown {
          if (isInClause(this)) return apply(original, this, args);
          const built: { finder: object; record: ClauseRecord | false }[] = [];
          const capture =
            (callback: unknown) =>
            (finder: object, ...rest: unknown[]): unknown => {
              const returned = (callback as (...a: unknown[]) => unknown)(
                finder,
                ...rest
              );
              built.push({ finder, record: verifiedRecord(finder) });
              return returned;
            };
          const [callbacks, ...rest] = args;
          const wrapped = isArray(callbacks)
            ? callbacks.map((callback) =>
                typeof callback === "function" ? capture(callback) : callback
              )
            : typeof callbacks === "function"
            ? capture(callbacks)
            : callbacks;
          const before = recordOf(this);
          let result: unknown;
          try {
            result = apply(original, this, [wrapped, ...rest]);
          } catch (error) {
            setLog(this, false);
            throw error;
          }
          // The new filter selects through the built finders.
          addKept(
            this,
            built.map(({ finder }) => () => refreshKept(finder))
          );
          const expected = isArray(callbacks) ? callbacks.length : 1;
          const after = before === false ? false : recordOf(this, 1);
          const filter =
            after === false ? missing : dataOf(after.array, after.filters.length);
          if (
            after === false ||
            filter === missing ||
            built.length !== expected ||
            built.some(({ record }) => record === false)
          ) {
            setLog(this, false);
            return result;
          }
          const logs = built.map(({ record }) => (record as ClauseRecord).clauses);
          const filters = [...after.filters, filter];
          setLog(this, {
            clauses: [
              ...after.clauses,
              [key, logs, filters.length, isArray(callbacks)],
            ],
            array: after.array,
            filters,
            checks: [
              ...after.checks,
              ...built.map(
                ({ finder, record }) =>
                  () =>
                    describedRecord(finder) === record
              ),
            ],
          });
          return result;
        };
      } else if (key === "find" || key === "shouldKeep") {
        // The outermost selection refreshes the kept arrays first, unless a
        // cache read the log and keyed what the arrays held then.
        value = function (this: object, ...args: unknown[]): unknown {
          if (selecting > 0) return apply(original, this, args);
          selecting += 1;
          try {
            const record = getLog(this);
            if (!servedNow(record) && !refreshKept(this))
              setLog(this, false);
            return apply(original, this, args);
          } finally {
            selecting -= 1;
          }
        };
      } else if (key === "clone") {
        value = function (this: object, ...args: unknown[]): unknown {
          const record = verifiedRecord(this);
          const copy = apply(original, this, args);
          if (copy !== null && typeof copy === "object") {
            const array = dataOf(copy, "filters");
            // The copy's filters array is the library's, made from the log's.
            setLog(
              copy,
              record === false || !isArray(array)
                ? false
                : { ...record, array }
            );
            addKept(copy, [() => refreshKept(this)]);
          }
          return copy;
        };
      } else if (key === "delete") {
        value = function (this: object, ...args: unknown[]): unknown {
          setLog(this, false);
          return apply(original, this, args);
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
 * copied, shapes by reference. While a cache is installed the library runs
 * each clause with those values, read once, and keeps a copy of an array it
 * keeps (`inList`), refreshed from the caller's array when the log is read
 * and before it selects, except while the operation the cache read the log
 * for runs: it then selects with what the log holds.
 * `and` is not logged: the clauses its callbacks call on the finder are.
 * `not` and `either` carry, in place of their callbacks, the clause logs of
 * the finders the callbacks built, one for each, and whether the callbacks
 * came as a list. Each clause also carries the finder's filter count after
 * it ran; the last one equals the finder's filter count whenever a log is
 * returned.
 *
 * `undefined` when the clauses cannot describe the finder: no cache is
 * installed; it is not exactly an `EdgeFinder`, `FaceFinder` or
 * `CornerFinder` that a finder constructor made (a subclass, a `Proxy`, or
 * an instance with an own member such as `shouldKeep`); a member a
 * selection uses (of a finder, shape or geometry class, or an intrinsic such
 * as `Array.prototype` or `Function.prototype`) is not as the module found
 * it when it loaded; it took a predicate (`when`) or an argument that is not plain
 * data; a clause threw; it was deleted; it was changed while no cache was
 * installed (clauses are recorded only while one is); or its filters, an
 * array a clause kept, or a finder a combinator built changed in a way its
 * log does not show.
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
  if (!isLibraryObject(finder) || !(finder instanceof Finder)) return undefined;
  const record = verifiedRecord(finder);
  if (record === false) return undefined;
  const operation = _currentOperation();
  if (operation !== undefined) apply(weakMapSet, served, [record, operation]);
  return record.clauses;
};

/**
 * @ignore Seam for an operation cache; user code has no use for it.
 *
 * Takes back a log {@link finderClauseLog} returned, for a call the cache
 * then did not key (it runs the library as it is): the finder refreshes the
 * arrays its clauses keep before it selects, as with no cache. Runs no user
 * code.
 */
export const releaseFinderClauseLog = (finder: unknown): void => {
  if (!isLibraryObject(finder) || !(finder instanceof Finder)) return;
  const record = getLog(finder);
  if (record) apply(weakMapDelete, served, [record]);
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
    membersIntact = undefined;
    restores.reverse().forEach((restore) => restore());
    restores = [];
    if (wanted) {
      // With routing removed, every member is as the module found it, unless
      // a model replaced one.
      const pristine = pristineMembers();
      const tracing = wanted === "tracing";
      instrumentFinderClauses();
      classEffects().forEach((definition) =>
        instrumentClass(definition, tracing)
      );
      instrumentFinders();
      membersIntact = pristine ? takeMembers() : () => false;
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
    if (!getOperationCache()) return apply(original, this, arguments as any);
    // eslint-disable-next-line prefer-rest-params
    const args = apply(arraySlice, arguments, []) as Parameters<F>;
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
    if (!_tracingUserCall()) return apply(original, this, arguments as any);
    // eslint-disable-next-line prefer-rest-params
    const args = apply(arraySlice, arguments, []);
    if (_isModelled(op)) return _libraryCall(() => apply(original, this, args));
    const resolved = _resolveArgs(op, args) as unknown[];
    const value = _libraryCall(() => apply(original, this, resolved));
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

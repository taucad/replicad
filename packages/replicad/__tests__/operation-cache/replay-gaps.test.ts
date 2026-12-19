/**
 * The replay gaps a resident cache could not key in the first corpus census:
 * objects made with their constructors (`new Sketch`, `new CompoundSketch`,
 * `new Drawing`), finder instances passed in options
 * (`fillet({ filter: new EdgeFinder()... })`) and the kernel step of
 * parametric functions. Each is keyed now, every step equals reuse off, and a
 * revisit is all hits.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  bypassOperationCache,
  CompoundSketch,
  Drawing,
  draw,
  drawParametricFunction,
  EdgeFinder,
  FaceFinder,
  finderClauseLog,
  releaseFinderClauseLog,
  isLibraryObject,
  Plane,
  Vector,
  makeBaseBox,
  makeLine,
  assembleWire,
  setOperationCache,
  Sketch,
  sketchCircle,
  sketchRectangle,
  type AnyShape,
  type OperationCache,
  type OperationRequest,
  type OperationStep,
} from "../../src/index";
import SketchClass from "../../src/sketches/Sketch";
import { ROUTED_CONSTRUCTORS } from "../../src/operationEffects";
import { createTestCache } from "./testCache";
import { deleteAll, fingerprint, isDeleted, replayGaps } from "./models";
import { scalar, testTracer } from "./testTracer";

vi.setConfig({ testTimeout: 120_000 });

afterEach(() => {
  setOperationCache(undefined);
});

/** A cache that runs everything and records what reaches it. */
const recordingCache = () => {
  const operations: OperationRequest<unknown>[] = [];
  const steps: { op: string; values: readonly unknown[] | undefined }[] = [];
  const cache: OperationCache = {
    operation<T>(request: OperationRequest<T>): T {
      operations.push(request as OperationRequest<unknown>);
      return request.compute();
    },
    step<T>(request: OperationStep<T>): T {
      steps.push({ op: request.op, values: request.values() });
      return request.compute();
    },
    elements: () => undefined,
  };
  return { cache, operations, steps };
};

const base = { size: 10, height: 12, radius: 2, amplitude: 6 };

describe("replay gaps with a resident cache", () => {
  test("every step equals reuse off; revisits are all hits; no opaque call", () => {
    const steps = [
      base,
      { ...base, height: 14 },
      base,
      { ...base, amplitude: 8 },
      base,
      { ...base, size: 12 },
      base,
    ];
    const truth = steps.map((params) => {
      const shapes = replayGaps(params);
      const print = fingerprint(shapes);
      deleteAll(shapes);
      return print;
    });
    expect(truth[1]).not.toEqual(truth[0]);
    expect(truth[3]).not.toEqual(truth[0]);
    expect(truth[5]).not.toEqual(truth[0]);
    const cache = createTestCache();
    setOperationCache(cache.cache);
    const stats = steps.map((params, index) => {
      cache.beginBuild();
      const shapes = replayGaps(params) as AnyShape[];
      expect(
        bypassOperationCache(() => fingerprint(shapes)),
        `step ${index}`
      ).toEqual(truth[index]);
      bypassOperationCache(() => deleteAll(shapes));
      return { ...cache.stats };
    });
    setOperationCache(undefined);
    cache.dispose();
    for (const s of stats) {
      expect(s.reasons).toEqual({});
      expect(s.opaque).toBe(0);
    }
    for (const index of [2, 4, 6]) expect(stats[index].misses).toBe(0);
    // Both parametric steps and the sweep factory are keyed, and hit on a
    // revisit.
    expect(stats[2].stepHits).toBe(3);
  });
});

describe("routed constructors", () => {
  test("new Sketch, CompoundSketch, Sketches and Drawing reach the cache as operations of their arguments", () => {
    expect([...ROUTED_CONSTRUCTORS]).toEqual([
      "Sketch",
      "CompoundSketch",
      "Sketches",
      "Drawing",
    ]);
    const { cache, operations } = recordingCache();
    setOperationCache(cache);
    const wire = assembleWire([
      makeLine([0, 0, 0], [5, 0, 0]),
      makeLine([5, 0, 0], [0, 5, 0]),
      makeLine([0, 5, 0], [0, 0, 0]),
    ]);
    const sketch = new Sketch(wire);
    const compound = new CompoundSketch([sketchRectangle(20, 20)]);
    const empty = new Drawing();
    const made = operations.filter(({ op }) => op.startsWith("new "));
    expect(made.map(({ op, effect, receiver }) => [op, effect, receiver])).toEqual([
      ["new Sketch", "mutates", undefined],
      ["new CompoundSketch", "mutates", undefined],
      ["new Drawing", "mutates", undefined],
    ]);
    expect(empty).toBeInstanceOf(Drawing);
    expect(made[0].args[0]).toBe(wire);
    expect(sketch).toBeInstanceOf(SketchClass);
    expect(sketch.wire).toBe(wire);
    setOperationCache(undefined);
    sketch.delete();
    compound.delete();
  });

  test("with no cache nothing is routed; a subclass constructs as before", () => {
    const { cache, operations } = recordingCache();
    const sketch = sketchRectangle(4, 4);
    const plain = new Sketch(sketch.wire);
    expect(plain.wire).toBe(sketch.wire);
    setOperationCache(cache);
    class Named extends Sketch {}
    const named = new Named(sketchRectangle(3, 3).wire);
    expect(named).toBeInstanceOf(Named);
    expect(operations.filter(({ op }) => op === "new Sketch")).toEqual([]);
    setOperationCache(undefined);
    plain.delete();
    named.delete();
  });

  test("a tracing cache resolves the arguments of a routed constructor", () => {
    const tracer = testTracer();
    setOperationCache(tracer);
    const sketch = new Sketch(sketchRectangle(4, 4).wire, {
      defaultOrigin: [0, 0, scalar(3) as unknown as number],
    });
    const request = tracer.operations.find(({ op }) => op === "new Sketch")!;
    expect(request.resolved[1]).toEqual({ defaultOrigin: [0, 0, 3] });
    expect(tracer.leaks).toEqual([]);
    setOperationCache(undefined);
    expect(sketch.defaultOrigin.z).toBe(3);
    sketch.delete();
  });
});

describe("finder clause logs", () => {
  test("a finder's clauses are logged while a cache is installed", () => {
    setOperationCache(recordingCache().cache);
    const finder = new EdgeFinder().inDirection("Z").ofLength(10);
    expect(finderClauseLog(finder)).toEqual([
      ["inDirection", ["Z"], 1],
      ["ofLength", [10], 2],
    ]);
    // A clause the library calls inside another one on the same finder is
    // part of it (`inPlane` calls `parallelTo`, which calls `atAngleWith`).
    expect(finderClauseLog(new FaceFinder().inPlane("XY", 2))).toEqual([
      ["inPlane", ["XY", 2], 2],
    ]);
    const copy = finder.clone().inDirection("X");
    expect(finderClauseLog(copy)).toHaveLength(3);
    expect(finderClauseLog(finder)).toHaveLength(2);
    expect(finderClauseLog(new EdgeFinder())).toEqual([]);
    // `either` and `not` carry the logs of the finders their callbacks built;
    // `and` logs the clauses its callbacks call on the finder itself.
    expect(
      finderClauseLog(
        new EdgeFinder()
          .either([(f) => f.inDirection("X"), (f) => f.inDirection("Y")])
          .not((f) => f.ofLength(10))
          .and([(f) => f.inDirection("Z")])
      )
    ).toEqual([
      [
        "either",
        [[["inDirection", ["X"], 1]], [["inDirection", ["Y"], 1]]],
        1,
        true,
      ],
      ["not", [[["ofLength", [10], 1]]], 2, false],
      ["inDirection", ["Z"], 3],
    ]);
    finder.delete();
    copy.delete();
  });

  test("a log describes the selection its finder makes (rev5 B1)", () => {
    setOperationCache(recordingCache().cache);
    // (a) A combinator's callbacks are logged as they ran, not re-run later
    // against what their closure holds by then.
    let direction = "X";
    const either = new EdgeFinder().either([
      (f) => f.inDirection(direction as "X"),
    ]);
    direction = "Z";
    expect(finderClauseLog(either)).toEqual([
      ["either", [[["inDirection", ["X"], 1]]], 1, true],
    ]);
    // A finder a combinator built that changes afterwards voids the log.
    let leaked: EdgeFinder | undefined;
    const leaking = new EdgeFinder().not((f) => (leaked = f.inDirection("X")));
    expect(finderClauseLog(leaking)).toHaveLength(1);
    leaked!.inDirection("Y");
    expect(finderClauseLog(leaking)).toBeUndefined();
    // (b) Plane and Vector arguments are logged by value.
    const plane = new Plane([0, 0, 0], [1, 0, 0], [0, 0, 1]);
    const inPlane = new EdgeFinder().inPlane(plane);
    const vector = new Vector([0, 0, 1]);
    const inDirection = new EdgeFinder().inDirection(vector);
    plane.origin = new Vector([0, 0, 10]);
    vector.rotate(90, [0, 0, 0], [1, 0, 0]);
    expect(finderClauseLog(inPlane)).toEqual([
      ["inPlane", [{ origin: [0, 0, 0], xDir: [1, 0, 0], zDir: [0, 0, 1] }], 2],
    ]);
    expect(finderClauseLog(inDirection)).toEqual([
      ["inDirection", [[0, 0, 1]], 1],
    ]);
    // An array the library keeps (`inList`) that changes voids the log.
    const box = makeBaseBox(10, 10, 10);
    const edges = box.edges;
    const inList = new EdgeFinder().inList(edges);
    expect(finderClauseLog(inList)).toHaveLength(1);
    edges.pop();
    expect(finderClauseLog(inList)).toBeUndefined();
    // (c) A clause on another finder inside a combinator's callback is
    // logged on that finder.
    const other = new EdgeFinder().inDirection("X");
    new EdgeFinder().and([
      (f) => {
        other.inPlane("XY", 10);
        return f;
      },
    ]);
    expect(finderClauseLog(other)).toEqual([
      ["inDirection", ["X"], 1],
      ["inPlane", ["XY", 10], 3],
    ]);
    // A filter the log does not show (here added with no cache) voids it.
    const unlogged = new EdgeFinder().inDirection("X");
    setOperationCache(undefined);
    unlogged.inDirection("Y");
    setOperationCache(recordingCache().cache);
    expect(finderClauseLog(unlogged)).toBeUndefined();
    setOperationCache(undefined);
    [either, leaking, inPlane, inDirection, inList, other, unlogged, plane, vector, box].forEach(
      (value) => value.delete()
    );
  });

  test("each rev5 B1 case keyed by its log equals reuse off", () => {
    const models: Record<string, (p: number) => AnyShape> = {
      combinator: (p) => {
        let direction = p === 0 ? "X" : "Y";
        const filter = new EdgeFinder().either([
          (f) => f.inDirection(direction as "X"),
        ]);
        direction = "Z";
        return makeBaseBox(30, 20, 10).fillet({ radius: 1, filter });
      },
      plane: (p) => {
        const plane = new Plane([0, 0, p === 0 ? 10 : 0], [1, 0, 0], [0, 0, 1]);
        const filter = new EdgeFinder().inPlane(plane);
        plane.origin = new Vector([0, 0, 10]);
        return makeBaseBox(30, 20, 10).fillet({ radius: 1, filter });
      },
      nested: (p) => {
        const filter = new EdgeFinder().inDirection("X");
        new EdgeFinder().and([
          (f) => {
            if (p === 1) filter.inPlane("XY", 10);
            return f;
          },
        ]);
        return makeBaseBox(30, 20, 10).fillet({ radius: 1, filter });
      },
    };
    for (const [name, model] of Object.entries(models)) {
      const off = [0, 1].map((p) => {
        const shape = model(p);
        const print = fingerprint([shape]);
        shape.delete();
        return print;
      });
      expect(off[0], name).not.toEqual(off[1]);
      const cache = createTestCache();
      setOperationCache(cache.cache);
      const on = [0, 1, 0, 1].map((p) => {
        cache.beginBuild();
        const shape = model(p);
        const print = bypassOperationCache(() => fingerprint([shape]));
        return print;
      });
      setOperationCache(undefined);
      cache.dispose();
      expect(on, name).toEqual([off[0], off[1], off[0], off[1]]);
    }
  });

  test("a log refuses a finder whose selection it cannot describe (rev6)", () => {
    setOperationCache(recordingCache().cache);
    const box = makeBaseBox(10, 10, 10);
    // B1: a subclass, an own member, an own member on a built finder, and a
    // finder class changed after the cache was installed.
    class Sub extends EdgeFinder {}
    expect(finderClauseLog(new Sub().inDirection("X"))).toBeUndefined();
    const own = new EdgeFinder().inDirection("X");
    expect(finderClauseLog(own)).toHaveLength(1);
    own.shouldKeep = () => true;
    expect(finderClauseLog(own)).toBeUndefined();
    const built = new EdgeFinder().either([
      (f) => {
        f.shouldKeep = () => true;
        return f.inDirection("X");
      },
    ]);
    expect(finderClauseLog(built)).toBeUndefined();
    const patched = new EdgeFinder().inDirection("X");
    const { shouldKeep } = EdgeFinder.prototype;
    EdgeFinder.prototype.shouldKeep = () => true;
    try {
      expect(finderClauseLog(patched)).toBeUndefined();
    } finally {
      EdgeFinder.prototype.shouldKeep = shouldKeep;
    }
    // S2: a filter replaced in place, or the filters array replaced.
    const replaced = new EdgeFinder().inDirection("X").ofLength(10);
    const filters = (replaced as unknown as { filters: unknown[] }).filters;
    filters[1] = filters[0];
    expect(finderClauseLog(replaced)).toBeUndefined();
    const swapped = new EdgeFinder().inDirection("X");
    (swapped as unknown as { filters: unknown[] }).filters = [
      ...(swapped as unknown as { filters: unknown[] }).filters,
    ];
    expect(finderClauseLog(swapped)).toBeUndefined();
    expect(
      finderClauseLog(new Proxy(new EdgeFinder().inDirection("X"), {}))
    ).toBeUndefined();
    const proxied = new EdgeFinder();
    (proxied as unknown as { filters: unknown[] }).filters = new Proxy([], {});
    expect(finderClauseLog(proxied.inDirection("X"))).toBeUndefined();
    // S1: an argument that is not plain data.
    const accessor = [1, 0, 0];
    Object.defineProperty(accessor, 0, { get: () => 1, enumerable: true });
    expect(
      finderClauseLog(new EdgeFinder().inDirection(accessor as [number, number, number]))
    ).toBeUndefined();
    class Points extends Array<number> {}
    expect(
      finderClauseLog(
        new EdgeFinder().inDirection(Points.from([1, 0, 0]) as unknown as [number, number, number])
      )
    ).toBeUndefined();
    expect(
      finderClauseLog(new EdgeFinder().ofLength((length) => length > 1))
    ).toBeUndefined();
    [own, built, patched, replaced, swapped, box].forEach((value) => value.delete());
  });

  test("the library selects with the values the log holds (rev6 S1)", () => {
    setOperationCache(recordingCache().cache);
    const box = makeBaseBox(30, 20, 10);
    const count = (finder: EdgeFinder) =>
      bypassOperationCache(() => {
        const found = finder.find(box);
        found.forEach((edge) => edge.delete());
        return found.length;
      });
    // A clause user code calls while an argument is read comes first in the
    // log, as its filter does.
    const early = new EdgeFinder();
    let fired = false;
    const direction = new Proxy([1, 0, 0], {
      getOwnPropertyDescriptor(target, key) {
        if (!fired && key === "0") {
          fired = true;
          early.inPlane("XY", 10);
        }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    early.inDirection(direction as [number, number, number]);
    expect(finderClauseLog(early)).toEqual([
      ["inPlane", ["XY", 10], 2],
      ["inDirection", [[1, 0, 0]], 3],
    ]);
    expect(count(early)).toBe(2);
    // An argument read once: a later read that differs is never seen.
    let reads = 0;
    const changing = new Proxy([1, 0, 0], {
      getOwnPropertyDescriptor(target, key) {
        if (key === "0") reads += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      get(target, key, receiver) {
        if (key === "0" && reads > 1) return 0;
        if (key === "1") return reads > 1 ? 1 : 0;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    const once = new EdgeFinder().inDirection(changing as [number, number, number]);
    expect(finderClauseLog(once)).toEqual([["inDirection", [[1, 0, 0]], 1]]);
    expect(count(once)).toBe(4);
    // A kept array follows the caller's array when it changes, as it does
    // with no cache, and its log is void.
    const edges = bypassOperationCache(() => box.edges);
    const inList = new EdgeFinder().inList(edges.slice(0, 2));
    const list = edges.slice(0, 2);
    const listed = new EdgeFinder().inList(list);
    expect(count(listed)).toBe(2);
    list.pop();
    expect(count(listed)).toBe(1);
    expect(finderClauseLog(listed)).toBeUndefined();
    expect(finderClauseLog(inList)).toHaveLength(1);
    // While the operation a cache read the log for runs, selecting reads no
    // caller array: no user code runs between the read and the selection it
    // describes.
    let trapped = 0;
    const watched = new Proxy(edges.slice(0, 2), {
      getOwnPropertyDescriptor(target, key) {
        trapped += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const read = new EdgeFinder().inList(watched);
    let logged: unknown;
    let trappedWhileSelecting = -1;
    setOperationCache({
      operation<T>(request: OperationRequest<T>): T {
        if (request.op !== "Shape.fillet") return request.compute();
        logged = finderClauseLog((request.args[0] as { filter: unknown }).filter);
        trapped = 0;
        const result = request.compute();
        trappedWhileSelecting = trapped;
        return result;
      },
      step: (request) => request.compute(),
      elements: () => undefined,
    });
    const filleted = box.fillet({ filter: read, radius: 1, keep: true });
    expect(logged).toHaveLength(1);
    expect(trappedWhileSelecting).toBe(0);
    [early, once, inList, listed, read, filleted, box, ...edges].forEach(
      (value) => value.delete()
    );
  });

  test("a released log is not served: the selection reads the caller's array again", () => {
    const box = makeBaseBox(30, 20, 10);
    const edges = bypassOperationCache(() => box.edges);
    let trapped = 0;
    const watched = new Proxy(edges.slice(0, 2), {
      getOwnPropertyDescriptor(target, key) {
        trapped += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    let trappedWhileSelecting = -1;
    setOperationCache({
      operation<T>(request: OperationRequest<T>): T {
        if (request.op !== "Shape.fillet") return request.compute();
        const { filter } = request.args[0] as { filter: unknown };
        expect(finderClauseLog(filter)).toHaveLength(1);
        // The cache does not key the call after all: it runs as with no cache.
        releaseFinderClauseLog(filter);
        trapped = 0;
        const result = request.compute();
        trappedWhileSelecting = trapped;
        return result;
      },
      step: (request) => request.compute(),
      elements: () => undefined,
    });
    // Clauses are logged while a cache is installed.
    const read = new EdgeFinder().inList(watched);
    const filleted = box.fillet({ filter: read, radius: 1, keep: true });
    expect(trappedWhileSelecting).toBeGreaterThan(0);
    // Releasing anything else is a no-op.
    releaseFinderClauseLog({});
    releaseFinderClauseLog(undefined);
    [read, filleted, box, ...edges].forEach((value) => value.delete());
  });

  test("a served log holds only for the operation that read it (rev7 S2, T8)", () => {
    const run = () => {
      const shape = makeBaseBox(30, 20, 10);
      const edges = shape.edges;
      const list = [edges[0]];
      const filter = new EdgeFinder().inList(list);
      const kept = shape.fillet({ filter, radius: 1, keep: true });
      list.push(edges[1]);
      const found = filter.find(shape);
      const count = found.length;
      [...found, kept, filter, shape, ...edges].forEach((value) => value.delete());
      return count;
    };
    setOperationCache(undefined);
    const off = run();
    setOperationCache({
      operation<T>(request: OperationRequest<T>): T {
        if (request.op === "Shape.fillet")
          finderClauseLog((request.args[0] as { filter: unknown }).filter);
        return request.compute();
      },
      step: (request) => request.compute(),
      elements: () => undefined,
    });
    expect(off).toBe(2);
    expect(run()).toBe(off);
  });

  test("a log holds only library objects, read as the module found them (rev7 S1, S3, N1, P4)", () => {
    setOperationCache(recordingCache().cache);
    // A vector with a member of its own is refused, and the array its own
    // `toTuple` hands out stays the caller's to change (N1).
    const shared: [number, number, number] = [1, 0, 0];
    const own = new Vector([1, 0, 0]);
    own.toTuple = () => shared;
    const ownFinder = new EdgeFinder().inDirection(own);
    expect(finderClauseLog(ownFinder)).toBeUndefined();
    shared[0] = 2;
    expect(shared[0]).toBe(2);
    // An own coordinate (rev7 T7).
    const spoofed = new Vector([0, 0, 7]);
    Object.defineProperty(spoofed, "x", { value: 5 });
    const spoofedFinder = new EdgeFinder().inDirection(spoofed);
    expect(finderClauseLog(spoofedFinder)).toBeUndefined();
    // A `Proxy` of a shape, and a shape with a member of its own.
    const box = makeBaseBox(1, 1, 1);
    const edges = bypassOperationCache(() => box.edges);
    const proxied = new EdgeFinder().inList([new Proxy(edges[0], {})]);
    expect(finderClauseLog(proxied)).toBeUndefined();
    Object.defineProperty(edges[1], "isSame", { value: () => true });
    const ownMember = new EdgeFinder().inList([edges[1]]);
    expect(finderClauseLog(ownMember)).toBeUndefined();
    const honest = new EdgeFinder()
      .inList([edges[2]])
      .inDirection(new Vector([0, 0, 1]));
    expect(finderClauseLog(honest)).toHaveLength(2);
    // A replaced intrinsic a selection uses voids every log (S1).
    const acos = Math.acos;
    Math.acos = (value: number) => acos(value);
    try {
      expect(finderClauseLog(honest)).toBeUndefined();
    } finally {
      Math.acos = acos;
    }
    // A member a model replaced with no cache installed stays replaced at
    // the next install, and voids that install's logs (S3, T10).
    setOperationCache(undefined);
    const prototype = FaceFinder.prototype as unknown as Record<string, unknown>;
    const original = Object.getOwnPropertyDescriptor(prototype, "applyFilter")!;
    prototype.applyFilter = function (this: unknown, ...args: unknown[]) {
      return (original.value as (...a: unknown[]) => unknown).apply(this, args);
    };
    try {
      setOperationCache(recordingCache().cache);
      const patched = new FaceFinder().parallelTo("XY");
      expect(finderClauseLog(patched)).toBeUndefined();
      patched.delete();
    } finally {
      setOperationCache(undefined);
      Object.defineProperty(prototype, "applyFilter", original);
    }
    setOperationCache(recordingCache().cache);
    const restored = new FaceFinder().parallelTo("XY");
    expect(finderClauseLog(restored)).toHaveLength(1);
    [ownFinder, spoofedFinder, proxied, ownMember, honest, restored, own, spoofed].forEach(
      (value) => value.delete()
    );
    [box, ...edges].forEach((value) => value.delete());
  });

  test("each rev6 case keyed by its log equals reuse off", () => {
    const top = (finder: EdgeFinder) =>
      Object.assign(finder, {
        shouldKeep(this: EdgeFinder, edge: Parameters<EdgeFinder["shouldKeep"]>[0]) {
          const point = edge.startPoint;
          const z = point.z;
          point.delete();
          return EdgeFinder.prototype.shouldKeep.call(this, edge) && z > 5;
        },
      });
    class AtHeight extends EdgeFinder {
      constructor(private readonly z: number) {
        super();
      }
      override shouldKeep(edge: Parameters<EdgeFinder["shouldKeep"]>[0]): boolean {
        const point = edge.startPoint;
        const z = point.z;
        point.delete();
        return super.shouldKeep(edge) && Math.abs(z - this.z) < 1e-6;
      }
    }
    const box = () => makeBaseBox(30, 20, 10);
    const models: Record<string, (p: number) => AnyShape> = {
      subclass: (p) =>
        box().fillet({ radius: 1, filter: new AtHeight(p * 10).inDirection("X") }),
      own: (p) => {
        const filter = new EdgeFinder().inDirection("X");
        return box().fillet({ radius: 1, filter: p === 1 ? top(filter) : filter });
      },
      built: (p) =>
        box().fillet({
          radius: 1,
          filter: new EdgeFinder().either([
            (e) => (p === 1 ? top(e) : e).inDirection("X"),
          ]),
        }),
      replaced: (p) => {
        const filter = new EdgeFinder().inDirection("X").ofLength(30);
        if (p === 1) {
          const other = new EdgeFinder().inDirection("X").inPlane("XY", 10);
          (filter as unknown as { filters: unknown[] }).filters[1] = (
            other as unknown as { filters: unknown[] }
          ).filters.at(-1);
        }
        return box().fillet({ radius: 1, filter });
      },
      kept: (p) => {
        const shape = box();
        const edges = bypassOperationCache(() => shape.edges);
        const filter = new EdgeFinder().inList(edges);
        if (p === 1) edges.splice(0, 4);
        return shape.fillet({ radius: 1, filter });
      },
    };
    for (const [name, model] of Object.entries(models)) {
      const off = [0, 1].map((p) => {
        const shape = model(p);
        const print = fingerprint([shape]);
        shape.delete();
        return print;
      });
      expect(off[0], name).not.toEqual(off[1]);
      const cache = createTestCache();
      setOperationCache(cache.cache);
      const on = [0, 1, 0, 1].map((p) => {
        cache.beginBuild();
        const shape = model(p);
        return bypassOperationCache(() => fingerprint([shape]));
      });
      setOperationCache(undefined);
      cache.dispose();
      expect(on, name).toEqual([off[0], off[1], off[0], off[1]]);
    }
  });

  test("a predicate, a deletion or a change made with no cache leaves no log", () => {
    const before = new EdgeFinder().inDirection("Z");
    setOperationCache(recordingCache().cache);
    expect(finderClauseLog(before)).toBeUndefined();
    const predicate = new EdgeFinder().when(() => true);
    expect(finderClauseLog(predicate)).toBeUndefined();
    const deleted = new EdgeFinder().inDirection("Z");
    deleted.delete();
    expect(finderClauseLog(deleted)).toBeUndefined();
    expect(finderClauseLog({})).toBeUndefined();
    setOperationCache(undefined);
    before.delete();
  });

  test("with a tracing cache the log holds the values the clauses ran with", () => {
    setOperationCache(testTracer());
    const finder = new FaceFinder().inPlane("XY", scalar(4) as unknown as number);
    expect(finderClauseLog(finder)).toEqual([["inPlane", ["XY", 4], 2]]);
    finder.delete();
  });

  test("a fillet hit deletes the finder of its config as a miss does", () => {
    const run = () => {
      const filter = new EdgeFinder().inDirection("Z");
      const kept = new EdgeFinder().inDirection("Z");
      const box = makeBaseBox(10, 10, 10);
      const a = box.fillet({ radius: 1, filter });
      const b = box.fillet({ radius: 1, filter: kept, keep: true });
      const state = bypassOperationCache(() => [isDeleted(filter), isDeleted(kept)]);
      const deleted = bypassOperationCache(() => {
        let gone: boolean;
        try {
          filter.inDirection("X");
          gone = false;
        } catch {
          gone = true;
        }
        return gone;
      });
      bypassOperationCache(() => [a, b, box, kept].forEach((value) => value.delete()));
      return { state, deleted };
    };
    const off = run();
    expect(off.deleted).toBe(true);
    const cache = createTestCache();
    setOperationCache(cache.cache);
    cache.beginBuild();
    const miss = run();
    cache.beginBuild();
    const hit = run();
    expect(cache.stats.misses).toBe(0);
    expect(cache.stats.opaque).toBe(0);
    setOperationCache(undefined);
    cache.dispose();
    expect(miss).toEqual(off);
    expect(hit).toEqual(off);
  });
  test("after a hit, a kept finder stays usable and a released one is opaque", () => {
    const cache = createTestCache();
    setOperationCache(cache.cache);
    const run = () => {
      const box = makeBaseBox(10, 10, 10);
      const kept = new EdgeFinder().inDirection("Z");
      const released = new EdgeFinder().inDirection("Z");
      const a = box.fillet({ radius: 1, filter: kept, keep: true });
      const b = box.fillet({ radius: 1, filter: released });
      return { box, kept, released, a, b };
    };
    cache.beginBuild();
    const first = run();
    cache.beginBuild();
    const second = run();
    // Stats are per build: the second build is all hits.
    expect(cache.stats.misses).toBe(0);
    expect(cache.stats.opaque).toBe(0);
    // The kept finder still selects: its log is intact and it keys a hit.
    expect(finderClauseLog(second.kept)).toEqual([["inDirection", ["Z"], 1]]);
    const again = second.box.fillet({ radius: 1, filter: second.kept, keep: true });
    expect(cache.stats.opaque).toBe(0);
    expect(bypassOperationCache(() => second.kept.find(second.box))).toHaveLength(4);
    // The released one was deleted by the hit, so it has no log.
    expect(finderClauseLog(second.released)).toBeUndefined();
    // A second use is not keyed by its old clauses: it is opaque.
    const reused = second.box.fillet({ radius: 1, filter: second.released });
    expect(cache.stats.opaque).toBe(1);
    setOperationCache(undefined);
    cache.dispose();
    void [first, again, reused];
  });
});

describe("parametric functions", () => {
  test("sweepSketch keys its step on a copy of its configuration, which the sweep uses", () => {
    const { cache, steps } = recordingCache();
    setOperationCache(cache);
    const path = draw().vLine(10).done().sketchOnPlane("XZ") as Sketch;
    const config = { frenet: true };
    const swept = path.sweepSketch(
      (plane: Plane) => sketchCircle(1, { plane }) as Sketch,
      config
    );
    setOperationCache(undefined);
    const step = steps.find(({ op }) => op === "Sketch.sweepSketch");
    expect(isLibraryObject(step?.values)).toBe(true);
    // A library copy with the same values: what the key reads is what the
    // sweep reads, and the caller's object is never read again.
    expect(step?.values?.[1]).toEqual(config);
    expect(step?.values?.[1]).not.toBe(config);
    expect(isLibraryObject(step?.values?.[1])).toBe(true);
    swept.delete();
  });
  test("drawParametricFunction keys its kernel step on the sampled points", () => {
    const { cache, steps } = recordingCache();
    setOperationCache(cache);
    const drawing = drawParametricFunction((t) => [t, t * t], {
      pointsCount: 4,
    });
    setOperationCache(undefined);
    expect(steps).toEqual([
      {
        op: "drawParametricFunction",
        values: [
          [
            [0, 0],
            [0.25, 0.0625],
            [0.5, 0.25],
            [0.75, 0.5625],
            [1, 1],
          ],
          {},
          false,
        ],
      },
    ]);
    expect(drawing.boundingBox.width).toBeCloseTo(1);
  });
});

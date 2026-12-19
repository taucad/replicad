/**
 * The parameter seam (`OperationCache.resolve` and `read`): with a test tracer
 * whose scalars are objects wrapping numbers, every argument of every routed
 * operation reaches `resolve` and the implementation runs with plain numbers;
 * members that are not operations, routed constructors and unrouted free
 * functions resolve too; evaluated-geometry reads reach `read`; values user
 * callbacks return are resolved; a traced build equals the untraced build.
 * Without a tracer nothing is resolved, copied or installed.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import * as replicad from "../../src/index";
import {
  CompoundSketch,
  Plane,
  Sketch,
  Sketcher,
  Vector,
  drawParametricFunction,
  drawRectangle,
  makeBaseBox,
  makeBox,
  makeCylinder,
  measureArea,
  measureDistanceBetween,
  measureLength,
  measureVolume,
  setOperationCache,
  sketchParametricFunction,
  sketchRectangle,
  drawRoundedRectangle,
  type AnyShape,
  type OperationCache,
  type OperationRequest,
  type Shape3D,
} from "../../src/index";
import { Plane as PlaneClass, Vector as VectorClass } from "../../src/geom";
import SketcherClass from "../../src/Sketcher";
import SketchClass from "../../src/sketches/Sketch";
import CompoundSketchClass from "../../src/sketches/CompoundSketch";
import { _resolveArgs } from "../../src/operationCacheHook";
import {
  GEOMETRY_READS,
  READ_FUNCTION_NAMES,
  routeConstructor,
  routedFunctions,
  routeFunction,
  traceFunction,
  tracedFunctions,
} from "../../src/operationCache";
import {
  classEffects,
  functionEffects,
  ROUTED_FUNCTION_NAMES,
} from "../../src/operationEffects";
import {
  callbackClosure,
  consumeCheck,
  corpus,
  deleteAll,
  finderClosure,
  fingerprint,
  upstreamOps,
} from "./models";
import {
  coercions,
  holdsScalar,
  plain,
  resetCoercions,
  Scalar,
  scalar,
  scalarParams,
  testTracer,
  type TestTracer,
} from "./testTracer";

vi.setConfig({ testTimeout: 120_000 });

const restores: (() => void)[] = [];
afterEach(() => {
  setOperationCache(undefined);
  restores.splice(0).reverse().forEach((restore) => restore());
  resetCoercions();
});

/** Replaces a prototype member until the end of the test. */
const spyOn = (
  prototype: object,
  key: string,
  descriptor: PropertyDescriptor
): void => {
  const original = Object.getOwnPropertyDescriptor(prototype, key)!;
  Object.defineProperty(prototype, key, { ...original, ...descriptor });
  restores.push(() => Object.defineProperty(prototype, key, original));
};

/** Arguments of every shape a seam must resolve: bare, in arrays, in objects. */
const tracedArgs = (): unknown[] => [
  scalar(1, "a0"),
  [scalar(2, "a1x"), 3, [scalar(4, "a1z")]],
  { radius: scalar(5, "a2r"), keep: true },
  scalar(6, "a3"),
];

/** The last resolve records of an operation are its arguments, in order. */
const expectArgumentsResolved = (
  tracer: TestTracer,
  record: TestTracer["operations"][number]
): void => {
  const tail = record.sites.slice(record.sites.length - record.args.length);
  expect(tail.map(({ op, index }) => [op, index])).toEqual(
    record.args.map((_, index) => [record.op, index])
  );
  record.args.forEach((value, index) =>
    expect(tail[index]!.traced).toBe(holdsScalar(value))
  );
  expect(record.resolved.some((value) => holdsScalar(value))).toBe(false);
  void tracer;
};

/** Routed prototype members (methods and setters), from the effect table. */
const routedMembers = () => {
  const members: {
    op: string;
    prototype: object;
    key: string;
    kind: "method" | "setter";
  }[] = [];
  for (const entry of classEffects()) {
    if (!entry.routed) continue;
    const prototype = entry.target.prototype;
    for (const key of Object.getOwnPropertyNames(prototype)) {
      if (key === "constructor" || key.startsWith("_")) continue;
      const descriptor = Object.getOwnPropertyDescriptor(prototype, key)!;
      if (typeof descriptor.value === "function") {
        if (entry.unrouted?.includes(key)) continue;
        members.push({ op: `${entry.op}.${key}`, prototype, key, kind: "method" });
      } else if (descriptor.set && !entry.unrouted?.includes(`set:${key}`)) {
        members.push({
          op: `set:${entry.op}.${key}`,
          prototype,
          key,
          kind: "setter",
        });
      }
    }
  }
  return members;
};

/** Members that are not operations: unrouted members and described classes. */
const describedMembers = () => {
  const members: {
    op: string;
    prototype: object;
    key: string;
    kind: "method" | "setter";
  }[] = [];
  for (const entry of classEffects()) {
    const prototype = entry.target.prototype;
    for (const key of Object.getOwnPropertyNames(prototype)) {
      if (key === "constructor" || key.startsWith("_")) continue;
      const descriptor = Object.getOwnPropertyDescriptor(prototype, key)!;
      if (typeof descriptor.value === "function") {
        if (entry.routed && !entry.unrouted?.includes(key)) continue;
        members.push({ op: `${entry.op}.${key}`, prototype, key, kind: "method" });
      } else if (
        descriptor.set &&
        (!entry.routed || entry.unrouted?.includes(`set:${key}`))
      ) {
        members.push({
          op: `set:${entry.op}.${key}`,
          prototype,
          key,
          kind: "setter",
        });
      }
    }
  }
  return members;
};

describe("W23 every routed argument reaches resolve", () => {
  test("every routed method and setter resolves each argument before compute", () => {
    const members = routedMembers();
    expect(members.length).toBeGreaterThan(150);
    const received = new Map<string, unknown[]>();
    for (const { op, prototype, key, kind } of members) {
      if (kind === "method")
        spyOn(prototype, key, {
          value(...args: unknown[]) {
            received.set(op, args);
          },
        });
      else
        spyOn(prototype, key, {
          set(value: unknown) {
            received.set(op, [value]);
          },
        });
    }
    const tracer = testTracer();
    setOperationCache(tracer);
    for (const { op, prototype, key, kind } of members) {
      const receiver = Object.create(prototype);
      const args = kind === "method" ? tracedArgs() : [scalar(7, "set")];
      if (kind === "method") receiver[key](...args);
      else receiver[key] = args[0];
      const record = tracer.operations.at(-1)!;
      expect(record.op).toBe(op);
      expect(record.args).toEqual(args);
      expectArgumentsResolved(tracer, record);
      // `compute` ran the implementation with plain values.
      expect(received.get(op)).toEqual(plain(args));
      expect(holdsScalar(received.get(op))).toBe(false);
    }
    expect(tracer.leaks).toEqual([]);
    expect(coercions).toEqual([]);
  });

  test("every routed free function resolves each argument before compute", () => {
    expect(ROUTED_FUNCTION_NAMES.length).toBeGreaterThan(60);
    const tracer = testTracer();
    setOperationCache(tracer);
    for (const name of ROUTED_FUNCTION_NAMES) {
      // The export is the routed function built from the effect table.
      expect((replicad as Record<string, unknown>)[name]).toBe(
        routedFunctions[name]
      );
      let received: unknown[] | undefined;
      const routed = routeFunction(
        name,
        (...args: unknown[]) => {
          received = args;
        },
        functionEffects[name]
      );
      const args = tracedArgs();
      routed(...args);
      const record = tracer.operations.at(-1)!;
      expect(record.op).toBe(name);
      expectArgumentsResolved(tracer, record);
      expect(received).toEqual(plain(args));
    }
    expect(tracer.leaks).toEqual([]);
  });

  test("members that are not operations resolve their arguments", () => {
    const members = describedMembers();
    expect(members.length).toBeGreaterThan(150);
    const received = new Map<string, unknown[]>();
    for (const { op, prototype, key, kind } of members) {
      if (kind === "method")
        spyOn(prototype, key, {
          value(...args: unknown[]) {
            received.set(op, args);
          },
        });
      else
        spyOn(prototype, key, {
          set(value: unknown) {
            received.set(op, [value]);
          },
        });
    }
    const tracer = testTracer();
    setOperationCache(tracer);
    for (const { op, prototype, key, kind } of members) {
      const receiver = Object.create(prototype);
      const args = kind === "method" ? tracedArgs() : [scalar(7, "set")];
      const before = tracer.resolves.length;
      if (kind === "method") receiver[key](...args);
      else receiver[key] = args[0];
      expect(
        tracer.resolves.slice(before).map(({ op, index }) => [op, index])
      ).toEqual(args.map((_, index) => [op, index]));
      expect(received.get(op)).toEqual(plain(args));
    }
    // No member that is not an operation reached `operation`.
    expect(tracer.operations).toEqual([]);
  });

  test("unrouted free functions resolve their arguments", () => {
    const names = Object.keys(tracedFunctions);
    for (const name of names) {
      expect((replicad as Record<string, unknown>)[name]).toBe(
        (tracedFunctions as Record<string, unknown>)[name]
      );
      expect(functionEffects[name]?.routed).toBe(false);
    }
    const tracer = testTracer();
    setOperationCache(tracer);
    let received: unknown[] | undefined;
    const traced = traceFunction("probe", (...args: unknown[]) => {
      received = args;
    });
    const args = tracedArgs();
    traced(...args);
    expect(tracer.resolves.map(({ op, index }) => [op, index])).toEqual(
      args.map((_, index) => ["probe", index])
    );
    expect(received).toEqual(plain(args));

    // Real functions: a plane and a translation from scalars.
    const plane = replicad.makePlane("XY", [0, 0, scalar(5, "z")] as never);
    // A number read back from the plane is a read (the closure rule).
    expect((plane.origin.z as unknown as Scalar).value).toBe(5);
    plane.delete();
    expect(replicad.isPoint([scalar(1), scalar(2)] as never)).toBe(true);
    setOperationCache(undefined);
  });
});

describe("W23 geometry reads reach read", () => {
  test("every geometry read member and getter of the effect table reports through read", () => {
    const pairs: { op: string; prototype: object; key: string; getter: boolean }[] =
      [];
    for (const entry of classEffects()) {
      const prototype = entry.target.prototype;
      for (const key of Object.getOwnPropertyNames(prototype)) {
        if (!GEOMETRY_READS.has(key)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(prototype, key)!;
        const getter = typeof descriptor.value !== "function";
        pairs.push({
          op: `${getter ? "get:" : ""}${entry.op}.${key}`,
          prototype,
          key,
          getter,
        });
        if (getter) spyOn(prototype, key, { get: () => 42 });
        else spyOn(prototype, key, { value: () => 42 });
      }
    }
    const tracer = testTracer();
    setOperationCache(tracer);
    for (const { op, prototype, key, getter } of pairs) {
      const receiver = Object.create(prototype);
      const value = getter ? receiver[key] : receiver[key](scalar(0.5, "t"));
      expect(value).toBeInstanceOf(Scalar);
      expect((value as Scalar).value).toBe(42);
      const read = tracer.reads.at(-1)!;
      expect([read.op, read.receiver, read.value]).toEqual([op, receiver, 42]);
    }
    const names = new Set(pairs.map(({ key }) => key));
    // Every name of the read list exists on some class of the table.
    expect([...names].sort()).toEqual([...GEOMETRY_READS].sort());
    expect(GEOMETRY_READS.size).toBe(22);
    expect(pairs.length).toBeGreaterThanOrEqual(30);
  });

  test("the measure functions report through read, and only user reads are reported", () => {
    const box = makeBaseBox(10, 20, 30);
    const other = makeBaseBox(1, 1, 1).translate(0, 0, 40);
    const tracer = testTracer();
    setOperationCache(tracer);
    const volume = measureVolume(box);
    const area = measureArea(box);
    const length = measureLength(box.edges[0]!);
    const distance = measureDistanceBetween(box, other);
    expect(tracer.reads.map(({ op }) => op)).toEqual(READ_FUNCTION_NAMES);
    expect(READ_FUNCTION_NAMES).toEqual([
      "measureVolume",
      "measureArea",
      "measureLength",
      "measureDistanceBetween",
    ]);
    expect((volume as unknown as Scalar).value).toBeCloseTo(6000, 9);
    expect((area as unknown as Scalar).value).toBeCloseTo(2200, 9);
    expect((length as unknown as Scalar).value).toBeGreaterThan(0);
    expect((distance as unknown as Scalar).value).toBeCloseTo(10, 9);

    // A real getter and a method on a curve, and the reads they return.
    tracer.reads.length = 0;
    const bounds = box.boundingBox.bounds;
    const edge = box.edges[0]!;
    const point = edge.pointAt(scalar(0.5, "t") as never);
    expect(tracer.reads.map(({ op }) => op)).toEqual([
      "get:Shape.boundingBox",
      "get:BoundingBox.bounds",
      "Shape.pointAt",
    ]);
    expect(holdsScalar(bounds)).toBe(true);
    expect(point).toBeInstanceOf(VectorClass);

    // Operations and the library's own reads report nothing.
    tracer.reads.length = 0;
    const filleted = box.fillet(1, (e) => e.inPlane("XY", 30));
    const shelled = makeBaseBox(10, 10, 10).shell(1, (f) =>
      f.inPlane("XY", 10)
    );
    expect(tracer.reads).toEqual([]);
    setOperationCache(undefined);
    deleteAll([box, other, filleted, shelled, edge, point]);
  });
});

describe("Release 2 closure rule: every number user code reads reports", () => {
  test("a number derived from evaluated geometry through a member outside the read list reports", () => {
    // W23's gap: makePlaneFromFace(face).origin reached user code unseen.
    const box = makeBaseBox(10, 20, 30);
    const face = box.faces.find(
      (candidate) => candidate.boundingBox.bounds[0][2] === 30
    )!;
    const tracer = testTracer();
    setOperationCache(tracer);
    const plane = replicad.makePlaneFromFace(face);
    const origin = plane.origin;
    const z = origin.z;
    const tuple = origin.toTuple();
    setOperationCache(undefined);
    expect((z as unknown as Scalar).value).toBeCloseTo(30, 9);
    expect(holdsScalar(tuple)).toBe(true);
    expect(tracer.reads.map(({ op }) => op)).toEqual([
      "get:Vector.z",
      "Vector.toTuple",
    ]);
    deleteAll([box, plane]);
  });

  test("results holding numbers in arrays and plain objects report; other results do not", () => {
    const tracer = testTracer();
    setOperationCache(tracer);
    const numbers = traceFunction("probe.numbers", () => ({ at: [1, [2]] }));
    const text = traceFunction("probe.text", () => "label");
    const flag = traceFunction("probe.flag", () => true);
    const nothing = traceFunction("probe.nothing", () => undefined);
    const nested = numbers() as unknown as { at: [Scalar, [Scalar]] };
    expect(text()).toBe("label");
    expect(flag()).toBe(true);
    expect(nothing()).toBeUndefined();
    setOperationCache(undefined);
    expect(nested.at[0]).toBeInstanceOf(Scalar);
    expect(nested.at[1][0]).toBeInstanceOf(Scalar);
    expect(tracer.reads.map(({ op }) => op)).toEqual(["probe.numbers"]);
  });

  test("polysideInnerRadius resolves its arguments and reports its result", () => {
    const tracer = testTracer();
    setOperationCache(tracer);
    resetCoercions();
    const radius = replicad.polysideInnerRadius(
      scalar(10, "radius") as never,
      scalar(4, "sides") as never,
      scalar(-1, "sagitta") as never
    );
    setOperationCache(undefined);
    expect(coercions).toEqual([]);
    expect(
      tracer.resolves
        .filter(({ op }) => op === "polysideInnerRadius")
        .map(({ index, traced }) => [index, traced])
    ).toEqual([
      [0, true],
      [1, true],
      [2, true],
    ]);
    expect(tracer.reads.map(({ op, value }) => [op, value])).toEqual([
      ["polysideInnerRadius", 10 * Math.cos(Math.PI / 4) - 1],
    ]);
    expect(radius).toBeInstanceOf(Scalar);
    expect((radius as unknown as Scalar).value).toBeCloseTo(
      10 * Math.cos(Math.PI / 4) - 1,
      12
    );
  });

  test("a member or function the tracer declares modelled is left to it", () => {
    const tracer = testTracer({
      modelled: ["polysideInnerRadius", "get:Vector.z"],
    });
    setOperationCache(tracer);
    resetCoercions();
    // Not resolved, not reported: the scalar reaches the helper's own
    // arithmetic, which a tracer that models the helper answers for.
    expect(
      replicad.polysideInnerRadius(scalar(10, "radius") as never, 4)
    ).toBeCloseTo(10 * Math.cos(Math.PI / 4), 12);
    expect(coercions).toEqual(["radius"]);
    const vector = new Vector([1, 2, 3]);
    expect(vector.z).toBe(3);
    expect(vector.y).toBeInstanceOf(Scalar);
    setOperationCache(undefined);
    expect(
      tracer.resolves.filter(({ op }) => op === "polysideInnerRadius")
    ).toEqual([]);
    expect(tracer.reads.map(({ op }) => op)).toEqual(["get:Vector.y"]);
    vector.delete();
  });

  test("library code reads nothing: a traced build of the corpus reports no read", () => {
    const tracer = testTracer();
    setOperationCache(tracer);
    const shapes = corpus(scalarParams({ width: 60, hole: 4, angle: 15 }));
    setOperationCache(undefined);
    expect(tracer.reads).toEqual([]);
    deleteAll(shapes);
  });
});

describe("W23 callback returns are resolved", () => {
  /** Builds twice, plain and traced, and returns both results. */
  const both = <T>(build: (s: (value: number) => number) => T) => {
    const untraced = build((value) => value);
    const tracer = testTracer();
    setOperationCache(tracer);
    resetCoercions();
    const traced = build((value) => scalar(value) as unknown as number);
    setOperationCache(undefined);
    return { untraced, traced, tracer };
  };
  const callbackSites = (tracer: TestTracer, op: string) =>
    tracer.resolves.filter((site) => site.op === `callback:${op}`);

  test("drawParametricFunction", () => {
    const { untraced, traced, tracer } = both((s) =>
      drawParametricFunction(
        (t) => [s(20 * t), s(5 * Math.sin(Math.PI * t))],
        { pointsCount: 40 }
      )
    );
    expect(traced.serialize()).toBe(untraced.serialize());
    const sites = callbackSites(tracer, "drawParametricFunction");
    expect(sites).toHaveLength(41);
    expect(sites.every(({ traced, index }) => traced && index === -1)).toBe(true);
    expect(coercions).toEqual([]);
  });

  test("sketchParametricFunction", () => {
    const { untraced, traced, tracer } = both((s) =>
      sketchParametricFunction(
        (t) => [s(20 * t), s(5 * Math.sin(Math.PI * t))],
        { plane: "XZ" },
        { pointsCount: 30 }
      )
    );
    expect(measureLength(traced.wire)).toBe(measureLength(untraced.wire));
    expect(callbackSites(tracer, "sketchParametricFunction")).toHaveLength(31);
    expect(coercions).toEqual([]);
    deleteAll([traced, untraced]);
  });

  test("a finder when predicate", () => {
    // A scalar 0 is a truthy object: unresolved, every edge would be kept.
    const { untraced, traced, tracer } = both((s) => {
      let count = 0;
      const box = makeBaseBox(20, 20, 20);
      const result = box.fillet(1, (e) => e.when(() => s(count++ % 3 === 0 ? 1 : 0) as unknown as boolean));
      return { result, count };
    });
    expect(traced.count).toBe(untraced.count);
    expect(measureVolume(traced.result)).toBe(measureVolume(untraced.result));
    expect(traced.result.faces.length).toBe(untraced.result.faces.length);
    expect(callbackSites(tracer, "Finder.when")).toHaveLength(12);
    expect(coercions).toEqual([]);
    deleteAll([traced.result, untraced.result]);
  });

  test("fillet and chamfer radius functions", () => {
    const { untraced, traced, tracer } = both((s) => {
      let index = 0;
      const filleted = makeBaseBox(20, 20, 20).fillet(() =>
        index++ % 4 === 0 ? s(2) : null
      );
      const chamfered = makeBaseBox(20, 20, 20).chamfer(() => s(1.5));
      // A radius object whose face selection is a user callback with a
      // scalar: it runs as user code, so its clause resolves too.
      const angled = makeBaseBox(20, 20, 20).chamfer((edge) =>
        edge.boundingBox.depth > 1
          ? null
          : {
              distances: [s(1), s(2)] as [number, number],
              selectedFace: (f) => f.inPlane("XY", s(20)),
            }
      );
      return [filleted, chamfered, angled];
    });
    for (let i = 0; i < 3; i += 1) {
      expect(measureVolume(traced[i]!)).toBe(measureVolume(untraced[i]!));
      expect(traced[i]!.faces.length).toBe(untraced[i]!.faces.length);
    }
    expect(callbackSites(tracer, "Shape.fillet").length).toBe(12);
    expect(callbackSites(tracer, "Shape.chamfer").length).toBe(24);
    expect(
      tracer.resolves.some(
        (site) => site.op === "Finder.inPlane" && site.index === 1 && site.traced
      )
    ).toBe(true);
    // The read in the radius function is a user read, inside an operation.
    expect(tracer.reads.some(({ op }) => op === "get:Shape.boundingBox")).toBe(
      true
    );
    deleteAll([...traced, ...untraced]);
  });
});

describe("W23 routed constructors", () => {
  // A class whose constructor a user can call is a proxy (`routeConstructor`)
  // or is listed here with the reason it needs none.
  const NOT_ROUTED: Record<string, string> = {};

  test("every exported class is a routed constructor or excluded with a reason", () => {
    const classes = Object.entries(replicad).filter(([, value]) => {
      if (typeof value !== "function") return false;
      const owner = (value as { prototype?: { constructor?: unknown } })
        .prototype?.constructor;
      return /^class\b/.test(
        Function.prototype.toString.call(
          typeof owner === "function" ? owner : value
        )
      );
    }) as [string, { prototype: { constructor: unknown } }][];
    expect(classes.length).toBeGreaterThan(40);
    const problems: string[] = [];
    for (const [name, value] of classes) {
      const routed = value !== value.prototype.constructor;
      if (routed && name in NOT_ROUTED)
        problems.push(`${name}: routed and excluded`);
      if (!routed && !(name in NOT_ROUTED)) problems.push(`${name}: not routed`);
      if (routed)
        expect((value as unknown as { name: string }).name, name).toBe(name);
    }
    for (const name of Object.keys(NOT_ROUTED))
      if (!classes.some(([exported]) => exported === name))
        problems.push(`${name}: excluded but not an exported class`);
    expect(problems).toEqual([]);
  });

  // Plain numbers under a tracer: the constructor body is library code, so it
  // reports no read and gets no opaque value back (it used to throw "Cannot
  // normalize a vector with a zero norm" after reading Vector.Length).
  test("ProjectionCamera from plain numbers under a tracer reads nothing and builds", () => {
    const untraced = new replicad.ProjectionCamera([100, 0, 100]);
    const tracer = testTracer();
    setOperationCache(tracer);
    const camera = new replicad.ProjectionCamera([100, 0, 100]);
    setOperationCache(undefined);
    expect(tracer.reads).toEqual([]);
    expect(coercions).toEqual([]);
    expect(camera).toBeInstanceOf(replicad.ProjectionCamera);
    expect(camera.position.toTuple()).toEqual(untraced.position.toTuple());
    expect(camera.direction.toTuple()).toEqual(untraced.direction.toTuple());
    deleteAll([camera, untraced]);
  });

  test("FaceSketcher from plain numbers under a tracer reads nothing", () => {
    const build = () => {
      const box = makeBaseBox(10, 10, 10);
      const face = box.faces[0]!;
      const sketch = new replicad.FaceSketcher(face, [1, 1])
        .hLine(2)
        .vLine(2)
        .close();
      return { box, face, sketch };
    };
    const untraced = build();
    const tracer = testTracer();
    setOperationCache(tracer);
    const traced = build();
    setOperationCache(undefined);
    expect(tracer.reads.map(({ op }) => op)).toEqual([]);
    expect(coercions).toEqual([]);
    expect(traced.sketch.wire.length).toBeCloseTo(untraced.sketch.wire.length);
    deleteAll([
      traced.sketch,
      traced.face,
      traced.box,
      untraced.sketch,
      untraced.face,
      untraced.box,
    ]);
  });

  test("BlueprintSketcher and DrawingPen resolve their scalars", () => {
    for (const [name, build] of [
      [
        "BlueprintSketcher",
        (s: (value: number) => number) =>
          new replicad.BlueprintSketcher([s(2), 0]).hLine(5).vLine(5).close(),
      ],
      [
        "DrawingPen",
        (s: (value: number) => number) =>
          new replicad.DrawingPen([s(1), 0]).hLine(3).vLine(3).close(),
      ],
    ] as const) {
      const untraced = build((value) => value);
      const tracer = testTracer();
      setOperationCache(tracer);
      resetCoercions();
      const traced = build((value) => scalar(value, name) as unknown as number);
      setOperationCache(undefined);
      expect(coercions, name).toEqual([]);
      expect(
        tracer.resolves
          .filter(({ op }) => op === `new ${name}`)
          .map(({ index, traced: held }) => [index, held]),
        name
      ).toEqual([[0, true]]);
      expect(tracer.reads, name).toEqual([]);
      expect(traced.boundingBox.bounds, name).toEqual(
        untraced.boundingBox.bounds
      );
    }
  });

  test("Vector and Plane built from scalars resolve; instanceof, prototype and statics are the class's", () => {
    const tracer = testTracer();
    setOperationCache(tracer);
    const vector = new Vector([scalar(1), scalar(2), scalar(3)] as never);
    // Numbers read back reach user code through `read` (the closure rule).
    expect(plain([vector.x, vector.y, vector.z])).toEqual([1, 2, 3]);
    const plane = new Plane(
      [scalar(0), scalar(0), scalar(10)] as never,
      [scalar(1), 0, 0] as never,
      [0, 0, scalar(1)] as never
    );
    expect(plain(plane.origin.toTuple())).toEqual([0, 0, 10]);
    expect(plain(plane.zDir.toTuple())).toEqual([0, 0, 1]);
    expect(
      tracer.resolves
        .filter(({ op }) => op.startsWith("new "))
        .map(({ op, index, traced }) => [op, index, traced])
    ).toEqual([
      ["new Vector", 0, true],
      ["new Plane", 0, true],
      ["new Plane", 1, true],
      ["new Plane", 2, true],
    ]);
    setOperationCache(undefined);

    for (const [exported, klass] of [
      [Vector, VectorClass],
      [Plane, PlaneClass],
      [Sketcher, SketcherClass],
      [Sketch, SketchClass],
      [CompoundSketch, CompoundSketchClass],
    ] as [any, any][]) {
      expect(exported).not.toBe(klass);
      expect(exported.prototype).toBe(klass.prototype);
      expect(exported.name).toBe(klass.name);
      expect(exported.length).toBe(klass.length);
      for (const name of Object.getOwnPropertyNames(klass))
        expect(exported[name]).toBe(klass[name]);
    }
    expect(vector).toBeInstanceOf(Vector);
    expect(vector).toBeInstanceOf(VectorClass);
    expect(vector.constructor).toBe(VectorClass);
    const internal = new VectorClass([1, 0, 0]);
    expect(internal).toBeInstanceOf(Vector);
    expect(plane).toBeInstanceOf(Plane);
    expect(plane.clone()).toBeInstanceOf(Plane);
    // A static added to the class is visible through the export.
    (PlaneClass as any).probe = 1;
    restores.push(() => delete (PlaneClass as any).probe);
    expect((Plane as any).probe).toBe(1);
    // Subclassing the export constructs the class.
    class Tagged extends Vector {
      tag = "tagged";
    }
    const tagged = new Tagged([1, 2, 3]);
    expect(tagged).toBeInstanceOf(VectorClass);
    expect(tagged.tag).toBe("tagged");
    expect(tagged.y).toBe(2);
    deleteAll([vector, plane, internal, tagged]);
  });

  test("Sketcher, Sketch and CompoundSketch resolve their arguments and build the same solid", () => {
    const build = (s: (value: number) => number) => {
      const solid = new Sketcher("XZ", s(-20))
        .hLine(s(8))
        .vLine(4)
        .hLine(-8)
        .close()
        .extrude(s(3)) as Shape3D;
      const outer = sketchRectangle(20, 20);
      const inner = sketchRectangle(5, 5);
      const sketch = new Sketch(outer.wire, { defaultOrigin: [0, 0, s(2)] });
      const compound = new CompoundSketch([
        sketch,
        new Sketch(inner.wire),
      ]).extrude(s(4)) as Shape3D;
      return [solid, compound];
    };
    const untraced = build((value) => value);
    const tracer = testTracer();
    setOperationCache(tracer);
    const traced = build((value) => scalar(value) as unknown as number);
    setOperationCache(undefined);
    expect(fingerprint(traced)).toEqual(fingerprint(untraced));
    const constructed = new Set(
      tracer.resolves.filter(({ op }) => op.startsWith("new ")).map(({ op }) => op)
    );
    expect([...constructed].sort()).toEqual([
      "new CompoundSketch",
      "new Sketch",
      "new Sketcher",
    ]);
    expect(tracer.leaks).toEqual([]);
    expect(coercions).toEqual([]);
    deleteAll([...traced, ...untraced]);
  });
});

/** Volume, area, bounding box and face and edge counts of each shape. */
const metrics = (shapes: readonly AnyShape[]) =>
  shapes.map((shape) => {
    const solid = "fuse" in shape;
    return {
      faces: shape.faces.length,
      edges: shape.edges.length,
      volume: solid ? measureVolume(shape as Shape3D) : null,
      area: solid ? measureArea(shape as Shape3D) : null,
      bounds: shape.boundingBox.bounds,
    };
  });

const hollowBox = (p: {
  width: number;
  length: number;
  cornerRadius: number;
  height: number;
  thickness: number;
}) => {
  const outer = drawRoundedRectangle(p.width, p.length, p.cornerRadius)
    .sketchOnPlane()
    .extrude(p.height) as Shape3D;
  return [outer.shell(p.thickness, (f) => f.inPlane("XY", p.height))];
};

const plate = (p: { size: number; hole: number; depth: number; radius: number }) => {
  const block = makeBox([0, 0, 0], [p.size, p.size, p.depth]);
  const bored = block.cut(makeCylinder(p.hole, p.depth, [5, 5, 0]));
  const slot = (drawRectangle(p.size, p.hole).sketchOnPlane("XY", p.depth) as any)
    .extrude(-1) as Shape3D;
  return [
    bored.cut(slot).fillet(p.radius, (e) => e.inDirection("Z")),
  ];
};

describe("W23 I11 a traced build equals the untraced build", () => {
  const cases: [string, (p: any) => AnyShape[], Record<string, unknown>][] = [
    ["hollowBox", hollowBox, { width: 40, length: 30, cornerRadius: 5, height: 20, thickness: 2 }],
    ["plate", plate, { size: 30, hole: 3, depth: 6, radius: 1 }],
    ["corpus", corpus, { width: 60, hole: 4, angle: 15 }],
    ["upstreamOps", upstreamOps, { limit: 12, hole: 3, simplify: true }],
    ["finderClosure", finderClosure, { top: true, radius: 2 }],
    ["consumeCheck", (p) => consumeCheck(p).shapes, { size: 7 }],
  ];

  test.each(cases)("%s", (_name, model, params) => {
    const untraced = model(params);
    const tracer = testTracer();
    setOperationCache(tracer);
    resetCoercions();
    const traced = model(scalarParams(params));
    setOperationCache(undefined);
    // No scalar reached the library: none was coerced, none survived
    // resolution, and every routed argument was resolved.
    expect(coercions).toEqual([]);
    expect(tracer.leaks).toEqual([]);
    for (const record of tracer.operations)
      expectArgumentsResolved(tracer, record);
    expect(tracer.resolves.some(({ traced }) => traced)).toBe(true);
    // The same operations with the same resolved arguments.
    const untracedTracer = testTracer();
    setOperationCache(untracedTracer);
    const again = model(params);
    setOperationCache(undefined);
    expect(tracer.operations.map(({ op }) => op)).toEqual(
      untracedTracer.operations.map(({ op }) => op)
    );
    expect(
      tracer.operations.map(({ resolved }) => JSON.stringify(resolved, numbersOnly))
    ).toEqual(
      untracedTracer.operations.map(({ resolved }) =>
        JSON.stringify(resolved, numbersOnly)
      )
    );
    // The same geometry.
    expect(metrics(traced)).toEqual(metrics(untraced));
    expect(fingerprint(traced)).toEqual(fingerprint(untraced));
    deleteAll([...traced, ...untraced, ...again]);
  });

  test("callbackClosure: a sweep factory and a finder callback run as user code", () => {
    const params = { h: 20, radius: 2, profile: 3 };
    const untraced = callbackClosure(params);
    const tracer = testTracer({ opaqueReads: false });
    setOperationCache(tracer);
    resetCoercions();
    const traced = callbackClosure({
      h: 20,
      radius: scalar(2, "radius") as unknown as number,
      profile: scalar(3, "profile") as unknown as number,
    });
    setOperationCache(undefined);
    expect(coercions).toEqual([]);
    // `sketchCircle(p.profile)` inside the sweep factory resolved.
    expect(
      tracer.resolves.some(
        ({ op, index, traced }) => op === "sketchCircle" && index === 0 && traced
      )
    ).toBe(true);
    expect(fingerprint(traced as AnyShape[])).toEqual(
      fingerprint(untraced as AnyShape[])
    );
    deleteAll([...traced, ...untraced]);
  });
});

/** JSON replacer keeping numbers, strings, booleans, arrays and plain objects. */
function numbersOnly(this: unknown, _key: string, value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return typeof value === "function" ? "fn" : value;
  }
  if (Array.isArray(value)) return value;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null
    ? value
    : `<${(value as object).constructor?.name ?? "object"}>`;
}

describe("W23 inert without a tracer", () => {
  test("with no cache, _resolveArgs returns the arguments themselves", () => {
    const args = [scalar(1), [scalar(2)]];
    expect(_resolveArgs("probe", args)).toBe(args);
  });

  test("with a cache that does not trace, nothing is resolved and described classes are untouched; finder clauses are logged (cache-level, not tracer-level)", () => {
    const resolved: boolean[] = [];
    const cache: OperationCache = {
      operation<T>(request: OperationRequest<T>): T {
        resolved.push(request.resolved === request.args);
        return request.compute();
      },
      step: (request) => request.compute(),
      elements: () => undefined,
    };
    const before = [
      VectorClass.prototype.add,
      Object.getOwnPropertyDescriptor(VectorClass.prototype, "x")!.get,
      Object.getOwnPropertyDescriptor(
        replicad.EdgeFinder.prototype,
        "applyFilter"
      )!.value,
    ];
    const clause = Object.getOwnPropertyDescriptor(
      replicad.EdgeFinder.prototype,
      "inPlane"
    )!.value;
    setOperationCache(cache);
    expect([
      VectorClass.prototype.add,
      Object.getOwnPropertyDescriptor(VectorClass.prototype, "x")!.get,
      Object.getOwnPropertyDescriptor(
        replicad.EdgeFinder.prototype,
        "applyFilter"
      )!.value,
    ]).toEqual(before);
    // Finder clauses are logged for `finderClauseLog` with any cache, and
    // restored with it.
    expect(
      Object.getOwnPropertyDescriptor(replicad.EdgeFinder.prototype, "inPlane")!
        .value
    ).not.toBe(clause);
    const shapes = corpus({ width: 60, hole: 4, angle: 0 });
    expect(resolved.length).toBeGreaterThan(50);
    expect(resolved.every(Boolean)).toBe(true);
    // Replacing it with a tracer installs the tracing members, and back.
    setOperationCache(testTracer());
    expect(VectorClass.prototype.add).not.toBe(before[0]);
    setOperationCache(cache);
    expect(VectorClass.prototype.add).toBe(before[0]);
    setOperationCache(undefined);
    expect(VectorClass.prototype.add).toBe(before[0]);
    expect(
      Object.getOwnPropertyDescriptor(replicad.EdgeFinder.prototype, "inPlane")!
        .value
    ).toBe(clause);
    deleteAll(shapes);
  });

  test("with no tracer, routed constructors and traced functions pass their arguments unchanged", () => {
    const seen: unknown[][] = [];
    class Probe {
      constructor(...args: unknown[]) {
        seen.push(args);
      }
    }
    const Routed = routeConstructor("Probe", Probe);
    const args = [scalar(1), { a: scalar(2) }];
    new Routed(...args);
    expect(seen[0]).toEqual(args);
    expect(seen[0]![0]).toBe(args[0]);
    expect(seen[0]![1]).toBe(args[1]);

    let received: IArguments | undefined;
    let self: unknown;
    const traced = traceFunction("probe", function (this: unknown) {
      // eslint-disable-next-line prefer-rest-params
      received = arguments;
      self = this;
    });
    const receiver = {};
    traced.call(receiver, args[0], args[1]);
    expect(self).toBe(receiver);
    expect(received![0]).toBe(args[0]);
    expect(received![1]).toBe(args[1]);
  });
});

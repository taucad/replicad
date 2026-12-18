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
  drawParametricFunction,
  EdgeFinder,
  FaceFinder,
  finderClauseLog,
  makeBaseBox,
  makeLine,
  assembleWire,
  setOperationCache,
  Sketch,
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
      ["inDirection", ["Z"]],
      ["ofLength", [10]],
    ]);
    // A clause the library calls inside another one is not logged.
    expect(finderClauseLog(new FaceFinder().inPlane("XY", 2))).toEqual([
      ["inPlane", ["XY", 2]],
    ]);
    const copy = finder.clone().inDirection("X");
    expect(finderClauseLog(copy)).toHaveLength(3);
    expect(finderClauseLog(finder)).toHaveLength(2);
    expect(finderClauseLog(new EdgeFinder())).toEqual([]);
    const either = (f: EdgeFinder) => f.inDirection("X");
    expect(finderClauseLog(new EdgeFinder().either([either]))).toEqual([
      ["either", [[either]]],
    ]);
    finder.delete();
    copy.delete();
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
    expect(finderClauseLog(finder)).toEqual([["inPlane", ["XY", 4]]]);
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
});

describe("parametric functions", () => {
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

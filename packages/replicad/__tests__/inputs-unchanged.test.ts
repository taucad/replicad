/**
 * Shapes share their `TShape` with their clones and with the results that kept
 * a part of them. An operation that writes to its input therefore changes
 * other shapes, and what is built from those later depends on what was built
 * before.
 */
import { describe, expect, test } from "vitest";
import {
  deserializeShape,
  drawCircle,
  drawRectangle,
  getOC,
  makeBaseBox,
  measureArea,
  measureVolume,
  type Shape3D,
} from "../src/index";
import { iterTopo } from "../src/shapeFunctions/index";

const prism = (width: number, depth: number, base: number, height: number) =>
  drawRectangle(width, depth)
    .sketchOnPlane("XY", base)
    .extrude(height) as Shape3D;

const plate = (width: number) => prism(width, 44.5, 0, 23.3);
/** Its side is at x = -14.4, 0.0001 mm inside that of a plate 28.8002 wide. */
const boss = () => prism(7.4, 12.6, 23.3, 8.5).translate(-10.7, 1.6, 0);

/** Every tolerance of a shape, in explorer order. */
const tolerances = (shape: Shape3D): number[] => {
  const oc = getOC();
  return (["face", "edge", "vertex"] as const).flatMap((kind) =>
    Array.from(iterTopo(shape.wrapped, kind), (item) => {
      const tolerance = oc.BRep_Tool.Tolerance(item as never);
      item.delete();
      return tolerance;
    })
  );
};

const roundTopOfPlate = (shape: Shape3D) =>
  shape.fillet(0.45, (e) => e.inDirection("X").inPlane("XY", 23.3));

describe("operations leave their inputs as they were", () => {
  /** A solid whose fillets make OpenCascade raise tolerances. */
  const nearlyFlush = () => plate(28.8002).fuse(boss());

  const operations: Record<string, () => [Shape3D[], () => unknown]> = {
    fuse: () => {
      const [a, b] = [plate(28.8002), boss()];
      return [[a, b], () => roundTopOfPlate(a.fuse(b))];
    },
    "fuse without cleanup": () => {
      const [a, b] = [plate(28.8002), boss()];
      return [[a, b], () => roundTopOfPlate(a.fuse(b, { simplify: false }))];
    },
    fillet: () => {
      const a = nearlyFlush();
      return [[a], () => roundTopOfPlate(a)];
    },
    cut: () => {
      const [a, b] = [boss(), prism(7.4, 12.6, 23.3, 8.5).translate(-3.3001, 1.6, 0)];
      return [[a, b], () => a.cut(b)];
    },
    intersect: () => {
      const [a, b] = [boss(), prism(7.4, 12.6, 23.3, 8.5).translate(-3.3001, 1.6, 0)];
      return [[a, b], () => a.intersect(b)];
    },
    cutPlane: () => {
      const a = nearlyFlush();
      return [[a], () => a.cutPlane("XY", 23.3001)];
    },
    split: () => {
      const a = nearlyFlush();
      return [[a], () => a.split("XY", 23.3001)];
    },
    chamfer: () => {
      const a = nearlyFlush();
      return [
        [a],
        () => a.chamfer(0.3, (e) => e.inDirection("X").inPlane("XY", 23.3)),
      ];
    },
    shell: () => {
      const a = prism(30, 25, 0, 15).fuse(
        prism(8, 9, 15, 16).translate(11, 0, 0)
      );
      return [[a], () => a.shell(-1, (f) => f.inPlane("XY", 0))];
    },
    punchHole: () => {
      const a = nearlyFlush();
      return [
        [a],
        () => drawCircle(2).punchHole(a, (f) => f.inPlane("XY", 0)),
      ];
    },
  };

  const booleans = new Set([
    "fuse",
    "fuse without cleanup",
    "cut",
    "intersect",
    "cutPlane",
    "split",
  ]);

  for (const [name, make] of Object.entries(operations)) {
    test(name, () => {
      const [inputs, run] = make();
      const before = inputs.map(tolerances);
      const text = inputs.map((input) => input.serialize());
      run();
      expect(inputs.map(tolerances)).toEqual(before);
      // A boolean stores the curves of planar edges on the edges it shares with
      // its input. That is a cache: it changes no result.
      if (!booleans.has(name))
        expect(inputs.map((input) => input.serialize())).toEqual(text);
    });
  }
});

test("a kept shape gives what a new one gives, whatever was built from it before", () => {
  const kept = boss();
  for (const width of [28.8002, 28.8012, 29.5, 28.8002, 28.8001, 29.5]) {
    const reused = roundTopOfPlate(plate(width).fuse(kept.clone()));
    const fresh = roundTopOfPlate(plate(width).fuse(boss()));
    expect(reused.faces.length).toBe(fresh.faces.length);
    expect(measureArea(reused)).toBeCloseTo(measureArea(fresh), 9);
    expect(measureVolume(reused)).toBeCloseTo(measureVolume(fresh), 9);
  }
});

test("a fillet on part of a shape selects the same edges on its private copy", () => {
  const box = makeBaseBox(20, 10, 5);
  const moved = makeBaseBox(20, 10, 5).translate(3, 4, 5).rotate(30);
  const top = (shape: Shape3D, height: number) =>
    shape.fillet(1, (e) => e.inPlane("XY", height).inDirection("X"));
  const volume = measureVolume(top(box, 5));
  // Two edges, 20 mm long, each losing (1 - pi / 4) mm² of section.
  expect(volume).toBeCloseTo(1000 - 2 * 20 * (1 - Math.PI / 4), 6);
  const movedTop = moved.fillet(1, (e) =>
    e.inPlane("XY", 10).ofLength(20)
  );
  expect(measureVolume(movedTop)).toBeCloseTo(volume, 6);
  // The original still can be used, and serialized, as before.
  expect(measureVolume(deserializeShape(box.serialize()) as Shape3D)).toBeCloseTo(1000, 6);
});

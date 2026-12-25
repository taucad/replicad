/**
 * OpenCascade's cleanup merges the faces of a ring wrongly when no edge crosses
 * the ring's seam: the ring is gone, though the boolean before it was right.
 */
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  drawCircle,
  drawPointsInterpolation,
  makeBox,
  makeCylinder,
  makeSphere,
  measureArea,
  measureVolume,
} from "../src/index";
import type { Shape3D } from "../src/index";
import {
  installEmulatedBooleanBatch,
  type EmulatedBooleanBatch,
} from "./support/emulatedBooleanBatch";

// The first boolean of a file can take several seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const RAW = { simplify: false };

const ring = () =>
  drawCircle(7).translate(53, 0).sketchOnPlane("XZ").revolve() as Shape3D;

/** From the axis into the ring; at 0 degrees it crosses the ring's seam. */
const bar = (angle: number) =>
  makeCylinder(4.5, 53, [0, 0, 0], [1, 0, 0]).rotate(
    angle,
    [0, 0, 0],
    [0, 0, 1]
  );

const splineRing = () =>
  drawPointsInterpolation(
    [
      [6, 0],
      [0.6, 4.8],
      [-6, 0.6],
      [0, -4.2],
      [6, 0],
    ],
    {},
    { closeShape: true }
  )
    .translate(20, 0)
    .sketchOnPlane("XZ")
    .revolve() as Shape3D;

const count = (shape: Shape3D, type: string) =>
  shape.faces.filter((face) => face.geomType === type).length;

const expectSame = (actual: Shape3D, expected: Shape3D) => {
  expect(measureVolume(actual) / measureVolume(expected)).toBeCloseTo(1, 4);
  expect(measureArea(actual) / measureArea(expected)).toBeCloseTo(1, 4);
};

describe.each([
  { path: "builder", batch: false },
  { path: "batch binding (emulated)", batch: true },
])("a boolean keeps the ring, $path path", ({ batch }) => {
  let binding: EmulatedBooleanBatch | undefined;
  beforeAll(() => {
    if (batch) binding = installEmulatedBooleanBatch();
  });
  afterAll(() => binding?.uninstall());

  test.each(["fuse", "cut"] as const)("%s", (operation) => {
    expectSame(ring()[operation](bar(10)), ring()[operation](bar(10), RAW));
  });

  test("fuseAll and cutAll", () => {
    expectSame(ring().fuseAll([bar(10)]), ring().fuse(bar(10), RAW));
    expectSame(ring().cutAll([bar(10)]), ring().cut(bar(10), RAW));
  });

  test("intersectAll, when only the first tool leaves a hole", () => {
    const outside = () => makeBox([-90, -90, -20], [90, 90, 20]).cut(bar(10));
    const all = () => makeBox([-80, -80, -20], [80, 80, 20]);
    expectSame(
      ring().intersectAll([outside(), all()]),
      ring().cut(bar(10), RAW)
    );
  });

  test("the other faces are still merged", () => {
    const boxes = () =>
      makeBox([-5, -5, -5], [0, 5, 5]).fuse(
        makeBox([0, -5, -5], [5, 5, 5]),
        RAW
      );
    const tool = () => boxes().fuse(bar(10), RAW);
    const raw = ring().fuse(tool(), RAW);
    const result = ring().fuse(tool());
    expectSame(result, raw);
    expect(count(raw, "PLANE")).toBe(10);
    expect(count(result, "PLANE")).toBe(6);
    expect(count(result, "TORUS")).toBe(2);
  });

  test("a ring that OpenCascade merges correctly is still merged", () => {
    const raw = ring().fuse(bar(0), RAW);
    const result = ring().fuse(bar(0));
    expectSame(result, raw);
    expect(count(raw, "TORUS")).toBeGreaterThan(1);
    expect(count(result, "TORUS")).toBe(1);
  });

  test("a ring with a spline section, and the ring it was made from", () => {
    const hole = () => makeSphere(1.2).translate(-15.5, 3, 2.5);
    const input = splineRing();
    expectSame(input.cut(hole()), splineRing().cut(hole(), RAW));
    expectSame(input, splineRing());
  });
});

test("simplify keeps the ring", () => {
  const raw = () => ring().fuse(bar(10), RAW);
  expectSame(raw().simplify(), raw());
});

test("simplify still merges a ring that comes out right", () => {
  const raw = () => ring().fuse(bar(0), RAW);
  expectSame(raw().simplify(), raw());
  expect(count(raw().simplify(), "TORUS")).toBe(1);
});

test("simplify keeps a spline ring, and does not change its input", () => {
  const raw = () =>
    splineRing().cut(makeSphere(1.2).translate(-15.5, 3, 2.5), RAW);
  const input = raw();
  expectSame(input.simplify(), raw());
  expectSame(input, raw());
});

test("simplify keeps a hole in a sphere made of pieces", () => {
  const half = () =>
    makeBox([0, -60, -60], [60, 60, 60])
      .rotate(60, [0, 0, 0], [0, 0, 1])
      .rotate(40, [0, 0, 0], [1, 0, 0]);
  const hole = () =>
    makeCylinder(2, 30, [0, 0, 0], [1, 0, 0]).rotate(
      -40,
      [0, 0, 0],
      [0, 0, 1]
    );
  const raw = () =>
    makeSphere(20)
      .cut(half(), RAW)
      .fuse(makeSphere(20).intersect(half(), RAW), RAW)
      .cut(hole(), RAW);
  expectSame(raw().simplify(), raw());
});

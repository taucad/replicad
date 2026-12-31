/**
 * OpenCascade's cleanup merges the faces of a ring wrongly when no edge crosses
 * the ring's seam: the ring is gone, though the boolean before it was right.
 */
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  deserializeShape,
  draw,
  drawCircle,
  getOC,
  drawPointsInterpolation,
  makeBox,
  makeCompound,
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

/** A surface of revolution from axis to axis: closed one way, with two poles. */
const revolvedHalfEllipse = () =>
  draw([0, -5])
    .halfEllipseTo([0, 5], 9, true)
    .close()
    .sketchOnPlane("XZ")
    .revolve() as Shape3D;

/** A post through the rim of `revolvedHalfEllipse`; its seam is at 0 degrees. */
const rimPost = (angle: number) =>
  makeCylinder(1.5, 40, [7.6, 0, -20]).rotate(angle, [0, 0, 0], [0, 0, 1]);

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

  test.each(["fuse", "cut"] as const)(
    "%s with a body in two halves that has a pole at each end",
    (operation) => {
      const input = inTwoHalves(revolvedHalfEllipse(), 0);
      const raw = input[operation](rimPost(-5), RAW);
      expectSame(input[operation](rimPost(-5)), raw);
      expectSame(raw.simplify(), raw);
      expectSame(input, revolvedHalfEllipse());
    }
  );

  test.each([
    { name: "one body", make: () => inTwoHalves(revolvedHalfEllipse(), 0) },
    // OpenCascade moves the start of the merged surface.
    { name: "two bodies", make: () => inTwoHalves(revolvedHalfEllipse, 0) },
  ])(
    "halves of $name with poles that merge correctly are merged",
    ({ make }) => {
      const raw = make().cut(rimPost(100), RAW);
      const result = make().cut(rimPost(100));
      expectSame(result, raw);
      expect(count(result, "REVOLUTION_SURFACE")).toBeLessThan(
        count(raw, "REVOLUTION_SURFACE")
      );
    }
  );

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
    makeCylinder(2, 30, [0, 0, 0], [1, 0, 0]).rotate(-40, [0, 0, 0], [0, 0, 1]);
  const raw = () =>
    makeSphere(20)
      .cut(half(), RAW)
      .fuse(makeSphere(20).intersect(half(), RAW), RAW)
      .cut(hole(), RAW);
  expectSame(raw().simplify(), raw());
});

/** A spline section, `scale` times that of `splineRing`. */
const scaledSplineRing = (scale: number) =>
  splineRing().scale(scale, [0, 0, 0]) as Shape3D;

/** Halves of one body share its seam; a function makes a body for each half. */
const inTwoHalves = (shape: Shape3D | (() => Shape3D), angle = 37) => {
  const make = () => (typeof shape === "function" ? shape() : shape);
  const half = () =>
    makeBox([0, -300, -300], [300, 300, 300]).rotate(
      angle,
      [0, 0, 0],
      [0, 0, 1]
    );
  return make().cut(half(), RAW).fuse(make().intersect(half(), RAW), RAW);
};

/** A block in two halves with a ball in its side. */
const blockWithBall = (operation: "fuse" | "cut", options = {}) => {
  const [angle, radius, center] =
    operation === "fuse"
      ? ([171.5, 4.6, [1.1, -13, 4.5]] as const)
      : ([8.8, 3.1, [1.1, -13, -1.1]] as const);
  const block = inTwoHalves(
    () => makeBox([-15, -15, -10], [15, 15, 10]),
    angle
  );
  const ball = makeSphere(radius).translate(...center);
  return block[operation](ball, options);
};

const plate = () =>
  makeBox([-20, -15, 0], [20, 15, 10]).cut(
    makeCylinder(3, 20, [8, 0, -5]),
    RAW
  );

const keptFaces = (input: Shape3D, result: Shape3D) =>
  input.faces.filter((face) => result.faces.some((other) => other.isSame(face)))
    .length;

/** The first `count` cleanups throw; the one after two failures is not made. */
const forcingFailures = <Result>(count: number, run: () => Result): Result => {
  const { prototype } = getOC().ShapeUpgrade_UnifySameDomain;
  const build = prototype.Build;
  let calls = 0;
  let completed = 0;
  // A proxy keeps the table of overloads that the binding reads from `Build`.
  prototype.Build = new Proxy(build, {
    apply(target, self, args) {
      calls += 1;
      if (calls <= count) throw new Error("injected cleanup failure");
      Reflect.apply(target, self, args);
      completed += 1;
    },
  });
  try {
    return run();
  } finally {
    prototype.Build = build;
    expect({ calls, completed }).toEqual({ calls: 2, completed: 2 - count });
  }
};

describe("the result keeps the parts of its input that the cleanup left", () => {
  test.each([
    { name: "a spline ring", other: () => splineRing() },
    {
      name: "a ring that loses a hole",
      other: () => ring().fuse(bar(10), RAW),
    },
    { name: "a sphere", other: () => inTwoHalves(() => makeSphere(4)) },
    {
      name: "a ball that OpenCascade loses",
      other: () => blockWithBall("fuse", RAW),
    },
  ])("beside $name", ({ other }) => {
    const input = plate();
    const rim = input.faces
      .find((face) => face.geomType === "CYLINDRE")!
      .edges.filter((edge) => edge.geomType === "CIRCLE");
    const result = input.fuse(other().translate(0, 0, 80));
    expect(keptFaces(input, result)).toBe(7);
    const faces = result.faces.length;
    expect(result.fillet(0.5, (e) => e.inList(rim)).faces.length).toBe(
      faces + 2
    );
    expect(keptFaces(result, result.simplify())).toBe(faces);
  });
});

test("the planes a checked cleanup merges have the curves of their edges", () => {
  const right = makeBox([20, -15, 0], [40, 15, 10]).fuse(
    makeSphere(2).translate(30, 0, 10)
  );
  // Read back, so that storing a missing curve changes no other shape.
  const result = deserializeShape(plate().fuse(right).serialize()) as Shape3D;
  const oc = getOC();
  const text = (shape: { wrapped: unknown }) =>
    oc.BRepToolsWrapper.Write(shape.wrapped as never);
  const planes = result.faces.filter((face) => face.geomType === "PLANE");
  expect(planes.length).toBe(6);
  const missing = planes.flatMap((face) =>
    face.edges.filter((edge) => {
      const before = text(edge);
      oc.BRepLib.BuildPCurveForEdgeOnPlane(edge.wrapped, face.wrapped);
      return text(edge) !== before;
    })
  );
  expect(missing.length).toBe(0);
});

/** Rings with a bar that OpenCascade loses, or with a hole. */
const smallAndLarge = {
  round: () => {
    const scaled = (scale: number) => (shape: Shape3D) =>
      shape.scale(scale, [0, 0, 0]) as Shape3D;
    return {
      small: scaled(0.01)(ring().fuse(bar(10), RAW)),
      large: scaled(10)(inTwoHalves(ring)).translate(0, 0, 200),
    };
  },
  spline: () => ({
    small: inTwoHalves(() => scaledSplineRing(0.12)).cut(
      makeSphere(0.144).translate(-1.86, 0.36, 0.3),
      RAW
    ),
    large: inTwoHalves(() => scaledSplineRing(4)).translate(0, 0, 150),
  }),
};

test.each(["round", "spline"] as const)(
  "a small %s ring beside a large one is not lost",
  (kind) => {
    const { small, large } = smallAndLarge[kind]();
    const expected = measureVolume(small);
    const volumes = small
      .fuse(large)
      .solids.map((solid) => Math.abs(measureVolume(solid)));
    expect(volumes.length).toBe(2);
    expect(Math.min(...volumes) / expected).toBeCloseTo(1, 4);
  }
);

test("the check copies only what touches the surface it checks", () => {
  const holes = Array.from({ length: 25 }, (_, i) =>
    makeCylinder(1, 20, [(i % 5) * 5 + 2.5, Math.floor(i / 5) * 5 + 2.5, -5])
  );
  const large = makeBox([0, 0, 0], [25, 25, 5]).cutAll(holes);
  const sphere = inTwoHalves(() => makeSphere(4)).translate(0, 0, 30);
  const { prototype } = getOC().TopoDS_Shape;
  const emptyCopied = vi.spyOn(prototype, "EmptyCopied");
  try {
    expect(large.fuse(sphere).faces.length).toBe(32);
    // The sphere has about 20 parts, the plate 31 faces and 87 edges.
    expect(emptyCopied.mock.calls.length).toBeGreaterThan(0);
    expect(emptyCopied.mock.calls.length).toBeLessThan(100);
  } finally {
    emptyCopied.mockRestore();
  }
});

test("a ring that comes out right is merged beside one that does not", () => {
  const good = () => ring().fuse(bar(0), RAW).translate(0, 0, 100);
  const bad = () => ring().fuse(bar(10), RAW);
  const alone = [good().simplify(), bad().simplify()];
  expect(count(alone[0], "TORUS")).toBe(1);
  expect(count(alone[1], "TORUS")).toBe(2);
  const raw = good().fuse(bad(), RAW);
  expect(count(raw.simplify(), "TORUS")).toBe(3);
  expectSame(raw.simplify(), raw);
});

test.each([1, 2])("%i cleanups that fail do not fail a boolean", (times) => {
  const raw = ring().fuse(bar(10), RAW);
  expectSame(
    forcingFailures(times, () => ring().fuse(bar(10))),
    raw
  );
});

test.each(["fuse", "cut"] as const)(
  "a ball in planes that are merged is not turned inside out, %s",
  (operation) => {
    expectSame(blockWithBall(operation), blockWithBall(operation, RAW));
  }
);

test("a loose face beside a compound of solids is kept", () => {
  const solids = makeCompound([
    inTwoHalves(() => makeSphere(4)),
    makeBox([20, 0, 0], [30, 10, 10]),
  ]);
  const loose = drawCircle(3).sketchOnPlane("XY", 50).face();
  const shape = makeCompound([solids, loose]);
  // One sphere, six sides of the box and the loose face.
  expect(shape.simplify().faces.length).toBe(8);
});

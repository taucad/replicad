/**
 * Shapes share their `TShape` with their clones and with the results that kept
 * a part of them. An operation that writes to its input therefore changes
 * other shapes, and what is built from those later depends on what was built
 * before.
 */
import { describe, expect, test } from "vitest";
import {
  cast,
  deserializeShape,
  drawCircle,
  drawRectangle,
  getOC,
  loft,
  makeBaseBox,
  makeCompound,
  makeCylinder,
  makeFace,
  makeLine,
  makeSphere,
  makeVertex,
  measureArea,
  measureVolume,
  sketchCircle,
  weldShellsAndFaces,
  type AnyShape,
  type Shape3D,
  type Wire,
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
const tolerances = (shape: Shape3D | Wire): number[] => {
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
      // its input, so that no later algorithm has to compute them again.
      if (!booleans.has(name))
        expect(inputs.map((input) => input.serialize())).toEqual(text);
    });
  }
});

describe("building from the wires of a shape leaves their tolerances as they were", () => {
  const solid = () =>
    makeBaseBox(20, 10, 8)
      .fuse(makeCylinder(4.9999, 16, [3, 0, -2]))
      .cut(makeSphere(3).translate(-5, 0, 8)) as Shape3D;

  const operations: Record<string, (wire: Wire) => { delete(): void }> = {
    makeFace: (wire) => makeFace(wire),
    loft: (wire) =>
      loft([wire, sketchCircle(1, { plane: "XY", origin: 40 }).wire]),
    offset2D: (wire) => wire.clone().offset2D(0.2),
  };

  for (const [name, run] of Object.entries(operations))
    test(name, () => {
      let built = 0;
      for (const face of solid().faces) {
        const wire = face.outerWire();
        const before = tolerances(wire);
        try {
          run(wire).delete();
          built += 1;
        } catch {
          // Not every outline is planar or can be offset.
        }
        expect(tolerances(wire)).toEqual(before);
      }
      expect(built).toBeGreaterThan(3);
    });

  test("a face keeps the edges of its wire", () => {
    const wire = sketchCircle(5).wire;
    const [edge] = wire.edges;
    expect(makeFace(wire).edges[0].isSame(edge)).toBe(true);
  });
});

describe("a result keeps the parts of its input that the operation left alone", () => {
  const plateWithHoles = () =>
    makeBaseBox(40, 30, 10)
      .cut(makeCylinder(3, 20, [8, 0, -5]))
      .cut(makeCylinder(3, 20, [-8, 0, -5])) as Shape3D;
  const holesOf = (shape: Shape3D) =>
    shape.faces.filter((face) => face.geomType === "CYLINDRE");
  const roundCorners = (shape: Shape3D) =>
    shape.fillet(1, (e) => e.inDirection("Z").ofLength(10));

  const operations: Record<string, [number, (shape: Shape3D) => Shape3D]> = {
    fillet: [2, (s) => s.fillet(1, (e) => e.inDirection("Z"))],
    chamfer: [1, (s) => s.chamfer(1, (e) => e.inPlane("XY", 10))],
    shell: [7, (s) => s.shell(-1, (f) => f.inPlane("XY", 10))],
    punchHole: [
      6,
      (s) => drawCircle(1).punchHole(s, (f) => f.inPlane("XY", 0)) as Shape3D,
    ],
  };

  for (const [name, [count, run]] of Object.entries(operations))
    test(name, () => {
      const shape = plateWithHoles();
      const { faces } = run(shape);
      const kept = shape.faces.filter((face) =>
        faces.some((other) => other.isSame(face))
      );
      expect(kept.length).toBe(count);
    });

  test("faces and edges found before a fillet can be used after it", () => {
    const shape = plateWithHoles();
    const holes = holesOf(shape);
    const rims = holes.flatMap((hole) =>
      hole.edges.filter(
        (edge) => edge.geomType === "CIRCLE" && edge.startPoint.z > 9
      )
    );
    const rounded = roundCorners(shape);
    expect(rounded.shell(-1, (f) => f.inList(holes)).faces.length).toBe(40);
    expect(rounded.chamfer(0.5, (e) => e.inList(rims)).faces.length).toBe(14);
  });

  test("punchHole on a box that no operation made before", () => {
    const box = makeBaseBox(40, 30, 12);
    const { faces } = drawCircle(1.5).punchHole(box, (f) =>
      f.inPlane("XY", 0)
    ) as Shape3D;
    const kept = box.faces.filter((face) =>
      faces.some((other) => other.isSame(face))
    );
    expect(kept.length).toBe(4);
  });

  // A shell leaves its mark on some vertices and edges of its result.
  const shelled = () =>
    makeBaseBox(40, 30, 12).shell(-2, (f) => f.inPlane("XY", 12)) as Shape3D;
  const afterShell: Record<string, [number, (shape: Shape3D) => Shape3D]> = {
    fillet: [18, (s) => s.fillet(0.4, (e) => e.inPlane("XY", 0))],
    chamfer: [18, (s) => s.chamfer(0.5, (e) => e.inPlane("XY", 0))],
    shell: [22, (s) => s.shell(-0.4, (f) => f.inPlane("XY", 0))],
    punchHole: [
      21,
      (s) => drawCircle(1).punchHole(s, (f) => f.inPlane("XY", 0)) as Shape3D,
    ],
  };
  for (const [name, [count, run]] of Object.entries(afterShell))
    test(`${name} after a shell`, () => {
      const shape = shelled();
      const text = shape.serialize();
      const { faces } = run(shape);
      const kept = shape.faces.filter((face) =>
        faces.some((other) => other.isSame(face))
      );
      expect(kept.length).toBe(count);
      if (name !== "punchHole") expect(shape.serialize()).toBe(text);
    });

  test("the rims of a hole in a shelled box, found before a fillet", () => {
    const shape = shelled().cut(makeCylinder(2, 30, [0, 0, -5])) as Shape3D;
    const rims = shape.edges.filter((edge) => edge.geomType === "CIRCLE");
    const rounded = shape.fillet(1, (e) => e.inPlane("XY", 0).inDirection("X"));
    expect(rounded.chamfer(0.4, (e) => e.inList(rims)).faces.length).toBe(36);
  });

  test("on a shape that was meshed", () => {
    const shape = plateWithHoles();
    shape.mesh({ tolerance: 0.1, angularTolerance: 0.3 });
    const { faces } = roundCorners(shape);
    for (const hole of holesOf(shape))
      expect(faces.some((face) => face.isSame(hole))).toBe(true);
  });

  test("on a shape that was moved and turned", () => {
    const shape = plateWithHoles().rotate(30).translate(3, 4, 5) as Shape3D;
    const { faces } = roundCorners(shape);
    for (const hole of holesOf(shape))
      expect(faces.some((face) => face.isSame(hole))).toBe(true);
  });
});

test("simplify leaves a shelled shape with a ball in two halves as it was", () => {
  const half = () => makeBaseBox(40, 40, 40).translate(20, 0, -20) as Shape3D;
  const raw = { simplify: false };
  const ball = makeSphere(5)
    .cut(half(), raw)
    .fuse(makeSphere(5).intersect(half(), raw), raw);
  const shape = makeCompound([
    makeBaseBox(40, 30, 12).shell(-2, (f) => f.inPlane("XY", 12)),
    ball.translate(0, 0, 40),
  ]) as Shape3D;
  const [before, volume] = [tolerances(shape), measureVolume(shape)];
  const result = shape.simplify();
  expect(tolerances(shape)).toEqual(before);
  expect(measureVolume(shape)).toBe(volume);
  expect(measureVolume(result)).toBeCloseTo(volume, 4);
  const kept = shape.faces.filter((face) =>
    result.faces.some((other) => other.isSame(face))
  );
  expect(kept.length).toBe(23);
});

describe("every part of a compound is in the result", () => {
  const box = (x: number) => makeBaseBox(10, 8, 6).translate(x, 0, 0);
  const pair = () => box(0).fuse(box(20));
  const firstCorners = (shape: AnyShape) =>
    (shape as Shape3D).fillet(1, (e) =>
      e.inDirection("Z").inBox([-6, -6, -1], [6, 6, 10])
    );

  test("a sheet beside a compound of solids, after a fillet", () => {
    const sheet = weldShellsAndFaces(box(40).faces.slice(0, 5));
    const result = firstCorners(makeCompound([pair(), sheet]));
    expect(result.faces.length).toBe(12 + 4 + 5);
  });

  test("a face beside a compound of solids, after punchHole", () => {
    const face = makeFace(sketchCircle(3, { plane: "XY", origin: 20 }).wire);
    const result = drawCircle(1).punchHole(makeCompound([pair(), face]), (f) =>
      f.inPlane("XY", 6).inBox([-6, -6, -1], [6, 6, 10])
    );
    // The wall of the hole is in two halves.
    expect(result.faces.length).toBe(12 + 2 + 1);
  });

  /** A box with an edge inside it, and that edge. */
  const boxWithInnerEdge = () => {
    const oc = getOC();
    const solid = box(0);
    const edge = makeLine([-2, 0, 1], [2, 0, 1]).wrapped;
    edge.Orientation(oc.TopAbs_Orientation.TopAbs_INTERNAL);
    solid.wrapped.Free(true);
    new oc.TopoDS_Builder().Add(solid.wrapped, edge);
    return { solid, edge };
  };
  const countLooseEdges = ({ wrapped }: AnyShape): number => {
    const oc = getOC();
    let count = 0;
    const explorer = new oc.TopExp_Explorer(
      wrapped,
      oc.TopAbs_ShapeEnum.TopAbs_EDGE,
      oc.TopAbs_ShapeEnum.TopAbs_WIRE
    );
    for (; explorer.More(); explorer.Next()) count += 1;
    return count;
  };

  test("an edge inside a solid is there once, after punchHole", () => {
    const { solid } = boxWithInnerEdge();
    const result = drawCircle(1).punchHole(solid, (f) => f.inPlane("XY", 6));
    // The hole goes through its middle and leaves two ends.
    expect(countLooseEdges(result)).toBe(2);
  });

  test("an edge inside a solid and beside it is there twice", () => {
    const oc = getOC();
    const { solid, edge } = boxWithInnerEdge();
    const compound = new oc.TopoDS_Compound();
    const builder = new oc.TopoDS_Builder();
    builder.MakeCompound(compound);
    for (const part of [solid.wrapped, edge]) builder.Add(compound, part);
    const result = drawCircle(0.5)
      .translate(3, 2)
      .punchHole(cast(compound), (f) => f.inPlane("XY", 6));
    expect(countLooseEdges(result)).toBe(2);
  });

  test("solids that form one CompSolid stay one", () => {
    const oc = getOC();
    const parts = oc.TopAbs_ShapeEnum;
    const solids = new oc.TopoDS_CompSolid();
    const builder = new oc.TopoDS_Builder();
    builder.MakeCompSolid(solids);
    for (const x of [0, 20]) builder.Add(solids, box(x).wrapped);
    const result = drawCircle(1).punchHole(cast(solids), (f) =>
      f.inPlane("XY", 6).inBox([-6, -6, -1], [6, 6, 10])
    );
    const explorer = new oc.TopExp_Explorer(
      result.wrapped,
      parts.TopAbs_COMPSOLID,
      parts.TopAbs_SHAPE
    );
    expect(explorer.More()).toBe(true);
    expect(result.faces.length).toBe(12 + 2);
  });
});

test("a shape the bindings cannot copy with its geometry still is left alone", () => {
  // A vertex inside an edge, as a file may hold: its place cannot be copied.
  const oc = getOC();
  const shape = makeBaseBox(20, 14, 8).fuse(makeCylinder(3, 14)) as Shape3D;
  const edge = shape.edges.find(
    (e) => e.geomType === "CIRCLE" && e.startPoint.z > 13
  )!;
  const inner = makeVertex(edge.pointAt(0.5)).wrapped;
  inner.Orientation(oc.TopAbs_Orientation.TopAbs_INTERNAL);
  edge.wrapped.Free(true);
  new oc.TopoDS_Builder().Add(edge.wrapped, inner);

  const volume = 20 * 14 * 8 + 9 * Math.PI * 6;
  const text = shape.serialize();
  const rounded = shape.fillet(1, (e) => e.inDirection("Z"));
  expect(measureVolume(rounded)).toBeCloseTo(
    volume - 8 * (4 - Math.PI),
    6
  );
  // The edges at the top are those at the bottom, moved.
  const top = shape.fillet(1, (e) => e.inPlane("XY", 8).inDirection("X"));
  expect(measureVolume(top)).toBeCloseTo(
    volume - 2 * 20 * (1 - Math.PI / 4),
    6
  );
  expect(shape.serialize()).toBe(text);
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

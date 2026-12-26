import type { OpenCascadeInstance, TopoDS_Shape } from "replicad-opencascadejs";

import { HASH_CODE_MAX } from "../constants.js";
import { getOC } from "../oclib.js";
import { ocScope, type Deletable } from "../register.js";
import {
  downcast,
  iterTopo,
  shapeType,
  topologyKind,
  type TopologyKind,
} from "./topology.js";

/** Shapes an operation can write to without changing their originals. */
export interface PrivateCopy extends Deletable {
  /**
   * The copy of an original, or of a sub shape of one. Any other shape is
   * returned as it is. The private copy keeps ownership.
   */
  counterpart<Shape extends TopoDS_Shape>(shape: Shape): Shape;
  /**
   * Puts the originals' own sub shapes back in a result built from the copies,
   * except those the operation wrote to. Consumes the result, and throws when
   * it is null.
   */
  restoreOriginals<Shape extends TopoDS_Shape>(result: Shape): Shape;
}

type ShapeEnumName = keyof OpenCascadeInstance["TopAbs_ShapeEnum"];

/** What a shape of each kind is made of: what to find, and what to skip. */
const CHILDREN: Record<
  TopologyKind,
  readonly (readonly [find: ShapeEnumName, avoid: ShapeEnumName])[]
> = {
  vertex: [],
  edge: [["TopAbs_VERTEX", "TopAbs_SHAPE"]],
  wire: [["TopAbs_EDGE", "TopAbs_SHAPE"]],
  face: [
    ["TopAbs_WIRE", "TopAbs_SHAPE"],
    ["TopAbs_EDGE", "TopAbs_WIRE"],
    ["TopAbs_VERTEX", "TopAbs_EDGE"],
  ],
  shell: [["TopAbs_FACE", "TopAbs_SHAPE"]],
  solid: [
    ["TopAbs_SHELL", "TopAbs_SHAPE"],
    ["TopAbs_EDGE", "TopAbs_SHELL"],
    ["TopAbs_VERTEX", "TopAbs_EDGE"],
  ],
  solidCompound: [["TopAbs_SOLID", "TopAbs_SHAPE"]],
  compound: [
    ["TopAbs_SOLID", "TopAbs_SHAPE"],
    ["TopAbs_SHELL", "TopAbs_SOLID"],
    ["TopAbs_FACE", "TopAbs_SHELL"],
    ["TopAbs_WIRE", "TopAbs_FACE"],
    ["TopAbs_EDGE", "TopAbs_WIRE"],
    ["TopAbs_VERTEX", "TopAbs_EDGE"],
  ],
};

/** The flags to copy: those a shape built here has, or else all there are. */
const FLAG_SETS = [
  ["Checked", "Closed"],
  [
    "Free",
    "Modified",
    "Checked",
    "Orientable",
    "Closed",
    "Infinite",
    "Convex",
  ],
] as const;

/** The `ReplicadBinaryBrep` binding of Tau's native OpenCascade build. */
interface BinaryBrepApi {
  IdentityHash(shape: TopoDS_Shape): string;
  Write(
    shape: TopoDS_Shape,
    withTriangles: boolean,
    withNormals: boolean
  ): Deletable;
  Read(data: Deletable): TopoDS_Shape;
}

const binaryBrep = (): BinaryBrepApi | undefined =>
  (getOC() as { ReplicadBinaryBrep?: BinaryBrepApi }).ReplicadBinaryBrep;

/**
 * OpenCascade's text for a shape, without what meshing leaves in it: polygons,
 * triangles, and the numbers of locations, which it shifts. Only for an
 * OpenCascade build without the native binding.
 */
const textWithoutMesh = (shape: TopoDS_Shape): string =>
  getOC()
    .BRepToolsWrapper.Write(shape)
    .replace(/^Locations [^]*?(?=^Curve2ds )/m, "")
    .replace(/^Polygon3D [^]*?(?=^Surfaces )/m, "")
    .replace(/^Triangulations [^]*?(?=^TShapes )/m, "")
    .replace(/^Ed\n[^]*?^0\n/gm, (edge) =>
      edge
        .replace(/^[567] .*\n/gm, "")
        .replace(/^(1 +\d+|2 +\d+ \d+|3 .*? \S+ \d+) \d+ /gm, "$1 ")
    )
    .replace(/^(Fa\n.*) \d+\n(?:2 .*)?\n/gm, "$1\n")
    .replace(/([+-]\d+) \d+ (?=[+*-])/g, "$1 ");

/**
 * Text that is equal for two shapes when OpenCascade would write the same
 * file for both, their meshes aside: same structure, numbers, curves on
 * surfaces and flags.
 */
const contentOf = (shape: TopoDS_Shape): string =>
  binaryBrep()?.IdentityHash(shape) ?? textWithoutMesh(shape);

/** Copies a shape with its geometry, through OpenCascade's own format. */
const roundTrip = (shape: TopoDS_Shape): TopoDS_Shape => {
  const binary = binaryBrep();
  if (!binary) {
    const { BRepToolsWrapper } = getOC();
    return BRepToolsWrapper.Read(BRepToolsWrapper.Write(shape));
  }
  const data = binary.Write(shape, false, false);
  try {
    return binary.Read(data);
  } finally {
    data.delete();
  }
};

/**
 * Prepares a shape for an OpenCascade algorithm that writes to its input.
 *
 * `clone()`, and every result that kept a face of its input, share the
 * underlying `TShape`. Fillets, chamfers, thick solids and features raise the
 * tolerances of the shape they are given in place and have no option against
 * it, so they would change every other shape that shares a part of it, and
 * with it the result of later operations on those shapes.
 *
 * The copy has its own faces, edges and vertices on the surfaces and curves of
 * the original. That is what lets `restoreOriginals` exchange a sub shape of
 * the result for the original one: the curves an edge stores for its faces are
 * looked up by surface. A sub shape goes back when its content is still that of
 * the original. One that was written to stays a copy, with everything that
 * contains it, so the result is the one the algorithm made, tolerances included.
 *
 * One write still reaches the original. A fillet or chamfer beside a B-spline
 * surface that is linear in V, as a loft makes, may raise the degree of that
 * surface in place. The surface keeps its shape. Copying the surfaces as well
 * would prevent it, but then no face of such a model could go back.
 */
export const makePrivateCopy = (
  ...originals: readonly TopoDS_Shape[]
): PrivateCopy => {
  const oc = getOC();
  const r = ocScope();
  const noLocation = r(new oc.TopLoc_Location());
  const builder = r(new oc.TopoDS_Builder());
  const { TopAbs_FORWARD } = oc.TopAbs_Orientation;

  type Entry = { bare: TopoDS_Shape; other: TopoDS_Shape };
  /**
   * What stands for a `TShape`, whatever the location and orientation it is
   * met with. Bare: as the `TShape` itself is, without a location.
   */
  class Exchange {
    private readonly entries = new Map<number, Entry[]>();

    find(shape: TopoDS_Shape): Entry | undefined {
      return this.entries
        .get(oc.ReplicadShapeHasher.HashCode(shape, HASH_CODE_MAX))
        ?.find(({ bare }) => bare.IsSame(shape));
    }

    add(bare: TopoDS_Shape, other: TopoDS_Shape): Entry {
      const entry = { bare, other };
      const hash = oc.ReplicadShapeHasher.HashCode(bare, HASH_CODE_MAX);
      const bucket = this.entries.get(hash);
      if (bucket) bucket.push(entry);
      else this.entries.set(hash, [entry]);
      return entry;
    }

    /** The other shape at the place of this one, or this one if unknown. */
    replace(
      shape: TopoDS_Shape,
      make?: (bare: TopoDS_Shape) => TopoDS_Shape
    ): TopoDS_Shape {
      let entry = this.find(shape);
      let isLocated = false;
      if (!entry) {
        // Most sub shapes have no location, so only a new one comes here.
        const bare = r(shape.Located(noLocation, false));
        bare.Orientation(TopAbs_FORWARD);
        isLocated = !bare.IsSame(shape);
        if (isLocated) entry = this.find(bare);
        if (!entry) {
          if (!make) return shape;
          entry = this.add(bare, make(bare));
        }
      }
      if (entry.other === entry.bare) return shape;
      const orientation = shape.Orientation();
      if (!isLocated)
        return orientation === TopAbs_FORWARD
          ? entry.other
          : r(entry.other.Oriented(orientation));
      const placed = r(entry.other.Located(r(shape.Location()), false));
      placed.Orientation(orientation);
      return placed;
    }
  }

  const childrenOf = (bare: TopoDS_Shape): TopoDS_Shape[] => {
    const children: TopoDS_Shape[] = [];
    const kind = topologyKind(bare)!;
    // A compound inside a compound counts as one child, but is not found as
    // one: its parts are.
    const count = kind === "compound" ? Infinity : bare.NbChildren();
    for (const [find, avoid] of CHILDREN[kind]) {
      if (children.length >= count) break;
      const explorer = new oc.TopExp_Explorer(
        bare,
        oc.TopAbs_ShapeEnum[find],
        oc.TopAbs_ShapeEnum[avoid]
      );
      for (; explorer.More(); explorer.Next())
        children.push(r(explorer.Current()));
      explorer.delete();
    }
    return children;
  };

  let flags: typeof FLAG_SETS[number] = FLAG_SETS[0];
  /** A new `TShape` with the geometry of `bare` and other children. */
  const rebuilt = (
    bare: TopoDS_Shape,
    children: readonly TopoDS_Shape[]
  ): TopoDS_Shape => {
    const copy = r(bare.EmptyCopied());
    for (const child of children) builder.Add(copy, child);
    for (const flag of flags) copy[flag](bare[flag]());
    return copy;
  };

  let copies = new Exchange();
  let sources = new Exchange();
  const copyOf = (whole: TopoDS_Shape): TopoDS_Shape =>
    copies.replace(whole, (bare) => {
      const copy = rebuilt(bare, childrenOf(bare).map(copyOf));
      sources.add(copy, bare);
      return copy;
    });

  /** The content of each piece: nested compounds are copied as one. */
  const contentOfAll = (shapes: readonly TopoDS_Shape[]): string =>
    shapes
      .flatMap((shape) =>
        topologyKind(shape) === "compound" ? childrenOf(shape) : [shape]
      )
      .map(contentOf)
      .join("\n");

  let expected = "";
  let written: TopoDS_Shape[] = [];
  const copyOriginals = (): void => {
    expected = contentOfAll(originals);
    for (flags of FLAG_SETS) {
      copies = new Exchange();
      sources = new Exchange();
      written = originals.map((original) => {
        const copy = copyOf(original);
        copy.Free(original.Free());
        return copy;
      });
      if (contentOfAll(written) === expected) return;
    }

    // The bindings cannot copy everything a shape from a file may hold, such as
    // the place of a vertex inside an edge. OpenCascade's format can, but it
    // copies the geometry too, so nothing of the original can go back.
    copies = new Exchange();
    sources = new Exchange();
    // The copy has locations of its own as well, so its sub shapes are found by
    // place: the format keeps their order.
    const pair = (original: TopoDS_Shape, copy: TopoDS_Shape): void => {
      copy.Orientation(TopAbs_FORWARD);
      if (!copies.find(original)) copies.add(original, copy);
    };
    for (const original of originals) {
      const copy = r(roundTrip(original));
      for (const kind of ["face", "edge"] as const) {
        const copied = Array.from(iterTopo(copy, kind), r);
        let i = 0;
        for (const item of iterTopo(original, kind)) pair(r(item), copied[i++]);
      }
      pair(original, copy);
    }
  };
  try {
    copyOriginals();
  } catch (error) {
    r.dispose();
    throw error;
  }

  /** Whether an operation left this copy as it was, its children aside. */
  const isUnwritten = (copy: TopoDS_Shape, source: TopoDS_Shape): boolean => {
    if (topologyKind(copy) !== "vertex")
      return (
        contentOf(r(copy.EmptyCopied())) === contentOf(r(source.EmptyCopied()))
      );
    const [a, b] = [copy, source].map((v) => r(oc.TopoDS.Vertex(v)));
    // A shell adds a rounding error to every tolerance it meets.
    const tolerance = oc.BRep_Tool.Tolerance(b);
    return (
      Math.abs(oc.BRep_Tool.Tolerance(a) - tolerance) <= 1e-9 * tolerance &&
      r(oc.BRep_Tool.Pnt(a)).IsEqual(r(oc.BRep_Tool.Pnt(b)), 0)
    );
  };

  return {
    counterpart: <Shape extends TopoDS_Shape>(shape: Shape): Shape => {
      const copy = copies.replace(shape);
      return copy === shape ? shape : (r(downcast(copy)) as Shape);
    },

    restoreOriginals: <Shape extends TopoDS_Shape>(result: Shape): Shape => {
      r(result);
      shapeType(result); // Throws on a null result.
      const nothingWritten = contentOfAll(written) === expected;
      const restored = new Exchange();
      const restore = (item: TopoDS_Shape): TopoDS_Shape =>
        restored.replace(item, (bare) => {
          const source = sources.find(bare)?.other;
          if (source && nothingWritten) return source;
          const children = childrenOf(bare);
          const kept = children.map(restore);
          if (source && isUnwritten(bare, source)) {
            const own = childrenOf(source);
            if (
              kept.length === own.length &&
              kept.every((child, i) => child.IsEqual(own[i]))
            )
              return source;
          }
          return kept.every((child, i) => child === children[i])
            ? bare
            : rebuilt(bare, kept);
        });
      return downcast(restore(result)) as Shape;
    },

    delete: () => r.dispose(),
  };
};

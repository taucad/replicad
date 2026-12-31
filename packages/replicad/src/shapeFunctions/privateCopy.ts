import type {
  OpenCascadeInstance,
  TopoDS_Face,
  TopoDS_Shape,
} from "replicad-opencascadejs";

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
    ["TopAbs_COMPSOLID", "TopAbs_SHAPE"],
    ["TopAbs_SOLID", "TopAbs_COMPSOLID"],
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
): PrivateCopy => copyShapes(originals);

/**
 * A private copy for an algorithm that writes only to these faces: all else,
 * but for what contains a part of them, is the original itself. On a large
 * shape this takes much less time than a copy of everything.
 */
export const makePrivateCopyOfFaces = (
  original: TopoDS_Shape,
  faces: readonly TopoDS_Face[]
): PrivateCopy => copyShapes([original], faces);

const copyShapes = (
  originals: readonly TopoDS_Shape[],
  reachedFaces?: readonly TopoDS_Face[]
): PrivateCopy => {
  const oc = getOC();
  const r = ocScope();
  const noLocation = r(new oc.TopLoc_Location());
  const builder = r(new oc.TopoDS_Builder());
  const { TopAbs_FORWARD } = oc.TopAbs_Orientation;

  const hashOf = (shape: TopoDS_Shape): number =>
    oc.ReplicadShapeHasher.HashCode(shape, HASH_CODE_MAX);

  type Entry = { bare: TopoDS_Shape; other: TopoDS_Shape };
  /**
   * What stands for a `TShape`, whatever the location and orientation it is
   * met with. Bare: as the `TShape` itself is, without a location.
   */
  class Exchange {
    private readonly entries = new Map<number, Entry[]>();

    find(shape: TopoDS_Shape, hash = hashOf(shape)): Entry | undefined {
      return this.entries.get(hash)?.find(({ bare }) => bare.IsSame(shape));
    }

    /** Whether this shape is known to stand for itself. */
    isItself(shape: TopoDS_Shape): boolean {
      const entry = this.find(shape);
      return !!entry && entry.other === entry.bare;
    }

    add(bare: TopoDS_Shape, other: TopoDS_Shape, hash = hashOf(bare)): Entry {
      const entry = { bare, other };
      const bucket = this.entries.get(hash);
      if (bucket) bucket.push(entry);
      else this.entries.set(hash, [entry]);
      return entry;
    }

    all(): Entry[] {
      return Array.from(this.entries.values()).flat();
    }

    /** The other shape at the place of this one, or this one if unknown. */
    replace(
      shape: TopoDS_Shape,
      make?: (bare: TopoDS_Shape) => TopoDS_Shape
    ): TopoDS_Shape {
      const hash = hashOf(shape);
      let entry = this.find(shape, hash);
      let isLocated = false;
      if (!entry) {
        // Most sub shapes have no location, so only a new one comes here.
        const bare = r(shape.Located(noLocation, false));
        bare.Orientation(TopAbs_FORWARD);
        isLocated = !bare.IsSame(shape);
        if (isLocated) entry = this.find(bare);
        if (!entry) {
          if (!make) return shape;
          const other = make(bare);
          entry = this.add(bare, other, isLocated ? undefined : hash);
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

  const partsOf = (
    whole: TopoDS_Shape,
    [find, avoid]: readonly [ShapeEnumName, ShapeEnumName],
    count = Infinity
  ): TopoDS_Shape[] => {
    const parts: TopoDS_Shape[] = [];
    const explorer = r(
      new oc.TopExp_Explorer(
        whole,
        oc.TopAbs_ShapeEnum[find],
        oc.TopAbs_ShapeEnum[avoid]
      )
    );
    for (; parts.length < count && explorer.More(); explorer.Next())
      parts.push(r(explorer.Current()));
    return parts;
  };

  const childrenOf = (bare: TopoDS_Shape): TopoDS_Shape[] => {
    const children: TopoDS_Shape[] = [];
    const kind = topologyKind(bare)!;
    if (kind === "vertex") return children;
    // A compound inside a compound counts as one child, but is not found as
    // one: its parts are.
    const count = kind === "compound" ? Infinity : bare.NbChildren();
    for (const step of CHILDREN[kind]) {
      if (children.length >= count) break;
      if (!children.length) {
        children.push(...partsOf(bare, step, count));
        continue;
      }
      // An explorer avoids one kind only, so what it finds may be inside a
      // child of another kind, such as a vertex inside a face.
      const found = partsOf(bare, step);
      if (!found.length) continue;
      const avoided = oc.TopAbs_ShapeEnum[step[1]];
      const inside = children
        .filter((child) => child.ShapeType() !== avoided)
        .flatMap((child) => partsOf(child, step));
      // Taken out one for one: the same part may be a child as well.
      for (const part of found) {
        const i = inside.findIndex((other) => other.IsEqual(part));
        if (i < 0) children.push(part);
        else inside.splice(i, 1);
      }
    }
    return children;
  };

  let flags: typeof FLAG_SETS[number] = FLAG_SETS[0];
  /**
   * A new `TShape` with the geometry of `bare` and other children. Those that
   * are originals stay as they are: `Add` clears a flag that a shell or a
   * boolean may leave on, and the copy would no longer compare equal.
   */
  const rebuilt = (
    bare: TopoDS_Shape,
    children: readonly TopoDS_Shape[],
    ownChildren: readonly TopoDS_Shape[]
  ): TopoDS_Shape => {
    const free = ownChildren.filter((child) => child.Free());
    const copy = r(bare.EmptyCopied());
    for (const child of children) builder.Add(copy, child);
    for (const child of free) child.Free(true);
    for (const flag of flags) copy[flag](bare[flag]());
    return copy;
  };

  let copies = new Exchange();
  let sources = new Exchange();
  /** The faces an algorithm writes to, with their edges and vertices. */
  const reached = reachedFaces && new Exchange();

  /** Whether a sub shape goes into the copy as it is, if its children do. */
  let staysAsItIs: (bare: TopoDS_Shape) => boolean;
  const copyOf = (whole: TopoDS_Shape): TopoDS_Shape =>
    copies.replace(whole, (bare) => {
      const children = childrenOf(bare);
      const copied = children.map(copyOf);
      const own = copied.filter((child, i) => child === children[i]);
      if (own.length === children.length && staysAsItIs(bare)) return bare;
      const copy = rebuilt(bare, copied, own);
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

  const hasInnerVertex = (shape: TopoDS_Shape): boolean => {
    const { TopAbs_REVERSED } = oc.TopAbs_Orientation;
    const { TopAbs_VERTEX, TopAbs_SHAPE } = oc.TopAbs_ShapeEnum;
    const explorer = r(
      new oc.TopExp_Explorer(shape, TopAbs_VERTEX, TopAbs_SHAPE)
    );
    for (; explorer.More(); explorer.Next()) {
      const orientation = r(explorer.Current()).Orientation();
      if (orientation !== TopAbs_FORWARD && orientation !== TopAbs_REVERSED)
        return true;
    }
    return false;
  };

  /** The content of `written` before the operation. */
  let expected = "";
  let written: TopoDS_Shape[] = [];
  const copyWith = (stays: typeof staysAsItIs): TopoDS_Shape[] => {
    copies = new Exchange();
    sources = new Exchange();
    staysAsItIs = stays;
    const all = originals.map((original) => {
      const copy = copyOf(original);
      copy.Free(original.Free());
      return copy;
    });
    if (flags !== FLAG_SETS[0])
      for (const { bare: copy, other: source } of sources.all())
        copy.Free(source.Free());
    return all;
  };
  const copyOriginals = (): void => {
    for (const face of reachedFaces ?? [])
      for (const kind of ["face", "edge", "vertex"] as const)
        for (const item of iterTopo(face, kind))
          reached?.replace(r(item), (bare) => bare);

    const content = contentOfAll(originals);
    for (flags of FLAG_SETS) {
      written = copyWith((bare) => !!reached && !reached.find(bare));
      expected = contentOfAll(written);
      if (expected === content) return;
    }

    // A shell stores on each vertex its place on the edges that end there. The
    // bindings cannot copy that, but the edges say it as well. So a copy is good
    // when it is right but for the vertices, unless one is inside an edge or a
    // face, where nothing else gives its place.
    if (!originals.some(hasInnerVertex)) {
      const [copied, copiedFrom] = [copies, sources];
      const withOwnVertices = copyWith(
        (bare) => topologyKind(bare) === "vertex" || copied.isItself(bare)
      );
      if (contentOfAll(withOwnVertices) === content) {
        [copies, sources] = [copied, copiedFrom];
        return;
      }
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
          if (reached && copies.isItself(bare)) return bare;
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
            : rebuilt(bare, kept, kept);
        });
      return downcast(restore(result)) as Shape;
    },

    delete: () => r.dispose(),
  };
};

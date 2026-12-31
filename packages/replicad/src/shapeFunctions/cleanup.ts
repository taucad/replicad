import type {
  BRepAdaptor_Surface,
  TopoDS_Edge,
  TopoDS_Face,
  TopoDS_Shape,
} from "replicad-opencascadejs";

import { HASH_CODE_MAX } from "../constants.js";
import type { SimplePoint } from "../geom.js";
import { getOC } from "../oclib.js";
import { ocScope, type OcScope } from "../register.js";
import { makePrivateCopyOfFaces } from "./privateCopy.js";
import { downcast, iterTopo } from "./topology.js";

export interface CleanupOptions {
  /** Joins B-spline edges that meet with a continuous tangent. */
  concatBSplines: boolean;
  /** Largest angle between two faces or edges to merge (radians). */
  angularTolerance?: number;
}

const pointAt = (
  surface: BRepAdaptor_Surface,
  u: number,
  v: number
): SimplePoint => {
  const point = surface.EvalD0(u, v);
  try {
    return [point.X(), point.Y(), point.Z()];
  } finally {
    point.delete();
  }
};

/** The center of a ring or a sphere, its largest and its smallest radius. */
const placeOfRound = (surface: BRepAdaptor_Surface): number[] => {
  const outer = pointAt(surface, 0, 0);
  const inner = pointAt(surface, 0, Math.PI);
  const opposite = [
    pointAt(surface, Math.PI, 0),
    pointAt(surface, Math.PI, Math.PI),
  ];
  const center = outer.map(
    (x, i) => (x + inner[i] + opposite[0][i] + opposite[1][i]) / 4
  );
  const radius = (point: SimplePoint) =>
    Math.hypot(...point.map((x, i) => x - center[i]));
  return [...center, radius(outer), radius(inner)];
};

/** Two points: the cleanup merges only faces of one and the same spline. */
const placeOfSpline = (surface: BRepAdaptor_Surface): number[] => {
  // The cleanup can move the start of a periodic surface.
  const [uStart, uLength] = surface.IsUPeriodic()
    ? [0, surface.UPeriod()]
    : [
        surface.FirstUParameter(),
        surface.LastUParameter() - surface.FirstUParameter(),
      ];
  const [vStart, vLength] = surface.IsVPeriodic()
    ? [0, surface.VPeriod()]
    : [
        surface.FirstVParameter(),
        surface.LastVParameter() - surface.FirstVParameter(),
      ];
  const at = (part: number) =>
    pointAt(surface, uStart + part * uLength, vStart + part * vLength);
  return [...at(0.34), ...at(0.77)];
};

/**
 * Whether both ends of a surface, in U or in V, are points, as the poles of an
 * ellipsoid are.
 */
const hasTwoPoles = (
  surface: BRepAdaptor_Surface,
  direction: "u" | "v"
): boolean => {
  const u = [surface.FirstUParameter(), surface.LastUParameter()];
  const v = [surface.FirstVParameter(), surface.LastVParameter()];
  // An extruded curve, for example, has no ends.
  if ([...u, ...v].some((parameter) => Math.abs(parameter) > 1e50))
    return false;
  const [ends, [first, last]] = direction === "u" ? [u, v] : [v, u];
  return ends.every((end) => {
    const [point, ...others] = [0, 0.23, 0.5].map((part) => {
      const along = first + part * (last - first);
      return direction === "u"
        ? pointAt(surface, end, along)
        : pointAt(surface, along, end);
    });
    return others.every(
      (other) => Math.hypot(...other.map((x, i) => x - point[i])) < 1e-6
    );
  });
};

type FragileKind = "round" | "ring" | "poles";

/**
 * The kind of surface of a face when the cleanup can lose it, `undefined` for
 * other faces.
 *
 * `ShapeUpgrade_UnifySameDomain` builds the outline of a merged face from the
 * edges that remain. On a surface without a free end, when no edge crosses its
 * seam, only the holes remain and OpenCascade takes a hole for the outline: the
 * surface is gone. Such a surface closes on itself in both directions (a ring),
 * or in one while both ends of the other are points (a sphere, a revolved half
 * ellipse, an offset of one). On a sphere OpenCascade can also drop a hole, or
 * take the other side of an outline whose edges it joined. Where one end is an
 * edge, as on a cylinder, a cone, a dome or an extrusion, that edge remains and
 * the outline is right.
 */
const fragileKind = (face: TopoDS_Face): FragileKind | undefined => {
  const oc = getOC();
  const types = oc.GeomAbs_SurfaceType;
  const surface = new oc.BRepAdaptor_Surface(face, false);
  try {
    const type = surface.GetType();
    if (type === types.GeomAbs_Torus || type === types.GeomAbs_Sphere)
      return "round";
    if (
      type === types.GeomAbs_Plane ||
      type === types.GeomAbs_Cylinder ||
      type === types.GeomAbs_Cone ||
      type === types.GeomAbs_SurfaceOfExtrusion
    )
      return undefined;
    const [u, v] = [surface.IsUClosed(), surface.IsVClosed()];
    if (u && v) return "ring";
    if ((u && hasTwoPoles(surface, "v")) || (v && hasTwoPoles(surface, "u")))
      return "poles";
    return undefined;
  } finally {
    surface.delete();
  }
};

/** Whether the cleanup of a shape with these faces can lose one of them. */
export const hasFragileFaces = (shape: TopoDS_Shape): boolean => {
  for (const face of iterTopo(shape, "face")) {
    try {
      if (fragileKind(face)) return true;
    } finally {
      face.delete();
    }
  }
  return false;
};

interface FragileFace {
  face: TopoDS_Face;
  kind: FragileKind;
}

/** The faces of a shape that can be lost; the scope owns them. */
const fragileFaces = (shape: TopoDS_Shape, r: OcScope): FragileFace[] => {
  const faces: FragileFace[] = [];
  for (const face of iterTopo(shape, "face")) {
    r(face);
    const kind = fragileKind(face);
    if (kind) faces.push({ face, kind });
  }
  return faces;
};

/** A surface, by numbers that are equal for faces the cleanup may merge. */
interface Surface {
  kind: FragileKind;
  place: readonly number[];
}

const surfaceOf = ({ face, kind }: FragileFace): Surface => {
  const surface = new (getOC().BRepAdaptor_Surface)(face, false);
  try {
    const read = kind === "round" ? placeOfRound : placeOfSpline;
    return { kind, place: read(surface) };
  } finally {
    surface.delete();
  }
};

const isSameSurface = (a: Surface, b: Surface): boolean =>
  a.kind === b.kind &&
  a.place.every((x, i) => Math.abs(x - b.place[i]) <= 1e-6);

interface SurfaceFaces extends Surface {
  faces: FragileFace[];
}

/** The faces of each surface. */
const bySurface = (faces: readonly FragileFace[]): SurfaceFaces[] => {
  const groups: SurfaceFaces[] = [];
  for (const face of faces) {
    const surface = surfaceOf(face);
    const group = groups.find((other) => isSameSurface(other, surface));
    if (group) group.faces.push(face);
    else groups.push({ ...surface, faces: [face] });
  }
  return groups;
};

const hashOf = (shape: TopoDS_Shape): number =>
  getOC().ReplicadShapeHasher.HashCode(shape, HASH_CODE_MAX);

/** An edge at one of its ends: the point, and the direction it leaves in. */
interface EdgeEnd {
  point: SimplePoint;
  direction: SimplePoint;
}

const endsOf = (edge: TopoDS_Edge, r: OcScope): EdgeEnd[] => {
  const oc = getOC();
  const curve = r(new oc.BRepAdaptor_Curve(edge));
  const point = r(new oc.gp_Pnt());
  const tangent = r(new oc.gp_Vec());
  return [1, -1].flatMap((sign) => {
    const parameter =
      sign === 1 ? curve.FirstParameter() : curve.LastParameter();
    curve.D1(parameter, point, tangent);
    const [x, y, z] = [tangent.X(), tangent.Y(), tangent.Z()];
    const length = sign * Math.hypot(x, y, z);
    // The edge at a pole of a sphere is a point.
    if (Math.abs(length) < 1e-9) return [];
    return {
      point: [point.X(), point.Y(), point.Z()],
      direction: [x / length, y / length, z / length],
    };
  });
};

/** Whether one edge goes on where the other ends, so that they may be joined. */
const isContinued = (a: EdgeEnd, b: EdgeEnd): boolean =>
  Math.hypot(...a.point.map((x, i) => x - b.point[i])) < 1e-3 &&
  a.direction.reduce((sum, x, i) => sum + x * b.direction[i], 0) < -0.999;

/**
 * Whether the cleanup may change one of these faces: merge two of one surface
 * that share an edge, or join two edges of an outline.
 */
const canChange = (faces: readonly FragileFace[]): boolean => {
  const r = ocScope();
  try {
    const seen = new Map<number, FragileFace>();
    return faces.some((item) => {
      const edges = new Map<number, TopoDS_Edge>();
      for (const edge of iterTopo(item.face, "edge"))
        edges.set(hashOf(r(edge)), edge);
      for (const hash of edges.keys()) {
        const other = seen.get(hash);
        if (other && isSameSurface(surfaceOf(other), surfaceOf(item)))
          return true;
        seen.set(hash, item);
      }
      const ends = Array.from(edges.values(), (edge) => endsOf(edge, r));
      return ends.some((mine, i) =>
        ends
          .slice(i + 1)
          .some((others) =>
            mine.some((a) => others.some((b) => isContinued(a, b)))
          )
      );
    });
  } finally {
    r.dispose();
  }
};

/** The faces that are not among `others`. */
const facesNotIn = (
  faces: readonly FragileFace[],
  others: readonly FragileFace[]
): FragileFace[] => {
  const known = new Map<number, FragileFace[]>();
  for (const other of others) {
    const key = hashOf(other.face);
    known.set(key, [...(known.get(key) ?? []), other]);
  }
  return faces.filter(
    ({ face }) =>
      !known.get(hashOf(face))?.some((other) => other.face.IsSame(face))
  );
};

const areaOf = (faces: readonly FragileFace[]): number => {
  const oc = getOC();
  const r = ocScope();
  try {
    return faces.reduce((area, { face }) => {
      const properties = r(new oc.GProp_GProps());
      oc.BRepGProp.SurfaceProperties(face, properties, 1e-5, false);
      return area + properties.Mass();
    }, 0);
  } finally {
    r.dispose();
  }
};

/**
 * Whether the cleanup changed the area of a surface, which a correct merge
 * never does.
 *
 * Each surface is compared on its own, so that the size of one does not hide
 * the loss of another, and only the faces that were rebuilt are measured.
 * OpenCascade measures a torus or a sphere to about 1e-8 of its area, however
 * it is divided, and a surface with spline curves to 1e-4.
 */
const isLost = (
  { faces, ...surface }: SurfaceFaces,
  after: readonly SurfaceFaces[]
): boolean => {
  const same = after.filter((other) => isSameSurface(surface, other));
  const facesAfter = same.flatMap((other) => other.faces);
  const area = areaOf(facesNotIn(faces, facesAfter));
  const change = Math.abs(areaOf(facesNotIn(facesAfter, faces)) - area);
  return change > (surface.kind === "round" ? 1e-6 : 1e-3) * Math.abs(area);
};

const unify = (
  shape: TopoDS_Shape,
  { concatBSplines, angularTolerance }: CleanupOptions,
  facesToKeep: readonly TopoDS_Face[]
): TopoDS_Shape => {
  const oc = getOC();
  const r = ocScope();
  try {
    const unifier = r(
      new oc.ShapeUpgrade_UnifySameDomain(shape, true, true, concatBSplines)
    );
    if (angularTolerance !== undefined)
      unifier.SetAngularTolerance(angularTolerance);
    // Faces are not merged across an edge that is kept.
    for (const face of facesToKeep)
      for (const edge of iterTopo(face, "edge")) unifier.KeepShape(r(edge));
    unifier.Build();
    return unifier.Shape();
  } finally {
    r.dispose();
  }
};

/**
 * `unify` on a copy, with the parts it left alone taken from the shape.
 *
 * OpenCascade writes to the shape it cleans, whatever its options say. It turns
 * a spline ring inside out, and now and then damages a round ring or a sphere,
 * and with them every shape that shares their edges, such as the input of a
 * boolean.
 */
const unifyCopy = (
  shape: TopoDS_Shape,
  options: CleanupOptions,
  fragile: readonly TopoDS_Face[],
  facesToKeep: readonly TopoDS_Face[]
): TopoDS_Shape => {
  const r = ocScope();
  try {
    const input = r(makePrivateCopyOfFaces(shape, fragile));
    const faces = facesToKeep.map((face) => input.counterpart(face));
    return input.restoreOriginals(
      unify(input.counterpart(shape), options, faces)
    );
  } finally {
    r.dispose();
  }
};

/**
 * Merges the faces and edges of a shape that lie on the same surface or curve.
 *
 * When OpenCascade loses a part of a surface on the way, the faces of that
 * surface stay as they are and the others are merged. If that does not help,
 * or OpenCascade fails, no such surface is merged, and at last nothing is. The
 * result is always a new handle.
 */
export function cleanupShape(
  shape: TopoDS_Shape,
  options: CleanupOptions
): TopoDS_Shape {
  const r = ocScope();
  try {
    // Most models with round corners have no face that can change, and a copy of
    // the shape takes longer than its cleanup.
    const fragile = fragileFaces(shape, r);
    if (!fragile.some(({ kind }) => kind === "ring") && !canChange(fragile))
      return unify(shape, options, []);

    const surfaces = bySurface(fragile);
    let kept: SurfaceFaces[] = [];
    for (;;) {
      let lost = surfaces;
      try {
        const facesToKeep = kept.flatMap(({ faces }) => faces);
        const result = r(
          unifyCopy(
            shape,
            options,
            fragile.map(({ face }) => face),
            facesToKeep.map(({ face }) => face)
          )
        );
        const after = bySurface(fragileFaces(result, r));
        lost = surfaces.filter((surface) => isLost(surface, after));
        if (!lost.length) return r.keep(result);
      } catch (error) {
        // A trap leaves OpenCascade's memory in an unknown state.
        if (error instanceof WebAssembly.RuntimeError) throw error;
      }
      if (kept.length === surfaces.length) return downcast(shape);
      kept = kept.length ? surfaces : lost;
    }
  } finally {
    r.dispose();
  }
}

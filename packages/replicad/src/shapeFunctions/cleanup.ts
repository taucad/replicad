import type { TopoDS_Face, TopoDS_Shape } from "replicad-opencascadejs";

import { HASH_CODE_MAX } from "../constants.js";
import { getOC } from "../oclib.js";
import { ocScope, type OcScope } from "../register.js";
import { downcast, iterTopo } from "./topology.js";

export interface CleanupOptions {
  /** Joins B-spline edges that meet with a continuous tangent. */
  concatBSplines: boolean;
  /** Largest angle between two faces or edges to merge (radians). */
  angularTolerance?: number;
}

/**
 * The surface type of a face that the cleanup can lose, `undefined` for other
 * faces.
 *
 * `ShapeUpgrade_UnifySameDomain` builds the outline of a merged face from the
 * edges that remain. On a surface that closes on itself in both directions (a
 * ring), when no edge crosses its seam, only the holes remain and OpenCascade
 * takes a hole for the outline: the ring is gone. On a sphere it can drop a
 * hole. A cylinder or a cone always keeps its two ends and is not affected.
 */
const fragileSurfaceType = (face: TopoDS_Face): unknown => {
  const oc = getOC();
  const types = oc.GeomAbs_SurfaceType;
  const surface = new oc.BRepAdaptor_Surface(face, false);
  try {
    const type = surface.GetType();
    if (type === types.GeomAbs_Torus || type === types.GeomAbs_Sphere)
      return type;
    if (
      (type === types.GeomAbs_SurfaceOfRevolution ||
        type === types.GeomAbs_BSplineSurface) &&
      surface.IsUClosed() &&
      surface.IsVClosed()
    )
      return type;
    return undefined;
  } finally {
    surface.delete();
  }
};

/** Whether the cleanup of a shape with these faces can lose one of them. */
export const hasFragileFaces = (shape: TopoDS_Shape): boolean => {
  for (const face of iterTopo(shape, "face")) {
    try {
      if (fragileSurfaceType(face) !== undefined) return true;
    } finally {
      face.delete();
    }
  }
  return false;
};

const isSplineRing = (type: unknown): boolean => {
  const types = getOC().GeomAbs_SurfaceType;
  return type !== types.GeomAbs_Torus && type !== types.GeomAbs_Sphere;
};

interface FragileFace {
  face: TopoDS_Face;
  type: unknown;
  /** The same face of a copy that no cleanup has touched, to measure. */
  untouched: TopoDS_Face;
}

/** The fragile faces of a shape; the scope owns them. */
const fragileFaces = (shape: TopoDS_Shape, r: OcScope): FragileFace[] => {
  const faces: FragileFace[] = [];
  for (const face of iterTopo(shape, "face")) {
    r(face);
    const type = fragileSurfaceType(face);
    if (type !== undefined) faces.push({ face, type, untouched: face });
  }
  return faces;
};

/** The faces that are not among `others`. */
const facesNotIn = (
  faces: FragileFace[],
  others: FragileFace[]
): FragileFace[] => {
  const hash = ({ face }: FragileFace): number =>
    getOC().ReplicadShapeHasher.HashCode(face, HASH_CODE_MAX);
  const known = new Map<number, FragileFace[]>();
  for (const other of others) {
    const key = hash(other);
    known.set(key, [...(known.get(key) ?? []), other]);
  }
  return faces.filter(
    (item) =>
      !known.get(hash(item))?.some((other) => other.face.IsSame(item.face))
  );
};

const areaOf = (faces: FragileFace[]): number => {
  const oc = getOC();
  const r = ocScope();
  try {
    return faces.reduce((area, { untouched }) => {
      const properties = r(new oc.GProp_GProps());
      oc.BRepGProp.SurfaceProperties(untouched, properties, 1e-5, false);
      return area + properties.Mass();
    }, 0);
  } finally {
    r.dispose();
  }
};

/**
 * Whether the cleanup changed the area on a type of surface, which a correct
 * merge never does. Only the faces it rebuilt are measured. OpenCascade
 * measures a torus or a sphere to about 1e-8 of its area, however it is
 * divided, and a surface with spline curves to 1e-4.
 */
const lostArea = (before: FragileFace[], result: TopoDS_Shape): boolean => {
  const r = ocScope();
  try {
    const after = fragileFaces(result, r);
    const removed = facesNotIn(before, after);
    const added = facesNotIn(after, before);
    return [...new Set(removed.map(({ type }) => type))].some((type) => {
      const isSameType = (item: FragileFace) => item.type === type;
      const area = areaOf(removed.filter(isSameType));
      const change = Math.abs(areaOf(added.filter(isSameType)) - area);
      return change > (isSplineRing(type) ? 1e-3 : 1e-6) * Math.abs(area);
    });
  } finally {
    r.dispose();
  }
};

const unify = (
  shape: TopoDS_Shape,
  { concatBSplines, angularTolerance }: CleanupOptions,
  facesToKeep: FragileFace[]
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
    for (const { face } of facesToKeep)
      for (const edge of iterTopo(face, "edge")) unifier.KeepShape(r(edge));
    unifier.Build();
    return unifier.Shape();
  } finally {
    r.dispose();
  }
};

/** The `ReplicadBinaryBrep` binding of Tau's native OpenCascade build. */
interface BinaryBrepApi {
  Write(
    shape: TopoDS_Shape,
    withTriangles: boolean,
    withNormals: boolean
  ): { delete(): void };
  Read(data: { delete(): void }): TopoDS_Shape;
}

/**
 * A copy that shares nothing with the shape. OpenCascade's own format keeps
 * which faces lie on one surface, and faces with splines merge only then.
 */
const deepCopy = (shape: TopoDS_Shape): TopoDS_Shape => {
  const oc = getOC();
  const binary = (oc as { ReplicadBinaryBrep?: BinaryBrepApi })
    .ReplicadBinaryBrep;
  if (!binary)
    return oc.BRepToolsWrapper.Read(oc.BRepToolsWrapper.Write(shape));
  const data = binary.Write(shape, false, false);
  try {
    return binary.Read(data);
  } finally {
    data.delete();
  }
};

/**
 * Merges the faces and edges of a shape that lie on the same surface or curve.
 *
 * When OpenCascade loses a part of the surface on the way, only the faces of
 * the other kinds are merged; if that loses it too, nothing is. The result is
 * always a new handle.
 */
export function cleanupShape(
  shape: TopoDS_Shape,
  options: CleanupOptions
): TopoDS_Shape {
  const r = ocScope();
  try {
    const fragile = fragileFaces(shape, r);
    if (!fragile.length) return unify(shape, options, []);

    // OpenCascade writes to the shape it cleans, whatever its options say. It
    // turns a spline ring inside out, and with it the shapes that share its
    // edges, such as the input of a boolean: give it a copy. A sphere it only
    // damages now and then, and never such an input: keep a copy to go back to,
    // so that the faces it leaves alone need no measuring.
    const { GeomAbs_Torus } = getOC().GeomAbs_SurfaceType;
    const hasSplineRing = fragile.some(({ type }) => isSplineRing(type));
    const isAtRisk = fragile.some(({ type }) => type !== GeomAbs_Torus);
    const spare = isAtRisk ? r(deepCopy(shape)) : shape;
    if (isAtRisk)
      fragileFaces(spare, r).forEach(({ face }, index) => {
        fragile[index].untouched = face;
      });

    const input = hasSplineRing ? r(deepCopy(shape)) : shape;
    const merged = r(unify(input, options, []));
    if (!lostArea(fragile, merged)) return r.keep(merged);

    const secondInput = isAtRisk ? r(deepCopy(spare)) : shape;
    const partlyMerged = r(
      unify(secondInput, options, fragileFaces(secondInput, r))
    );
    if (!lostArea(fragile, partlyMerged)) return r.keep(partlyMerged);

    return downcast(spare);
  } finally {
    r.dispose();
  }
}

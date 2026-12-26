import { ocScope, WrappingObj } from "./register.js";
import {
  Vector,
  Point,
  Direction,
  Plane,
  PlaneName,
  BoundingBox,
} from "./geom.js";
import type { Shape3DLike } from "./shapeInterfaces.js";
import { HASH_CODE_MAX } from "./constants.js";
import { getOC } from "./oclib.js";
import { getManifold } from "./manifoldlib.js";
import { MeshShape } from "./meshShapes.js";
import {
  mesh as extractShapeMesh,
  meshEdges as extractShapeEdgeMesh,
  triangulateFace,
  type FaceTriangulation,
  type MeshOptions,
  type ShapeEdgeMesh,
  type ShapeMesh,
} from "./shapeFunctions/mesh.js";
import {
  deserializeTopoShape,
  exportShapeSTEP,
  exportShapeSTL,
  serializeShape,
  type STLExportOptions,
} from "./shapeFunctions/export.js";
import {
  Curve,
  Surface,
  type CurveLike,
  type SurfaceType,
} from "./shapeFunctions/geometry.js";
import {
  faceCenter,
  faceNormalAt,
  faceUVBounds,
  faceUVCoordinates,
  pointOnFace,
  type FaceUVBounds,
} from "./shapeFunctions/faceGeometry.js";
import {
  cutAllShapes,
  cutShape,
  cutShapeWithPlane,
  draftShape,
  fuseAllShapes,
  fuseShapes,
  intersectAllShapes,
  intersectShapes,
  shellShape,
  splitShape,
  type BooleanOperationOptions,
  type PlaneSide,
  type PlaneSplitResult,
} from "./shapeFunctions/operations.js";
import {
  chamferShape,
  filletShape,
  isFilletRadius,
  mapSelectedEdges,
  selectEdgeRadii,
  type ChamferEdgeConfig,
  type FilletRadius,
  type SelectedEdge,
} from "./shapeFunctions/edgeOperations.js";
import {
  _runOperation,
  _resolvingCallback,
  _runStep,
  _selectedChamferValues,
  _selectedEdgeValues,
  _selectedOrdinals,
  _stepWanted,
  getOperationCache,
} from "./operationCacheHook";
import { _libraryMade, _plainCopy } from "./libraryObjects";
import { downcast, iterTopo, shapeType } from "./shapeFunctions/topology.js";
import { makeCaster } from "./shapeFunctions/casting.js";
import { makePrivateCopy } from "./shapeFunctions/privateCopy.js";

import type {
  TopoDS_Face,
  TopoDS_Shape,
  TopoDS_Edge,
  TopoDS_Wire,
  TopoDS_Shell,
  TopoDS_Vertex,
  TopoDS_Solid,
  TopoDS_Compound,
  TopoDS_CompSolid,
  Adaptor3d_Surface,
  BRepAdaptor_Curve,
  BRepAdaptor_CompCurve,
} from "replicad-opencascadejs";
import {
  EdgeFinder,
  FaceFinder,
  type FinderFunction,
} from "./finders/index.js";
import { rotate, translate, mirror, scale as scaleShape } from "./geomHelpers";
import type { CurveType } from "./definitionMaps";

export { Curve, Surface };
export type { CurveLike, CurveType, SurfaceType };

export type AnyShape =
  | Vertex
  | Edge
  | Wire
  | Face
  | Shell
  | Solid
  | CompSolid
  | Compound;

/**
 * We can defined a chamfer with only a number - in that case it will be
 * symmetric
 *
 * We can also define a chamfer with two distances, in that case the chamfer
 * will be asymmetric, and the first distance will be used for selected face.
 *
 * We can also define a chamfer with a distance and an angle, in that case
 * the chamfer will be asymmetric, and the distance will be used
 * for selected face.
 *
 * Note that the selected face is a function that takes a FaceFinder, and if
 * this fails, you might expect an error.
 *
 */
export type ChamferRadius =
  | number
  | {
      distances: [number, number];
      selectedFace: FinderFunction<FaceFinder, AnyShape>;
    }
  | {
      distance: number;
      angle: number;
      selectedFace: FinderFunction<FaceFinder, AnyShape>;
    };

export type { FilletRadius };

function isChamferRadius(r: unknown): r is ChamferRadius {
  if (typeof r === "number") return true;
  if (typeof r === "object" && r !== null) {
    const obj = r as Omit<ChamferRadius, number>;
    return (
      ("distances" in obj &&
        Array.isArray(obj.distances) &&
        "selectedFace" in obj) ||
      ("distance" in obj && "angle" in obj && "selectedFace" in obj)
    );
  }
  return false;
}

/**
 * A generic way to define radii for fillet or chamfer (the operation)
 *
 * If the radius is a filter finder object (with an EdgeFinder as filter, and
 * a radius to specify the fillet radius), the operation will only be applied
 * to the edges as selected by the finder. The finder will be deleted unless it
 * is explicitly specified to `keep` it.
 *
 * If the radius is a number all the edges will be targetted for the operation.
 *
 * If the radius is a function edges will be filletted or chamfered according
 * to the value returned by the function (0 or null will not add any fillet).
 */
export type RadiusConfig<R = number> =
  | ((e: Edge) => R | null)
  | R
  | { filter: EdgeFinder; radius: R; keep?: boolean };

export { downcast, iterTopo, shapeType };
export type { TopoEntity, TopologyMap } from "./shapeFunctions/topology.js";

/**
 * The types naming this module's own API surface. The functions they belong to
 * live in the `replicad/shape-functions` entry point.
 */
export type {
  BooleanOperationOptions,
  FaceTriangulation,
  FaceUVBounds,
  MeshOptions,
  PlaneSide,
  PlaneSplitResult,
  ShapeEdgeMesh,
  ShapeMesh,
  STLExportOptions,
};

export function deserializeShape(data: string): AnyShape {
  if (!getOperationCache()) return cast(deserializeTopoShape(data));
  return _runOperation({
    op: "deserializeShape",
    effect: "pure",
    receiver: undefined,
    args: [data],
    compute: () => cast(deserializeTopoShape(data)),
  });
}

export class Shape<Type extends TopoDS_Shape> extends WrappingObj<Type> {
  constructor(ocShape: Type) {
    super(ocShape);
  }

  clone(): this {
    return new (<any>this.constructor)(downcast(this.wrapped));
  }

  serialize(): string {
    return serializeShape(this.wrapped);
  }

  get hashCode(): number {
    return this.oc.ReplicadShapeHasher.HashCode(this.wrapped, HASH_CODE_MAX);
  }

  get isNull(): boolean {
    return this.wrapped.IsNull();
  }

  isSame(other: AnyShape): boolean {
    return this.wrapped.IsSame(other.wrapped);
  }

  isEqual(other: AnyShape): boolean {
    return this.wrapped.IsEqual(other.wrapped);
  }

  /**
   * Splits the solid parts of this shape with an oriented plane and groups
   * them by side. Non-solid results are ignored.
   *
   * `offset` translates the splitting plane along its normal. Each side is
   * `null` when empty, the resulting shape when it contains one piece, or a
   * `Compound` when it contains multiple disconnected pieces. Positive is the
   * direction of the plane's normal.
   *
   * @category Shape Modifications
   */
  split(
    plane: Plane | PlaneName = "XY",
    offset = 0,
    tolerance = 1e-7
  ): PlaneSplitResult<Solid | Compound> {
    const result = splitShape(this.wrapped, plane, offset, tolerance);
    const sides = ["positive", "negative", "on"] as const;
    const pieces: PlaneSplitResult<Solid | Compound> = {
      positive: null,
      negative: null,
      on: null,
    };
    let side = 0;
    try {
      for (; side < sides.length; side++) {
        const piece = result[sides[side]];
        if (!piece) continue;
        const resultShape = cast(piece);
        if (
          !(resultShape instanceof Solid || resultShape instanceof Compound)
        ) {
          resultShape.delete();
          side += 1;
          throw new Error("Split produced an unexpected non-solid shape");
        }
        pieces[sides[side]] = resultShape;
      }
    } catch (error) {
      // Delete what was cast and the raw pieces not reached (a cast that
      // throws leaves its piece alone).
      sides.forEach((name) => pieces[name]?.delete());
      for (let rest = side; rest < sides.length; rest++)
        result[sides[rest]]?.delete();
      throw error;
    }
    return pieces;
  }

  /**
   * Asserts that this shape is a 3D shape (Shell, Solid, CompSolid, or
   * Compound) and returns it typed as Shape3D. Throws if the shape is not 3D.
   *
   * Useful for chaining after operations that return a generic shape type.
   *
   */
  asShape3D(): Shape3D {
    if (isShape3D(this as unknown as AnyShape)) {
      return this as unknown as Shape3D;
    }
    throw new Error("Shape is not a 3D shape");
  }

  /**
   * Simplifies the shape by removing unnecessary edges and faces
   */
  simplify(): this {
    const oc = getOC();
    const shapeUpgrader = new oc.ShapeUpgrade_UnifySameDomain(
      this.wrapped,
      true,
      true,
      false
    );
    shapeUpgrader.Build();
    const newShape = cast(shapeUpgrader.Shape());
    shapeUpgrader.delete();

    if (this.constructor !== newShape.constructor)
      throw new Error("unexpected types mismatch");

    // @ts-expect-error we actually check just before
    return newShape as typeof this;
  }

  /**
   * Translates the shape of an arbitrary vector
   *
   * @category Shape Transformations
   */
  translate(xDist: number, yDist: number, zDist: number): this;
  translate(vector: Point): this;
  translate(vectorOrxDist: Point | number, yDist = 0, zDist = 0): this {
    const translation: Point =
      typeof vectorOrxDist === "number"
        ? [vectorOrxDist, yDist, zDist]
        : vectorOrxDist;
    const newShape = cast(translate(this.wrapped, translation));
    this.delete();

    if (this.constructor !== newShape.constructor)
      throw new Error("unexpected types mismatch");

    // @ts-expect-error we actually check just before
    return newShape as typeof this;
  }

  /**
   * Translates the shape on the X axis
   *
   * @category Shape Transformations
   */
  translateX(distance: number): this {
    return this.translate([distance, 0, 0]);
  }

  /**
   * Translates the shape on the Y axis
   *
   * @category Shape Transformations
   */
  translateY(distance: number): this {
    return this.translate([0, distance, 0]);
  }

  /**
   * Translates the shape on the Z axis
   *
   * @category Shape Transformations
   */
  translateZ(distance: number): this {
    return this.translate([0, 0, distance]);
  }

  /**
   * Rotates the shape
   *
   * @category Shape Transformations
   */
  rotate(
    angle: number,
    position: Point = [0, 0, 0],
    direction: Direction = [0, 0, 1]
  ): this {
    const newShape = cast(rotate(this.wrapped, angle, position, direction));
    this.delete();
    if (this.constructor !== newShape.constructor)
      throw new Error("unexpected types mismatch");

    // @ts-expect-error we actually check just before
    return newShape as typeof this;
  }

  /**
   * Mirrors the shape through a plane
   *
   * @category Shape Transformations
   */
  mirror(inputPlane?: Plane | PlaneName | Point, origin?: Point): this {
    const newShape = cast(mirror(this.wrapped, inputPlane, origin));
    this.delete();

    if (this.constructor !== newShape.constructor)
      throw new Error("unexpected types mismatch");

    // @ts-expect-error we actually check just before
    return newShape as typeof this;
  }

  /**
   * Returns a scaled version of the shape
   *
   * @category Shape Transformations
   */
  scale(scale: number, center: Point = [0, 0, 0]): this {
    const newShape = cast(scaleShape(this.wrapped, center, scale));
    this.delete();

    if (this.constructor !== newShape.constructor)
      throw new Error("unexpected types mismatch");

    // @ts-expect-error we actually check just before
    return newShape as typeof this;
  }

  get edges(): Edge[] {
    return Array.from(iterTopo(this.wrapped, "edge"), (edge) => new Edge(edge));
  }

  get faces(): Face[] {
    return Array.from(iterTopo(this.wrapped, "face"), (face) => new Face(face));
  }

  /**
   * Finds a unique edge using a finder function, which receives a fresh
   * EdgeFinder and this shape. Throws if there is not exactly one match.
   *
   * @category Finders
   */
  findEdge(
    this: AnyShape,
    finderFcn: FinderFunction<EdgeFinder, AnyShape>
  ): Edge {
    const finder = new EdgeFinder();
    try {
      return finderFcn(finder, this).find(this, { unique: true });
    } finally {
      finder.delete();
    }
  }

  /**
   * Finds all matching edges using a finder function, which receives a fresh
   * EdgeFinder and this shape.
   *
   * @category Finders
   */
  findEdges(
    this: AnyShape,
    finderFcn: FinderFunction<EdgeFinder, AnyShape>
  ): Edge[] {
    const finder = new EdgeFinder();
    try {
      return finderFcn(finder, this).find(this);
    } finally {
      finder.delete();
    }
  }

  /**
   * Finds a unique face using a finder function, which receives a fresh
   * FaceFinder and this shape. Throws if there is not exactly one match.
   *
   * @category Finders
   */
  findFace(
    this: AnyShape,
    finderFcn: FinderFunction<FaceFinder, AnyShape>
  ): Face {
    const finder = new FaceFinder();
    try {
      return finderFcn(finder, this).find(this, { unique: true });
    } finally {
      finder.delete();
    }
  }

  /**
   * Finds all matching faces using a finder function, which receives a fresh
   * FaceFinder and this shape.
   *
   * @category Finders
   */
  findFaces(
    this: AnyShape,
    finderFcn: FinderFunction<FaceFinder, AnyShape>
  ): Face[] {
    const finder = new FaceFinder();
    try {
      return finderFcn(finder, this).find(this);
    } finally {
      finder.delete();
    }
  }

  get solids(): Solid[] {
    return Array.from(
      iterTopo(this.wrapped, "solid"),
      (solid) => new Solid(solid)
    );
  }

  get wires(): Wire[] {
    return Array.from(iterTopo(this.wrapped, "wire"), (wire) => new Wire(wire));
  }

  get boundingBox(): BoundingBox {
    const bbox = new BoundingBox();
    this.oc.BRepBndLib.AddOptimal(this.wrapped, bbox.wrapped, false, false);
    return bbox;
  }

  /**
   * Exports the current shape as a set of triangle. These can be used by threejs
   * for instance to represent the the shape
   *
   * @category Shape Export
   */
  mesh(options: MeshOptions = {}): ShapeMesh {
    return extractShapeMesh(this.wrapped, options);
  }

  /**
   * Exports the current shape as a set of lines. These can be used by threejs
   * for instance to represent the edges of the shape
   *
   * @category Shape Export
   */
  meshEdges(options: MeshOptions = {}): ShapeEdgeMesh {
    return extractShapeEdgeMesh(this.wrapped, options);
  }

  /**
   * Exports the current shape as a STEP file as a Blob
   *
   * @category Shape Export
   */
  blobSTEP(): Blob {
    return exportShapeSTEP(this.wrapped);
  }

  /**
   * Exports the current shape as a STL file as a Blob
   *
   * In order to create a STL file, the shape needs to be meshed. The
   * tolerances correspond to the values used to mesh the shape.
   *
   * @category Shape Export
   */
  blobSTL(options: STLExportOptions = {}): Blob {
    return exportShapeSTL(this.wrapped, options);
  }
}

export class Vertex extends Shape<TopoDS_Vertex> {
  asTuple(): [number, number, number] {
    const pnt = this.oc.BRep_Tool.Pnt(this.wrapped);
    const tuple: [number, number, number] = [pnt.X(), pnt.Y(), pnt.Z()];
    pnt.delete();
    return tuple;
  }
}

export abstract class _1DShape<Type extends TopoDS_Shape> extends Shape<Type> {
  protected abstract _geomAdaptor(): CurveLike;
  get repr(): string {
    const { startPoint, endPoint } = this;
    const retVal = `start: (${startPoint.repr}) end:(${endPoint.repr})`;
    startPoint.delete();
    endPoint.delete();
    return retVal;
  }

  get curve(): Curve {
    return new Curve(this._geomAdaptor());
  }

  /** Runs `read` on a temporary curve adaptor, deleted afterwards. */
  private _readCurve<T>(read: (curve: Curve) => T): T {
    const curve = this.curve;
    try {
      return read(curve);
    } finally {
      curve.delete();
    }
  }

  get startPoint(): Vector {
    return this._readCurve((curve) => curve.startPoint);
  }

  get endPoint(): Vector {
    return this._readCurve((curve) => curve.endPoint);
  }

  tangentAt(position = 0): Vector {
    return this._readCurve((curve) => curve.tangentAt(position));
  }

  pointAt(position = 0): Vector {
    return this._readCurve((curve) => curve.pointAt(position));
  }

  get isClosed(): boolean {
    return this._readCurve((curve) => curve.isClosed);
  }

  get isPeriodic(): boolean {
    return this._readCurve((curve) => curve.isPeriodic);
  }

  get period(): number {
    return this._readCurve((curve) => curve.period);
  }

  get geomType(): CurveType {
    return this._readCurve((curve) => curve.curveType);
  }

  get length(): number {
    const properties = new this.oc.GProp_GProps();
    this.oc.BRepGProp.LinearProperties(this.wrapped, properties, true, false);

    const length = properties.Mass();
    properties.delete();
    return length;
  }

  get orientation(): "forward" | "backward" {
    const orient = this.wrapped.Orientation();
    if (orient === this.oc.TopAbs_Orientation.TopAbs_FORWARD) return "forward";
    return "backward";
  }

  flipOrientation(): Type {
    const flipped = this.wrapped.Reversed();
    return cast(flipped) as unknown as Type;
  }
}

export class Edge extends _1DShape<TopoDS_Edge> {
  protected _geomAdaptor(): BRepAdaptor_Curve {
    return new this.oc.BRepAdaptor_Curve(this.wrapped);
  }
}

export class Wire extends _1DShape<TopoDS_Wire> {
  protected _geomAdaptor(): BRepAdaptor_CompCurve {
    return new this.oc.BRepAdaptor_CompCurve(this.wrapped, false);
  }

  offset2D(
    offset: number,
    kind: "arc" | "intersection" | "tangent" = "arc"
  ): Wire {
    const kinds = {
      arc: this.oc.GeomAbs_JoinType.GeomAbs_Arc,
      intersection: this.oc.GeomAbs_JoinType.GeomAbs_Intersection,
      tangent: this.oc.GeomAbs_JoinType.GeomAbs_Tangent,
    };

    const r = ocScope();
    let newShape: AnyShape;
    try {
      // The builder raises the tolerances of the wire it is given.
      const input = r(makePrivateCopy(this.wrapped));
      const offsetter = r(
        new this.oc.BRepOffsetAPI_MakeOffset(
          input.counterpart(this.wrapped),
          kinds[kind],
          false
        )
      );
      offsetter.Perform(offset, 0);
      const raw = offsetter.Shape();
      try {
        newShape = cast(raw);
      } catch (error) {
        // cast leaves its input alone when it throws (a null result).
        raw.delete();
        throw error;
      }
    } finally {
      r.dispose();
    }
    this.delete();
    if (!(newShape instanceof Wire)) {
      newShape.delete();
      throw new Error("Could not offset with a wire");
    }
    return newShape;
  }
}
export class Face extends Shape<TopoDS_Face> {
  protected _geomAdaptor(): Adaptor3d_Surface {
    return new this.oc.BRepAdaptor_Surface(this.wrapped, false);
  }

  get surface(): Surface {
    return new Surface(this._geomAdaptor());
  }

  get orientation(): "forward" | "backward" {
    const orient = this.wrapped.Orientation();
    if (orient === this.oc.TopAbs_Orientation.TopAbs_FORWARD) return "forward";
    return "backward";
  }

  flipOrientation(): Face {
    const flipped = this.wrapped.Reversed();
    return cast(flipped) as Face;
  }

  get geomType(): SurfaceType {
    const surface = this.surface;
    const geomType = surface.surfaceType;
    surface.delete();
    return geomType;
  }

  get UVBounds(): FaceUVBounds {
    return faceUVBounds(this.wrapped);
  }

  pointOnSurface(u: number, v: number): Vector {
    return pointOnFace(this.wrapped, u, v);
  }

  uvCoordinates(point: Point): [number, number] {
    return faceUVCoordinates(this.wrapped, point);
  }

  normalAt(locationVector?: Point): Vector {
    return faceNormalAt(this.wrapped, locationVector);
  }

  get center(): Vector {
    return faceCenter(this.wrapped);
  }

  outerWire(): Wire {
    const newVal = new Wire(this.oc.BRepTools.OuterWire(this.wrapped));
    this.delete();
    return newVal;
  }

  innerWires(): Wire[] {
    const outer = this.clone().outerWire();
    const innerWires = this.wires.filter((w) => !outer.isSame(w));
    outer.delete();
    this.delete();
    return innerWires;
  }

  /*
   * @ignore
   */
  triangulation(index0 = 0): FaceTriangulation | null {
    return triangulateFace(this.wrapped, index0);
  }
}

export class _3DShape<Type extends TopoDS_Shape>
  extends Shape<Type>
  implements
    Shape3DLike<
      Shape3D,
      ShapeMesh,
      AnyShape,
      { tolerance?: number; angularTolerance?: number }
    >
{
  /**
   * Builds a new shape out of the two, fused, shapes
   *
   * Same-domain faces and edges are merged by default. Set
   * `options.simplify` to `false` to skip this topology cleanup.
   *
   * @category Shape Modifications
   */
  fuse(other: Shape3D, options: BooleanOperationOptions = {}): Shape3D {
    const newShape = cast(fuseShapes(this.wrapped, other.wrapped, options));
    if (!isShape3D(newShape)) throw new Error("Could not fuse as a 3d shape");
    return newShape;
  }

  /**
   * Builds a new shape by fusing this shape with all provided shapes in one
   * OCCT boolean operation.
   *
   * @category Shape Modifications
   */
  fuseAll(
    others: readonly Shape3D[],
    options: BooleanOperationOptions = {}
  ): Shape3D {
    if (others.length === 0) return this.clone().asShape3D();

    const newShape = cast(fuseAllShapes(this.wrapped, others, options));
    if (!isShape3D(newShape)) throw new Error("Could not fuse as a 3d shape");
    return newShape;
  }

  /**
   * Builds a new shape by removing the tool shape from this shape
   *
   * Same-domain faces and edges are merged by default. Set
   * `options.simplify` to `false` to skip this topology cleanup.
   *
   * @category Shape Modifications
   */
  cut(tool: Shape3D, options: BooleanOperationOptions = {}): Shape3D {
    const newShape = cast(cutShape(this.wrapped, tool.wrapped, options));
    if (!isShape3D(newShape)) throw new Error("Could not cut as a 3d shape");
    return newShape;
  }

  /**
   * Builds a new shape by removing all provided tool shapes in one OCCT
   * boolean operation.
   *
   * @category Shape Modifications
   */
  cutAll(
    tools: readonly Shape3D[],
    options: BooleanOperationOptions = {}
  ): Shape3D {
    if (tools.length === 0) return this.clone().asShape3D();

    const newShape = cast(cutAllShapes(this.wrapped, tools, options));
    if (!isShape3D(newShape)) throw new Error("Could not cut as a 3d shape");
    return newShape;
  }

  /**
   * Builds a new shape by intersecting this shape and another
   *
   * Same-domain faces and edges are merged by default. Set
   * `options.simplify` to `false` to skip this topology cleanup.
   *
   * @category Shape Modifications
   */
  intersect(tool: AnyShape, options: BooleanOperationOptions = {}): Shape3D {
    const newShape = cast(intersectShapes(this.wrapped, tool.wrapped, options));
    if (!isShape3D(newShape))
      throw new Error("Could not intersect as a 3d shape");
    return newShape;
  }

  /**
   * Builds a new shape by intersecting this shape with all provided shapes in
   * one OCCT boolean operation.
   *
   * @category Shape Modifications
   */
  intersectAll(
    tools: readonly AnyShape[],
    options: BooleanOperationOptions = {}
  ): Shape3D {
    if (tools.length === 0)
      throw new Error("Cannot intersect with an empty shape list");

    const newShape = cast(intersectAllShapes(this.wrapped, tools, options));
    if (!isShape3D(newShape))
      throw new Error("Could not intersect as a 3d shape");
    return newShape;
  }

  /**
   * Cuts this shape with a plane and retains one of its half-spaces.
   * Positive is the direction of the plane normal and is kept by default.
   *
   * @category Shape Modifications
   */
  cutPlane(
    plane: Plane | PlaneName = "XY",
    offset = 0,
    keep: PlaneSide = "positive"
  ): Solid | Compound | null {
    const result = cutShapeWithPlane(this.wrapped, plane, offset, keep);
    if (!result) return null;

    const newShape = cast(result);
    if (!(newShape instanceof Solid) && !(newShape instanceof Compound)) {
      newShape.delete();
      throw new Error("Could not cut plane as a solid shape");
    }
    return newShape;
  }

  meshShape(options?: {
    tolerance?: number;
    angularTolerance?: number;
  }): MeshShape {
    const { triangles, vertices } = this.mesh(options);
    const tol = options?.tolerance ?? 1e-6;
    const scale = tol === 0 ? 0 : 1 / tol;
    const keyFor = (x: number, y: number, z: number): string => {
      if (scale === 0) return `${x}|${y}|${z}`;
      return `${Math.round(x * scale)}|${Math.round(y * scale)}|${Math.round(
        z * scale
      )}`;
    };
    const mergeFrom: number[] = [];
    const mergeTo: number[] = [];
    const seen = new Map<string, number>();
    for (let i = 0; i < vertices.length; i += 3) {
      const x = vertices[i];
      const y = vertices[i + 1];
      const z = vertices[i + 2];
      const key = keyFor(x, y, z);
      const existing = seen.get(key);
      const idx = i / 3;
      if (existing !== undefined) {
        mergeFrom.push(idx);
        mergeTo.push(existing);
      } else {
        seen.set(key, idx);
      }
    }
    const numProp = 3;
    const vertProperties = new Float32Array(vertices);
    const meshData = {
      vertProperties,
      triVerts: new Uint32Array(triangles),
      numProp,
      mergeFromVert: mergeFrom.length ? new Uint32Array(mergeFrom) : undefined,
      mergeToVert: mergeTo.length ? new Uint32Array(mergeTo) : undefined,
    };

    const manifold = getManifold();
    const mesh = new manifold.Mesh(meshData);
    const manifoldShape = new manifold.Manifold(mesh);
    return new MeshShape(manifoldShape);
  }

  /**
   * Hollows out the current shape, removing the faces found by the `filter` and
   * keeping a border of `thickness`
   *
   * @category Shape Modifications
   */
  shell(
    config: { filter: FaceFinder; thickness: number },
    tolerance?: number
  ): Shape3D;
  shell(
    thickness: number,
    finderFcn: FinderFunction<FaceFinder, AnyShape>,
    tolerance?: number
  ): Shape3D;
  shell(
    thicknessOrConfig: { filter: FaceFinder; thickness: number } | number,
    toleranceOrFinderFcn:
      | null
      | number
      | FinderFunction<FaceFinder, AnyShape> = null,
    tolerance = 1e-3
  ): Shape3D {
    const tol =
      typeof toleranceOrFinderFcn === "number"
        ? toleranceOrFinderFcn
        : tolerance;
    let filter;
    let thickness;
    let ownFinder: FaceFinder | null = null;

    if (typeof thicknessOrConfig === "number") {
      thickness = thicknessOrConfig;
      const ff = new FaceFinder();
      ownFinder = ff;
      filter =
        typeof toleranceOrFinderFcn === "function"
          ? toleranceOrFinderFcn(ff, this)
          : ff;
    } else {
      thickness = thicknessOrConfig.thickness;
      filter = thicknessOrConfig.filter;
    }

    let filteredFaces: Face[];
    try {
      filteredFaces = filter.find(this);
    } finally {
      ownFinder?.delete();
    }
    try {
      return this._shell(filteredFaces, thickness, tol);
    } finally {
      filteredFaces.forEach((face) => face.delete());
    }
  }

  private _shell(filteredFaces: Face[], thickness: number, tol: number) {
    const shell = (): Shape3D => {
      const newShape = cast(
        shellShape(this.wrapped, {
          faces: filteredFaces,
          thickness,
          tolerance: tol,
        })
      );
      if (!isShape3D(newShape))
        throw new Error("Could not shell as a 3d shape");
      return newShape;
    };
    if (!_stepWanted()) return shell();
    // Keyed on the faces the finder selected.
    return _runStep({
      op: "Shape.shell",
      receiver: this,
      deterministicErrors: true,
      values: () =>
        _libraryMade([
          _selectedOrdinals(this, "face", filteredFaces),
          thickness,
          tol,
        ]),
      compute: shell,
    });
  }

  /**
   * Creates a new shapes with some edges filletted, as specified in the
   * radius config.
   *
   * If the radius is a filter finder object (with an EdgeFinder as filter,
   * and a radius to specifiy the fillet radius), the fillet will only be
   * applied to the edges as selected by the finder. The finder will be
   * deleted unless it is explicitly specified to `keep` it.
   *
   * If the radius is a number all the edges will be filletted.
   *
   * If the radius is a function edges will be filletted according to the
   * value returned by the function (0 or null will not add any fillet).
   *
   * @category Shape Modifications
   */
  fillet(
    radiusConfig: RadiusConfig<FilletRadius>,
    filter?: FinderFunction<EdgeFinder, AnyShape>
  ): Shape3D {
    let config = radiusConfig;
    if (isFilletRadius(radiusConfig) && filter) {
      config = {
        radius: radiusConfig,
        filter: filter(new EdgeFinder(), this),
      };
    }

    const selectedEdges = selectEdgeRadii(
      this.wrapped,
      // A traced radius function may return a traced scalar.
      typeof config === "function"
        ? _resolvingCallback("Shape.fillet", config)
        : config,
      isFilletRadius,
      (edge) => new Edge(edge)
    );
    const fillet = (
      edges: typeof selectedEdges | SelectedEdge<FilletRadius>[]
    ) => {
      const newShape = cast(filletShape(this.wrapped, edges));
      if (!isShape3D(newShape))
        throw new Error("Could not fillet as a 3d shape");
      return newShape;
    };
    if (!_stepWanted()) return fillet(selectedEdges);
    // Keyed on the edges the finder selected and their radii. The selection
    // deletes each edge handle once iterated, so keep copies.
    const selected: SelectedEdge<FilletRadius>[] = [];
    // A radius a callback returned is read once, into a copy the step keys
    // and the kernel uses.
    for (const { edge, radius } of selectedEdges)
      selected.push({
        edge: downcast(edge) as TopoDS_Edge,
        radius: _plainCopy(radius),
      });
    try {
      return _runStep({
        op: "Shape.fillet",
        receiver: this,
        deterministicErrors: true,
        values: () => _selectedEdgeValues(this, selected),
        compute: () => fillet(selected),
      });
    } finally {
      selected.forEach(({ edge }) => edge.delete());
    }
  }

  /**
   * Creates a new shapes with some edges chamfered, as specified in the
   * radius config.
   *
   * If the radius is a filter finder object (with an EdgeFinder as filter,
   * and a radius to specifiy the chamfer radius), the fillet will only be
   * applied to the edges as selected by the finder. The finder will be
   * deleted unless it is explicitly specified to `keep` it.
   *
   * If the radius is a number all the edges will be chamfered.
   *
   * If the radius is a function edges will be chamfered according to the
   * value returned by the function (0 or null will not add any chamfer).
   *
   * @category Shape Modifications
   */
  chamfer(
    radiusConfig: RadiusConfig<ChamferRadius>,
    filter?: FinderFunction<EdgeFinder, AnyShape>
  ): Shape3D {
    let config = radiusConfig;

    if (isChamferRadius(radiusConfig) && filter) {
      config = {
        radius: radiusConfig,
        filter: filter(new EdgeFinder(), this),
      };
    }

    const selectedEdges = selectEdgeRadii(
      this.wrapped,
      // A traced radius function may return a traced scalar.
      typeof config === "function"
        ? _resolvingCallback("Shape.chamfer", config)
        : config,
      isChamferRadius,
      (edge) => new Edge(edge)
    );
    const chamferFaces: Face[] = [];
    try {
      return this._chamfer(
        mapSelectedEdges(
      selectedEdges,
      ({ radius, edge }): ChamferEdgeConfig => {
        if (typeof radius === "number") return { radius, edge };

        const finder = new FaceFinder();
        let face: Face;
        try {
          face = radius.selectedFace(finder, this).find(this, { unique: true });
        } finally {
          finder.delete();
        }
        if (!face) throw new Error("Could not find face for chamfer");
        chamferFaces.push(face);

        return "distances" in radius
          ? { edge, face, distances: radius.distances }
          : {
              edge,
              face,
              distance: radius.distance,
              angle: radius.angle,
            };
      }
        )
      );
    } finally {
      chamferFaces.forEach((face) => face.delete());
    }
  }

  private _chamfer(chamfers: Iterable<ChamferEdgeConfig>): Shape3D {
    const chamfer = (configs: Iterable<ChamferEdgeConfig>) => {
      const newShape = cast(chamferShape(this.wrapped, configs));

      if (!isShape3D(newShape))
        throw new Error("Could not chamfer as a 3d shape");
      return newShape;
    };
    if (!_stepWanted()) return chamfer(chamfers);
    // As for fillet: keyed on the selection, on copies of its edge handles.
    const selected: ChamferEdgeConfig[] = [];
    // Values a callback returned are read once, into copies the step keys
    // and the kernel use.
    for (const config of chamfers) {
      const copy: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(config))
        copy[key] = key === "edge" || key === "face" ? value : _plainCopy(value);
      copy.edge = downcast(config.edge as TopoDS_Edge) as TopoDS_Edge;
      selected.push(copy as unknown as ChamferEdgeConfig);
    }
    try {
      return _runStep({
        op: "Shape.chamfer",
        receiver: this,
        deterministicErrors: true,
        values: () => _selectedChamferValues(this, selected),
        compute: () => chamfer(selected),
      });
    } finally {
      selected.forEach(({ edge }) => (edge as TopoDS_Edge).delete());
    }
  }

  /**
   * Applies a draft angle to selected faces of the shape.
   *
   * A draft angle is a taper applied to faces, commonly used in moulding
   * and casting to allow parts to be released from a mould. The selected
   * faces are tilted by the given angle relative to the neutral plane.
   *
   * The face finder function receives a `FaceFinder` and should return it
   * with the desired filters applied to select which faces to draft.
   *
   * The neutral plane defines the reference from which the draft angle is
   * measured — faces are unchanged where they intersect this plane and
   * taper away from it.
   *
   * @category Shape Modifications
   */
  draft(
    angle: number,
    faceFinder: FinderFunction<FaceFinder, AnyShape>,
    neutralPlane: Plane | PlaneName = "XY"
  ): Shape3D {
    const finder = new FaceFinder();
    let faces: Face[];
    try {
      faces = faceFinder(finder, this).find(this);
    } finally {
      finder.delete();
    }
    try {
      return this._draft(faces, angle, neutralPlane);
    } finally {
      faces.forEach((face) => face.delete());
    }
  }

  private _draft(
    faces: Face[],
    angle: number,
    neutralPlane: Plane | PlaneName
  ): Shape3D {
    const draft = () => {
      const newShape = cast(
        draftShape(this.wrapped, { faces, angle, neutralPlane })
      );
      if (!isShape3D(newShape))
        throw new Error("Could not draft as a 3d shape");
      return newShape;
    };
    if (!_stepWanted()) return draft();
    // Keyed on the faces the finder selected.
    return _runStep({
      op: "Shape.draft",
      receiver: this,
      deterministicErrors: true,
      values: () =>
        _libraryMade([
          _selectedOrdinals(this, "face", faces),
          angle,
          neutralPlane,
        ]),
      compute: draft,
    });
  }
}

export class Shell extends _3DShape<TopoDS_Shell> {}
export class Solid extends _3DShape<TopoDS_Solid> {}
export class CompSolid extends _3DShape<TopoDS_CompSolid> {}
export class Compound extends _3DShape<TopoDS_Compound> {}

export type Shape3D = Shell | Solid | CompSolid | Compound;
export function isShape3D(shape: AnyShape): shape is Shape3D {
  return (
    shape instanceof Shell ||
    shape instanceof Solid ||
    shape instanceof CompSolid ||
    shape instanceof Compound
  );
}

export function isWire(shape: AnyShape): shape is Wire {
  return shape instanceof Wire;
}

export const cast = makeCaster<AnyShape>({
  vertex: Vertex,
  edge: Edge,
  wire: Wire,
  face: Face,
  shell: Shell,
  solid: Solid,
  solidCompound: CompSolid,
  compound: Compound,
});

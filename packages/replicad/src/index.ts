import type { Point2D } from "./lib2d";
import type { GenericSketcher, SplineConfig } from "./sketcherlib";

export type { GenericSketcher, SplineConfig, Point2D };

export * from "./constants";
export * from "./oclib";
export * from "./manifoldlib";
export * from "./register";
export * from "./geom";
export * from "./geomHelpers";
export * from "./shapes";
export * from "./shapeInterfaces";
export * from "./meshShapes";
export * from "./shapeHelpers";
export * from "./measureShape";
export * from "./finders";
export * from "./shortcuts.js";
export * from "./addThickness";
export * from "./blueprints";
export * from "./sketches";
export * from "./text";
export * from "./importers";
export * from "./draw";
export * from "./projection";
export * from "./export/assemblyExporter";

// Operation cache seam (see operationCache.ts). The routed free functions
// replace the star exports of the same names above: an explicit export takes
// precedence over `export *`.
export {
  setOperationCache,
  finderClauseLog,
  releaseFinderClauseLog,
} from "./operationCache";
export { isLibraryObject, libraryVersion } from "./libraryObjects";
export type { FinderClause } from "./operationCache";
export {
  getOperationCache,
  bypassOperationCache,
  elementOrdinals,
} from "./operationCacheHook";
export type {
  OperationCache,
  OperationEffect,
  OperationRequest,
  OperationStep,
  ResolveSite,
} from "./operationCacheHook";
export { finderClauses } from "./operationEffects";
import { routedFunctions } from "./operationCache";
import type * as shapeHelpers from "./shapeHelpers";
import type * as addThickness from "./addThickness";
import type * as drawModule from "./draw";
import type * as cannedSketches from "./sketches/cannedSketches";
import type * as extrudeUntilModule from "./sketches/extrudeUntil";
import type * as textModule from "./text";
import type * as cannedBlueprints from "./blueprints/cannedBlueprints";
import type * as boolean2D from "./blueprints/boolean2D";
import type * as booleanOperations from "./blueprints/booleanOperations";
import type * as shortcuts from "./shortcuts";
import type * as projection from "./projection/makeProjectedEdges";
export const makeLine: typeof shapeHelpers.makeLine = routedFunctions.makeLine;
export const makeCircle: typeof shapeHelpers.makeCircle = routedFunctions.makeCircle;
export const makeEllipse: typeof shapeHelpers.makeEllipse = routedFunctions.makeEllipse;
export const makeHelix: typeof shapeHelpers.makeHelix = routedFunctions.makeHelix;
export const makeThreePointArc: typeof shapeHelpers.makeThreePointArc = routedFunctions.makeThreePointArc;
export const makeEllipseArc: typeof shapeHelpers.makeEllipseArc = routedFunctions.makeEllipseArc;
export const makeBSplineApproximation: typeof shapeHelpers.makeBSplineApproximation = routedFunctions.makeBSplineApproximation;
export const makeBezierCurve: typeof shapeHelpers.makeBezierCurve = routedFunctions.makeBezierCurve;
export const makeTangentArc: typeof shapeHelpers.makeTangentArc = routedFunctions.makeTangentArc;
export const assembleWire: typeof shapeHelpers.assembleWire = routedFunctions.assembleWire;
export const makeFace: typeof shapeHelpers.makeFace = routedFunctions.makeFace;
export const makeNewFaceWithinFace: typeof shapeHelpers.makeNewFaceWithinFace = routedFunctions.makeNewFaceWithinFace;
export const makeNonPlanarFace: typeof shapeHelpers.makeNonPlanarFace = routedFunctions.makeNonPlanarFace;
/**
 * Creates a cylinder with the given radius and height.
 *
 * @category Solids
 */
export const makeCylinder: typeof shapeHelpers.makeCylinder = routedFunctions.makeCylinder;
/**
 * Creates a sphere with the given radius, centred on the origin.
 *
 * @category Solids
 */
export const makeSphere: typeof shapeHelpers.makeSphere = routedFunctions.makeSphere;
/**
 * Creates an ellipsoid with the given lengths of the axes, centred on the origin.
 *
 * @category Solids
 */
export const makeEllipsoid: typeof shapeHelpers.makeEllipsoid = routedFunctions.makeEllipsoid;
/**
 * Creates a box with the given corner points.
 *
 * @category Solids
 */
export const makeBox: typeof shapeHelpers.makeBox = routedFunctions.makeBox;
/**
 * Builds a rectangular box of the given lengths.
 *
 * The box is centred on the origin in X and Y (spanning `[-x/2, +x/2]` and
 * `[-y/2, +y/2]`) and corner-based in Z (spanning `[0, +z]`). Translate by
 * `[0, 0, -z/2]` to centre the box fully, or use {@link makeBox} when you
 * want explicit two-corner control.
 *
 * @example
 * const slab = makeBaseBox(30, 50, 10);
 * // slab spans x: [-15, 15], y: [-25, 25], z: [0, 10]
 *
 * @category Solids
 */
export const makeBaseBox: typeof shortcuts.makeBaseBox = routedFunctions.makeBaseBox;
export const makeVertex: typeof shapeHelpers.makeVertex = routedFunctions.makeVertex;
export const makeOffset: typeof shapeHelpers.makeOffset = routedFunctions.makeOffset;
export const compoundShapes: typeof shapeHelpers.compoundShapes = routedFunctions.compoundShapes;
export const makeCompound: typeof shapeHelpers.makeCompound = routedFunctions.makeCompound;
/** Welds faces and shells into a single shell.
 *
 * @param facesOrShells - An array of faces and shells to be welded.
 * @param ignoreType - If true, the function will not check if the result is
 * a shell.
 * @returns A shell that contains all the faces and shells.
 * */
export const weldShellsAndFaces: typeof shapeHelpers.weldShellsAndFaces = routedFunctions.weldShellsAndFaces;
/** Welds faces and shells into a single shell and then makes a solid.
 *
 * @param facesOrShells - An array of faces and shells to be welded.
 * @returns A solid that contains all the faces and shells.
 *
 * @category Solids
 **/
export const makeSolid: typeof shapeHelpers.makeSolid = routedFunctions.makeSolid;
export const addHolesInFace: typeof shapeHelpers.addHolesInFace = routedFunctions.addHolesInFace;
export const makePolygon: typeof shapeHelpers.makePolygon = routedFunctions.makePolygon;
export const basicFaceExtrusion: typeof addThickness.basicFaceExtrusion = routedFunctions.basicFaceExtrusion;
export const revolution: typeof addThickness.revolution = routedFunctions.revolution;
export const genericSweep: typeof addThickness.genericSweep = routedFunctions.genericSweep;
export const supportExtrude: typeof addThickness.supportExtrude = routedFunctions.supportExtrude;
export const complexExtrude: typeof addThickness.complexExtrude = routedFunctions.complexExtrude;
export const twistExtrude: typeof addThickness.twistExtrude = routedFunctions.twistExtrude;
export const loft: typeof addThickness.loft = routedFunctions.loft;
/**
 * Builds only the extrusion from explicit geometry and direction. No face
 * selection or sketch ownership rules are applied here. None of the inputs
 * are consumed. The finite, trimmed limiting face must fully cap the sweep once
 * and must not cross the profile. The supplied direction is preferred; its
 * reverse is tried when it cannot reach a complete cap.
 */
export const extrudeFaceUntil: typeof extrudeUntilModule.extrudeFaceUntil = routedFunctions.extrudeFaceUntil;
/**
 * Creates a drawing pen to programatically draw in 2D.
 *
 * @category Drawing
 */
export const draw: typeof drawModule.draw = routedFunctions.draw;
/**
 * Creates the `Drawing` of a rectangle with (optional) rounded corners.
 *
 * The rectangle is centered on [0, 0]
 *
 * @category Drawing
 */
export const drawRoundedRectangle: typeof drawModule.drawRoundedRectangle = routedFunctions.drawRoundedRectangle;
export const drawRectangle: typeof drawModule.drawRectangle = routedFunctions.drawRectangle;
/**
 * Creates the `Drawing` of a circle as one single curve.
 *
 * The circle is centered on [0, 0]
 *
 * @category Drawing
 */
export const drawSingleCircle: typeof drawModule.drawSingleCircle = routedFunctions.drawSingleCircle;
/**
 * Creates the `Drawing` of an ellipse as one single curve.
 *
 * The ellipse is centered on [0, 0], with axes aligned with the coordinates.
 *
 * @category Drawing
 */
export const drawSingleEllipse: typeof drawModule.drawSingleEllipse = routedFunctions.drawSingleEllipse;
/**
 * Creates the `Drawing` of a circle.
 *
 * The circle is centered on [0, 0]
 *
 * @category Drawing
 */
export const drawCircle: typeof drawModule.drawCircle = routedFunctions.drawCircle;
/**
 * Creates the `Drawing` of an ellipse.
 *
 * The ellipse is centered on [0, 0], with axes aligned with the coordinates.
 *
 * @category Drawing
 */
export const drawEllipse: typeof drawModule.drawEllipse = routedFunctions.drawEllipse;
/**
 * Creates the `Drawing` of an polygon in a defined plane
 *
 * The sides of the polygon can be arcs of circle with a defined sagitta.
 * The radius defines the out radius of the polygon without sagitta
 *
 * @category Drawing
 */
export const drawPolysides: typeof drawModule.drawPolysides = routedFunctions.drawPolysides;
/**
 * Creates the `Drawing` of a text, in a defined font size and a font familiy
 * (which will be the default).
 *
 * @category Drawing
 */
export const drawText: typeof drawModule.drawText = routedFunctions.drawText;
/**
 * Creates the `Drawing` by interpolating points as a curve
 *
 * The drawing will be a spline approximating the points. Note that the
 * degree should be at maximum 3 if you need to export the drawing as an SVG.
 *
 * @category Drawing
 */
export const drawPointsInterpolation: typeof drawModule.drawPointsInterpolation = routedFunctions.drawPointsInterpolation;
/**
 * Creates the `Drawing` of parametric function
 *
 * The drawing will be a spline approximating the function. Note that the
 * degree should be at maximum 3 if you need to export the drawing as an SVG.
 *
 * @category Drawing
 */
export const drawParametricFunction: typeof drawModule.drawParametricFunction = routedFunctions.drawParametricFunction;
/**
 * Creates the `Drawing` of a projection of a shape on a plane.
 *
 * The projection is done by projecting the edges of the shape on the plane.
 *
 * @category Drawing
 */
export const drawProjection: typeof drawModule.drawProjection = routedFunctions.drawProjection;
/**
 * Creates the `Drawing` out of a face
 *
 * @category Drawing
 */
export const drawFaceOutline: typeof drawModule.drawFaceOutline = routedFunctions.drawFaceOutline;
/**
 * Deserializes a drawing from a string. String is expected to be in the format
 * generated by `Drawing.serialize()`.
 */
export const deserializeDrawing: typeof drawModule.deserializeDrawing = routedFunctions.deserializeDrawing;
/**
 * Creates the `Sketch` of a circle in a defined plane
 *
 * @category Sketching
 */
export const sketchCircle: typeof cannedSketches.sketchCircle = routedFunctions.sketchCircle;
/**
 * Creates the `Sketch` of an ellispe in a defined plane
 *
 * @category Sketching
 */
export const sketchEllipse: typeof cannedSketches.sketchEllipse = routedFunctions.sketchEllipse;
/**
 * Creates the `Sketch` of a rectangle in a defined plane
 *
 * @category Sketching
 */
export const sketchRectangle: typeof cannedSketches.sketchRectangle = routedFunctions.sketchRectangle;
/**
 * Creates the `Sketch` of a rounded rectangle in a defined plane
 *
 * @category Sketching
 */
export const sketchRoundedRectangle: typeof cannedSketches.sketchRoundedRectangle = routedFunctions.sketchRoundedRectangle;
/**
 * Creates the `Sketch` of an polygon in a defined plane
 *
 * The sides of the polygon can be arcs of circle with a defined sagitta.
 * The radius defines the out radius of the polygon without sagitta
 *
 * @category Sketching
 */
export const sketchPolysides: typeof cannedSketches.sketchPolysides = routedFunctions.sketchPolysides;
/**
 * Creates the `Sketch` of an offset of a certain face. A negative offset will
 * be within the face, a positive one outside.
 *
 * @category Sketching
 */
export const sketchFaceOffset: typeof cannedSketches.sketchFaceOffset = routedFunctions.sketchFaceOffset;
/**
 * Creates the `Sketch` of parametric function in a specified plane
 *
 * The sketch will be a spline approximating the function
 *
 * @category Sketching
 */
export const sketchParametricFunction: typeof cannedSketches.sketchParametricFunction = routedFunctions.sketchParametricFunction;
/**
 * Creates the `Sketch` of a helix
 *
 * @category Sketching
 */
export const sketchHelix: typeof cannedSketches.sketchHelix = routedFunctions.sketchHelix;
/**
 * Creates the `Sketches` of a text, in a defined font size and a font familiy
 * (which will be the default).
 */
export const sketchText: typeof textModule.sketchText = routedFunctions.sketchText;
/**
 * Creates the `Blueprints` of a text, in a defined font size and a font familiy
 * (which will be the default).
 */
export const textBlueprints: typeof textModule.textBlueprints = routedFunctions.textBlueprints;
export const polysidesBlueprint: typeof cannedBlueprints.polysidesBlueprint = routedFunctions.polysidesBlueprint;
export const roundedRectangleBlueprint: typeof cannedBlueprints.roundedRectangleBlueprint = routedFunctions.roundedRectangleBlueprint;
export const fuse2D: typeof boolean2D.fuse2D = routedFunctions.fuse2D;
export const cut2D: typeof boolean2D.cut2D = routedFunctions.cut2D;
export const intersect2D: typeof boolean2D.intersect2D = routedFunctions.intersect2D;
export const fuseBlueprints: typeof booleanOperations.fuseBlueprints = routedFunctions.fuseBlueprints;
export const cutBlueprints: typeof booleanOperations.cutBlueprints = routedFunctions.cutBlueprints;
export const intersectBlueprints: typeof booleanOperations.intersectBlueprints = routedFunctions.intersectBlueprints;
export const makeProjectedEdges: typeof projection.makeProjectedEdges = routedFunctions.makeProjectedEdges;

// Constructors and unrouted free functions that resolve traced arguments for
// a cache that traces parameters (see `OperationCache.resolve`). Every
// exported class is a proxy that only traps construction (`routeConstructor`):
// `instanceof`, `prototype`, statics and subclassing are the class's own, and
// with no tracing cache it constructs with the same arguments. Built from user
// code under a tracer, its arguments resolve and its constructor body runs as
// library code. One visible difference: `instance.constructor` is the class,
// not the exported proxy (`new Sketch(...).constructor !== Sketch`). These
// replace the star exports of the same names above; the library's own code
// uses the classes.
import type { TopoDS_Shape } from "replicad-opencascadejs";
import {
  routeConstructor,
  tracedFunctions,
} from "./operationCache";
import type { Deletable } from "./register";
import { WrappingObj as WrappingObjClass } from "./register";
import SketcherClass from "./Sketcher";
import FaceSketcherClass, {
  BaseSketcher2d as BaseSketcher2dClass,
  BlueprintSketcher as BlueprintSketcherClass,
} from "./Sketcher2d";
import SketchClass from "./sketches/Sketch";
import CompoundSketchClass from "./sketches/CompoundSketch";
import SketchesClass from "./sketches/Sketches";
import BlueprintClass from "./blueprints/Blueprint";
import BlueprintsClass from "./blueprints/Blueprints";
import CompoundBlueprintClass from "./blueprints/CompoundBlueprint";
import {
  BoundingBox2d as BoundingBox2dClass,
  Curve2D as Curve2DClass,
} from "./lib2d";
import {
  BoundingBox as BoundingBoxClass,
  Plane as PlaneClass,
  Transformation as TransformationClass,
  Vector as VectorClass,
} from "./geom";
import {
  Drawing as DrawingClass,
  DrawingPen as DrawingPenClass,
} from "./draw";
import {
  CompSolid as CompSolidClass,
  Compound as CompoundClass,
  Curve as CurveClass,
  Edge as EdgeClass,
  Face as FaceClass,
  Shape as ShapeClass,
  Shell as ShellClass,
  Solid as SolidClass,
  Surface as SurfaceClass,
  Vertex as VertexClass,
  Wire as WireClass,
  _1DShape as _1DShapeClass,
  _3DShape as _3DShapeClass,
} from "./shapes";
import {
  DistanceQuery as DistanceQueryClass,
  DistanceTool as DistanceToolClass,
  LinearPhysicalProperties as LinearPhysicalPropertiesClass,
  SurfacePhysicalProperties as SurfacePhysicalPropertiesClass,
  VolumePhysicalProperties as VolumePhysicalPropertiesClass,
} from "./measureShape";
import { CornerFinder as CornerFinderClass } from "./finders/cornerFinder";
import { EdgeFinder as EdgeFinderClass } from "./finders/edgeFinder";
import { FaceFinder as FaceFinderClass } from "./finders/faceFinder";
import { MeshShape as MeshShapeClass } from "./meshShapes";
import { ProjectionCamera as ProjectionCameraClass } from "./projection/ProjectionCamera";
import { AssemblyExporter as AssemblyExporterClass } from "./export/assemblyExporter";

// Sketching and drawing.
export const Sketcher = routeConstructor("Sketcher", SketcherClass);
export type Sketcher = SketcherClass;
export const Sketch = routeConstructor("Sketch", SketchClass);
export type Sketch = SketchClass;
export const CompoundSketch = routeConstructor(
  "CompoundSketch",
  CompoundSketchClass
);
export type CompoundSketch = CompoundSketchClass;
export const Sketches = routeConstructor("Sketches", SketchesClass);
export type Sketches = SketchesClass;
export const BaseSketcher2d = routeConstructor(
  "BaseSketcher2d",
  BaseSketcher2dClass
);
export type BaseSketcher2d = BaseSketcher2dClass;
export const FaceSketcher = routeConstructor("FaceSketcher", FaceSketcherClass);
export type FaceSketcher = FaceSketcherClass;
export const BlueprintSketcher = routeConstructor(
  "BlueprintSketcher",
  BlueprintSketcherClass
);
export type BlueprintSketcher = BlueprintSketcherClass;
export const Blueprint = routeConstructor("Blueprint", BlueprintClass);
export type Blueprint = BlueprintClass;
export const Blueprints = routeConstructor("Blueprints", BlueprintsClass);
export type Blueprints = BlueprintsClass;
export const CompoundBlueprint = routeConstructor(
  "CompoundBlueprint",
  CompoundBlueprintClass
);
export type CompoundBlueprint = CompoundBlueprintClass;
export const Drawing = routeConstructor("Drawing", DrawingClass);
export type Drawing = DrawingClass;
export const DrawingPen = routeConstructor("DrawingPen", DrawingPenClass);
export type DrawingPen = DrawingPenClass;
export const BoundingBox2d = routeConstructor(
  "BoundingBox2d",
  BoundingBox2dClass
);
export type BoundingBox2d = BoundingBox2dClass;
export const Curve2D = routeConstructor("Curve2D", Curve2DClass);
export type Curve2D = Curve2DClass;
export const ProjectionCamera = routeConstructor(
  "ProjectionCamera",
  ProjectionCameraClass
);
export type ProjectionCamera = ProjectionCameraClass;

// Geometry.
export const Vector = routeConstructor("Vector", VectorClass);
export type Vector = VectorClass;
export const Plane = routeConstructor("Plane", PlaneClass);
export type Plane = PlaneClass;
export const Transformation = routeConstructor(
  "Transformation",
  TransformationClass
);
export type Transformation = TransformationClass;
export const BoundingBox = routeConstructor("BoundingBox", BoundingBoxClass);
export type BoundingBox = BoundingBoxClass;

// Shapes and kernel wrappers. Their constructors take OpenCascade handles,
// not user scalars; routing them keeps their bodies' member calls library
// reads when user code wraps a handle under a tracer.
export const WrappingObj = routeConstructor("WrappingObj", WrappingObjClass);
export type WrappingObj<Type extends Deletable> = WrappingObjClass<Type>;
export const Shape = routeConstructor("Shape", ShapeClass);
export type Shape<Type extends TopoDS_Shape> = ShapeClass<Type>;
export const _1DShape = routeConstructor("_1DShape", _1DShapeClass);
export type _1DShape<Type extends TopoDS_Shape> = _1DShapeClass<Type>;
export const _3DShape = routeConstructor("_3DShape", _3DShapeClass);
export type _3DShape<Type extends TopoDS_Shape> = _3DShapeClass<Type>;
export const Vertex = routeConstructor("Vertex", VertexClass);
export type Vertex = VertexClass;
export const Edge = routeConstructor("Edge", EdgeClass);
export type Edge = EdgeClass;
export const Wire = routeConstructor("Wire", WireClass);
export type Wire = WireClass;
export const Face = routeConstructor("Face", FaceClass);
export type Face = FaceClass;
export const Shell = routeConstructor("Shell", ShellClass);
export type Shell = ShellClass;
export const Solid = routeConstructor("Solid", SolidClass);
export type Solid = SolidClass;
export const CompSolid = routeConstructor("CompSolid", CompSolidClass);
export type CompSolid = CompSolidClass;
export const Compound = routeConstructor("Compound", CompoundClass);
export type Compound = CompoundClass;
export const Curve = routeConstructor("Curve", CurveClass);
export type Curve = CurveClass;
export const Surface = routeConstructor("Surface", SurfaceClass);
export type Surface = SurfaceClass;
export const MeshShape = routeConstructor("MeshShape", MeshShapeClass);
export type MeshShape = MeshShapeClass;
export const AssemblyExporter = routeConstructor(
  "AssemblyExporter",
  AssemblyExporterClass
);
export type AssemblyExporter = AssemblyExporterClass;

// Finders and measurements.
export const EdgeFinder = routeConstructor("EdgeFinder", EdgeFinderClass);
export type EdgeFinder = EdgeFinderClass;
export const FaceFinder = routeConstructor("FaceFinder", FaceFinderClass);
export type FaceFinder = FaceFinderClass;
export const CornerFinder = routeConstructor("CornerFinder", CornerFinderClass);
export type CornerFinder = CornerFinderClass;
export const DistanceTool = routeConstructor("DistanceTool", DistanceToolClass);
export type DistanceTool = DistanceToolClass;
export const DistanceQuery = routeConstructor(
  "DistanceQuery",
  DistanceQueryClass
);
export type DistanceQuery = DistanceQueryClass;
export const LinearPhysicalProperties = routeConstructor(
  "LinearPhysicalProperties",
  LinearPhysicalPropertiesClass
);
export type LinearPhysicalProperties = LinearPhysicalPropertiesClass;
export const SurfacePhysicalProperties = routeConstructor(
  "SurfacePhysicalProperties",
  SurfacePhysicalPropertiesClass
);
export type SurfacePhysicalProperties = SurfacePhysicalPropertiesClass;
export const VolumePhysicalProperties = routeConstructor(
  "VolumePhysicalProperties",
  VolumePhysicalPropertiesClass
);
export type VolumePhysicalProperties = VolumePhysicalPropertiesClass;
export const {
  asDir,
  asPnt,
  makeAx1,
  makeAx2,
  makeAx3,
  makeDirection,
  makeDirVector,
  makePln,
  createNamedPlane,
  resolveDirection,
  isPoint,
  makePlane,
  makePlaneFromFace,
  translate,
  rotate,
  mirror,
  scale,
  getSingleFace,
  combineFinderFilters,
  atShapeExtremum,
  topMost,
  bottomMost,
  leftMost,
  rightMost,
  frontMost,
  backMost,
  lookFromPlane,
  isProjectionPlane,
  axis2d,
  organiseBlueprints,
  // A pure numeric helper: reports its result through `read` (the closure
  // rule) unless the tracer declares it modelled.
  polysideInnerRadius,
  isShape3D,
  isWire,
  measureShapeLinearProperties,
  measureShapeSurfaceProperties,
  measureShapeVolumeProperties,
  exportSTEP,
  createAssembly,
  // Measurements report their value through `OperationCache.read`.
  measureVolume,
  measureArea,
  measureLength,
  measureDistanceBetween,
} = tracedFunctions;

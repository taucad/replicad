import { Plane, PlaneName, Point, Vector } from "./geom";
import { makePlane } from "./geomHelpers";
import { ocScope } from "./register";
import { DEG2RAD, RAD2DEG } from "./constants";
import { _libraryMade } from "./libraryObjects";
import { distance2d, polarAngle2d, polarToCartesian, Point2D } from "./lib2d";
import {
  makeLine,
  makeThreePointArc,
  makeBezierCurve,
  makeTangentArc,
  makeEllipseArc,
  assembleWire,
} from "./shapeHelpers.js";

import {
  convertSvgEllipseParams,
  SplineConfig,
  defaultsSplineConfig,
  GenericSketcher,
} from "./sketcherlib.js";
import { CurveLike, Edge, Wire } from "./shapes.js";
import type { Geom_BezierCurve } from "replicad-opencascadejs";
import Sketch from "./sketches/Sketch.js";

/**
 * The FaceSketcher allows you to sketch on a plane.
 *
 * @category Sketching
 */
export default class Sketcher implements GenericSketcher<Sketch> {
  protected plane: Plane;
  protected pointer: Vector;
  protected firstPoint: Vector;
  protected pendingEdges: Edge[];
  protected _mirrorWire: boolean;

  /**
   * The sketcher can be defined by a plane, or a simple plane definition,
   * with either a point of origin, or the position on the normal axis from
   * the coordinates origin
   */
  constructor(plane: Plane);
  constructor(plane?: PlaneName, origin?: Point | number);
  constructor(plane?: Plane | PlaneName, origin?: Point) {
    this.plane =
      plane instanceof Plane ? makePlane(plane) : makePlane(plane, origin);

    this.pointer = new Vector(this.plane.origin);
    this.firstPoint = new Vector(this.plane.origin);

    this.pendingEdges = _libraryMade([]);
    this._mirrorWire = false;
    _libraryMade(this);
  }

  /**
   * Deletes what the sketcher owns: its plane, its pointer and the edges it
   * has not turned into a sketch yet. `done()` and `close()` do this once the
   * sketch is built.
   */
  delete(): void {
    this.pendingEdges.forEach((edge) => edge.delete());
    this.pointer.delete();
    this.firstPoint.delete();
    this.plane.delete();
  }

  /** Takes ownership of `newPointer`; the previous pointer is deleted. */
  protected _updatePointer(newPointer: Vector): void {
    const previous = this.pointer;
    this.pointer = newPointer;
    if (previous !== newPointer) previous.delete();
  }

  /** The pointer in the plane's local coordinates. */
  protected _localPointer(): [number, number] {
    const pointer = this.plane.toLocalCoords(this.pointer);
    try {
      return [pointer.x, pointer.y];
    } finally {
      pointer.delete();
    }
  }

  movePointerTo([x, y]: Point2D): this {
    if (this.pendingEdges.length)
      throw new Error(
        "You can only move the pointer if there is no edge defined"
      );
    this._updatePointer(this.plane.toWorldCoords([x, y]));
    this.firstPoint.delete();
    this.firstPoint = new Vector(this.pointer);
    return this;
  }

  lineTo([x, y]: Point2D): this {
    const endPoint = this.plane.toWorldCoords([x, y]);
    this.pendingEdges.push(makeLine(this.pointer, endPoint));
    this._updatePointer(endPoint);
    return this;
  }

  line(xDist: number, yDist: number): this {
    const [x, y] = this._localPointer();
    return this.lineTo([xDist + x, yDist + y]);
  }

  vLine(distance: number): this {
    return this.line(0, distance);
  }

  hLine(distance: number): this {
    return this.line(distance, 0);
  }

  vLineTo(yPos: number): this {
    const [x] = this._localPointer();
    return this.lineTo([x, yPos]);
  }

  hLineTo(xPos: number): this {
    const [, y] = this._localPointer();
    return this.lineTo([xPos, y]);
  }

  polarLine(distance: number, angle: number): this {
    const angleInRads = angle * DEG2RAD;
    const [x, y] = polarToCartesian(distance, angleInRads);
    return this.line(x, y);
  }

  polarLineTo([r, theta]: [number, number]): this {
    const angleInRads = theta * DEG2RAD;
    const point = polarToCartesian(r, angleInRads);
    return this.lineTo(point);
  }

  tangentLine(distance: number): this {
    const r = ocScope();
    try {
      const previousEdge = this.pendingEdges.length
        ? this.pendingEdges[this.pendingEdges.length - 1]
        : null;

      if (!previousEdge)
        throw new Error("you need a previous edge to create a tangent line");

      const tangent = r(previousEdge.tangentAt(1));
      const endPoint = r(r(tangent.normalized()).multiply(distance)).add(
        this.pointer
      );

      this.pendingEdges.push(makeLine(this.pointer, endPoint));
      this._updatePointer(endPoint);
      return this;
    } finally {
      r.dispose();
    }
  }

  threePointsArcTo(end: Point2D, innerPoint: Point2D): this {
    const gpoint1 = this.plane.toWorldCoords(innerPoint);
    const gpoint2 = this.plane.toWorldCoords(end);

    try {
      this.pendingEdges.push(
        makeThreePointArc(this.pointer, gpoint1, gpoint2)
      );
    } finally {
      gpoint1.delete();
    }

    this._updatePointer(gpoint2);
    return this;
  }

  threePointsArc(
    xDist: number,
    yDist: number,
    viaXDist: number,
    viaYDist: number
  ): this {
    const [x, y] = this._localPointer();
    return this.threePointsArcTo(
      [x + xDist, y + yDist],
      [x + viaXDist, y + viaYDist]
    );
  }

  tangentArcTo(end: Point2D): this {
    const endPoint = this.plane.toWorldCoords(end);
    const previousEdge = this.pendingEdges[this.pendingEdges.length - 1];

    const r = ocScope();
    try {
      this.pendingEdges.push(
        makeTangentArc(
          r(previousEdge.endPoint),
          r(previousEdge.tangentAt(1)),
          endPoint
        )
      );
    } finally {
      r.dispose();
    }

    this._updatePointer(endPoint);
    return this;
  }

  tangentArc(xDist: number, yDist: number): this {
    const [x, y] = this._localPointer();
    return this.tangentArcTo([xDist + x, yDist + y]);
  }

  sagittaArcTo(end: Point2D, sagitta: number): this {
    const startPoint = this.pointer;
    const endPoint = this.plane.toWorldCoords(end);

    const r = ocScope();
    try {
      let p = r(endPoint.add(startPoint));
      const midPoint = r(p.multiply(0.5));

      p = r(endPoint.sub(startPoint));
      const sagDirection = r(r(p.cross(this.plane.zDir)).normalized());

      const sagVector = r(sagDirection.multiply(sagitta));

      const sagPoint = r(midPoint.add(sagVector));

      this.pendingEdges.push(
        makeThreePointArc(this.pointer, sagPoint, endPoint)
      );
    } finally {
      r.dispose();
    }
    this._updatePointer(endPoint);

    return this;
  }

  sagittaArc(xDist: number, yDist: number, sagitta: number): this {
    const [x, y] = this._localPointer();
    return this.sagittaArcTo([xDist + x, yDist + y], sagitta);
  }

  vSagittaArc(distance: number, sagitta: number): this {
    return this.sagittaArc(0, distance, sagitta);
  }

  hSagittaArc(distance: number, sagitta: number): this {
    return this.sagittaArc(distance, 0, sagitta);
  }

  bulgeArcTo(end: Point2D, bulge: number): this {
    if (!bulge) return this.lineTo(end);
    const halfChord = distance2d(this._localPointer(), end) / 2;
    const bulgeAsSagitta = -bulge * halfChord;

    return this.sagittaArcTo(end, bulgeAsSagitta);
  }

  bulgeArc(xDist: number, yDist: number, bulge: number): this {
    const [x] = this._localPointer();
    return this.bulgeArcTo([xDist + x, yDist + this.pointer.y], bulge);
  }

  vBulgeArc(distance: number, bulge: number): this {
    return this.bulgeArc(0, distance, bulge);
  }

  hBulgeArc(distance: number, bulge: number): this {
    return this.bulgeArc(distance, 0, bulge);
  }

  ellipseTo(
    end: Point2D,
    horizontalRadius: number,
    verticalRadius: number,
    rotation = 0,
    longAxis = false,
    sweep = false
  ): this {
    const r = ocScope();
    try {
      const start = r(this.plane.toLocalCoords(this.pointer));

      let rotationAngle = rotation;
      let majorRadius = horizontalRadius;
      let minorRadius = verticalRadius;

      if (horizontalRadius < verticalRadius) {
        rotationAngle = rotation + 90;
        majorRadius = verticalRadius;
        minorRadius = horizontalRadius;
      }

      const { cx, cy, rx, ry, startAngle, endAngle, clockwise } =
        convertSvgEllipseParams(
          [start.x, start.y],
          end,
          majorRadius,
          minorRadius,
          rotationAngle * DEG2RAD,
          longAxis,
          sweep
        );

      const xDir = r(
        new Vector(this.plane.xDir).rotate(
          rotationAngle,
          this.plane.origin,
          this.plane.zDir
        )
      );

      const arc = makeEllipseArc(
        rx,
        ry,
        clockwise ? startAngle : endAngle,
        clockwise ? endAngle : startAngle,
        r(this.plane.toWorldCoords([cx, cy])),
        this.plane.zDir,
        xDir
      );

      if (!clockwise) {
        // This does not work, we may need to hack a bit more within
        // makeEllipseArc
        arc.wrapped.Reverse();
      }

      this.pendingEdges.push(arc);
      this._updatePointer(this.plane.toWorldCoords(end));
      return this;
    } finally {
      r.dispose();
    }
  }

  ellipse(
    xDist: number,
    yDist: number,
    horizontalRadius: number,
    verticalRadius: number,
    rotation = 0,
    longAxis = false,
    sweep = false
  ): this {
    const [x, y] = this._localPointer();
    return this.ellipseTo(
      [xDist + x, yDist + y],
      horizontalRadius,
      verticalRadius,
      rotation,
      longAxis,
      sweep
    );
  }

  halfEllipseTo(end: Point2D, verticalRadius: number, sweep = false): this {
    const start: Point2D = this._localPointer();

    const angle = polarAngle2d(end, start);
    const distance = distance2d(end, start);

    return this.ellipseTo(
      end,
      distance / 2,
      verticalRadius,
      angle * RAD2DEG,
      false,
      sweep
    );
  }

  halfEllipse(
    xDist: number,
    yDist: number,
    verticalRadius: number,
    sweep = false
  ): this {
    const [x, y] = this._localPointer();
    return this.halfEllipseTo(
      [xDist + x, yDist + y],
      verticalRadius,
      sweep
    );
  }

  bezierCurveTo(end: Point2D, controlPoints: Point2D | Point2D[]): this {
    let cp: Point2D[];
    if (controlPoints.length === 2 && !Array.isArray(controlPoints[0])) {
      cp = [controlPoints as Point2D];
    } else {
      cp = controlPoints as Point2D[];
    }

    const inWorldPoints = cp.map((p) => this.plane.toWorldCoords(p));
    const endPoint = this.plane.toWorldCoords(end);

    try {
      this.pendingEdges.push(
        makeBezierCurve([this.pointer, ...inWorldPoints, endPoint])
      );
    } finally {
      inWorldPoints.forEach((point) => point.delete());
    }

    this._updatePointer(endPoint);
    return this;
  }

  quadraticBezierCurveTo(end: Point2D, controlPoint: Point2D): this {
    return this.bezierCurveTo(end, [controlPoint]);
  }

  cubicBezierCurveTo(
    end: Point2D,
    startControlPoint: Point2D,
    endControlPoint: Point2D
  ): this {
    return this.bezierCurveTo(end, [startControlPoint, endControlPoint]);
  }

  smoothSplineTo(end: Point2D, config?: SplineConfig): this {
    const r = ocScope();
    try {
      const { endTangent, startTangent, startFactor, endFactor } =
        defaultsSplineConfig(config);

      const endPoint = this.plane.toWorldCoords(end);
      const previousEdge = this.pendingEdges.length
        ? this.pendingEdges[this.pendingEdges.length - 1]
        : null;

      const defaultDistance = r(endPoint.sub(this.pointer)).Length * 0.25;

      let startPoleDirection: Point;
      if (startTangent) {
        startPoleDirection = r(this.plane.toWorldCoords(startTangent));
      } else if (!previousEdge) {
        startPoleDirection = r(this.plane.toWorldCoords([1, 0]));
      } else if (previousEdge.geomType === "BEZIER_CURVE") {
        const rawCurve = (
          r(previousEdge.curve).wrapped as CurveLike & {
            Bezier: () => Geom_BezierCurve;
          }
        )
          .Bezier();
        const previousPole = r(
          new Vector(r(r(rawCurve).Pole(rawCurve.NbPoles() - 1)))
        );

        startPoleDirection = r(this.pointer.sub(previousPole));
      } else {
        startPoleDirection = r(previousEdge.tangentAt(1));
      }

      const poleDistance = r(
        r(startPoleDirection.normalized()).multiply(
          startFactor * defaultDistance
        )
      );
      const startControl = r(this.pointer.add(poleDistance));

      let endPoleDirection: Point;
      if (endTangent === "symmetric") {
        endPoleDirection = r(startPoleDirection.multiply(-1));
      } else {
        endPoleDirection = r(this.plane.toWorldCoords(endTangent));
      }

      const endPoleDistance = r(
        r(endPoleDirection.normalized()).multiply(endFactor * defaultDistance)
      );
      const endControl = r(endPoint.sub(endPoleDistance));

      this.pendingEdges.push(
        makeBezierCurve([this.pointer, startControl, endControl, endPoint])
      );

      this._updatePointer(endPoint);
      return this;
    } finally {
      r.dispose();
    }
  }

  smoothSpline(
    xDist: number,
    yDist: number,
    splineConfig: SplineConfig = {}
  ): this {
    const [x, y] = this._localPointer();
    return this.smoothSplineTo(
      [xDist + x, yDist + y],
      splineConfig
    );
  }

  /** Consumes `wire`. */
  protected _mirrorWireOnStartEnd(wire: Wire): Wire {
    const r = ocScope();
    try {
      r(wire);
      const startToEndVector = r(this.pointer.sub(this.firstPoint)).normalize();
      const normal = r(startToEndVector.cross(this.plane.zDir));

      const mirroredWire = r(wire.clone().mirror(normal, this.pointer));

      return assembleWire([wire, mirroredWire]);
    } finally {
      r.dispose();
    }
  }

  protected buildWire(): Wire {
    if (!this.pendingEdges.length)
      throw new Error("No lines to convert into a wire");

    let wire = assembleWire(this.pendingEdges);

    if (this._mirrorWire) {
      wire = this._mirrorWireOnStartEnd(wire);
    }

    return wire;
  }

  protected _closeSketch(): void {
    if (!this.pointer.equals(this.firstPoint) && !this._mirrorWire) {
      const endpoint = this.plane.toLocalCoords(this.firstPoint);
      try {
        this.lineTo([endpoint.x, endpoint.y]);
      } finally {
        endpoint.delete();
      }
    }
  }

  /**
   * Builds the sketch. The sketcher is used up: it deletes what it owns, and
   * cannot draw any more.
   */
  done(): Sketch {
    const sketch = new Sketch(this.buildWire(), {
      defaultOrigin: this.plane.origin,
      defaultDirection: this.plane.zDir,
    });
    this.delete();
    return sketch;
  }

  close(): Sketch {
    this._closeSketch();
    return this.done();
  }

  closeWithMirror(): Sketch {
    this._mirrorWire = true;
    return this.close();
  }
}

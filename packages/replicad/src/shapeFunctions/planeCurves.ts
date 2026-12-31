import type { TopoDS_Shape } from "replicad-opencascadejs";

import { getOC } from "../oclib.js";
import { iterTopo } from "./topology.js";

/**
 * Stores, on each edge of a planar face, its curve in that plane.
 *
 * A boolean that may write to its input does this itself; one that may not
 * leaves every later algorithm to compute these curves on each access, which
 * makes a fillet on a plate with 100 holes five times slower. An edge shared
 * with the input gets the curve too: it is the value OpenCascade would compute.
 */
export const storeCurvesOnPlanes = <Result extends TopoDS_Shape>(
  shape: Result
): Result => {
  const oc = getOC();
  for (const face of iterTopo(shape, "face")) {
    for (const edge of iterTopo(face, "edge")) {
      oc.BRepLib.BuildPCurveForEdgeOnPlane(edge, face);
      edge.delete();
    }
    face.delete();
  }
  return shape;
};

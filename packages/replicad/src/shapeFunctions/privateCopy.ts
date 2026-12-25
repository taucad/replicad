import type { TopoDS_Shape } from "replicad-opencascadejs";

import { HASH_CODE_MAX } from "../constants.js";
import { getOC } from "../oclib.js";
import { ocScope } from "../register.js";
import { iterTopo, type TopologyMap } from "./topology.js";

type CopiedKind = "edge" | "face";

/** A shape that shares nothing with its original, and the way back to it. */
export interface PrivateCopy {
  readonly shape: TopoDS_Shape;
  /**
   * The copy of an edge or a face of the original. A sub shape that is not part
   * of the original is returned as it is. The copy keeps ownership.
   */
  counterpart<Kind extends CopiedKind>(
    kind: Kind,
    subShape: TopologyMap[Kind]
  ): TopologyMap[Kind];
  delete(): void;
}

/** The `ReplicadBinaryBrep` binding of Tau's native OpenCascade build. */
interface BinaryBrepApi {
  Write(
    shape: TopoDS_Shape,
    withTriangles: boolean,
    withNormals: boolean
  ): { delete(): void };
  Read(data: { delete(): void }): TopoDS_Shape;
}

const roundTrip = (shape: TopoDS_Shape): TopoDS_Shape => {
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
 * Copies a shape for an OpenCascade algorithm that writes to its input.
 *
 * `clone()`, and every result that kept a face of its input, share the
 * underlying `TShape`. Fillets, chamfers, thick solids and features raise the
 * tolerances of the shape they are given in place and have no option against
 * it, so they would change every other shape that shares a part of it, and
 * with it the result of later operations on those shapes.
 *
 * The copy goes through OpenCascade's own BRep format, which keeps every
 * number, curve and flag, so an operation gives the same result on it.
 */
export const makePrivateCopy = (original: TopoDS_Shape): PrivateCopy => {
  const oc = getOC();
  const r = ocScope();
  type Pair = [original: TopoDS_Shape, copy: TopoDS_Shape];
  const pairs: Partial<Record<CopiedKind, Map<number, Pair[]>>> = {};

  const pairsOf = (kind: CopiedKind): Map<number, Pair[]> => {
    const known = pairs[kind];
    if (known) return known;

    const byHash = new Map<number, Pair[]>();
    // The format keeps the order of sub shapes and what they share.
    const copies = iterTopo(shape, kind);
    try {
      for (const item of iterTopo(original, kind)) {
        r(item);
        const { value, done } = copies.next();
        if (done) throw new Error(`The copy of a shape lost one ${kind}`);
        const pair: Pair = [item, r(value)];
        const hash = oc.ReplicadShapeHasher.HashCode(item, HASH_CODE_MAX);
        const bucket = byHash.get(hash);
        if (bucket) bucket.push(pair);
        else byHash.set(hash, [pair]);
      }
    } finally {
      copies.return?.();
    }
    pairs[kind] = byHash;
    return byHash;
  };

  const shape = r(roundTrip(original));
  return {
    shape,
    counterpart: (kind, subShape) => {
      const hash = oc.ReplicadShapeHasher.HashCode(subShape, HASH_CODE_MAX);
      const pair = pairsOf(kind)
        .get(hash)
        ?.find(([item]) => item.IsSame(subShape));
      return (pair ? pair[1] : subShape) as typeof subShape;
    },
    delete: () => r.dispose(),
  };
};

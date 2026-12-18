import { getOC } from "../oclib.js";
import { unwrapShape, type ShapeInput } from "./shapeInput.js";

/**
 * BRep face tables: a shape's exact surfaces, trims, edges and face hierarchy
 * as one binary buffer, for renderers that draw BRep faces without a mesh.
 *
 * The native extractor (`ReplicadFaceTableExtractor`, in
 * `replicad-opencascadejs`) writes every per-part section in one call. Two
 * buffer versions exist:
 *
 * - `TFN2` (face table version 1, `tau.face-table/1`): the version 1 record
 *   layouts with their 64-bit shadows, the neutral part input a table
 *   writer takes. {@link extractFaceTableV1Part} and
 *   {@link decodeFaceTableV1Part} read it. This module writes no version 1
 *   container: a table writer (Tau's `@taucad/brep-table-core`) does.
 * - `TFN1` (version 0, built by `replicad-opencascadejs` 1.2.1-taulabs.2 and
 *   earlier): {@link extractFaceTablePart} reads it and
 *   {@link encodeFaceTable} assembles the `TFT0` table (prefix, JSON header,
 *   sections; Appendix A of Tau's BRep field-rendering blueprint as amended
 *   by its S2 and S6 spikes).
 *
 * Builds of `replicad-opencascadejs` without the extractor still load: check
 * {@link hasFaceTableExtractor}, then {@link nativeFaceTableVersion}.
 */

export interface FaceTableOptions {
  /** Linear deflection of the edge polylines, in mm. */
  tolerance?: number;
  /** Angular deflection of the edge polylines, in radians. */
  angularTolerance?: number;
  /** Written into each face record as its colour (palette) index. */
  partIndex?: number;
}

/** Per-part sections of a face table, in table order. */
export const FACE_TABLE_PART_SECTIONS = [
  "faces",
  "surfaces",
  "loops",
  "edges",
  "nodes",
  "faceRefs",
  "faceBoxes",
] as const;

export type FaceTablePartSection = (typeof FACE_TABLE_PART_SECTIONS)[number];

export interface FaceTablePart {
  /** Section bytes (little-endian 32-bit words), copied out of the heap. */
  sections: Record<FaceTablePartSection, Uint8Array>;
  /** Replicad shape hash per face ordinal: the mesh's `faceGroups[].faceId`. */
  faceIds: Int32Array;
  /** Replicad shape hash per edge ordinal: the mesh's `edgeGroups[].edgeId`. */
  edgeIds: Int32Array;
  faceCount: number;
  edgeCount: number;
  nodeCount: number;
  /** Bounds of the part (min xyz, max xyz), from the hierarchy root. */
  bounds: [number, number, number, number, number, number];
  /** Largest trim-curve approximation error, in parameter units. */
  maxTrimError: number;
  /** Largest error of a fitted (non-exact) surface record, in mm. */
  maxSurfaceFitError: number;
  stats: {
    bezierPatches: number;
    approximatedCurves: number;
    fittedSurfaces: number;
    skippedInternalEdges: number;
    skippedSlitEdges: number;
    skippedWires: number;
    unorderedLoops: number;
  };
  /** One line per face or edge the extractor could not write exactly. */
  diagnostics: string[];
}

interface NativeFaceTableData {
  getBytesPtr(): number;
  getBytesSize(): number;
  delete(): void;
}

interface NativeFaceTableExtractor {
  extract(
    shape: unknown,
    linearTolerance: number,
    angularTolerance: number,
    partIndex: number
  ): NativeFaceTableData;
}

const nativeExtractor = (): NativeFaceTableExtractor | undefined =>
  (
    getOC() as unknown as {
      ReplicadFaceTableExtractor?: NativeFaceTableExtractor;
    }
  ).ReplicadFaceTableExtractor;

/**
 * Whether the loaded OpenCascade build has the native face-table extractor.
 *
 * @category Shape Export
 */
export function hasFaceTableExtractor(): boolean {
  return typeof nativeExtractor()?.extract === "function";
}

const NATIVE_MAGIC = 0x314e4654; // 'TFN1'
const NATIVE_V1_MAGIC = 0x324e4654; // 'TFN2'

const callExtractor = <T>(
  shapeInput: ShapeInput,
  tolerance: number,
  angularTolerance: number,
  index: number,
  decode: (bytes: Uint8Array) => T
): T => {
  const extractor = nativeExtractor();
  if (!extractor)
    throw new Error(
      "This replicad-opencascadejs build has no ReplicadFaceTableExtractor"
    );
  const oc = getOC();
  const raw = extractor.extract(
    unwrapShape(shapeInput),
    tolerance,
    angularTolerance,
    index
  );
  try {
    // Fresh view after extract(), which may have grown the memory. A copy, so
    // a later memory.grow() cannot detach it.
    const start = raw.getBytesPtr() >>> 0;
    const bytes = new Uint8Array(oc.wasmMemory.buffer).slice(
      start,
      start + raw.getBytesSize()
    );
    return decode(bytes);
  } finally {
    raw.delete();
  }
};

/**
 * The face table version the native part buffer `bytes` carries: 0 for
 * `TFN1`, 1 for `TFN2`, undefined for anything else.
 *
 * @category Shape Export
 */
export function nativeFaceTableVersion(bytes: Uint8Array): 0 | 1 | undefined {
  if (bytes.byteLength < 4) return undefined;
  const magic = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength
  ).getUint32(0, true);
  return magic === NATIVE_MAGIC ? 0 : magic === NATIVE_V1_MAGIC ? 1 : undefined;
}
const NATIVE_HEADER_BYTES = 256;
const NATIVE_MAX_SECTIONS = 10; // the directory runs from byte 16 to the counts at byte 96
const FACE_RECORD_BYTES = 16 * 4;
const FACE_BOX_BYTES = 6 * 4;
/** Word of a face record that holds its palette (colour) index. */
const FACE_PALETTE_WORD = 6;

/** Decodes the native extractor's buffer (header described in face-table-extractor.cpp). */
export function decodeNativeFaceTablePart(bytes: Uint8Array): FaceTablePart {
  if (bytes.byteLength < NATIVE_HEADER_BYTES)
    throw new Error("Truncated native face-table part buffer");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) === NATIVE_V1_MAGIC)
    throw new Error(
      "A face table version 1 part buffer (TFN2): read it with decodeFaceTableV1Part"
    );
  if (view.getUint32(0, true) !== NATIVE_MAGIC)
    throw new Error("Not a native face-table part buffer");
  if (view.getUint32(4, true) !== 1)
    throw new Error("Unsupported native face-table part version");
  const sectionCount = view.getUint32(12, true);
  if (sectionCount > NATIVE_MAX_SECTIONS)
    throw new Error("Native face-table part declares too many sections");
  // Every section is checked against the buffer before it is read, and copied
  // into a fresh array so it neither aliases the input (a Node Buffer's slice is
  // a view) nor sits at an offset an Int32Array view cannot start at.
  const section = (index: number): Uint8Array => {
    if (index >= sectionCount) return new Uint8Array(0);
    const offset = view.getUint32(16 + index * 8, true);
    const length = view.getUint32(20 + index * 8, true);
    if (offset % 4 !== 0 || length % 4 !== 0)
      throw new Error(`Native face-table section ${index} is not 4-byte aligned`);
    if (offset + length > bytes.byteLength)
      throw new Error(`Native face-table section ${index} runs past the buffer`);
    const copy = new Uint8Array(length);
    copy.set(bytes.subarray(offset, offset + length));
    return copy;
  };
  const real = (index: number): number =>
    view.getFloat64(128 + index * 8, true);

  const sections = {} as Record<FaceTablePartSection, Uint8Array>;
  FACE_TABLE_PART_SECTIONS.forEach((name, index) => {
    sections[name] = section(index);
  });
  const ids = (bytesOfIds: Uint8Array): Int32Array =>
    new Int32Array(
      bytesOfIds.buffer,
      bytesOfIds.byteOffset,
      bytesOfIds.byteLength / 4
    );
  const diagnostics = new TextDecoder()
    .decode(section(9))
    .replace(/\0+$/, "")
    .split("\n")
    .filter((line) => line.length > 0);

  const faceCount = view.getUint32(96, true);
  if (sections.faces.byteLength !== faceCount * FACE_RECORD_BYTES)
    throw new Error("Native face-table faces section does not match its face count");
  if (sections.faceBoxes.byteLength !== faceCount * FACE_BOX_BYTES)
    throw new Error("Native face-table face boxes do not match its face count");

  return {
    sections,
    faceIds: ids(section(7)),
    edgeIds: ids(section(8)),
    faceCount,
    edgeCount: view.getUint32(100, true),
    nodeCount: view.getUint32(104, true),
    bounds: [real(0), real(1), real(2), real(3), real(4), real(5)],
    maxTrimError: real(6),
    maxSurfaceFitError: real(7),
    stats: {
      bezierPatches: view.getUint32(108, true),
      approximatedCurves: view.getUint32(112, true),
      fittedSurfaces: view.getUint32(116, true),
      skippedInternalEdges: real(8),
      skippedSlitEdges: real(9),
      skippedWires: real(10),
      unorderedLoops: real(11),
    },
    diagnostics,
  };
}

/**
 * Extracts one part of a face table from a shape, in one WASM call.
 *
 * Face and edge ordinals follow the native mesh extractors, so
 * `faceIds[i]` is `mesh(shape).faceGroups[i].faceId` and `edgeIds[i]` is
 * `meshEdges(shape).edgeGroups[i].edgeId` when every face meshes.
 *
 * @category Shape Export
 */
export function extractFaceTablePart(
  shapeInput: ShapeInput,
  { tolerance = 1e-3, angularTolerance = 0.1, partIndex = 0 }: FaceTableOptions = {}
): FaceTablePart {
  return callExtractor(
    shapeInput,
    tolerance,
    angularTolerance,
    partIndex,
    decodeNativeFaceTablePart
  );
}

/** Version 1 sections of one part, in the record layouts of `tau.face-table/1`. */
export interface FaceTableV1Sections {
  /** 16 `u32` words a face (kind, surface offset, first loop, loop count, flags, ordinal, material, `f32` box, reserved). */
  faces: Uint32Array;
  /** Surface records (`f32` values, `u32` counts), kinds 0 to 4 and 7. */
  surfaces: Uint32Array;
  /** 4 words a loop: first curve, curve count, flags (bit 0 outer), reserved. */
  loops: Uint32Array;
  /** 8 words a curve: header (type, degree << 8, flags << 16), then the type's words. */
  curves: Uint32Array;
  /** Homogeneous trim poles `(u·w, v·w, w)`. */
  trimPoles: Float32Array;
  /** 4 words an edge: face A, face B (`0xFFFFFFFF` for none), first point, point count. */
  edges: Uint32Array;
  /** Edge polyline points, 3 a point, part space. */
  edgePoints: Float32Array;
  /** The kernel's box of each face (derived; a table writer recomputes it). */
  faceBoxes: Float32Array;
  /** Each loop's parameter box (derived; a table writer recomputes it). */
  loopBoxes: Float32Array;
}

/** 64-bit shadows: the `f64` value of every float word, `NaN` at `u32` words. */
export interface FaceTableV1Shadows {
  faces: Float64Array;
  surfaces: Float64Array;
  curves: Float64Array;
  trimPoles: Float64Array;
}

/**
 * One part of a face table version 1 as the native extractor wrote it
 * (`TFN2`): the neutral part input a table writer takes, without the names,
 * component ids and materials the host adds. Face frames are as the kernel
 * gives them; the writer normalises left-handed ones (`leftHandedFrames`).
 */
export interface FaceTableV1Part {
  sections: FaceTableV1Sections;
  shadows: FaceTableV1Shadows;
  /** Replicad shape hash per face ordinal: the mesh's `faceGroups[].faceId`. */
  faceIds: Int32Array;
  /** Replicad shape hash per edge ordinal: the mesh's `edgeGroups[].edgeId`. */
  edgeIds: Int32Array;
  /** The kernel's answer: every shell closed and every face in a shell. */
  closed: boolean;
  /** The material index written in every face record. */
  material: number;
  counts: {
    faces: number;
    loops: number;
    curves: number;
    trimPoles: number;
    surfaceWords: number;
    edges: number;
    edgePoints: number;
  };
  /** Bounds of the part (min xyz, max xyz): the union of the face boxes. */
  bounds: [number, number, number, number, number, number];
  /** Largest errors, in mm, of a fitted surface and of an approximated trim; 0 when none. */
  tolerance: { surfaceFit: number; trimApproximation: number };
  stats: {
    bezierPatches: number;
    approximatedCurves: number;
    fittedSurfaces: number;
    leftHandedFrames: number;
    exactRevolutions: number;
    exactExtrusions: number;
    skippedInternalEdges: number;
    skippedSlitEdges: number;
    skippedWires: number;
    unorderedLoops: number;
    untrimmedLoopsDropped: number;
  };
  /** One line per face or edge the extractor could not write exactly. */
  diagnostics: string[];
}

const V1_SECTION_COUNT = 16;

/**
 * Decodes a face table version 1 part buffer (`TFN2`; header described in
 * `face-table-extractor.cpp`). Every section is copied into its own aligned
 * typed array.
 *
 * @category Shape Export
 */
export function decodeFaceTableV1Part(bytes: Uint8Array): FaceTableV1Part {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 384 || view.getUint32(0, true) !== NATIVE_V1_MAGIC)
    throw new Error("Not a face table version 1 part buffer (TFN2)");
  if (view.getUint32(4, true) !== 2)
    throw new Error("Unsupported face table version 1 part buffer version");
  if (view.getUint32(12, true) !== V1_SECTION_COUNT)
    throw new Error("Unexpected section count in a TFN2 part buffer");
  const word = (index: number): number => view.getUint32(index * 4, true);
  const real = (index: number): number =>
    view.getFloat64(256 + index * 8, true);
  const section = (index: number): ArrayBuffer => {
    const offset = word(4 + index * 2);
    const length = word(5 + index * 2);
    if (offset + length > bytes.byteLength)
      throw new Error(`TFN2 section ${index} out of range`);
    // A fresh, aligned copy: typed arrays of every element size can view it.
    const copy = new Uint8Array(length);
    copy.set(bytes.subarray(offset, offset + length));
    return copy.buffer;
  };
  const diagnostics = new TextDecoder()
    .decode(new Uint8Array(section(15)))
    .split("\n")
    .filter((line) => line.length > 0);
  return {
    sections: {
      faces: new Uint32Array(section(0)),
      surfaces: new Uint32Array(section(1)),
      loops: new Uint32Array(section(2)),
      curves: new Uint32Array(section(3)),
      trimPoles: new Float32Array(section(4)),
      edges: new Uint32Array(section(5)),
      edgePoints: new Float32Array(section(6)),
      faceBoxes: new Float32Array(section(7)),
      loopBoxes: new Float32Array(section(8)),
    },
    faceIds: new Int32Array(section(9)),
    edgeIds: new Int32Array(section(10)),
    shadows: {
      surfaces: new Float64Array(section(11)),
      curves: new Float64Array(section(12)),
      trimPoles: new Float64Array(section(13)),
      faces: new Float64Array(section(14)),
    },
    closed: (word(43) & 1) === 1,
    material: word(51),
    counts: {
      faces: word(36),
      loops: word(37),
      curves: word(38),
      trimPoles: word(39),
      surfaceWords: word(40),
      edges: word(41),
      edgePoints: word(42),
    },
    bounds: [real(0), real(1), real(2), real(3), real(4), real(5)],
    tolerance: { surfaceFit: real(7), trimApproximation: real(6) },
    stats: {
      bezierPatches: word(44),
      approximatedCurves: word(45),
      fittedSurfaces: word(46),
      leftHandedFrames: word(48),
      exactRevolutions: word(49),
      exactExtrusions: word(50),
      skippedInternalEdges: real(8),
      skippedSlitEdges: real(9),
      skippedWires: real(10),
      unorderedLoops: real(11),
      untrimmedLoopsDropped: real(12),
    },
    diagnostics,
  };
}

/**
 * Extracts one part of a face table version 1 from a shape, in one WASM call:
 * the version 1 sections and their 64-bit shadows, for a table writer.
 * Needs a `replicad-opencascadejs` build whose extractor writes `TFN2`
 * (1.2.1-taulabs.3 or later on its native-extensions line).
 *
 * Face and edge ordinals follow the native mesh extractors, so
 * `faceIds[i]` is `mesh(shape).faceGroups[i].faceId` and `edgeIds[i]` is
 * `meshEdges(shape).edgeGroups[i].edgeId` when every face meshes.
 *
 * @category Shape Export
 */
export function extractFaceTableV1Part(
  shapeInput: ShapeInput,
  {
    tolerance = 1e-3,
    angularTolerance = 0.1,
    material = 0,
  }: Omit<FaceTableOptions, "partIndex"> & {
    /** Written into every face record as its material index. */
    material?: number;
  } = {}
): FaceTableV1Part {
  return callExtractor(
    shapeInput,
    tolerance,
    angularTolerance,
    material,
    (bytes) => {
      if (nativeFaceTableVersion(bytes) !== 1)
        throw new Error(
          "This replicad-opencascadejs build writes face table version 0 (TFN1); use extractFaceTablePart"
        );
      return decodeFaceTableV1Part(bytes);
    }
  );
}

export interface FaceTableInputPart {
  name: string;
  /** Linear RGB of the part's palette entry. */
  colour?: [number, number, number];
  /** Roughness and metallic of the palette entry (defaults 0.5 and 0). */
  roughness?: number;
  metallic?: number;
  table: FaceTablePart;
}

export interface FaceTableInput {
  /** Free-form build description, stored in the header. */
  build?: Record<string, unknown>;
  /** Largest conversion error to declare; defaults to the parts' largest. */
  tolerance?: number;
  parts: FaceTableInputPart[];
}

/** Face table constants of the binary layout. */
export const FACE_TABLE_LAYOUT = {
  faceWords: 16,
  nodeWords: 8,
  kinds: {
    plane: 0,
    cylinder: 1,
    cone: 2,
    sphere: 3,
    torus: 4,
    extrusion: 5,
    revolution: 6,
    bezierSet: 7,
  },
  curves: { line: 0, arc: 1, bezier: 2 },
  faceFlags: { reversed: 1, closedU: 2, closedV: 4, untrimmed: 8 },
} as const;

const TABLE_MAGIC = 0x30544654; // 'TFT0'

type Box = [number, number, number, number, number, number];
interface HierarchyNode {
  min: number[];
  max: number[];
  skip: number;
  first: number;
  count: number;
}

// Median-split hierarchy, flattened depth-first with skip links (the same
// construction the native extractor uses for faces).
const buildHierarchy = (
  bounds: Box[],
  leafSize: number
): { nodes: HierarchyNode[]; refs: number[] } => {
  const refs = bounds.map((_, index) => index);
  const nodes: HierarchyNode[] = [];
  const build = (lo: number, hi: number): void => {
    const index = nodes.length;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = lo; i < hi; i += 1) {
      const box = bounds[refs[i]];
      for (let k = 0; k < 3; k += 1) {
        min[k] = Math.min(min[k], box[k]);
        max[k] = Math.max(max[k], box[k + 3]);
      }
    }
    const node: HierarchyNode = { min, max, skip: 0, first: 0, count: 0 };
    nodes.push(node);
    if (hi - lo <= leafSize) {
      node.first = lo;
      node.count = hi - lo;
      node.skip = index + 1;
      return;
    }
    const extent = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
    const axis =
      extent[0] >= extent[1] && extent[0] >= extent[2]
        ? 0
        : extent[1] >= extent[2]
          ? 1
          : 2;
    const centre = (r: number): number => bounds[r][axis] + bounds[r][axis + 3];
    const slice = refs.slice(lo, hi).sort((p, q) => centre(p) - centre(q));
    for (let i = lo; i < hi; i += 1) refs[i] = slice[i - lo];
    const mid = (lo + hi) >> 1;
    build(lo, mid);
    build(mid, hi);
    node.skip = nodes.length;
  };
  if (bounds.length > 0) build(0, bounds.length);
  return { nodes, refs };
};

const f32 = new Float32Array(1);
const f32Bits = new Uint32Array(f32.buffer);
const floatWord = (value: number): number => {
  f32[0] = value;
  return f32Bits[0];
};

const nodeWords = (nodes: HierarchyNode[]): number[] => {
  const words: number[] = [];
  for (const node of nodes) {
    words.push(
      floatWord(node.min[0]),
      floatWord(node.min[1]),
      floatWord(node.min[2]),
      node.skip >>> 0,
      floatWord(node.max[0]),
      floatWord(node.max[1]),
      floatWord(node.max[2]),
      node.count > 0 ? ((node.count << 24) | node.first) >>> 0 : 0
    );
  }
  return words;
};

// Each face selects the palette entry of the part it is assembled as, whatever
// index it was extracted with. The input part is left unchanged.
const withPaletteIndex = (faces: Uint8Array, partIndex: number): Uint8Array => {
  const copy = new Uint8Array(faces);
  const view = new DataView(copy.buffer);
  for (let offset = 0; offset < copy.byteLength; offset += FACE_RECORD_BYTES)
    view.setUint32(offset + FACE_PALETTE_WORD * 4, partIndex, true);
  return copy;
};

const wordBytes = (words: number[]): Uint8Array => {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  words.forEach((word, index) => view.setUint32(index * 4, word, true));
  return bytes;
};

/**
 * Assembles a `TFT0` face table from extracted parts: the prefix, the JSON
 * header, every part's sections, then the instance hierarchy (one identity
 * instance per part) and the palette.
 *
 * @category Shape Export
 */
export function encodeFaceTable({
  build = {},
  tolerance,
  parts,
}: FaceTableInput): Uint8Array {
  type Element = "u32" | "f32" | "mixed32";
  const elements: Record<FaceTablePartSection, Element> = {
    faces: "mixed32",
    surfaces: "mixed32",
    loops: "mixed32",
    edges: "mixed32",
    nodes: "mixed32",
    faceRefs: "u32",
    faceBoxes: "f32",
  };
  const sections: {
    info: { name: string; part: number; length: number; element: Element };
    bytes: Uint8Array;
  }[] = [];
  const palette: number[] = [];
  const partBounds: Box[] = [];

  if (parts.length === 0)
    throw new Error("encodeFaceTable needs at least one part");

  parts.forEach((part, partIndex) => {
    const colour = part.colour ?? [0.5, 0.5, 0.5];
    palette.push(
      floatWord(colour[0]),
      floatWord(colour[1]),
      floatWord(colour[2]),
      floatWord(part.roughness ?? 0.5),
      floatWord(part.metallic ?? 0)
    );
    partBounds.push(part.table.faceCount > 0 ? part.table.bounds : [0, 0, 0, 0, 0, 0]);
    for (const name of FACE_TABLE_PART_SECTIONS) {
      const bytes =
        name === "faces"
          ? withPaletteIndex(part.table.sections.faces, partIndex)
          : part.table.sections[name];
      sections.push({
        info: { name, part: partIndex, length: bytes.byteLength, element: elements[name] },
        bytes,
      });
    }
  });

  const top = buildHierarchy(partBounds, 1);
  const topBytes = wordBytes(nodeWords(top.nodes));
  const refBytes = wordBytes(top.refs);
  const paletteBytes = wordBytes(palette);
  sections.push(
    {
      info: { name: "instanceNodes", part: -1, length: topBytes.byteLength, element: "mixed32" },
      bytes: topBytes,
    },
    {
      info: { name: "instanceRefs", part: -1, length: refBytes.byteLength, element: "u32" },
      bytes: refBytes,
    },
    {
      info: { name: "palette", part: -1, length: paletteBytes.byteLength, element: "f32" },
      bytes: paletteBytes,
    }
  );

  let offset = 0;
  const sectionInfos = sections.map((section) => {
    const info = { ...section.info, offset };
    offset += section.info.length;
    return info;
  });

  const worldMin = [Infinity, Infinity, Infinity];
  const worldMax = [-Infinity, -Infinity, -Infinity];
  for (const box of partBounds) {
    for (let k = 0; k < 3; k += 1) {
      worldMin[k] = Math.min(worldMin[k], box[k]);
      worldMax[k] = Math.max(worldMax[k], box[k + 3]);
    }
  }
  const header = {
    version: 0,
    frame: { length: "mm", up: "+z" },
    build,
    bounds: [...worldMin, ...worldMax],
    tolerance:
      tolerance ??
      Math.max(
        0,
        ...parts.map((part) =>
          Math.max(part.table.maxSurfaceFitError, part.table.maxTrimError)
        )
      ),
    parts: parts.map((part, partIndex) => ({
      id: partIndex,
      name: part.name,
      bounds: partBounds[partIndex],
      color: partIndex,
      faceCount: part.table.faceCount,
      edgeCount: part.table.edgeCount,
      nodeCount: part.table.nodeCount,
      sections: Object.fromEntries(
        sectionInfos
          .filter((info) => info.part === partIndex)
          .map((info) => [info.name, { offset: info.offset, length: info.length }])
      ),
    })),
    instances: parts.map((_, partIndex) => ({
      part: partIndex,
      transform: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
    })),
    sections: sectionInfos,
    layout: FACE_TABLE_LAYOUT,
  };

  const encoder = new TextEncoder();
  let json = JSON.stringify(header);
  json += " ".repeat((4 - (encoder.encode(json).byteLength % 4)) % 4);
  const jsonBytes = encoder.encode(json);
  const bodyOffset = 16 + jsonBytes.byteLength;
  const bytes = new Uint8Array(bodyOffset + offset);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, TABLE_MAGIC, true);
  view.setUint32(4, 0, true);
  view.setUint32(8, jsonBytes.byteLength, true);
  view.setUint32(12, bodyOffset, true);
  bytes.set(jsonBytes, 16);
  sections.forEach((section, index) =>
    bytes.set(section.bytes, bodyOffset + sectionInfos[index].offset)
  );
  return bytes;
}

/**
 * The face table of one shape as `TFT0` bytes: {@link extractFaceTablePart}
 * then {@link encodeFaceTable} with a single part.
 *
 * @category Shape Export
 */
export function faceTable(
  shapeInput: ShapeInput,
  {
    name = "shape",
    colour,
    build,
    ...options
  }: FaceTableOptions & {
    name?: string;
    colour?: [number, number, number];
    build?: Record<string, unknown>;
  } = {}
): Uint8Array {
  const table = extractFaceTablePart(shapeInput, { ...options, partIndex: 0 });
  return encodeFaceTable({ build, parts: [{ name, colour, table }] });
}

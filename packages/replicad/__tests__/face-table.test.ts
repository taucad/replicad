import { describe, expect, test } from "vitest";
import { drawCircle, drawRoundedRectangle, makeBaseBox } from "../src/index";
import {
  decodeFaceTableV1Part,
  decodeNativeFaceTablePart,
  extractFaceTableV1Part,
  nativeFaceTableVersion,
  encodeFaceTable,
  extractFaceTablePart,
  FACE_TABLE_LAYOUT,
  faceTable,
  hasFaceTableExtractor,
  mesh,
  meshEdges,
  type FaceTablePart,
} from "../src/shapeFunctions/index";

const words = (bytes: Uint8Array): DataView =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const readHeader = (table: Uint8Array) => {
  const view = words(table);
  const headerLength = view.getUint32(8, true);
  return {
    magic: view.getUint32(0, true),
    version: view.getUint32(4, true),
    headerLength,
    bodyOffset: view.getUint32(12, true),
    json: JSON.parse(
      new TextDecoder().decode(table.subarray(16, 16 + headerLength))
    ),
  };
};

// A one-face part assembled by hand, so the encoder is tested on every build,
// including those without the native extractor.
const syntheticPart = (): FaceTablePart => {
  const u32 = (values: number[]) => new Uint8Array(new Uint32Array(values).buffer);
  const f32 = (values: number[]) => new Uint8Array(new Float32Array(values).buffer);
  return {
    sections: {
      faces: u32(new Array(16).fill(0)),
      surfaces: f32([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]),
      loops: new Uint8Array(0),
      edges: new Uint8Array(0),
      nodes: u32([0, 0, 0, 1, 0, 0, 0, (1 << 24) | 0]),
      faceRefs: u32([0]),
      faceBoxes: f32([0, 0, 0, 1, 1, 0]),
    },
    faceIds: new Int32Array([7]),
    edgeIds: new Int32Array(0),
    faceCount: 1,
    edgeCount: 0,
    nodeCount: 1,
    bounds: [0, 0, 0, 1, 1, 0],
    maxTrimError: 0,
    maxSurfaceFitError: 0,
    stats: {
      bezierPatches: 0,
      approximatedCurves: 0,
      fittedSurfaces: 0,
      skippedInternalEdges: 0,
      skippedSlitEdges: 0,
      skippedWires: 0,
      unorderedLoops: 0,
    },
    diagnostics: [],
  };
};

test("encodeFaceTable writes the TFT0 prefix, header and section directory", () => {
  const part = syntheticPart();
  const table = encodeFaceTable({
    build: { test: true },
    parts: [{ name: "a", colour: [1, 0, 0], table: part }],
  });
  const header = readHeader(table);
  expect(header.magic).toBe(0x30544654);
  expect(header.version).toBe(0);
  expect(header.headerLength % 4).toBe(0);
  expect(header.bodyOffset).toBe(16 + header.headerLength);
  expect(header.json.layout).toEqual(FACE_TABLE_LAYOUT);
  expect(header.json.sections.map((s: { name: string }) => s.name)).toEqual([
    "faces",
    "surfaces",
    "loops",
    "edges",
    "nodes",
    "faceRefs",
    "faceBoxes",
    "instanceNodes",
    "instanceRefs",
    "palette",
  ]);
  const last = header.json.sections[header.json.sections.length - 1];
  expect(table.byteLength).toBe(header.bodyOffset + last.offset + last.length);
  const faceBoxes = header.json.parts[0].sections.faceBoxes;
  expect(
    Array.from(
      new Float32Array(
        table.slice(
          header.bodyOffset + faceBoxes.offset,
          header.bodyOffset + faceBoxes.offset + faceBoxes.length
        ).buffer
      )
    )
  ).toEqual([0, 0, 0, 1, 1, 0]);
});

test("decodeNativeFaceTablePart rejects foreign buffers", () => {
  expect(() => decodeNativeFaceTablePart(new Uint8Array(256))).toThrow(
    /native face-table/
  );
});

// The published WASM may predate the native extractor: those tests skip
// themselves at run time (OpenCascade is loaded in beforeAll, after collection).
// A minimal TFN1 buffer: 256-byte header, one face section and one face-box
// section, with the counts the caller chooses.
const nativeBuffer = ({
  faceCount = 1,
  faceBytes = 64,
  boxBytes = 24,
  declaredFaceBytes = faceBytes,
}: {
  faceCount?: number;
  faceBytes?: number;
  boxBytes?: number;
  declaredFaceBytes?: number;
} = {}): Uint8Array => {
  const bytes = new Uint8Array(256 + faceBytes + boxBytes);
  const view = words(bytes);
  view.setUint32(0, 0x314e4654, true);
  view.setUint32(4, 1, true);
  view.setUint32(12, 7, true);
  view.setUint32(16, 256, true); // faces
  view.setUint32(20, declaredFaceBytes, true);
  for (let index = 1; index < 7; index += 1) {
    const isBoxes = index === 6;
    view.setUint32(16 + index * 8, isBoxes ? 256 + faceBytes : 256 + faceBytes + boxBytes, true);
    view.setUint32(20 + index * 8, isBoxes ? boxBytes : 0, true);
  }
  view.setUint32(96, faceCount, true);
  return bytes;
};

test("decodeNativeFaceTablePart rejects truncated and inconsistent buffers", () => {
  expect(() => decodeNativeFaceTablePart(new Uint8Array(64))).toThrow(/Truncated/);
  const truncated = nativeBuffer({ faceBytes: 0, boxBytes: 24, declaredFaceBytes: 64 });
  expect(() => decodeNativeFaceTablePart(truncated)).toThrow(/runs past|does not match/);
  expect(() => decodeNativeFaceTablePart(nativeBuffer({ faceCount: 2 }))).toThrow(
    /does not match its face count/
  );
  expect(decodeNativeFaceTablePart(nativeBuffer()).faceCount).toBe(1);
});

test("decodeNativeFaceTablePart copies sections out of the input", () => {
  const backing = new Uint8Array(1 + nativeBuffer().byteLength);
  backing.set(nativeBuffer(), 1);
  const input = backing.subarray(1); // an odd byte offset, as a Node Buffer can have
  const part = decodeNativeFaceTablePart(input);
  input[256] = 0xff;
  expect(part.sections.faces[0]).toBe(0);
  expect(part.sections.faces.byteOffset).toBe(0);
});

test("encodeFaceTable binds each part's faces to that part's palette entry", () => {
  const first = syntheticPart();
  const second = syntheticPart();
  const table = encodeFaceTable({
    parts: [
      { name: "red", colour: [1, 0, 0], table: first },
      { name: "blue", colour: [0, 0, 1], table: second },
    ],
  });
  const header = readHeader(table);
  const faces = header.json.sections.filter(
    (section: { name: string }) => section.name === "faces"
  );
  const view = words(table);
  expect(
    faces.map((section: { offset: number }) =>
      view.getUint32(header.bodyOffset + section.offset + 6 * 4, true)
    )
  ).toEqual([0, 1]);
  // The input parts keep the index they were extracted with.
  expect(words(second.sections.faces).getUint32(6 * 4, true)).toBe(0);
});

test("encodeFaceTable refuses an empty assembly", () => {
  expect(() => encodeFaceTable({ parts: [] })).toThrow(/at least one part/);
});

describe("native face-table extractor", () => {
  const faceRecord = (part: FaceTablePart, index: number) => {
    const view = words(part.sections.faces);
    const at = (k: number) => view.getUint32((index * 16 + k) * 4, true);
    return { kind: at(0), surfaceOffset: at(1), loopOffset: at(2), loopCount: at(3), ordinal: at(5) };
  };

  test("a box: six planes, one closed loop of four lines each, mesh ids", (context) => {
    if (!hasFaceTableExtractor()) context.skip();
    const shape = makeBaseBox(10, 20, 30);
    const part = extractFaceTablePart(shape, { tolerance: 0.1, angularTolerance: 0.5 });

    expect(part.faceCount).toBe(6);
    expect(part.edgeCount).toBe(12);
    expect(part.diagnostics).toEqual([]);
    expect(Array.from(part.faceIds)).toEqual(
      mesh(shape).faceGroups.map(({ faceId }) => faceId)
    );
    expect(Array.from(part.edgeIds)).toEqual(
      meshEdges(shape).edgeGroups.map(({ edgeId }) => edgeId)
    );
    expect(part.bounds[0]).toBeLessThanOrEqual(-5);
    expect(part.bounds[5]).toBeGreaterThanOrEqual(30);

    const loops = words(part.sections.loops);
    for (let face = 0; face < 6; face++) {
      const record = faceRecord(part, face);
      expect(record.kind).toBe(FACE_TABLE_LAYOUT.kinds.plane);
      expect(record.ordinal).toBe(face);
      expect(record.loopCount).toBe(1);
      let at = record.loopOffset;
      expect(loops.getUint32(at * 4, true)).toBe(4); // curve count
      expect(loops.getUint32((at + 1) * 4, true)).toBe(1); // outer
      at += 2;
      const ends: number[][] = [];
      for (let curve = 0; curve < 4; curve++) {
        expect(loops.getUint32(at * 4, true)).toBe(FACE_TABLE_LAYOUT.curves.line);
        const f = (k: number) => loops.getFloat32((at + 1 + k) * 4, true);
        ends.push([f(0), f(1), f(2), f(3)]);
        at += 5;
      }
      // Connected order: each line starts where the previous one ends.
      for (let curve = 0; curve < 4; curve++) {
        const next = ends[(curve + 1) % 4];
        expect(next[0]).toBeCloseTo(ends[curve][2], 5);
        expect(next[1]).toBeCloseTo(ends[curve][3], 5);
      }
    }
    shape.delete();
  });

  test("a holed plate: cylinders and an inner loop, assembled into a table", (context) => {
    if (!hasFaceTableExtractor()) context.skip();
    const shape = drawRoundedRectangle(40, 30, 3)
      .cut(drawCircle(5))
      .sketchOnPlane()
      .extrude(4);
    const part = extractFaceTablePart(shape);
    const kinds = Array.from({ length: part.faceCount }, (_, i) => faceRecord(part, i).kind);
    expect(kinds).toContain(FACE_TABLE_LAYOUT.kinds.cylinder);
    expect(kinds).toContain(FACE_TABLE_LAYOUT.kinds.plane);
    const loopCounts = Array.from({ length: part.faceCount }, (_, i) => faceRecord(part, i).loopCount);
    expect(Math.max(...loopCounts)).toBe(2);
    expect(part.sections.faceBoxes.byteLength).toBe(part.faceCount * 24);

    const table = faceTable(shape, { name: "plate" });
    const header = readHeader(table);
    expect(header.json.parts[0].faceCount).toBe(part.faceCount);
    expect(header.json.parts[0].name).toBe("plate");
    // Deterministic: a second extraction gives the same bytes.
    expect(faceTable(shape, { name: "plate" })).toEqual(table);
    shape.delete();
  });
});

// A TFN2 buffer assembled by hand (layout in face-table-extractor.cpp on the
// opencascadejs native-extensions line): one plane face with one loop of one
// line, so the decoder is tested on every build.
const syntheticV1Buffer = (): Uint8Array => {
  const u32 = (values: number[]) => new Uint8Array(new Uint32Array(values).buffer);
  const f32 = (values: number[]) => new Uint8Array(new Float32Array(values).buffer);
  const f64 = (values: number[]) => new Uint8Array(new Float64Array(values).buffer);
  const face = [0, 0, 0, 1, 0, 0, 7, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const faceFloats = new Float32Array(new Uint32Array(face).buffer);
  faceFloats.set([0, 10, 0, 5], 7);
  const faceWords = Array.from(new Uint32Array(faceFloats.buffer));
  const sections = [
    u32(faceWords),
    f32([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]),
    u32([0, 1, 1, 0]),
    u32([0, ...Array.from(new Uint32Array(new Float32Array([0, 0, 10, 0]).buffer)), 0, 0, 0]),
    f32([]),
    u32([0, 0xffffffff, 0, 2]),
    f32([0, 0, 0, 10, 0, 0]),
    f32([0, 0, 0, 10, 5, 0]),
    f32([0, 10, 0, 0]),
    new Uint8Array(new Int32Array([11]).buffer),
    new Uint8Array(new Int32Array([22]).buffer),
    f64([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]),
    f64([NaN, 0, 0, 10, 0, NaN, NaN, NaN]),
    f64([]),
    f64([NaN, NaN, NaN, NaN, NaN, NaN, NaN, 0, 10, 0, 5, NaN, NaN, NaN, NaN, NaN]),
    new TextEncoder().encode("face 3: no surface record\n"),
  ];
  const offsets: number[] = [];
  let total = 384;
  for (const section of sections) {
    offsets.push(total);
    total += Math.ceil(section.byteLength / 8) * 8;
  }
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  const head = [0x324e4654, 2, 384, 16];
  head.forEach((value, index) => view.setUint32(index * 4, value, true));
  sections.forEach((section, index) => {
    view.setUint32((4 + index * 2) * 4, offsets[index], true);
    view.setUint32((5 + index * 2) * 4, section.byteLength, true);
    bytes.set(section, offsets[index]);
  });
  [1, 1, 1, 0, 12, 1, 2, 1].forEach((value, index) =>
    view.setUint32((36 + index) * 4, value, true)
  );
  view.setUint32(48 * 4, 1, true);
  view.setUint32(51 * 4, 7, true);
  [0, 0, 0, 10, 5, 0, 0.25, 0.5].forEach((value, index) =>
    view.setFloat64(256 + index * 8, value, true)
  );
  return bytes;
};

describe("face table version 1 part buffers (TFN2)", () => {
  test("decodeFaceTableV1Part reads every section, shadow and count", () => {
    const bytes = syntheticV1Buffer();
    expect(nativeFaceTableVersion(bytes)).toBe(1);
    // Read from a view that does not start at its buffer's first byte.
    const padded = new Uint8Array(bytes.byteLength + 4);
    padded.set(bytes, 4);
    const part = decodeFaceTableV1Part(padded.subarray(4));
    expect(part.counts).toEqual({
      faces: 1,
      loops: 1,
      curves: 1,
      trimPoles: 0,
      surfaceWords: 12,
      edges: 1,
      edgePoints: 2,
    });
    expect(part.closed).toBe(true);
    expect(part.material).toBe(7);
    expect(part.sections.faces.length).toBe(16);
    expect(part.sections.faces[6]).toBe(7);
    expect(new Float32Array(part.sections.faces.buffer)[8]).toBe(10);
    expect(part.sections.loops).toEqual(new Uint32Array([0, 1, 1, 0]));
    expect(part.sections.curves.length).toBe(8);
    expect(part.sections.edges[1]).toBe(0xffffffff);
    expect(part.sections.edgePoints.length).toBe(6);
    expect(Array.from(part.sections.loopBoxes)).toEqual([0, 10, 0, 0]);
    expect(Array.from(part.faceIds)).toEqual([11]);
    expect(Array.from(part.edgeIds)).toEqual([22]);
    expect(part.shadows.faces[8]).toBe(10);
    expect(Number.isNaN(part.shadows.faces[0])).toBe(true);
    expect(part.shadows.curves[3]).toBe(10);
    expect(part.bounds).toEqual([0, 0, 0, 10, 5, 0]);
    expect(part.tolerance).toEqual({ surfaceFit: 0.5, trimApproximation: 0.25 });
    expect(part.stats.leftHandedFrames).toBe(1);
    expect(part.diagnostics).toEqual(["face 3: no surface record"]);
    // Sections are copies: changing the input changes nothing decoded.
    padded.fill(0);
    expect(part.sections.faces[6]).toBe(7);
  });

  test("the two buffer versions refuse each other's decoder", () => {
    const v1 = syntheticV1Buffer();
    expect(() => decodeNativeFaceTablePart(v1)).toThrow(/decodeFaceTableV1Part/);
    const v0 = new Uint8Array(256);
    new DataView(v0.buffer).setUint32(0, 0x314e4654, true);
    expect(nativeFaceTableVersion(v0)).toBe(0);
    expect(() => decodeFaceTableV1Part(v0)).toThrow(/TFN2/);
    expect(nativeFaceTableVersion(new Uint8Array(2))).toBeUndefined();
    const truncated = v1.slice(0, 400);
    expect(() => decodeFaceTableV1Part(truncated)).toThrow(/out of range/);
  });

  test("extractFaceTableV1Part names the version a build writes", (context) => {
    if (!hasFaceTableExtractor()) context.skip();
    const shape = makeBaseBox(10, 20, 30);
    let version: 0 | 1 | undefined;
    try {
      extractFaceTableV1Part(shape);
      version = 1;
    } catch (error) {
      expect(String(error)).toMatch(/version 0 \(TFN1\)/);
      version = 0;
    }
    if (version === 1) {
      const part = extractFaceTableV1Part(shape, { material: 2 });
      expect(part.counts.faces).toBe(6);
      expect(part.closed).toBe(true);
      expect(part.sections.faces[6]).toBe(2);
    }
    shape.delete();
  });
});

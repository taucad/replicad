import { describe, expect, test } from "vitest";
import { drawCircle, drawRoundedRectangle, makeBaseBox } from "../src/index";
import {
  decodeNativeFaceTablePart,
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

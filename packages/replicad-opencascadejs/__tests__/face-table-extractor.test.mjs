import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

import { createInstance as createSingle } from "../dist/init.single.js";
import initMulti from "../dist/replicad_multi.js";
import initSingle from "../dist/replicad_single.js";

const HASH_CODE_MAX = 2_147_483_647;
const TOLERANCE = 0.1;
const ANGULAR_TOLERANCE = 0.5;
const distDir = fileURLToPath(new URL("../dist/", import.meta.url));
const multiGluePath = join(distDir, "replicad_multi.js");

const runtimes = [
  {
    name: "single",
    wasmPath: join(distDir, "replicad_single.wasm"),
    initialize: (wasmPath) => initSingle({ locateFile: () => wasmPath }),
  },
  {
    name: "pthread",
    wasmPath: join(distDir, "replicad_multi.wasm"),
    initialize: (wasmPath) =>
      initMulti({
        locateFile: () => wasmPath,
        mainScriptUrlOrBlob: multiGluePath,
      }),
  },
];

// Reads the native part buffer (layout in wrappers/face-table-extractor.cpp).
const readPart = (oc, result) => {
  const start = result.getBytesPtr() >>> 0;
  const bytes = new Uint8Array(oc.wasmMemory.buffer).slice(
    start,
    start + result.getBytesSize()
  );
  const view = new DataView(bytes.buffer);
  const section = (index) => {
    const offset = view.getUint32(16 + index * 8, true);
    const length = view.getUint32(20 + index * 8, true);
    return new DataView(bytes.buffer, offset, length);
  };
  return {
    magic: view.getUint32(0, true),
    version: view.getUint32(4, true),
    faceCount: view.getUint32(96, true),
    edgeCount: view.getUint32(100, true),
    nodeCount: view.getUint32(104, true),
    failures: view.getUint32(120, true),
    bounds: Array.from({ length: 6 }, (_, k) =>
      view.getFloat64(128 + k * 8, true)
    ),
    faces: section(0),
    surfaces: section(1),
    loops: section(2),
    faceBoxes: section(6),
    faceIds: section(7),
    edgeIds: section(8),
  };
};

const int32s = (view) =>
  Array.from({ length: view.byteLength / 4 }, (_, i) =>
    view.getInt32(i * 4, true)
  );

for (const runtime of runtimes) {
  const variantTest = (name, callback) =>
    test(`${runtime.name}: ${name}`, async () => {
      expect(
        existsSync(runtime.wasmPath),
        `Missing ${runtime.wasmPath}; run pnpm build first`
      ).toBe(true);
      const oc = await runtime.initialize(runtime.wasmPath);
      // This package's own builds must carry the extractor.
      expect(typeof oc.ReplicadFaceTableExtractor?.extract).toBe("function");
      await callback(oc);
    });

  variantTest(
    "one call returns a box's table with mesh face and edge ids",
    async (oc) => {
      const box = new oc.BRepPrimAPI_MakeBox(10, 20, 30);
      const shape = box.Shape();
      const result = oc.ReplicadFaceTableExtractor.extract(
        shape,
        TOLERANCE,
        ANGULAR_TOLERANCE,
        3
      );
      const faceResult = oc.ReplicadMeshExtractor.extract(
        shape,
        TOLERANCE,
        ANGULAR_TOLERANCE,
        true
      );
      const edgeResult = oc.ReplicadEdgeMeshExtractor.extract(
        shape,
        TOLERANCE,
        ANGULAR_TOLERANCE
      );

      try {
        const part = readPart(oc, result);
        expect(part.magic).toBe(0x314e4654);
        expect(part.version).toBe(1);
        expect(part.faceCount).toBe(6);
        expect(part.edgeCount).toBe(12);
        expect(part.failures).toBe(0);
        expect(part.nodeCount).toBeGreaterThan(0);
        expect(part.bounds[0]).toBeLessThanOrEqual(0);
        expect(part.bounds[5]).toBeGreaterThanOrEqual(30);
        expect(part.faces.byteLength).toBe(6 * 16 * 4);
        expect(part.faceBoxes.byteLength).toBe(6 * 6 * 4);

        const meshGroups = new Int32Array(oc.wasmMemory.buffer).slice(
          (faceResult.getFaceGroupsPtr() >>> 0) / 4,
          (faceResult.getFaceGroupsPtr() >>> 0) / 4 +
            faceResult.getFaceGroupsSize()
        );
        const edgeGroups = new Int32Array(oc.wasmMemory.buffer).slice(
          (edgeResult.getEdgeGroupsPtr() >>> 0) / 4,
          (edgeResult.getEdgeGroupsPtr() >>> 0) / 4 +
            edgeResult.getEdgeGroupsSize()
        );
        expect(int32s(part.faceIds)).toEqual(
          Array.from(meshGroups).filter((_, index) => index % 3 === 2)
        );
        expect(int32s(part.edgeIds)).toEqual(
          Array.from(edgeGroups).filter((_, index) => index % 3 === 2)
        );
        expect(part.faceIds.getInt32(0, true)).toBe(
          (() => {
            const explorer = new oc.TopExp_Explorer(
              shape,
              oc.TopAbs_ShapeEnum.TopAbs_FACE,
              oc.TopAbs_ShapeEnum.TopAbs_SHAPE
            );
            const face = explorer.Current();
            const hash = oc.ReplicadShapeHasher.HashCode(face, HASH_CODE_MAX);
            face.delete();
            explorer.delete();
            return hash;
          })()
        );

        for (let face = 0; face < 6; face++) {
          const word = (k) => part.faces.getUint32((face * 16 + k) * 4, true);
          expect(word(0)).toBe(0); // plane
          expect(word(3)).toBe(1); // one loop
          expect(word(5)).toBe(face); // ordinal
          expect(word(6)).toBe(3); // colour index = partIndex
          expect(part.loops.getUint32(word(2) * 4, true)).toBe(4); // four lines
        }
      } finally {
        edgeResult.delete();
        faceResult.delete();
        result.delete();
        shape.delete();
        box.delete();
      }
    }
  );

  variantTest("a torus is an exact torus record", async (oc) => {
    const torus = new oc.BRepPrimAPI_MakeTorus(12, 3);
    const shape = torus.Shape();
    const result = oc.ReplicadFaceTableExtractor.extract(
      shape,
      TOLERANCE,
      ANGULAR_TOLERANCE,
      0
    );
    try {
      const part = readPart(oc, result);
      expect(part.faceCount).toBe(1);
      expect(part.faces.getUint32(0, true)).toBe(4); // torus
      const surfaceOffset = part.faces.getUint32(4, true);
      expect(part.surfaces.getFloat32((surfaceOffset + 12) * 4, true)).toBe(12);
      expect(part.surfaces.getFloat32((surfaceOffset + 13) * 4, true)).toBe(3);
    } finally {
      result.delete();
      shape.delete();
      torus.delete();
    }
  });
}

// Tau loads the kernel through `./single/init` and decodes the table from
// `wasmMemory`, so the pinned entry must reach the extractor too, and the same
// shape must give the same bytes on a second call.
test("the fixed single init entry extracts the same table twice", async () => {
  const oc = await createSingle({
    locateFile: () => join(distDir, "replicad_single.wasm"),
  });
  expect(oc.wasmMemory.buffer).toBeInstanceOf(ArrayBuffer);
  const box = new oc.BRepPrimAPI_MakeBox(10, 20, 30);
  const shape = box.Shape();
  const read = () => {
    const result = oc.ReplicadFaceTableExtractor.extract(
      shape,
      TOLERANCE,
      ANGULAR_TOLERANCE,
      0
    );
    try {
      const start = result.getBytesPtr() >>> 0;
      return new Uint8Array(oc.wasmMemory.buffer).slice(
        start,
        start + result.getBytesSize()
      );
    } finally {
      result.delete();
    }
  };
  try {
    const first = read();
    expect(new DataView(first.buffer).getUint32(0, true)).toBe(0x314e4654);
    expect(Array.from(read())).toEqual(Array.from(first));
  } finally {
    shape.delete();
    box.delete();
  }
});

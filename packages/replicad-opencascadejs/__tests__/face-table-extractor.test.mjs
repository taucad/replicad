import { existsSync, readFileSync } from "node:fs";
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
const fixtureDir = fileURLToPath(
  new URL("./fixtures/face-table/", import.meta.url)
);
const multiGluePath = join(distDir, "replicad_multi.js");

const TFN2 = 0x324e4654;
const FACE_WORDS = 16;
const LOOP_WORDS = 4;
const CURVE_WORDS = 8;
const KIND = {
  plane: 0,
  cylinder: 1,
  cone: 2,
  sphere: 3,
  torus: 4,
  bezierSet: 7,
};
const FLAG = { reversed: 1, untrimmed: 8, fitted: 32, approximatedTrims: 64 };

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

// Reads the native part buffer (layout in wrappers/face-table-extractor.cpp):
// a 384-byte header (u32[64], f64[16]) and 16 sections.
const readPart = (oc, result) => {
  const start = result.getBytesPtr() >>> 0;
  const bytes = new Uint8Array(oc.wasmMemory.buffer).slice(
    start,
    start + result.getBytesSize()
  );
  const view = new DataView(bytes.buffer);
  const word = (index) => view.getUint32(index * 4, true);
  const section = (index) =>
    bytes.buffer.slice(
      word(4 + index * 2),
      word(4 + index * 2) + word(5 + index * 2)
    );
  return {
    bytes,
    magic: word(0),
    version: word(1),
    headerBytes: word(2),
    sectionCount: word(3),
    offsets: Array.from({ length: 16 }, (_, index) => word(4 + index * 2)),
    counts: {
      faces: word(36),
      loops: word(37),
      curves: word(38),
      trimPoles: word(39),
      surfaceWords: word(40),
      edges: word(41),
      edgePoints: word(42),
    },
    closed: (word(43) & 1) === 1,
    stats: {
      bezierPatches: word(44),
      approximatedCurves: word(45),
      fittedSurfaces: word(46),
      failures: word(47),
      leftHandedFrames: word(48),
      exactRevolutions: word(49),
      exactExtrusions: word(50),
      material: word(51),
    },
    bounds: Array.from({ length: 6 }, (_, k) =>
      view.getFloat64(256 + k * 8, true)
    ),
    tolerance: {
      trimApproximation: view.getFloat64(256 + 6 * 8, true),
      surfaceFit: view.getFloat64(256 + 7 * 8, true),
    },
    faces: new Uint32Array(section(0)),
    surfaces: new Uint32Array(section(1)),
    loops: new Uint32Array(section(2)),
    curves: new Uint32Array(section(3)),
    trimPoles: new Float32Array(section(4)),
    edges: new Uint32Array(section(5)),
    edgePoints: new Float32Array(section(6)),
    faceBoxes: new Float32Array(section(7)),
    loopBoxes: new Float32Array(section(8)),
    faceIds: new Int32Array(section(9)),
    edgeIds: new Int32Array(section(10)),
    surfaces64: new Float64Array(section(11)),
    curves64: new Float64Array(section(12)),
    trimPoles64: new Float64Array(section(13)),
    faces64: new Float64Array(section(14)),
    diagnostics: new TextDecoder().decode(section(15)),
  };
};

const extract = (oc, shape, material = 0) => {
  const result = oc.ReplicadFaceTableExtractor.extract(
    shape,
    TOLERANCE,
    ANGULAR_TOLERANCE,
    material
  );
  try {
    return readPart(oc, result);
  } finally {
    result.delete();
  }
};

const asFloat = (u32, index) =>
  new Float32Array(u32.buffer, u32.byteOffset, u32.length)[index];

const recordLength = (part, offset, kind) => {
  if (kind === KIND.plane) return 12;
  if (kind === KIND.cylinder || kind === KIND.sphere) return 13;
  if (kind === KIND.cone || kind === KIND.torus) return 14;
  if (kind === KIND.bezierSet) {
    const s = part.surfaces;
    return (
      16 +
      s[offset + 15] * (4 + 4 * (s[offset + 12] + 1) * (s[offset + 13] + 1))
    );
  }
  throw new Error(`no version 1 record for kind ${kind}`);
};

const curveEnds = (part, curve) => {
  const header = part.curves[curve * CURVE_WORDS];
  const f = (k) => asFloat(part.curves, curve * CURVE_WORDS + k);
  switch (header & 0xff) {
    case 0:
      return [
        [f(1), f(2)],
        [f(3), f(4)],
      ];
    case 1: {
      const [cu, cv, r, a0, sweep] = [f(1), f(2), f(3), f(4), f(5)];
      const at = (a) => [cu + r * Math.cos(a), cv + r * Math.sin(a)];
      return [at(a0), at(a0 + sweep)];
    }
    default: {
      const degree = (header >> 8) & 0xf;
      const first = part.curves[curve * CURVE_WORDS + 1];
      const pole = (k) => {
        const p = (first + k) * 3;
        return [
          part.trimPoles[p] / part.trimPoles[p + 2],
          part.trimPoles[p + 1] / part.trimPoles[p + 2],
        ];
      };
      return [pole(0), pole(degree)];
    }
  }
};

/**
 * Every face has a version 1 record, and every section is tiled in ordinal
 * order (face-table-v1.md § 5.11): the checks of A13 on one part.
 */
const expectRecordsPerFace = (part) => {
  let surfaceRun = 0;
  let loopRun = 0;
  let curveRun = 0;
  let poleRun = 0;
  for (let face = 0; face < part.counts.faces; face++) {
    const word = (k) => part.faces[face * FACE_WORDS + k];
    const [kind, offset, firstLoop, loopCount, flags] = [
      word(0),
      word(1),
      word(2),
      word(3),
      word(4),
    ];
    expect(Object.values(KIND)).toContain(kind);
    expect(word(5)).toBe(face);
    expect(offset).toBe(surfaceRun);
    surfaceRun += recordLength(part, offset, kind);
    expect(firstLoop).toBe(loopRun);
    loopRun += loopCount;
    for (let k = 11; k < FACE_WORDS; k++) expect(word(k)).toBe(0);
    expect(flags & ~0x7f).toBe(0);
    if (flags & FLAG.untrimmed) expect(loopCount).toBe(0);
    const [u0, u1, v0, v1] = [7, 8, 9, 10].map((k) =>
      asFloat(part.faces, face * FACE_WORDS + k)
    );
    const tolU = Math.max(1e-6, 1e-4 * (u1 - u0));
    const tolV = Math.max(1e-6, 1e-4 * (v1 - v0));
    for (let loop = firstLoop; loop < firstLoop + loopCount; loop++) {
      const [first, count, loopFlags, reserved] = part.loops.slice(
        loop * LOOP_WORDS,
        loop * LOOP_WORDS + 4
      );
      expect(first).toBe(curveRun);
      expect(count).toBeGreaterThan(0);
      expect(loopFlags & ~1).toBe(0);
      expect(reserved).toBe(0);
      curveRun += count;
      for (let curve = first; curve < first + count; curve++) {
        const header = part.curves[curve * CURVE_WORDS];
        expect([0, 1, 2]).toContain(header & 0xff);
        if ((header & 0xff) === 2) {
          expect(part.curves[curve * CURVE_WORDS + 1]).toBe(poleRun);
          poleRun += ((header >> 8) & 0xf) + 1;
        }
        // Consecutive curves join within V5's tolerances (the loop closes).
        const end = curveEnds(part, curve)[1];
        const next = curveEnds(
          part,
          curve + 1 < first + count ? curve + 1 : first
        )[0];
        expect(Math.abs(end[0] - next[0])).toBeLessThanOrEqual(tolU);
        expect(Math.abs(end[1] - next[1])).toBeLessThanOrEqual(tolV);
      }
    }
  }
  expect(part.surfaces.length).toBe(surfaceRun);
  expect(part.counts.surfaceWords).toBe(surfaceRun);
  expect(part.counts.loops).toBe(loopRun);
  expect(part.counts.curves).toBe(curveRun);
  expect(part.counts.trimPoles).toBe(poleRun);
  expect(part.faces.length).toBe(part.counts.faces * FACE_WORDS);
  expect(part.loops.length).toBe(loopRun * LOOP_WORDS);
  expect(part.curves.length).toBe(curveRun * CURVE_WORDS);
  expect(part.trimPoles.length).toBe(poleRun * 3);
  expect(part.loopBoxes.length).toBe(loopRun * 4);
  expect(part.faceBoxes.length).toBe(part.counts.faces * 6);
  expect(part.edges.length).toBe(part.counts.edges * 4);
  expect(part.edgePoints.length).toBe(part.counts.edgePoints * 3);
  // 64-bit shadows: the f32 word's value at float words, NaN at u32 words.
  for (const [words, shadow] of [
    [part.faces, part.faces64],
    [part.surfaces, part.surfaces64],
    [part.curves, part.curves64],
  ]) {
    expect(shadow.length).toBe(words.length);
    const floats = new Float32Array(
      words.buffer,
      words.byteOffset,
      words.length
    );
    for (let k = 0; k < words.length; k++) {
      if (!Number.isNaN(shadow[k]))
        expect(Math.fround(shadow[k])).toBe(floats[k]);
    }
  }
  expect(part.trimPoles64.length).toBe(part.trimPoles.length);
  part.trimPoles64.forEach((value, k) =>
    expect(Math.fround(value)).toBe(part.trimPoles[k])
  );
  expect(part.diagnostics).toBe("");
  expect(part.stats.failures).toBe(0);
};

const readFixture = (oc, name) =>
  oc.BRepToolsWrapper.Read(
    readFileSync(join(fixtureDir, `${name}.brep`), "utf8")
  );

const faceList = (oc, shape) => {
  const faces = [];
  const explorer = new oc.TopExp_Explorer(
    shape,
    oc.TopAbs_ShapeEnum.TopAbs_FACE,
    oc.TopAbs_ShapeEnum.TopAbs_SHAPE
  );
  for (; explorer.More(); explorer.Next())
    faces.push(oc.TopoDS.Face(explorer.Current()));
  explorer.delete();
  return faces;
};

/** The words the structure signature reads (face-table-v1.md § 9 item 3). */
const structureWords = (part) => {
  const words = [...Object.values(part.counts).slice(0, 5)];
  for (let face = 0; face < part.counts.faces; face++)
    for (const k of [0, 1, 2, 3, 4, 5, 13, 14, 15])
      words.push(part.faces[face * FACE_WORDS + k]);
  words.push(...part.loops);
  for (let curve = 0; curve < part.counts.curves; curve++) {
    words.push(part.curves[curve * CURVE_WORDS]);
    if ((part.curves[curve * CURVE_WORDS] & 0xff) === 2)
      words.push(part.curves[curve * CURVE_WORDS + 1]);
  }
  for (let face = 0; face < part.counts.faces; face++) {
    const [kind, offset] = [
      part.faces[face * FACE_WORDS],
      part.faces[face * FACE_WORDS + 1],
    ];
    if (kind === KIND.bezierSet)
      words.push(...part.surfaces.slice(offset + 12, offset + 16));
  }
  return words;
};

// The patch-linear parameter of a circle or ellipse direction: four equal
// arcs over [t0, t1], each a rational quadratic with weights (1, cos h, 1).
const conicMap = (t0, t1) => (t) => {
  const width = (t1 - t0) / 4;
  const k = Math.min(3, Math.max(0, Math.floor((t - t0) / width)));
  const a = t0 + k * width;
  const s = (Math.tan((t - a - width / 2) / 2) / Math.tan(width / 4) + 1) / 2;
  return a + width * s;
};

/** A point of a kind 7 record at the face parameters (u, v). */
const bezierSetPoint = (part, offset, u, v) => {
  const s = part.surfaces64;
  const degU = part.surfaces[offset + 12];
  const degV = part.surfaces[offset + 13];
  const patches = part.surfaces[offset + 15];
  const stride = 4 + 4 * (degU + 1) * (degV + 1);
  const bernstein = (n, k, t) => {
    let c = 1;
    for (let i = 1; i <= k; i++) c = (c * (n - k + i)) / i;
    return c * t ** k * (1 - t) ** (n - k);
  };
  for (let patch = 0; patch < patches; patch++) {
    const base = offset + 16 + patch * stride;
    const [u0, u1, v0, v1] = [s[base], s[base + 1], s[base + 2], s[base + 3]];
    if (u < u0 - 1e-9 || u > u1 + 1e-9 || v < v0 - 1e-9 || v > v1 + 1e-9)
      continue;
    const [a, b] = [(u - u0) / (u1 - u0), (v - v0) / (v1 - v0)];
    const sum = [0, 0, 0, 0];
    for (let j = 0; j <= degV; j++)
      for (let i = 0; i <= degU; i++) {
        const weight = bernstein(degU, i, a) * bernstein(degV, j, b);
        const pole = base + 4 + (i + j * (degU + 1)) * 4;
        for (let c = 0; c < 4; c++) sum[c] += weight * s[pole + c];
      }
    return [sum[0] / sum[3], sum[1] / sum[3], sum[2] / sum[3]];
  }
  throw new Error(`(${u}, ${v}) is in no patch`);
};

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
    "one call returns a box's version 1 part with mesh face and edge ids",
    async (oc) => {
      const box = new oc.BRepPrimAPI_MakeBox(10, 20, 30);
      const shape = box.Shape();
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
        const part = extract(oc, shape, 3);
        expect(part.magic).toBe(TFN2);
        expect(part.version).toBe(2);
        expect(part.headerBytes).toBe(384);
        expect(part.sectionCount).toBe(16);
        part.offsets.forEach((offset) => expect(offset % 8).toBe(0));
        expect(part.counts).toMatchObject({
          faces: 6,
          loops: 6,
          curves: 24,
          trimPoles: 0,
          edges: 12,
        });
        expect(part.closed).toBe(true);
        expect(part.stats.material).toBe(3);
        expect(part.bounds[0]).toBeLessThanOrEqual(0);
        expect(part.bounds[5]).toBeGreaterThanOrEqual(30);
        expectRecordsPerFace(part);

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
        expect(Array.from(part.faceIds)).toEqual(
          Array.from(meshGroups).filter((_, index) => index % 3 === 2)
        );
        expect(Array.from(part.edgeIds)).toEqual(
          Array.from(edgeGroups).filter((_, index) => index % 3 === 2)
        );
        const [first] = faceList(oc, shape);
        expect(part.faceIds[0]).toBe(
          oc.ReplicadShapeHasher.HashCode(first, HASH_CODE_MAX)
        );
        first.delete();

        for (let face = 0; face < 6; face++) {
          const word = (k) => part.faces[face * FACE_WORDS + k];
          expect(word(0)).toBe(KIND.plane);
          expect(word(3)).toBe(1); // one loop
          expect(word(6)).toBe(3); // material index
          expect(part.loops[word(2) * LOOP_WORDS + 1]).toBe(4); // four lines
          expect(part.loops[word(2) * LOOP_WORDS + 2]).toBe(1); // outer
        }
        // Each edge: two faces, then its points in edgePoints.
        let points = 0;
        for (let edge = 0; edge < 12; edge++) {
          const [a, b, first, count] = part.edges.slice(edge * 4, edge * 4 + 4);
          expect(a).toBeLessThan(6);
          expect(b).toBeLessThan(6);
          expect(first).toBe(points);
          points += count;
        }
        expect(points).toBe(part.counts.edgePoints);
      } finally {
        edgeResult.delete();
        faceResult.delete();
        shape.delete();
        box.delete();
      }
    }
  );

  variantTest(
    "a torus is an exact torus record with u32 layout",
    async (oc) => {
      const torus = new oc.BRepPrimAPI_MakeTorus(12, 3);
      const shape = torus.Shape();
      try {
        const part = extract(oc, shape);
        expect(part.counts.faces).toBe(1);
        expect(part.faces[0]).toBe(KIND.torus);
        const offset = part.faces[1];
        expect(asFloat(part.surfaces, offset + 12)).toBe(12);
        expect(asFloat(part.surfaces, offset + 13)).toBe(3);
        expect(part.surfaces64[offset + 12]).toBe(12);
        expectRecordsPerFace(part);
      } finally {
        shape.delete();
        torus.delete();
      }
    }
  );

  // A13 on Tau's examples and two revolved profiles, kept as BRep fixtures.
  variantTest(
    "every face of the fixture parts has a version 1 record",
    async (oc) => {
      for (const name of [
        "drinking-glass-h140",
        "hollow-box-t2",
        "revolved-spline-ellipse",
        "revolved-spline-ellipse-120",
      ]) {
        const shape = readFixture(oc, name);
        try {
          const part = extract(oc, shape);
          expect(part.counts.faces, name).toBe(faceList(oc, shape).length);
          expect(part.closed, name).toBe(true);
          expect(part.stats.fittedSurfaces, name).toBe(0);
          expectRecordsPerFace(part);
        } finally {
          shape.delete();
        }
      }
    }
  );

  // A1's precondition on drinking-glass: no face of a revolved model is fitted.
  // Its kernel faces are cones, tori and planes (exact records); a surface of
  // revolution (here a B-spline and an elliptic profile) is an exact rational
  // Bezier set whose u (and v, for a conic profile) is the arcs' parameter.
  variantTest(
    "revolution faces are exact Bezier sets, never fitted",
    async (oc) => {
      const glass = readFixture(oc, "drinking-glass-h140");
      try {
        const part = extract(oc, glass);
        const kinds = Array.from(
          { length: part.counts.faces },
          (_, face) => part.faces[face * FACE_WORDS]
        );
        expect(kinds.filter((kind) => kind === KIND.cone)).toHaveLength(2);
        expect(kinds.filter((kind) => kind === KIND.torus)).toHaveLength(4);
        for (let face = 0; face < part.counts.faces; face++)
          expect(
            part.faces[face * FACE_WORDS + 4] &
              (FLAG.fitted | FLAG.approximatedTrims)
          ).toBe(0);
        expect(part.tolerance).toEqual({ trimApproximation: 0, surfaceFit: 0 });
      } finally {
        glass.delete();
      }

      for (const name of [
        "revolved-spline-ellipse",
        "revolved-spline-ellipse-120",
      ]) {
        const shape = readFixture(oc, name);
        const faces = faceList(oc, shape);
        try {
          const part = extract(oc, shape);
          let revolutions = 0;
          faces.forEach((face, index) => {
            const adaptor = new oc.BRepAdaptor_Surface(face, true);
            try {
              if (
                adaptor.GetType() !==
                oc.GeomAbs_SurfaceType.GeomAbs_SurfaceOfRevolution
              )
                return;
              revolutions++;
              const word = (k) => part.faces[index * FACE_WORDS + k];
              expect(word(0)).toBe(KIND.bezierSet);
              expect(word(4) & (FLAG.fitted | FLAG.approximatedTrims)).toBe(0);
              const offset = word(1);
              expect(part.surfaces[offset + 12]).toBe(2); // rational quadratic arcs in u
              expect(part.surfaces[offset + 14]).toBe(1); // rational
              // Evaluate the record against the kernel inside the face's box.
              const [u0, u1, v0, v1] = [7, 8, 9, 10].map(
                (k) => part.faces64[index * FACE_WORDS + k]
              );
              const conicProfile =
                adaptor.BasisCurve().GetType() ===
                oc.GeomAbs_CurveType.GeomAbs_Ellipse;
              const mapU = conicMap(u0, u1);
              const mapV = conicProfile ? conicMap(v0, v1) : (v) => v;
              let worst = 0;
              for (const a of [0.03, 0.2, 0.5, 0.77, 0.97])
                for (const b of [0.05, 0.4, 0.6, 0.95]) {
                  const [u, v] = [u0 + a * (u1 - u0), v0 + b * (v1 - v0)];
                  const kernel = adaptor.Value(u, v);
                  const record = bezierSetPoint(part, offset, mapU(u), mapV(v));
                  worst = Math.max(
                    worst,
                    Math.hypot(
                      record[0] - kernel.X(),
                      record[1] - kernel.Y(),
                      record[2] - kernel.Z()
                    )
                  );
                  kernel.delete();
                }
              expect(worst, `${name} face ${index}`).toBeLessThan(1e-9);
            } finally {
              adaptor.delete();
            }
          });
          expect(revolutions).toBe(2);
          expect(part.stats.exactRevolutions).toBe(2);
          expect(part.stats.fittedSurfaces).toBe(0);
        } finally {
          faces.forEach((face) => face.delete());
          shape.delete();
        }
      }
    }
  );

  // T1: across a parameter interval in which the kernel's topology holds, the
  // structure words are identical (the extractor adds no change of its own).
  variantTest(
    "analytic models keep their structure across parameter steps",
    async (oc) => {
      for (const family of [
        ["hollow-box-t2", "hollow-box-t3", "hollow-box-t4"],
        ["drinking-glass-h140", "drinking-glass-h130", "drinking-glass-h150"],
      ]) {
        const parts = family.map((name) => {
          const shape = readFixture(oc, name);
          try {
            return extract(oc, shape);
          } finally {
            shape.delete();
          }
        });
        const [base, ...steps] = parts.map(structureWords);
        for (const step of steps) expect(step).toEqual(base);
        // The float words did move: these are different geometries.
        expect(Array.from(parts[1].surfaces64)).not.toEqual(
          Array.from(parts[0].surfaces64)
        );
      }
    }
  );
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
  try {
    const first = extract(oc, shape).bytes;
    expect(new DataView(first.buffer).getUint32(0, true)).toBe(TFN2);
    expect(Array.from(extract(oc, shape).bytes)).toEqual(Array.from(first));
  } finally {
    shape.delete();
    box.delete();
  }
});

import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
const FLAG = {
  reversed: 1,
  closedU: 2,
  closedV: 4,
  untrimmed: 8,
  fitted: 32,
  approximatedTrims: 64,
};
// faceInfo: bits 0..3 parameter map, 8..11 fatal cause, 16..31 surface class.
const MAP = { u: 1, v: 2 };
const CAUSE = { noRecord: 1, trimDropped: 2, wireDropped: 3 };
const infoMap = (info) => info & 0xf;
const infoCause = (info) => (info >>> 8) & 0xf;
const infoClass = (info) => info >>> 16;
// GeomAbs_SurfaceType's numbering (the bindings expose it by name).
const SURFACE_CLASS = { cylinder: 1, surfaceOfRevolution: 7 };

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

// Reads the native part buffer (layout in docs/tfn2.md): a 384-byte header
// (u32[64], f64[16]) and 17 sections, section 16's directory pair at words 53
// and 54.
const readPart = (oc, result) => {
  const start = result.getBytesPtr() >>> 0;
  const bytes = new Uint8Array(oc.wasmMemory.buffer).slice(
    start,
    start + result.getBytesSize()
  );
  const view = new DataView(bytes.buffer);
  const word = (index) => view.getUint32(index * 4, true);
  const pair = (index) =>
    index === 16
      ? [word(53), word(54)]
      : [word(4 + index * 2), word(5 + index * 2)];
  const section = (index) => {
    const [offset, length] = pair(index);
    return bytes.buffer.slice(offset, offset + length);
  };
  return {
    bytes,
    magic: word(0),
    version: word(1),
    headerBytes: word(2),
    sectionCount: word(3),
    offsets: Array.from({ length: 17 }, (_, index) => pair(index)[0]),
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
      failedFaces: word(52),
    },
    bounds: Array.from({ length: 6 }, (_, k) =>
      view.getFloat64(256 + k * 8, true)
    ),
    tolerance: {
      trimApproximation: view.getFloat64(256 + 6 * 8, true),
      surfaceFit: view.getFloat64(256 + 7 * 8, true),
    },
    conformance: {
      degenerateTrimsDropped: view.getFloat64(256 + 13 * 8, true),
      loopGapsClosed: view.getFloat64(256 + 14 * 8, true),
      kernelClosure: view.getFloat64(256 + 15 * 8, true),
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
    faceInfo: new Uint32Array(section(16)),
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

/** A curve's parameter box as rule V5 reads it: end points, and the control box of an arc or a Bezier. */
const curveBox = (part, curve) => {
  const header = part.curves[curve * CURVE_WORDS];
  const points = [...curveEnds(part, curve)];
  if ((header & 0xff) === 1) {
    const f = (k) => asFloat(part.curves, curve * CURVE_WORDS + k);
    const [cu, cv, r, a0, sweep] = [f(1), f(2), f(3), f(4), f(5)];
    const [low, high] = [Math.min(a0, a0 + sweep), Math.max(a0, a0 + sweep)];
    for (
      let step = Math.ceil(low / (Math.PI / 2));
      step * (Math.PI / 2) <= high;
      step++
    )
      points.push([
        cu + r * Math.cos(step * (Math.PI / 2)),
        cv + r * Math.sin(step * (Math.PI / 2)),
      ]);
  } else if ((header & 0xff) === 2) {
    const first = part.curves[curve * CURVE_WORDS + 1];
    for (let k = 0; k <= ((header >> 8) & 0xf); k++) {
      const p = (first + k) * 3;
      points.push([
        part.trimPoles[p] / part.trimPoles[p + 2],
        part.trimPoles[p + 1] / part.trimPoles[p + 2],
      ]);
    }
  }
  const us = points.map(([u]) => u);
  const vs = points.map(([, v]) => v);
  return [Math.min(...us), Math.max(...us), Math.min(...vs), Math.max(...vs)];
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
        // No curve is degenerate (V5): its box exceeds the tolerance in u or v.
        const [cu0, cu1, cv0, cv1] = curveBox(part, curve);
        expect(cu1 - cu0 > tolU || cv1 - cv0 > tolV).toBe(true);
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
  expect(part.faceInfo.length).toBe(part.counts.faces);
  for (const info of part.faceInfo) {
    expect(info & 0xf0f0).toBe(0); // reserved bits
    expect(infoMap(info) & ~3).toBe(0);
    expect(infoCause(info)).toBe(0);
  }
  expect(part.diagnostics).toBe("");
  expect(part.stats.failures).toBe(0);
  expect(part.stats.failedFaces).toBe(0);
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

/** The patch boxes of a kind 7 record: [min u, max u, min v, max v]. */
const patchCover = (part, offset) => {
  const s = part.surfaces64;
  const degU = part.surfaces[offset + 12];
  const degV = part.surfaces[offset + 13];
  const stride = 4 + 4 * (degU + 1) * (degV + 1);
  const cover = [Infinity, -Infinity, Infinity, -Infinity];
  for (let patch = 0; patch < part.surfaces[offset + 15]; patch++) {
    const base = offset + 16 + patch * stride;
    cover[0] = Math.min(cover[0], s[base]);
    cover[1] = Math.max(cover[1], s[base + 1]);
    cover[2] = Math.min(cover[2], s[base + 2]);
    cover[3] = Math.max(cover[3], s[base + 3]);
  }
  return cover;
};

/** A point of a written trim curve at tau, from the 64-bit shadows. */
const trimCurvePoint = (part, curve, tau) => {
  const base = curve * CURVE_WORDS;
  const header = part.curves[base];
  const f = (k) => part.curves64[base + k];
  switch (header & 0xff) {
    case 0:
      return [f(1) + (f(3) - f(1)) * tau, f(2) + (f(4) - f(2)) * tau];
    case 1: {
      const angle = f(4) + f(5) * tau;
      return [f(1) + f(3) * Math.cos(angle), f(2) + f(3) * Math.sin(angle)];
    }
    default: {
      const degree = (header >> 8) & 0xf;
      const first = part.curves[base + 1];
      const sum = [0, 0, 0];
      for (let k = 0; k <= degree; k++) {
        let c = 1;
        for (let i = 1; i <= k; i++) c = (c * (degree - k + i)) / i;
        const b = c * tau ** k * (1 - tau) ** (degree - k);
        for (let j = 0; j < 3; j++)
          sum[j] += b * part.trimPoles64[(first + k) * 3 + j];
      }
      return [sum[0] / sum[2], sum[1] / sum[2]];
    }
  }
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
  const variantTest = (name, callback, timeout) =>
    test(`${runtime.name}: ${name}`, async () => {
      expect(
        existsSync(runtime.wasmPath),
        `Missing ${runtime.wasmPath}; run pnpm build first`
      ).toBe(true);
      const oc = await runtime.initialize(runtime.wasmPath);
      // This package's own builds must carry the extractor.
      expect(typeof oc.ReplicadFaceTableExtractor?.extract).toBe("function");
      await callback(oc);
    }, timeout);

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
        expect(part.version).toBe(3);
        expect(part.headerBytes).toBe(384);
        expect(part.sectionCount).toBe(17);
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

  // Rule V5 against the kernel's own trims: a run of edges far below the
  // join tolerance (1e-4 of the face's parameter box) on a 1000 mm plate.
  variantTest(
    "trims below the join tolerance are replaced by chords that meet V5",
    async (oc) => {
      // Ten 0.03 mm steps at a corner of a 1000 mm square: each edge is
      // within the 0.1 mm tolerance, the run spans 0.3 mm.
      const points = [
        [0, 0],
        [1000, 0],
        [1000, 1000],
        ...Array.from({ length: 11 }, (_, k) => [
          0.3 - 0.03 * k,
          1000 - 0.03 * k,
        ]),
        [0, 900],
      ];
      const wire = new oc.BRepBuilderAPI_MakeWire();
      points.forEach((a, k) => {
        const b = points[(k + 1) % points.length];
        const [p, q] = [
          new oc.gp_Pnt(a[0], a[1], 0),
          new oc.gp_Pnt(b[0], b[1], 0),
        ];
        const edge = new oc.BRepBuilderAPI_MakeEdge(p, q);
        wire.Add(edge.Edge());
        edge.delete();
        p.delete();
        q.delete();
      });
      const maker = new oc.BRepBuilderAPI_MakeFace(wire.Wire(), true);
      const shape = maker.Face();
      try {
        const part = extract(oc, shape);
        expect(part.counts.faces).toBe(1);
        expect(part.conformance.degenerateTrimsDropped).toBe(10);
        // Two chords of 0.12 mm stand in for eight steps; the last two
        // steps' 0.06 mm (over half the tolerance) is closed by moving the
        // next edge's start onto the second chord's end.
        // That edge is long, so it is split and only the piece at the joint moves.
        expect(part.counts.curves).toBe(3 + 2 + 2 + 1);
        expect(part.conformance.loopGapsClosed).toBe(1);
        expect(part.faces[4] & FLAG.approximatedTrims).toBe(
          FLAG.approximatedTrims
        );
        // The steps are straight, so the chords are on them; the recorded
        // edit is the end move, 0.06 mm in u and in v.
        expect(part.tolerance.trimApproximation).toBeCloseTo(
          0.06 * Math.SQRT2,
          9
        );
        expect(part.conformance.kernelClosure).toBe(0);
        expectRecordsPerFace(part);
      } finally {
        shape.delete();
        maker.delete();
        wire.delete();
      }
    }
  );

  // Faces of Tau's examples whose edges' pcurves meet only within the shared
  // vertex's tolerance, above V5's join tolerance: a fillet's plane face
  // (card-holder, 0.095 mm) and a torus (wedge-door-stopper, 2e-4 rad).
  variantTest(
    "trims of two edges that meet within their vertex tolerance are joined",
    async (oc) => {
      for (const [name, closure, resolution] of [
        ["card-holder-face-gap", 0.09, 1e-3],
        ["wedge-door-stopper-torus-gap", 0, 1e-3],
      ]) {
        const shape = readFixture(oc, name);
        try {
          const part = extract(oc, shape);
          expect(part.counts.faces, name).toBe(1);
          expect(part.conformance.loopGapsClosed, name).toBeGreaterThan(0);
          // A bridge edits the trim: the face is flagged. It is a kernel
          // closure, so its 3D distance goes to word 15, not to word 6.
          expect(part.faces[4] & FLAG.approximatedTrims, name).toBe(
            FLAG.approximatedTrims
          );
          expect(part.conformance.kernelClosure, name).toBeGreaterThan(
            closure
          );
          expect(part.tolerance.trimApproximation, name).toBeLessThan(
            resolution
          );
          expectRecordsPerFace(part);
        } finally {
          shape.delete();
        }
      }
    }
  );

  const closedOf = (part, face) =>
    part.faces[face * FACE_WORDS + 4] & (FLAG.closedU | FLAG.closedV);

  // Tau's `vase` at heights 100 and 101. Its rim fillets, faces 1 and 5, are
  // rational B-splines around the axis, whose first and last rows of poles
  // agree to 1e-12 mm and of weights to a few ulp. OpenCascade's
  // `IsVClosed()` compares the weights to one ulp, and answers no and yes at
  // height 100, yes and no at 101. Face 0 is a full-turn offset surface, for
  // which `IsUClosed()` is always no.
  variantTest("a full turn is closed however its weights round", async (oc) => {
    const parts = ["vase-h100", "vase-h101"].map((name) => {
      const shape = readFixture(oc, name);
      try {
        const part = extract(oc, shape);
        // The answer does not depend on the triangulation.
        oc.ReplicadMeshExtractor.mesh(shape, TOLERANCE, ANGULAR_TOLERANCE);
        expect(extract(oc, shape).faces).toEqual(part.faces);
        return part;
      } finally {
        shape.delete();
      }
    });
    for (const part of parts) {
      expect(part.counts.faces).toBe(11);
      expect(
        Array.from({ length: 11 }, (_, face) => closedOf(part, face))
      ).toEqual([
        FLAG.closedU,
        FLAG.closedV,
        FLAG.closedU,
        0,
        FLAG.closedU,
        FLAG.closedV,
        0,
        FLAG.closedU,
        FLAG.closedU,
        FLAG.closedU,
        0,
      ]);
    }
    // Everything Tau's structure signature reads of the faces and loops.
    const structure = (part) => [
      part.counts.curves,
      part.counts.trimPoles,
      part.counts.surfaceWords,
      ...part.faces.filter((_, k) => k % FACE_WORDS <= 5),
      ...part.loops,
      ...part.curves.filter((_, k) => k % CURVE_WORDS === 0),
    ];
    expect(structure(parts[1])).toEqual(structure(parts[0]));
  });

  variantTest("a face that opens loses its closed flag", async (oc) => {
    const wall = (shape) => {
      const part = extract(oc, shape);
      return Array.from({ length: part.counts.faces }, (_, face) => face)
        .filter((face) => part.faces[face * FACE_WORDS] === KIND.cylinder)
        .map((face) => closedOf(part, face));
    };
    const turn = (angle) =>
      new oc.BRepPrimAPI_MakeCylinder(10, 20, angle).Shape();
    expect(wall(turn(2 * Math.PI))).toEqual([FLAG.closedU]);
    expect(wall(turn(2 * Math.PI - 1e-3))).toEqual([0]);

    // A slot down the wall opposite the seam leaves two faces, one on each
    // side of the seam edge. Neither goes round.
    const bodies = new oc.NCollection_List_TopoDS_Shape();
    const tools = new oc.NCollection_List_TopoDS_Shape();
    bodies.Append(turn(2 * Math.PI));
    tools.Append(
      new oc.BRepPrimAPI_MakeBox(
        new oc.gp_Pnt(-12, -1, -1),
        new oc.gp_Pnt(-8, 1, 21)
      ).Shape()
    );
    const cut = new oc.BRepAlgoAPI_Cut();
    cut.SetArguments(bodies);
    cut.SetTools(tools);
    cut.Build(new oc.Message_ProgressRange());
    expect(wall(cut.Shape())).toEqual([0, 0]);
  });

  // A whole torus unified into one face (ShapeUpgrade_UnifySameDomain after
  // a fuse, standing-fan's badge ring) has no wire at all: it is untrimmed.
  variantTest("a face with no wire is untrimmed", async (oc) => {
    const shape = readFixture(oc, "torus-no-wire");
    try {
      const part = extract(oc, shape);
      expect(part.counts.faces).toBe(1);
      expect(part.faces[0]).toBe(KIND.torus);
      expect(part.faces[4] & FLAG.untrimmed).toBe(FLAG.untrimmed);
      expect(closedOf(part, 0)).toBe(FLAG.closedU | FLAG.closedV);
      expect(part.faces[3]).toBe(0);
      expectRecordsPerFace(part);
    } finally {
      shape.delete();
    }
  });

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
              expect(infoClass(part.faceInfo[index])).toBe(
                SURFACE_CLASS.surfaceOfRevolution
              );
              // Evaluate the record against the kernel inside the face's box.
              const [u0, u1, v0, v1] = [7, 8, 9, 10].map(
                (k) => part.faces64[index * FACE_WORDS + k]
              );
              const conicProfile =
                adaptor.BasisCurve().GetType() ===
                oc.GeomAbs_CurveType.GeomAbs_Ellipse;
              // The patch-linear parameter: u always, v for a conic profile.
              expect(infoMap(part.faceInfo[index])).toBe(
                MAP.u | (conicProfile ? MAP.v : 0)
              );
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

  // § 6: a kernel face of degree above 13 has no version 1 record; the writer
  // fits it (bicubic) and flags it, so the table stays valid.
  variantTest("a B-spline face of degree 14 is fitted", async (oc) => {
    const n = 16;
    const points = new oc.NCollection_Array2_gp_Pnt(1, n, 1, n);
    for (let i = 1; i <= n; i++)
      for (let j = 1; j <= n; j++)
        points.SetValue(
          i,
          j,
          new oc.gp_Pnt(i, j, Math.sin(i * 0.4) * Math.cos(j * 0.3) * 3)
        );
    const api = new oc.GeomAPI_PointsToBSplineSurface(
      points,
      14,
      14,
      oc.GeomAbs_Shape.GeomAbs_C2,
      1e-6
    );
    expect(api.Surface().UDegree()).toBe(14);
    const face = new oc.BRepBuilderAPI_MakeFace(api.Surface(), 1e-6).Face();
    try {
      const part = extract(oc, face);
      expect(part.faces[0]).toBe(KIND.bezierSet);
      expect(part.faces[4] & FLAG.fitted).toBe(FLAG.fitted);
      const offset = part.faces[1];
      expect(part.surfaces[offset + 12]).toBeLessThanOrEqual(13);
      expect(part.surfaces[offset + 13]).toBeLessThanOrEqual(13);
      expect(part.stats.fittedSurfaces).toBe(1);
      expect(part.tolerance.surfaceFit).toBeGreaterThan(0);
      expect(part.tolerance.surfaceFit).toBeLessThanOrEqual(1e-3);
      expectRecordsPerFace(part);
    } finally {
      face.delete();
      points.delete();
    }
  });

  // A u-periodic B-spline face whose parameter box runs past the period's
  // end (u in [6, 10], period [0, 8]): the patches cover the whole box and
  // match the kernel, instead of being clamped to [6, 8].
  variantTest(
    "a periodic B-spline face across the seam is covered by its patches",
    async (oc) => {
      const count = 8;
      const poles = new oc.NCollection_Array2_gp_Pnt(1, count, 1, 2);
      for (let i = 1; i <= count; i++) {
        const a = (2 * Math.PI * (i - 1)) / count;
        poles.SetValue(
          i,
          1,
          new oc.gp_Pnt(10 * Math.cos(a), 10 * Math.sin(a), 0)
        );
        poles.SetValue(
          i,
          2,
          new oc.gp_Pnt(10 * Math.cos(a), 10 * Math.sin(a), 10)
        );
      }
      const uKnots = new oc.NCollection_Array1_double(1, count + 1);
      const uMults = new oc.NCollection_Array1_int(1, count + 1);
      for (let i = 1; i <= count + 1; i++) {
        uKnots.SetValue(i, i - 1);
        uMults.SetValue(i, 1);
      }
      const vKnots = new oc.NCollection_Array1_double(1, 2);
      const vMults = new oc.NCollection_Array1_int(1, 2);
      vKnots.SetValue(1, 0);
      vKnots.SetValue(2, 1);
      vMults.SetValue(1, 2);
      vMults.SetValue(2, 2);
      const surface = new oc.Geom_BSplineSurface(
        poles,
        uKnots,
        vKnots,
        uMults,
        vMults,
        3,
        1,
        true,
        false
      );
      expect(surface.IsUPeriodic()).toBe(true);
      const face = new oc.BRepBuilderAPI_MakeFace(
        surface,
        6,
        10,
        0,
        1,
        1e-7
      ).Face();
      const adaptor = new oc.BRepAdaptor_Surface(face, true);
      try {
        const part = extract(oc, face);
        expect(part.faces[0]).toBe(KIND.bezierSet);
        const box = [7, 8, 9, 10].map((k) => part.faces64[k]);
        expect(box).toEqual([6, 10, 0, 1]);
        const cover = patchCover(part, part.faces[1]);
        expect(cover[0]).toBeLessThanOrEqual(box[0] + 1e-9);
        expect(cover[1]).toBeGreaterThanOrEqual(box[1] - 1e-9);
        let worst = 0;
        for (const a of [0.05, 0.3, 0.5, 0.7, 0.95])
          for (const b of [0.1, 0.6]) {
            const [u, v] = [6 + 4 * a, b];
            const kernel = adaptor.Value(u, v);
            const record = bezierSetPoint(part, part.faces[1], u, v);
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
        expect(worst).toBeLessThan(1e-9);
        expect(part.faces[4] & FLAG.fitted).toBe(0);
        expectRecordsPerFace(part);
      } finally {
        adaptor.delete();
        face.delete();
      }
    }
  );

  // I7, T6: a face whose trim cannot be written is not drawn with a boundary
  // missing. Here the face's only wire has no pcurve on the cylinder, so the
  // face is fatal in faceInfo (cause 3, the cylinder class) and counted in
  // header word 52; a consumer refuses the view on that count.
  variantTest(
    "a face with a dropped trim is marked failed in its record and the header",
    async (oc) => {
      const surface = new oc.Geom_CylindricalSurface(new oc.gp_Ax3(), 5);
      const circle = new oc.gp_Circ(
        new oc.gp_Ax2(new oc.gp_Pnt(0, 0, 2), new oc.gp_Dir(0, 0, 1)),
        5
      );
      const edge = new oc.BRepBuilderAPI_MakeEdge(circle).Edge();
      const wire = new oc.BRepBuilderAPI_MakeWire(edge).Wire();
      const face = new oc.BRepBuilderAPI_MakeFace(surface, wire, true).Face();
      try {
        const part = extract(oc, face);
        expect(part.counts.faces).toBe(1);
        expect(infoCause(part.faceInfo[0])).toBe(CAUSE.wireDropped);
        expect(infoClass(part.faceInfo[0])).toBe(SURFACE_CLASS.cylinder);
        expect(part.stats.failedFaces).toBe(1);
        expect(part.diagnostics).toMatch(/face 0 pcurve/);
        // The face's own words stay tiled and reserved words zero.
        for (let k = 11; k < FACE_WORDS; k++) expect(part.faces[k]).toBe(0);
      } finally {
        face.delete();
        wire.delete();
        edge.delete();
      }
    }
  );

  // Trims on a reparameterised (mapped) face are approximated; their error is
  // measured at 15 interior points a piece and stays under the 1e-3 mm
  // ceiling. Independently: every point of a written hole trim, evaluated on
  // the face's own record, lies on the cutting cylinder within that error.
  variantTest(
    "mapped trims stay on the kernel's intersection within the recorded error",
    async (oc) => {
      for (const [name, distanceToAxis, radius] of [
        ["spline-revolve-cross-hole", ([, y, z]) => Math.hypot(y, z - 10), 1.5],
        ["ellipse-prism-cross-hole", ([x, , z]) => Math.hypot(x, z - 10), 1],
      ]) {
        const shape = readFixture(oc, name);
        try {
          const part = extract(oc, shape);
          expectRecordsPerFace(part);
          expect(part.stats.fittedSurfaces, name).toBe(0);
          expect(part.stats.approximatedCurves % 8, name).toBe(0);
          expect(part.tolerance.trimApproximation, name).toBeGreaterThan(0);
          expect(part.tolerance.trimApproximation, name).toBeLessThanOrEqual(
            1e-3
          );
          let mappedTrims = 0;
          let worst = 0;
          for (let face = 0; face < part.counts.faces; face++) {
            const word = (k) => part.faces[face * FACE_WORDS + k];
            // The mapped faces; the hole's own cylinder is an exact record.
            if (!(word(4) & FLAG.approximatedTrims)) continue;
            if (word(0) !== KIND.bezierSet) continue;
            for (let loop = word(2); loop < word(2) + word(3); loop++) {
              const first = part.loops[loop * LOOP_WORDS];
              const count = part.loops[loop * LOOP_WORDS + 1];
              for (let curve = first; curve < first + count; curve++) {
                if ((part.curves[curve * CURVE_WORDS] & 0xff) !== 2) continue;
                mappedTrims++;
                for (let i = 0; i <= 32; i++) {
                  const [u, v] = trimCurvePoint(part, curve, i / 32);
                  const point = bezierSetPoint(part, word(1), u, v);
                  worst = Math.max(
                    worst,
                    Math.abs(distanceToAxis(point) - radius)
                  );
                }
              }
            }
          }
          expect(mappedTrims, name).toBeGreaterThan(0);
          expect(worst, name).toBeLessThanOrEqual(
            part.tolerance.trimApproximation + 1e-6
          );
        } finally {
          shape.delete();
        }
      }
    }
  );

  // Loop conformance edge cases found in review (rev-native, replicad #31).
  const segment = (oc, a, b) => {
    const [p, q] = [new oc.gp_Pnt(a[0], a[1], 0), new oc.gp_Pnt(b[0], b[1], 0)];
    const maker = new oc.BRepBuilderAPI_MakeEdge(p, q);
    const edge = maker.Edge();
    maker.delete();
    p.delete();
    q.delete();
    return edge;
  };
  const xyPlane = (oc) => {
    const [origin, normal] = [new oc.gp_Pnt(0, 0, 0), new oc.gp_Dir(0, 0, 1)];
    const plane = new oc.gp_Pln(origin, normal);
    origin.delete();
    normal.delete();
    return plane;
  };
  // A closed polygon in z = 0, its edges joined (shared vertices).
  const polygonWire = (oc, points) => {
    const wire = new oc.BRepBuilderAPI_MakeWire();
    points.forEach((a, k) => wire.Add(segment(oc, a, points[(k + 1) % points.length])));
    const result = wire.Wire();
    wire.delete();
    return result;
  };

  // S1: a gap followed by an edge below the join tolerance. The dropped
  // edge's chord would swallow the gap; it is a bridge like any other, so a
  // 500 mm jump in a wire built without connectivity is refused.
  variantTest(
    "a gap before a trim below the join tolerance is refused like any other gap",
    async (oc) => {
      for (const tinyEnd of [
        [0.01, 500.01],
        [5, 505],
      ]) {
        const builder = new oc.TopoDS_Builder();
        const wire = new oc.TopoDS_Wire();
        builder.MakeWire(wire);
        for (const [a, b] of [
          [[0, 0], [1000, 0]],
          [[1000, 0], [1000, 1000]],
          [[1000, 1000], [0, 1000]],
          // a 500 mm gap, then the next edge
          [[0, 500], tinyEnd],
          [tinyEnd, [0, 0]],
        ])
          builder.Add(wire, segment(oc, a, b));
        const plane = xyPlane(oc);
        const maker = new oc.BRepBuilderAPI_MakeFace(plane, wire, true);
        const face = maker.Face();
        try {
          const part = extract(oc, face);
          const label = `edge to ${tinyEnd}`;
          expect(part.counts.faces, label).toBe(1);
          expect(infoCause(part.faceInfo[0]), label).toBe(CAUSE.trimDropped);
          expect(part.stats.failedFaces, label).toBe(1);
          // Lengths keep their significant digits (2e-7 mm tolerances).
          expect(part.diagnostics, label).toMatch(
            /trims 500(\.\d+)? mm apart, above the tolerance 3e-07 mm there; loop left open/
          );
        } finally {
          face.delete();
          maker.delete();
          plane.delete();
          wire.delete();
          builder.delete();
        }
      }
    }
  );

  // S2: a loop whose every trim is below the join tolerance is measured in
  // 3D. A 0.05 mm hole in a 1000 mm plate (tolerance 0.1 mm) is far above
  // the kernel's 1e-7 mm: the face is refused, not drawn without its hole.
  // Holes above the join tolerance are written as usual.
  variantTest(
    "a loop below the join tolerance but real in 3D refuses its face",
    async (oc) => {
      for (const diameter of [0.05, 0.15, 3e-8]) {
        const outer = polygonWire(oc, [
          [0, 0],
          [1000, 0],
          [1000, 1000],
          [0, 1000],
        ]);
        const maker = new oc.BRepBuilderAPI_MakeFace(outer, true);
        const [centre, axisDir] = [new oc.gp_Pnt(500, 500, 0), new oc.gp_Dir(0, 0, 1)];
        const axis = new oc.gp_Ax2(centre, axisDir);
        const circle = new oc.gp_Circ(axis, diameter / 2);
        const edge = new oc.BRepBuilderAPI_MakeEdge(circle).Edge();
        const hole = new oc.BRepBuilderAPI_MakeWire(edge).Wire();
        hole.Reverse();
        maker.Add(hole);
        const face = maker.Face();
        try {
          const part = extract(oc, face);
          const label = `hole ${diameter}`;
          if (diameter === 0.15) {
            expect(part.counts.loops, label).toBe(2);
            expectRecordsPerFace(part);
          } else if (diameter === 0.05) {
            expect(part.counts.loops, label).toBe(1);
            expect(infoCause(part.faceInfo[0]), label).toBe(CAUSE.wireDropped);
            expect(part.stats.failedFaces, label).toBe(1);
            expect(part.diagnostics, label).toMatch(
              /loop 0\.0707107 mm across, above the kernel's tolerance 1e-07 mm; face refused/
            );
          } else {
            // Within the kernel's own tolerance: dropped, and recorded.
            expect(part.counts.loops, label).toBe(1);
            expect(infoCause(part.faceInfo[0]), label).toBe(0);
            expect(part.faces[4] & FLAG.approximatedTrims, label).toBe(
              FLAG.approximatedTrims
            );
            expect(part.conformance.kernelClosure, label).toBeGreaterThan(0);
            expect(part.conformance.kernelClosure, label).toBeLessThanOrEqual(1e-7);
            expect(part.tolerance.trimApproximation, label).toBe(0);
            expect(part.diagnostics, label).toMatch(/loop dropped/);
          }
        } finally {
          face.delete();
          hole.delete();
          edge.delete();
          circle.delete();
          axis.delete();
          centre.delete();
          axisDir.delete();
          maker.delete();
          outer.delete();
        }
      }
    }
  );

  // S3: f32 margins in ulps of the written coordinates. A 10 mm face at
  // x = 5000 has a join tolerance of 1e-3 and an f32 spacing of 4.9e-4 there:
  // chords emitted just above 1.001 tol were written as degenerate. Every
  // threshold now carries 2 ulps, so the loop meets V5 on the f32 words.
  variantTest(
    "chords far from the origin stay above the join tolerance in f32",
    async (oc) => {
      for (const x of [0, 5000, 5000.0002, 5000.0003])
        for (const step of [0.000334, 0.0003338, 0.000501, 0.0005006]) {
          const count = Math.round(0.0124 / step);
          const steps = Array.from({ length: count + 1 }, (_, k) => [
            x + 0.1 + step * k,
            0,
          ]);
          const wire = polygonWire(oc, [
            [x, 0],
            ...steps,
            [x + 10, 0],
            [x + 10, 10],
            [x, 10],
          ]);
          const plane = xyPlane(oc);
          const maker = new oc.BRepBuilderAPI_MakeFace(plane, wire, true);
          const face = maker.Face();
          try {
            const part = extract(oc, face);
            expect(part.counts.faces).toBe(1);
            expect(part.conformance.degenerateTrimsDropped).toBeGreaterThan(0);
            expectRecordsPerFace(part);
          } finally {
            face.delete();
            maker.delete();
            plane.delete();
            wire.delete();
          }
        }
    }
  );

  // N4: a face with no wire on an unbounded surface has no finite record.
  variantTest("an untrimmed face on an unbounded surface is fatal", async (oc) => {
    const plane = xyPlane(oc);
    const maker = new oc.BRepBuilderAPI_MakeFace(plane);
    const face = maker.Face();
    try {
      const part = extract(oc, face);
      expect(part.counts.faces).toBe(1);
      expect(part.faces[4] & FLAG.untrimmed).toBe(FLAG.untrimmed);
      expect(infoCause(part.faceInfo[0])).toBe(CAUSE.noRecord);
      expect(part.stats.failedFaces).toBe(1);
      expect(part.diagnostics).toMatch(/face 0: untrimmed face on an unbounded surface/);
    } finally {
      face.delete();
      maker.delete();
      plane.delete();
    }
  });

  // A 1000 mm square plate (join tolerance 0.1 mm) with one hole wire.
  const plateWithHole = (oc, hole) => {
    const outer = polygonWire(oc, [
      [0, 0],
      [1000, 0],
      [1000, 1000],
      [0, 1000],
    ]);
    const maker = new oc.BRepBuilderAPI_MakeFace(outer, true);
    hole.Reverse();
    maker.Add(hole);
    const face = maker.Face();
    maker.delete();
    outer.delete();
    hole.delete();
    return face;
  };

  // A hole a little above the join tolerance, split into arcs that are all
  // below it, was written as a chord out and the same chord back: a sliver
  // with no area, so the hole vanished while a smaller one was refused. It is
  // refused too. A hole that keeps an area is an ordinary resolution edit.
  variantTest(
    "a hole that would collapse to a sliver refuses its face",
    async (oc) => {
      const refused = { loops: 1, cause: CAUSE.wireDropped };
      for (const [arcs, diameter, expected] of [
        [4, 0.08, refused],
        [4, 0.12, refused],
        [4, 0.18, refused],
        [8, 0.12, refused],
        [8, 0.18, { loops: 2, cause: 0, holeCurves: 4 }],
        [4, 0.3, { loops: 2, cause: 0, holeCurves: 4 }],
      ]) {
        const axis = new oc.gp_Ax2(
          new oc.gp_Pnt(500, 500, 0),
          new oc.gp_Dir(0, 0, 1)
        );
        const circle = new oc.gp_Circ(axis, diameter / 2);
        const maker = new oc.BRepBuilderAPI_MakeWire();
        for (let k = 0; k < arcs; k++)
          maker.Add(
            new oc.BRepBuilderAPI_MakeEdge(
              circle,
              (2 * Math.PI * k) / arcs,
              (2 * Math.PI * (k + 1)) / arcs
            ).Edge()
          );
        const face = plateWithHole(oc, maker.Wire());
        try {
          const part = extract(oc, face);
          const label = `${arcs} arcs, diameter ${diameter}`;
          expect(infoCause(part.faceInfo[0]), label).toBe(expected.cause);
          expect(part.counts.loops, label).toBe(expected.loops);
          if (expected.cause) {
            expect(part.stats.failedFaces, label).toBe(1);
            expect(part.diagnostics, label).toMatch(/face refused/);
          } else {
            expect(part.counts.curves, label).toBe(4 + expected.holeCurves);
            expectRecordsPerFace(part);
          }
        } finally {
          face.delete();
          circle.delete();
          axis.delete();
          maker.delete();
        }
      }
    }
  );

  // The same loss through an end move: a slot narrower than the join
  // tolerance, whose short ends are dropped. In a short slot, moving one
  // side's start onto the other's end folds the slot onto itself. In a long
  // one only the pieces at the ends move, and the slot is written.
  variantTest(
    "a slot whose sides an end move would join refuses its face",
    async (oc) => {
      for (const [width, length, cause] of [
        [0.04, 100, 0], // gaps within half the tolerance: written as it is
        [0.08, 100, 0],
        [0.08, 0.6, CAUSE.wireDropped],
        [0.2, 100, 0],
      ]) {
        const face = plateWithHole(
          oc,
          polygonWire(oc, [
            [450, 500],
            [450 + length, 500],
            [450 + length, 500 + width],
            [450, 500 + width],
          ])
        );
        try {
          const part = extract(oc, face);
          const label = `slot ${width} x ${length}`;
          expect(infoCause(part.faceInfo[0]), label).toBe(cause);
          expect(part.counts.loops, label).toBe(cause ? 1 : 2);
          if (cause)
            expect(part.diagnostics, label).toMatch(
              /collapses the loop to a sliver, .* above the kernel's tolerance 1e-07 mm; face refused/
            );
          else {
            expectRecordsPerFace(part);
            expect(
              Math.abs(loopAreas(part)[1]) / (width * length),
              label
            ).toBeCloseTo(1, 1);
          }
        } finally {
          face.delete();
        }
      }
    }
  );

  /** Signed (u, v) area of each written loop: a shoelace sum over `steps` chords a curve. */
  const loopAreas = (part, steps = 32) =>
    Array.from({ length: part.counts.loops }, (_, loop) => {
      const [first, count] = part.loops.slice(
        loop * LOOP_WORDS,
        loop * LOOP_WORDS + 2
      );
      const origin = trimCurvePoint(part, first, 0);
      let sum = 0;
      let last = [0, 0];
      for (let curve = first; curve < first + count; curve++)
        for (let i = 0; i <= steps; i++) {
          const [u, v] = trimCurvePoint(part, curve, i / steps);
          const point = [u - origin[0], v - origin[1]];
          sum += last[0] * point[1] - point[0] * last[1];
          last = point;
        }
      return sum / 2;
    });

  // An end move closes a gap of at most the join tolerance (0.1 mm here) by
  // moving one end of the next trim. A long trim is split four tolerances from
  // the joint and only that piece moves: moving the end of the whole trim
  // tilted it, and made a wedge of a 400 mm deep notch (half its area lost).
  variantTest("an end move does not tilt a long neighbour", async (oc) => {
    for (const width of [0.06, 0.08, 0.1]) {
      const wire = polygonWire(oc, [
        [0, 0],
        [500, 0],
        [500, 400],
        [500 + width, 400],
        [500 + width, 0],
        [1000, 0],
        [1000, 1000],
        [0, 1000],
      ]);
      const maker = new oc.BRepBuilderAPI_MakeFace(wire, true);
      const face = maker.Face();
      try {
        const part = extract(oc, face);
        const label = `notch ${width}`;
        expectRecordsPerFace(part);
        const kept = (1e6 - Math.abs(loopAreas(part)[0])) / (width * 400);
        expect(kept, label).toBeGreaterThan(0.95);
        expect(kept, label).toBeLessThan(1.05);
        // The edit itself is recorded as before.
        expect(part.tolerance.trimApproximation, label).toBeCloseTo(width, 6);
        expect(part.faces[4] & FLAG.approximatedTrims, label).toBe(
          FLAG.approximatedTrims
        );
      } finally {
        face.delete();
        maker.delete();
        wire.delete();
      }
    }
  });

  // The same for a Bezier neighbour, split exactly, and for the trim before
  // the joint, which moves when the next one is an arc.
  variantTest(
    "an end move splits a long Bezier, and the trim before an arc",
    async (oc) => {
      const tiny = 0.08;
      const plane = xyPlane(oc);
      const points = [
        [500 + tiny, 400],
        [600, 300],
        [450, 200],
        [500 + tiny, 0],
      ];
      const array = new oc.NCollection_Array1_gp_Pnt(1, 4);
      points.forEach(([x, y], k) =>
        array.SetValue(k + 1, new oc.gp_Pnt(x, y, 0))
      );
      const bezier = new oc.Geom_BezierCurve(array);
      const bezierSide = new oc.BRepBuilderAPI_MakeWire();
      for (const edge of [
        segment(oc, [0, 0], [500, 0]),
        segment(oc, [500, 0], [500, 400]),
        segment(oc, [500, 400], points[0]),
        new oc.BRepBuilderAPI_MakeEdge(bezier).Edge(),
        segment(oc, points[3], [1000, 0]),
        segment(oc, [1000, 0], [1000, 1000]),
        segment(oc, [1000, 1000], [0, 1000]),
        segment(oc, [0, 1000], [0, 0]),
      ])
        bezierSide.Add(edge);
      // The outline 0..1000, its right side a half circle that starts 0.08 mm
      // above the end of the bottom side.
      const circle = new oc.gp_Circ(
        new oc.gp_Ax2(new oc.gp_Pnt(1000, 500, 0), new oc.gp_Dir(0, 0, 1)),
        500 - tiny
      );
      const arcSide = new oc.BRepBuilderAPI_MakeWire();
      for (const edge of [
        segment(oc, [0, 0], [1000, 0]),
        segment(oc, [1000, 0], [1000, tiny]),
        new oc.BRepBuilderAPI_MakeEdge(
          circle,
          -Math.PI / 2,
          Math.PI / 2
        ).Edge(),
        segment(oc, [1000, 1000 - tiny], [0, 1000 - tiny]),
        segment(oc, [0, 1000 - tiny], [0, 0]),
      ])
        arcSide.Add(edge);
      // The Bezier's area to the right of x = 500 comes off the plate: the
      // integral of (x - 500) dy, exact for its four poles.
      let bulge = 0;
      const at = (t, k) =>
        points.reduce(
          (sum, p, i) =>
            sum + [1, 3, 3, 1][i] * t ** i * (1 - t) ** (3 - i) * p[k],
          0
        );
      for (let i = 0; i < 4000; i++) {
        const [a, b] = [i / 4000, (i + 1) / 4000];
        bulge += ((at(a, 0) + at(b, 0)) / 2 - 500) * (at(a, 1) - at(b, 1));
      }
      try {
        for (const [label, wire, curves] of [
          ["bezier", bezierSide.Wire(), 8],
          ["arc", arcSide.Wire(), 5],
        ]) {
          const maker = new oc.BRepBuilderAPI_MakeFace(plane, wire, true);
          const face = maker.Face();
          const part = extract(oc, face);
          expectRecordsPerFace(part);
          expect(part.conformance.degenerateTrimsDropped, label).toBe(1);
          // One trim dropped, one added by the split.
          expect(part.counts.curves, label).toBe(curves);
          if (label === "bezier") {
            // The move takes at most 0.1 mm over the 0.4 mm piece.
            const area = Math.abs(loopAreas(part, 4000)[0]);
            expect(Math.abs(area - (1e6 - bulge)), label).toBeLessThan(0.05);
          } else {
            // Only the piece at the joint moves: the split is on the side.
            const bottom = [0, 1, 2, 3, 4]
              .map((curve) => curveEnds(part, curve))
              .find(([a, b]) => a[0] === 0 && a[1] === 0 && b[0] > 900);
            expect(bottom[1][1]).toBe(0);
            expect(1000 - bottom[1][0]).toBeGreaterThan(0.3);
            expect(1000 - bottom[1][0]).toBeLessThan(0.7);
          }
          face.delete();
          maker.delete();
          wire.delete();
        }
      } finally {
        arcSide.delete();
        bezierSide.delete();
        circle.delete();
        bezier.delete();
        array.delete();
        plane.delete();
      }
    }
  );

  // A cylinder (join tolerance 0.1 mm both ways) with one small hole through
  // its wall, centred `offset` mm from the point at `angle`; the seam is at 0.
  // `outline` gives another hole's corners, in units of `size` from its centre.
  // The tool starts `depth` mm inside the wall.
  const squareOutline = [
    [-0.5, -0.5],
    [0.5, -0.5],
    [0.5, 0.5],
    [-0.5, 0.5],
  ];
  const drilledCylinder = (
    oc,
    { round, outline = squareOutline, size, angle, offset = 0, depth = 5 }
  ) => {
    const [radius, height] = [160, 1000];
    const from = radius - depth;
    const [c, s] = [Math.cos(angle), Math.sin(angle)];
    const at = (a, b) =>
      new oc.gp_Pnt(from * c - a * s, from * s + a * c, 500 + b);
    const direction = new oc.gp_Dir(c, s, 0);
    let tool;
    if (round) {
      tool = new oc.BRepPrimAPI_MakeCylinder(
        new oc.gp_Ax2(at(offset, 0), direction),
        size / 2,
        depth + 5
      ).Shape();
    } else {
      const corners = outline.map(([a, b]) => at(offset + a * size, b * size));
      const wire = new oc.BRepBuilderAPI_MakeWire();
      corners.forEach((p, k) =>
        wire.Add(
          new oc.BRepBuilderAPI_MakeEdge(
            p,
            corners[(k + 1) % corners.length]
          ).Edge()
        )
      );
      tool = new oc.BRepPrimAPI_MakePrism(
        new oc.BRepBuilderAPI_MakeFace(wire.Wire(), true).Face(),
        new oc.gp_Vec((depth + 5) * c, (depth + 5) * s, 0)
      ).Shape();
    }
    const [bodies, tools] = [
      new oc.NCollection_List_TopoDS_Shape(),
      new oc.NCollection_List_TopoDS_Shape(),
    ];
    bodies.Append(new oc.BRepPrimAPI_MakeCylinder(radius, height).Shape());
    tools.Append(tool);
    const cut = new oc.BRepAlgoAPI_Cut();
    cut.SetArguments(bodies);
    cut.SetTools(tools);
    cut.Build(new oc.Message_ProgressRange());
    const part = extract(oc, cut.Shape());
    const face = Array.from({ length: part.counts.faces }, (_, k) => k).find(
      (k) =>
        part.faces[k * FACE_WORDS] === KIND.cylinder &&
        Math.abs(
          asFloat(part.surfaces, part.faces[k * FACE_WORDS + 1] + 12) - radius
        ) < 1e-3
    );
    const [firstLoop, loopCount] = part.faces.slice(
      face * FACE_WORDS + 2,
      face * FACE_WORDS + 4
    );
    const written = loopAreas(part)
      .slice(firstLoop, firstLoop + loopCount)
      .reduce((sum, area) => sum + area, 0);
    return {
      part,
      face,
      cause: infoCause(part.faceInfo[face]),
      removed: 2 * Math.PI * radius * height - Math.abs(written) * radius,
      hole: (round ? Math.PI / 4 : 1) * size * size,
      tolerance: 1e-4 * 2 * Math.PI * radius,
    };
  };

  // A hole that crosses the seam is two notches in the outer loop, so the
  // area of that loop hardly changes when both are lost.
  variantTest(
    "a hole lost to the join tolerance is refused on the seam as off it",
    async (oc) => {
      for (const round of [false, true])
        for (const size of [0.05, 0.08])
          for (const angle of [0, 1]) {
            const { part, cause } = drilledCylinder(oc, { round, size, angle });
            const label = `${round ? "round" : "square"} ${size} at ${angle}`;
            expect(cause, label).toBe(CAUSE.wireDropped);
            expect(part.stats.failedFaces, label).toBe(1);
            expect(part.diagnostics, label).toMatch(/face refused/);
          }
    }
  );

  // The two notches are judged together: a hole the seam only grazes keeps
  // its area when the shallow notch is dropped, so it is drawn.
  variantTest(
    "a hole the seam grazes is drawn without its shallow notch",
    async (oc) => {
      const { part, cause, removed, hole } = drilledCylinder(oc, {
        round: true,
        size: 1,
        angle: 0,
        offset: 0.4985,
      });
      expect(cause).toBe(0);
      expect(part.conformance.degenerateTrimsDropped).toBeGreaterThan(0);
      expect(removed / hole).toBeGreaterThan(0.95);
      expect(removed / hole).toBeLessThan(1.05);
      expectRecordsPerFace(part);
    }
  );

  const diamondOutline = [
    [-0.5, 0],
    [0, -0.5],
    [0.5, 0],
    [0, 0.5],
  ];
  const triangleOutline = [
    [-0.5, 0],
    [0.5, -0.5],
    [0.5, 0.5],
  ];

  // A hole on the seam is drawn or refused as the same hole a radian away is,
  // and takes the same area. Its near edge is `past` mm over the seam.
  const expectLikeOffSeam = (oc, hole, past) => {
    const placed = { ...hole, offset: hole.size / 2 - past, depth: 65 };
    const on = drilledCylinder(oc, { ...placed, angle: 0 });
    const off = drilledCylinder(oc, { ...placed, angle: 1 });
    const label = `${hole.name} ${hole.size}, ${past} mm past the seam`;
    expect(on.cause, label).toBe(off.cause);
    // What V5 may take: a chord over the shallow notch and an end move each
    // side, all of them within the tolerance over a piece of four. Of a small
    // hole that is much, so at most 15% of its area.
    if (!on.cause)
      expect(Math.abs(on.removed - off.removed), label).toBeLessThan(
        Math.min(3 * on.tolerance * 4.01 * on.tolerance, 0.15 * off.removed)
      );
    return on;
  };

  // The trims of the shallow notch are dropped and none of the other's, so
  // only the shallow one was measured, all of it lost, and the face refused:
  // a hole of any size was, when its edge just crossed the seam.
  variantTest(
    "a hole whose edge just crosses the seam is drawn, whatever its size",
    async (oc) => {
      const diamond = { name: "diamond", outline: diamondOutline };
      const round = { name: "round", round: true };
      for (const [hole, offsets] of [
        [{ ...diamond, size: 120 }, [1e-6, 1e-5, 0.001, 0.04]],
        [{ ...diamond, size: 20 }, [1e-6, 1e-5, 0.001, 0.04]],
        [{ ...round, size: 20 }, [1e-5, 1e-4, 3e-4, 0.001]],
        [{ ...round, size: 5 }, [1e-5, 1e-4, 3e-4, 0.001]],
      ])
        for (const past of offsets) {
          const { part, cause } = expectLikeOffSeam(oc, hole, past);
          const label = `${hole.name} ${hole.size}, ${past}`;
          expect(cause, label).toBe(0);
          expect(part.conformance.degenerateTrimsDropped, label).toBeGreaterThan(
            0
          );
        }
    },
    60_000
  );

  // The class of the test above: any size, any place on or beside the seam.
  // Sizes from one to a few tolerances (0.1 to 0.4 mm) are left out: there the
  // written area, and up to two tolerances the outcome, depends on how the seam
  // cuts the trims.
  variantTest(
    "a hole on or beside the seam matches the same hole off it",
    async (oc) => {
      for (const shape of [
        { name: "round", round: true },
        { name: "square", outline: squareOutline },
        { name: "diamond", outline: diamondOutline },
        { name: "triangle", outline: triangleOutline },
      ])
        for (const size of [0.05, 0.08, 0.5, 1, 2, 5, 20, 120])
          for (const past of [
            -0.05,
            0,
            1e-5,
            1e-4,
            0.001,
            0.01,
            0.04,
            0.09,
            size / 2,
          ]) {
            if (past > size / 2) continue;
            const { cause } = expectLikeOffSeam(oc, { ...shape, size }, past);
            expect(cause, `${shape.name} ${size}, ${past}`).toBe(
              size < 0.1 ? CAUSE.wireDropped : 0
            );
          }
    },
    120_000
  );

  // A closed body with holes cut through one wall, and what they took of the
  // wall's area: over all its faces, for a hole can cut a wall in two. A hole
  // is its corners [a, b] in mm (across and along the axis), or a list of such
  // outlines and [a, b, radius] circles that are fused.
  const wallCut = (oc, body, holes, at, depth) => {
    const prism = (points) => {
      const wire = new oc.BRepBuilderAPI_MakeWire();
      const corners = points.map(([a, b]) => at.point(oc, a, b));
      corners.forEach((p, k) =>
        wire.Add(
          new oc.BRepBuilderAPI_MakeEdge(
            p,
            corners[(k + 1) % corners.length]
          ).Edge()
        )
      );
      const [x, y] = at.direction;
      return new oc.BRepPrimAPI_MakePrism(
        new oc.BRepBuilderAPI_MakeFace(wire.Wire(), true).Face(),
        new oc.gp_Vec(depth * x, depth * y, 0)
      ).Shape();
    };
    const [bodies, tools] = [
      new oc.NCollection_List_TopoDS_Shape(),
      new oc.NCollection_List_TopoDS_Shape(),
    ];
    bodies.Append(body);
    for (const hole of holes)
      for (const piece of typeof hole[0][0] === "number" ? [hole] : hole)
        tools.Append(
          typeof piece[0] === "number"
            ? new oc.BRepPrimAPI_MakeCylinder(
                new oc.gp_Ax2(
                  at.point(oc, piece[0], piece[1]),
                  new oc.gp_Dir(...at.direction, 0)
                ),
                piece[2],
                depth
              ).Shape()
            : prism(piece)
        );
    const cut = new oc.BRepAlgoAPI_Cut();
    cut.SetArguments(bodies);
    cut.SetTools(tools);
    cut.Build(new oc.Message_ProgressRange());
    return cut.Shape();
  };
  // `removed` from the written loops and `kernel` from the kernel's own faces.
  // `scale` is mm² a unit of (u, v) area where the holes are, `full` the whole
  // wall's area at that scale and `kernelFull` its real area.
  const wallRemoved = (
    oc,
    shape,
    { kind, full, kernelFull = full, scale, isWall = () => true }
  ) => {
    const part = extract(oc, shape);
    const faces = faceList(oc, shape);
    let [cause, area, kernelArea] = [0, 0, 0];
    const written = loopAreas(part);
    for (let face = 0; face < part.counts.faces; face++) {
      const [faceKind, offset, first, count] = part.faces.slice(
        face * FACE_WORDS,
        face * FACE_WORDS + 4
      );
      if (faceKind !== kind || !isWall(part, offset)) continue;
      cause ||= infoCause(part.faceInfo[face]);
      area += Math.abs(
        written.slice(first, first + count).reduce((sum, a) => sum + a, 0)
      );
      const properties = new oc.GProp_GProps();
      oc.BRepGProp.SurfaceProperties(faces[face], properties, false, false);
      kernelArea += Math.abs(properties.Mass());
      properties.delete();
    }
    return {
      part,
      cause,
      removed: full - area * scale,
      kernel: kernelFull - kernelArea,
    };
  };
  // The cylinder of the tests above (join tolerance 0.1 mm), the holes centred
  // at `angle`: 0 is on the seam, 1 is off it.
  const cylinderWithHoles = (oc, holes, angle) => {
    const [radius, height, from] = [160, 1000, 95];
    const [c, s] = [Math.cos(angle), Math.sin(angle)];
    const at = {
      direction: [c, s],
      point: (_, a, b) =>
        new oc.gp_Pnt(from * c - a * s, from * s + a * c, 500 + b),
    };
    const shape = wallCut(
      oc,
      new oc.BRepPrimAPI_MakeCylinder(radius, height).Shape(),
      holes,
      at,
      75
    );
    return wallRemoved(oc, shape, {
      kind: KIND.cylinder,
      full: 2 * Math.PI * radius * height,
      scale: radius,
      isWall: (part, offset) =>
        Math.abs(asFloat(part.surfaces, offset + 12) - radius) < 1e-3,
    });
  };
  const expectWallArea = (label, { cause, removed, kernel, part }) => {
    expect(cause, `${label}: ${part.diagnostics}`).toBe(0);
    expect(Math.abs(removed - kernel), label).toBeLessThan(
      0.02 * kernel + 0.06
    );
  };
  // The same outcome as the twin, `cause`, and the area the kernel has.
  const expectHolesLikeTwin = (label, on, off, cause) => {
    expect(on.cause, `${label}: ${on.part.diagnostics}`).toBe(cause);
    expect(off.cause, `${label}, off the seam`).toBe(cause);
    if (!cause) for (const holes of [on, off]) expectWallArea(label, holes);
  };
  /** A bar 30 mm from the seam with a tooth to each of `tips` mm past it. */
  const comb = (
    tips,
    flat = false,
    { tooth = 20, gap = 20, back = 10 } = {}
  ) => {
    const points = [[30, 0]];
    tips.forEach((tip, k) => {
      const b = k * (tooth + gap);
      points.push([back, b]);
      if (flat) points.push([-tip, b + tooth * 0.3], [-tip, b + tooth * 0.7]);
      else points.push([-tip, b + tooth / 2]);
      points.push([back, b + tooth]);
    });
    points.push([30, tips.length * (tooth + gap) - gap]);
    return points;
  };
  const squareAt = (size, a, b) =>
    squareOutline.map(([x, y]) => [a + x * size, b + y * size]);

  // A hole that crosses the seam more than once: each part past the seam lies
  // between its own pair of seam edges, and the rest of the hole between the
  // outer two. They are one hole, and only its whole area says what is lost.
  variantTest(
    "a hole with several parts over the seam is drawn",
    async (oc) => {
      const cases = [];
      for (const past of [1e-5, 0.001, 0.02, 0.04, 0.09, 1]) {
        cases.push(
          [`two teeth, ${past}`, [comb([past, past])]],
          [`three flat teeth, ${past}`, [comb([past, past, past], true)]],
          [`a shallow and two deep teeth, ${past}`, [comb([past, 5, 5])]],
          [
            `B with round lobes, ${past}`,
            [
              [
                [10 - past, -10.5, 10],
                [10 - past, 10.5, 10],
                [
                  [10, -20],
                  [30, -20],
                  [30, 20],
                  [10, 20],
                ],
              ],
            ],
          ],
          [
            `S over the seam both ways, ${past}`,
            [
              [
                [-past, 0],
                [20, -10],
                [20, -60],
                [-20, -60],
                [-20, -80],
                [40, -80],
                [40, 40],
                [20, 40],
              ],
            ],
          ]
        );
      }
      for (const [label, holes] of cases)
        expectHolesLikeTwin(
          label,
          cylinderWithHoles(oc, holes, 0),
          cylinderWithHoles(oc, holes, 1),
          0
        );
    },
    60_000
  );

  // The class: one to three random holes on one seam, each with one to four
  // teeth of any reach, from either side.
  variantTest(
    "random combs on the seam match the same combs off it",
    async (oc) => {
      let seed = 9;
      const random = () => {
        seed = (seed * 48271) % 2147483647;
        return seed / 2147483647;
      };
      const pick = (list) => list[Math.floor(random() * list.length)];
      for (let round = 0; round < 60; round++) {
        const holes = [];
        let b = -200;
        for (let k = 0; k < 1 + (round % 3); k++) {
          const tips = Array.from(
            { length: 1 + Math.floor(random() * 4) },
            () =>
              pick([
                1e-6, 1e-5, 1e-4, 0.001, 0.01, 0.03, 0.049, 0.06, 0.09, 0.5, 3,
              ])
          );
          const options = {
            tooth: pick([0.5, 2, 8]),
            gap: 1 + 5 * random(),
            back: 0.5 + 8 * random(),
          };
          const side = random() < 0.5 ? -1 : 1;
          const points = comb(tips, random() < 0.4, options);
          holes.push(points.map(([x, y]) => [side * x, y + b]));
          b += points.at(-1)[1] + 5;
        }
        const on = cylinderWithHoles(oc, holes, 0);
        expectWallArea(`round ${round}, off`, cylinderWithHoles(oc, holes, 1));
        // The Boolean can make a face or a loop of its own of the part past the
        // seam. When that is all below the tolerance, it is refused as ever.
        if (/every trim below the join tolerance/.test(on.part.diagnostics))
          expect(on.part.diagnostics, `${round}`).not.toMatch(
            /hole on the seam/
          );
        else expectWallArea(`round ${round}`, on);
      }
    },
    120_000
  );

  // Holes are judged one by one, however they share the seam. When the piece
  // of the seam between two of them is itself below the tolerance, one chord
  // can stand in for trims of both.
  variantTest(
    "a tiny hole beside a large one on the seam is refused as off it",
    async (oc) => {
      const large = squareAt(120, 0, 0);
      const grazing = [-90, 0, 90].map((b) => [
        [-0.04, b],
        [20, b - 20],
        [40, b],
        [20, b + 20],
      ]);
      for (const size of [0.02, 0.05, 0.08])
        for (const [label, holes] of [
          ...[0.02, 0.05, 0.09, 0.15, 1].map((gap) => [
            `gap ${gap}`,
            [large, squareAt(size, 0, 60 + gap + size / 2)],
          ]),
          ["below", [large, squareAt(size, 0, -60.05 - size / 2)]],
          ["beside grazing holes", [...grazing, squareAt(size, 0, 200)]],
        ])
          expectHolesLikeTwin(
            `${size}, ${label}`,
            cylinderWithHoles(oc, holes, 0),
            cylinderWithHoles(oc, holes, 1),
            CAUSE.wireDropped
          );
      // Without the tiny hole, or with one of a visible size, all are drawn.
      for (const holes of [
        grazing,
        [large, squareAt(1, 0, 60.55)],
        [large, squareAt(1, 0, 62), squareAt(5, 2.4, -70)],
      ])
        expectHolesLikeTwin(
          "drawn",
          cylinderWithHoles(oc, holes, 0),
          cylinderWithHoles(oc, holes, 1),
          0
        );
    },
    60_000
  );

  // A torus has a seam in each direction, and they cross on its outer equator
  // at angle 0. The twin is a radian away: off the u seam, still on the v seam.
  variantTest(
    "holes on both seams of a torus are judged as off them",
    async (oc) => {
      const [major, minor] = [100, 30];
      const torus = (holes, angle) => {
        const direction = [Math.cos(angle), Math.sin(angle)];
        const at = {
          direction,
          point: (_, a, b) =>
            new oc.gp_Pnt(
              110 * direction[0] - a * direction[1],
              110 * direction[1] + a * direction[0],
              b
            ),
        };
        return wallRemoved(
          oc,
          wallCut(
            oc,
            new oc.BRepPrimAPI_MakeTorus(major, minor).Shape(),
            holes,
            at,
            40
          ),
          {
            kind: KIND.torus,
            full: 4 * Math.PI ** 2 * (major + minor) * minor,
            kernelFull: 4 * Math.PI ** 2 * major * minor,
            scale: (major + minor) * minor,
          }
        );
      };
      const flip = (points) => points.map(([a, b]) => [b, a]);
      for (const past of [1e-5, 0.001, 0.02, 0.5]) {
        const teeth = comb([past, past], false, {
          tooth: 3,
          gap: 3,
          back: 3,
        }).map(([a, b]) => [Math.min(a, 12), b + 1]);
        for (const [label, hole] of [
          ["corner over both seams", squareAt(2, 1 - past, 1 - past)],
          [
            "cuts the corner",
            [
              [-past, 4],
              [4, -past],
              [8, 4],
              [4, 8],
            ],
          ],
          ["two teeth over the u seam", teeth],
          ["two teeth over the v seam", flip(teeth)],
        ])
          expectHolesLikeTwin(
            `${label}, ${past}`,
            torus([hole], 0),
            torus([hole], 1),
            0
          );
      }
      // Within the tolerance both ways (0.013 mm in v): on the crossing of the
      // seams a chord keeps half of each notch, and the hole is still refused.
      const tiny = [
        [-0.02, -0.003],
        [0.02, -0.003],
        [0.02, 0.003],
        [-0.02, 0.003],
      ];
      expectHolesLikeTwin(
        "tiny",
        torus([tiny], 0),
        torus([tiny], 1),
        CAUSE.wireDropped
      );
    },
    60_000
  );

  // A square hole on the seam a little above the tolerance: its two end moves
  // tilted the 500 mm seam sides, 30 to 40 mm² for a hole of 0.02 mm².
  variantTest(
    "a hole on the seam does not tilt the seam's sides",
    async (oc) => {
      for (const size of [0.12, 0.16]) {
        const { part, face, cause, removed, hole, tolerance } = drilledCylinder(oc, {
          round: false,
          size,
          angle: 0,
        });
        const label = `hole ${size}`;
        expect(cause, label).toBe(0);
        // Two end moves, each at most the tolerance over a piece of four.
        expect(Math.abs(removed - hole), label).toBeLessThan(
          2 * tolerance * 4.01 * tolerance
        );
        expect(removed, label).toBeGreaterThan(0.1 * hole);
        // The drilled face meets V5. (The hole's own walls are 0.12 mm wide and
        // bounded by arcs of radius 160, whose f32 ends are coarser than that
        // face's join tolerance, so expectRecordsPerFace does not apply.)
        const [first, count] = part.loops.slice(
          part.faces[face * FACE_WORDS + 2] * LOOP_WORDS
        );
        for (let curve = first; curve < first + count; curve++) {
          const [u0, u1, v0, v1] = curveBox(part, curve);
          const end = curveEnds(part, curve)[1];
          const next = curveEnds(
            part,
            curve + 1 < first + count ? curve + 1 : first
          )[0];
          const [tolU, tolV] = [tolerance / 160, 0.1];
          expect(u1 - u0 > tolU || v1 - v0 > tolV, label).toBe(true);
          expect(Math.abs(end[0] - next[0]), label).toBeLessThanOrEqual(tolU);
          expect(Math.abs(end[1] - next[1]), label).toBeLessThanOrEqual(tolV);
        }
      }
    }
  );

  // A sphere cap whose wire lacks its degenerated pole edge: the gap at the
  // pole is the face's whole u range, over half the period, but one point in
  // 3D. It is bridged; the half-period guard is for jumps across a seam.
  variantTest(
    "a pole without its degenerated edge is bridged",
    async (oc) => {
      const axes = new oc.gp_Ax3(
        new oc.gp_Pnt(0, 0, 0),
        new oc.gp_Dir(0, 0, 1)
      );
      const sphere = new oc.gp_Sphere(axes, 10);
      for (const u1 of [2 * Math.PI, 4]) {
        const maker = new oc.BRepBuilderAPI_MakeFace(
          sphere,
          0,
          u1,
          0.5,
          Math.PI / 2
        );
        const full = maker.Face();
        const builder = new oc.TopoDS_Builder();
        const wire = new oc.TopoDS_Wire();
        builder.MakeWire(wire);
        const explorer = new oc.TopExp_Explorer(
          full,
          oc.TopAbs_ShapeEnum.TopAbs_EDGE,
          oc.TopAbs_ShapeEnum.TopAbs_SHAPE
        );
        let removed = 0;
        for (; explorer.More(); explorer.Next()) {
          const edge = oc.TopoDS.Edge(explorer.Current());
          if (oc.BRep_Tool.Degenerated(edge)) removed++;
          else builder.Add(wire, edge);
        }
        const bare = full.EmptyCopied();
        builder.Add(bare, wire);
        const face = oc.TopoDS.Face(bare);
        try {
          const label = `u to ${u1}`;
          expect(removed, label).toBe(1);
          const part = extract(oc, face);
          expect(part.conformance.loopGapsClosed, label).toBe(1);
          expect(part.conformance.kernelClosure, label).toBeLessThan(1e-7);
          expect(part.tolerance.trimApproximation, label).toBe(0);
          expect(part.faces[4] & FLAG.approximatedTrims, label).toBe(
            FLAG.approximatedTrims
          );
          expectRecordsPerFace(part);
        } finally {
          face.delete();
          explorer.delete();
          wire.delete();
          builder.delete();
          full.delete();
          maker.delete();
        }
      }
      sphere.delete();
      axes.delete();
    }
  );

  // A kernel pcurve approximation still above the 1e-3 mm ceiling after its
  // one refinement is admitted, recorded in word 6 and named in a line.
  variantTest(
    "a conversion above the ceiling is recorded and named",
    async (oc) => {
      const size = 1e5;
      const poles = [0, 1, -1, 1, -1, 1, 0].map((y, k) => [
        (size * k) / 6,
        size * y,
      ]);
      const array = new oc.NCollection_Array1_gp_Pnt(1, poles.length);
      poles.forEach(([x, y], k) =>
        array.SetValue(k + 1, new oc.gp_Pnt(x, y, 0))
      );
      const curve = new oc.Geom_BezierCurve(array);
      const wire = new oc.BRepBuilderAPI_MakeWire();
      wire.Add(new oc.BRepBuilderAPI_MakeEdge(curve).Edge());
      wire.Add(segment(oc, [size, 0], [size, -3 * size]));
      wire.Add(segment(oc, [size, -3 * size], [0, -3 * size]));
      wire.Add(segment(oc, [0, -3 * size], [0, 0]));
      const plane = xyPlane(oc);
      const maker = new oc.BRepBuilderAPI_MakeFace(plane, wire.Wire(), true);
      const face = maker.Face();
      try {
        const part = extract(oc, face);
        expect(part.stats.approximatedCurves).toBe(16);
        expect(part.tolerance.trimApproximation).toBeGreaterThan(1e-3);
        expect(part.conformance.kernelClosure).toBe(0);
        expect(part.diagnostics).toMatch(
          /^face 0 pcurve: approximated within [\d.]+ mm, above the 1e-3 mm ceiling/
        );
        // Not fatal: the face is written.
        expect(infoCause(part.faceInfo[0])).toBe(0);
        expect(part.stats.failedFaces).toBe(0);
      } finally {
        face.delete();
        maker.delete();
        plane.delete();
        wire.delete();
        curve.delete();
        array.delete();
      }
    }
  );
}

// The writer's bytes for a 10 x 20 x 30 box are pinned (fixtures/face-table/
// box-10x20x30.tfn2), so a layout or content change shows here and the
// consumer's decoder (Tau's @taucad/occt-core) can test against the same
// bytes. The face and edge id sections are shape hashes, which depend on the
// session, so their contents are compared to the mesh ids by the box test
// above instead. Regenerate with `UPDATE_GOLDEN=1 pnpm test` after a deliberate
// change, which also bumps header word 1 when the layout changes.
const goldenPath = join(fixtureDir, "box-10x20x30.tfn2");
for (const runtime of runtimes) {
  test(`${runtime.name}: a box's part buffer equals the golden bytes`, async () => {
    const oc = await runtime.initialize(runtime.wasmPath);
    const box = new oc.BRepPrimAPI_MakeBox(10, 20, 30);
    const shape = box.Shape();
    try {
      const part = extract(oc, shape);
      const masked = (bytes) => {
        const copy = new Uint8Array(bytes);
        const view = new DataView(copy.buffer);
        for (const index of [9, 10]) {
          const offset = view.getUint32((4 + index * 2) * 4, true);
          const length = view.getUint32((5 + index * 2) * 4, true);
          copy.fill(0, offset, offset + length);
        }
        return copy;
      };
      if (process.env.UPDATE_GOLDEN && runtime.name === "single")
        writeFileSync(goldenPath, masked(part.bytes));
      const golden = new Uint8Array(readFileSync(goldenPath));
      expect(part.bytes.length).toBe(golden.length);
      expect(Buffer.from(masked(part.bytes)).equals(Buffer.from(golden))).toBe(
        true
      );
    } finally {
      shape.delete();
      box.delete();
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
  try {
    const first = extract(oc, shape).bytes;
    expect(new DataView(first.buffer).getUint32(0, true)).toBe(TFN2);
    expect(Array.from(extract(oc, shape).bytes)).toEqual(Array.from(first));
  } finally {
    shape.delete();
    box.delete();
  }
});

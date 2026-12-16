// BRep face-table extractor for Tau's field renderer (brep-wgsl-field-rendering
// blueprint, Appendix A as amended by S2, Gate G1 ruling 8 and S6).
//
// `ReplicadFaceTableExtractor::extract(shape, linearTolerance,
// angularTolerance, partIndex)` walks one evaluated shape and returns, in one
// call, every per-part section of the face table as one malloc'd byte buffer
// behind a small fixed header. The JavaScript side copies it out once, then
// adds the TFT0 prefix, the JSON header and the top-level sections (instance
// hierarchy and palette), which depend on every part of a model.
//
// Buffer layout (little-endian 32-bit words unless stated):
//   bytes 0..127   u32[32]: 0 magic 'TFN1', 1 version (1), 2 header bytes
//                  (256), 3 section count (10), 4..23 {offset, length} in bytes
//                  from the buffer start per section, 24 faceCount,
//                  25 edgeCount, 26 nodeCount, 27 bezierPatches,
//                  28 approximatedCurves, 29 fittedSurfaces, 30 failures,
//                  31 reserved (0)
//   bytes 128..255 f64[16]: 0..5 part bounds (min xyz, max xyz) from the
//                  hierarchy root, 6 largest trim approximation error
//                  (parameter units), 7 largest surface fit error (mm),
//                  8 internal or external edges skipped, 9 slit edges
//                  skipped, 10 wires skipped (internal, external or empty),
//                  11 loops kept in explorer order (wire explorer incomplete),
//                  12..15 reserved (0)
//   sections, each 4-byte aligned, in this order:
//     0 faces      16 words per face (Appendix A face record)
//     1 surfaces   f32 records
//     2 loops      mixed u32/f32 trim loops
//     3 edges      mixed u32/f32 edge polylines
//     4 nodes      8 words per hierarchy node
//     5 faceRefs   u32 face ordinals in leaf order
//     6 faceBoxes  6 f32 per face (S6 addition, G1 ruling 8)
//     7 faceIds    i32 Replicad shape hash per face (mesh faceGroups ids)
//     8 edgeIds    i32 Replicad shape hash per edge (mesh edgeGroups ids)
//     9 diagnostics UTF-8 text, one line per failure (not a table section)
//
// Faces are walked in `TopExp_Explorer(FACE)` order, the order of
// `ReplicadExtractFaceMesh`, so the face ordinal equals the index into the
// mesh's faceGroups whenever every face meshes. Edges are numbered in the order
// of `ReplicadVisitRenderableEdges` (first occurrence under faces in face
// order, then free edges), deduplicated with orientation-free shape equality.
//
// Records follow the S2 spike's arithmetic so tables stay byte-comparable with
// its fixtures. Where the spike had to work around missing bindings, this file
// uses the OCCT classes directly (gp_Cone, gp_Torus,
// GeomConvert_BSplineSurfaceToBezierSurface, BRepTools_WireExplorer,
// BRep_Tool::CurveOnSurface). Two deliberate content changes from S2:
//   - trim curves of a wire come in connected order from BRepTools_WireExplorer
//     (explorer order only when the wire explorer cannot reach every edge);
//   - INTERNAL and EXTERNAL edges and wires are not trims and are skipped, and
//     a non-seam edge used twice in one wire with opposite orientations (a
//     slit) is skipped too. S6 found that an internal edge written as a
//     one-curve loop flips the even-odd inside test.

#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepBndLib.hxx>
#include <BRepTools.hxx>
#include <BRepTools_WireExplorer.hxx>
#include <BRep_Tool.hxx>
#include <Bnd_Box.hxx>
#include <GCPnts_TangentialDeflection.hxx>
#include <Geom2dAdaptor_Curve.hxx>
#include <Geom2dConvert_ApproxCurve.hxx>
#include <Geom2dConvert_BSplineCurveToBezierCurve.hxx>
#include <Geom2d_BSplineCurve.hxx>
#include <Geom2d_BezierCurve.hxx>
#include <Geom2d_Curve.hxx>
#include <GeomAbs_CurveType.hxx>
#include <GeomAbs_SurfaceType.hxx>
#include <GeomConvert.hxx>
#include <GeomConvert_BSplineCurveToBezierCurve.hxx>
#include <GeomConvert_BSplineSurfaceToBezierSurface.hxx>
#include <Geom_BSplineCurve.hxx>
#include <Geom_BSplineSurface.hxx>
#include <Geom_BezierCurve.hxx>
#include <Geom_BezierSurface.hxx>
#include <NCollection_Array1.hxx>
#include <NCollection_IndexedMap.hxx>
#include <Standard_Failure.hxx>
#include <TopExp_Explorer.hxx>
#include <TopTools_ShapeMapHasher.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Edge.hxx>
#include <TopoDS_Face.hxx>
#include <TopoDS_Iterator.hxx>
#include <TopoDS_Wire.hxx>
#include <gp_Ax1.hxx>
#include <gp_Ax3.hxx>
#include <gp_Circ2d.hxx>
#include <gp_Cone.hxx>
#include <gp_Cylinder.hxx>
#include <gp_Pln.hxx>
#include <gp_Sphere.hxx>
#include <gp_Torus.hxx>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <stdexcept>
#include <string>
#include <vector>

// The helpers live in an anonymous namespace so the binding generator, which
// binds every named class it finds in the custom code, leaves them alone.
namespace {
namespace replicad_face_table {

constexpr uint32_t kNone = 0xFFFFFFFFu;
constexpr uint32_t kKindPlane = 0;
constexpr uint32_t kKindCylinder = 1;
constexpr uint32_t kKindCone = 2;
constexpr uint32_t kKindSphere = 3;
constexpr uint32_t kKindTorus = 4;
constexpr uint32_t kKindExtrusion = 5;
constexpr uint32_t kKindRevolution = 6;
constexpr uint32_t kKindBezierSet = 7;
constexpr uint32_t kCurveLine = 0;
constexpr uint32_t kCurveArc = 1;
constexpr uint32_t kCurveBezier = 2;
constexpr uint32_t kFlagReversed = 1;
constexpr uint32_t kFlagClosedU = 2;
constexpr uint32_t kFlagClosedV = 4;
constexpr uint32_t kFlagUntrimmed = 8;

// A section as 32-bit words; f() stores the value as the nearest f32, which is
// what JavaScript's Math.fround (and so the S2 writer) does.
struct Words {
  std::vector<uint32_t> data;
  void u(uint32_t value) { data.push_back(value); }
  void f(double value) {
    const float single = static_cast<float>(value);
    uint32_t bits;
    std::memcpy(&bits, &single, sizeof(bits));
    data.push_back(bits);
  }
  uint32_t size() const { return static_cast<uint32_t>(data.size()); }
  void append(const Words& other) {
    data.insert(data.end(), other.data.begin(), other.data.end());
  }
};

struct Vec3 {
  double x, y, z;
};

inline Vec3 vsub(const Vec3& a, const Vec3& b) { return {a.x - b.x, a.y - b.y, a.z - b.z}; }
inline Vec3 vadd(const Vec3& a, const Vec3& b) { return {a.x + b.x, a.y + b.y, a.z + b.z}; }
inline Vec3 vmul(const Vec3& a, double s) { return {a.x * s, a.y * s, a.z * s}; }
inline double vdot(const Vec3& a, const Vec3& b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
inline Vec3 vcross(const Vec3& a, const Vec3& b) {
  return {a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x};
}

// Math.hypot as V8 computes it (scale by the largest magnitude, Kahan sum), so
// derived frames round exactly as the S2 spike's did.
inline double jsHypot3(double a, double b, double c) {
  const double values[3] = {std::fabs(a), std::fabs(b), std::fabs(c)};
  double max = 0;
  for (double v : values) {
    if (std::isinf(v)) return INFINITY;
    if (std::isnan(v)) return NAN;
    max = std::max(max, v);
  }
  if (max == 0) return 0;
  double sum = 0;
  double compensation = 0;
  for (double v : values) {
    const double n = v / max;
    const double summand = n * n - compensation;
    const double preliminary = sum + summand;
    compensation = (preliminary - sum) - summand;
    sum = preliminary;
  }
  return std::sqrt(sum) * max;
}
inline double vlen(const Vec3& a) { return jsHypot3(a.x, a.y, a.z); }
inline Vec3 vunit(const Vec3& a) { return vmul(a, 1 / vlen(a)); }

inline Vec3 toVec(const gp_Pnt& p) { return {p.X(), p.Y(), p.Z()}; }
inline Vec3 toVec(const gp_Dir& d) { return {d.X(), d.Y(), d.Z()}; }

struct Frame {
  Vec3 origin, x, y, z;
};

inline Frame frameOf(const gp_Ax3& ax) {
  return {toVec(ax.Location()), toVec(ax.XDirection()), toVec(ax.YDirection()), toVec(ax.Direction())};
}

inline void writeFrame(Words& w, const Frame& frame) {
  for (const Vec3* v : {&frame.origin, &frame.x, &frame.y, &frame.z}) {
    w.f(v->x);
    w.f(v->y);
    w.f(v->z);
  }
}

// Thrown when a surface class has no exact record, so the caller fits it.
struct NoExactPath : std::runtime_error {
  using std::runtime_error::runtime_error;
};

struct Stats {
  uint32_t bezierPatches = 0;
  uint32_t approximatedCurves = 0;
  uint32_t fittedSurfaces = 0;
  double maxApproxError2d = 0;
  double maxSurfaceFitErrorMm = 0;
  double skippedInternalEdges = 0;
  double skippedSlitEdges = 0;
  double skippedWires = 0;
  double unorderedLoops = 0;
  std::vector<std::string> failures;
};

inline std::string describe(const Standard_Failure& failure) {
  const char* message = failure.what();
  return std::string(failure.ExceptionType()) + (message && *message ? std::string(": ") + message : "");
}

// ---------------------------------------------------------------- surfaces

// A Geom_BSplineSurface (an owned copy) as rational Bézier patches in the
// face's own (u, v) space. Same segmentation rule as the S2 spike, then
// GeomConvert_BSplineSurfaceToBezierSurface does the knot insertion.
inline void writeBSplineAsPatches(Words& w, Handle(Geom_BSplineSurface) bs, const double box[4], Stats& stats) {
  if (bs->IsUPeriodic()) bs->SetUNotPeriodic();
  if (bs->IsVPeriodic()) bs->SetVNotPeriodic();
  double bu1, bu2, bv1, bv2;
  bs->Bounds(bu1, bu2, bv1, bv2);
  const double u0 = std::max(box[0], bu1);
  const double u1 = std::min(box[1], bu2);
  const double v0 = std::max(box[2], bv1);
  const double v1 = std::min(box[3], bv2);
  if (u1 - u0 > 1e-9 && v1 - v0 > 1e-9 &&
      (u0 > bu1 + 1e-9 || u1 < bu2 - 1e-9 || v0 > bv1 + 1e-9 || v1 < bv2 - 1e-9)) {
    bs->Segment(u0, u1, v0, v1, 1e-9, 1e-9);
  }
  const bool rational = bs->IsURational() || bs->IsVRational();
  const int degU = bs->UDegree();
  const int degV = bs->VDegree();

  GeomConvert_BSplineSurfaceToBezierSurface converter(bs);
  const int nu = converter.NbUPatches();
  const int nv = converter.NbVPatches();
  NCollection_Array1<double> uKnots(1, nu + 1);
  NCollection_Array1<double> vKnots(1, nv + 1);
  converter.UKnots(uKnots);
  converter.VKnots(vKnots);

  writeFrame(w, {{0, 0, 0}, {1, 0, 0}, {0, 1, 0}, {0, 0, 1}});
  w.f(degU);
  w.f(degV);
  w.f(rational ? 1 : 0);
  w.f(nu * nv);
  for (int pi = 1; pi <= nu; pi++) {
    for (int pj = 1; pj <= nv; pj++) {
      Handle(Geom_BezierSurface) patch = converter.Patch(pi, pj);
      if (patch->UDegree() != degU || patch->VDegree() != degV) {
        throw NoExactPath("Bezier patch degree differs from the B-spline degree");
      }
      w.f(uKnots(pi));
      w.f(uKnots(pi + 1));
      w.f(vKnots(pj));
      w.f(vKnots(pj + 1));
      for (int a = 1; a <= degU + 1; a++) {
        for (int c = 1; c <= degV + 1; c++) {
          const gp_Pnt p = patch->Pole(a, c);
          const double weight = rational ? patch->Weight(a, c) : 1;
          w.f(p.X() * weight);
          w.f(p.Y() * weight);
          w.f(p.Z() * weight);
          w.f(weight);
        }
      }
    }
  }
  stats.bezierPatches += static_cast<uint32_t>(nu * nv);
}

// A 3D curve over [t0, t1] as rational Bézier segments (extrusion and
// revolution profiles). Only classes whose own parameter survives the
// conversion are exact: lines, B-splines and Béziers.
struct CurveChain {
  int degree = 1;
  bool rational = false;
  std::vector<double> t0, t1;
  std::vector<std::vector<double>> cps;  // (degree + 1) x (x*w, y*w, z*w, w)
};

inline CurveChain chainOf(const Handle(Adaptor3d_Curve)& curve, double t0, double t1) {
  CurveChain chain;
  const GeomAbs_CurveType type = curve->GetType();
  if (type == GeomAbs_Line) {
    const gp_Pnt a = curve->Value(t0);
    const gp_Pnt b = curve->Value(t1);
    chain.degree = 1;
    chain.t0.push_back(t0);
    chain.t1.push_back(t1);
    chain.cps.push_back({a.X(), a.Y(), a.Z(), 1, b.X(), b.Y(), b.Z(), 1});
    return chain;
  }
  Handle(Geom_BSplineCurve) bs;
  if (type == GeomAbs_BSplineCurve) {
    bs = Handle(Geom_BSplineCurve)::DownCast(curve->BSpline()->Copy());
  } else if (type == GeomAbs_BezierCurve) {
    bs = GeomConvert::CurveToBSplineCurve(curve->Bezier(), Convert_TgtThetaOver2);
  } else {
    throw NoExactPath("basis curve has no exact path");
  }
  if (bs->IsPeriodic()) bs->SetNotPeriodic();
  if (t0 > bs->FirstParameter() + 1e-12 || t1 < bs->LastParameter() - 1e-12) bs->Segment(t0, t1, 1e-12);
  chain.degree = bs->Degree();
  chain.rational = bs->IsRational();
  GeomConvert_BSplineCurveToBezierCurve converter(bs);
  const int arcs = converter.NbArcs();
  NCollection_Array1<double> knots(1, arcs + 1);
  converter.Knots(knots);
  for (int k = 1; k <= arcs; k++) {
    Handle(Geom_BezierCurve) arc = converter.Arc(k);
    std::vector<double> cps;
    for (int j = 1; j <= arc->NbPoles(); j++) {
      const gp_Pnt p = arc->Pole(j);
      const double weight = chain.rational ? arc->Weight(j) : 1;
      cps.insert(cps.end(), {p.X() * weight, p.Y() * weight, p.Z() * weight, weight});
    }
    chain.t0.push_back(knots(k));
    chain.t1.push_back(knots(k + 1));
    chain.cps.push_back(std::move(cps));
  }
  return chain;
}

inline Vec3 chainAt(const CurveChain& chain, double t) {
  size_t g = chain.t0.size() - 1;
  for (size_t k = 0; k < chain.t0.size(); k++) {
    if (t >= chain.t0[k] - 1e-9 && t <= chain.t1[k] + 1e-9) {
      g = k;
      break;
    }
  }
  const double s = (t - chain.t0[g]) / (chain.t1[g] - chain.t0[g]);
  const std::vector<double>& cps = chain.cps[g];
  double x = 0, y = 0, z = 0, w = 0;
  for (int j = 0; j <= chain.degree; j++) {
    double b = 1;
    for (int i = 1; i <= j; i++) b = (b * (chain.degree - j + i)) / i;
    b *= std::pow(s, j) * std::pow(1 - s, chain.degree - j);
    x += b * cps[j * 4];
    y += b * cps[j * 4 + 1];
    z += b * cps[j * 4 + 2];
    w += b * cps[j * 4 + 3];
  }
  return {x / w, y / w, z / w};
}

inline void writeChain(Words& w, const CurveChain& chain) {
  w.f(static_cast<double>(chain.t0.size()));
  w.f(chain.degree);
  w.f(chain.rational ? 1 : 0);
  for (size_t k = 0; k < chain.t0.size(); k++) {
    w.f(chain.t0[k]);
    w.f(chain.t1[k]);
    for (double c : chain.cps[k]) w.f(c);
  }
}

inline Vec3 perpendicular(const Vec3& z) {
  const Vec3 t = std::fabs(z.x) < 0.9 ? Vec3{1, 0, 0} : Vec3{0, 1, 0};
  return vunit(vsub(t, vmul(z, vdot(t, z))));
}

template <typename Model>
double worstOffKernel(const BRepAdaptor_Surface& adaptor, const double box[4], const Model& model) {
  double worst = 0;
  const double samples[3][2] = {{0.25, 0.3}, {0.5, 0.5}, {0.8, 0.7}};
  for (const auto& sample : samples) {
    const double u = box[0] + sample[0] * (box[1] - box[0]);
    const double v = box[2] + sample[1] * (box[3] - box[2]);
    worst = std::max(worst, vlen(vsub(toVec(adaptor.Value(u, v)), model(u, v))));
  }
  return worst;
}

// Exact record for the face's surface class, or NoExactPath.
inline uint32_t writeExactSurface(Words& w, const BRepAdaptor_Surface& adaptor, GeomAbs_SurfaceType type,
                                  const double box[4], Stats& stats) {
  switch (type) {
    case GeomAbs_Plane:
      writeFrame(w, frameOf(adaptor.Plane().Position()));
      return kKindPlane;
    case GeomAbs_Cylinder: {
      const gp_Cylinder cylinder = adaptor.Cylinder();
      writeFrame(w, frameOf(cylinder.Position()));
      w.f(cylinder.Radius());
      return kKindCylinder;
    }
    case GeomAbs_Sphere: {
      const gp_Sphere sphere = adaptor.Sphere();
      writeFrame(w, frameOf(sphere.Position()));
      w.f(sphere.Radius());
      return kKindSphere;
    }
    case GeomAbs_Cone: {
      const gp_Cone cone = adaptor.Cone();
      writeFrame(w, frameOf(cone.Position()));
      w.f(cone.RefRadius());
      w.f(cone.SemiAngle());
      return kKindCone;
    }
    case GeomAbs_Torus: {
      const gp_Torus torus = adaptor.Torus();
      writeFrame(w, frameOf(torus.Position()));
      w.f(torus.MajorRadius());
      w.f(torus.MinorRadius());
      return kKindTorus;
    }
    case GeomAbs_BSplineSurface: {
      Handle(Geom_BSplineSurface) copy = Handle(Geom_BSplineSurface)::DownCast(adaptor.BSpline()->Copy());
      writeBSplineAsPatches(w, copy, box, stats);
      return kKindBezierSet;
    }
    case GeomAbs_BezierSurface: {
      // One code path with B-splines, so a trimmed Bézier face is segmented
      // to its parameter box like any other patch set.
      Handle(Geom_BSplineSurface) bs = GeomConvert::SurfaceToBSplineSurface(adaptor.Bezier());
      writeBSplineAsPatches(w, bs, box, stats);
      return kKindBezierSet;
    }
    case GeomAbs_SurfaceOfExtrusion: {
      const Vec3 z = toVec(adaptor.Direction());
      const CurveChain chain = chainOf(adaptor.BasisCurve(), box[0], box[1]);
      const Vec3 x = perpendicular(z);
      const double error =
        worstOffKernel(adaptor, box, [&](double u, double v) { return vadd(chainAt(chain, u), vmul(z, v)); });
      if (error > 1e-6) throw NoExactPath("extrusion record off the kernel");
      writeFrame(w, {{0, 0, 0}, x, vcross(z, x), z});
      writeChain(w, chain);
      return kKindExtrusion;
    }
    case GeomAbs_SurfaceOfRevolution: {
      const gp_Ax1 axis = adaptor.AxeOfRevolution();
      const Vec3 origin = toVec(axis.Location());
      const Vec3 z = toVec(axis.Direction());
      const CurveChain chain = chainOf(adaptor.BasisCurve(), box[2], box[3]);
      const Vec3 x = perpendicular(z);
      const Frame frame{origin, x, vcross(z, x), z};
      const double error = worstOffKernel(adaptor, box, [&](double u, double v) {
        const Vec3 c = vsub(chainAt(chain, v), origin);
        const Vec3 l{vdot(c, frame.x), vdot(c, frame.y), vdot(c, frame.z)};
        const Vec3 r{l.x * std::cos(u) - l.y * std::sin(u), l.x * std::sin(u) + l.y * std::cos(u), l.z};
        return vadd(origin, vadd(vadd(vmul(frame.x, r.x), vmul(frame.y, r.y)), vmul(frame.z, r.z)));
      });
      if (error > 1e-6) throw NoExactPath("revolution record off the kernel");
      writeFrame(w, frame);
      writeChain(w, chain);
      return kKindRevolution;
    }
    default:
      // Offset and other classes have no exact rational form.
      throw NoExactPath("no exact path for this surface class");
  }
}

// Inverse of a 4 x 4 matrix by Gauss-Jordan elimination (as the spike).
inline void invert4(const double m[4][4], double out[4][4]) {
  double a[4][8];
  for (int i = 0; i < 4; i++)
    for (int j = 0; j < 8; j++) a[i][j] = j < 4 ? m[i][j] : (i == j - 4 ? 1 : 0);
  for (int c = 0; c < 4; c++) {
    int p = c;
    for (int r = c + 1; r < 4; r++)
      if (std::fabs(a[r][c]) > std::fabs(a[p][c])) p = r;
    for (int k = 0; k < 8; k++) std::swap(a[c][k], a[p][k]);
    const double d = a[c][c];
    for (int k = 0; k < 8; k++) a[c][k] /= d;
    for (int r = 0; r < 4; r++) {
      if (r == c) continue;
      const double f = a[r][c];
      for (int k = 0; k < 8; k++) a[r][k] -= f * a[c][k];
    }
  }
  for (int i = 0; i < 4; i++)
    for (int j = 0; j < 4; j++) out[i][j] = a[i][j + 4];
}

// Fallback for classes without an exact record: a grid of bicubic Bézier
// patches interpolating the kernel's surface at 4 x 4 points each, in the
// face's own parameters, refined until the mid-point error is under 1e-3 mm.
inline void writeFittedSurface(Words& w, const BRepAdaptor_Surface& adaptor, const double box[4], Stats& stats) {
  constexpr double fitTolerance = 1e-3;
  const double ts[4] = {0, 1.0 / 3, 2.0 / 3, 1};
  double m[4][4];
  for (int i = 0; i < 4; i++) {
    const double t = ts[i];
    m[i][0] = std::pow(1 - t, 3);
    m[i][1] = 3 * t * std::pow(1 - t, 2);
    m[i][2] = 3 * t * t * (1 - t);
    m[i][3] = std::pow(t, 3);
  }
  double inv[4][4];
  invert4(m, inv);
  auto bernstein = [](double s, double out[4]) {
    out[0] = std::pow(1 - s, 3);
    out[1] = 3 * s * std::pow(1 - s, 2);
    out[2] = 3 * s * s * (1 - s);
    out[3] = std::pow(s, 3);
  };

  int nU = 1, nV = 1;
  for (;;) {
    Words patches;
    double worstU = 0, worstV = 0;
    for (int pi = 0; pi < nU; pi++) {
      for (int pj = 0; pj < nV; pj++) {
        const double u0 = box[0] + ((box[1] - box[0]) * pi) / nU;
        const double u1 = box[0] + ((box[1] - box[0]) * (pi + 1)) / nU;
        const double v0 = box[2] + ((box[3] - box[2]) * pj) / nV;
        const double v1 = box[2] + ((box[3] - box[2]) * (pj + 1)) / nV;
        Vec3 q[4][4];
        for (int i = 0; i < 4; i++)
          for (int j = 0; j < 4; j++)
            q[i][j] = toVec(adaptor.Value(u0 + ((u1 - u0) * i) / 3, v0 + ((v1 - v0) * j) / 3));
        Vec3 c[4][4];
        for (int a = 0; a < 4; a++) {
          for (int b = 0; b < 4; b++) {
            Vec3 acc{0, 0, 0};
            for (int i = 0; i < 4; i++) {
              for (int j = 0; j < 4; j++) {
                const double k = inv[a][i] * inv[b][j];
                acc.x += k * q[i][j].x;
                acc.y += k * q[i][j].y;
                acc.z += k * q[i][j].z;
              }
            }
            c[a][b] = acc;
          }
        }
        const double mids[5][2] = {{1.0 / 6, 0.5}, {5.0 / 6, 0.5}, {0.5, 1.0 / 6}, {0.5, 5.0 / 6}, {0.5, 0.5}};
        for (const auto& mid : mids) {
          double bu[4], bv[4];
          bernstein(mid[0], bu);
          bernstein(mid[1], bv);
          Vec3 point{0, 0, 0};
          for (int a = 0; a < 4; a++) {
            for (int b = 0; b < 4; b++) {
              const double k = bu[a] * bv[b];
              point.x += k * c[a][b].x;
              point.y += k * c[a][b].y;
              point.z += k * c[a][b].z;
            }
          }
          const double e =
            vlen(vsub(toVec(adaptor.Value(u0 + mid[0] * (u1 - u0), v0 + mid[1] * (v1 - v0))), point));
          if (mid[1] == 0.5 && mid[0] != 0.5) worstU = std::max(worstU, e);
          else if (mid[0] == 0.5 && mid[1] != 0.5) worstV = std::max(worstV, e);
          else {
            worstU = std::max(worstU, e);
            worstV = std::max(worstV, e);
          }
        }
        patches.f(u0);
        patches.f(u1);
        patches.f(v0);
        patches.f(v1);
        for (int a = 0; a < 4; a++) {
          for (int b = 0; b < 4; b++) {
            patches.f(c[a][b].x);
            patches.f(c[a][b].y);
            patches.f(c[a][b].z);
            patches.f(1);
          }
        }
      }
    }
    const double worst = std::max(worstU, worstV);
    if (worst <= fitTolerance || nU * nV >= 4096) {
      stats.maxSurfaceFitErrorMm = std::max(stats.maxSurfaceFitErrorMm, worst);
      stats.fittedSurfaces++;
      stats.bezierPatches += static_cast<uint32_t>(nU * nV);
      writeFrame(w, {{0, 0, 0}, {1, 0, 0}, {0, 1, 0}, {0, 0, 1}});
      w.f(3);
      w.f(3);
      w.f(0);
      w.f(nU * nV);
      w.append(patches);
      return;
    }
    if (worstU >= worstV && nU < 64) nU *= 2;
    else if (nV < 64) nV *= 2;
    else nU *= 2;
  }
}

// ---------------------------------------------------------------- trims

struct TrimCurve {
  uint32_t type;
  std::vector<double> values;  // line: ua va ub vb; arc: cu cv r a0 sweep; bezier: (u*w, v*w, w) per pole
  int degree = 0;
};

inline void bsplineToBeziers(const Handle(Geom2d_BSplineCurve)& bs, std::vector<TrimCurve>& out) {
  Geom2dConvert_BSplineCurveToBezierCurve converter(bs);
  const int arcs = converter.NbArcs();
  for (int i = 1; i <= arcs; i++) {
    Handle(Geom2d_BezierCurve) arc = converter.Arc(i);
    TrimCurve curve{kCurveBezier, {}, arc->Degree()};
    const bool rational = arc->IsRational();
    for (int j = 1; j <= arc->NbPoles(); j++) {
      const gp_Pnt2d p = arc->Pole(j);
      const double weight = rational ? arc->Weight(j) : 1;
      curve.values.insert(curve.values.end(), {p.X() * weight, p.Y() * weight, weight});
    }
    out.push_back(std::move(curve));
  }
}

inline void reverseCurve(TrimCurve& curve) {
  if (curve.type == kCurveLine) {
    std::swap(curve.values[0], curve.values[2]);
    std::swap(curve.values[1], curve.values[3]);
  } else if (curve.type == kCurveArc) {
    curve.values[3] = curve.values[3] + curve.values[4];
    curve.values[4] = -curve.values[4];
  } else {
    std::vector<double> reversed;
    for (int k = curve.degree; k >= 0; k--)
      reversed.insert(reversed.end(), {curve.values[k * 3], curve.values[k * 3 + 1], curve.values[k * 3 + 2]});
    curve.values = std::move(reversed);
  }
}

// The edge's pcurve on the face, directed as the edge is used in the face.
inline std::vector<TrimCurve> readPcurve(const TopoDS_Edge& edge, const TopoDS_Face& face, double uvTolerance,
                                         Stats& stats) {
  double first = 0, last = 0;
  Handle(Geom2d_Curve) pcurve = BRep_Tool::CurveOnSurface(edge, face, first, last);
  if (pcurve.IsNull()) throw NoExactPath("edge has no pcurve on the face");
  Handle(Geom2dAdaptor_Curve) adaptor = new Geom2dAdaptor_Curve(pcurve, first, last);
  std::vector<TrimCurve> curves;
  const GeomAbs_CurveType type = adaptor->GetType();

  auto approximate = [&]() {
    Geom2dConvert_ApproxCurve approx(adaptor, uvTolerance, GeomAbs_C1, 256, 3);
    if (!approx.HasResult()) throw NoExactPath("Geom2dConvert_ApproxCurve gave no result");
    stats.approximatedCurves++;
    stats.maxApproxError2d = std::max(stats.maxApproxError2d, approx.MaxError());
    bsplineToBeziers(approx.Curve(), curves);
  };

  if (type == GeomAbs_Line) {
    const gp_Pnt2d a = adaptor->Value(first);
    const gp_Pnt2d b = adaptor->Value(last);
    curves.push_back({kCurveLine, {a.X(), a.Y(), b.X(), b.Y()}});
  } else if (type == GeomAbs_Circle) {
    const gp_Circ2d circle = adaptor->Circle();
    const gp_Dir2d xAxis = circle.XAxis().Direction();
    const double sense = circle.IsDirect() ? 1 : -1;
    const double theta = std::atan2(xAxis.Y(), xAxis.X());
    curves.push_back({kCurveArc,
                      {circle.Location().X(), circle.Location().Y(), circle.Radius(), theta + sense * first,
                       sense * (last - first)}});
  } else if (type == GeomAbs_BSplineCurve && adaptor->Degree() <= 3) {
    Handle(Geom2d_BSplineCurve) copy = Handle(Geom2d_BSplineCurve)::DownCast(adaptor->BSpline()->Copy());
    if (copy->IsPeriodic()) copy->SetNotPeriodic();
    if (first > copy->FirstParameter() + 1e-12 || last < copy->LastParameter() - 1e-12)
      copy->Segment(first, last, 1e-12);
    bsplineToBeziers(copy, curves);
  } else {
    // Higher-degree B-splines, Béziers, conics other than circles, offsets.
    approximate();
  }
  if (edge.Orientation() == TopAbs_REVERSED) {
    std::reverse(curves.begin(), curves.end());
    for (TrimCurve& curve : curves) reverseCurve(curve);
  }
  return curves;
}

inline bool isTrimOrientation(TopAbs_Orientation orientation) {
  return orientation == TopAbs_FORWARD || orientation == TopAbs_REVERSED;
}

// The trimming edge uses of one wire: connected order from the wire explorer,
// without INTERNAL/EXTERNAL edges and without slits (a non-seam edge used
// both ways in the same wire). Falls back to explorer order when the wire
// explorer does not reach every trimming edge use.
inline std::vector<TopoDS_Edge> trimEdgesOf(const TopoDS_Wire& wire, const TopoDS_Face& face, Stats& stats) {
  std::vector<TopoDS_Edge> explorerOrder;
  for (TopoDS_Iterator it(wire); it.More(); it.Next()) {
    if (it.Value().ShapeType() != TopAbs_EDGE) continue;
    const TopoDS_Edge& edge = TopoDS::Edge(it.Value());
    if (isTrimOrientation(edge.Orientation())) explorerOrder.push_back(edge);
    else stats.skippedInternalEdges++;
  }

  std::vector<TopoDS_Edge> ordered;
  for (BRepTools_WireExplorer explorer(wire, face); explorer.More(); explorer.Next()) {
    const TopoDS_Edge& edge = explorer.Current();
    if (isTrimOrientation(edge.Orientation())) ordered.push_back(edge);
  }
  if (ordered.size() != explorerOrder.size()) {
    stats.unorderedLoops++;
    ordered = explorerOrder;
  }

  std::vector<bool> keep(ordered.size(), true);
  for (size_t i = 0; i < ordered.size(); i++) {
    if (!keep[i]) continue;
    for (size_t j = i + 1; j < ordered.size(); j++) {
      if (!keep[j] || !ordered[i].IsSame(ordered[j])) continue;
      if (ordered[i].Orientation() == ordered[j].Orientation()) continue;
      if (BRep_Tool::IsClosed(ordered[i], face)) continue;  // a seam bounds the face in (u, v)
      keep[i] = keep[j] = false;
      stats.skippedSlitEdges += 2;
      break;
    }
  }
  std::vector<TopoDS_Edge> result;
  for (size_t i = 0; i < ordered.size(); i++)
    if (keep[i]) result.push_back(ordered[i]);
  return result;
}

// ---------------------------------------------------------------- hierarchy

struct Node {
  double min[3], max[3];
  uint32_t skip = 0, first = 0, count = 0;
};

inline void buildHierarchy(const std::vector<std::array<double, 6>>& bounds, int leafSize, std::vector<Node>& nodes, std::vector<uint32_t>& refs) {
  refs.resize(bounds.size());
  for (size_t i = 0; i < bounds.size(); i++) refs[i] = static_cast<uint32_t>(i);
  struct Builder {
    const std::vector<std::array<double, 6>>& bounds;
    int leafSize;
    std::vector<Node>& nodes;
    std::vector<uint32_t>& refs;
    void build(size_t lo, size_t hi) {
      const size_t index = nodes.size();
      Node node;
      for (int k = 0; k < 3; k++) {
        node.min[k] = INFINITY;
        node.max[k] = -INFINITY;
      }
      for (size_t i = lo; i < hi; i++) {
        const auto& b = bounds[refs[i]];
        for (int k = 0; k < 3; k++) {
          node.min[k] = std::min(node.min[k], b[k]);
          node.max[k] = std::max(node.max[k], b[k + 3]);
        }
      }
      nodes.push_back(node);
      if (hi - lo <= static_cast<size_t>(leafSize)) {
        nodes[index].first = static_cast<uint32_t>(lo);
        nodes[index].count = static_cast<uint32_t>(hi - lo);
        nodes[index].skip = static_cast<uint32_t>(index + 1);
        return;
      }
      const double extent[3] = {node.max[0] - node.min[0], node.max[1] - node.min[1], node.max[2] - node.min[2]};
      const int axis = extent[0] >= extent[1] && extent[0] >= extent[2] ? 0 : extent[1] >= extent[2] ? 1 : 2;
      // Stable, as Array.prototype.sort is: equal centres keep their order.
      std::stable_sort(refs.begin() + lo, refs.begin() + hi, [&](uint32_t p, uint32_t q) {
        return (bounds[p][axis] + bounds[p][axis + 3]) - (bounds[q][axis] + bounds[q][axis + 3]) < 0;
      });
      const size_t mid = (lo + hi) >> 1;
      build(lo, mid);
      build(mid, hi);
      nodes[index].skip = static_cast<uint32_t>(nodes.size());
    }
  };
  if (!bounds.empty()) Builder{bounds, leafSize, nodes, refs}.build(0, bounds.size());
}

// 64-bit content hash as two 32-bit FNV-1a lanes (the S2 writer's hashWords).
inline void hashWords(const uint32_t* words, size_t count, uint32_t& outA, uint32_t& outB) {
  uint32_t a = 0x811c9dc5u;
  uint32_t b = 0x050c5d1fu;
  for (size_t i = 0; i < count; i++) {
    for (int k = 0; k < 4; k++) {
      const uint32_t byte = (words[i] >> (k * 8)) & 0xffu;
      a = (a ^ byte) * 0x01000193u;
      b = ((b ^ byte) * 0x01000193u) ^ (b >> 15);
    }
  }
  outA = a;
  outB = b;
}

// ---------------------------------------------------------------- extraction

struct PartTable {
  Words sections[9];
  std::string diagnostics;
  uint32_t faceCount = 0, edgeCount = 0, nodeCount = 0;
  double bounds[6] = {0, 0, 0, 0, 0, 0};
  Stats stats;
};

inline void extractPart(const TopoDS_Shape& shape, double linearTolerance, double angularTolerance,
                        uint32_t partIndex, PartTable& table) {
  Words& faces = table.sections[0];
  Words& surfaces = table.sections[1];
  Words& loops = table.sections[2];
  Words& edgeWords = table.sections[3];
  Words& nodeWords = table.sections[4];
  Words& refWords = table.sections[5];
  Words& faceBoxes = table.sections[6];
  Words& faceIds = table.sections[7];
  Words& edgeIds = table.sections[8];
  Stats& stats = table.stats;

  NCollection_IndexedMap<TopoDS_Shape, TopTools_ShapeMapHasher> edges;
  std::vector<std::vector<uint32_t>> edgeFaces;
  auto addEdge = [&](const TopoDS_Shape& edge, int faceOrdinal) {
    int index = edges.FindIndex(edge);
    if (index == 0) {
      index = edges.Add(edge);
      edgeFaces.emplace_back();
    }
    std::vector<uint32_t>& adjacent = edgeFaces[index - 1];
    if (faceOrdinal >= 0 &&
        std::find(adjacent.begin(), adjacent.end(), static_cast<uint32_t>(faceOrdinal)) == adjacent.end())
      adjacent.push_back(static_cast<uint32_t>(faceOrdinal));
  };

  std::vector<std::array<double, 6>> faceBounds;
  uint32_t ordinal = 0;
  for (TopExp_Explorer faceExplorer(shape, TopAbs_FACE); faceExplorer.More(); faceExplorer.Next(), ordinal++) {
    const TopoDS_Face& face = TopoDS::Face(faceExplorer.Current());
    faceIds.u(static_cast<uint32_t>(ReplicadShapeHashCode(face, ReplicadShapeHashUpperBound)));
    BRepAdaptor_Surface adaptor(face, true);
    const GeomAbs_SurfaceType type = adaptor.GetType();
    double box[4];
    BRepTools::UVBounds(face, box[0], box[1], box[2], box[3]);
    uint32_t flags = 0;
    if (face.Orientation() == TopAbs_REVERSED) flags |= kFlagReversed;
    if (adaptor.IsUClosed()) flags |= kFlagClosedU;
    if (adaptor.IsVClosed()) flags |= kFlagClosedV;
    if (BRep_Tool::NaturalRestriction(face)) flags |= kFlagUntrimmed;
    const double uvTolerance = std::max(1e-7, std::min(adaptor.UResolution(1e-3), adaptor.VResolution(1e-3)));

    // Surface record: exact when the class has one, else a fit; a face that
    // fails both is written as the identity plane and reported.
    const uint32_t surfaceOffset = surfaces.size();
    uint32_t kind = kKindPlane;
    {
      Words record;
      try {
        kind = writeExactSurface(record, adaptor, type, box, stats);
      } catch (const NoExactPath&) {
        record.data.clear();
        try {
          writeFittedSurface(record, adaptor, box, stats);
          kind = kKindBezierSet;
        } catch (const Standard_Failure& failure) {
          record.data.clear();
        }
      } catch (const Standard_Failure&) {
        record.data.clear();
        try {
          writeFittedSurface(record, adaptor, box, stats);
          kind = kKindBezierSet;
        } catch (const Standard_Failure&) {
          record.data.clear();
        }
      }
      if (record.data.empty()) {
        stats.failures.push_back("face " + std::to_string(ordinal) + ": no surface record");
        kind = kKindPlane;
        writeFrame(record, {{0, 0, 0}, {1, 0, 0}, {0, 1, 0}, {0, 0, 1}});
      }
      surfaces.append(record);
    }

    std::array<double, 6> bounds{0, 0, 0, 0, 0, 0};
    {
      Bnd_Box bnd;
      BRepBndLib::Add(face, bnd, false);
      if (bnd.IsVoid()) stats.failures.push_back("face " + std::to_string(ordinal) + ": void bounding box");
      else bounds = {bnd.GetXMin(), bnd.GetYMin(), bnd.GetZMin(), bnd.GetXMax(), bnd.GetYMax(), bnd.GetZMax()};
    }
    faceBounds.push_back(bounds);
    for (double b : bounds) faceBoxes.f(b);

    // Trim loops, wires in explorer order, curves in connected order.
    const uint32_t loopOffset = loops.size();
    uint32_t loopCount = 0;
    const TopoDS_Wire outerWire = BRepTools::OuterWire(face);
    for (TopExp_Explorer wireExplorer(face, TopAbs_WIRE); wireExplorer.More(); wireExplorer.Next()) {
      const TopoDS_Wire& wire = TopoDS::Wire(wireExplorer.Current());
      if (!isTrimOrientation(wire.Orientation())) {
        stats.skippedWires++;
        continue;
      }
      std::vector<TrimCurve> curves;
      for (const TopoDS_Edge& edge : trimEdgesOf(wire, face, stats)) {
        try {
          std::vector<TrimCurve> piece = readPcurve(edge, face, uvTolerance, stats);
          curves.insert(curves.end(), piece.begin(), piece.end());
        } catch (const NoExactPath& error) {
          stats.failures.push_back("face " + std::to_string(ordinal) + " pcurve: " + error.what());
        } catch (const Standard_Failure& failure) {
          stats.failures.push_back("face " + std::to_string(ordinal) + " pcurve: " + describe(failure));
        }
      }
      if (curves.empty()) {
        stats.skippedWires++;
        continue;
      }
      loops.u(static_cast<uint32_t>(curves.size()));
      loops.u(wire.IsSame(outerWire) ? 1 : 0);
      for (const TrimCurve& curve : curves) {
        loops.u(curve.type);
        if (curve.type == kCurveBezier) loops.u(static_cast<uint32_t>(curve.degree));
        for (double v : curve.values) loops.f(v);
      }
      loopCount++;
    }

    // Edges of this face, first seen in face order.
    for (TopExp_Explorer edgeExplorer(face, TopAbs_EDGE); edgeExplorer.More(); edgeExplorer.Next())
      addEdge(edgeExplorer.Current(), static_cast<int>(ordinal));

    uint32_t hashA = 0, hashB = 0;
    {
      std::vector<uint32_t> own(surfaces.data.begin() + surfaceOffset, surfaces.data.end());
      own.insert(own.end(), loops.data.begin() + loopOffset, loops.data.end());
      own.push_back(flags);
      own.push_back(kind);
      hashWords(own.data(), own.size(), hashA, hashB);
    }
    faces.u(kind);
    faces.u(surfaceOffset);
    faces.u(loopOffset);
    faces.u(loopCount);
    faces.u(flags);
    faces.u(ordinal);
    faces.u(partIndex);
    for (double b : box) faces.f(b);
    faces.u(hashA);
    faces.u(hashB);
    faces.u(0);
    faces.u(0);
    faces.u(0);
  }
  table.faceCount = ordinal;

  // Free edges, after the face edges (the edge mesh extractor's order).
  for (TopExp_Explorer edgeExplorer(shape, TopAbs_EDGE, TopAbs_FACE); edgeExplorer.More(); edgeExplorer.Next())
    addEdge(edgeExplorer.Current(), -1);

  for (int index = 1; index <= edges.Extent(); index++) {
    const TopoDS_Edge& edge = TopoDS::Edge(edges.FindKey(index));
    edgeIds.u(static_cast<uint32_t>(ReplicadShapeHashCode(edge, ReplicadShapeHashUpperBound)));
    const std::vector<uint32_t>& adjacent = edgeFaces[index - 1];
    edgeWords.u(static_cast<uint32_t>(index - 1));
    edgeWords.u(adjacent.size() > 0 ? adjacent[0] : kNone);
    edgeWords.u(adjacent.size() > 1 ? adjacent[1] : kNone);
    const uint32_t countAt = edgeWords.size();
    edgeWords.u(0);
    uint32_t points = 0;
    if (!BRep_Tool::Degenerated(edge)) {
      try {
        BRepAdaptor_Curve curve(edge);
        GCPnts_TangentialDeflection deflection(curve, angularTolerance, linearTolerance);
        for (int i = 1; i <= deflection.NbPoints(); i++) {
          const gp_Pnt p = deflection.Value(i);
          edgeWords.f(p.X());
          edgeWords.f(p.Y());
          edgeWords.f(p.Z());
          points++;
        }
      } catch (const Standard_Failure& failure) {
        stats.failures.push_back("edge " + std::to_string(index - 1) + ": " + describe(failure));
      }
    }
    edgeWords.data[countAt] = points;
  }
  table.edgeCount = static_cast<uint32_t>(edges.Extent());

  std::vector<Node> nodes;
  std::vector<uint32_t> refs;
  buildHierarchy(faceBounds, 2, nodes, refs);
  for (const Node& node : nodes) {
    nodeWords.f(node.min[0]);
    nodeWords.f(node.min[1]);
    nodeWords.f(node.min[2]);
    nodeWords.u(node.skip);
    nodeWords.f(node.max[0]);
    nodeWords.f(node.max[1]);
    nodeWords.f(node.max[2]);
    nodeWords.u(node.count > 0 ? ((node.count << 24) | node.first) : 0);
  }
  for (uint32_t ref : refs) refWords.u(ref);
  table.nodeCount = static_cast<uint32_t>(nodes.size());
  if (!nodes.empty()) {
    for (int k = 0; k < 3; k++) {
      table.bounds[k] = nodes[0].min[k];
      table.bounds[k + 3] = nodes[0].max[k];
    }
  }
  for (const std::string& failure : stats.failures) table.diagnostics += failure + "\n";
}

}  // namespace replicad_face_table
}  // namespace

class ReplicadFaceTableData;
inline ReplicadFaceTableData ReplicadExtractFaceTable(
  const TopoDS_Shape& shape,
  double linearTolerance,
  double angularTolerance,
  int partIndex);

class ReplicadFaceTableData {
public:
  ReplicadFaceTableData() : bytesPtr_(nullptr), bytesSize_(0) {}

  ~ReplicadFaceTableData() { std::free(bytesPtr_); }

  ReplicadFaceTableData(const ReplicadFaceTableData& other)
    : bytesPtr_(other.bytesPtr_), bytesSize_(other.bytesSize_) {
    auto& moved = const_cast<ReplicadFaceTableData&>(other);
    moved.bytesPtr_ = nullptr;
    moved.bytesSize_ = 0;
  }

  int getBytesPtr() const { return static_cast<int>(reinterpret_cast<uintptr_t>(bytesPtr_)); }
  int getBytesSize() const { return bytesSize_; }

private:
  uint8_t* bytesPtr_;
  int bytesSize_;

  friend ReplicadFaceTableData ReplicadExtractFaceTable(
    const TopoDS_Shape&,
    double,
    double,
    int);
};

inline ReplicadFaceTableData ReplicadExtractFaceTable(
  const TopoDS_Shape& shape,
  double linearTolerance,
  double angularTolerance,
  int partIndex
) {
  using namespace replicad_face_table;
  PartTable table;
  extractPart(shape, linearTolerance, angularTolerance, static_cast<uint32_t>(partIndex), table);

  constexpr uint32_t headerBytes = 256;
  constexpr uint32_t sectionCount = 10;
  uint32_t lengths[sectionCount];
  for (uint32_t i = 0; i < 9; i++) lengths[i] = table.sections[i].size() * 4;
  lengths[9] = static_cast<uint32_t>((table.diagnostics.size() + 3) / 4 * 4);
  uint32_t offsets[sectionCount];
  uint32_t total = headerBytes;
  for (uint32_t i = 0; i < sectionCount; i++) {
    offsets[i] = total;
    total += lengths[i];
  }

  ReplicadFaceTableData result;
  result.bytesPtr_ = static_cast<uint8_t*>(std::calloc(total, 1));
  if (!result.bytesPtr_) throw std::bad_alloc();
  result.bytesSize_ = static_cast<int>(total);

  uint32_t head[32] = {0};
  head[0] = 0x314E4654u;  // 'TFN1'
  head[1] = 1;
  head[2] = headerBytes;
  head[3] = sectionCount;
  for (uint32_t i = 0; i < sectionCount; i++) {
    head[4 + i * 2] = offsets[i];
    head[5 + i * 2] = lengths[i];
  }
  head[24] = table.faceCount;
  head[25] = table.edgeCount;
  head[26] = table.nodeCount;
  head[27] = table.stats.bezierPatches;
  head[28] = table.stats.approximatedCurves;
  head[29] = table.stats.fittedSurfaces;
  head[30] = static_cast<uint32_t>(table.stats.failures.size());
  head[31] = 0;
  std::memcpy(result.bytesPtr_, head, sizeof(head));

  double reals[16] = {0};
  for (int k = 0; k < 6; k++) reals[k] = table.bounds[k];
  reals[6] = table.stats.maxApproxError2d;
  reals[7] = table.stats.maxSurfaceFitErrorMm;
  reals[8] = table.stats.skippedInternalEdges;
  reals[9] = table.stats.skippedSlitEdges;
  reals[10] = table.stats.skippedWires;
  reals[11] = table.stats.unorderedLoops;
  std::memcpy(result.bytesPtr_ + 128, reals, sizeof(reals));

  for (uint32_t i = 0; i < 9; i++) {
    if (lengths[i] > 0) std::memcpy(result.bytesPtr_ + offsets[i], table.sections[i].data.data(), lengths[i]);
  }
  if (!table.diagnostics.empty())
    std::memcpy(result.bytesPtr_ + offsets[9], table.diagnostics.data(), table.diagnostics.size());
  return result;
}

class ReplicadFaceTableExtractor {
public:
  // One part of a face table for `shape`. `linearTolerance` (mm) and
  // `angularTolerance` (radians) set the edge polylines, as the edge mesh
  // extractor's do; `partIndex` is written as each face's colour index.
  static ReplicadFaceTableData extract(
    const TopoDS_Shape& shape,
    double linearTolerance,
    double angularTolerance,
    int partIndex
  ) {
    return ReplicadExtractFaceTable(shape, linearTolerance, angularTolerance, partIndex);
  }
};

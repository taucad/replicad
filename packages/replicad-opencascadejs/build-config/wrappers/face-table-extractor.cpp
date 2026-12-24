// BRep face-table extractor, version 1 (`TFN2`): one part of Tau's face table
// (`tau.face-table/1`, Tau's brep-wgsl-field-rendering contract
// `face-table-v1.md` §§ 5 to 8 and 12, as frozen at gate G2) in one call.
//
// `ReplicadFaceTableExtractor::extract(shape, linearTolerance,
// angularTolerance, materialIndex)` walks one evaluated shape and returns every
// per-part section in its version 1 record layout, with the 64-bit shadows the
// lift reads, as one malloc'd byte buffer behind a fixed header. It is a part
// buffer, not a table: the container (prefix, JSON header, word directory,
// instances, materials, the structure signature) is written by Tau's neutral
// writer from a part input that `@taucad/occt-core` decodes from this buffer.
// The interface note, `packages/replicad-opencascadejs/docs/tfn2.md`, states
// this layout for readers; a layout change bumps header word 1.
//
// Buffer layout (little-endian):
//   bytes 0..255   u32[64]
//     0 magic 'TFN2' (0x324E4654)   1 buffer version (3)
//     2 header bytes (384)          3 section count (17)
//     4..35  {offset, length} in bytes from the buffer start, sections 0 to 15
//            (section 16's pair is at words 53 and 54)
//     36 faces  37 loops  38 curves  39 trimPoles  40 surfaceWords
//     41 edges  42 edgePoints
//     43 flags: bit 0 closed (every shell is closed, as BRep_Tool::IsClosed
//        answers, and every face is in a shell)
//     44 Bezier patches written     45 trims approximated
//     46 surfaces fitted            47 diagnostics lines
//     48 left-handed kernel frames (written as the kernel gives them; Tau's
//        writer normalises them, face-table-v1.md § 6)
//     49 revolution faces written as exact Bezier sets
//     50 extrusion faces written as exact Bezier sets
//     51 material index written in every face record (the `extract` argument)
//     52 faces with a fatal failure (a non-zero cause in faceInfo). A
//        consumer refuses the view with BREP_FACE_UNSUPPORTED when it is not
//        zero (face-table-v1.md § 14); word 47 also counts benign lines (an
//        edge polyline, a void box, a refit), so it is not a refusal signal
//     53, 54 {offset, length} of section 16 (faceInfo)
//     55..63 reserved (0)
//   bytes 256..383 f64[16]
//     0..5 part box (min xyz, max xyz), the union of the non-void face boxes
//     6 tolerance.trimApproximation (mm): largest 3D distance between an
//       approximated trim and the kernel's pcurve on the surface, measured at
//       15 interior points a piece (parametric distance), 0 when none. A trim
//       over the 1e-3 mm ceiling is refined once by a fixed factor of 4. A
//       mapped trim still over it makes its face fitted in the kernel's
//       parameter; a kernel pcurve approximation still over it is recorded
//       here as it is, with a diagnostics line. Loop conformance's resolution
//       edits count too: a chord's distance from the trims it replaced and an
//       end move's 3D distance. Kernel closures do not (word 15)
//     7 tolerance.surfaceFit (mm): largest error of a fitted record, 0 when none
//     8 internal or external edges skipped   9 slit edges skipped
//     10 wires skipped                      11 loops kept in explorer order
//     12 loops dropped on untrimmed faces
//     13 trims below V5's join tolerance, dropped (a run of them replaced
//        by chords)                         14 gaps between trims closed
//     15 largest 3D deviation (mm) of a kernel closure, 0 when none: a bridge
//        over a gap, or a loop dropped, within the kernel's own tolerance
//   sections, each starting 8-byte aligned, in this order:
//     0 faces       u32 words, 16 a face (§ 5.1), words 11 to 15 zero
//     1 surfaces    u32 words, records of § 6 (kinds 0 to 4 and 7)
//     2 loops       u32 words, 4 a loop (§ 5.4)
//     3 curves      u32 words, 8 a curve (§ 5.5, types 0 to 2)
//     4 trimPoles   f32, 3 a pole, homogeneous (u*w, v*w, w) (§ 5.6)
//     5 edges       u32 words, 4 an edge (§ 5.8): faceA, faceB, first point,
//                   count; faceB is NONE for a free edge and for a seam (an
//                   edge closed on its one face, BRep_Tool::IsClosed)
//     6 edgePoints  f32, 3 a point (§ 5.8)
//     7 faceBoxes   f32, 6 a face: the kernel's box (BRepBndLib), rounded out
//     8 loopBoxes   f32, 4 a loop: from the written curves, rounded out
//     9 faceIds     i32 Replicad shape hash per face (mesh faceGroups ids)
//     10 edgeIds    i32 Replicad shape hash per edge (mesh edgeGroups ids)
//     11 surfaces64 f64 shadow of `surfaces` (NaN at u32 words)  (§ 12)
//     12 curves64   f64 shadow of `curves`
//     13 trimPoles64 f64 shadow of `trimPoles`
//     14 faces64    f64 shadow of `faces`
//     15 diagnostics UTF-8, one line a face or edge that was not written exactly
//     16 faceInfo   u32, one a face, host-only (never in the table):
//                   bits 0..3 parameter map (bit 0 u, bit 1 v is the writer's
//                   patch-linear parameter; 0 the kernel's in both);
//                   bits 8..11 fatal failure cause: 0 none, 1 no exact or
//                   fitted record (the face's record is a placeholder identity
//                   plane), or an untrimmed face on an unbounded surface;
//                   2 a loop is incomplete (an edge's pcurve failed, or a gap
//                   between trims is above the kernel's tolerance); 3 a loop
//                   is missing (every pcurve of a wire failed, or the loop is
//                   below V5's resolution in (u, v), or loses its enclosed
//                   area to it, but is above the kernel's tolerance in 3D);
//                   bits 16..31 the kernel's surface class (GeomAbs_SurfaceType)
//
// Faces are walked in `TopExp_Explorer(FACE)` order and edges in the order of
// `ReplicadVisitRenderableEdges`, so ordinals equal the mesh view's (§ 8).
// Sections are tiled canonically (§ 5.11): surface records in face order, a
// face's first loop the running loop count, a loop's first curve the running
// curve count, a Bezier trim's first pole the running pole count.
//
// Version 1 content rules carried out here:
//   - kinds 5 and 6 are retired: a surface of extrusion or revolution whose
//     generating curves are lines, circles, ellipses, Beziers or B-splines is
//     an exact rational Bezier set (kind 7), arcs as rational quadratics of at
//     most 90 degrees. Along a circular or elliptic direction the patch
//     parameter is not the kernel's angle, so the face's (u, v) for such a
//     record is the patch-linear parameter: the angle is mapped piecewise
//     through the arcs' own parameterisation (same break values, so the
//     parameter box is unchanged), and trims are mapped with it. An iso-line
//     trim maps exactly; any other trim on such a face is approximated
//     (flag `approximatedTrims`);
//   - Bezier sets store u32 counts and u-fastest poles, with the identity frame
//     and poles in part space;
//   - structure-stable trims: every conversion or approximation uses a piece
//     count fixed by the curve's class and its own knot structure (four arcs a
//     conic, four cubic pieces a knot span, eight on mapped faces), times a
//     fixed factor of 4 only when a trim's measured error exceeds 1e-3 mm,
//     never an error-driven search, so the structure stays the same while the
//     kernel's topology and knot structure do and no trim crosses that
//     ceiling;
//   - a kernel face of degree above 13 in either direction (a B-spline face,
//     or the profile of a revolution or extrusion) is fitted (§ 6);
//   - an untrimmed face (`BRep_Tool::NaturalRestriction`, or a face with no
//     wire) has no loops;
//   - every loop meets rule V5 in the written (u, v) (`conformLoop`): no
//     trim within the join tolerance (1e-4 of the face's parameter box a
//     direction), and consecutive trims joined within it; a gap between two
//     edges' trims is closed only within the kernel's tolerance there;
//   - flags `fitted` and `approximatedTrims` per face, and `closed` per part,
//     come from this writer and the kernel; nothing is derived from the
//     written edges;
//   - flags `closedU` and `closedV` follow the kernel's seam edges and
//     periods, never a comparison of a surface's poles or weights
//     (`closedDirections`);
//   - face frames are written as the kernel gives them (left-handed ones
//     included, counted in header word 48). One core function in Tau's writer
//     normalises them, on the f32 words and the shadows alike.

#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepBndLib.hxx>
#include <BRepTools.hxx>
#include <BRepTools_WireExplorer.hxx>
#include <BRep_Tool.hxx>
#include <Bnd_Box.hxx>
#include <GCPnts_TangentialDeflection.hxx>
#include <Geom2dAdaptor_Curve.hxx>
#include <Geom2dConvert_BSplineCurveToBezierCurve.hxx>
#include <Geom2d_BSplineCurve.hxx>
#include <Geom2d_BezierCurve.hxx>
#include <Geom2d_Curve.hxx>
#include <GeomAbs_CurveType.hxx>
#include <GeomAbs_Shape.hxx>
#include <GeomAbs_SurfaceType.hxx>
#include <GeomConvert.hxx>
#include <GeomConvert_BSplineCurveToBezierCurve.hxx>
#include <GeomConvert_BSplineSurfaceToBezierSurface.hxx>
#include <Geom_BSplineCurve.hxx>
#include <Geom_BSplineSurface.hxx>
#include <Geom_BezierCurve.hxx>
#include <Geom_BezierSurface.hxx>
#include <Geom_Surface.hxx>
#include <NCollection_Array1.hxx>
#include <NCollection_IndexedMap.hxx>
#include <Precision.hxx>
#include <Standard_Failure.hxx>
#include <TopExp.hxx>
#include <TopExp_Explorer.hxx>
#include <TopLoc_Location.hxx>
#include <TopTools_ShapeMapHasher.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Edge.hxx>
#include <TopoDS_Face.hxx>
#include <TopoDS_Vertex.hxx>
#include <TopoDS_Iterator.hxx>
#include <TopoDS_Wire.hxx>
#include <gp_Ax1.hxx>
#include <gp_Ax3.hxx>
#include <gp_Circ.hxx>
#include <gp_Circ2d.hxx>
#include <gp_Cone.hxx>
#include <gp_Cylinder.hxx>
#include <gp_Elips.hxx>
#include <gp_Elips2d.hxx>
#include <gp_Pln.hxx>
#include <gp_Pnt.hxx>
#include <gp_Pnt2d.hxx>
#include <gp_Sphere.hxx>
#include <gp_Torus.hxx>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <limits>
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
constexpr uint32_t kKindBezierSet = 7;
constexpr uint32_t kCurveLine = 0;
constexpr uint32_t kCurveArc = 1;
constexpr uint32_t kCurveBezier = 2;
constexpr uint32_t kCurveRational = 1u << 16;
constexpr uint32_t kFlagReversed = 1;
constexpr uint32_t kFlagClosedU = 2;
constexpr uint32_t kFlagClosedV = 4;
constexpr uint32_t kFlagUntrimmed = 8;
constexpr uint32_t kFlagFitted = 32;
constexpr uint32_t kFlagApproximatedTrims = 64;
constexpr uint32_t kLoopOuter = 1;
constexpr int kConicPieces = 4;        // arcs a circle or ellipse, each at most 90 degrees
constexpr int kSpanPieces = 4;         // cubic pieces a knot span of an approximated trim
constexpr int kMappedTrimPieces = 8;   // cubic pieces a trim mapped onto a reparameterised face
constexpr int kTrimRefinement = 4;     // the one fixed step when a trim's error exceeds the ceiling
constexpr int kTrimSamples = 15;       // interior samples a piece at which a trim's error is measured
constexpr double kTrimCeilingMm = 1e-3;  // trim error above which the piece count is refined once
constexpr int kMaxDegree = 13;         // face-table-v1.md § 6: Bezier degree at most 13 a direction
constexpr double kLoopAreaKept = 0.1;  // share of a loop's (u, v) area below which conformance has collapsed it
constexpr double kSplitAbove = 8;      // join tolerances above which an end move splits a trim, not moves it whole
constexpr double kSplitAt = 4;         // join tolerances from the joint at which it is split
constexpr double kExactTolerance = 1e-6;
// faceInfo (section 16), one u32 a face (PA-1 questions 3 and 5):
//   bits 0..3   parameter map: bit 0 u, bit 1 v is the writer's patch-linear
//               parameter (0: the kernel's parameter in both directions)
//   bits 8..11  fatal failure cause (0 none): the face's words are tiled
//               placeholders, and a consumer refuses the view with
//               BREP_FACE_UNSUPPORTED (header word 52 counts such faces)
//   bits 16..31 the kernel's surface class (GeomAbs_SurfaceType)
constexpr uint32_t kMapU = 1;
constexpr uint32_t kMapV = 2;
constexpr uint32_t kFailNoRecord = 1;     // neither exact nor fittable (a placeholder identity plane), or unbounded
constexpr uint32_t kFailTrimDropped = 2;  // a loop is incomplete: a pcurve failed, or a gap the kernel does not allow
constexpr uint32_t kFailWireDropped = 3;  // a loop is missing: every pcurve failed, or it is real in 3D but lost to V5
constexpr double kPi = 3.14159265358979323846;
constexpr double kNaN = std::numeric_limits<double>::quiet_NaN();

// A section as 32-bit words with its 64-bit shadow: f() stores the nearest f32
// on the wire and the double itself in the shadow; u() stores NaN there.
struct Words {
  std::vector<uint32_t> data;
  std::vector<double> wide;
  void u(uint32_t value) {
    data.push_back(value);
    wide.push_back(kNaN);
  }
  void f(double value) {
    const float single = static_cast<float>(value);
    uint32_t bits;
    std::memcpy(&bits, &single, sizeof(bits));
    data.push_back(bits);
    wide.push_back(value);
  }
  uint32_t size() const { return static_cast<uint32_t>(data.size()); }
  void append(const Words& other) {
    data.insert(data.end(), other.data.begin(), other.data.end());
    wide.insert(wide.end(), other.wide.begin(), other.wide.end());
  }
  void clear() {
    data.clear();
    wide.clear();
  }
};

// f32 bits of the float nearest a value, rounded towards -inf or +inf so a
// written box always contains the 64-bit one (G2 ruling 17, D15).
inline float roundedDown(double value) {
  float single = static_cast<float>(value);
  if (static_cast<double>(single) > value) single = std::nextafter(single, -INFINITY);
  return single;
}
inline float roundedUp(double value) {
  float single = static_cast<float>(value);
  if (static_cast<double>(single) < value) single = std::nextafter(single, INFINITY);
  return single;
}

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
inline double vlen(const Vec3& a) { return std::sqrt(vdot(a, a)); }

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

const Frame kIdentityFrame{{0, 0, 0}, {1, 0, 0}, {0, 1, 0}, {0, 0, 1}};

// Thrown when a surface or curve class has no exact record, so the caller fits it.
struct NoExactPath : std::runtime_error {
  using std::runtime_error::runtime_error;
};

// Thrown when a trim mapped onto a reparameterised face stays above the trim
// ceiling after its fixed refinement, so the caller fits the face instead.
struct MappedTrimOverCeiling {};

struct Stats {
  uint32_t bezierPatches = 0;
  uint32_t approximatedCurves = 0;
  uint32_t fittedSurfaces = 0;
  uint32_t leftHandedFrames = 0;
  uint32_t exactRevolutions = 0;
  uint32_t exactExtrusions = 0;
  double trimApproximationMm = 0;  // conversions and resolution edits (f64 word 6)
  double kernelClosureMm = 0;      // bridges and loops dropped within the kernel's tolerance (f64 word 15)
  double surfaceFitMm = 0;
  double skippedInternalEdges = 0;
  double skippedSlitEdges = 0;
  double skippedWires = 0;
  double unorderedLoops = 0;
  double untrimmedLoopsDropped = 0;
  double degenerateTrimsDropped = 0;  // trims below V5's join tolerance, dropped or replaced by chords
  double loopGapsClosed = 0;          // gaps between trims closed by a line or by moving an end
  uint32_t failedFaces = 0;  // faces with a fatal failure cause in faceInfo (header word 52)
  std::vector<std::string> failures;
};

inline std::string describe(const Standard_Failure& failure) {
  const char* message = failure.what();
  return std::string(failure.ExceptionType()) + (message && *message ? std::string(": ") + message : "");
}

// ------------------------------------------------------- parameter mapping

// One parameter direction of a face. Identity for every class whose own
// parameter survives the Bezier conversion. For a circle or an ellipse the
// interval is cut into kConicPieces equal arcs, each a rational quadratic with
// weights (1, cos h, 1), h its half sweep; inside piece k the patch-linear
// parameter is a_k + (a_k+1 - a_k) s, with s = (tan((t - m) / 2) / tan(h / 2)
// + 1) / 2, m the piece's middle. Break values map to themselves.
struct AxisMap {
  bool conic = false;
  std::vector<double> breaks;

  int pieceOf(double t) const {
    const int last = static_cast<int>(breaks.size()) - 2;
    int k = 0;
    while (k < last && t > breaks[k + 1]) k++;
    return k;
  }
  double map(double t) const {
    if (!conic) return t;
    const int k = pieceOf(t);
    const double a = breaks[k], b = breaks[k + 1];
    const double h = (b - a) / 2;
    const double m = (a + b) / 2;
    const double s = (std::tan((t - m) / 2) / std::tan(h / 2) + 1) / 2;
    return a + (b - a) * s;
  }
  double inverse(double mapped) const {
    if (!conic) return mapped;
    const int k = pieceOf(mapped);
    const double a = breaks[k], b = breaks[k + 1];
    const double h = (b - a) / 2;
    const double m = (a + b) / 2;
    const double s = (mapped - a) / (b - a);
    return m + 2 * std::atan(std::tan(h / 2) * (2 * s - 1));
  }
};

inline AxisMap conicMap(double t0, double t1) {
  if (!(t1 - t0 > 1e-9) || t1 - t0 > 2 * kPi + 1e-9) throw NoExactPath("conic interval out of range");
  AxisMap map;
  map.conic = true;
  for (int k = 0; k <= kConicPieces; k++) map.breaks.push_back(t0 + ((t1 - t0) * k) / kConicPieces);
  map.breaks.back() = t1;
  return map;
}

// A 3D curve over [t0, t1] as rational Bezier segments in its mapped
// parameter, with the map. Lines, Beziers and B-splines keep their own
// parameter; circles and ellipses are written as rational quadratic arcs.
struct CurveChain {
  int degree = 1;
  bool rational = false;
  std::vector<double> t0, t1;               // segment ranges, mapped parameter
  std::vector<std::vector<double>> cps;     // (degree + 1) x (x*w, y*w, z*w, w)
  AxisMap map;
};

// Unit-circle control points and weights of conic piece [a, b].
inline void conicPiece(double a, double b, double c[3], double s[3], double w[3]) {
  const double h = (b - a) / 2;
  const double m = (a + b) / 2;
  c[0] = std::cos(a);
  s[0] = std::sin(a);
  c[1] = std::cos(m) / std::cos(h);
  s[1] = std::sin(m) / std::cos(h);
  c[2] = std::cos(b);
  s[2] = std::sin(b);
  w[0] = 1;
  w[1] = std::cos(h);
  w[2] = 1;
}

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
  if (type == GeomAbs_Circle || type == GeomAbs_Ellipse) {
    Vec3 centre, xAxis, yAxis;
    double ra, rb;
    if (type == GeomAbs_Circle) {
      const gp_Circ circle = curve->Circle();
      centre = toVec(circle.Location());
      xAxis = toVec(circle.XAxis().Direction());
      yAxis = toVec(circle.YAxis().Direction());
      ra = rb = circle.Radius();
    } else {
      const gp_Elips ellipse = curve->Ellipse();
      centre = toVec(ellipse.Location());
      xAxis = toVec(ellipse.XAxis().Direction());
      yAxis = toVec(ellipse.YAxis().Direction());
      ra = ellipse.MajorRadius();
      rb = ellipse.MinorRadius();
    }
    chain.map = conicMap(t0, t1);
    chain.degree = 2;
    chain.rational = true;
    for (int k = 0; k < kConicPieces; k++) {
      double c[3], s[3], w[3];
      conicPiece(chain.map.breaks[k], chain.map.breaks[k + 1], c, s, w);
      std::vector<double> cps;
      for (int i = 0; i < 3; i++) {
        const Vec3 p = vadd(centre, vadd(vmul(xAxis, ra * c[i]), vmul(yAxis, rb * s[i])));
        cps.insert(cps.end(), {p.x * w[i], p.y * w[i], p.z * w[i], w[i]});
      }
      chain.t0.push_back(chain.map.breaks[k]);
      chain.t1.push_back(chain.map.breaks[k + 1]);
      chain.cps.push_back(std::move(cps));
    }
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
  if (bs->Degree() > kMaxDegree) throw NoExactPath("profile degree above 13");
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
    if (arc->Degree() != chain.degree) throw NoExactPath("Bezier arc degree differs from the B-spline degree");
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

inline double binomial(int n, int k) {
  double b = 1;
  for (int i = 1; i <= k; i++) b = (b * (n - k + i)) / i;
  return b;
}

inline double bernstein(int n, int k, double s) { return binomial(n, k) * std::pow(s, k) * std::pow(1 - s, n - k); }

// ---------------------------------------------------------------- Bezier sets

// One patch of a kind 7 record: its box in the face's (u, v) and its
// homogeneous poles (x*w, y*w, z*w, w), pole (i, j) at i + j (degU + 1).
struct Patch {
  double u0, u1, v0, v1;
  std::vector<double> poles;
};

struct BezierSet {
  int degU = 1, degV = 1;
  bool rational = false;
  std::vector<Patch> patches;

  Vec3 value(double u, double v) const {
    // Patches form a grid; find the one whose box holds (u, v).
    const Patch* found = &patches.back();
    for (const Patch& p : patches) {
      if (u >= p.u0 - 1e-9 && u <= p.u1 + 1e-9 && v >= p.v0 - 1e-9 && v <= p.v1 + 1e-9) {
        found = &p;
        break;
      }
    }
    const double s = (u - found->u0) / (found->u1 - found->u0);
    const double t = (v - found->v0) / (found->v1 - found->v0);
    double x = 0, y = 0, z = 0, w = 0;
    for (int j = 0; j <= degV; j++) {
      const double bv = bernstein(degV, j, t);
      for (int i = 0; i <= degU; i++) {
        const double k = bv * bernstein(degU, i, s);
        const double* pole = &found->poles[(i + j * (degU + 1)) * 4];
        x += k * pole[0];
        y += k * pole[1];
        z += k * pole[2];
        w += k * pole[3];
      }
    }
    return {x / w, y / w, z / w};
  }
};

inline void writeBezierSet(Words& w, const BezierSet& set, Stats& stats) {
  writeFrame(w, kIdentityFrame);
  w.u(static_cast<uint32_t>(set.degU));
  w.u(static_cast<uint32_t>(set.degV));
  w.u(set.rational ? 1u : 0u);
  w.u(static_cast<uint32_t>(set.patches.size()));
  for (const Patch& patch : set.patches) {
    w.f(patch.u0);
    w.f(patch.u1);
    w.f(patch.v0);
    w.f(patch.v1);
    for (double value : patch.poles) w.f(value);
  }
  stats.bezierPatches += static_cast<uint32_t>(set.patches.size());
}

// A Geom_BSplineSurface (an owned copy) as rational Bezier patches in the
// face's own (u, v), segmented to the face's parameter box. A degree above 13
// has no version 1 record, so the face is fitted. A periodic direction is
// segmented while still periodic, so a box that crosses the seam (beyond the
// first period) keeps its own parameters; the patches must then cover the
// face's box, or the face is fitted.
inline BezierSet bsplinePatches(Handle(Geom_BSplineSurface) bs, const double box[4]) {
  if (bs->UDegree() > kMaxDegree || bs->VDegree() > kMaxDegree) throw NoExactPath("surface degree above 13");
  double bu1, bu2, bv1, bv2;
  bs->Bounds(bu1, bu2, bv1, bv2);
  const bool periodicU = bs->IsUPeriodic(), periodicV = bs->IsVPeriodic();
  if ((periodicU && box[1] - box[0] > bu2 - bu1 + 1e-9) || (periodicV && box[3] - box[2] > bv2 - bv1 + 1e-9))
    throw NoExactPath("face box wider than the surface's period");
  const double u0 = periodicU ? box[0] : std::max(box[0], bu1);
  const double u1 = periodicU ? box[1] : std::min(box[1], bu2);
  const double v0 = periodicV ? box[2] : std::max(box[2], bv1);
  const double v1 = periodicV ? box[3] : std::min(box[3], bv2);
  if (u1 - u0 > 1e-9 && v1 - v0 > 1e-9 &&
      (std::fabs(u0 - bu1) > 1e-9 || std::fabs(u1 - bu2) > 1e-9 || std::fabs(v0 - bv1) > 1e-9 ||
       std::fabs(v1 - bv2) > 1e-9)) {
    bs->Segment(u0, u1, v0, v1, 1e-9, 1e-9);
  }
  if (bs->IsUPeriodic()) bs->SetUNotPeriodic();
  if (bs->IsVPeriodic()) bs->SetVNotPeriodic();
  bs->Bounds(bu1, bu2, bv1, bv2);
  // Coverage: the patches span the face's box, up to the slack of a box the
  // kernel computes from the pcurves (1e-7 of the span).
  const double slackU = 1e-9 + 1e-7 * std::fabs(box[1] - box[0]);
  const double slackV = 1e-9 + 1e-7 * std::fabs(box[3] - box[2]);
  if (bu1 > box[0] + slackU || bu2 < box[1] - slackU || bv1 > box[2] + slackV || bv2 < box[3] - slackV)
    throw NoExactPath("B-spline patches do not cover the face's parameter box");
  BezierSet set;
  set.rational = bs->IsURational() || bs->IsVRational();
  set.degU = bs->UDegree();
  set.degV = bs->VDegree();
  GeomConvert_BSplineSurfaceToBezierSurface converter(bs);
  const int nu = converter.NbUPatches();
  const int nv = converter.NbVPatches();
  NCollection_Array1<double> uKnots(1, nu + 1);
  NCollection_Array1<double> vKnots(1, nv + 1);
  converter.UKnots(uKnots);
  converter.VKnots(vKnots);
  for (int pi = 1; pi <= nu; pi++) {
    for (int pj = 1; pj <= nv; pj++) {
      Handle(Geom_BezierSurface) bezier = converter.Patch(pi, pj);
      if (bezier->UDegree() != set.degU || bezier->VDegree() != set.degV)
        throw NoExactPath("Bezier patch degree differs from the B-spline degree");
      Patch patch{uKnots(pi), uKnots(pi + 1), vKnots(pj), vKnots(pj + 1), {}};
      for (int j = 1; j <= set.degV + 1; j++) {
        for (int i = 1; i <= set.degU + 1; i++) {
          const gp_Pnt p = bezier->Pole(i, j);
          const double weight = set.rational ? bezier->Weight(i, j) : 1;
          patch.poles.insert(patch.poles.end(), {p.X() * weight, p.Y() * weight, p.Z() * weight, weight});
        }
      }
      set.patches.push_back(std::move(patch));
    }
  }
  return set;
}

// The face's parameterisation of a kind 7 record built here: one map a
// direction (identity unless that direction is a circle or ellipse).
struct UVMap {
  AxisMap u, v;
  bool mapped() const { return u.conic || v.conic; }
};

// Largest distance between the kernel's surface and a record, at interior
// sample points of the face's parameter box.
inline double worstOffKernel(const BRepAdaptor_Surface& adaptor, const double box[4], const BezierSet& set,
                             const UVMap& map) {
  double worst = 0;
  const double samples[6][2] = {{0.25, 0.3}, {0.5, 0.5}, {0.8, 0.7}, {0.1, 0.9}, {0.9, 0.1}, {0.6, 0.35}};
  for (const auto& sample : samples) {
    const double u = box[0] + sample[0] * (box[1] - box[0]);
    const double v = box[2] + sample[1] * (box[3] - box[2]);
    worst = std::max(worst, vlen(vsub(toVec(adaptor.Value(u, v)), set.value(map.u.map(u), map.v.map(v)))));
  }
  return worst;
}

// Surface of extrusion: P(u, v) = C(u) + v d, one (degree, 1) patch a segment
// of C. Exact; u is mapped when C is a circle or an ellipse.
inline BezierSet extrusionPatches(const BRepAdaptor_Surface& adaptor, const double box[4], UVMap& map) {
  const Vec3 d = toVec(adaptor.Direction());
  const CurveChain chain = chainOf(adaptor.BasisCurve(), box[0], box[1]);
  map.u = chain.map;
  BezierSet set;
  set.degU = chain.degree;
  set.degV = 1;
  set.rational = chain.rational;
  for (size_t k = 0; k < chain.t0.size(); k++) {
    Patch patch{chain.t0[k], chain.t1[k], box[2], box[3], {}};
    for (int j = 0; j < 2; j++) {
      const double v = j == 0 ? box[2] : box[3];
      for (int i = 0; i <= chain.degree; i++) {
        const double* c = &chain.cps[k][i * 4];
        patch.poles.insert(patch.poles.end(), {c[0] + c[3] * v * d.x, c[1] + c[3] * v * d.y, c[2] + c[3] * v * d.z, c[3]});
      }
    }
    set.patches.push_back(std::move(patch));
  }
  return set;
}

// Surface of revolution: P(u, v) = the profile point C(v) turned by u about the
// axis. Rational quadratic arcs in u (each pole of the profile turned through
// the arc's three control angles), the profile's segments in v (Piegl and
// Tiller's construction). u is always mapped; v when the profile is a conic.
inline BezierSet revolutionPatches(const BRepAdaptor_Surface& adaptor, const double box[4], UVMap& map) {
  const gp_Ax1 axis = adaptor.AxeOfRevolution();
  const Vec3 origin = toVec(axis.Location());
  const Vec3 z = toVec(axis.Direction());
  const CurveChain chain = chainOf(adaptor.BasisCurve(), box[2], box[3]);
  map.u = conicMap(box[0], box[1]);
  map.v = chain.map;
  BezierSet set;
  set.degU = 2;
  set.degV = chain.degree;
  set.rational = true;
  for (int a = 0; a < kConicPieces; a++) {
    double c[3], s[3], w[3];
    conicPiece(map.u.breaks[a], map.u.breaks[a + 1], c, s, w);
    for (size_t k = 0; k < chain.t0.size(); k++) {
      Patch patch{map.u.breaks[a], map.u.breaks[a + 1], chain.t0[k], chain.t1[k], {}};
      for (int j = 0; j <= chain.degree; j++) {
        const double* h = &chain.cps[k][j * 4];
        const Vec3 q{h[0] / h[3], h[1] / h[3], h[2] / h[3]};
        const Vec3 relative = vsub(q, origin);
        const Vec3 along = vmul(z, vdot(relative, z));
        const Vec3 radial = vsub(relative, along);
        const Vec3 turned = vcross(z, radial);
        for (int i = 0; i < 3; i++) {
          const Vec3 p = vadd(vadd(origin, along), vadd(vmul(radial, c[i]), vmul(turned, s[i])));
          const double weight = w[i] * h[3];
          patch.poles.insert(patch.poles.end(), {p.x * weight, p.y * weight, p.z * weight, weight});
        }
      }
      set.patches.push_back(std::move(patch));
    }
  }
  return set;
}

// Exact record for the face's surface class, or NoExactPath.
inline uint32_t writeExactSurface(Words& w, const BRepAdaptor_Surface& adaptor, GeomAbs_SurfaceType type,
                                  const double box[4], UVMap& map, Stats& stats) {
  auto frame = [&](const gp_Ax3& position) {
    if (!position.Direct()) stats.leftHandedFrames++;
    writeFrame(w, frameOf(position));
  };
  switch (type) {
    case GeomAbs_Plane:
      frame(adaptor.Plane().Position());
      return kKindPlane;
    case GeomAbs_Cylinder: {
      const gp_Cylinder cylinder = adaptor.Cylinder();
      frame(cylinder.Position());
      w.f(cylinder.Radius());
      return kKindCylinder;
    }
    case GeomAbs_Sphere: {
      const gp_Sphere sphere = adaptor.Sphere();
      frame(sphere.Position());
      w.f(sphere.Radius());
      return kKindSphere;
    }
    case GeomAbs_Cone: {
      const gp_Cone cone = adaptor.Cone();
      frame(cone.Position());
      w.f(cone.RefRadius());
      w.f(cone.SemiAngle());
      return kKindCone;
    }
    case GeomAbs_Torus: {
      const gp_Torus torus = adaptor.Torus();
      frame(torus.Position());
      w.f(torus.MajorRadius());
      w.f(torus.MinorRadius());
      return kKindTorus;
    }
    case GeomAbs_BSplineSurface: {
      Handle(Geom_BSplineSurface) copy = Handle(Geom_BSplineSurface)::DownCast(adaptor.BSpline()->Copy());
      writeBezierSet(w, bsplinePatches(copy, box), stats);
      return kKindBezierSet;
    }
    case GeomAbs_BezierSurface: {
      // One code path with B-splines, so a trimmed Bezier face is segmented
      // to its parameter box like any other patch set.
      Handle(Geom_BSplineSurface) bs = GeomConvert::SurfaceToBSplineSurface(adaptor.Bezier());
      writeBezierSet(w, bsplinePatches(bs, box), stats);
      return kKindBezierSet;
    }
    case GeomAbs_SurfaceOfExtrusion:
    case GeomAbs_SurfaceOfRevolution: {
      UVMap candidate;
      const bool revolution = type == GeomAbs_SurfaceOfRevolution;
      const BezierSet set =
        revolution ? revolutionPatches(adaptor, box, candidate) : extrusionPatches(adaptor, box, candidate);
      const double error = worstOffKernel(adaptor, box, set, candidate);
      if (!(error <= kExactTolerance)) throw NoExactPath(revolution ? "revolution record off the kernel" : "extrusion record off the kernel");
      writeBezierSet(w, set, stats);
      map = candidate;
      if (revolution) stats.exactRevolutions++;
      else stats.exactExtrusions++;
      return kKindBezierSet;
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

// Fallback for classes without an exact record: a grid of bicubic Bezier
// patches interpolating the kernel's surface at 4 x 4 points each, in the
// face's own parameters, refined until the mid-point error is under 1e-3 mm.
// The face is flagged `fitted`; its structure follows the geometry.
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
  auto cubic = [](double s, double out[4]) {
    out[0] = std::pow(1 - s, 3);
    out[1] = 3 * s * std::pow(1 - s, 2);
    out[2] = 3 * s * s * (1 - s);
    out[3] = std::pow(s, 3);
  };

  int nU = 1, nV = 1;
  for (;;) {
    BezierSet set;
    set.degU = 3;
    set.degV = 3;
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
          cubic(mid[0], bu);
          cubic(mid[1], bv);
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
        Patch patch{u0, u1, v0, v1, {}};
        // Pole (a, b): a along u, b along v; u fastest.
        for (int b = 0; b < 4; b++) {
          for (int a = 0; a < 4; a++) {
            patch.poles.insert(patch.poles.end(), {c[a][b].x, c[a][b].y, c[a][b].z, 1});
          }
        }
        set.patches.push_back(std::move(patch));
      }
    }
    const double worst = std::max(worstU, worstV);
    if (worst <= fitTolerance || nU * nV >= 4096) {
      stats.surfaceFitMm = std::max(stats.surfaceFitMm, worst);
      stats.fittedSurfaces++;
      writeBezierSet(w, set, stats);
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
  std::vector<double> values;  // line: ua va ub vb; arc: cu cv r a0 sweep; bezier: (u*w, v*w, w) a pole
  int degree = 0;
  bool rational = false;
};

// A parameter-space point. A struct, not a type alias: the binding generator
// picks up aliases in custom code, even in an anonymous namespace.
struct Point2 {
  double p[2];
  double operator[](int i) const { return p[i]; }
};

inline Point2 trimPoint(const TrimCurve& curve, double tau) {
  if (curve.type == kCurveLine) {
    const auto& v = curve.values;
    return {v[0] + (v[2] - v[0]) * tau, v[1] + (v[3] - v[1]) * tau};
  }
  if (curve.type == kCurveArc) {
    const auto& v = curve.values;
    const double angle = v[3] + v[4] * tau;
    return {v[0] + v[2] * std::cos(angle), v[1] + v[2] * std::sin(angle)};
  }
  double u = 0, v = 0, w = 0;
  for (int k = 0; k <= curve.degree; k++) {
    const double b = bernstein(curve.degree, k, tau);
    u += b * curve.values[k * 3];
    v += b * curve.values[k * 3 + 1];
    w += b * curve.values[k * 3 + 2];
  }
  return {u / w, v / w};
}

inline TrimCurve bezierTrim(const std::vector<Point2>& points, const std::vector<double>& weights) {
  TrimCurve curve{kCurveBezier, {}, static_cast<int>(points.size()) - 1, false};
  for (size_t k = 0; k < points.size(); k++) {
    const double w = weights.empty() ? 1 : weights[k];
    if (w != 1) curve.rational = true;
    curve.values.insert(curve.values.end(), {points[k][0] * w, points[k][1] * w, w});
  }
  return curve;
}

inline void bsplineToBeziers(const Handle(Geom2d_BSplineCurve)& bs, std::vector<TrimCurve>& out) {
  Geom2dConvert_BSplineCurveToBezierCurve converter(bs);
  const int arcs = converter.NbArcs();
  for (int i = 1; i <= arcs; i++) {
    Handle(Geom2d_BezierCurve) arc = converter.Arc(i);
    std::vector<Point2> points;
    std::vector<double> weights;
    for (int j = 1; j <= arc->NbPoles(); j++) {
      points.push_back({arc->Pole(j).X(), arc->Pole(j).Y()});
      weights.push_back(arc->IsRational() ? arc->Weight(j) : 1);
    }
    out.push_back(bezierTrim(points, weights));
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

// Cubic Hermite pieces of a parameter-space curve p(tau), tau in [0, 1], with
// derivatives by central differences. `distance` measures, for a pair of
// parameter points, their 3D distance on the surface. The error of a piece
// is measured at kTrimSamples interior points against the same parameter of
// the source (a parametric distance, so never below the geometric one there).
// `pieces` is fixed by the caller from the curve's class and knot structure;
// when the error exceeds kTrimCeilingMm the count is multiplied once by
// kTrimRefinement, a step fixed for every trim, never an error-driven search.
// The structure follows the geometry only where a trim's error crosses the
// ceiling. Returns the piece count written; `worst` is the largest error.
inline int hermitePieces(const std::function<Point2(double)>& p, int basePieces,
                         const std::function<double(const Point2&, const Point2&)>& distance,
                         std::vector<TrimCurve>& out, double& worst) {
  auto derivative = [&](double tau) {
    const double h = 1e-6;
    const double a = std::max(0.0, tau - h), b = std::min(1.0, tau + h);
    const Point2 pa = p(a), pb = p(b);
    return Point2{(pb[0] - pa[0]) / (b - a), (pb[1] - pa[1]) / (b - a)};
  };
  auto build = [&](int pieces, std::vector<TrimCurve>& curves) {
    double error = 0;
    for (int k = 0; k < pieces; k++) {
      const double t0 = static_cast<double>(k) / pieces;
      const double t1 = static_cast<double>(k + 1) / pieces;
      const double dt = t1 - t0;
      const Point2 a = p(t0), b = p(t1);
      const Point2 da = derivative(t0), db = derivative(t1);
      const std::vector<Point2> poles{a,
                                      {a[0] + da[0] * dt / 3, a[1] + da[1] * dt / 3},
                                      {b[0] - db[0] * dt / 3, b[1] - db[1] * dt / 3},
                                      b};
      TrimCurve curve = bezierTrim(poles, {});
      for (int i = 1; i <= kTrimSamples; i++) {
        const double s = static_cast<double>(i) / (kTrimSamples + 1);
        error = std::max(error, distance(p(t0 + s * dt), trimPoint(curve, s)));
      }
      curves.push_back(std::move(curve));
    }
    return error;
  };
  std::vector<TrimCurve> curves;
  int pieces = basePieces;
  double error = build(pieces, curves);
  if (error > kTrimCeilingMm && pieces * kTrimRefinement <= 4096) {
    curves.clear();
    pieces *= kTrimRefinement;
    error = build(pieces, curves);
  }
  worst = std::max(worst, error);
  out.insert(out.end(), curves.begin(), curves.end());
  return pieces;
}

// A length for a diagnostics line: six significant digits, so a tolerance
// of 2e-7 mm does not print as 0.
inline std::string formatMm(double value) {
  char text[32];
  std::snprintf(text, sizeof(text), "%.6g", value);
  return text;
}

// The edge's pcurve on the face, directed as the edge is used in the face, in
// the kernel's (u, v). Lines, circles, ellipses and Beziers or B-splines of
// degree at most 3 are exact; anything else is approximated by cubic pieces,
// kSpanPieces a knot span. An approximation still above the ceiling after its
// refinement is admitted, with a diagnostics line that names `where`.
inline std::vector<TrimCurve> readPcurve(const TopoDS_Edge& edge, const TopoDS_Face& face,
                                         const BRepAdaptor_Surface& surface, bool& approximated, Stats& stats,
                                         const std::string& where) {
  double first = 0, last = 0;
  Handle(Geom2d_Curve) pcurve = BRep_Tool::CurveOnSurface(edge, face, first, last);
  if (pcurve.IsNull()) throw NoExactPath("edge has no pcurve on the face");
  Handle(Geom2dAdaptor_Curve) adaptor = new Geom2dAdaptor_Curve(pcurve, first, last);
  std::vector<TrimCurve> curves;
  const GeomAbs_CurveType type = adaptor->GetType();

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
  } else if (type == GeomAbs_Ellipse) {
    // Exact: kConicPieces rational quadratics over [first, last].
    const gp_Elips2d ellipse = adaptor->Ellipse();
    const gp_Pnt2d centre = ellipse.Location();
    const gp_Dir2d xAxis = ellipse.XAxis().Direction();
    const gp_Dir2d yAxis = ellipse.YAxis().Direction();
    const AxisMap pieces = conicMap(first, last);
    for (int k = 0; k < kConicPieces; k++) {
      double c[3], s[3], w[3];
      conicPiece(pieces.breaks[k], pieces.breaks[k + 1], c, s, w);
      std::vector<Point2> points;
      for (int i = 0; i < 3; i++) {
        const double x = ellipse.MajorRadius() * c[i], y = ellipse.MinorRadius() * s[i];
        points.push_back({centre.X() + x * xAxis.X() + y * yAxis.X(), centre.Y() + x * xAxis.Y() + y * yAxis.Y()});
      }
      curves.push_back(bezierTrim(points, {w[0], w[1], w[2]}));
    }
  } else if (type == GeomAbs_BSplineCurve && adaptor->Degree() <= 3) {
    Handle(Geom2d_BSplineCurve) copy = Handle(Geom2d_BSplineCurve)::DownCast(adaptor->BSpline()->Copy());
    if (copy->IsPeriodic()) copy->SetNotPeriodic();
    if (first > copy->FirstParameter() + 1e-12 || last < copy->LastParameter() - 1e-12)
      copy->Segment(first, last, 1e-12);
    bsplineToBeziers(copy, curves);
  } else if (type == GeomAbs_BezierCurve && adaptor->Degree() <= 3) {
    Handle(Geom2d_BezierCurve) copy = Handle(Geom2d_BezierCurve)::DownCast(adaptor->Bezier()->Copy());
    if (first > 1e-12 || last < 1 - 1e-12) copy->Segment(first, last);
    std::vector<Point2> points;
    std::vector<double> weights;
    for (int j = 1; j <= copy->NbPoles(); j++) {
      points.push_back({copy->Pole(j).X(), copy->Pole(j).Y()});
      weights.push_back(copy->IsRational() ? copy->Weight(j) : 1);
    }
    curves.push_back(bezierTrim(points, weights));
  } else {
    // Higher-degree B-splines and Beziers, other conics, offsets: cubic pieces,
    // kSpanPieces a knot span (the curve's own structure, not its shape).
    const int spans = std::max(1, adaptor->NbIntervals(GeomAbs_CN));
    double worst = 0;
    const int pieces = hermitePieces(
      [&](double tau) {
        const gp_Pnt2d p = adaptor->Value(first + (last - first) * tau);
        return Point2{p.X(), p.Y()};
      },
      std::min(1024, spans * kSpanPieces),
      [&](const Point2& a, const Point2& b) {
        return vlen(vsub(toVec(surface.Value(a[0], a[1])), toVec(surface.Value(b[0], b[1]))));
      },
      curves, worst);
    stats.approximatedCurves += static_cast<uint32_t>(pieces);
    stats.trimApproximationMm = std::max(stats.trimApproximationMm, worst);
    if (worst > kTrimCeilingMm)
      stats.failures.push_back(where + " pcurve: approximated within " + formatMm(worst) +
                               " mm, above the 1e-3 mm ceiling after refinement");
    approximated = true;
  }
  if (edge.Orientation() == TopAbs_REVERSED) {
    std::reverse(curves.begin(), curves.end());
    for (TrimCurve& curve : curves) reverseCurve(curve);
  }
  return curves;
}

// A trim in the kernel's (u, v) carried into a reparameterised face's (u, v).
// An iso-line, or a line along one direction, stays a line through mapped end
// points (each direction's map is monotone); anything else becomes
// kMappedTrimPieces cubic pieces.
inline void mapTrim(const TrimCurve& curve, const UVMap& map, const BRepAdaptor_Surface& surface,
                    std::vector<TrimCurve>& out, bool& approximated, Stats& stats) {
  if (curve.type == kCurveLine) {
    const auto& v = curve.values;
    // Relative to the coordinate, so a nearly iso line does not flip between
    // one line and kMappedTrimPieces cubics as the geometry moves.
    const bool alongU = std::fabs(v[3] - v[1]) <= 1e-12 * std::max({1.0, std::fabs(v[1]), std::fabs(v[3])});
    const bool alongV = std::fabs(v[2] - v[0]) <= 1e-12 * std::max({1.0, std::fabs(v[0]), std::fabs(v[2])});
    if (alongU || alongV) {
      out.push_back({kCurveLine, {map.u.map(v[0]), map.v.map(v[1]), map.u.map(v[2]), map.v.map(v[3])}});
      return;
    }
  }
  double worst = 0;
  const int pieces = hermitePieces(
    [&](double tau) {
      const Point2 p = trimPoint(curve, tau);
      return Point2{map.u.map(p[0]), map.v.map(p[1])};
    },
    kMappedTrimPieces,
    [&](const Point2& a, const Point2& b) {
      const gp_Pnt pa = surface.Value(map.u.inverse(a[0]), map.v.inverse(a[1]));
      const gp_Pnt pb = surface.Value(map.u.inverse(b[0]), map.v.inverse(b[1]));
      return vlen(vsub(toVec(pa), toVec(pb)));
    },
    out, worst);
  // Still above the ceiling after the fixed refinement: the face is fitted in
  // the kernel's parameter instead (PA-1 question 3), where trims need no map.
  if (worst > kTrimCeilingMm) throw MappedTrimOverCeiling{};
  stats.approximatedCurves += static_cast<uint32_t>(pieces);
  stats.trimApproximationMm = std::max(stats.trimApproximationMm, worst);
  approximated = true;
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

// Conservative parameter box of a written trim: exact for lines and arcs, the
// control polygon for a Bezier (positive weights keep the curve in its hull).
inline void extendBox(std::array<double, 4>& box, double u, double v) {
  box[0] = std::min(box[0], u);
  box[1] = std::max(box[1], u);
  box[2] = std::min(box[2], v);
  box[3] = std::max(box[3], v);
}

inline void extendCurveBox(std::array<double, 4>& box, const TrimCurve& curve) {
  const auto& v = curve.values;
  if (curve.type == kCurveLine) {
    extendBox(box, v[0], v[1]);
    extendBox(box, v[2], v[3]);
  } else if (curve.type == kCurveArc) {
    const double low = std::min(v[3], v[3] + v[4]);
    const double high = std::max(v[3], v[3] + v[4]);
    extendBox(box, v[0] + v[2] * std::cos(low), v[1] + v[2] * std::sin(low));
    extendBox(box, v[0] + v[2] * std::cos(high), v[1] + v[2] * std::sin(high));
    const double quarter = kPi / 2;
    for (double step = std::ceil(low / quarter); step * quarter <= high; step += 1)
      extendBox(box, v[0] + v[2] * std::cos(step * quarter), v[1] + v[2] * std::sin(step * quarter));
  } else {
    for (int k = 0; k <= curve.degree; k++) extendBox(box, v[k * 3] / v[k * 3 + 2], v[k * 3 + 1] / v[k * 3 + 2]);
  }
}

// ------------------------------------------------------ loop conformance

inline Point2 curveStart(const TrimCurve& curve) { return trimPoint(curve, 0); }
inline Point2 curveEnd(const TrimCurve& curve) { return trimPoint(curve, 1); }

// Moves a line's or a Bezier's first (`atEnd` false) or last point to `p`.
// Returns false for an arc, whose end points are not free.
inline bool moveEnd(TrimCurve& curve, const Point2& p, bool atEnd) {
  if (curve.type == kCurveLine) {
    curve.values[atEnd ? 2 : 0] = p[0];
    curve.values[atEnd ? 3 : 1] = p[1];
    return true;
  }
  if (curve.type == kCurveBezier) {
    const size_t at = atEnd ? static_cast<size_t>(curve.degree) * 3 : 0;
    const double w = curve.values[at + 2];
    curve.values[at] = p[0] * w;
    curve.values[at + 1] = p[1] * w;
    return true;
  }
  return false;
}

// Splits a line or a Bezier longer than kSplitAbove units (a step `unit` a
// direction, the larger ratio counts) kSplitAt units from its first (`atEnd`
// false) or last point. `piece` is the short part at that end and `curve` the
// rest; together they are the curve, exactly. Returns false, with `curve`
// unchanged, for a shorter curve or an arc.
inline bool splitNearEnd(TrimCurve& curve, bool atEnd, const double unit[2], TrimCurve& piece) {
  if (curve.type != kCurveLine && curve.type != kCurveBezier) return false;
  std::array<double, 4> box{INFINITY, -INFINITY, INFINITY, -INFINITY};
  extendCurveBox(box, curve);
  if (!(std::max((box[1] - box[0]) / unit[0], (box[3] - box[2]) / unit[1]) > kSplitAbove)) return false;
  const Point2 end = trimPoint(curve, atEnd ? 1 : 0);
  // Units from the end to the point at `s`, measured from that end.
  auto reach = [&](double s) {
    const Point2 p = trimPoint(curve, atEnd ? 1 - s : s);
    return std::max(std::fabs(p[0] - end[0]) / unit[0], std::fabs(p[1] - end[1]) / unit[1]);
  };
  double low = 0, high = 0;
  for (int i = 1; i <= 64 && high == 0; i++) {
    if (reach(i / 64.0) >= kSplitAt) high = i / 64.0;
    else low = i / 64.0;
  }
  if (high == 0) return false;  // a Bezier that stays near its end
  for (int i = 0; i < 60; i++) {
    const double middle = (low + high) / 2;
    (reach(middle) >= kSplitAt ? high : low) = middle;
  }
  const double tau = atEnd ? 1 - high : high;
  TrimCurve first = curve, second = curve;
  if (curve.type == kCurveLine) {
    const Point2 p = trimPoint(curve, tau);
    for (int d = 0; d < 2; d++) first.values[2 + d] = second.values[d] = p[d];
  } else {
    // De Casteljau on the homogeneous poles.
    std::vector<double> poles = curve.values;
    for (int level = 0; level <= curve.degree; level++) {
      for (int c = 0; c < 3; c++) {
        first.values[level * 3 + c] = poles[c];
        second.values[(curve.degree - level) * 3 + c] = poles[(curve.degree - level) * 3 + c];
      }
      for (int k = 0; k < (curve.degree - level) * 3; k++) poles[k] += (poles[k + 3] - poles[k]) * tau;
    }
  }
  TrimCurve& rest = atEnd ? first : second;
  box = {INFINITY, -INFINITY, INFINITY, -INFINITY};
  extendCurveBox(box, rest);
  if (box[1] - box[0] <= unit[0] && box[3] - box[2] <= unit[1]) return false;  // it would be degenerate
  piece = atEnd ? second : first;
  curve = rest;
  return true;
}

// The spacing of f32 values at |x|: a written coordinate moves by at most
// half of it when it is rounded to the wire.
inline double f32Ulp(double x) {
  const float single = static_cast<float>(std::fabs(x));
  return static_cast<double>(std::nextafter(single, std::numeric_limits<float>::infinity())) -
         static_cast<double>(single);
}

// A shoelace sum over the points of an outline, relative to its first point so
// one far from the origin loses no digits. The outline closes by a straight
// line. `area2` is twice its signed area, `boxArea` the area of its box.
struct Outline {
  Point2 origin{0, 0}, last{0, 0};
  double low[2] = {0, 0}, high[2] = {0, 0};
  double area2 = 0;
  bool empty = true;

  void add(const Point2& p) {
    if (empty) origin = p;
    empty = false;
    const Point2 q{p[0] - origin[0], p[1] - origin[1]};
    area2 += last[0] * q[1] - q[0] * last[1];
    last = q;
    for (int d = 0; d < 2; d++) {
      low[d] = std::min(low[d], q[d]);
      high[d] = std::max(high[d], q[d]);
    }
  }
  // 17 points of a trim, moved by `offset`.
  void add(const TrimCurve& curve, const Point2& offset = {0, 0}) {
    for (int i = 0; i <= 16; i++) {
      const Point2 p = trimPoint(curve, i / 16.0);
      add(Point2{p[0] + offset[0], p[1] + offset[1]});
    }
  }
  double boxArea() const { return (high[0] - low[0]) * (high[1] - low[1]); }
};

// The outline of a loop, gaps between its curves closed by straight lines.
inline Outline outlineOf(const std::vector<TrimCurve>& curves) {
  Outline outline;
  for (const TrimCurve& curve : curves) outline.add(curve);
  return outline;
}

// A closed boundary of the face once the two sides of its seams are glued: a
// hole that a seam cuts is one of these, however many pieces it is cut into.
struct GluedBoundary {
  double area2 = 0;               // twice the area inside the kernel's trims
  double size[2] = {0, 0};        // the box of those trims
  double removed2 = 0;            // twice the area that conformance took from it
  double edit = 0;                // the largest edit of its trims, in mm
  double kernel = 0;              // the kernel's tolerance of its edges, in mm
};

// Whether the face goes all the way round in u and in v (flags `closedU` and
// `closedV`). A direction is closed when one of these holds:
//   - one seam edge bounds the face on both sides, its two pcurves a whole turn
//     apart in that direction. This is the kernel's topology: a seam is there
//     or it is not, so the flag changes only when the face opens or closes;
//   - the surface is periodic there and the face's box is one period wide
//     (`IsUClosed()`, `IsVClosed()`). A helical face, whose turns end on two
//     different edges, has no seam but meets itself all the same;
//   - the face has no wire, so it is all of its surface, and the surface's two
//     ends are one curve within the kernel's tolerance.
//
// `IsUClosed()` and `IsVClosed()` are not asked about any other surface. On a
// rational B-spline they compare the weights of its first and last rows to one
// ulp (Geom_BSplineCurve::IsEqual), so the rounding of a fillet's own
// arithmetic decides, and on an offset of a B-spline they always answer no.
//
// The edge is asked about the surface, not the face: the face form also reads
// the triangulation, and a table must not depend on whether the shape was
// meshed.
inline std::array<bool, 2> closedDirections(const TopoDS_Face& face, const BRepAdaptor_Surface& surface,
                                            const double box[4]) {
  const bool periodic[2] = {surface.IsUPeriodic(), surface.IsVPeriodic()};
  std::array<bool, 2> closed{periodic[0] && surface.IsUClosed(), periodic[1] && surface.IsVClosed()};
  // The two sides of a seam are this far apart, or not apart at all.
  const double turn[2] = {periodic[0] ? surface.UPeriod() : box[1] - box[0],
                          periodic[1] ? surface.VPeriod() : box[3] - box[2]};
  TopLoc_Location location;
  const Handle(Geom_Surface)& geometry = BRep_Tool::Surface(face, location);
  std::vector<TopoDS_Edge> seams;
  for (TopExp_Explorer explorer(face, TopAbs_EDGE); explorer.More(); explorer.Next()) {
    const TopoDS_Edge& edge = TopoDS::Edge(explorer.Current());
    if (!isTrimOrientation(edge.Orientation()) || !BRep_Tool::IsClosed(edge, geometry, location)) continue;
    // Two faces of one surface can also meet at such an edge, each on one side.
    const bool bothSides = std::any_of(seams.begin(), seams.end(), [&](const TopoDS_Edge& seam) {
      return seam.IsSame(edge) && seam.Orientation() != edge.Orientation();
    });
    if (!bothSides) {
      seams.push_back(edge);
      continue;
    }
    double first, last;
    const Handle(Geom2d_Curve) one = BRep_Tool::CurveOnSurface(edge, face, first, last);
    const Handle(Geom2d_Curve) other = BRep_Tool::CurveOnSurface(TopoDS::Edge(edge.Reversed()), face, first, last);
    if (one.IsNull() || other.IsNull()) continue;
    const gp_Pnt2d a = one->Value((first + last) / 2), b = other->Value((first + last) / 2);
    if (std::fabs(a.X() - b.X()) > 0.5 * turn[0]) closed[0] = true;
    if (std::fabs(a.Y() - b.Y()) > 0.5 * turn[1]) closed[1] = true;
  }
  if (TopExp_Explorer(face, TopAbs_WIRE).More() ||
      std::any_of(box, box + 4, [](double end) { return Precision::IsInfinite(end); }))
    return closed;

  const double allowed = std::max(BRep_Tool::Tolerance(face), Precision::Confusion());
  for (int d = 0; d < 2; d++) {
    if (closed[d]) continue;
    const int across = 2 * (1 - d);
    double gap = 0;
    for (int i = 0; i <= kTrimSamples + 1; i++) {
      const double t = box[across] + (box[across + 1] - box[across]) * i / (kTrimSamples + 1);
      const gp_Pnt start = d == 0 ? surface.Value(box[0], t) : surface.Value(t, box[2]);
      const gp_Pnt end = d == 0 ? surface.Value(box[1], t) : surface.Value(t, box[3]);
      gap = std::max(gap, start.Distance(end));
    }
    closed[d] = gap <= allowed;
  }
  return closed;
}

// Traces the glued boundaries of one loop. `ownerOf` gets, for each edge use,
// the index of its boundary, or -1.
//
// A seam edge is used twice, once a direction. Where a piece of boundary ends
// at a seam use, the boundary goes on, on the surface, with what follows the
// *other* use of that edge: the two uses are the same curve, run opposite
// ways, so that use ends where this one starts. Following uses this way visits
// every piece of a hole and only those, whatever else lies on the seam and
// wherever two seams cross. Each piece is moved by whole periods to start
// where the last one ended, so the outline's area is the hole's.
//
// A boundary that does not close goes around the surface (a cylinder's rim):
// it encloses no area in (u, v) and has no owner. A seam use whose other use is
// not in the loop bounds the loop like any edge. A use of a glued seam belongs
// to the boundary on both of its ends when that is one boundary, else to none.
inline std::vector<GluedBoundary> glueSeams(const std::vector<TrimCurve>& curves, const std::vector<int>& edgeOf,
                                            const std::vector<TopoDS_Edge>& loopEdges, const TopoDS_Face& face,
                                            const double box[4], std::vector<int>& ownerOf,
                                            std::vector<bool>& glued) {
  const size_t uses = loopEdges.size();
  std::vector<GluedBoundary> boundaries;
  ownerOf.assign(uses, -1);
  glued.assign(uses, false);
  std::vector<size_t> other(uses), seams;
  for (size_t e = 0; e < uses; e++) {
    if (!BRep_Tool::IsClosed(loopEdges[e], face)) continue;
    bool found = false;
    for (size_t k = 0; k < seams.size() && !found; k++) {
      const size_t f = seams[k];
      if (glued[f] || !loopEdges[e].IsSame(loopEdges[f]) || loopEdges[e].Orientation() == loopEdges[f].Orientation())
        continue;
      other[e] = f;
      other[f] = e;
      glued[e] = glued[f] = found = true;
    }
    if (!found) seams.push_back(e);
  }
  if (std::none_of(glued.begin(), glued.end(), [](bool seam) { return seam; })) return boundaries;

  std::vector<std::vector<size_t>> curvesOf(uses);
  for (size_t i = 0; i < curves.size(); i++) curvesOf[edgeOf[i]].push_back(i);
  std::vector<bool> visited(uses, false);
  for (size_t first = 0; first < uses; first++) {
    if (glued[first] || visited[first]) continue;
    Outline outline;
    Point2 offset{0, 0}, start{0, 0}, end{0, 0};
    std::vector<size_t> members;
    bool crossed = false;
    // Each step is a permutation of the uses, so the walk comes back to `first`.
    for (size_t e = first; !visited[e];) {
      visited[e] = true;
      members.push_back(e);
      for (size_t i : curvesOf[e]) {
        const Point2 from = curveStart(curves[i]);
        if (outline.empty) start = from;
        else if (crossed) offset = {end[0] - from[0], end[1] - from[1]};
        crossed = false;
        outline.add(curves[i], offset);
        const Point2 to = curveEnd(curves[i]);
        end = {to[0] + offset[0], to[1] + offset[1]};
      }
      for (e = (e + 1) % uses; glued[e]; e = (other[e] + 1) % uses) crossed = true;
    }
    // A closed boundary ends where it started; one around the surface ends a
    // period, at least the width of the face's box, away.
    if (outline.empty || std::fabs(end[0] - start[0]) > 0.5 * (box[1] - box[0]) ||
        std::fabs(end[1] - start[1]) > 0.5 * (box[3] - box[2]))
      continue;
    for (size_t e : members) ownerOf[e] = static_cast<int>(boundaries.size());
    boundaries.push_back(
        {outline.area2, {outline.high[0] - outline.low[0], outline.high[1] - outline.low[1]}});
  }
  for (size_t e = 0; e < uses; e++) {
    if (!glued[e]) continue;
    const size_t before = (e + uses - 1) % uses, after = (e + 1) % uses;
    if (!glued[before] && !glued[after] && ownerOf[before] == ownerOf[after]) ownerOf[e] = ownerOf[before];
  }
  return boundaries;
}

enum class LoopOutcome {
  kKept,     // written (conformed to V5)
  kDropped,  // below the contract's resolution and within the kernel's 3D tolerance: dropped, recorded
  kRefused   // lost to the contract's resolution in (u, v) but real in 3D: the face is fatal
};

// One trim loop made to meet face-table-v1.md § 14 rule V5 in the face's
// written (u, v): no curve whose parameter box is within the join tolerance
// (tol_u, tol_v) of the face's parameter box, and consecutive curves that
// join within it. The kernel guarantees neither: a knot span, an approximated
// piece or a short edge can be far below the contract's resolution, and the
// pcurves of two edges meet only within their shared vertex's tolerance.
//
// Every threshold carries an f32 margin m = max(1e-3 tol, 2 ulp_f32 of the
// largest coordinate of the face box and the loop's poles; 3 ulp when a trim
// is rational, whose ends are read as quotients) a direction, so rounding the
// written words cannot turn a kept curve or a chord degenerate, nor open a join.
//   - Degenerate curves (box within tol + m) are dropped. A run of them is
//     replaced by chords, each emitted once it spans more than tol + m; the
//     chords' largest distance from the dropped curves on the surface goes to
//     `trimApproximationMm`.
//   - Every gap above tol + m, before a kept curve or a dropped one, is a
//     bridge. It is allowed only when every sampled point of the line is
//     within the 3D tolerance the kernel allows there (twice the largest of
//     the shared vertex's and the two edges' tolerances) of the previous end
//     on the surface, and it spans at most half a period in a closed
//     direction, unless the whole line is one 3D point (a pole). A refused
//     bridge leaves the loop open and sets `open`, which makes the face
//     fatal; a diagnostics line gives the distances.
//   - A gap above min(tol / 2, tol - m) and at most tol + m is closed by
//     moving the next curve's start (or the previous curve's end, when the
//     next is an arc) onto the previous end, so f32 rounding cannot open it.
//     A trim longer than kSplitAbove tolerances is split kSplitAt from the
//     joint and only that piece moves: moving the end of a long trim tilts all
//     of it, which can take far more area than the gap.
//   - A chord and an end move are resolution edits: their 3D distance goes to
//     `trimApproximationMm`. A bridge is a kernel closure: its 3D distance
//     goes to `kernelClosureMm`. Both flag the face `approximatedTrims`.
//   - Resolution edits have no ceiling in mm (V5's tolerance bounds them), but
//     they may not lose the loop. A loop left with less than kLoopAreaKept of
//     the (u, v) area it enclosed (a small hole written as a chord out and
//     back, a narrow slot whose sides an end move joins) is a sliver that
//     even-odd containment does not see: it is refused when the edits moved
//     it by more than the kernel's tolerance in 3D.
//   - The same rule holds for a hole that a seam cuts, which is in no loop of
//     its own. The invariant is the hole's own area: that of its boundary with
//     the seam glued (glueSeams), less what every edit of a trim of that
//     boundary took from it. A dropped trim took the area between it and the
//     part of the chord that stands in for it, an end move the area between
//     the two positions. So a hole is judged whole: a piece of it may be lost
//     when the rest holds its area, and a tiny hole is lost whatever is near
//     it on the seam. One that is no larger than the tolerance is refused
//     whatever is left of it, as a loop of its own of that size is: chords
//     can keep a part of it, or make a sliver of its size beside it.
// Curves and gaps already within the rule are left as they are, so a loop
// that met V5 is written unchanged. A loop with nothing above tol + m is
// measured in 3D: within the kernel's tolerance it is dropped and recorded
// (diagnostics line, `approximatedTrims`, its extent in `kernelClosureMm`);
// otherwise it is refused.
inline LoopOutcome conformLoop(std::vector<TrimCurve>& curves, const std::vector<int>& edgeOf,
                               const std::vector<TopoDS_Edge>& loopEdges, const TopoDS_Face& face,
                               const BRepAdaptor_Surface& surface, const UVMap& map, const double box[4],
                               const std::array<bool, 2>& faceClosed, const double tol[2], bool& approximated,
                               bool& open, Stats& stats, const std::string& where) {
  const size_t n = curves.size();
  std::vector<std::array<double, 4>> curveBoxes(
      n, std::array<double, 4>{INFINITY, -INFINITY, INFINITY, -INFINITY});
  std::array<double, 4> written{box[0], box[1], box[2], box[3]};
  double ulps = 2;
  for (size_t i = 0; i < n; i++) {
    extendCurveBox(curveBoxes[i], curves[i]);
    extendBox(written, curveBoxes[i][0], curveBoxes[i][2]);
    extendBox(written, curveBoxes[i][1], curveBoxes[i][3]);
    if (curves[i].type == kCurveBezier && curves[i].rational) ulps = 3;
  }
  double margin[2], degenerateAt[2], keepAt[2];
  for (int d = 0; d < 2; d++) {
    const double reach = std::max(std::fabs(written[2 * d]), std::fabs(written[2 * d + 1]));
    margin[d] = std::max(tol[d] * 1e-3, std::isfinite(reach) ? ulps * f32Ulp(reach) : 0.0);
    degenerateAt[d] = tol[d] + margin[d];
    keepAt[d] = std::max(0.0, std::min(tol[d] * 0.5, tol[d] - margin[d]));
  }
  auto exceeds = [](const Point2& a, const Point2& b, const double by[2]) {
    return std::fabs(b[0] - a[0]) > by[0] || std::fabs(b[1] - a[1]) > by[1];
  };
  std::vector<bool> degenerate(n);
  size_t firstKept = n;
  for (size_t i = 0; i < n; i++) {
    const std::array<double, 4>& curveBox = curveBoxes[i];
    degenerate[i] = curveBox[1] - curveBox[0] <= degenerateAt[0] && curveBox[3] - curveBox[2] <= degenerateAt[1];
    if (!degenerate[i] && firstKept == n) firstKept = i;
  }
  bool needed = firstKept == n;
  for (size_t i = 0; i < n && !needed; i++)
    needed = degenerate[i] || exceeds(curveEnd(curves[i]), curveStart(curves[(i + 1) % n]), keepAt);
  if (!needed) return LoopOutcome::kKept;

  auto onSurface = [&](const Point2& p) {
    return toVec(surface.Value(map.u.inverse(p[0]), map.v.inverse(p[1])));
  };
  auto apart = [&](const Point2& a, const Point2& b) { return vlen(vsub(onSurface(a), onSurface(b))); };
  // 3D distance of p from the chord a-b, through the closest parameter point.
  auto offChord = [&](const Point2& p, const Point2& a, const Point2& b) {
    const double du = b[0] - a[0], dv = b[1] - a[1];
    const double length = du * du + dv * dv;
    double t = length > 0 ? ((p[0] - a[0]) * du + (p[1] - a[1]) * dv) / length : 0;
    t = std::min(1.0, std::max(0.0, t));
    return vlen(vsub(onSurface(p), onSurface({a[0] + du * t, a[1] + dv * t})));
  };
  // The kernel's 3D tolerance where two edges' trims meet.
  auto kernelTolerance = [&](int lastEdge, int nextEdge) {
    const TopoDS_Edge& a = loopEdges[lastEdge];
    const TopoDS_Edge& b = loopEdges[nextEdge];
    TopoDS_Vertex vertex;
    if (!TopExp::CommonVertex(a, b, vertex)) vertex = TopExp::LastVertex(a, true);
    double allowed = std::max(BRep_Tool::Tolerance(a), BRep_Tool::Tolerance(b));
    if (!vertex.IsNull()) allowed = std::max(allowed, BRep_Tool::Tolerance(vertex));
    return allowed;
  };
  // The largest 3D tolerance of the loop's edges and vertices.
  auto loopTolerance = [&]() {
    double kernel = 0;
    for (size_t e = 0; e < loopEdges.size(); e++)
      kernel = std::max(kernel, kernelTolerance(static_cast<int>(e), static_cast<int>(e)));
    return kernel;
  };
  // Whether a line from `from` (the kernel's end of a trim of `lastEdge`) to
  // `to` (the start of a trim of `nextEdge`) may close the gap between them,
  // and its 3D distance from `from` (the edit it makes) in `deviation`.
  auto bridge = [&](const Point2& from, const Point2& to, int lastEdge, int nextEdge, double& deviation) {
    // Every point of the line within the kernel's tolerance of `from` on the
    // surface. Sampling the line, not only its ends, keeps a jump across a
    // seam or a period, whose ends coincide in 3D, open. Applied within one
    // edge too, so a single-edge loop that does not close stays open.
    const double allowed = 2 * kernelTolerance(lastEdge, nextEdge) + 1e-7;
    const Vec3 start = onSurface(from);
    double gap = 0;
    for (int i = 1; i <= kTrimSamples + 1; i++) {
      const double s = static_cast<double>(i) / (kTrimSamples + 1);
      const Point2 p{from[0] + (to[0] - from[0]) * s, from[1] + (to[1] - from[1]) * s};
      gap = std::max(gap, vlen(vsub(onSurface(p), start)));
    }
    deviation = gap;
    // A jump over half a period or more is never a gap (N1): on a small
    // closed surface with a large tolerance, the 3D test alone passes it. A
    // line that is one point in 3D runs along a pole instead (a wire without
    // its degenerated edge), where any span is right.
    for (int d = 0; d < 2 && gap > Precision::Confusion(); d++) {
      const bool periodic = d == 0 ? surface.IsUPeriodic() : surface.IsVPeriodic();
      const bool closed = faceClosed[d] || (d == 0 ? surface.IsUClosed() : surface.IsVClosed());
      if (!periodic && !closed) continue;
      const double period = periodic ? (d == 0 ? surface.UPeriod() : surface.VPeriod()) : box[2 * d + 1] - box[2 * d];
      const AxisMap& axis = d == 0 ? map.u : map.v;
      const double span = std::fabs(axis.inverse(to[d]) - axis.inverse(from[d]));
      if (span > 0.5 * period) {
        stats.failures.push_back(where + ": trims " + formatMm(span) + " apart in " + (d == 0 ? "u" : "v") +
                                 ", over half the period " + formatMm(period) + "; loop left open");
        return false;
      }
    }
    if (gap > allowed) {
      stats.failures.push_back(where + ": trims " + formatMm(gap) + " mm apart, above the tolerance " +
                               formatMm(allowed) + " mm there; loop left open");
      return false;
    }
    return true;
  };

  // Every edit below is charged to the boundary that owns the trim it edits.
  std::vector<int> ownerOf;
  std::vector<bool> glued;
  std::vector<GluedBoundary> boundaries = glueSeams(curves, edgeOf, loopEdges, face, box, ownerOf, glued);
  for (size_t e = 0; e < loopEdges.size(); e++)
    if (ownerOf[e] >= 0)
      boundaries[ownerOf[e]].kernel =
          std::max(boundaries[ownerOf[e]].kernel, kernelTolerance(static_cast<int>(e), static_cast<int>(e)));

  // Start at a kept curve, or anywhere when every curve is degenerate.
  const size_t start = firstKept == n ? 0 : firstKept;
  std::vector<TrimCurve> out;
  std::vector<int> outEdge;
  Point2 anchor = curveStart(curves[start]);
  std::vector<size_t> run;            // dropped curves since the anchor
  double editError = 0;               // resolution edits: chords and end moves (word 6)
  double closureError = 0;            // kernel closures: bridges (word 15)
  bool edited = false;
  auto edit = [&](double mm, int owner) {
    edited = true;
    editError = std::max(editError, mm);
    if (owner >= 0) boundaries[owner].edit = std::max(boundaries[owner].edit, mm);
  };
  auto closure = [&](double mm) {
    edited = true;
    closureError = std::max(closureError, mm);
  };
  // The dropped curves since the anchor are now stood in for by the segment
  // from the anchor to `to`: their distance from it is the approximation.
  auto settleRun = [&](const Point2& to) {
    // The closest point to `p` of the segment, in units of the tolerance.
    const double du = (to[0] - anchor[0]) / degenerateAt[0], dv = (to[1] - anchor[1]) / degenerateAt[1];
    const double length = du * du + dv * dv;
    auto foot = [&](const Point2& p) {
      const double t = length > 0 ? ((p[0] - anchor[0]) / degenerateAt[0] * du +
                                     (p[1] - anchor[1]) / degenerateAt[1] * dv) / length : 0;
      const double s = std::min(1.0, std::max(0.0, t));
      return Point2{anchor[0] + (to[0] - anchor[0]) * s, anchor[1] + (to[1] - anchor[1]) * s};
    };
    Point2 last = anchor;
    for (size_t i : run) {
      const TrimCurve& curve = curves[i];
      const int owner = ownerOf[edgeOf[i]];
      // kTrimSamples interior points and the end of each dropped curve (PA-1
      // S3: at least 8 samples an approximated piece).
      for (int k = 1; k <= kTrimSamples + 1; k++) {
        const double tau = static_cast<double>(k) / (kTrimSamples + 1);
        edit(offChord(trimPoint(curve, tau), anchor, to), owner);
      }
      // Between the curve and its part of the segment. Consecutive curves share
      // a foot, so the parts add up to all that the segment took.
      const Point2 end = curveEnd(curve);
      if (owner >= 0) {
        Outline taken;
        taken.add(last);
        taken.add(curve);
        taken.add(foot(end));
        taken.add(foot(last));
        boundaries[owner].removed2 += taken.area2;
      }
      last = end;
    }
    run.clear();
  };
  auto emitChord = [&](const Point2& to, int edge) {
    settleRun(to);
    out.push_back({kCurveLine, {anchor[0], anchor[1], to[0], to[1]}});
    outEdge.push_back(edge);
    anchor = to;
  };
  // Moves the first or last point of a curve to `p`; of a long one, only a
  // short piece split off at that end, written after what `out` holds. The
  // previous curve (`atEnd`) is out.back(), so its piece follows it; the next
  // one's piece goes before it.
  // The area between the two positions is charged to `owner`.
  auto moveJoint = [&](TrimCurve& curve, const Point2& p, bool atEnd, int edge, int owner) {
    TrimCurve piece;
    const bool split = splitNearEnd(curve, atEnd, degenerateAt, piece);
    TrimCurve& moving = split ? piece : curve;
    Outline before, after;
    if (!atEnd) before.add(p);
    before.add(moving);
    if (atEnd) before.add(p);
    if (!moveEnd(moving, p, atEnd)) return false;
    after.add(moving);
    if (owner >= 0) boundaries[owner].removed2 += before.area2 - after.area2;
    if (split) {
      out.push_back(std::move(piece));
      outEdge.push_back(edge);
    }
    return true;
  };
  // Closes the gap from the anchor to `next`, the start of a kept curve of
  // `nextEdge`; `lastEnd` is the end of the curve before it (dropped or not).
  auto closeGap = [&](TrimCurve* nextCurve, const Point2& lastEnd, int lastEdge, int nextEdge) {
    const Point2 next = curveStart(*nextCurve);
    if (!exceeds(anchor, next, keepAt)) {
      settleRun(next);
      return;
    }
    if (!exceeds(anchor, next, degenerateAt)) {
      const double moved = apart(anchor, next);
      // At the end of a seam's side, the joint belongs to the hole that cuts it.
      const int owner = ownerOf[glued[nextEdge] ? lastEdge : nextEdge];
      if (moveJoint(*nextCurve, anchor, false, nextEdge, owner) ||
          (!out.empty() && moveJoint(out.back(), next, true, outEdge.back(), owner))) {
        settleRun(next);
        edit(moved, owner);
        stats.loopGapsClosed++;
        return;
      }
      // Two arcs: neither end is free. Within the tolerance the join holds;
      // above it a line closes it, as for any other gap.
      if (!exceeds(anchor, next, tol)) {
        settleRun(next);
        return;
      }
    }
    double deviation = 0;
    if (!bridge(lastEnd, next, lastEdge, nextEdge, deviation)) {
      settleRun(next);
      open = true;
      return;
    }
    // A run within one edge is bridged by its chord, not a gap.
    if (lastEdge != nextEdge || run.empty()) {
      stats.loopGapsClosed++;
      closure(deviation);
    }
    emitChord(next, nextEdge);
  };

  Point2 lastEnd = anchor;
  int lastEdge = edgeOf[(start + n - 1) % n];
  bool dropped = false;
  for (size_t k = 0; k < n; k++) {
    const size_t i = (start + k) % n;
    if (degenerate[i]) {
      // The gap before a dropped curve is a bridge like any other (S1): the
      // chord that later stands in for the run would otherwise swallow it.
      const Point2 first = curveStart(curves[i]);
      if (k > 0 && exceeds(lastEnd, first, degenerateAt)) {
        double deviation = 0;
        if (bridge(lastEnd, first, lastEdge, edgeOf[i], deviation)) {
          stats.loopGapsClosed++;
          closure(deviation);
        } else {
          // Left open: what is pending ends at `lastEnd`, the rest starts at
          // `first`. The face is fatal through `open` either way.
          open = true;
          if (exceeds(anchor, lastEnd, keepAt))
            emitChord(lastEnd, lastEdge);
          else
            settleRun(lastEnd);
          anchor = first;
        }
      }
      dropped = true;
      run.push_back(i);
      lastEnd = curveEnd(curves[i]);
      lastEdge = edgeOf[i];
      stats.degenerateTrimsDropped++;
      if (exceeds(anchor, lastEnd, degenerateAt)) emitChord(lastEnd, edgeOf[i]);
      continue;
    }
    TrimCurve next = curves[i];
    if (k > 0) closeGap(&next, lastEnd, lastEdge, edgeOf[i]);
    out.push_back(std::move(next));
    outEdge.push_back(edgeOf[i]);
    anchor = lastEnd = curveEnd(curves[i]);
    lastEdge = edgeOf[i];
  }
  if (out.empty()) {
    // Nothing of the loop is above the contract's resolution in (u, v). Its
    // size in 3D decides (S2): a parameterisation that is far from uniform
    // can make a real hole small in (u, v).
    double low[3] = {INFINITY, INFINITY, INFINITY}, high[3] = {-INFINITY, -INFINITY, -INFINITY};
    for (const TrimCurve& curve : curves)
      for (int i = 0; i <= kTrimSamples + 1; i++) {
        const Vec3 p = onSurface(trimPoint(curve, static_cast<double>(i) / (kTrimSamples + 1)));
        const double xyz[3] = {p.x, p.y, p.z};
        for (int a = 0; a < 3; a++) {
          low[a] = std::min(low[a], xyz[a]);
          high[a] = std::max(high[a], xyz[a]);
        }
      }
    const double extent = vlen({high[0] - low[0], high[1] - low[1], high[2] - low[2]});
    const double kernel = loopTolerance();
    curves.clear();
    if (extent <= kernel) {
      approximated = true;
      stats.kernelClosureMm = std::max(stats.kernelClosureMm, extent);
      stats.failures.push_back(where + ": every trim below the join tolerance and the loop " + formatMm(extent) +
                               " mm across, within the kernel's tolerance " + formatMm(kernel) +
                               " mm; loop dropped");
      return LoopOutcome::kDropped;
    }
    stats.failures.push_back(where + ": every trim below the join tolerance but the loop " + formatMm(extent) +
                             " mm across, above the kernel's tolerance " + formatMm(kernel) + " mm; face refused");
    return LoopOutcome::kRefused;
  }
  // The closing gap, back to the first written curve.
  // A piece split off it is written last, where the loop closes.
  TrimCurve front = out.front();
  closeGap(&front, lastEnd, lastEdge, outEdge.front());
  out.front() = std::move(front);
  if (dropped || edited) approximated = true;
  // V5's resolution may simplify a loop, never lose it, nor a hole that a seam
  // makes part of it. The noise floor keeps a kernel loop that enclosed
  // nothing to begin with out of the comparison.
  if (!open && (dropped || edited)) {
    bool refused = false;
    auto check = [&](const char* what, double source, double kept, double scale, double moved, double kernel) {
      if (!(source > 1e-9 * scale) || kept >= kLoopAreaKept * source) return;
      const bool lost = moved > kernel;
      stats.failures.push_back(where + ": the join tolerance collapses " + what + " to a sliver, " + formatMm(moved) +
                               " mm from its trims, " + (lost ? "above" : "within") + " the kernel's tolerance " +
                               formatMm(kernel) + " mm" + (lost ? "; face refused" : ""));
      refused = refused || lost;
    };
    // Twice the areas, each positive before the edits.
    const Outline source = outlineOf(curves);
    const double kept = outlineOf(out).area2 * (source.area2 < 0 ? -1 : 1);
    check("the loop", std::fabs(source.area2), kept, source.boxArea(), editError, loopTolerance());
    for (const GluedBoundary& hole : boundaries) {
      const double area = std::fabs(hole.area2), scale = hole.size[0] * hole.size[1];
      const bool resolved = hole.size[0] > degenerateAt[0] || hole.size[1] > degenerateAt[1];
      if (!resolved && area > 1e-9 * scale && hole.edit > hole.kernel) {
        stats.failures.push_back(where + ": a hole on the seam within the join tolerance, " + formatMm(hole.edit) +
                                 " mm from its trims as written, above the kernel's tolerance " +
                                 formatMm(hole.kernel) + " mm; face refused");
        refused = true;
        continue;
      }
      check("a hole on the seam", area, area - hole.removed2 * (hole.area2 < 0 ? -1 : 1), scale, hole.edit,
            hole.kernel);
    }
    if (refused) {
      curves.clear();
      return LoopOutcome::kRefused;
    }
  }
  stats.trimApproximationMm = std::max(stats.trimApproximationMm, editError);
  stats.kernelClosureMm = std::max(stats.kernelClosureMm, closureError);
  curves = std::move(out);
  return LoopOutcome::kKept;
}

// ---------------------------------------------------------------- extraction

enum Section : int {
  kFaces = 0,
  kSurfaces,
  kLoops,
  kCurves,
  kTrimPoles,
  kEdges,
  kEdgePoints,
  kFaceBoxes,
  kLoopBoxes,
  kFaceIds,
  kEdgeIds,
  kSectionWords  // the word sections; four shadows and the diagnostics follow
};

struct PartTable {
  Words sections[kSectionWords];
  Words faceInfo;  // section 16
  std::string diagnostics;
  uint32_t faceCount = 0, loopCount = 0, curveCount = 0, poleCount = 0, edgeCount = 0, pointCount = 0;
  bool closed = false;
  double bounds[6] = {0, 0, 0, 0, 0, 0};
  Stats stats;
};

inline bool kernelClosed(const TopoDS_Shape& shape) {
  int shells = 0;
  for (TopExp_Explorer explorer(shape, TopAbs_SHELL); explorer.More(); explorer.Next()) {
    shells++;
    if (!BRep_Tool::IsClosed(explorer.Current())) return false;
  }
  if (shells == 0) return false;
  TopExp_Explorer loose(shape, TopAbs_FACE, TopAbs_SHELL);
  return !loose.More();
}

inline void extractPart(const TopoDS_Shape& shape, double linearTolerance, double angularTolerance,
                        uint32_t materialIndex, PartTable& table) {
  Words& faces = table.sections[kFaces];
  Words& surfaces = table.sections[kSurfaces];
  Words& loops = table.sections[kLoops];
  Words& curveWords = table.sections[kCurves];
  Words& poles = table.sections[kTrimPoles];
  Words& edgeWords = table.sections[kEdges];
  Words& pointWords = table.sections[kEdgePoints];
  Words& faceBoxes = table.sections[kFaceBoxes];
  Words& loopBoxes = table.sections[kLoopBoxes];
  Words& faceIds = table.sections[kFaceIds];
  Words& edgeIds = table.sections[kEdgeIds];
  Words& faceInfo = table.faceInfo;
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

  double partBox[6] = {INFINITY, INFINITY, INFINITY, -INFINITY, -INFINITY, -INFINITY};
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
    const std::array<bool, 2> closed = closedDirections(face, adaptor, box);
    if (closed[0]) flags |= kFlagClosedU;
    if (closed[1]) flags |= kFlagClosedV;
    // A face with no wire is bounded by its surface alone, as one with the
    // natural restriction is (a closed surface unified into one face, such
    // as a whole torus after ShapeUpgrade_UnifySameDomain).
    const bool untrimmed = BRep_Tool::NaturalRestriction(face) || !TopExp_Explorer(face, TopAbs_WIRE).More();
    // V5's join tolerance on the face's parameter box (face-table-v1.md § 14).
    const double joinTolerance[2] = {std::max(1e-6, 1e-4 * (box[1] - box[0])),
                                     std::max(1e-6, 1e-4 * (box[3] - box[2]))};
    if (untrimmed) flags |= kFlagUntrimmed;

    // Surface record: exact when the class has one, else a fit. A face that
    // fails both is written as the identity plane, so the sections stay
    // tiled, and is marked fatal in faceInfo. Stats are restored when a
    // tentative record is replaced.
    uint32_t failure = 0;
    const uint32_t surfaceOffset = surfaces.size();
    uint32_t kind = kKindPlane;
    UVMap map;
    Words record;
    const Stats beforeRecord = stats;
    auto fit = [&]() {
      record.clear();
      map = UVMap{};
      try {
        writeFittedSurface(record, adaptor, box, stats);
        kind = kKindBezierSet;
        flags |= kFlagFitted;
      } catch (const Standard_Failure&) {
        record.clear();
      }
    };
    try {
      kind = writeExactSurface(record, adaptor, type, box, map, stats);
    } catch (const NoExactPath&) {
      fit();
    } catch (const Standard_Failure&) {
      fit();
    }

    // Trim loops, wires in explorer order, curves in connected order, into
    // this face's own buffers so a refit can rebuild them. An untrimmed face
    // has none (its parameter box is the face).
    Words faceLoops, faceCurves, facePoles, faceLoopBoxes;
    uint32_t loopCount = 0, curveCount = 0, poleCount = 0;
    bool approximated = false;
    const TopoDS_Wire outerWire = BRepTools::OuterWire(face);
    auto buildLoops = [&]() {
      faceLoops.clear();
      faceCurves.clear();
      facePoles.clear();
      faceLoopBoxes.clear();
      loopCount = curveCount = poleCount = 0;
      approximated = false;
      failure = 0;
      for (TopExp_Explorer wireExplorer(face, TopAbs_WIRE); wireExplorer.More(); wireExplorer.Next()) {
        if (untrimmed) {
          stats.untrimmedLoopsDropped++;
          continue;
        }
        const TopoDS_Wire& wire = TopoDS::Wire(wireExplorer.Current());
        if (!isTrimOrientation(wire.Orientation())) {
          stats.skippedWires++;
          continue;
        }
        std::vector<TrimCurve> curves;
        std::vector<int> edgeOf;  // a curve's edge, an index into loopEdges
        const std::vector<TopoDS_Edge> loopEdges = trimEdgesOf(wire, face, stats);
        bool dropped = false;
        for (size_t e = 0; e < loopEdges.size(); e++) {
          const TopoDS_Edge& edge = loopEdges[e];
          try {
            std::vector<TrimCurve> piece = readPcurve(edge, face, adaptor, approximated, stats,
                                                      "face " + std::to_string(ordinal));
            if (map.mapped()) {
              for (const TrimCurve& curve : piece) mapTrim(curve, map, adaptor, curves, approximated, stats);
            } else {
              curves.insert(curves.end(), piece.begin(), piece.end());
            }
            edgeOf.resize(curves.size(), static_cast<int>(e));
          } catch (const NoExactPath& error) {
            // The edge's curves would be missing from the loop: fatal (I7).
            dropped = true;
            stats.failures.push_back("face " + std::to_string(ordinal) + " pcurve: " + error.what());
          } catch (const Standard_Failure& error) {
            dropped = true;
            stats.failures.push_back("face " + std::to_string(ordinal) + " pcurve: " + describe(error));
          }
        }
        if (curves.empty()) {
          // A wire with no trimming edge use is skipped harmlessly; one whose
          // every pcurve failed would lose a boundary or a hole.
          stats.skippedWires++;
          if (dropped) failure = std::max(failure, kFailWireDropped);
          continue;
        }
        if (dropped && failure == 0) failure = kFailTrimDropped;
        edgeOf.resize(curves.size(), static_cast<int>(loopEdges.size()) - 1);
        bool open = false;
        const LoopOutcome outcome =
            conformLoop(curves, edgeOf, loopEdges, face, adaptor, map, box, closed, joinTolerance, approximated, open,
                        stats,
                        "face " + std::to_string(ordinal) + " loop " + std::to_string(loopCount));
        // A gap the kernel does not allow leaves the loop open (a boundary
        // with a hole in it); a loop that is real in 3D but below the
        // contract's resolution, or collapsed by it, would be lost. Neither
        // is drawn (I7).
        if (open) failure = std::max(failure, kFailTrimDropped);
        if (outcome == LoopOutcome::kRefused) failure = std::max(failure, kFailWireDropped);
        if (outcome != LoopOutcome::kKept) continue;
        std::array<double, 4> loopBox{INFINITY, -INFINITY, INFINITY, -INFINITY};
        faceLoops.u(table.curveCount + curveCount);
        faceLoops.u(static_cast<uint32_t>(curves.size()));
        faceLoops.u(wire.IsSame(outerWire) ? kLoopOuter : 0);
        faceLoops.u(0);
        for (const TrimCurve& curve : curves) {
          extendCurveBox(loopBox, curve);
          uint32_t header = curve.type;
          if (curve.type == kCurveBezier) {
            header |= static_cast<uint32_t>(curve.degree) << 8;
            if (curve.rational) header |= kCurveRational;
            faceCurves.u(header);
            faceCurves.u(table.poleCount + poleCount);
            for (int k = 0; k < 6; k++) faceCurves.u(0);
            for (double value : curve.values) facePoles.f(value);
            poleCount += static_cast<uint32_t>(curve.degree + 1);
          } else {
            faceCurves.u(header);
            for (double value : curve.values) faceCurves.f(value);
            for (size_t k = curve.values.size(); k < 7; k++) faceCurves.u(0);
          }
          curveCount++;
        }
        faceLoopBoxes.f(roundedDown(loopBox[0]));
        faceLoopBoxes.f(roundedUp(loopBox[1]));
        faceLoopBoxes.f(roundedDown(loopBox[2]));
        faceLoopBoxes.f(roundedUp(loopBox[3]));
        loopCount++;
      }
    };
    if (!record.data.empty()) {
      try {
        buildLoops();
      } catch (const MappedTrimOverCeiling&) {
        // Replace the exact record by a fit in the kernel's parameter and
        // rebuild the trims without a map. The stats of the first attempt
        // are discarded; the refit is counted.
        stats = beforeRecord;
        stats.failures.push_back("face " + std::to_string(ordinal) +
                                 ": mapped trim above the 1e-3 mm ceiling; surface fitted");
        flags &= ~kFlagFitted;
        fit();
        if (!record.data.empty()) buildLoops();
      }
    }
    if (record.data.empty()) {
      stats.failures.push_back("face " + std::to_string(ordinal) + ": no surface record (surface class " +
                               std::to_string(static_cast<int>(type)) + ")");
      kind = kKindPlane;
      flags &= ~kFlagFitted;
      map = UVMap{};
      writeFrame(record, kIdentityFrame);
      buildLoops();
      failure = kFailNoRecord;
    }
    surfaces.append(record);
    loops.append(faceLoops);
    curveWords.append(faceCurves);
    poles.append(facePoles);
    loopBoxes.append(faceLoopBoxes);
    const uint32_t firstLoop = table.loopCount;
    table.loopCount += loopCount;
    table.curveCount += curveCount;
    table.poleCount += poleCount;
    if (approximated) flags |= kFlagApproximatedTrims;

    {
      Bnd_Box bnd;
      BRepBndLib::Add(face, bnd, false);
      std::array<double, 6> bounds{0, 0, 0, 0, 0, 0};
      if (bnd.IsVoid()) {
        // Not in the part box (a zero box would pull in the origin).
        stats.failures.push_back("face " + std::to_string(ordinal) + ": void bounding box");
      } else {
        bounds = {bnd.GetXMin(), bnd.GetYMin(), bnd.GetZMin(), bnd.GetXMax(), bnd.GetYMax(), bnd.GetZMax()};
        for (int k = 0; k < 3; k++) {
          partBox[k] = std::min(partBox[k], bounds[k]);
          partBox[k + 3] = std::max(partBox[k + 3], bounds[k + 3]);
        }
      }
      for (int k = 0; k < 6; k++) faceBoxes.f(k < 3 ? roundedDown(bounds[k]) : roundedUp(bounds[k]));
    }

    // An untrimmed face on an unbounded surface (a plane or an infinite
    // cylinder with no wire) has no finite record to draw.
    if (untrimmed && failure == 0 &&
        !(std::isfinite(box[0]) && std::isfinite(box[1]) && std::isfinite(box[2]) && std::isfinite(box[3]) &&
          !Precision::IsInfinite(box[0]) && !Precision::IsInfinite(box[1]) && !Precision::IsInfinite(box[2]) &&
          !Precision::IsInfinite(box[3]))) {
      stats.failures.push_back("face " + std::to_string(ordinal) +
                               ": untrimmed face on an unbounded surface; no finite record");
      failure = kFailNoRecord;
    }
    const uint32_t mapBits = (map.u.conic ? kMapU : 0u) | (map.v.conic ? kMapV : 0u);
    faceInfo.u(mapBits | (failure << 8) | (static_cast<uint32_t>(type) << 16));
    if (failure) stats.failedFaces++;

    // Edges of this face, first seen in face order.
    for (TopExp_Explorer edgeExplorer(face, TopAbs_EDGE); edgeExplorer.More(); edgeExplorer.Next())
      addEdge(edgeExplorer.Current(), static_cast<int>(ordinal));

    faces.u(kind);
    faces.u(surfaceOffset);
    faces.u(firstLoop);
    faces.u(loopCount);
    faces.u(flags);
    faces.u(ordinal);
    faces.u(materialIndex);
    for (double b : box) faces.f(b);
    for (int k = 11; k < 16; k++) faces.u(0);
  }
  table.faceCount = ordinal;

  // Free edges, after the face edges (the edge mesh extractor's order).
  for (TopExp_Explorer edgeExplorer(shape, TopAbs_EDGE, TopAbs_FACE); edgeExplorer.More(); edgeExplorer.Next())
    addEdge(edgeExplorer.Current(), -1);

  for (int index = 1; index <= edges.Extent(); index++) {
    const TopoDS_Edge& edge = TopoDS::Edge(edges.FindKey(index));
    edgeIds.u(static_cast<uint32_t>(ReplicadShapeHashCode(edge, ReplicadShapeHashUpperBound)));
    const std::vector<uint32_t>& adjacent = edgeFaces[index - 1];
    edgeWords.u(adjacent.size() > 0 ? adjacent[0] : kNone);
    edgeWords.u(adjacent.size() > 1 ? adjacent[1] : kNone);
    edgeWords.u(table.pointCount);
    const uint32_t countAt = edgeWords.size();
    edgeWords.u(0);
    uint32_t points = 0;
    if (!BRep_Tool::Degenerated(edge)) {
      try {
        BRepAdaptor_Curve curve(edge);
        GCPnts_TangentialDeflection deflection(curve, angularTolerance, linearTolerance);
        for (int i = 1; i <= deflection.NbPoints(); i++) {
          const gp_Pnt p = deflection.Value(i);
          pointWords.f(p.X());
          pointWords.f(p.Y());
          pointWords.f(p.Z());
          points++;
        }
      } catch (const Standard_Failure& failure) {
        stats.failures.push_back("edge " + std::to_string(index - 1) + ": " + describe(failure));
      }
    }
    edgeWords.data[countAt] = points;
    table.pointCount += points;
  }
  table.edgeCount = static_cast<uint32_t>(edges.Extent());
  table.closed = kernelClosed(shape);
  if (table.faceCount > 0)
    for (int k = 0; k < 6; k++) table.bounds[k] = partBox[k];
  for (const std::string& failure : stats.failures) table.diagnostics += failure + "\n";
}

}  // namespace replicad_face_table
}  // namespace

class ReplicadFaceTableData;
inline ReplicadFaceTableData ReplicadExtractFaceTable(
  const TopoDS_Shape& shape,
  double linearTolerance,
  double angularTolerance,
  int materialIndex);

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
  int materialIndex
) {
  using namespace replicad_face_table;
  PartTable table;
  extractPart(shape, linearTolerance, angularTolerance, static_cast<uint32_t>(materialIndex), table);

  constexpr uint32_t headerBytes = 384;
  constexpr uint32_t sectionCount = 17;
  const Words* shadowOf[4] = {&table.sections[kSurfaces], &table.sections[kCurves], &table.sections[kTrimPoles],
                              &table.sections[kFaces]};
  uint32_t lengths[sectionCount];
  for (uint32_t i = 0; i < kSectionWords; i++) lengths[i] = table.sections[i].size() * 4;
  for (uint32_t i = 0; i < 4; i++) lengths[kSectionWords + i] = static_cast<uint32_t>(shadowOf[i]->wide.size() * 8);
  lengths[15] = static_cast<uint32_t>(table.diagnostics.size());
  lengths[16] = table.faceInfo.size() * 4;
  uint32_t offsets[sectionCount];
  uint32_t total = headerBytes;
  for (uint32_t i = 0; i < sectionCount; i++) {
    offsets[i] = total;
    total += (lengths[i] + 7) / 8 * 8;
  }

  ReplicadFaceTableData result;
  result.bytesPtr_ = static_cast<uint8_t*>(std::calloc(total, 1));
  if (!result.bytesPtr_) throw std::bad_alloc();
  result.bytesSize_ = static_cast<int>(total);

  uint32_t head[64] = {0};
  head[0] = 0x324E4654u;  // 'TFN2'
  head[1] = 3;
  head[2] = headerBytes;
  head[3] = sectionCount;
  for (uint32_t i = 0; i < 16; i++) {
    head[4 + i * 2] = offsets[i];
    head[5 + i * 2] = lengths[i];
  }
  head[36] = table.faceCount;
  head[37] = table.loopCount;
  head[38] = table.curveCount;
  head[39] = table.poleCount;
  head[40] = table.sections[kSurfaces].size();
  head[41] = table.edgeCount;
  head[42] = table.pointCount;
  head[43] = table.closed ? 1u : 0u;
  head[44] = table.stats.bezierPatches;
  head[45] = table.stats.approximatedCurves;
  head[46] = table.stats.fittedSurfaces;
  head[47] = static_cast<uint32_t>(table.stats.failures.size());
  head[48] = table.stats.leftHandedFrames;
  head[49] = table.stats.exactRevolutions;
  head[50] = table.stats.exactExtrusions;
  head[51] = static_cast<uint32_t>(materialIndex);
  head[52] = table.stats.failedFaces;
  head[53] = offsets[16];
  head[54] = lengths[16];
  std::memcpy(result.bytesPtr_, head, sizeof(head));

  double reals[16] = {0};
  for (int k = 0; k < 6; k++) reals[k] = table.bounds[k];
  reals[6] = table.stats.trimApproximationMm;
  reals[7] = table.stats.surfaceFitMm;
  reals[8] = table.stats.skippedInternalEdges;
  reals[9] = table.stats.skippedSlitEdges;
  reals[10] = table.stats.skippedWires;
  reals[11] = table.stats.unorderedLoops;
  reals[12] = table.stats.untrimmedLoopsDropped;
  reals[13] = table.stats.degenerateTrimsDropped;
  reals[14] = table.stats.loopGapsClosed;
  reals[15] = table.stats.kernelClosureMm;
  std::memcpy(result.bytesPtr_ + 256, reals, sizeof(reals));

  for (uint32_t i = 0; i < kSectionWords; i++) {
    if (lengths[i] > 0) std::memcpy(result.bytesPtr_ + offsets[i], table.sections[i].data.data(), lengths[i]);
  }
  for (uint32_t i = 0; i < 4; i++) {
    if (lengths[kSectionWords + i] > 0)
      std::memcpy(result.bytesPtr_ + offsets[kSectionWords + i], shadowOf[i]->wide.data(), lengths[kSectionWords + i]);
  }
  if (!table.diagnostics.empty())
    std::memcpy(result.bytesPtr_ + offsets[15], table.diagnostics.data(), table.diagnostics.size());
  if (lengths[16] > 0) std::memcpy(result.bytesPtr_ + offsets[16], table.faceInfo.data.data(), lengths[16]);
  return result;
}

class ReplicadFaceTableExtractor {
public:
  // One part of a face table (version 1, `TFN2`) for `shape`. `linearTolerance`
  // (mm) and `angularTolerance` (radians) set the edge polylines, as the edge
  // mesh extractor's do; `materialIndex` is written in every face record.
  static ReplicadFaceTableData extract(
    const TopoDS_Shape& shape,
    double linearTolerance,
    double angularTolerance,
    int materialIndex
  ) {
    return ReplicadExtractFaceTable(shape, linearTolerance, angularTolerance, materialIndex);
  }
};

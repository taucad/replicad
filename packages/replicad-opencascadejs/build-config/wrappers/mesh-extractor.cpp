// Face-triangulation extractor used by Replicad's render path.
//
// `ReplicadMeshExtractor::extract` meshes the shape, walks every triangulated
// face occurrence, and packs four malloc'd arrays for bulk JS reads:
//   vertices   : float[]  (xyz per node)
//   normals    : float[]  (xyz per node; omitted when skipNormals=true)
//   triangles  : uint32[] (three vertex indices per triangle)
//   faceGroups : int32[]  ({indexStart, indexCount, faceHash} per face)
//
// Face occurrences are intentionally not deduplicated. Unlike shared edges,
// repeated faces in aggregate topology are observable output occurrences.

#include <BRepAdaptor_Surface.hxx>
#include <BRepBuilderAPI_MakeFace.hxx>
#include <BRepMesh_IncrementalMesh.hxx>
#include <BRep_Builder.hxx>
#include <BRep_Tool.hxx>
#include <Geom_Surface.hxx>
#include <TopExp_Explorer.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Face.hxx>
#include <IMeshTools_Parameters.hxx>
#include <BRepLProp_SLProps.hxx>
#include <OSD_ThreadPool.hxx>
#include <Precision.hxx>
#include <Standard_Failure.hxx>
#include <cstdlib>
#include <vector>

template <typename Result>
inline Result ReplicadExtractFaceMesh(
  const TopoDS_Shape& shape,
  bool skipNormals);

inline int ReplicadConfigureThreadPool() {
#if defined(__EMSCRIPTEN_PTHREADS__)
  const Handle(OSD_ThreadPool)& pool = OSD_ThreadPool::DefaultPool(-1);
  const int threadCount = pool->NbThreads();
  pool->SetNbDefaultThreadsToLaunch(threadCount);
  return threadCount;
#else
  return 1;
#endif
}

class ReplicadMeshData {
public:
  ReplicadMeshData()
    : verticesPtr_(nullptr), normalsPtr_(nullptr),
      trianglesPtr_(nullptr), faceGroupsPtr_(nullptr),
      verticesSize_(0), normalsSize_(0),
      trianglesSize_(0), faceGroupsSize_(0) {}

  ~ReplicadMeshData() {
    std::free(verticesPtr_);
    std::free(normalsPtr_);
    std::free(trianglesPtr_);
    std::free(faceGroupsPtr_);
  }

  ReplicadMeshData(const ReplicadMeshData& other)
    : verticesPtr_(other.verticesPtr_), normalsPtr_(other.normalsPtr_),
      trianglesPtr_(other.trianglesPtr_), faceGroupsPtr_(other.faceGroupsPtr_),
      verticesSize_(other.verticesSize_), normalsSize_(other.normalsSize_),
      trianglesSize_(other.trianglesSize_), faceGroupsSize_(other.faceGroupsSize_) {
    auto& moved = const_cast<ReplicadMeshData&>(other);
    moved.verticesPtr_ = nullptr;
    moved.normalsPtr_ = nullptr;
    moved.trianglesPtr_ = nullptr;
    moved.faceGroupsPtr_ = nullptr;
  }

  int getVerticesPtr() const { return static_cast<int>(reinterpret_cast<uintptr_t>(verticesPtr_)); }
  int getNormalsPtr() const { return static_cast<int>(reinterpret_cast<uintptr_t>(normalsPtr_)); }
  int getTrianglesPtr() const { return static_cast<int>(reinterpret_cast<uintptr_t>(trianglesPtr_)); }
  int getFaceGroupsPtr() const { return static_cast<int>(reinterpret_cast<uintptr_t>(faceGroupsPtr_)); }
  int getVerticesSize() const { return verticesSize_; }
  int getNormalsSize() const { return normalsSize_; }
  int getTrianglesSize() const { return trianglesSize_; }
  int getFaceGroupsSize() const { return faceGroupsSize_; }

private:
  using Coordinate = float;

  float* verticesPtr_;
  float* normalsPtr_;
  uint32_t* trianglesPtr_;
  int32_t* faceGroupsPtr_;
  int verticesSize_;
  int normalsSize_;
  int trianglesSize_;
  int faceGroupsSize_;

  template <typename Result>
  friend Result ReplicadExtractFaceMesh(const TopoDS_Shape&, bool);
};

template <typename Result>
inline Result ReplicadExtractFaceMesh(
  const TopoDS_Shape& shape,
  bool skipNormals
) {
  using Coordinate = typename Result::Coordinate;
  int totalNodes = 0;
  int totalTriangles = 0;
  int totalFaces = 0;

  for (TopExp_Explorer explorer(shape, TopAbs_FACE); explorer.More(); explorer.Next()) {
    TopLoc_Location location;
    Handle(Poly_Triangulation) triangulation = BRep_Tool::Triangulation(
      TopoDS::Face(explorer.Current()), location);
    if (triangulation.IsNull()) continue;
    totalNodes += triangulation->NbNodes();
    totalTriangles += triangulation->NbTriangles();
    totalFaces++;
  }

  Result result;
  result.verticesSize_ = totalNodes * 3;
  result.verticesPtr_ = static_cast<Coordinate*>(
    std::malloc(result.verticesSize_ * sizeof(Coordinate)));
  if (!result.verticesPtr_ && result.verticesSize_ > 0) throw std::bad_alloc();

  if (!skipNormals) {
    result.normalsSize_ = totalNodes * 3;
    result.normalsPtr_ = static_cast<Coordinate*>(
      std::malloc(result.normalsSize_ * sizeof(Coordinate)));
    if (!result.normalsPtr_ && result.normalsSize_ > 0) throw std::bad_alloc();
  }

  result.trianglesSize_ = totalTriangles * 3;
  result.trianglesPtr_ = static_cast<uint32_t*>(
    std::malloc(result.trianglesSize_ * sizeof(uint32_t)));
  if (!result.trianglesPtr_ && result.trianglesSize_ > 0) throw std::bad_alloc();

  result.faceGroupsSize_ = totalFaces * 3;
  result.faceGroupsPtr_ = static_cast<int32_t*>(
    std::malloc(result.faceGroupsSize_ * sizeof(int32_t)));
  if (!result.faceGroupsPtr_ && result.faceGroupsSize_ > 0) throw std::bad_alloc();

  int vertexOffset = 0;
  int triangleOffset = 0;
  int faceGroupOffset = 0;

  for (TopExp_Explorer explorer(shape, TopAbs_FACE); explorer.More(); explorer.Next()) {
    const TopoDS_Face& face = TopoDS::Face(explorer.Current());
    TopLoc_Location location;
    Handle(Poly_Triangulation) triangulation = BRep_Tool::Triangulation(face, location);
    if (triangulation.IsNull()) continue;

    const gp_Trsf& transformation = location.Transformation();
    const int nodeCount = triangulation->NbNodes();
    const int triangleCount = triangulation->NbTriangles();

    for (int index = 1; index <= nodeCount; index++) {
      const gp_Pnt point = triangulation->Node(index).Transformed(transformation);
      const int base = (vertexOffset + index - 1) * 3;
      result.verticesPtr_[base] = static_cast<Coordinate>(point.X());
      result.verticesPtr_[base + 1] = static_cast<Coordinate>(point.Y());
      result.verticesPtr_[base + 2] = static_cast<Coordinate>(point.Z());
    }

    const bool isReversed = face.Orientation() == TopAbs_REVERSED;
    if (!skipNormals) {
      TopoDS_Face forwardFace = TopoDS::Face(face.Oriented(TopAbs_FORWARD));
      forwardFace.Location(TopLoc_Location());

      TopLoc_Location surfaceLocation;
      const bool hasSurface = !BRep_Tool::Surface(forwardFace, surfaceLocation).IsNull();
      if (hasSurface) {
        BRepAdaptor_Surface adaptor(forwardFace, false);
        BRepLProp_SLProps properties(adaptor, 1, 1e-12);

        for (int index = 1; index <= nodeCount; index++) {
          gp_Dir normal(0, 0, 1);
          if (triangulation->HasUVNodes()) {
            const gp_Pnt2d uv = triangulation->UVNode(index);
            properties.SetParameters(uv.X(), uv.Y());
            if (properties.IsNormalDefined()) normal = properties.Normal();
          }
          normal.Transform(transformation);
          if (isReversed) normal.Reverse();

          const int base = (vertexOffset + index - 1) * 3;
          result.normalsPtr_[base] = static_cast<Coordinate>(normal.X());
          result.normalsPtr_[base + 1] = static_cast<Coordinate>(normal.Y());
          result.normalsPtr_[base + 2] = static_cast<Coordinate>(normal.Z());
        }
      } else {
        for (int index = 1; index <= nodeCount; index++) {
          const int base = (vertexOffset + index - 1) * 3;
          result.normalsPtr_[base] = static_cast<Coordinate>(0.0);
          result.normalsPtr_[base + 1] = static_cast<Coordinate>(0.0);
          result.normalsPtr_[base + 2] = static_cast<Coordinate>(1.0);
        }
      }
    }

    const bool isMirrored = transformation.VectorialPart().Determinant() < 0.0;
    const int faceTriangleStart = triangleOffset;

    for (int index = 1; index <= triangleCount; index++) {
      const Poly_Triangle& triangle = triangulation->Triangle(index);
      int first = triangle.Value(1);
      int second = triangle.Value(2);
      int third = triangle.Value(3);
      if (isReversed ^ isMirrored) std::swap(second, third);

      result.trianglesPtr_[triangleOffset] = static_cast<uint32_t>(first - 1 + vertexOffset);
      result.trianglesPtr_[triangleOffset + 1] = static_cast<uint32_t>(second - 1 + vertexOffset);
      result.trianglesPtr_[triangleOffset + 2] = static_cast<uint32_t>(third - 1 + vertexOffset);
      triangleOffset += 3;
    }

    result.faceGroupsPtr_[faceGroupOffset] = faceTriangleStart;
    result.faceGroupsPtr_[faceGroupOffset + 1] = triangleOffset - faceTriangleStart;
    result.faceGroupsPtr_[faceGroupOffset + 2] =
      ReplicadShapeHashCode(face, ReplicadShapeHashUpperBound);
    faceGroupOffset += 3;
    vertexOffset += nodeCount;
  }

  return result;
}

inline std::vector<int32_t> ReplicadCollectFaceIds(const TopoDS_Shape& shape) {
  std::vector<int32_t> ids;
  for (TopExp_Explorer explorer(shape, TopAbs_FACE); explorer.More(); explorer.Next()) {
    const TopoDS_Face& face = TopoDS::Face(explorer.Current());
    TopLoc_Location location;
    if (BRep_Tool::Triangulation(face, location).IsNull()) continue;
    ids.push_back(ReplicadShapeHashCode(face, ReplicadShapeHashUpperBound));
  }
  return ids;
}

// BRepMesh triangulates a face from its boundary, so a face with no wire (a
// closed surface unified into one face, such as a whole torus after
// ShapeUpgrade_UnifySameDomain) gets no triangle, and the mesh view loses it.
// Such a face is bounded by its surface alone: it is meshed as the
// natural-restriction face of that surface, built in the face's own frame,
// and the triangulation is stored on the original face.
//   - A stored triangulation is kept only when its deflection is at most the
//     requested one, BRepMesh's own rule for the faces it meshes, so
//     `clean: false` never keeps a coarser mesh than asked for.
//   - Faces with any wire, or on an infinite surface, are left as they are.
//   - An OCCT failure on one face loses that face only, as for any other
//     face BRepMesh cannot mesh.
//   - `indicator` (may be null) can break the pass between and inside faces;
//     the caller throws on `WasBroken()`.
inline void ReplicadMeshWirelessFaces(
  const TopoDS_Shape& shape,
  const IMeshTools_Parameters& parameters,
  const Handle(ReplicadUserBreakIndicator)& indicator = Handle(ReplicadUserBreakIndicator)()
) {
  for (TopExp_Explorer explorer(shape, TopAbs_FACE); explorer.More(); explorer.Next()) {
    if (!indicator.IsNull() && (indicator->WasBroken() || indicator->UserBreak())) return;
    const TopoDS_Face& face = TopoDS::Face(explorer.Current());
    if (TopExp_Explorer(face, TopAbs_WIRE).More()) continue;
    TopLoc_Location location;
    const Handle(Poly_Triangulation) stored = BRep_Tool::Triangulation(face, location);
    if (!stored.IsNull() && stored->Deflection() <= parameters.Deflection) continue;
    try {
      // In the face's own frame: the triangulation is read back with the
      // face's location, as BRepMesh's is.
      TopoDS_Face bare = TopoDS::Face(face.Located(TopLoc_Location()).Oriented(TopAbs_FORWARD));
      const Handle(Geom_Surface) surface = BRep_Tool::Surface(bare);
      if (surface.IsNull()) continue;
      double u0, u1, v0, v1;
      surface->Bounds(u0, u1, v0, v1);
      if (Precision::IsInfinite(u0) || Precision::IsInfinite(u1) ||
          Precision::IsInfinite(v0) || Precision::IsInfinite(v1)) continue;
      BRepBuilderAPI_MakeFace maker(surface, u0, u1, v0, v1, Precision::Confusion());
      if (!maker.IsDone()) continue;
      const TopoDS_Face natural = maker.Face();
      IMeshTools_Parameters single = parameters;
      single.InParallel = false;
      TopLoc_Location naturalLocation;
      if (indicator.IsNull()) {
        BRepMesh_IncrementalMesh mesher(natural, single);
      } else {
        BRepMesh_IncrementalMesh mesher(natural, single, indicator->Start());
        if (indicator->WasBroken()) return;
      }
      const Handle(Poly_Triangulation) triangulation =
        BRep_Tool::Triangulation(natural, naturalLocation);
      if (triangulation.IsNull()) continue;
      BRep_Builder().UpdateFace(face, triangulation);
    } catch (const Standard_Failure&) {
      // This face stays without a new triangulation.
    }
  }
}

class ReplicadMeshExtractor {
public:
  static void mesh(
    const TopoDS_Shape& shape,
    double tolerance,
    double angularTolerance
  ) {
    // Replicad intentionally rebuilds the face mesh so a later, coarser
    // tolerance request is not silently served by OCCT's cached finer mesh.
    BRepTools::Clean(shape, false);
    BRepMesh_IncrementalMesh mesher(
      shape,
      tolerance,
      false,
      angularTolerance,
      ReplicadConfigureThreadPool() > 1);
    ReplicadMeshWirelessFaces(shape, mesher.Parameters());
  }

  static ReplicadMeshData extract(
    const TopoDS_Shape& shape,
    double tolerance,
    double angularTolerance,
    bool skipNormals
  ) {
    mesh(shape, tolerance, angularTolerance);
    return ReplicadExtractFaceMesh<ReplicadMeshData>(shape, skipNormals);
  }

  // `mesh` with the clean made explicit and an optional user break.
  //   clean     : true is `mesh` (drop every cached triangulation first);
  //               false keeps the shape's triangulation, so OCCT re-meshes
  //               only faces that have none or a coarser one than requested.
  //   userBreak : a disabled `ReplicadUserBreak` attaches no progress
  //               indicator. A break throws `ReplicadUserBreakError` and may
  //               leave some faces meshed and others not.
  static void meshWithOptions(
    const TopoDS_Shape& shape,
    double tolerance,
    double angularTolerance,
    bool clean,
    const ReplicadUserBreak& userBreak
  ) {
    if (clean) BRepTools::Clean(shape, false);
    Handle(ReplicadUserBreakIndicator) indicator =
      ReplicadMakeUserBreakIndicator(userBreak);
    if (indicator.IsNull()) {
      BRepMesh_IncrementalMesh mesher(
        shape,
        tolerance,
        false,
        angularTolerance,
        ReplicadConfigureThreadPool() > 1);
      ReplicadMeshWirelessFaces(shape, mesher.Parameters());
      return;
    }

    IMeshTools_Parameters parameters;
    parameters.Deflection = tolerance;
    parameters.Angle = angularTolerance;
    parameters.Relative = false;
    parameters.InParallel = ReplicadConfigureThreadPool() > 1;
    BRepMesh_IncrementalMesh mesher(shape, parameters, indicator->Start());
    if (indicator->WasBroken()) throw ReplicadUserBreakError();
    ReplicadMeshWirelessFaces(shape, parameters, indicator);
    if (indicator->WasBroken()) throw ReplicadUserBreakError();
  }

  // `extract` with the clean made explicit and an optional user break; see
  // `meshWithOptions`. With clean=true and a disabled break it returns the
  // same data as `extract`.
  static ReplicadMeshData extractWithOptions(
    const TopoDS_Shape& shape,
    double tolerance,
    double angularTolerance,
    bool skipNormals,
    bool clean,
    const ReplicadUserBreak& userBreak
  ) {
    meshWithOptions(shape, tolerance, angularTolerance, clean, userBreak);
    return ReplicadExtractFaceMesh<ReplicadMeshData>(shape, skipNormals);
  }
};

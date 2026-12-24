# `TFN2` part buffer

`ReplicadFaceTableExtractor.extract(shape, linearTolerance, angularTolerance, materialIndex)` returns one part of Tau's face table version 1 (`tau.face-table/1`) as one byte buffer. The buffer is a part, not a table. Tau's neutral writer (`@taucad/brep-table-core`) writes the container: the prefix, the JSON header, the word directory, instances, materials and the structure signature. It takes a part input that `@taucad/occt-core` decodes from this buffer. occt-core holds the one decoder.

This note states the layout for that decoder. The writer is `build-config/wrappers/face-table-extractor.cpp`, and its header comment repeats the layout. The record layouts inside the sections are the face table contract's (`face-table-v1.md` §§ 5 to 8 and 12).

**Versioning.** Header word 1 is the buffer version. Any layout change bumps it. A reader refuses a version or a header size (word 2) it does not know, and the host falls back to the mesh view. The version is **3**. Version 2 had 16 sections and no `faceInfo`; it was never published.

**Golden bytes.** `__tests__/fixtures/face-table/box-10x20x30.tfn2` holds the buffer for `BRepPrimAPI_MakeBox(10, 20, 30)`, extracted with `(0.1, 0.5, 0)`. The `faceIds` and `edgeIds` sections are zeroed in it, because shape hashes depend on the session. The package test compares a fresh extraction with it.

## Header: 384 bytes

All values are little-endian.

### `u32[64]` at byte 0

| Word     | Value                                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------------ |
| 0        | Magic `TFN2` (`0x324E4654`)                                                                                  |
| 1        | Buffer version: 3                                                                                            |
| 2        | Header bytes: 384                                                                                            |
| 3        | Section count: 17                                                                                            |
| 4 to 35  | `{offset, length}` in bytes from the buffer start, for sections 0 to 15                                      |
| 36       | faces                                                                                                        |
| 37       | loops                                                                                                        |
| 38       | curves                                                                                                       |
| 39       | trimPoles                                                                                                    |
| 40       | surfaceWords                                                                                                 |
| 41       | edges                                                                                                        |
| 42       | edgePoints                                                                                                   |
| 43       | Flags. Bit 0: closed. Every shell is closed as `BRep_Tool::IsClosed` answers, and every face is in a shell   |
| 44       | Bézier patches written                                                                                       |
| 45       | Trim pieces approximated                                                                                     |
| 46       | Surfaces fitted                                                                                              |
| 47       | Diagnostics lines. This counts every line, benign ones included, so it is not a refusal signal               |
| 48       | Left-handed kernel frames. They are written as the kernel gives them, and Tau's writer normalises them (§ 6) |
| 49       | Revolution faces written as exact Bézier sets                                                                |
| 50       | Extrusion faces written as exact Bézier sets                                                                 |
| 51       | Material index written in every face record (the `extract` argument)                                         |
| 52       | **Faces with a fatal failure**: faces whose `faceInfo` cause is not 0                                        |
| 53, 54   | `{offset, length}` of section 16 (`faceInfo`)                                                                |
| 55 to 63 | Reserved, 0                                                                                                  |

### `f64[16]` at byte 256

| Word   | Value                                                                                              |
| ------ | -------------------------------------------------------------------------------------------------- |
| 0 to 5 | Part box (min xyz, max xyz): the union of the face boxes. A face with a void box is left out of it |
| 6      | `tolerance.trimApproximation` in mm (see "Approximated trims" and "Loop conformance")              |
| 7      | `tolerance.surfaceFit` in mm: the largest error of a fitted record, 0 when none                    |
| 8      | Internal or external edges skipped                                                                 |
| 9      | Slit edges skipped                                                                                 |
| 10     | Wires skipped                                                                                      |
| 11     | Loops kept in explorer order                                                                       |
| 12     | Loops dropped on untrimmed faces                                                                   |
| 13     | Trims below V5's join tolerance, dropped (see "Loop conformance")                                  |
| 14     | Gaps between trims closed (see "Loop conformance")                                                 |
| 15     | Kernel closures: the largest 3D deviation in mm, 0 when none (see "Loop conformance")              |

## Sections

Each section starts 8-byte aligned. They come in this order:

| #   | Name          | Element | Content                                                                                        |
| --- | ------------- | ------- | ---------------------------------------------------------------------------------------------- |
| 0   | `faces`       | `u32`   | 16 words a face (§ 5.1). Words 11 to 15 are 0                                                  |
| 1   | `surfaces`    | `u32`   | Surface records of § 6, kinds 0 to 4 and 7                                                     |
| 2   | `loops`       | `u32`   | 4 words a loop (§ 5.4)                                                                         |
| 3   | `curves`      | `u32`   | 8 words a curve (§ 5.5), types 0 to 2                                                          |
| 4   | `trimPoles`   | `f32`   | 3 a pole, homogeneous `(u·w, v·w, w)` (§ 5.6)                                                  |
| 5   | `edges`       | `u32`   | 4 words an edge: `faceA`, `faceB`, first point, point count (§ 5.8)                            |
| 6   | `edgePoints`  | `f32`   | 3 a point (§ 5.8)                                                                              |
| 7   | `faceBoxes`   | `f32`   | 6 a face: the kernel's box (`BRepBndLib`), rounded outward. Advisory; the writer recomputes it |
| 8   | `loopBoxes`   | `f32`   | 4 a loop, from the written curves, rounded outward. Advisory                                   |
| 9   | `faceIds`     | `i32`   | Replicad shape hash per face: the mesh's `faceGroups[].faceId`                                 |
| 10  | `edgeIds`     | `i32`   | Replicad shape hash per edge: the mesh's `edgeGroups[].edgeId`                                 |
| 11  | `surfaces64`  | `f64`   | Shadow of `surfaces`: each float word's `f64` value, `NaN` at `u32` words (§ 12)               |
| 12  | `curves64`    | `f64`   | Shadow of `curves`                                                                             |
| 13  | `trimPoles64` | `f64`   | Shadow of `trimPoles`                                                                          |
| 14  | `faces64`     | `f64`   | Shadow of `faces`                                                                              |
| 15  | `diagnostics` | UTF-8   | One line for each face or edge that was not written exactly                                    |
| 16  | `faceInfo`    | `u32`   | One word a face, host-only; see below                                                          |

Sections are tiled canonically (§ 5.11):

- surface records come in face order;
- a face's first loop is the running loop count;
- a loop's first curve is the running curve count;
- a Bézier trim's first pole is the running pole count.

Faces are walked in `TopExp_Explorer(FACE)` order. Edges are walked in the order of the edge mesh extractor. So ordinals equal the mesh view's (§ 8).

### `faceInfo`

`faceInfo` is never written into a table. The decoder carries it into the part input's host-only fields.

| Bits     | Meaning                                                                                                                                                                             |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 to 3   | Parameter map. Bit 0 set: the face's `u` is the writer's patch-linear parameter. Bit 1 set: the same for `v`. 0 means the kernel's parameter in both directions. Bits 2 and 3 are 0 |
| 4 to 7   | Reserved, 0                                                                                                                                                                         |
| 8 to 11  | Fatal failure cause (see below)                                                                                                                                                     |
| 12 to 15 | Reserved, 0                                                                                                                                                                         |
| 16 to 31 | The kernel's surface class (`GeomAbs_SurfaceType`: 0 plane, 1 cylinder, 2 cone, 3 sphere, 4 torus, 5 Bézier, 6 B-spline, 7 revolution, 8 extrusion, 9 offset, 10 other)             |

The fatal failure causes are:

- **0**: none.
- **1**: no record to draw. Either the face has no exact and no fitted record, and its record is a placeholder identity plane, or it is untrimmed on an unbounded surface (a plane or an infinite cylinder with no wire), whose box is infinite.
- **2**: a loop is incomplete. An edge's pcurve could not be written, so its curves are missing from a loop, or a gap between two trims is above what the kernel allows there (see "Loop conformance"), so the loop is open.
- **3**: a loop is missing. Every pcurve of a wire failed, or the loop is below V5's resolution in `(u, v)`, or would lose its enclosed area to it, but is larger than the kernel's tolerance in 3D (see "Loop conformance").

A face with a cause keeps its words, so the sections stay tiled and the buffer decodes. It must not be drawn, though: a placeholder plane, or a face with a lost hole, is wrong geometry (I7).

- The decoder returns the list of fatal faces.
- When header word 52 is not 0, the host refuses the `brep` view with `BREP_FACE_UNSUPPORTED` before it writes a table. It names the first fatal face's ordinal and surface class, and the mesh view stays.
- An edge-polyline failure, a void face box and a refit (see "Approximated trims") are diagnostics lines only. They are not fatal.

## Content rules

- **Records.** Kinds 5 and 6 are retired.
  - A surface of extrusion or revolution whose generating curves are lines, circles, ellipses, Béziers or B-splines is written as an exact rational Bézier set (kind 7). An arc is a rational quadratic of at most 90°.
  - Bézier sets store `u32` counts and u-fastest poles, with the identity frame and poles in part space.
- **Degree.** A kernel face whose degree is above 13 in either direction is fitted (§ 6). That covers a B-spline or Bézier face, and the profile of a revolution or an extrusion.
- **Periodic B-spline faces.** The surface is segmented to the face's parameter box while it is still periodic, so a box that crosses the seam keeps its own parameters. When the patches do not cover the face's box (within 1e-7 of its span), the face is fitted.
- **Fitted faces.** A face with no exact record gets a grid of bicubic patches in the kernel's parameter, flagged `fitted`. Its structure follows the geometry.
- **Untrimmed faces.** An untrimmed face (`BRep_Tool::NaturalRestriction`, or a face with no wire) has no loops. A face with no wire is bounded by its surface alone: a closed surface that `ShapeUpgrade_UnifySameDomain` merged into one face, such as a whole torus, has none.
- **Flags.** The per-face `fitted` and `approximatedTrims` flags and the per-part `closed` flag come from this writer and the kernel. Nothing is derived from edges.
- **Closed directions.** The per-face `closedU` and `closedV` flags say that the face goes all the way round in that direction. They follow how the kernel built the face:
  - one seam edge bounds the face on both sides, its two pcurves a whole turn apart; or
  - the surface is periodic and the face's parameter box is one period wide, as for one turn of a thread, which ends on two different edges; or
  - the face has no wire, and the two ends of its surface are one curve within the kernel's tolerance.

  `IsUClosed()` and `IsVClosed()` are not used on a surface that is not periodic. On a rational B-spline they compare weights to one unit in the last place, so a full-turn fillet read closed or open with the rounding of its arithmetic. On an offset of a B-spline they always answer no.
- **Seam edges.** A seam edge is closed on its one face (`BRep_Tool::IsClosed(edge, face)`). It is written with `faceB = NONE`, like a free edge: `NONE` covers both cases, and the buffer does not tell them apart.

### Patch-linear parameter

For a revolution, and for an extrusion along a circle or an ellipse, the exact record cannot use the kernel's angle. Each circle or ellipse direction over `[t0, t1]` is cut into four equal pieces, `a_k = t0 + k (t1 − t0) / 4`. Each piece is a rational quadratic with weights `(1, cos h, 1)`, where `h` is half its sweep.

Inside piece `k`, the patch-linear parameter of a kernel angle `t` is:

```
p(t) = a_k + (a_(k+1) − a_k) · s,   s = (tan((t − m) / 2) / tan(h / 2) + 1) / 2
```

Here `m` is the piece's middle. The break values map to themselves, so the face's parameter box and period are unchanged. The inverse is `t = m + 2 atan(tan(h / 2) (2 s − 1))`.

- A revolution always maps `u`. It maps `v` too when its profile is a circle or an ellipse.
- An extrusion maps `u` when its direction curve is a circle or an ellipse.
- `faceInfo` bits 0 and 1 say which directions are mapped.
- The face box (face words 7 to 10), the patch boxes and the trims are all in the mapped parameter: the record's own (PA-1 question 3).

### Approximated trims

The kernel pcurves that are written exactly are lines, circles, ellipses (four rational quadratics), and Béziers or B-splines of degree at most 3. Any other pcurve, and any non-iso trim on a mapped face, is approximated by cubic Hermite pieces. The face is then flagged `approximatedTrims`. An iso line on a mapped face stays one line through mapped end points, by a test relative to the coordinate's size.

The piece count is fixed by the curve's class and its knot structure:

- a kernel pcurve gets 4 pieces a knot span;
- a mapped trim gets 8 pieces for each source curve.

The error is measured at 15 interior points of each piece. It is the 3D distance on the surface between the piece and the source at the same parameter, which is never below the geometric distance at that point. The largest error goes to `f64` word 6.

When a trim's error exceeds the **ceiling of 1e-3 mm**, its piece count is multiplied once by **4**. This is a fixed step, not an error-driven search. After that step:

- a mapped trim still over the ceiling makes its face fitted in the kernel's parameter, with unmapped trims. A diagnostics line records the refit;
- a kernel pcurve approximation still over the ceiling is recorded in word 6 as it is, and a diagnostics line names the face and the error.

The ceiling bounds each converted piece. It does not bound word 6, which also carries the resolution edits of "Loop conformance".

So the structure stays the same while the kernel's topology and knot structure do and no trim crosses the ceiling. A kernel B-spline record follows its knot structure. That is face-table-v1 § 9's limit, not this writer's.

### Loop conformance

Every loop meets rule V5 of face-table-v1 § 14 in the face's written `(u, v)`. The join tolerance is `tol_u = max(1e-6, 1e-4 × (u1 − u0))` from the face box, and the same in `v`. The kernel guarantees neither half of the rule: a knot span, an approximated piece or a short edge can be far below that resolution, and the pcurves of two edges meet only within their shared vertex's tolerance.

Every threshold below carries an `f32` margin `m = max(1e-3 × tol, 2 × ulp_f32(c))` a direction, where `c` is the largest magnitude of the face box's and the loop's written coordinates (a Bézier's poles included) in that direction. The factor is 3 instead of 2 when a trim of the loop is rational, because a reader divides its end poles by their weights. Rounding a written coordinate moves it by at most half an ulp, so with this margin rounding cannot make a kept trim or a chord degenerate, nor open a join, however far the face is from the origin.

- **Degenerate trims.** A trim whose parameter box is within `tol + m` in both directions is dropped. A run of them is replaced by lines (chords) from the last kept point. A chord is emitted as soon as it spans more than `tol + m`, so a chord is never degenerate itself. The largest 3D distance between a dropped trim (at 15 interior points and its end, PA-1 S3) and the segment that replaced it goes to `f64` word 6, and the face is flagged `approximatedTrims`. Word 13 counts the dropped trims.
- **Gaps above the tolerance.** Every gap above `tol + m` is a bridge, whether the trim after it is kept or dropped (a chord over a run of dropped trims would otherwise swallow the gap). A bridge is a line, allowed only when:
  - every point of the line (15 interior samples and its end) is, on the surface, within twice the largest of the shared vertex's and the two edges' tolerances of the previous trim's end. Sampling the line keeps a jump across a seam or a period, whose ends coincide in 3D, open. The rule applies within one edge too, so a single-edge loop that does not close stays open; and
  - in a closed direction, it spans at most half the period (in the kernel's parameter), so a jump across a small closed surface with a large tolerance is never bridged. A line whose samples all lie within 1e-7 mm of its start is exempt: it runs along a pole, where a wire without its degenerated edge leaves a gap as wide as the face.

  A refused bridge leaves the loop open and makes the face fatal (cause 2). A diagnostics line gives the distances.
- **Gaps near the tolerance.** A gap above `min(tol / 2, tol − m)` and at most `tol + m` is closed by moving the next trim's first point onto the previous end (or the previous trim's last point, when the next is an arc). A line or Bézier longer than eight tolerances (`tol + m`, the larger ratio of its parameter box over the two directions) is first split four tolerances from the joint, exactly, and only that short piece moves. Moving the end of a long trim would tilt all of it, and could take far more area than the gap. The split adds one curve to the loop. Between two arcs, neither end moves: a gap within the tolerance stays, and one above it is a bridge as above.
- **A loop entirely below the tolerance** is measured in 3D: the diagonal of its box, from 17 points a trim on the surface. When that is within the kernel's tolerance (the largest of its edges' and vertices'), the loop is dropped, and a diagnostics line records it. Otherwise the loop is real but below the contract's resolution in `(u, v)` (a badly non-uniform parameterisation can do that), and the face is fatal (cause 3).
- **A loop that loses its area.** Chords and end moves may simplify a loop, but not lose it. A hole just above the tolerance can become a chord out and the same chord back, and an end move can join the two sides of a narrow, short slot. Even-odd containment does not see such a sliver, so the hole would vanish without a refusal. After conformance, the loop's signed area in `(u, v)` is compared with the area of the kernel's trims. When less than a tenth is left, and the edits moved the loop by more than the kernel's tolerance in 3D, the face is fatal (cause 3), as it is for a slightly smaller hole. Within the kernel's tolerance the sliver is written and a diagnostics line records it. This is a test of what is left of the loop, not a ceiling on the edits: a loop that keeps its area is never refused for the size of a chord or a move.
- **A hole that a seam cuts** has no loop of its own: it is one or more notches on each side of the seam, in a larger loop whose area hardly changes when they are lost. The invariant is the same, for the hole itself: **a hole keeps at least a tenth of its own area, whatever it shares the seam or its loop with**.
  - *The hole* is a closed boundary of the face with its seams glued. A seam edge is used twice in the loop, once a direction. Where a piece of boundary meets a seam use, the hole goes on with the piece after the other use of the same edge. Following the uses this way collects every piece of one hole and no piece of another, however often the hole crosses the seam, and also where two seams cross. Each piece is moved by whole periods onto the end of the one before it, and the area of that outline is the hole's. A boundary that does not close goes around the surface (a cylinder's rim) and is not measured.
  - *What conformance took from it* is the sum over the edits of its own trims: the area between each dropped trim and the part of the chord that stands in for it, and the area between the old and the new position of a moved end. An end move of a seam's side counts for the hole at that joint. A run of dropped trims can belong to two holes, when the piece of the seam between them is dropped too; each trim still counts for its own hole.

  The area left is the first less the second, and the rule above applies to it: under a tenth, by an edit above the kernel's tolerance, is cause 3. So a hole of any size that only just crosses the seam, once or many times, loses its shallow notches, keeps nearly all of its area and is written; a tiny hole on the seam is refused as it is off it, also beside a large one. Between about one and two tolerances across, the outcome depends on how the seam cuts the trims: such a hole can be written on the seam and refused off it.
  - *A hole within the tolerance*, whose whole outline is at most `tol + m` in both directions, is refused (cause 3) whatever is left of it, unless its edits are within the kernel's tolerance. It is the case of a loop entirely below the tolerance. Without this, chords could keep part of such a hole (half of it where two seams cross), or write a sliver of its size across the short piece of seam beside it.
  - *Not covered:* a hole whose pieces are in different loops of the face (a seam edge with only one of its uses in the loop). Each such loop is measured as a whole, by the rule above.

Every edit flags the face `approximatedTrims`. The edits are recorded by class, because each class has its own bound:

| Class           | Edits                                     | Bound                                         | Recorded in   |
| --------------- | ----------------------------------------- | --------------------------------------------- | ------------- |
| Resolution edit | Chords, end moves                         | V5's tolerance, in `(u, v)`; no ceiling in mm | `f64` word 6  |
| Kernel closure  | Bridges, loops dropped as described above | The kernel's own tolerance at the site, in 3D | `f64` word 15 |

A kernel closure is not an approximation of a pcurve: the kernel's tolerance declares the two ends, or the whole loop, to be one point. So it does not count in `tolerance.trimApproximation`. Word 15 holds a bridge's 3D distance from the previous end, or a dropped loop's extent.

Word 14 counts the gaps closed. A loop that already met V5 is written unchanged.

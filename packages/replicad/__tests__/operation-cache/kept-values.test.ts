/**
 * What the library keeps of the values it is given, and what it changes in
 * place. A pen keeps its own copy of each point and a sketch list its own
 * copy of the list, so writing to the caller's array after the call changes
 * nothing (a cache that hands the library a copy of an argument then builds
 * what reuse off builds). A member that changes an object's kernel value in
 * place, where no field of the object shows it, counts the change
 * (`libraryVersion`), so a cache can tell an object it named from one that
 * was changed since.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  BoundingBox,
  CompoundSketch,
  Plane,
  ProjectionCamera,
  Sketches,
  Transformation,
  Vector,
  draw,
  drawCircle,
  libraryVersion,
  makeBaseBox,
  makeCylinder,
  sketchRectangle,
  type Sketch,
} from "../../src/index";
import { BlueprintSketcher } from "../../src/Sketcher2d";
import { classEffects } from "../../src/operationEffects";
import { Finder } from "../../src/finders/definitions";

describe("values a pen keeps", () => {
  test("draw keeps a copy of its origin", () => {
    const start: [number, number] = [0, 0];
    const pen = draw(start);
    start[0] = 10;
    expect(pen.penPosition).toEqual([0, 0]);
    const drawing = pen.lineTo([20, 0]).lineTo([20, 10]).close();
    expect(drawing.blueprint.firstPoint).toEqual([0, 0]);
    drawing.delete();
  });

  test("movePointerTo and the drawing methods keep a copy of their point", () => {
    const point: [number, number] = [0, 0];
    const pen = draw().movePointerTo(point);
    point[1] = 5;
    expect(pen.penPosition).toEqual([0, 0]);
    const end: [number, number] = [20, 0];
    pen.lineTo(end);
    end[0] = 99;
    expect(pen.penPosition).toEqual([20, 0]);
    const drawing = pen.vLine(10).close();
    expect(drawing.blueprint.firstPoint).toEqual([0, 0]);
    expect(drawing.blueprint.curves[0].lastPoint).toEqual([20, 0]);
    drawing.delete();
  });

  test("a pen reads a point by index, as upstream does", () => {
    const pen = draw({ 0: 1, 1: 2 } as unknown as [number, number]);
    expect(pen.penPosition).toEqual([1, 2]);
  });

  test("penPosition hands back a copy", () => {
    const pen = new BlueprintSketcher([1, 2]);
    pen.penPosition[0] = 50;
    expect(pen.penPosition).toEqual([1, 2]);
  });
});

describe("lists a sketch keeps", () => {
  test("Sketches and CompoundSketch keep a copy of their list", () => {
    const first = sketchRectangle(10, 10) as Sketch;
    const second = sketchRectangle(4, 4) as Sketch;
    const list: Sketch[] = [first];
    const sketches = new Sketches(list);
    const compound = new CompoundSketch(list);
    list.push(second);
    expect(sketches.sketches).toEqual([first]);
    expect(compound.sketches).toEqual([first]);
    second.delete();
    first.delete();
  });
});

describe("changes in place", () => {
  /** Calls each member that changes its receiver in place, on a fresh receiver. */
  const changes: Record<string, () => object> = {
    "Curve2D.reverse": () => {
      const [curve] = drawCircle(5).blueprint.curves;
      curve.reverse();
      return curve;
    },
    "BoundingBox2d.add": () => {
      const box = drawCircle(5).boundingBox;
      box.add(drawCircle(10).boundingBox);
      return box;
    },
    "BoundingBox.add": () => {
      const box = new BoundingBox();
      box.add(makeBaseBox(1, 1, 1).boundingBox);
      return box;
    },
    "Transformation.translate": () => new Transformation().translate(1, 0, 0),
    "Transformation.rotate": () => new Transformation().rotate(10),
    "Transformation.mirror": () => new Transformation().mirror("XY"),
    "Transformation.scale": () => new Transformation().scale([0, 0, 0], 2),
    "Transformation.inverse": () => new Transformation().inverse(),
    "Transformation.coordSystemChange": () =>
      new Transformation().coordSystemChange("reference", {
        origin: [1, 0, 0],
        zDir: [0, 0, 1],
        xDir: [1, 0, 0],
      }),
    "ProjectionCamera.autoAxes": () => {
      const camera = new ProjectionCamera();
      camera.autoAxes();
      return camera;
    },
    "ProjectionCamera.setPosition": () =>
      new ProjectionCamera().setPosition([1, 2, 3]),
    "ProjectionCamera.setXAxis": () => new ProjectionCamera().setXAxis([0, 1, 0]),
    "ProjectionCamera.setYAxis": () => new ProjectionCamera().setYAxis([1, 0, 0]),
    "ProjectionCamera.lookAt": () =>
      new ProjectionCamera([10, 10, 10]).lookAt([0, 0, 0]),
  };
  /** Members whose changes show in the receiver's fields. */
  const inFields: Record<string, () => [object, () => void]> = {
    "Vector.normalize": () => {
      const vector = new Vector([3, 0, 0]);
      return [vector, () => vector.normalize()];
    },
    "Vector.rotate": () => {
      const vector = new Vector([3, 0, 0]);
      return [vector, () => vector.rotate(90)];
    },
    "Vector.set:wrapped": () => {
      const vector = new Vector([3, 0, 0]);
      return [vector, () => (vector.wrapped = new Vector([1, 0, 0]).wrapped)];
    },
    "Plane.set:origin": () => {
      const plane = new Plane([0, 0, 0]);
      return [plane, () => (plane.origin = new Vector([1, 0, 0]))];
    },
    "Plane.setOrigin2d": () => {
      const plane = new Plane([0, 0, 0]);
      return [plane, () => plane.setOrigin2d(1, 1)];
    },
    "BoundingBox.set:wrapped": () => {
      const box = new BoundingBox();
      return [box, () => (box.wrapped = new BoundingBox().wrapped)];
    },
  };

  test("every member that changes an unrouted object is listed", () => {
    const listed = new Set([...Object.keys(changes), ...Object.keys(inFields)]);
    const unlisted: string[] = [];
    for (const definition of classEffects()) {
      if (definition.routed) continue;
      // A finder is described by its clause log, never named by identity.
      if (definition.target.prototype instanceof Finder) continue;
      if (definition.target === Finder) continue;
      for (const [member, effect] of Object.entries(definition.members)) {
        if (effect !== "mutates") continue;
        const name = `${definition.target.name}.${member}`;
        if (!listed.has(name)) unlisted.push(name);
      }
    }
    // `set:wrapped` of every wrapper replaces its own field.
    expect(
      unlisted.filter((name) => !name.endsWith(".set:wrapped"))
    ).toEqual([]);
  });

  test.each(Object.keys(changes))("%s counts the change", (name) => {
    const changed = changes[name]();
    expect(libraryVersion(changed)).toBeGreaterThan(0);
  });

  test.each(Object.keys(inFields))("%s changes a field", (name) => {
    const [value, change] = inFields[name]();
    const fields = () =>
      Reflect.ownKeys(value).map(
        (key) => Object.getOwnPropertyDescriptor(value, key)?.value as unknown
      );
    const before = fields();
    change();
    const after = fields();
    expect(
      after.length !== before.length ||
        after.some((field, index) => !Object.is(field, before[index]))
    ).toBe(true);
  });

  test("an object never changed in place is at version 0", () => {
    expect(libraryVersion(new Transformation())).toBe(0);
    expect(libraryVersion([1, 2])).toBe(0);
    expect(libraryVersion(null)).toBe(0);
  });
});

describe("routed setters", () => {
  /** Calls each routed setter on a fresh receiver: `[receiver, change]`. */
  const setters: Record<string, () => [object, () => void]> = {
    "WrappingObj.set:wrapped": () => {
      const box = makeBaseBox(1, 1, 1);
      return [box, () => (box.wrapped = makeBaseBox(2, 2, 2).wrapped)];
    },
    "Sketch.set:baseFace": () => {
      const sketch = sketchRectangle(10, 10) as Sketch;
      return [
        sketch,
        () => (sketch.baseFace = makeCylinder(20, 30).faces[0]),
      ];
    },
    "Sketch.set:defaultOrigin": () => {
      const sketch = sketchRectangle(10, 10) as Sketch;
      return [sketch, () => (sketch.defaultOrigin = [1, 0, 0])];
    },
    "Sketch.set:defaultDirection": () => {
      const sketch = sketchRectangle(10, 10) as Sketch;
      return [sketch, () => (sketch.defaultDirection = [0, 0, -1])];
    },
  };

  test("every setter of a routed class is listed", () => {
    const routed = classEffects().flatMap((definition) =>
      definition.routed
        ? Object.entries(definition.members)
            .filter(
              ([member, effect]) =>
                effect === "mutates" && member.startsWith("set:")
            )
            .map(([member]) => `${definition.target.name}.${member}`)
        : []
    );
    expect(routed.sort()).toEqual(Object.keys(setters).sort());
  });

  // A field that goes from `null` to a library object (`baseFace`) looks like
  // a lazy fill to a cache that compares fields; the count tells them apart.
  test.each(Object.keys(setters))("%s counts the change", (name) => {
    const [value, change] = setters[name]();
    const before = libraryVersion(value);
    change();
    expect(libraryVersion(value)).toBeGreaterThan(before);
  });
});

describe("in-place kernel changes in the source", () => {
  /**
   * Calls on a held kernel value that change it in place. A copying variant
   * (`Reversed`, `Transformed`) returns a new value and is not matched.
   */
  const inPlace =
    /\bthis(?:\.[\w$]+)*\.(?:wrapped|innerCurve|_wrapped)\.(Set\w*|Add\w*|Reverse|Transform|Mirror|Scale|Translate|Rotate|Invert|Multiply|Normalize|Update|Enlarge|Perform|Load\w*|Init\w*|Build|Nullify|Clear|Append|Remove\w*)\(/;
  /** The first line of a class member, at class-body indentation. */
  const memberStart =
    /^ {2}(?:(?:static|async|get|set|protected|private|public|override)\s+)*[\w$]+\s*[<(]/;
  /**
   * Members that change a kernel value in place without counting it, and
   * why that is safe.
   */
  const exempt: Record<string, string> = {
    // A constructor changes the value it is making.
    "measureShape.ts constructor": "fresh value",
    // Both load every input they read before `Perform`, so no state outlives
    // the call: the result depends on the arguments (and the query's shape).
    "measureShape.ts distanceBetween": "loads all inputs per call",
    "measureShape.ts distanceTo": "loads all inputs per call",
  };
  const sources = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? sources(join(directory, entry.name))
        : entry.name.endsWith(".ts")
        ? [join(directory, entry.name)]
        : []
    );

  test("every member that changes its kernel value in place counts it", () => {
    const root = fileURLToPath(new URL("../../src", import.meta.url));
    const found: string[] = [];
    const uncounted: string[] = [];
    for (const file of sources(root)) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        if (!inPlace.test(line)) return;
        let start = index;
        while (start >= 0 && !memberStart.test(lines[start])) start -= 1;
        let end = index;
        while (end < lines.length && !/^ {2}}/.test(lines[end])) end += 1;
        const name = `${file.slice(root.length + 1)} ${
          /[\w$]+(?=\s*[<(])/.exec(lines[start] ?? "")?.[0] ?? "?"
        }`;
        found.push(name);
        const body = lines.slice(start, end + 1).join("\n");
        if (!body.includes("_changedInPlace(") && !(name in exempt))
          uncounted.push(`${name} (line ${index + 1})`);
      });
    }
    // The scan finds what it is meant to find (Transformation, BoundingBox,
    // Curve2D, ProjectionCamera members).
    expect(new Set(found).size).toBeGreaterThanOrEqual(14);
    expect(uncounted).toEqual([]);
  });
});

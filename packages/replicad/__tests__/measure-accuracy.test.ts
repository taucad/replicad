import { expect, test } from "vitest";
import {
  drawParametricFunction,
  makeSphere,
  measureArea,
  measureVolume,
  Sketch,
  Solid,
} from "../src/index";

test("measures a twisted gear as its section times its height", () => {
  // The radius of the section goes 1 mm in and out of 12 mm, twelve times round.
  const sketch = drawParametricFunction((t) => {
    const angle = 2 * Math.PI * t;
    const radius = 12 + Math.cos(12 * angle);
    return [radius * Math.cos(angle), radius * Math.sin(angle)];
  }).sketchOnPlane("XY") as Sketch;
  const gear = sketch.extrude(40, { twistAngle: 90 }) as Solid;
  const section = Math.PI * (12 ** 2 + 1 / 2);
  expect(measureVolume(gear) / (section * 40)).toBeCloseTo(1, 3);
});

test("measures a sphere", () => {
  const sphere = makeSphere(10);
  expect(measureVolume(sphere) / ((4000 * Math.PI) / 3)).toBeCloseTo(1, 5);
  expect(measureArea(sphere) / (400 * Math.PI)).toBeCloseTo(1, 5);
});

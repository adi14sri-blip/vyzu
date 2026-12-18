import assert from "node:assert/strict";
import test from "node:test";
import { distanceInKm } from "../src/geo";

test("distance calculation returns zero for identical points", () => {
  assert.equal(distanceInKm(37.8044, -122.2712, 37.8044, -122.2712), 0);
});

test("distance calculation approximates known city distance", () => {
  const oaklandToSanFrancisco = distanceInKm(37.8044, -122.2712, 37.7749, -122.4194);
  assert.ok(oaklandToSanFrancisco > 12 && oaklandToSanFrancisco < 15);
});

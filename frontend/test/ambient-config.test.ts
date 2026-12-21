import assert from "node:assert/strict";
import test from "node:test";
import {
  AMBIENT_MAX_DPR,
  AMBIENT_PARTICLE_CAP,
  ambientParticleCount,
  clampAmbientDpr,
  clampFrameDelta,
  createFireflyBody,
  createSeededRandom,
  defaultAmbientForEnvironment,
  normalizePointer,
  parallaxOffset,
  shouldRunAmbient,
  stepFirefly,
  type FireflyBody
} from "../src/services/ambient-config";

const desktop = {
  isWeb: true,
  ambientMotion: true,
  dataSaver: false,
  reducedMotion: false,
  coarsePointer: false,
  visible: true
};

test("ambient layer runs only on desktop web when every gate passes", () => {
  assert.equal(shouldRunAmbient(desktop), true);
  assert.equal(shouldRunAmbient({ ...desktop, isWeb: false }), false, "native never mounts the canvas");
  assert.equal(shouldRunAmbient({ ...desktop, ambientMotion: false }), false, "Ambient Motion toggle off");
  assert.equal(shouldRunAmbient({ ...desktop, dataSaver: true }), false, "Data-Saver pauses ambient motion");
  assert.equal(shouldRunAmbient({ ...desktop, reducedMotion: true }), false, "prefers-reduced-motion respected");
  assert.equal(shouldRunAmbient({ ...desktop, coarsePointer: true }), false, "touch-only devices skip it");
  assert.equal(shouldRunAmbient({ ...desktop, visible: false }), false, "hidden tab pauses the loop");

  assert.equal(defaultAmbientForEnvironment({ isWeb: true, reducedMotion: false }), true);
  assert.equal(defaultAmbientForEnvironment({ isWeb: true, reducedMotion: true }), false);
  assert.equal(defaultAmbientForEnvironment({ isWeb: false, reducedMotion: false }), false);
});

test("particle count and DPR are hard-capped", () => {
  for (const [w, h] of [[320, 480], [1280, 800], [2560, 1440], [5120, 2880], [0, 0], [Number.NaN, 800]]) {
    const count = ambientParticleCount(w, h);
    assert.ok(Number.isInteger(count), "count is an integer");
    assert.ok(count >= 14 && count <= AMBIENT_PARTICLE_CAP, `count ${count} within cap for ${w}x${h}`);
  }
  assert.equal(ambientParticleCount(8000, 5000), AMBIENT_PARTICLE_CAP);
  assert.equal(clampAmbientDpr(0.5), 1);
  assert.equal(clampAmbientDpr(1), 1);
  assert.equal(clampAmbientDpr(1.5), 1.5);
  assert.equal(clampAmbientDpr(3), AMBIENT_MAX_DPR);
  assert.equal(clampAmbientDpr(Number.NaN), 1);
  assert.equal(clampAmbientDpr(undefined), 1);
  assert.equal(clampFrameDelta(16.6), 16.6);
  assert.equal(clampFrameDelta(500), 64, "long gaps after a hidden tab are clamped");
  assert.equal(clampFrameDelta(-4), 16.6667);
});

test("fireflies move toward the cursor with damped spring physics and settle calmly", () => {
  const random = createSeededRandom(1234);
  const bounds = { width: 1280, height: 800 };
  const body: FireflyBody = createFireflyBody(random, bounds, 0);
  assert.equal(body.vx, 0);
  assert.ok(body.stiffness > 0 && body.damping > 0);
  // Deterministic across seeds.
  assert.deepEqual(createFireflyBody(createSeededRandom(42), bounds, 3), createFireflyBody(createSeededRandom(42), bounds, 3));

  // Start far from the pointer, then pull toward it and advance a few seconds.
  body.x = 80;
  body.y = 700;
  body.tx = body.x;
  body.ty = body.y;
  const target = { x: 640, y: 400, pull: 1 };
  let maxStep = 0;
  let maxSpeed = 0;
  for (let frame = 0; frame < 240; frame += 1) {
    const beforeX = body.x;
    const beforeY = body.y;
    stepFirefly(body, 1 / 60, bounds, target, frame / 60);
    maxStep = Math.max(maxStep, Math.hypot(body.x - beforeX, body.y - beforeY));
    maxSpeed = Math.max(maxSpeed, Math.hypot(body.vx, body.vy));
    assert.ok(Number.isFinite(body.x) && Number.isFinite(body.y));
  }
  const distance = Math.hypot(body.x - target.x, body.y - target.y);
  assert.ok(distance < 170, `firefly orbits near the cursor (distance ${distance.toFixed(1)})`);
  assert.ok(maxStep < 12, `per-frame movement stays calm (max ${maxStep.toFixed(2)}px)`);
  assert.ok(maxSpeed <= 260.01, "velocity is capped");
  assert.ok(Math.hypot(body.vx, body.vy) < 120, "spring settles instead of oscillating wildly");

  // With no pull the target eases back and the body comes to rest.
  for (let frame = 0; frame < 600; frame += 1) {
    stepFirefly(body, 1 / 60, bounds, { x: 0, y: 0, pull: 0 }, frame / 60);
  }
  assert.ok(Math.hypot(body.vx, body.vy) < 6, `released firefly settles (speed ${Math.hypot(body.vx, body.vy).toFixed(2)})`);

  // Far off-screen particles wrap safely back inside the scene.
  body.x = -500;
  body.y = 2000;
  body.vx = 0;
  body.vy = 0;
  body.tx = body.x;
  body.ty = body.y;
  stepFirefly(body, 1 / 60, bounds, { x: 0, y: 0, pull: 0 }, 0);
  assert.ok(body.x <= bounds.width + 80 && body.x >= -80);
  assert.ok(body.y <= bounds.height + 80 && body.y >= -80);
});

test("parallax offsets are subtle and pointer normalization clamps to the viewport", () => {
  assert.deepEqual(parallaxOffset(0, 0, 1), { x: 0, y: 0 });
  assert.deepEqual(parallaxOffset(1, -1, 0.5), { x: 7, y: -4.5 });
  assert.deepEqual(normalizePointer(640, 400, 1280, 800), { x: 0, y: 0 });
  assert.deepEqual(normalizePointer(-100, 5000, 1280, 800), { x: -1, y: 1 });
  assert.deepEqual(normalizePointer(100, 200, 0, 0), { x: 0, y: 0 });
});

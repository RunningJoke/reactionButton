/** Program format 7 in the simulator: `countdownTotalMs` starts a countdown part-way (programs.md §7.12, #156). */
import { describe, expect, it } from "vitest";
import { validateProgram } from "@reactpod/program-model";
import { Simulator, type Rgb } from "./engine";
import { trafficLightPhase } from "./ringEffects";

function inline(program: Record<string, unknown>, seed = 1) {
  const text = JSON.stringify({ version: 1, name: "T", ...program });
  return new Simulator(validateProgram("/prog/t.json", (p) => (p === "/prog/t.json" ? text : undefined)), { seed });
}

const central = (sim: Simulator) => sim.snapshot().pods.find((p) => p.central)!;
const pod = (sim: Simulator, id: number) => sim.snapshot().pods[id]!;
const lit = (leds: Rgb[]) => leds.filter((c) => c[0] + c[1] + c[2] > 0).length;

describe("countdownTotalMs", () => {
  it("button: a third of the total left starts with a third of the ring and still ends with the timeout", () => {
    const sim = inline({
      variables: { LEFT: 1200, TOTAL: 3600 },
      blocks: [
        { name: "B", type: "button", timeoutMs: "LEFT", countdown: "drain", countdownTotalMs: "TOTAL", next: "Ok", timeout: "T" },
        { name: "Ok", type: "delay", ms: 9000 },
        { name: "T", type: "delay", ms: 9000 },
      ],
    });
    sim.advance(1);
    expect(lit(central(sim).leds)).toBe(6);
    sim.advance(1198);
    expect(sim.snapshot().current).toBe("B");
    expect(lit(central(sim).leds)).toBe(1);
    sim.advance(1);
    expect(sim.snapshot().current).toBe("T");
    expect(lit(central(sim).leds)).toBe(0);
  });

  it("a total not longer than the time limit changes nothing", () => {
    const sim = inline({
      blocks: [
        { name: "B", type: "button", timeoutMs: 1200, countdown: "drain", countdownTotalMs: 1000, next: "Ok", timeout: "T" },
        { name: "Ok", type: "delay", ms: 9000 },
        { name: "T", type: "delay", ms: 9000 },
      ],
    });
    sim.advance(1);
    expect(lit(central(sim).leds)).toBe(18);
  });

  it("delay: the central starts part-way", () => {
    const sim = inline({
      blocks: [
        { name: "D", type: "delay", ms: 1000, countdown: "fill", countdownTotalMs: 4000, next: "E" },
        { name: "E", type: "delay", ms: 9000 },
      ],
    });
    sim.advance(1);
    expect(lit(central(sim).leds)).toBe(13); // 3001 of 4000 ms passed
  });

  it("remotePress: the pod's countdown starts part-way", () => {
    const sim = inline({
      peripherals: 1,
      blocks: [
        { name: "P", type: "remotePress", pod: 0, color: "green", timeoutMs: 1200, countdown: "drain", countdownTotalMs: 3600, next: "Ok", timeout: "To" },
        { name: "Ok", type: "delay", ms: 9000 },
        { name: "To", type: "delay", ms: 9000 },
      ],
    });
    sim.advance(1);
    expect(lit(pod(sim, 0).leds)).toBe(6);
    sim.advance(1199);
    expect(sim.snapshot().current).toBe("To");
  });
});

describe("trafficLight switch points", () => {
  const YELLOW: Rgb = [255, 255, 0];
  const RED: Rgb = [255, 0, 0];
  const GREEN: Rgb = [0, 255, 0];

  it("effect: yellow and red at the given remaining times", () => {
    const sim = inline({
      blocks: [
        { name: "E", type: "effect", effect: "trafficLight", durationMs: 30000, syncStartMs: 0, yellowAtMs: 10000, redAtMs: 3000, wait: true, next: "D" },
        { name: "D", type: "delay", ms: 9000 },
      ],
    });
    sim.advance(19999);
    expect(central(sim).leds[0]).toEqual(GREEN);
    sim.advance(1);
    expect(central(sim).leds[0]).toEqual(YELLOW);
    sim.advance(6999);
    expect(central(sim).leds[0]).toEqual(YELLOW);
    sim.advance(1);
    expect(central(sim).leds[0]).toEqual(RED);
  });

  it("countdown with countdownTotalMs: the switch points count over the whole time", () => {
    const sim = inline({
      blocks: [
        // 60 s of 300 s left: yellow from 100 s left, so it is yellow from the start; red at 10 s left
        { name: "B", type: "button", timeoutMs: 60000, countdown: "trafficLight", countdownTotalMs: 300000, yellowAtMs: 100000, redAtMs: 10000, next: "Ok", timeout: "T" },
        { name: "Ok", type: "delay", ms: 9000 },
        { name: "T", type: "delay", ms: 9000 },
      ],
    });
    sim.advance(1);
    expect(central(sim).leds[0]).toEqual(YELLOW);
    sim.advance(49998);
    expect(central(sim).leds[0]).toEqual(YELLOW);
    sim.advance(1);
    expect(central(sim).leds[0]).toEqual(RED);
  });

  it("a red after the yellow is moved to the yellow; without the fields: thirds", () => {
    const phase = (yellow: number | undefined, red: number | undefined, elapsed: number) => trafficLightPhase({ yellow, red }, elapsed, 30000);
    expect(phase(5000, 20000, 24999)).toBe(0);
    expect(phase(5000, 20000, 25000)).toBe(2);
    expect(trafficLightPhase(undefined, 9999, 30000)).toBe(0);
    expect(trafficLightPhase(undefined, 10000, 30000)).toBe(1);
    expect(trafficLightPhase(undefined, 20000, 30000)).toBe(2);
  });
});

/** Program format 7 in the simulator: `countdownTotalMs` starts a countdown part-way (programs.md §7.12, #156). */
import { describe, expect, it } from "vitest";
import { validateProgram } from "@reactpod/program-model";
import { Simulator, type Rgb } from "./engine";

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

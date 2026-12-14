import { describe, expect, it } from "vitest";
import { defaultTrafficLight, setCountdown, setTrafficLight } from "./countdown";
import type { ProgramJson } from "./ops";

const doc = (block: Record<string, unknown>): ProgramJson => ({ version: 1, name: "T", blocks: [{ name: "B", type: "button", next: "L", ...block }, { name: "L", type: "led", color: "off" }] });
const block = (d: ProgramJson) => (d.blocks as Record<string, unknown>[])[0]!;

describe("traffic light switch points in the editor (#157)", () => {
  it("start at 2/3 and 1/3 of a fixed time, else 60 s and 10 s", () => {
    expect(defaultTrafficLight({ name: "B", type: "button", timeoutMs: 30000 })).toEqual({ yellowAtMs: 20000, redAtMs: 10000 });
    expect(defaultTrafficLight({ name: "B", type: "button", timeoutMs: "LEFT" })).toEqual({ yellowAtMs: 60000, redAtMs: 10000 });
  });

  it("are set and removed together", () => {
    const on = setTrafficLight(doc({ timeoutMs: 30000, countdown: "trafficLight" }), "B", true);
    expect(block(on)).toMatchObject({ yellowAtMs: 20000, redAtMs: 10000 });
    const off = setTrafficLight(on, "B", false);
    expect(block(off).yellowAtMs).toBeUndefined();
    expect(block(off).redAtMs).toBeUndefined();
  });

  it("go with another countdown style", () => {
    const d = setCountdown(doc({ timeoutMs: 30000, countdown: "trafficLight", yellowAtMs: 9000, redAtMs: 3000 }), "B", "drain");
    expect(block(d)).toMatchObject({ countdown: "drain" });
    expect(block(d).yellowAtMs).toBeUndefined();
  });
});

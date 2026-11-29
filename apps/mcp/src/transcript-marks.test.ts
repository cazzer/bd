import { describe, expect, it } from "vitest";
import { renderUncertain } from "./transcript-marks.js";

describe("renderUncertain", () => {
  it("marks the word at its index, before trailing punctuation (spec: one uncertain word)", () => {
    expect(renderUncertain("We met Zephyr on Friday.", [{ index: 2 }])).toBe("We met Zephyr(?) on Friday.");
    expect(renderUncertain("We met Zephyr on Friday.", [{ index: 4 }])).toBe("We met Zephyr on Friday(?).");
    expect(renderUncertain('He said "Zephyr," twice', [{ index: 2 }])).toBe('He said "Zephyr(?)," twice');
  });

  it("marks the right occurrence of a repeated word and several words at once", () => {
    expect(renderUncertain("go go go now", [{ index: 1 }, { index: 3 }])).toBe("go go(?) go now(?)");
  });

  it("ignores indexes outside the text and leaves text without entries unchanged", () => {
    expect(renderUncertain("two words", [{ index: 5 }])).toBe("two words");
    expect(renderUncertain("two  words\nhere", [])).toBe("two  words\nhere");
    expect(renderUncertain("two  words\nhere", [{ index: 2 }])).toBe("two  words\nhere(?)");
  });

  it("does not mark a token that is only punctuation", () => {
    expect(renderUncertain("well ... yes", [{ index: 1 }])).toBe("well ... yes");
  });
});

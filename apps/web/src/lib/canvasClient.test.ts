import { SPEC_LINK_PREFIX as CORE_SPEC_LINK_PREFIX } from "@breakdown/core";
import { describe, expect, it } from "vitest";
import { agentChanges, SPEC_LINK_PREFIX, specOf, withSpecField } from "./canvasClient.js";
import { formatRoute, parseRoute } from "./route.js";

describe("canvasClient", () => {
  it("uses the same spec link prefix as core", () => {
    expect(SPEC_LINK_PREFIX).toBe(CORE_SPEC_LINK_PREFIX);
  });

  it("reads and edits a spec card's content", () => {
    const customData = { breakdown: { key: "spec", part: "spec", wrote: { "spec.markdown": "# A" }, spec: { title: "Spec", markdown: "# A" } }, other: 1 };
    expect(specOf({ id: "bd:spec", version: 1, customData })).toEqual({ key: "spec", title: "Spec", markdown: "# A" });
    const edited = withSpecField(customData, "markdown", "# B");
    expect(edited).toMatchObject({ other: 1, breakdown: { wrote: { "spec.markdown": "# A" }, spec: { title: "Spec", markdown: "# B" } } });
    expect(specOf({ id: "x", version: 1, customData: null })).toBeNull();
  });

  it("finds agent elements that are new or newer, ignoring the person's", () => {
    const bd = { breakdown: { key: "a" } };
    const local = [
      { id: "bd:a", version: 2, customData: bd },
      { id: "bd:b", version: 5, customData: bd },
      { id: "mine", version: 1 },
    ];
    const incoming = [
      { id: "bd:a", version: 3, customData: bd },
      { id: "bd:b", version: 5, customData: bd },
      { id: "bd:c", version: 1, customData: bd },
      { id: "bd:gone", version: 9, isDeleted: true, customData: bd },
      { id: "mine", version: 4 },
    ];
    expect(agentChanges(local, incoming)).toEqual(["bd:a", "bd:c"]);
  });
});

describe("canvas route", () => {
  it("parses and formats /canvas with and without a board id", () => {
    expect(parseRoute("/canvas", "")).toEqual({ view: "canvas", canvasId: null });
    expect(parseRoute("/canvas/", "?canvas=0d1b9e4c-0000-4000-8000-000000000001")).toEqual({ view: "canvas", canvasId: "0d1b9e4c-0000-4000-8000-000000000001" });
    expect(formatRoute({ view: "canvas", canvasId: null })).toBe("/canvas");
    expect(formatRoute({ view: "canvas", canvasId: "abc" })).toBe("/canvas?canvas=abc");
  });
});

import { describe, expect, it } from "vitest";
import type { PaneContribution } from "../contrib/registry";
import { build_dock_components, plan_pane_layout } from "./pane_layout";

function stub_render(): null {
  return null;
}

function pane(
  id: string,
  placement: PaneContribution["data"]["placement"],
  closable?: boolean,
): PaneContribution {
  return {
    id,
    area: "panes",
    title: id,
    data: { placement, closable },
    render: stub_render,
  };
}

describe("plan_pane_layout", () => {
  it("puts main first and docks others relative to it", () => {
    const planned = plan_pane_layout([
      pane("lich.status", "right"),
      pane("lich.chat", "main", false),
      pane("lich.tool_log", "bottom"),
    ]);

    expect(planned.map((item) => item.id)).toEqual([
      "lich.chat",
      "lich.status",
      "lich.tool_log",
    ]);
    expect(planned[0]).toMatchObject({
      id: "lich.chat",
      closable: false,
      component: "lich.chat",
    });
    expect(planned[0]?.position).toBeUndefined();
    expect(planned[1]?.position).toEqual({
      referencePanel: "lich.chat",
      direction: "right",
    });
    expect(planned[2]?.position).toEqual({
      referencePanel: "lich.chat",
      direction: "below",
    });
  });

  it("treats main placement as uncloseable by default", () => {
    const [main] = plan_pane_layout([pane("lich.chat", "main")]);
    expect(main?.closable).toBe(false);
  });

  it("allows explicit closable override on main", () => {
    const [main] = plan_pane_layout([pane("lich.chat", "main", true)]);
    expect(main?.closable).toBe(true);
  });

  it("docks left to the left and leaves side panes closable", () => {
    const planned = plan_pane_layout([
      pane("lich.chat", "main"),
      pane("lich.sessions", "left"),
    ]);
    expect(planned[1]?.closable).toBe(true);
    expect(planned[1]?.position).toEqual({
      referencePanel: "lich.chat",
      direction: "left",
    });
  });

  it("keeps an explicit unclosable side pane closed when it is the only pane", () => {
    const [side] = plan_pane_layout([pane("lich.status", "right", false)]);
    expect(side?.closable).toBe(false);
    expect(side?.position).toBeUndefined();
  });

  it("returns no panels when nothing is registered", () => {
    expect(plan_pane_layout([])).toEqual([]);
  });

  it("anchors on the first pane when none is main", () => {
    const planned = plan_pane_layout([
      pane("lich.status", "right"),
      pane("lich.sessions", "left"),
    ]);
    expect(planned.map((item) => item.id)).toEqual(["lich.status", "lich.sessions"]);
    expect(planned[0]?.position).toBeUndefined();
    expect(planned[1]?.position).toEqual({
      referencePanel: "lich.status",
      direction: "left",
    });
  });

  it("does not dock a second main pane relative to the first", () => {
    const planned = plan_pane_layout([
      pane("lich.chat", "main"),
      pane("lich.preview", "main"),
      pane("lich.status", "bottom"),
    ]);
    expect(planned.map((item) => item.id)).toEqual(["lich.chat", "lich.preview", "lich.status"]);
    expect(planned[0]?.position).toBeUndefined();
    expect(planned[1]?.position).toBeUndefined();
    expect(planned[1]?.closable).toBe(false);
    expect(planned[2]?.position).toEqual({
      referencePanel: "lich.chat",
      direction: "below",
    });
  });
});

describe("build_dock_components", () => {
  it("maps contribution ids to render components", () => {
    const panes = [pane("lich.chat", "main"), pane("lich.status", "right")];
    const components = build_dock_components(panes);
    expect(Object.keys(components)).toEqual(["lich.chat", "lich.status"]);
    expect(typeof components["lich.chat"]).toBe("function");
  });
});

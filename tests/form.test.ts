import { describe, expect, test } from "bun:test";
import { planFormFill } from "../src/form";
import { cli, pairedExt, startSvc } from "./helpers";

const SNAP = {
  title: "Order",
  url: "https://shop.test/order",
  text: "Order form",
  textLength: 10,
  elements: [
    { id: "e1", role: "textbox", name: "Customer name:", locators: ["#name"] },
    { id: "e2", role: "textbox", name: "E-mail address:", type: "email", locators: ["#email"] },
    { id: "e3", role: "textbox", name: "Password", type: "password", value: "***", locators: ["#pw"] },
    { id: "e4", role: "radio", name: "Small", type: "radio", checked: false, locators: ["#s"] },
    { id: "e5", role: "radio", name: "Medium", type: "radio", checked: false, locators: ["#m"] },
    { id: "e6", role: "checkbox", name: "Extra Cheese", type: "checkbox", checked: false, locators: ["#ch"] },
    { id: "e7", role: "button", name: "Submit order", type: "submit", locators: ["#sub"] },
  ],
  links: [],
  forms: [{ id: "f1", action: "https://shop.test/post", method: "post", fields: ["e1", "e2", "e3", "e4", "e5", "e6", "e7"] }],
  unsupported: [],
};

describe("form fill planning (ticket 08)", () => {
  test("maps matching keys, separates low-confidence and unmatched, and masks secret values", async () => {
    const plan = await planFormFill(
      SNAP,
      "f1",
      {
        "customer name": "Alice",
        email: "alice@example.com",
        password: "my-secret-password",
        "Extra Cheese": true,
        "unknown field": "xyz",
      },
      {
        threshold: 0.5,
        scoreWithLaya: async (cands, intent) =>
          cands.map((c) => {
            if (intent === "customer name" && c.id === "e1") return 0.92;
            if (intent === "email" && c.id === "e2") return 0.88;
            if (intent === "password" && c.id === "e3") return 0.95;
            if (intent === "Extra Cheese" && c.id === "e6") return 0.9;
            if (intent === "unknown field" && c.id === "e1") return 0.25; // below threshold -> lowConfidence (not filled)
            return 0.05;
          }),
      },
    );

    expect(plan.preview).toBe(true);
    expect(plan.plan.map((p) => [p.key, p.id])).toEqual([
      ["customer name", "e1"],
      ["email", "e2"],
      ["password", "e3"],
      ["Extra Cheese", "e6"],
    ]);
    // Secret password value must be masked in plan output
    expect(plan.plan.find((p) => p.id === "e3")?.value).toBe("***");
    expect(plan.lowConfidence.map((l) => l.key)).toEqual(["unknown field"]);
    expect(plan.unmatched).toEqual([]);
  });

  test("radio choice value matches radio option by name", async () => {
    const plan = await planFormFill(
      SNAP,
      "f1",
      { size: "Medium" },
      { threshold: 0.5, scoreWithLaya: async () => null },
    );
    expect(plan.plan[0]?.id).toBe("e5");
    expect(plan.plan[0]?.value).toBe(true);
  });
});

describe("robber form fill CLI & service (ticket 08)", () => {
  test("without --confirm returns mapping plan and does NOT call fillForm; with --confirm fills and returns diff", async () => {
    const svc = await startSvc({ ROBBER_LAYA_DISABLE: "1" });
    try {
      let filledItems: any[] | null = null as any;
      await pairedExt(svc, {
        tools: {
          snap: () => SNAP,
          fillForm: (a) => {
            filledItems = a.items;
            return {
              url: SNAP.url,
              appeared: [],
              disappeared: [],
              changed: [{ id: "e1", role: "textbox", name: "Customer name:", from: { value: "" }, to: { value: "Bob" } }],
              validation: [],
              requests: [],
            };
          },
        },
      });

      const prev = await svc.run("form", "fill", "f1", "--data", '{"customer name":"Bob","unknown_xyz":"1"}', "--text");
      expect(prev.code).toBe(0);
      expect(filledItems).toBeNull();
      expect(prev.out).toContain("Plan");
      expect(prev.out).toContain("e1");
      expect(prev.out).toContain("unknown_xyz");

      const exec = await svc.run("form", "fill", "f1", "--data", '{"customer name":"Bob"}', "--confirm", "--text");
      expect(exec.code).toBe(0);
      expect(filledItems).toEqual([{ id: "e1", value: "Bob" }]);
      expect(exec.out).toContain("Changed:");
    } finally {
      await svc.stop();
    }
  });

  test("invalid JSON or non-primitive field value in --data fails with USAGE exit 2", async () => {
    const r = await cli(["form", "fill", "f1", "--data", "{bad-json"], { ROBBER_PORT: "49871" });
    expect(r.code).toBe(2);
    expect(r.errJson.error.code).toBe("USAGE");

    const nested = await cli(["form", "fill", "f1", "--data", '{"x":{"a":1}}'], { ROBBER_PORT: "49871" });
    expect(nested.code).toBe(2);
  });

  test("passwords are masked in persisted queue.db args after form fill --confirm", async () => {
    const svc = await startSvc({ ROBBER_LAYA_DISABLE: "1" });
    try {
      await pairedExt(svc, {
        tools: {
          snap: () => SNAP,
          fillForm: () => ({ url: SNAP.url, appeared: [], disappeared: [], changed: [], validation: [], requests: [] }),
        },
      });
      const r = await svc.run("form", "fill", "f1", "--data", '{"password":"super-secret-pw"}', "--confirm");
      expect(r.code).toBe(0);
      const jobs = (await svc.run("queue", "list")).json.jobs;
      const fillJob = jobs.find((j: any) => j.tool === "fillForm");
      expect(fillJob.args.items[0].value).toBe("***");
    } finally {
      await svc.stop();
    }
  });
});

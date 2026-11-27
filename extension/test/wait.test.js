import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { snapshotPage } from "../snapshot.js";
import { checkWaitPage } from "../wait.js";

function dom(html, url = "https://spa.test/app") {
  const w = new Window({ url });
  w.document.write(html);
  return w;
}

describe("checkWaitPage (ticket 10)", () => {
  test("matches glob URLs, text, and el, and redacts secret URL params", () => {
    const w = dom(`<title>Dash</title><main>Loading...</main><button id="go">Go</button>`, "https://spa.test/dashboard?token=secret123");
    snapshotPage({}, w);

    const r1 = checkWaitPage({ url: "*/dashboard*", text: "Ready", el: "e1" }, w);
    expect(r1.matched).toBe(false);
    expect(r1.urlOk).toBe(true);
    expect(r1.url).toBe("https://spa.test/dashboard?token=***");
    expect(r1.title).toBe("Dash");

    w.document.querySelector("main").textContent = "Dashboard Ready";
    const r2 = checkWaitPage({ url: "*/dashboard*", text: "Ready", el: "e1" }, w);
    expect(r2.matched).toBe(true);
  });
});

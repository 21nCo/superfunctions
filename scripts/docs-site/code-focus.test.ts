// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { watchCodeFocus } from "./rails/code-focus";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("code block keyboard focus", () => {
  it("makes DocsFn code blocks focusable, including ones rendered later, and leaves others alone", async () => {
    document.body.innerHTML = '<pre data-docsfn-code="true"><code>a</code></pre><pre data-docsfn-code="true" tabindex="-1"><code>b</code></pre><pre><code>c</code></pre>';
    const stop = watchCodeFocus(document.body);
    const [first, opted, other] = Array.from(document.querySelectorAll("pre"));
    expect(first.getAttribute("tabindex")).toBe("0");
    expect(opted.getAttribute("tabindex")).toBe("-1");
    expect(other.hasAttribute("tabindex")).toBe(false);
    document.body.insertAdjacentHTML("beforeend", '<div role="tabpanel"><pre data-docsfn-code="true"><code>d</code></pre></div>');
    await Promise.resolve();
    expect(document.querySelector('[role="tabpanel"] pre')?.getAttribute("tabindex")).toBe("0");
    stop();
    document.body.insertAdjacentHTML("beforeend", '<pre data-docsfn-code="true" id="after"><code>e</code></pre>');
    await Promise.resolve();
    expect(document.getElementById("after")?.hasAttribute("tabindex")).toBe(false);
  });
});

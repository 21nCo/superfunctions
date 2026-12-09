// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { tabKeydown } from "./rails/tab-keys";

function mountTabs(labels: string[]) {
  document.body.innerHTML = `<div data-docsfn-tabs="true"><div role="tablist">${labels
    .map((label, i) => `<button role="tab" tabindex="${i === 0 ? 0 : -1}" aria-selected="${i === 0}">${label}</button>`)
    .join("")}</div></div><button id="outside" role="tab">Outside</button>`;
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-docsfn-tabs] [role="tab"]'));
  const clicked: string[] = [];
  for (const tab of tabs) tab.addEventListener("click", () => clicked.push(tab.textContent ?? ""));
  document.addEventListener("keydown", tabKeydown);
  return { tabs, clicked };
}

function press(target: Element, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

afterEach(() => {
  document.removeEventListener("keydown", tabKeydown);
  document.body.innerHTML = "";
});

describe("content tab keyboard support", () => {
  it("moves and activates with the arrow keys, wrapping, and Home and End", () => {
    const { tabs, clicked } = mountTabs(["TypeScript", "Python", "Swift"]);
    expect(press(tabs[0], "ArrowRight").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(tabs[1]);
    press(tabs[1], "ArrowRight");
    press(tabs[2], "ArrowRight");
    expect(document.activeElement).toBe(tabs[0]);
    press(tabs[0], "ArrowLeft");
    expect(document.activeElement).toBe(tabs[2]);
    press(tabs[2], "Home");
    press(tabs[0], "End");
    expect(clicked).toEqual(["Python", "Swift", "TypeScript", "Swift", "TypeScript", "Swift"]);
  });

  it("ignores other keys, modified keys and tabs outside DocsFn tab groups", () => {
    const { tabs, clicked } = mountTabs(["TypeScript", "Python"]);
    expect(press(tabs[0], "Enter").defaultPrevented).toBe(false);
    expect(press(tabs[0], "ArrowRight", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press(document.getElementById("outside")!, "ArrowRight").defaultPrevented).toBe(false);
    expect(clicked).toEqual([]);
  });
});

describe("content tab selection from the URL fragment", () => {
  it("selects the tab whose label matches a fragment with no element", async () => {
    const { selectTabFromHash } = await import("./rails/tab-keys");
    const { tabs, clicked } = mountTabs(["Browser", "iOS native"]);
    expect(selectTabFromHash("#ios-native")).toBe(true);
    expect(clicked).toEqual(["iOS native"]);
    // Already selected: matched, but not clicked again.
    expect(selectTabFromHash("#browser")).toBe(true);
    expect(clicked).toEqual(["iOS native"]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
  });

  it("leaves real anchors and unmatched or malformed fragments alone", async () => {
    const { selectTabFromHash } = await import("./rails/tab-keys");
    const { clicked } = mountTabs(["TypeScript", "Python"]);
    document.body.insertAdjacentHTML("beforeend", '<h2 id="python">Python</h2>');
    expect(selectTabFromHash("#python")).toBe(false);
    expect(selectTabFromHash("#nothing")).toBe(false);
    expect(selectTabFromHash("#%E0%A4%A")).toBe(false);
    expect(selectTabFromHash("")).toBe(false);
    expect(clicked).toEqual([]);
  });

  it("can select without scrolling", async () => {
    const { selectTabFromHash } = await import("./rails/tab-keys");
    const { clicked } = mountTabs(["TypeScript", "Python"]);
    let scrolled = 0;
    const group = document.querySelector<HTMLElement>("[data-docsfn-tabs]")!;
    group.scrollIntoView = () => { scrolled += 1; };
    expect(selectTabFromHash("#python", document, false)).toBe(true);
    expect(clicked).toEqual(["Python"]);
    expect(scrolled).toBe(0);
    expect(selectTabFromHash("#python")).toBe(true);
    expect(scrolled).toBe(1);
  });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.Element = dom.window.Element;
globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0) as unknown as number;
globalThis.cancelAnimationFrame = (id: number) => dom.window.clearTimeout(id);
const matchMediaStub = () =>
  ({ matches: false, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList;
dom.window.matchMedia = matchMediaStub;
globalThis.matchMedia = matchMediaStub;

const { render, screen, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { MemoryRouter } = await import("react-router-dom");
const { AppNavBar } = await import("./AppNavBar.js");

const TEST_TABS = [
  { path: "session", label: "Session" },
  { path: "facts", label: "Facts" },
  { path: "journey", label: "Journey" },
  { path: "settings", label: "Settings" },
] as const;

test("AppNavBar renders all tabs and an accessible How to start link pointing to /how-to-start", () => {
  render(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/session"] },
      React.createElement(AppNavBar, { tabs: TEST_TABS, showDesignSystem: false })
    )
  );

  // Check all tabs rendered
  for (const tab of TEST_TABS) {
    const tabLink = screen.getByRole("link", { name: tab.label });
    assert.ok(tabLink, `Tab ${tab.label} must be present`);
  }

  // Check Features link
  const featuresLink = screen.getByRole("link", { name: /features overview/i }) as HTMLAnchorElement;
  assert.ok(featuresLink, "Features link must be present in navbar");
  assert.equal(featuresLink.getAttribute("href"), "/features", "Href must be /features");
  assert.equal(featuresLink.getAttribute("target"), "_blank", "Link target must be _blank");
  assert.equal(featuresLink.getAttribute("rel"), "noopener noreferrer", "Rel must include noopener noreferrer");
  assert.equal(featuresLink.getAttribute("aria-label"), "Features overview");
  featuresLink.focus();
  assert.equal(dom.window.document.activeElement, featuresLink, "Features link must receive keyboard focus on focus()");

  // Check How to start link
  const howToStartLink = screen.getByRole("link", { name: /how to start/i }) as HTMLAnchorElement;
  assert.ok(howToStartLink, "How to start link must be present in navbar");
  assert.equal(howToStartLink.getAttribute("href"), "/how-to-start", "Href must be /how-to-start");
  assert.equal(howToStartLink.getAttribute("target"), "_blank", "Link target must be _blank");
  assert.equal(howToStartLink.getAttribute("rel"), "noopener noreferrer", "Rel must include noopener noreferrer");
  assert.equal(howToStartLink.getAttribute("aria-label"), "How to start guide");

  // Keyboard navigation focus check
  howToStartLink.focus();
  assert.equal(dom.window.document.activeElement, howToStartLink, "How to start link must receive keyboard focus on focus()");

  cleanup();
});

test("AppNavBar optionally displays design system link when showDesignSystem is enabled", () => {
  render(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/session"] },
      React.createElement(AppNavBar, { tabs: TEST_TABS, showDesignSystem: true })
    )
  );

  const designLink = screen.getByRole("link", { name: /design system/i });
  assert.ok(designLink, "Design system link should be rendered when showDesignSystem=true");

  cleanup();
});

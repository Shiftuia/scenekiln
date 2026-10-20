import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

/**
 * Report item 2 (app-routing.test.ts gap): the pure-function tests above cover
 * redirectLegacyHash in isolation, but App.tsx's useLegacyHashRedirect effect is what
 * actually calls it with a real router — a mutation there (e.g. swapping navigate's
 * replace target, or not calling it at all) would pass every app-routing.test.ts
 * assertion. This drives the real hook through a MemoryRouter and reads the resulting
 * location back out.
 */
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.Element = dom.window.Element;

const { render, screen, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { MemoryRouter, useLocation, Routes, Route } = await import("react-router-dom");
const { useLegacyHashRedirect } = await import("../hooks/useLegacyHashRedirect.js");

function Probe() {
  useLegacyHashRedirect();
  const location = useLocation();
  return React.createElement("div", { "data-testid": "probe", "data-search": location.search, "data-pathname": location.pathname });
}

function renderAt(initialPath: string) {
  render(
    React.createElement(
      MemoryRouter,
      { initialEntries: [initialPath] },
      React.createElement(Routes, {}, React.createElement(Route, { path: "*", element: React.createElement(Probe) })),
    ),
  );
  const probe = screen.getByTestId("probe");
  return { search: probe.getAttribute("data-search"), pathname: probe.getAttribute("data-pathname") };
}

test("useLegacyHashRedirect converts a real legacy hash into query params through the live App router", () => {
  const result = renderAt("/session#campaign=c1&session=s2");
  assert.equal(result.pathname, "/session", "path is preserved");
  assert.equal(result.search, "?campaign=c1&session=s2", "legacy hash becomes query string via the real navigate() call");
  cleanup();
});

test("useLegacyHashRedirect leaves the URL alone when there is no legacy hash", () => {
  const result = renderAt("/session?tab=existing");
  assert.equal(result.search, "?tab=existing", "no redirect fires without a legacy hash — existing query is untouched");
  cleanup();
});

test("useLegacyHashRedirect does not redirect on malformed/empty hash fragments", () => {
  const result = renderAt("/session#=x");
  assert.equal(result.search, "", "a hash with no real key never triggers navigate()");
  cleanup();
});

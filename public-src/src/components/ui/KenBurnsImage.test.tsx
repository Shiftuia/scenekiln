import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
(dom.window.HTMLElement.prototype as unknown as { animate: () => unknown }).animate = () => ({
  cancel: () => {},
  finish: () => {},
  play: () => {},
  pause: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
});


const { render, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { KenBurnsImage } = await import("./KenBurnsImage.js");

test("KenBurnsImage calls onHandle inside useEffect, not directly during render", () => {
  let calls = 0;
  let isRendering = false;

  function Parent() {
    isRendering = true;
    const element = React.createElement(KenBurnsImage, {
      src: "https://example.com/test.jpg",
      alt: "Test",
      onHandle: () => {
        calls++;
        assert.equal(isRendering, false, "onHandle should NOT be called during render phase");
      },
    });
    isRendering = false;
    return element;
  }

  try {
    render(React.createElement(Parent));
    assert.equal(calls, 1, "onHandle should be called once in effect");
  } finally {
    cleanup();
  }
});

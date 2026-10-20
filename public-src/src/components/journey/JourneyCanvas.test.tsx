import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });

globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.Element = dom.window.Element;

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
dom.window.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

const { render, fireEvent, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { JourneyCanvas } = await import("./JourneyCanvas.js");
import type { Journey } from "../../lib/types.js";

test("JourneyCanvas: a node without an image renders a styled placeholder instead of an image element", () => {
  try {
    const journey: Journey = {
      stops: [
        {
          id: "stop-no-img",
          name: "Таверна У Дракона",
          firstVisitAt: "2026-01-01T00:00:00Z",
          lastVisitAt: "2026-01-01T00:00:00Z",
          visitCount: 1,
        },
      ],
      legs: [],
      sessionMarks: [],
    };

    const { container } = render(React.createElement(JourneyCanvas, { journey, theme: "neutral", reducedMotion: false }));
    const stopGroup = container.querySelector('[data-stop-id="stop-no-img"]');
    assert.ok(stopGroup, "Stop group should exist in DOM");

    // Must not render an <img> or <image> element
    assert.equal(stopGroup.querySelector("image"), null, "Should not render SVG image element for node without image");
    assert.equal(stopGroup.querySelector("img"), null, "Should not render HTML img element for node without image");

    // Must render placeholder with the scene initial
    const placeholder = stopGroup.querySelector('[data-testid="node-placeholder"]');
    assert.ok(placeholder, "Should render styled placeholder element");
    assert.equal(placeholder.textContent?.includes("Т"), true, "Placeholder should contain the initial 'Т'");
  } finally {
    cleanup();
    dom.window.document.body.innerHTML = "";
  }
});

const VALID_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAAElFTkSuQmCC";

test("JourneyCanvas: onError on an image switches to styled placeholder", () => {
  try {
    const journey: Journey = {
      stops: [
        {
          id: "stop-broken",
          name: "Cloudhaven",
          imageUrl: VALID_PNG,
          firstVisitAt: "2026-01-01T00:00:00Z",
          lastVisitAt: "2026-01-01T00:00:00Z",
          visitCount: 1,
        },
      ],
      legs: [],
      sessionMarks: [],
    };

    const { container } = render(React.createElement(JourneyCanvas, { journey, theme: "fantasy", reducedMotion: false }));
    const stopGroup = container.querySelector('[data-stop-id="stop-broken"]');
    assert.ok(stopGroup, "Stop group should exist in DOM");

    const image = stopGroup.querySelector("image");
    assert.ok(image, "Initial image element should be rendered");

    // Trigger image load error
    fireEvent.error(image);

    // After error, image is gone and placeholder is rendered
    assert.equal(stopGroup.querySelector("image"), null, "Should remove image element on error");
    assert.equal(stopGroup.querySelector("img"), null, "Should not have img element");

    const placeholder = stopGroup.querySelector('[data-testid="node-placeholder"]');
    assert.ok(placeholder, "Should render styled placeholder on error");
    assert.equal(placeholder.textContent?.includes("C"), true, "Placeholder should contain initial 'C'");
  } finally {
    cleanup();
    dom.window.document.body.innerHTML = "";
  }
});

test("JourneyCanvas: long labels are truncated and full title is available as tooltip", () => {
  try {
    const fullName = "Cloudhaven, Amber Warden's office";
    const journey: Journey = {
      stops: [
        {
          id: "stop-long",
          name: fullName,
          firstVisitAt: "2026-01-01T00:00:00Z",
          lastVisitAt: "2026-01-01T00:00:00Z",
          visitCount: 1,
        },
      ],
      legs: [],
      sessionMarks: [],
    };

    const { container } = render(React.createElement(JourneyCanvas, { journey, theme: "neutral", reducedMotion: false }));
    const stopGroup = container.querySelector('[data-stop-id="stop-long"]');
    assert.ok(stopGroup);

    // Tooltip / title with full name
    const title = stopGroup.querySelector("title");
    assert.ok(title, "Should render a title tag for tooltip");
    assert.equal(title.textContent, fullName);

    // Rendered label text should be truncated with ellipsis
    const textElements = Array.from(stopGroup.querySelectorAll("text"));
    const labelElement = textElements.find((el) => el.getAttribute("y") === "64");
    assert.ok(labelElement, "Label element should exist");
    const visibleText = Array.from(labelElement.childNodes)
      .filter((n) => n.nodeType === 3)
      .map((n) => n.textContent)
      .join("")
      .trim();
    assert.ok(visibleText.includes("…"), `Visible label "${visibleText}" should include ellipsis`);
    assert.ok(visibleText.length <= 20, `Visible label "${visibleText}" should not exceed 20 chars`);

  } finally {
    cleanup();
    dom.window.document.body.innerHTML = "";
  }
});

test("FE-04: JourneyCanvas stops have tabIndex=0, role='button', and invoke onSelect on Enter/Space", () => {
  try {
    const journey: Journey = {
      stops: [
        {
          id: "stop-1",
          name: "Castle",
          firstVisitAt: "2026-01-01T00:00:00Z",
          lastVisitAt: "2026-01-01T00:00:00Z",
          visitCount: 1,
        },
      ],
      legs: [],
      sessionMarks: [],
    };

    let selected: string | null = null;
    const { container } = render(React.createElement(JourneyCanvas, {
      journey,
      theme: "neutral",
      reducedMotion: false,
      onSelectStop: (id: string) => { selected = id; },
    }));

    const stopGroup = container.querySelector('[data-stop-id="stop-1"]');
    assert.ok(stopGroup);
    assert.equal(stopGroup.getAttribute("tabindex"), "0", "Stop group must have tabindex 0");
    assert.equal(stopGroup.getAttribute("role"), "button", "Stop group must have role='button'");

    fireEvent.keyDown(stopGroup, { key: "Enter" });
    assert.equal(selected, "stop-1", "Enter keydown must select stop");

    selected = null;
    fireEvent.keyDown(stopGroup, { key: " " });
    assert.equal(selected, "stop-1", "Space keydown must select stop");
  } finally {
    cleanup();
    dom.window.document.body.innerHTML = "";
  }
});






import { test } from "node:test";
import assert from "node:assert/strict";
import { layoutJourney, labelsIntersect, MAX_LABEL_LENGTH } from "./journey-layout.js";
import type { Journey } from "../../lib/types.js";

test("layoutJourney: long stop labels get truncated with an ellipsis and do not intersect", () => {
  const journey: Journey = {
    stops: [
      {
        id: "stop-1",
        name: "Cloudhaven, Amber Warden's office",
        firstVisitAt: "2026-01-01T00:00:00Z",
        lastVisitAt: "2026-01-01T00:00:00Z",
        visitCount: 1,
      },
      {
        id: "stop-2",
        name: "Cloudhaven, High Hall Cathedral and Citadel",
        firstVisitAt: "2026-01-01T00:10:00Z",
        lastVisitAt: "2026-01-01T00:10:00Z",
        visitCount: 1,
      },
    ],
    legs: [
      {
        id: "leg-1",
        fromStopId: "stop-1",
        toStopId: "stop-2",
        eventKind: "meeting",
        chunkCount: 1,
        occurredAt: "2026-01-01T00:05:00Z",
      },
    ],
    sessionMarks: [],
  };

  const layout = layoutJourney(journey, 1024);
  assert.equal(layout.points.length, 2);

  const [p1, p2] = layout.points;
  // Label must be truncated to MAX_LABEL_LENGTH with an ellipsis
  assert.ok(p1.label.length <= MAX_LABEL_LENGTH, `p1.label "${p1.label}" exceeds MAX_LABEL_LENGTH (${MAX_LABEL_LENGTH})`);
  assert.ok(p1.label.endsWith("…"), `p1.label "${p1.label}" should end with an ellipsis`);
  assert.equal(p1.fullLabel, "Cloudhaven, Amber Warden's office");

  assert.ok(p2.label.length <= MAX_LABEL_LENGTH, `p2.label "${p2.label}" exceeds MAX_LABEL_LENGTH (${MAX_LABEL_LENGTH})`);
  assert.ok(p2.label.endsWith("…"), `p2.label "${p2.label}" should end with an ellipsis`);
  assert.equal(p2.fullLabel, "Cloudhaven, High Hall Cathedral and Citadel");

  // Two neighbouring labels must not intersect
  assert.equal(labelsIntersect(p1, p2), false, "Neighbouring labels should not intersect");
});

/**
 * DRIFT FIXTURE — deliberately NOT part of tsconfig.type-contract.json and
 * never compiled by `npm run typecheck`. src/testing/type-contract-drift.test.ts
 * compiles this file in isolation and asserts that exactly the
 * `// drift-case:` lines fail and exactly the `// aligned-case:` lines compile.
 *
 * Do not "fix" a drift case: it exists to prove the gate in
 * type-contract/contract.ts catches that class of change. Adding a case is how
 * a new class of drift gets covered.
 */

import type { Exact, Expect, Mirror } from "../helpers.js";

// --- aligned: the gate must accept all of these -----------------------------

// aligned-case: exact-identical-object
export type AlignedExactObject = Expect<Exact<{ id: string; count: number }, { id: string; count: number }>>;
// aligned-case: exact-identical-union
export type AlignedExactUnion = Expect<Exact<"a" | "b", "a" | "b">>;
// aligned-case: exact-nested
export type AlignedExactNested = Expect<Exact<{ rows: { id: string }[] }, { rows: { id: string }[] }>>;
// aligned-case: mirror-subset
export type AlignedMirrorSubset = Expect<Mirror<{ id: string }, { id: string; serverOnly: number }>>;
// aligned-case: mirror-optional-matches-optional
export type AlignedMirrorOptional = Expect<Mirror<{ id: string; note?: string }, { id: string; note?: string }>>;
// aligned-case: mirror-nested-type-drift-free
export type AlignedMirrorNested = Expect<
  Mirror<{ items: { id: string; tags: string[] } }, { items: { id: string; tags: string[] }; extra: boolean }>
>;
// aligned-case: mirror-nullability-matches
export type AlignedMirrorNullability = Expect<Mirror<{ v: string | null }, { v: string | null }>>;
// aligned-case: mirror-declared-frontend-only-key
export type AlignedMirrorDeclaredFEOnly = Expect<Mirror<{ id: string; runtime: string }, { id: string }, ["runtime"]>>;

// --- drift: every one of these must fail the gate ---------------------------

// drift-case: field-renamed
export type DriftFieldRenamed = Expect<Mirror<{ name: string }, { title: string }>>;
// drift-case: field-type-changed
export type DriftFieldTypeChanged = Expect<Mirror<{ id: number }, { id: string }>>;
// drift-case: backend-required-to-optional
export type DriftRequiredToOptional = Expect<Mirror<{ id: string }, { id?: string }>>;
// drift-case: backend-optional-to-required
export type DriftOptionalToRequired = Expect<Mirror<{ id?: string }, { id: string }>>;
// drift-case: nullability-dropped
export type DriftNullabilityDropped = Expect<Mirror<{ note: string }, { note: string | null }>>;
// drift-case: nullability-added
export type DriftNullabilityAdded = Expect<Mirror<{ note: string | null }, { note: string }>>;
// drift-case: undeclared-frontend-only-field
export type DriftUndeclaredFEOnly = Expect<Mirror<{ id: string; ghost: string }, { id: string }>>;
// drift-case: frontend-field-widened-to-any
export type DriftFrontendAny = Expect<Mirror<{ id: any }, { id: string }>>;
// drift-case: backend-field-widened-to-any
export type DriftBackendAny = Expect<Mirror<{ id: string }, { id: any }>>;
// drift-case: backend-field-widened-to-unknown
export type DriftBackendUnknown = Expect<Mirror<{ id: string }, { id: unknown }>>;
// drift-case: nested-object-type-changed
export type DriftNestedTypeChanged = Expect<Mirror<{ items: { id: string }[] }, { items: { id: string; tags: string[] }[] }>>;
// drift-case: exact-with-backend-only-key
export type DriftExactBackendOnlyKey = Expect<Exact<{ id: string }, { id: string; serverOnly: number }>>;
// drift-case: exact-union-member-removed
export type DriftExactUnionMember = Expect<Exact<"IDLE" | "RECORDING", "IDLE" | "RECORDING" | "PAUSED">>;
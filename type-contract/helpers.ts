/**
 * Type-level comparison helpers for the frontend/backend contract gate.
 *
 * Kept separate from contract.ts (and not exported from it) so the drift
 * fixtures under type-contract/fixtures/ can exercise the same helpers
 * against deliberately-broken pairs — see src/testing/type-contract-drift.test.ts.
 *
 * `Expect<T extends true>` is what makes a mismatch a compile error: the
 * failing branch resolves to an object type describing the drift instead of
 * `true`, which does not satisfy the constraint.
 */

/** Compiles only while T is exactly `true`; otherwise the mismatch type is the error. */
export type Expect<T extends true> = T;

/** `any` is assignable to everything, so it would pass a plain extends check in both directions. */
export type IsAny<T> = 0 extends 1 & T ? true : false;

/** Splits on whether K is present on both sides, so K indexes FE/BE directly. */
export type IdenticalProp<FE, BE, K extends string> = K extends keyof FE
  ? K extends keyof BE
    ? IsAny<FE[K]> extends true
      ? { key: K; problem: "frontend property widened to any" }
      : IsAny<BE[K]> extends true
        ? { key: K; problem: "backend property widened to any" }
        : [FE[K]] extends [BE[K]]
          ? [BE[K]] extends [FE[K]]
            ? true
            : { key: K; frontend: FE[K]; backend: BE[K]; problem: "property type/nullability/optionality drift" }
          : { key: K; frontend: FE[K]; backend: BE[K]; problem: "property type/nullability/optionality drift" }
    : { key: K; problem: "frontend property missing on the backend" }
  : { key: K; problem: "property missing on the frontend" };

/** Collapses a per-property map to `true`, or to the union of the offending properties (for the error message). */
export type AllPropsMatch<M> = [Exclude<M[keyof M], true>] extends [never] ? true : M[keyof M];

/**
 * Value comparison for non-object types (string-literal unions like
 * SessionStatus, primitives). Union members are not object keys, so the
 * key-based comparison below cannot see a dropped or added enum member — this
 * requires mutual assignability instead.
 */
export type IdenticalValue<FE, BE, Where extends string> = IsAny<FE> extends true
  ? { where: Where; problem: "value widened to any" }
  : IsAny<BE> extends true
    ? { where: Where; problem: "value widened to any" }
    : [FE] extends [BE]
      ? [BE] extends [FE]
        ? true
        : { where: Where; frontend: FE; backend: BE; problem: "value/nullability drift" }
      : { where: Where; frontend: FE; backend: BE; problem: "value/nullability drift" };

export type ProjectedFields<FE, BE, FEOnly extends readonly (keyof FE & string)[]> = {
  [K in Exclude<keyof FE & string, FEOnly[number]>]: IdenticalProp<FE, BE, K>;
};

export type UndeclaredFEOnlyKeys<FE, BE, FEOnly extends readonly (keyof FE & string)[]> = Exclude<
  Exclude<keyof FE & string, keyof BE>,
  FEOnly[number]
>;

/** Objects are compared key-by-key; everything else (unions, primitives) by mutual assignability. */
type SameShape<FE, BE, FEOnly extends readonly (keyof FE & string)[]> = [FE] extends [object]
  ? [BE] extends [object]
    ? [UndeclaredFEOnlyKeys<FE, BE, FEOnly>] extends [never]
      ? AllPropsMatch<ProjectedFields<FE, BE, FEOnly>>
      : { "frontend-only keys must be declared as intentional with a reason": UndeclaredFEOnlyKeys<FE, BE, FEOnly> }
    : { frontend: FE; backend: BE; problem: "object shape vs non-object type" }
  : IdenticalValue<FE, BE, "type itself">;

/**
 * FE is a declared projection of BE: every key the frontend declares must
 * exist on the backend with an *identical* type (so a rename, type change,
 * required/optional flip or nullability flip on the backend fails here), and
 * every frontend-only key must be listed in FEOnly.
 *
 * Backend-only keys are free — that is what makes FE a projection.
 */
export type Mirror<FE, BE, FEOnly extends readonly (keyof FE & string)[] = []> = SameShape<FE, BE, FEOnly>;

/** FE and BE are the same contract: same key set, same property types, nothing frontend-only. */
export type Exact<FE, BE> = Mirror<FE, BE> extends true
  ? [FE] extends [object]
    ? [BE] extends [object]
      ? [Exclude<keyof BE & string, keyof FE & string>] extends [never]
        ? true
        : { "backend-only keys: the frontend copy must be complete": Exclude<keyof BE & string, keyof FE & string> }
      : { frontend: FE; backend: BE; problem: "object shape vs non-object type" }
    : true
  : Mirror<FE, BE>;
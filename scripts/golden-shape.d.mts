// Types for scripts/golden-shape.mjs, one declaration per export: an export
// added or reshaped there is carried over here by hand.
export declare const GOLDEN_FILE: string;
export declare const GOLDEN_SCHEMA: string;
export declare const GOLDEN_SCOPE_VALUES: readonly string[];
export declare const GOLDEN_STABILITY_CLASSES: readonly string[];
export declare const GOLDEN_TOLERATED_SEGMENTS: readonly string[];
export declare const GOLDEN_DIMENSION_VALUES: Record<string, readonly string[]>;
export declare const GOLDEN_PROVENANCE_TYPES: readonly string[];
export declare function goldenShapeProblems(doc: unknown): string[];
export declare function isLiveScope(scope: unknown): scope is "live" | "both";
export declare function backfillRef(badcaseId: string): string;

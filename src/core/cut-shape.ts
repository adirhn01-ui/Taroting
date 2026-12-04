// The stored form of a Cut out outline (0.9.7): its caps, and the cleaning
// every reader of a project runs on it. Pure and tiny on purpose: the
// sanitizers load it with every project that may hold a cut, so it never
// decodes an outline (the geometry lives in cut-outline.ts, loaded only when
// something draws one). Every Uint16 is a valid coordinate, so a well-formed
// `p` is safe to keep without reading its points.

import type { CutShape, CutShapeKind } from "./types";

export const CUT_SHAPE_MAX_POINTS = 1000;
export const CUT_SHAPE_MIN_POINTS = 3;
/** 4 * ceil(4 * 1000 / 3) */
export const CUT_SHAPE_MAX_CHARS = 5336;
/** All outline points of one project, every outline it stores counted. */
export const CUT_SHAPE_TOTAL_POINTS = 200_000;

/** Typed as a Record so the compiler fails if the union and the list disagree. */
const KINDS: Record<CutShapeKind, true> = { rect: true, ellipse: true, lasso: true, polygon: true };
export const CUT_SHAPE_KINDS: readonly CutShapeKind[] = Object.keys(KINDS) as CutShapeKind[];

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function isCutShapeKind(v: unknown): v is CutShapeKind {
  return (CUT_SHAPE_KINDS as readonly unknown[]).includes(v);
}

/** Bytes a padded base64 string of a length already known to be a multiple
 *  of 4 holds. */
function byteCount(p: string): number {
  const pad = p.endsWith("==") ? 2 : p.endsWith("=") ? 1 : 0;
  return (3 * p.length) / 4 - pad;
}

/** An untrusted `shape`, fresh, or undefined (= a rectangle: leave the key
 *  out). `budget` = points the project may still hold. Total: never throws,
 *  never decodes. */
export function cleanCutShape(raw: unknown, budget?: number): CutShape | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as { k?: unknown; p?: unknown };
  const k = o.k;
  if (k === "ellipse") return { k: "ellipse" };
  if (k !== "polygon" && k !== "lasso") return undefined;
  const p = o.p;
  if (typeof p !== "string") return undefined;
  // The length first: a crafted 10 MB string is refused before any regex or
  // other read walks it.
  if (p.length > CUT_SHAPE_MAX_CHARS || p.length % 4 !== 0 || !BASE64.test(p)) return undefined;
  const bytes = byteCount(p);
  if (bytes % 4 !== 0) return undefined;
  const n = bytes / 4;
  const cap = budget === undefined ? CUT_SHAPE_MAX_POINTS : Math.min(CUT_SHAPE_MAX_POINTS, budget);
  if (!(n >= CUT_SHAPE_MIN_POINTS && n <= cap)) return undefined;
  return { k, p };
}

/** Points an outline holds, from its length (0 for an ellipse, undefined). */
export function cutShapePoints(s: CutShape | undefined): number {
  if (s === undefined || s.k === "ellipse") return 0;
  return Math.floor(byteCount(s.p) / 4);
}

/** Same outline? (undefined = rectangle; equal kind and equal `p`.) */
export function sameCutShape(a: CutShape | undefined, b: CutShape | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.k !== b.k) return false;
  if (a.k === "ellipse" || b.k === "ellipse") return true;
  return a.p === b.p;
}

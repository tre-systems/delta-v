// Small utility helpers: functional collection transforms
// and general-purpose functions.
//
// These replace common imperative patterns
// (reduce-to-sum, loop-to-find-min, build-a-lookup-map)
// with intent-revealing one-liners. No external deps.

// --- General-purpose ---

// Clamp a number to [min, max].
export const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value));

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isString = (value: unknown): value is string =>
  typeof value === 'string';

// Pick a random element from a non-empty array.
export const randomChoice = <T>(arr: readonly T[], rng: () => number): T =>
  arr[Math.floor(rng() * arr.length)];

// --- Collection transforms ---

// Sum an array by a numeric projection.
export const sumBy = <T>(arr: readonly T[], fn: (item: T) => number): number =>
  arr.reduce((sum, item) => sum + fn(item), 0);

// Return the element with the smallest projected value.
export const minBy = <T>(
  arr: readonly T[],
  fn: (item: T) => number,
): T | undefined =>
  arr.reduce<T | undefined>(
    (best, item) => (best === undefined || fn(item) < fn(best) ? item : best),
    undefined,
  );

// Return the element with the largest projected value.
export const maxBy = <T>(
  arr: readonly T[],
  fn: (item: T) => number,
): T | undefined =>
  arr.reduce<T | undefined>(
    (best, item) => (best === undefined || fn(item) > fn(best) ? item : best),
    undefined,
  );

// Filter an object's entries by a predicate on value
// (and optionally key).
export const pickBy = <V>(
  obj: Readonly<Record<string, V>>,
  fn: (value: V, key: string) => boolean,
): Record<string, V> =>
  Object.fromEntries(Object.entries(obj).filter(([k, v]) => fn(v, k)));

// Clojure-style cond: evaluate predicate/result pairs
// and return the first match. Falls through to undefined
// if no predicate matches.
export const cond = <T>(...pairs: readonly [boolean, T][]): T | undefined =>
  pairs.find(([pred]) => pred)?.[1];

/** First `result` whose `test` is strictly equal to `expr`, or `fallback`. */
export const matchEqOr = <T, R>(
  expr: T,
  fallback: R,
  ...pairs: readonly (readonly [T, R])[]
): R => {
  for (const [test, result] of pairs) {
    if (test === expr) return result;
  }

  return fallback;
};

// Count items matching a predicate, without allocating
// an intermediate array.
export const count = <T>(arr: readonly T[], fn: (item: T) => boolean): number =>
  arr.reduce((n, item) => (fn(item) ? n + 1 : n), 0);

// Map and filter in one pass. The projection returns
// T | null | undefined; nullish results are dropped.
export const filterMap = <T, U>(
  arr: readonly T[],
  fn: (item: T) => U | null | undefined,
): U[] =>
  arr.reduce<U[]>((acc, item) => {
    const result = fn(item);

    if (result != null) acc.push(result);

    return acc;
  }, []);

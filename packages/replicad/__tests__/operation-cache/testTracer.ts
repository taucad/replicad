/**
 * A test tracer for the parameter seam: scalars are objects wrapping a number,
 * and a cache with `resolve` and `read` records where each one was resolved
 * and which geometry reads user code made. It runs every operation (no
 * reuse). It follows the contract in src/operationCacheHook.ts; it is not a
 * product tracer (no expressions).
 */
import type {
  OperationCache,
  OperationRequest,
  OperationStep,
  ResolveSite,
} from "../../src/index";

/** A traced scalar: a number with a label. */
export class Scalar {
  constructor(readonly value: number, readonly label: string) {}
  /**
   * Coercion by code that does not know scalars. Tests that pass scalars
   * only where the seam resolves them expect none.
   */
  valueOf(): number {
    coercions.push(this.label);
    return this.value;
  }
}

/** Labels of the scalars coerced since the last `resetCoercions`. */
export const coercions: string[] = [];
export const resetCoercions = (): void => {
  coercions.length = 0;
};

export const scalar = (value: number, label = `s${value}`): Scalar =>
  new Scalar(value, label);

/** Each numeric leaf of `params` as a scalar labelled with its path. */
export const scalarParams = <T extends Record<string, unknown>>(params: T): T =>
  Object.fromEntries(
    Object.entries(params).map(([key, value]) => [
      key,
      typeof value === "number" ? scalar(value, key) : value,
    ])
  ) as T;

const isPlain = (value: object): boolean => {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** Whether `value` holds a scalar (itself, in arrays or plain objects). */
export const holdsScalar = (value: unknown, level = 0): boolean => {
  if (value instanceof Scalar) return true;
  if (level > 4 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value))
    return value.some((item) => holdsScalar(item, level + 1));
  if (!isPlain(value)) return false;
  return Object.values(value).some((item) => holdsScalar(item, level + 1));
};

/** Replaces scalars by their numbers; returns `value` itself if none. */
export const plain = (value: unknown, level = 0): unknown => {
  if (value instanceof Scalar) return value.value;
  if (level > 4 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const resolved = plain(item, level + 1);
      if (resolved !== item) changed = true;
      return resolved;
    });
    return changed ? out : value;
  }
  if (!isPlain(value)) return value;
  let out: Record<string, unknown> | undefined;
  for (const [key, item] of Object.entries(value)) {
    const resolved = plain(item, level + 1);
    if (resolved !== item) {
      out ??= { ...(value as Record<string, unknown>) };
      out[key] = resolved;
    }
  }
  return out ?? value;
};

/** Numbers (in arrays or plain objects) as opaque scalars labelled `read`. */
const opaque = (value: unknown, label: string, level = 0): unknown => {
  if (typeof value === "number") return scalar(value, label);
  if (level > 3 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value))
    return value.map((item) => opaque(item, label, level + 1));
  if (!isPlain(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      opaque(item, label, level + 1),
    ])
  );
};

export interface ResolveRecord extends ResolveSite {
  /** Whether the value held a scalar. */
  readonly traced: boolean;
}

export interface ReadRecord {
  readonly op: string;
  readonly receiver: object | undefined;
  readonly value: unknown;
}

export interface OperationRecord {
  readonly op: string;
  readonly args: readonly unknown[];
  readonly resolved: readonly unknown[];
  /** The resolve calls this operation's arguments made, in order. */
  readonly sites: readonly ResolveRecord[];
}

export interface TestTracer extends OperationCache {
  readonly resolves: ResolveRecord[];
  readonly reads: ReadRecord[];
  readonly operations: OperationRecord[];
  /** Operations whose `resolved` arguments still held a scalar. */
  readonly leaks: string[];
}

export interface TestTracerOptions {
  /** Return read numbers as opaque scalars (default true). */
  opaqueReads?: boolean;
  /** Run `compute` for operations (default true). */
  compute?: boolean;
  /** Members and functions the tracer models itself (none by default). */
  modelled?: readonly string[];
}

export const testTracer = (options: TestTracerOptions = {}): TestTracer => {
  const { opaqueReads = true, compute = true, modelled } = options;
  const resolves: ResolveRecord[] = [];
  const reads: ReadRecord[] = [];
  const operations: OperationRecord[] = [];
  const leaks: string[] = [];
  let mark = 0;
  return {
    resolves,
    reads,
    operations,
    leaks,
    operation<T>(request: OperationRequest<T>): T {
      const sites = resolves.slice(mark);
      mark = resolves.length;
      if (request.resolved.some((value) => holdsScalar(value)))
        leaks.push(request.op);
      operations.push({
        op: request.op,
        args: request.args,
        resolved: request.resolved,
        sites,
      });
      return compute ? request.compute() : (undefined as T);
    },
    step<T>(request: OperationStep<T>): T {
      return request.compute();
    },
    elements(): void {
      // Selections are not traced here.
    },
    resolve(value: unknown, site: ResolveSite): unknown {
      resolves.push({ ...site, traced: holdsScalar(value) });
      return plain(value);
    },
    read(op: string, receiver: object | undefined, value: unknown): unknown {
      reads.push({ op, receiver, value });
      return opaqueReads ? opaque(value, `read:${op}`) : value;
    },
    ...(modelled && {
      modelled: (op: string): boolean => modelled.includes(op),
    }),
  };
};

import { AsyncLocalStorage } from "node:async_hooks";
import type { NextFunction, Request, Response } from "express";

/**
 * توقيت مراحل الطلب للقياس فقط: يعمل حين ‎SPARK_TIMING=1‎، فيضيف ترويسة ‎Server-Timing‎ ويكتب سطر log
 * واحدًا لكل طلب. بدونه لا يُسجَّل شيء و‎timed‎ تستدعي الدالة كما هي.
 */

type TimingEntry = { name: string; ms: number };

const storage = new AsyncLocalStorage<TimingEntry[]>();

export const requestTimingEnabled = (): boolean => process.env.SPARK_TIMING === "1";

/** يقيس ‎fn‎ داخل طلب مُقاس، ويستدعيها كما هي خارج ذلك. */
export async function timed<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
  const entries = storage.getStore();
  if (!entries) return fn();
  const start = performance.now();
  try {
    return await fn();
  } finally {
    entries.push({ name, ms: performance.now() - start });
  }
}

const token = (name: string) => name.replace(/[^A-Za-z0-9_.-]/g, "_");

function serverTiming(entries: TimingEntry[], totalMs: number): string {
  const seen = new Map<string, number>();
  const parts = entries.map(({ name, ms }) => {
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return `${token(count > 1 ? `${name}.${count}` : name)};dur=${ms.toFixed(1)}`;
  });
  parts.push(`total;dur=${totalMs.toFixed(1)}`);
  return parts.join(", ");
}

/** يُسجَّل في ‎main.ts‎ فقط حين ‎SPARK_TIMING=1‎. */
export function requestTimingMiddleware() {
  return (req: Request, res: Response, next: NextFunction) => {
    const entries: TimingEntry[] = [];
    const start = performance.now();
    const writeHead = res.writeHead;
    res.writeHead = function (this: Response, ...args: unknown[]) {
      if (!res.headersSent) res.setHeader("Server-Timing", serverTiming(entries, performance.now() - start));
      return (writeHead as (...a: unknown[]) => Response).apply(this, args);
    } as Response["writeHead"];
    res.on("finish", () => {
      const path = String(req.originalUrl || req.url || "").split("?")[0];
      console.log(JSON.stringify({
        timing: `${req.method} ${path}`,
        status: res.statusCode,
        totalMs: Math.round(performance.now() - start),
        stages: entries.map(({ name, ms }) => `${name}=${Math.round(ms)}`).join(" "),
      }));
    });
    storage.run(entries, next);
  };
}

import { ConfigurationConflict } from "@agentgate/protocol";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { Ctx } from "../daemon.ts";
import { jsonInput } from "../http.ts";
import { asUserError, shownError } from "../ops/registry.ts";

/** The control API's shared helpers, used by every family's routes in this folder. */

/** Narrows the value after the call, so a route can use it without a `!`. */
export function required(value: unknown, name: string): asserts value {
  if (!value) throw new HTTPException(404, { message: `No such ${name}` });
}

export const local = (listener: string) => {
  if (listener !== "loopback")
    throw new HTTPException(403, {
      message: "This operation requires a local connection",
    });
};

/** The request's own signal, ended early when the daemon stops. */
export const signal = (ctx: Ctx, req: Request) => AbortSignal.any([req.signal, ctx.abort.signal]);

export const optionalJson = async (req: Request) => (req.headers.get("content-type") ? jsonInput(req) : {});

/**
 * Runs a route's work under the control operations' error rule (ops/registry.ts): a UserError, a refused input, or an
 * error `visible` words is a 400 with its text. Any other error goes on to the daemon's error handler, which answers a
 * conflict's 409 or a fixed 500 that logs only the error's name.
 */
export async function shown<T>(fn: () => T | Promise<T>, visible?: (e: unknown) => string | undefined): Promise<T> {
  try {
    return await (visible ? asUserError(fn, visible) : fn());
  } catch (error) {
    const message = shownError(error);
    if (message !== undefined) throw new HTTPException(400, { message: message || "Invalid operation" });
    throw error;
  }
}

// Operational input errors are safe to show to a signed-in administrator.
export const input = <T>(fn: () => T): T => {
  try {
    return fn();
  } catch (error) {
    throw inputError(error);
  }
};

export const inputAsync = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (error) {
    throw inputError(error);
  }
};

/** Errors the routes already answer pass through; any other failure becomes a 400 with its message. */
const inputError = (error: unknown) => {
  if (error instanceof z.ZodError || error instanceof HTTPException || error instanceof ConfigurationConflict)
    return error;
  return new HTTPException(400, {
    message: error instanceof Error ? error.message : "Invalid operation",
  });
};

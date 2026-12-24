import { type CaptureOptions, Client, type Level, type Options, isOff } from "./index.js";
import { redactPath } from "./redact.js";

/** The third argument of each handler, or `{ waitUntil }` from "cloudflare:workers". */
export type Context = { waitUntil(promise: Promise<unknown>): void };

export type WorkerOptions = Pick<Options, "endpoint" | "key" | "release" | "environment" | "skipEnvironments" | "redact" | "ignore">;

export type WorkerClient = {
  captureException(error: unknown, context: Context, opts?: CaptureOptions): void;
  captureMessage(message: string, context: Context, level?: Level, opts?: CaptureOptions): void;
  /** Reports the errors that the handlers throw, and throws them again. */
  watch<Handler extends object>(handler: Handler): Handler;
};

const HANDLERS = ["fetch", "scheduled", "queue", "email"];
const MAX_REQUEST = 200;

function requestOf(event: unknown, redact: boolean): string | undefined {
  try {
    const { method, url } = event as Request;
    const { pathname } = new URL(url);

    return `${method} ${redact ? redactPath(pathname) : pathname}`.slice(0, MAX_REQUEST);
  } catch {
    return undefined;
  }
}

/** Never throws, and changes nothing about the answer of the Worker. */
export function workerClient(options: WorkerOptions): WorkerClient {
  const off = isOff(options);

  const send = (context: Context, capture: (client: Client) => void) => {
    if (off) {
      return;
    }

    let client: Client | undefined;

    try {
      // One for each error, because a Worker cannot share timers and requests between its events.
      const own = new Client({ ...options, captureUnhandled: false, captureConsole: false, breadcrumbs: false, captureDisplay: false });
      client = own;
      capture(own);
      context.waitUntil(own.flush().finally(() => own.close()));
    } catch {
      client?.close();
    }
  };

  const captureException: WorkerClient["captureException"] = (error, context, opts) => {
    send(context, (client) => client.captureException(error, opts));
  };

  return {
    captureException,
    captureMessage(message, context, level, opts) {
      send(context, (client) => client.captureMessage(message, level, opts));
    },
    watch(handler) {
      const watched = { ...handler } as Record<string, unknown>;

      for (const name of HANDLERS) {
        const original = watched[name];

        if (typeof original !== "function") {
          continue;
        }

        watched[name] = async (event: unknown, env: unknown, context: Context) => {
          try {
            return await original.call(handler, event, env, context);
          } catch (error) {
            const request = name === "fetch" ? requestOf(event, options.redact === true) : undefined;
            captureException(error, context, { tags: { handler: name, ...(request && { request }) } });

            throw error;
          }
        };
      }

      return watched as typeof handler;
    },
  };
}

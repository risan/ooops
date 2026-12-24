import { type CaptureOptions, Client, type Level, type Options, isOff } from "./index.js";
import { redactPath } from "./redact.js";

/** The third argument of each handler, or `{ waitUntil }` from "cloudflare:workers". */
export type Context = { waitUntil(promise: Promise<unknown>): void };

export type WorkerOptions = Pick<Options, "endpoint" | "key" | "release" | "environment" | "skipEnvironments" | "redact" | "ignore">;

export type WorkerClient = {
  captureException(error: unknown, context: Context, opts?: CaptureOptions): void;
  captureMessage(message: string, context: Context, level?: Level, opts?: CaptureOptions): void;
  /** Reports that a scheduled job ended well. `every` is the number of minutes between two runs. */
  checkIn(name: string, every: number, context: Context): void;
  /** Reports the errors that the handlers throw, and throws them again. */
  watch<Handler extends object>(handler: Handler): Handler;
};

type Listener = (event: unknown, env: unknown, context: Context) => unknown;

const HANDLERS = ["fetch", "scheduled", "queue", "email"] as const;
const MAX_REQUEST = 200;

// A copy, so that a later change of the object cannot send from a skipped
// environment. undefined when nothing is sent, also because the options are wrong.
function usable(options: WorkerOptions): WorkerOptions | undefined {
  try {
    const copy = { ...options };

    return isOff(copy) ? undefined : copy;
  } catch {
    return undefined;
  }
}

function tagsOf(name: string, event: unknown, redact: boolean): Record<string, string> {
  if (name !== "fetch") {
    return { handler: name };
  }

  try {
    const { method, url } = event as Request;
    const { pathname } = new URL(url);

    return { handler: name, request: `${method} ${redact ? redactPath(pathname) : pathname}`.slice(0, MAX_REQUEST) };
  } catch {
    return { handler: name };
  }
}

/** Never throws, and changes nothing about the answer of the Worker. */
export function workerClient(options: WorkerOptions): WorkerClient {
  const settings = usable(options);

  const send = (context: Context, work: (client: Client) => Promise<void> | void) => {
    if (!settings) {
      return;
    }

    let client: Client | undefined;

    try {
      // One for each error, because a Worker cannot share timers and requests between its events.
      const own = new Client({ ...settings, captureUnhandled: false, captureConsole: false, breadcrumbs: false, captureDisplay: false });
      client = own;
      const working = work(own);
      context.waitUntil(Promise.resolve(working).then(() => own.flush()).finally(() => own.close()));
    } catch {
      client?.close();
    }
  };

  const watched = (handler: object, name: string, original: Listener): Listener => (event, env, context) => {
    const report = (error: unknown) => {
      send(context, (client) => client.captureException(error, { tags: tagsOf(name, event, settings?.redact === true) }));

      throw error;
    };
    let result: unknown;

    try {
      result = original.call(handler, event, env, context);
    } catch (error) {
      return report(error);
    }

    // A handler may also answer without a promise.
    return result instanceof Promise ? result.catch(report) : result;
  };

  return {
    captureException(error, context, opts) {
      send(context, (client) => client.captureException(error, opts));
    },
    captureMessage(message, context, level, opts) {
      send(context, (client) => client.captureMessage(message, level, opts));
    },
    checkIn(name, every, context) {
      send(context, (client) => client.checkIn(name, every));
    },
    watch(handler) {
      // A class makes its own objects, so there is nothing to wrap here.
      if (!settings || typeof handler === "function") {
        return handler;
      }

      // Not a spread, which loses inherited handlers and runs every getter.
      const properties: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(handler);

      for (const name of HANDLERS) {
        const original = (handler as Record<string, unknown>)[name];

        if (typeof original === "function") {
          properties[name] = { value: watched(handler, name, original as Listener), enumerable: true, configurable: true, writable: true };
        }
      }

      return Object.create(Object.getPrototypeOf(handler), properties) as typeof handler;
    },
  };
}

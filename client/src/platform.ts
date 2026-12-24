import type { Client } from "./index.js";
import { isNoise } from "./noise.js";

const EXIT_FLUSH_MS = 2000;

export function safeString(value: unknown): string {
  try {
    if (typeof value === "string") {
      return value;
    }

    if (typeof value === "object" && value !== null) {
      return JSON.stringify(value) ?? String(value);
    }

    return String(value);
  } catch {
    return "[unprintable]";
  }
}

// The parts of Node's process object the client uses, so the package needs
// no Node types.
export type NodeProcess = {
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  listenerCount(event: string): number;
  exit(code: number): void;
  stderr: { write(text: string): unknown };
};

export function installDefaultHooks(client: Client, captureNoise = false): () => void {
  const scope = globalThis as unknown as { window?: Window; document?: Document; process?: NodeProcess };

  if (scope.window && scope.document && typeof scope.window.addEventListener === "function") {
    return installBrowserHooks(client, scope.window, captureNoise);
  }

  if (scope.process && typeof scope.process.on === "function") {
    return installNodeHooks(client, scope.process);
  }

  return () => {};
}

export function installBrowserHooks(client: Client, win: Window, captureNoise = false): () => void {
  const capture = (error: unknown, file?: string) => {
    try {
      // Only texts: turning a big object into text here would block the page.
      const { message, stack } = Object(error) as { message?: unknown; stack?: unknown };
      const text = typeof error === "string" ? error : message;

      if (!captureNoise && isNoise(typeof text === "string" ? text : "", typeof stack === "string" ? stack : "", file)) {
        return;
      }
    } catch {
      // An error that cannot be read is still an error.
    }

    client.captureException(error);
  };
  const onError = (event: Event) => {
    const errorEvent = event as ErrorEvent;
    capture(errorEvent.error ?? errorEvent.message, errorEvent.filename);
  };
  const onRejection = (event: Event) => {
    capture((event as PromiseRejectionEvent).reason);
  };
  const sendOnHide = () => {
    try {
      const navigatorRef = win.navigator;

      if (navigatorRef && typeof navigatorRef.sendBeacon === "function") {
        client.flushOnHide((url, data) => navigatorRef.sendBeacon(url, data));
      } else {
        void client.flush();
      }
    } catch {
      // Never throw into the host app.
    }
  };
  const onVisibility = () => {
    if (win.document.visibilityState === "hidden") {
      sendOnHide();
    }
  };

  win.addEventListener("error", onError);
  win.addEventListener("unhandledrejection", onRejection);
  win.addEventListener("pagehide", sendOnHide);
  win.document.addEventListener("visibilitychange", onVisibility);

  return () => {
    win.removeEventListener("error", onError);
    win.removeEventListener("unhandledrejection", onRejection);
    win.removeEventListener("pagehide", sendOnHide);
    win.document.removeEventListener("visibilitychange", onVisibility);
  };
}

function printable(error: unknown): string {
  if (error instanceof Error && typeof error.stack === "string") {
    return error.stack;
  }

  return `Uncaught ${safeString(error)}`;
}

export function installNodeHooks(client: Client, proc: NodeProcess): () => void {
  // Adding a listener turns off Node's own crash. When ours is the only one,
  // crash the way Node would (print, exit 1) once the event is sent.
  const fatal = (event: string) => (error: unknown) => {
    try {
      client.captureException(error);

      if (proc.listenerCount(event) > 1) {
        void client.flush();

        return;
      }

      let exited = false;
      const exit = () => {
        if (exited) {
          return;
        }

        exited = true;
        clearTimeout(timer);
        proc.stderr.write(`${printable(error)}\n`);
        proc.exit(1);
      };
      const timer = setTimeout(exit, EXIT_FLUSH_MS);
      void client.flush().then(exit);
    } catch {
      proc.exit(1);
    }
  };
  const onException = fatal("uncaughtException");
  const onRejection = fatal("unhandledRejection");
  const onBeforeExit = () => {
    void client.flush();
  };

  proc.on("uncaughtException", onException);
  proc.on("unhandledRejection", onRejection);
  proc.on("beforeExit", onBeforeExit);

  return () => {
    proc.off("uncaughtException", onException);
    proc.off("unhandledRejection", onRejection);
    proc.off("beforeExit", onBeforeExit);
  };
}

export function installConsoleCapture(client: Client, con: Console): () => void {
  const original = { error: con.error, warn: con.warn };
  let capturing = false;

  const wrap = (method: "error" | "warn", level: "error" | "warning") =>
    function (this: unknown, ...args: unknown[]) {
      original[method].apply(con, args);

      // A console call made while capturing must not capture again.
      if (capturing) {
        return;
      }

      capturing = true;

      try {
        if (args[0] instanceof Error) {
          client.captureException(args[0], { level });
        } else {
          client.captureMessage(args.map(safeString).join(" "), level);
        }
      } finally {
        capturing = false;
      }
    };

  con.error = wrap("error", "error");
  con.warn = wrap("warn", "warning");

  return () => {
    con.error = original.error;
    con.warn = original.warn;
  };
}

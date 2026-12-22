import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const origin = "https://errors.risanb.com";
const run = promisify(execFile);

export async function accessToken() {
  const { stdout } = await run("cloudflared", ["access", "token", "--app", origin], {
    timeout: 10000,
    maxBuffer: 16384,
  });

  return stdout.trim();
}

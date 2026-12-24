import { version } from "../../client/package.json";

export const LATEST_CLIENT: string = version;

// 1.2.3 is 1002003, so that SQL can compare versions.
function toNumber(text: string): number | null {
  const [, major, minor, patch] = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text) ?? [];

  return major === undefined ? null : Number(major) * 1_000_000 + Number(minor) * 1000 + Number(patch);
}

const LATEST = toNumber(LATEST_CLIENT)!;

// From the `sdk` of a batch. Anyone can send one, so a version that does not
// exist yet does not count: it would hide that the app has an old client.
export function clientNumber(sdk: unknown): number | null {
  const number = typeof sdk === "string" && sdk.startsWith("ooops-js/") ? toNumber(sdk.slice("ooops-js/".length)) : null;

  return number !== null && number <= LATEST ? number : null;
}

export function clientView(number: unknown): { client: string | null; client_outdated: boolean } {
  if (typeof number !== "number") {
    return { client: null, client_outdated: false };
  }

  return {
    client: `${Math.floor(number / 1_000_000)}.${Math.floor(number / 1000) % 1000}.${number % 1000}`,
    client_outdated: number < LATEST,
  };
}

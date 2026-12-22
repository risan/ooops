import { pathToFileURL } from "node:url";
import { accessToken } from "./access.mjs";
import { USAGE, origin, sendMaps, uploadMaps } from "./upload-maps.mjs";

export { uploadMaps };

// Publishes with the owner's login.
export async function publish(project, release, directory, prefix = "/", token = accessToken, request = fetch, retryDelay) {
  if (!/^[1-9]\d{0,14}$/.test(project)) {
    throw new Error(USAGE);
  }

  return sendMaps(release, directory, prefix, async () => {
    const jwt = await token().catch(() => "");

    if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jwt)) {
      throw new Error("Sign in with cloudflared access login --quiet " + origin);
    }

    return {
      path: "/api/admin/source-maps",
      headers: { Cookie: "CF_Authorization=" + jwt, Origin: origin },
      fields: { project_id: Number(project) },
    };
  }, request, retryDelay);
}

// Any value of OOOPS_UPLOAD_TOKEN, also an empty or malformed one, rules out
// the owner's login: a build must not fall back to it.
export function publishFromCommand([project, release, directory, prefix], env, token = accessToken, request = fetch, retryDelay) {
  if (env.OOOPS_UPLOAD_TOKEN !== undefined) {
    return uploadMaps(env.OOOPS_UPLOAD_TOKEN, release, directory, prefix, request, retryDelay);
  }

  return publish(project, release, directory, prefix, token, request, retryDelay);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const count = await publishFromCommand(process.argv.slice(2), process.env);
    console.log("Published %d private mapping(s). Exclude .map files from deployment.", count);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

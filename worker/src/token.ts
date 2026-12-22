const PREFIX = "ooops_";
const BEARER = /^Bearer (ooops_[0-9a-f]{64})$/;

export type Uploader = { projectId: number; tokenHash: string };

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function randomHex(byteLength: number): string {
  return toHex(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export function newUploadToken(): string {
  return PREFIX + randomHex(32);
}

export async function hashToken(token: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
}

// Always a fresh query: a rotated or revoked token must stop working at once.
export async function findUploader(request: Request, db: D1Database): Promise<Uploader | null> {
  const token = BEARER.exec(request.headers.get("Authorization") ?? "")?.[1];

  if (!token) {
    return null;
  }

  const tokenHash = await hashToken(token);
  const project = await db.prepare("SELECT id FROM projects WHERE upload_token_hash = ?").bind(tokenHash).first<{ id: number }>();

  return project && { projectId: project.id, tokenHash };
}

// The settings of one Ooops! installation. To run your own, replace every value
// here with yours; no other file needs a change. None of them is a secret.
// These are separate exports so that each bundle holds only what it uses.

// `npx cf accounts list` shows it. A deploy or a migration uses only this one.
export const accountId = "173fc2c75513f9dd23fed5f1a2901cb7";

// The address of your dashboard, on a domain that is in this account.
export const hostname = "errors.risanb.com";

export const workerName = "snag";

// The result of `npx cf d1 create --name <databaseName>`.
export const databaseName = "snag";
export const databaseId = "83d41b0a-81df-4dc3-9a48-f4e0ab11f88f";

// Cloudflare Access: your team domain, and the audience (AUD) tag of the
// application that protects the hostname.
export const accessTeam = "risan.cloudflareaccess.com";
export const accessAud = "562c3c0ca44d1e06cbe695c3a456665b0c76fdee8ffe61b749c079cb402a1f7f";

// Optional: the AUD of the Access application for /mcp. "" leaves MCP off.
export const mcpAud = "a33b1a6f6f86c927060af11bfd65332e2ad55735f693dee7b0ae9aa52efa25b5";

// Optional: the sender of alert emails. "" leaves alerts off.
export const alertFrom = "alerts@errors.risanb.com";

// The time zone of the dates in alert emails.
export const timeZone = "Asia/Jakarta";

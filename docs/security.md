# Security

- **Public keys are public.** They ship in your app's JavaScript. Anyone who
  has one can send events to that project; the per-project caps and the
  account budget bound the damage, and you can rotate a key from the
  dashboard (the old key stops working within a minute). The key can also report a
  [scheduled job](jobs.md), so somebody could hide that a job stopped, or cause a false alarm.
- **Event text is untrusted.** The dashboard never inserts it as HTML (only
  Vue text interpolation and DOM properties), and a strict `Content-Security-Policy`
  (`script-src 'self'`, no inline script or style) is set through
  `dashboard/static/_headers`.
- **Cloudflare Access protects the whole hostname.** Only the exact health,
  ingest and map upload paths have public overrides, including `OPTIONS`.
  Trailing-slash and child paths remain protected. The owner
  signs in using an email One-time PIN; the Access policy allows only that
  explicit email.
- **Keep the Worker's other addresses off.** Access protects only your own
  hostname. The `domains` setting in `worker/cloudflare.config.ts` turns off the
  `workers.dev` address and the preview URLs. After you change the hostname,
  check in the Cloudflare dashboard, under the Worker's domains, that both are
  still off.
- **The Worker also verifies identity.** It validates
  `Cf-Access-Jwt-Assertion` with `jose`, RS256 only, the pinned
  `https://your-team.cloudflareaccess.com` issuer and that team's JWKS, the
  protected app's AUD, token lifetime, and a human email identity with
  `type=app`. Merely forwarding an email header or a service token cannot
  grant admin access. Missing or invalid Access configuration fails closed.
- **An upload token can only add source maps to one project.** It is a random
  256-bit value in the `Authorization` header, stored as a SHA-256 and checked
  against the database on each upload. The endpoint has no CORS headers. Keep
  the token in a secret of the production build.
- Admin writes require the site's own `Origin`. Authentication and Origin
  checks apply before admin data is read or changed.
- **Password auth is local only.** It requires explicit `AUTH_MODE=password`
  and a loopback hostname (`localhost`, `127.0.0.1`, or `::1`). Its
  `ADMIN_PASSWORD` must have at least 16 characters. Local sessions use an
  HMAC-signed `HttpOnly; Secure; SameSite=Strict` cookie; changing the
  password ends local sessions. Access mode does not use this cookie or
  expose the legacy password login/logout endpoints.

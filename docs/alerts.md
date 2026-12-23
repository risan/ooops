# Email alerts

Ooops! emails you about new issues and about resolved issues that come back,
except `info` ones. The Worker checks every 5 minutes and sends at most one
email per 30 minutes, so the first alert usually takes up to 5 minutes and the
next up to 30. Near the end of the daily write budget it can take until 00:00 UTC. An email covers up to 200 issues and lists the 20 seen last; more than
200 continue in the next one. Issues you resolve, ignore or delete first are
left out. Bot traffic is included and marked. An email writes 2 rows, plus up
to 2 per issue.

Cloudflare sends mail to verified addresses in the account for free. To turn
alerts on:

1. **Who gets the email.** In Email Routing, add your own address, for example
   `you@example.com`, as a destination address and verify it.
2. **Who it comes from.** In Email Sending, onboard the domain of the sender, for
   example `errors.example.com`. Set `alertFrom` in `instance.mjs` to an address
   on it, such as `alerts@errors.example.com`, and run `npm run go-live`.
3. **Turn it on.** In the Cloudflare dashboard, open your Worker, **Settings**,
   **Variables and Secrets**. Add the secret `ALERT_EMAIL` with the address of
   step 1. Remove the secret to turn alerts off.
4. **Check it.** Send a new error from your app. The email comes with the next
   check, or up to 30 minutes later when another alert was just sent.

Without the secret, issues still wait for an alert. The first emails after you
turn alerts on cover all of them. To start clean, run
`UPDATE issues SET alert = NULL WHERE alert IS NOT NULL` first.

A failed send is tried again after 30 minutes. When the daily write budget is
used up, waiting alerts go out after 00:00 UTC. Captured text can come from
anyone with the public key, so it is escaped, and dots and colons inside words
are broken up to keep mail clients from making links: with an invisible space
in the HTML part and with brackets in the text part. The email loads no images.
Its layout is in `worker/src/alert-mail.ts` and its time zone in
`instance.mjs`.


## Resolved issues and old tabs

A tab that was open before you resolved an issue still runs the old code. Its
events add to the count, but do not reopen the issue or send an alert. An event
from a page opened after the resolve reopens it. The client sends how long it
has been running, so this needs no release, and a wrong device clock does not
matter. Only a clock that jumps forward while a page is open can make that page
look old; the next page that hits the error reopens the issue. Server processes work the same way, by their start time.

**Resolve an issue after its fix is live.** A page opened between the resolve
and the deploy gets the old code and reopens the issue. Clients built before
this feature send no age, so their events always reopen.

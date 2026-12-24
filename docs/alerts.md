# Email alerts

Ooops! emails you about new issues, about resolved issues that come back, about
[ignored issues](#ignored-issues) whose limit is reached and about open issues
that [suddenly grow](#growing-issues), except `info` ones. The Worker checks every 5 minutes and sends at most one
email per 30 minutes, so the first alert usually takes up to 5 minutes and the
next up to 30. Near the end of the daily write budget it can take until 00:00 UTC. An email covers up to 200 issues and lists the 20 seen last; more than
200 continue in the next one. Issues you resolve, ignore or delete first are
left out. Bot traffic is included and marked. An email writes 2 rows, plus up
to 2 per issue.

You can also get an email when a [scheduled job](jobs.md) does not run.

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


## Which environments send emails

By default all of them do. To get no emails from staging, open the project in the
dashboard and enter for example `production` under **Environments that send
emails**. The names must be the same as the `environment` of the client, and cannot
contain a comma. A change can take a minute, and holds for events after it: an email
that already waits is still sent.

- An issue that was only seen elsewhere sends no email, and is in the list as usual.
  Its first event in a chosen environment sends one. The same goes for an issue
  that came back elsewhere.
- Events without an environment always send emails.
- [Growth](#growing-issues) counts the events of all environments, but only an event
  from a chosen one can send the email.

The email names the environments an issue was seen in.

## When Ooops! itself is in trouble

A tracker that records nothing looks like an app without errors. So you also get
an email when:

- 80% of the daily [write budget](limits.md) is used, and when all of it is. At 80%
  Ooops! stops storing details, at 100% it stops recording.
- the storage is full, which stops new issues.
- a project has used 90% of its daily items.
- a project lost new errors, for example because it reached its limit of new or of
  stored issues. The email names the limit that is reached when it is written.

Each of these comes once per UTC day, for each project. The Worker checks every 5
minutes, also when the budget is used up, and tries a failed send again after 30
minutes. After 00:00 UTC it also reports what was lost in the last minutes of the day
before. An email writes 3 rows, and a check without news writes none.

When Cloudflare itself refuses the database, because the daily D1 limit of the
account is used up, Ooops! cannot remember what it sent. It then sends an email at
07:55, 15:55 and 23:55 UTC while that lasts.

## Growing issues

An open issue grows when it has at least 100 events today, and at least 5 times
as many as on its busiest day of the 7 days before. Days are UTC days, and today
counts as it is so far. The Worker checks this when events arrive, so the alert
comes as soon as an issue reaches the number.

- An issue gets at most one such alert a day. When it stays at the new level, the
  next days bring no alert, because the busy day is now part of the comparison.
- In the first 24 hours after an issue is new, came back or stopped being ignored there is no such
  alert, because you just got one.
- Ignored issues get none.
- When the daily write budget is over 80% used, daily counts are not stored, so
  the check waits until 00:00 UTC. The next days can then compare with a number
  that is too low. The same happens when `RETENTION_DAYS` is below 8.

The numbers count events, not people: one open tab with a loop can make an issue
grow. The dashboard marks these issues as **Growing** for 24 hours. The limits are
constants in `worker/src/ingest.ts`.

## Ignored issues

You can ignore an issue forever, for some days or for a number of events. With a
limit it opens again by itself and you get an email:

- **Days:** with the first event after that time. An issue that stays silent
  stays ignored, and sends no email.
- **Events:** with the event that reaches the number. Repeated events of one
  error count one by one, also when the client sends them together.

With both limits, which only the API and MCP can set, the first one reached counts.
[Cleanup](limits.md) keeps an issue while it is ignored for some days. Every other issue without
events for 90 days is deleted, also an ignored one, and its next event is a new issue.

When Ooops! stores only counts, the opening event has no sample. The next event
with one adds it as soon as samples are stored again.

Resolving, reopening or ignoring again replaces the limit. An `info` issue opens
again without an email.

## Resolved issues and old tabs

A tab that was open before you resolved an issue still runs the old code. Its
events add to the count, but do not reopen the issue or send an alert. An event
from a page opened after the resolve reopens it. The client sends how long it
has been running, so this needs no release, and a wrong device clock does not
matter. Only a clock that jumps forward while a page is open can make that page
look old; the next page that hits the error reopens the issue. Server processes work the same way, by their start time.

**Resolve an issue after its fix is live**, or a page opened between the resolve
and the deploy gets the old code and reopens the issue. Clients built before
this feature send no age, so their events always reopen.

## Resolved in the next release

Use **Resolve in next release** when the fix is not live yet. Ooops! then remembers the
releases that the project has at that moment, and their events never reopen the issue. An event
from any other release does, also from a page that was already open. The issue says after which release it counts as fixed.

- The app must send a `release` that changes with each deploy. In a project without one
  the choice is not possible. An event without a release follows the rule of a normal resolve.
- Ooops! remembers the 100 newest releases that sent an error. An error from an older one reopens the issue.
- Ooops! knows a release from its [source maps](../SOURCEMAPS.md) or from an error. Without uploaded maps
  it does not know a live release that had no error yet, so the first error from
  that release reopens the issue.
- Maps uploaded in the last 10 minutes do not count, because that deploy may hold your fix.

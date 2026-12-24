# Scheduled jobs

A job that never starts causes no error, so an error tracker does not see it. Ooops! can
watch for that: your job reports each run that ended well, and you get an email when the next
report is late.

This needs client 0.7.0. In a Cloudflare Worker, with the [client for Workers](client.md#cloudflare-workers):

```js
export default errors.watch({
  async scheduled(event, env, context) {
    await sendDigest(env);
    // Last, so that it only happens after a good run. The job runs every 24 hours.
    errors.checkIn("daily digest", 24 * 60, context);
  },
});
```

In Node.js, after `init`:

```js
import { checkIn } from "./vendor/ooops/index.js";

await checkIn("nightly import", 24 * 60);
```

The number is the time between two runs in minutes, from 5 to 44,640 (31 days). Use the longest
pause: a job that runs on workdays only needs 3 days.

There is nothing to set up in the dashboard. The first report starts the watch, so a job that
never ran once is not known. **Projects** lists the jobs with their last good run.

## When you get an email

- The next report is late after a tenth of the time between two runs, but after 10 minutes at
  least and after an hour at most. So a daily job is late after 25 hours.
- You get one email for each job, and no other until it has reported again. It needs
  [email alerts](alerts.md), and comes with one of the next checks, which run every 5 minutes. A failed send is
  tried again after 30 minutes. When the tracker stops right after a send, the email can come twice.
- When the job reports before the email is out, there is no email: the job runs again.
- A job that throws reports no good run. The email about its error is a separate one, with
  [its own rules](alerts.md).
- When a job has a new name, or is gone from your code, delete the old one in the dashboard.
  Else you get one email about it.

## What to know

- Only [environments that send emails](alerts.md#which-environments-send-emails) are watched.
  A report from another one is not stored, so staging cannot hide that the live job stopped.
- A project has at most 20 jobs. A report of one more is refused.
- A report counts as one of the daily items of the project, and writes 2 rows.
- When a [daily limit](limits.md) is reached, Ooops! refuses reports too. So it sends no email about
  late jobs on that day and the next one: they may have run. A job with days between
  its runs can still cause a false alarm after that, and so can another app that uses up the daily
  limit of your Cloudflare account.
- The client tries to report up to three times. When the tracker cannot be reached for longer, the job looks late.
- Everyone who has the public key can send a report, as with errors. So for a job where
  somebody would gain from hiding a stop, use a project whose key is on no website.

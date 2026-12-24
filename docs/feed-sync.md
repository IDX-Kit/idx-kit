# Operate a listing feed

## Before you start

- Get a Property endpoint that matches the [feed format](#check-the-feed-format)
  and an MLS-issued bearer token. A username and password alone are insufficient.
  See [how to replace an expired token](#replace-the-feed-token).
- Have a direct PostgreSQL connection for an owner that can create roles, the
  freshness window approved in your MLS agreement, and the approved display notices.
  CI tests PostgreSQL 18.
- Install the repository's pinned Node version and run `npm ci` from the repository
  root. Choose one host for sync per feed. Use a [server timer](#run-on-your-own-server)
  or the [Cloudflare sync Worker](#keep-a-feed-current-on-workers).

## Check the feed format

Use HTTPS. HTTP on loopback is for local synthetic feeds only. A deployed sync
Worker needs an HTTPS endpoint reachable from the public internet.

Compare your feed with this synthetic Property response. Translate feeds with a
different shape before using them.

```json
{
  "value": [
    {
      "ListingKey": "listing_example",
      "ModificationTimestamp": "2026-11-01T12:00:00.000001Z",
      "StandardStatus": "Active",
      "ListPrice": "425000.00",
      "BedroomsTotal": null,
      "Address": {
        "line1": "12 Example Lane",
        "city": "Example City",
        "region": "EX",
        "postalCode": "00000",
        "country": "US"
      },
      "InternetAddressDisplayYN": true,
      "InternetEntireListingDisplayYN": true,
      "Images": [{ "url": "/photos/example.jpg", "alt": "Front of house" }]
    }
  ],
  "@odata.nextLink": "?cursor=example_next"
}
```

Include every listing field shown except `Images` on displayable records. Send
`ListPrice`, `BedroomsTotal` and `Address` even when their values are `null`.

| Field | Rules beyond the example |
| --- | --- |
| `ListingKey` | Stable, nonempty string without NUL or unpaired surrogates. New keys allow up to 1,024 UTF-8 bytes and up to 2,048 bytes combined with the feed ID. |
| `ModificationTimestamp` | ISO date and time with seconds and either `Z` or an offset such as `-05:00`. The engine converts to UTC, requires a UTC year from 0001 to 9999, and keeps the first six fractional digits. Each change to a listing must have a timestamp at least one microsecond later. Polls and scans apply revisions up to five minutes ahead of the sync clock immediately. |
| `StandardStatus` | Active, Active Under Contract, Coming Soon, or Pending, ignoring case and surrounding spaces. Any other value or a missing status withdraws the listing. |
| `ListPrice` | A nonnegative decimal string in USD with up to 64 whole digits without leading zeros and up to 32 fractional digits. |
| `BedroomsTotal` | A nonnegative safe integer when known. |
| `Address` | All five fields are strings. `country` uses two uppercase letters. Each other field allows up to 1,024 UTF-8 bytes. |
| Display flags | JSON booleans. A `false` address flag hides address and photos. A `false` listing flag withdraws the listing. |
| `Images` | The engine checks the first 128 entries and skips invalid ones. Use HTTPS URLs without credentials or root-relative paths, up to 2,048 characters. Missing, null or blank `alt` becomes `Property photo`. Other alt text allows up to 1,024 UTF-8 bytes. |

Verify that each listing's timestamps increase before showing licensed listings.
Conflicting versions with one timestamp are outside the feed contract. When sync
reads both, it applies the stricter display rules. Missing or invalid required
facts cause rejection and can hide a stored listing.
Check [rejection counts in `sync -- status`](#run-and-check-the-feed).

Omit `@odata.nextLink` or set it to `null` on the last page. Links can be relative
or absolute. The connector refuses redirects. A poll starting with a saved
mark requests `$filter=ModificationTimestamp ge <mark>`. If the feed address
already has a filter, the poll puts it in parentheses and joins both conditions
with `and`. The poll follows the feed's continuation links as returned.
After decoding, any query parameter name containing `filter`, in any case,
must be exactly `$filter`. Use it at most once.
The address must request the whole list for the feed. Remove `$top`, `top`,
`$skip`, and `skip` from the address.

Set `pageSize` to an integer from 1 to 200 to request `Prefer: odata.maxpagesize=N`
for polls and scans. The feed can ignore this preference and chooses the size
when it receives none.

| Page outcome | Cause and fix |
| --- | --- |
| `invalid_link` | The connector refused a continuation link. Keep continuations on the Property URL's origin and at or below its path. Even there, use URLs without credentials or fragments and paths without `%2f`, `%5c` or `%25`. |
| `invalid_page` | A response has more than 200 records, invalid JSON or page structure, or a continuation back to the same page. Reduce the record count or correct the response. |
| `page_too_large` | The response exceeds 8 MiB. Request smaller pages or ask the provider to reduce the response size. |

## Plan the first load

The sync Worker requires **Workers Paid** at every feed size. The smallest
hosted runs typically exceeded the Free allowance.
[Hosted measurements](#measured-processor-time-on-workers)

The schedule can run the first full scan for each feed. Each saved page
is available to licensed sites as soon as it is saved. To show the whole
list from the start, [authorize the site](#authorize-a-site) after the
first clean scan finishes.

## Set up the database

Save the feed settings in a protected YAML file. Set the feed ID, the
[Property endpoint](#check-the-feed-format), the `synthetic` flag and the approved notices.
An invalid `propertyUrl` is refused as invalid sync settings before any
page is fetched: Node sync exits `1`, and the sync Worker's Workflow fails.

```yaml
feedId: feed_example
propertyUrl: https://listings.example.test/reso/Property
synthetic: true
disclosures:
  approvedFeedBlocks:
    - id: example_feed
      text: Invented listing feed
      placement: pageFooter
      prominence: normal
  approvedListingBlocks:
    - id: example_listing
      text: Invented listing attribution
      placement: adjacent
      prominence: normal
```

List the approved blocks in display order. For page notices, use the same
block shape in `disclosures.approvedPageBlocks`. If the file still uses
`requiredListingBlockIds` or `requiredPageBlockIds`, keep only the selected
blocks in the approved arrays and remove both ID lists.

Create a PostgreSQL database owned by a login that can create roles. In that
database, run this as the `public` schema owner to keep restricted logins from
creating objects in that schema.

```sql
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
```

Set `DATABASE_URL` to the database owner's direct connection string and
`IDX_SYNC_FEED_FILE` to the YAML file above. Set `IDX_SYNC_FRESHNESS_SECONDS`
to the positive whole number of seconds approved for the feed in your MLS
agreement. Run setup once per feed with its own settings and window.

```sh
npm run setup
```

Setup runs migrations, applies writer grants, and approves the feed's address
and query parameters. Use the same address on every host, including the order
and encoding of query parameters. Setup saves approved notices for a new feed.
First approval or an address change clears unfinished scans, unfinished polls
and the poll mark. Repeating setup with the same address preserves progress
and the mark. Setup keeps the deadline, provider waits, notices and listings.
A changed window takes effect at the next [freshness renewal](#run-and-check-the-feed).

To change the address, pause the schedules, let the runs finish, and update
the feed settings on each host that will run sync. Run setup and a full scan
for each changed feed, then check its `expiresAt` before restarting sync.
Disable automatic setup on the old host when moving sync. An old build that
still runs setup with the previous address will approve that address again.

Setup creates logins without passwords, so they need a password to connect
when PostgreSQL requires password authentication, and `trust` authentication
allows any login role to connect without one.
For new logins, connect as the owner in `psql` and set the passwords
interactively. The client hashes the passwords before sending them to PostgreSQL.

```text
\password idx_runtime
\password idx_listing_writer
```

Use a feed of your own for real sync. After sync has been applied to the demo
feed, reseeding leaves synced notices on any listings it skips.

If the database predates migration `018_guard_feed_sync_upgrade.sql` and has
already run a poll or scan, setup stops with a message to create a new database
and load the feed again. Empty databases and databases with only seeded demo
listings can upgrade in place. Databases that already applied that migration
can upgrade in place and keep their listings and active waits.

1. Stop scheduled and manual Node sync. From the version already installed,
   deploy only the [Worker schedule change](#monitor-and-pause-sync), if used.
   Wait for the schedule removal to take effect.
2. Let all running polls, scans, Workflows and retries finish.
3. Install the new version and its dependencies on the Node host with
   schedules paused.
4. From the new version, run setup separately for every feed, even when its
   address is unchanged. If the upgrade applies migration
   `019_freshness_from_clean_scan.sql`, it ends the current window for every
   feed that has already synced.
5. Update each [scheduled service](#run-on-your-own-server) to run `scheduled`
   and remove any old flags. Check each service's
   feed file against the approved display notices before starting it.
   On Ubuntu, reload the service configuration with `systemctl daemon-reload`.
   If you use a sync Worker, deploy its new version with its schedule paused.
6. From the new version, run a scan by hand for each feed and check its
   `expiresAt`. Start only the chosen schedule for each feed.

## Authorize a site

With `DATABASE_URL` still set to the owner's connection, name the site and feed
it can display. Add `--new-site` when deliberately creating a site, and keep
using the site's existing key if it already has one. For a new key, choose the
scopes it needs and a protected path where the file does not already exist.
To serve listings on Node, follow [Run on your own server](#run-on-your-own-server).
For Cloudflare, follow [Serve the engine API on Workers](#serve-the-engine-api-on-workers).

```sh
npm run demo:key -- authorize site_example feed_example --new-site
npm run demo:key -- create site_example listings:read /path/to/private/site.secret
```

### Replace or revoke a site key

Use the owner's connection in `DATABASE_URL`.

1. Create a new key for the same site with the same
   [scopes](api-rules.md#secret-keys-and-scopes) as the old key. The command
   prints the new key's ID and writes the secret once to a file with mode
   `0600`. Store the file outside the repository.

   ```sh
   npm run demo:key -- create site_example listings:read /path/to/private/replacement.secret
   ```

   If the old key had a custom [listing request limit](api-rules.md#listing-request-limit),
   set it again using the new key's ID.
2. Put the new secret in the website's server configuration and deploy the site.
3. Confirm the deployment is using the new key and the site's listings load.
4. Revoke the old key. Use the ID printed when it was created.

   ```sh
   npm run demo:key -- revoke OLD_KEY_ID
   ```

Both keys work until you revoke the old one. An exposed key keeps working until
it is revoked. Revoke it first if stopping access matters more than a short gap
while you deploy the replacement.

## Set the environment

- `LISTING_WRITER_DATABASE_URL` is the direct PostgreSQL connection string for `idx_listing_writer`.
- `IDX_SYNC_FEED_FILE` points to the [feed YAML](#set-up-the-database).
- `IDX_SYNC_FEED_TOKEN` is required for `scheduled`, `incremental` and `scan`. Set the token
  alone in protected configuration. Both runtimes add the `Bearer` prefix.

### Replace the feed token

When a token refusal [clears a saved poll link](#recover-an-interrupted-run),
the next poll starts at the feed's own address. If the token is refused there,
sync saves a stop. A refused scan link leaves the poll's saved link intact.
The poll's `lastOutcome.httpStatus` in `sync -- status` shows the provider's answer.
On Node, replace `IDX_SYNC_FEED_TOKEN` in the sync environment or service's
environment file before the next invocation. On Cloudflare, update the runtime
secret on the **sync** Worker under **Settings → Variables and Secrets** and
deploy the change. If you use a secrets file for deploys, update that copy too.
On Node, run `npm run --silent sync -- incremental` with the new token.
On Workers, [start a fresh instance with `resume`](#monitor-and-pause-sync).
If the run scans first, let it finish and watch for the next poll.
Run another poll if it reaches its page limit or reports
`continuation_rejected`. Confirm one poll reports `complete` before resuming
normal operation.

## Run and check the feed

A new feed starts with a past sync deadline. The schedule can run the first
load, or you can run `npm run --silent sync -- scan` by hand. Use
`npm run --silent sync -- incremental` to apply changes by hand between scans.
Polls leave the freshness deadline unchanged.

Keep the feed refreshed at least as often as your MLS agreement requires.
Previously imported listings remain available during interruptions while they
are still permitted for display.

`npm run --silent sync -- scheduled` continues an unfinished scan, starts a
scan when due, or polls from a saved mark. A fresh scan is due halfway through
the window or when there is no mark. After a finished, nonempty scan that
failed to prove the list current, the next scan waits until an eighth of the
window has passed since that attempt started. Without a saved mark, a run
in that interval reports `not_due`. An empty scan or a rejected continuation
is tried again on the next run. A saved wait pauses both kinds of read.
A saved poll stop holds polls. Due scans continue to run.
`position_changed` means another run updated the feed's saved progress first
or setup changed the feed address during the run. Let the next scheduled run
decide what to do.

A poll with a saved mark can miss a withdrawal without a timestamp. With no
saved mark, a poll reads the whole feed. A clean scan supplies a missing mark
from ten minutes before it began and replaces any unfinished poll that had no mark.
An undated record prevents a poll from saving a mark, so each poll reads the
whole feed until the record is corrected. A poll with unreadable keys or
untrustworthy revisions reports `unplaceable_records`, applies safe changes,
and keeps its previous mark.
A corrected key can be replayed at its original modification time.

Once a change with a usable timestamp has been in the feed for five minutes,
the next poll that starts can apply it. Older copies cannot undo an applied
change, and a newer change can take another poll or scan. A home dropped without
notice disappears when a clean scan confirms it is missing.

A clean scan reaches the last page, accepts at least one record across all its
saved pages, and finds no unreadable key or untrustworthy revision. It sets
`refreshedAt` to the scan's start on the database clock and `expiresAt` to that
time plus the window. A resumed scan keeps its start. A scan that starts over
gets a new one. A scan can finish after its window has already passed.

A completed poll can advance the saved position using a valid key and timestamp
even when it rejects the listing facts. Give the correction a newer modification
time, and run a full scan if that time is older than the saved position.
The poll advances only as far as its newest valid revision and never
beyond ten minutes before it started. That gives five minutes for clock
differences and five for late records. It remembers that start across
interruptions so the next poll can see changes made while it was running.
Polls and scans support copies up to five minutes old, measured from when the
copy was current in the feed to when sync saves it, including reading and waiting.
A withdrawal or display restriction with an unreadable revision or one more
than five minutes ahead puts the home on hold and deletes its stored facts.
Sync keeps the home's identity and steps its saved revision back one microsecond
if it deleted facts. The previous version can return, and a trusted withdrawal
keeps its revision. Trusted records can update held facts, which remain hidden
from search, listing pages and inquiry emails. The engine still saves inquiries
about held listings.

A full scan can lift a hold on a home it saw when the scan finishes without
unplaceable records and began more than five minutes after the hold was last
set or renewed. The home then follows its latest trusted display restrictions.
A hold renewed during the scan stays in place.
After upgrading from a version that could not read offset timestamps, run a full
scan to lift eligible holds and apply the listings' current display restrictions.
Setup records the notices for a new feed. A feed without saved notices
records them on its first poll or scan.
Polls and scheduled scans use those applied disclosures, even if the file has changed
or a poll was already running when a scan applied new ones.

`npm run --silent sync -- scan` repairs missed edits across the feed. Only this
hand-run command replaces saved notices when its first step commits,
even during provider waits or failures. To update notices, pause new scans and
let running scans finish. Edit the approved disclosure blocks in every copy
of the scan configuration at `$IDX_SYNC_FEED_FILE`. Run one scan with the
updated settings, then resume scheduled scans. Upgraded polls can continue
while notices are updated.
A scan applies explicit withdrawals. A clean scan holds all missing homes in
the same transaction that renews freshness. A poll that returns a visible home
during the scan protects it for that scan, even if the poll changes nothing.
A short list that reads cleanly can take homes down until a later scan sees
them again and the hold can lift.
A scan can reach the last page and exit `4` with
`unreadable_keys` or `empty_scan`. Untrustworthy revisions are reported as
`unplaceable_records` with exit `3`. Unreadable keys and untrustworthy
revisions prevent removal by absence and renewal. Ask the feed provider to
correct those records. For `empty_scan`, check the Property URL and confirm
the expected records.

```json
{"feedId":"feed_example","code":"complete","nextStep":{"kind":"none"},"pagesRead":3,"recordsSeen":24,"listingsRemoved":0,"counts":{"accepted":23,"rejected":1,"rejectedByCode":{"invalid_change":1}}}
```

The `counts` cover all saved pages in the traversal, including pages from
earlier calls. Accepted records include trusted withdrawals and records already
up to date. Each rejected record contributes to one code.

| Code | Meaning |
| --- | --- |
| `invalid_key` | The listing key is missing, unreadable, or too large. |
| `invalid_change` | The listing facts failed validation. |
| `invalid_revision` | The revision is missing or fails timestamp validation. |
| `future_revision` | The revision is more than five minutes ahead of the sync clock. |

Start with the reported codes. For `invalid_key`, `invalid_change`, or
`invalid_revision`, check the [feed format](#check-the-feed-format). For
`future_revision`, check both clocks.

`listingsRemoved` counts homes whose facts the scan deleted because they were
missing.

`npm run --silent sync -- status` reads saved state without calling the feed.
Before the first run, the dates reflect initial provisioning. Missing marks,
scan numbers, counts, and outcomes are `null`. A scan number is a decimal string.
Check `expiresAt` against the database clock and `lastOutcome` for the latest
saved incremental result. The `stopped` flag says whether the stop still applies.
The `waitUntil` field shows the active wait's end, if any. See `lastRun.counts.rejected`
and `rejectedByCode` for refusals in the latest finished poll or scan. An
interrupted traversal leaves those counts in place until a traversal finishes.
`scanStartedAt` and `recordsSeen` show the start and saved progress of an unfinished
scan. `nextScanAt` shows when a new scan is due, and `lastScanClean` says whether the
last finished scan proved the list current. Scheduled results include those same
fields under `status`, alongside `expiresAt`, `stopped` and `waitUntil`.

```json
{"feedId":"feed_example","refreshedAt":"2026-11-03T15:00:00+00:00","expiresAt":"2026-11-03T16:00:00+00:00","completedMark":"2026-11-03T14:59:00.000001Z","incrementalInProgress":false,"stopped":false,"waitUntil":null,"scanNumber":"1","scanInProgress":false,"scanStartedAt":null,"nextScanAt":"2026-11-03T15:30:00+00:00","lastScanClean":true,"recordsSeen":24,"unreadableRecords":0,"lastOutcome":{"code":"complete","httpStatus":null,"nextStep":null,"retrySeconds":null,"savedAt":"2026-11-03T15:00:00+00:00"},"lastRun":{"kind":"scan","finishedAt":"2026-11-03T15:10:00+00:00","counts":{"accepted":23,"rejected":1,"rejectedByCode":{"invalid_change":1}}}}
```

| Exit | Meaning |
| --- | --- |
| `0` | A poll or scan completed, status was read, or a scheduled scan was deferred with `not_due`. |
| `1` | Check the settings, database connection, or feed setup. `wait_save_failed` means the provider's wait could not be saved. |
| `2` | Correct the command or flags. |
| `3` | Try again later. A `waiting` result pauses before a page still to be requested. |
| `4` | Check the result and address the cause before running again. |

`address_changed` means the run's feed address differs from the one approved
in setup, or setup has yet to approve one. Sync checks the address before the
first request on Node and before each Worker step. After an address change,
a request that has already passed its check can finish, and its page cannot
save listings or progress. Follow the address change steps above if the new
address is intentional.

Usage and settings errors print a diagnostic to standard error. Once the
settings are valid, the command prints a JSON result even if it cannot connect
to the database or find the feed.
When `outcomeSaved` is `false`, `status` still shows the previous
`lastOutcome`. A provider's wait is saved separately. The final checkpoint and counts of
a completed traversal are saved together.

A run result reports the stop and wait in `holds` after its last write.
`holds.wait` gives the deadline and remaining seconds for an active wait.
`holds.known: false` means the run could not determine which holds are
currently saved, including when the database connection fails. When
`holds.check` is `status`, run `npm run --silent sync -- status` to see
the current holds.

### Recover an interrupted run

Each scheduled run makes one attempt per page and reads up to 1,000 pages. After an
interruption or `page_limit`, run the same command again to resume after the last
saved page. When the provider refuses a saved link with a 4xx response other
than 408 or 429, sync clears the link and reports `continuation_rejected`.
Polls and scans keep their own saved links, so a refusal restarts only that read.
The next run starts at the feed's own address, using the last completed mark
for a poll or starting a new scan. Redirects, provider waits and temporary
failures keep the saved link. At the feed's own address, a refusal that
requires action still stops the run and saves a stop for polls.

## Run on your own server

Export `RUNTIME_DATABASE_URL` in your shell using the `idx_runtime` connection
string. Run `npm run demo:engine` to start the API in the foreground at
`127.0.0.1:8787`.
Allow at least twelve database connections for `idx_runtime` per Node process.
Four serve listing and other requests, including address lookups for inquiry
email. Two are reserved for inquiry access checks, saves, and receipt reads.
When a query times out, the engine can open a new connection before PostgreSQL
ends the old one, and this can happen on all six connections at once.
A website hosted elsewhere cannot reach that loopback address directly. Give
its server a private route through a reverse proxy on the engine host, and
keep the site key on the website server.

On Ubuntu, use systemd to keep the API running and invoke sync on a timer.
Use one schedule on one host per feed. To move that schedule or upgrade, pause
both hosts' schedules and let their runs finish. Run setup and a scan by hand,
check `expiresAt`, then start only the chosen schedule. Disable automatic setup
on the old host so it cannot reapprove an old feed address.
Create an unprivileged `idxkit` service account. Use the actual checkout and
pinned Node binary paths in place of those below. Put these units in
`/etc/systemd/system` and keep both environment files root-owned with mode `0600`.
Set `RUNTIME_DATABASE_URL` in `engine.env` to the restricted `idx_runtime`
connection to keep the setup owner's privileges out of the API. Put the
[sync settings](#set-the-environment) in `sync.env` and give the service account
read access to the feed YAML.

`idx-kit-engine.service`

```ini
[Service]
User=idxkit
WorkingDirectory=/opt/idx-kit
EnvironmentFile=/etc/idx-kit/engine.env
ExecStart=/opt/node/bin/node packages/engine/src/runtime/node.ts
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

`idx-kit-sync.service`

```ini
[Service]
Type=oneshot
User=idxkit
WorkingDirectory=/opt/idx-kit
EnvironmentFile=/etc/idx-kit/sync.env
ExecStart=/opt/node/bin/node --no-warnings packages/engine/src/runtime/sync.ts scheduled
```

`idx-kit-sync.timer`

```ini
[Timer]
OnActiveSec=1min
OnUnitInactiveSec=5min

[Install]
WantedBy=timers.target
```

Size the timer from the pages a complete scan actually reads. Divide that count
by the run's page limit and round up to get the number of runs `R`. Let `C` be the
longest interval between actual run starts, including when the timer runs late.
On a server, the timer's gap starts after the previous run finishes. On
Cloudflare, set the trigger gap longer than a run usually takes.

The approved window must be at least `4 × C × (R + 1)`. That gives the timer time
to notice a scan is due, finish an unsuccessful scan and repeat it in full.
For example, 1,500 pages at 1,000 per run take two runs. If the longest
interval between run starts is 20 minutes, the window must be at least four
hours. When a scan needs multiple runs, let the timer resume it from the saved
page.

Continuation links should last at least `C × (R + 2)` because a poll that stops
partway can wait while a due scan takes its turn. In the example above, links
should last at least 80 minutes. If your provider's links expire sooner,
request larger pages (up to 200 records per page) or shorten the timer gap.
See [how to recover from a rejected link](#recover-an-interrupted-run).

Add time for provider waits. A long wait can push the next refresh past the
deadline in your MLS agreement. Listings that are still permitted for display
stay up during the wait.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now idx-kit-engine.service idx-kit-sync.timer
```

With the same writer database and feed file settings, run
`npm run --silent sync -- status` and check `expiresAt` and `lastOutcome`.

## Serve the engine API on Workers

Complete [database setup](#set-up-the-database) and [site authorization](#authorize-a-site).

1. Create a Hyperdrive configuration using the direct PostgreSQL host, port,
   database and TLS settings with the `idx_runtime` login. Disable query caching
   so withdrawals apply on the next request.
   [Disable Hyperdrive caching](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/#disable-caching)
2. Choose a Worker name that is still available. The default is `idx-kit-engine`. Set
   `ENGINE_WORKER_NAME` to choose a different name. If you reuse an existing
   name, confirm the Worker has no routes or custom domains before and after
   the first deploy. In the Cloudflare dashboard, go to **Workers & Pages**,
   select the Worker, and open **Settings → Domains & Routes**.
   [Cloudflare routes](https://developers.cloudflare.com/workers/configuration/routing/routes/#set-up-a-route-in-the-dashboard)

   From the repository root, deploy with the Hyperdrive ID returned by Cloudflare.

   ```sh
   ENGINE_HYPERDRIVE_ID=your_hyperdrive_id npm run engine:deploy
   ```

   The command bundles the API and supplies the ID through a temporary config.
   It adds no public route, `workers.dev` address, or preview URL. Any route
   or custom domain already attached to a Worker of that name stays in place.
   The API uses Smart Placement, which needs traffic from multiple locations
   to optimize where it runs. [Cloudflare placement](https://developers.cloudflare.com/workers/configuration/placement/)
3. Add an HTTP service binding to the website Worker on the same Cloudflare
   account. Use the deployed engine name in `service`.

   ```json
   {
     "services": [{ "binding": "IDX_ENGINE", "service": "idx-kit-engine" }]
   }
   ```

   In the website Worker's **Variables and Secrets** settings, add the key as
   an encrypted runtime secret named `IDX_SECRET_KEY`. Keep it out of build
   variables and browser code. Make the request from server code. The URL
   supplies the API path on a placeholder host, and the binding selects the
   engine Worker.
   [HTTP service bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/http/)

   ```js
   const request = new Request("https://engine.example.invalid/api/v1/listings", {
     headers: { Authorization: `Bearer ${env.IDX_SECRET_KEY}` },
   });
   const response = await env.IDX_ENGINE.fetch(request);
   ```

## Configure inquiry email and spam checks

On Node, put these settings in the engine's environment file. On Cloudflare,
add them as encrypted runtime secrets in the engine Worker's **Variables and
Secrets** settings. Leave them unset to keep the features off.

| Feature | Engine settings |
| --- | --- |
| Inquiry email | Set all three values together. `RESEND_API_KEY` needs permission to send email, `INQUIRY_EMAIL_FROM` must be on a verified domain, and `INQUIRY_EMAIL_TO` is one inbox for all sites served by this engine. |
| Inquiry spam check | Set `TURNSTILE_SECRET_KEY`. |

After saving a new inquiry with a listing ID, the engine checks whether its
email can include the address under the site's display permissions. The lookup
uses the standard two-second database statement limit. The engine returns the
receipt while email delivery runs in the background.
When the address is unavailable or the query times out, the email still
includes the listing ID and page path. Long IDs use a generic subject when
the address is unavailable.
Without a listing ID, the engine skips the lookup and uses the form name in
the subject when supplied. The email shows the form, phone and message when
provided, and says when there is no message. The email displays the name and
phone on one line each. The visitor's email becomes the
reply address if supplied. Otherwise, the email asks the recipient to call.
A failed email leaves the inquiry saved. Find failures in the `inquiry.email`
logs using the inquiry ID or Request-Id. Node requires all three email settings
at startup if any are present. On Workers, a partial configuration logs an error
for each newly saved inquiry.

Before enabling the spam check, render the Turnstile widget on your inquiry
form with its public site key. When the form is submitted, have your website
server forward the widget's token to the engine in the `Turnstile-Token` header.
[Turnstile widget setup](https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/)

If the API returns `422 spam_check_failed`, refresh the widget so the visitor
can resubmit with a fresh token. Find failures in the `inquiry.spam_check` logs
using the Request-Id. If the check is unavailable or misconfigured, the engine
logs it as skipped and proceeds with the inquiry. The API can replay a saved
receipt without a new token.

## Keep a feed current on Workers

The sync Worker runs the same schedule as the server. It chooses a poll or scan
once per run and saves one page per step. Use one schedule per feed. To move
between hosts, pause both schedules, let active runs finish, run setup and a
scan by hand, then check `expiresAt` and start only the chosen schedule. Disable
automatic setup on the old host. Only a manual `sync -- scan` on a server
replaces saved notices.

Set the Cron Trigger gap longer than a run usually takes. Use that gap for `C`
in the [schedule sizing formula](#run-on-your-own-server), and calculate `R`
using the actual pages in a scan. Keep the Cron Trigger on the Worker. Cloudflare's
built-in Workflow schedules can start runs outside the one-at-a-time limit.
[Cloudflare concurrency limits](https://developers.cloudflare.com/workflows/build/concurrency-limits/)

Complete [database setup](#set-up-the-database) and create a separate Hyperdrive
configuration using the direct connection for `idx_listing_writer`. Disable
query caching so runs read the latest saved position and outcome.
[Disable Hyperdrive caching](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/#disable-caching)

Choose **one** deployment method below.

### Deploy manually

1. Set the ID for `LISTING_WRITER_HYPERDRIVE` in your copy of
   [the sync config](../packages/engine/wrangler.sync.jsonc).
2. In that config's `vars`, set `IDX_SYNC_FEED_JSON` to a string with the JSON
   equivalent of the feed YAML. Optionally set `IDX_SYNC_PAGES_PER_RUN` to a
   string from `"1"` to `"1000"` (default `"1000"`). Put `IDX_SYNC_FEED_TOKEN` in a
   protected secrets file. Set `triggers.crons` to `[]` when the server runs the timer.
3. Deploy with the sync config and the protected secrets file.

   ```sh
   npx wrangler deploy --config packages/engine/wrangler.sync.jsonc \
     --secrets-file /path/to/protected/worker-secrets.json
   ```

### Deploy with Workers Builds

Connect `idx-kit-sync` to the repository. Use the repository root, the pinned
Node version and the default dependency installation. Set the production branch
to `main` and turn off non-production branch builds before adding secrets.
Set the build command to `npm run sync:prepare` and the deploy command to
`npm run sync:deploy`.

| Setting | Where it belongs | Value |
| --- | --- | --- |
| `MIGRATION_DATABASE_URL` | Build secret | Direct PostgreSQL connection for the schema owner, with the required TLS settings. The owner must be able to create the runtime and writer roles. |
| `IDX_SYNC_FRESHNESS_SECONDS` | Build variable | The approved window in whole seconds, as used by `npm run setup`. |
| `IDX_SYNC_FEED_JSON` | Build variable | JSON equivalent of the YAML above. Use a feed URL without credentials. |
| `SYNC_HYPERDRIVE_ID` | Build variable | ID of the writer's Hyperdrive configuration. |
| `IDX_SYNC_PAGES_PER_RUN` | Optional build variable | Whole number from 1 to 1,000. Defaults to 1,000. |
| `IDX_SYNC_SCHEDULE` | Optional build variable | Set to `off` when the server runs the timer. Otherwise accepts one [Cron Trigger expression](https://developers.cloudflare.com/workers/configuration/cron-triggers/#supported-cron-expressions) in UTC and defaults to `*/30 * * * *`. |
| `IDX_SYNC_FEED_TOKEN` | Worker runtime secret | Feed bearer token. Add it as a **Secret** under the Worker's Variables and Secrets settings, outside the build. |

Cloudflare validates the cron expression at deploy time. Workers Builds runs
the same database setup as `npm run setup` and reapplies its configured address
and window on every build.

### Monitor and pause sync

Open `idx-kit-listing-sync` in the Cloudflare Workflows dashboard to see
instances, step attempts and the run's result. It reports the same codes, counts,
deadline and saved progress as the server. `pagesApplied` totals the saved pages
in the run. Scan results also total the records seen and listings removed in
that run. The traversal's `counts` accumulate across saved pages and runs.
A skipped step, for example when a wait was saved between steps, can report
empty counts. The saved progress still reflects all pages applied.
An unsuccessful page ends the run.
If Cloudflare repeats a step after its page was saved, the repeat uses the
saved progress. A repeated first step can choose the read again. A later step
keeps its choice and can continue, report `position_changed`, or make another
request. `waiting` pauses either read while a page is still to be requested.

The engine accepts a `Retry-After` header in whole seconds or in the current
HTTP date format on 429 and 503 responses. The database clock governs the
one-second to 24-hour wait. Past dates and unreadable values lead to a plain retry.
The later of overlapping waits holds. A request that already passed its check
can finish. Its page saves only if its position is still current.

A poll failure can save a stop for the current position. Scheduled polls obey
that stop while the position is current. Due scans can proceed through a poll stop.

A completed poll clears a saved stop. For `stopped`, fix the cause and start
a fresh instance by hand. It clears the saved stop and wait together before
following the same schedule. Any wait saved afterward holds.
The Node `status` command shows `resumed` until the next outcome is saved.
If the Worker cannot save a wait or an outcome, the dashboard shows a failed run.
The failed run makes no further feed requests.

```sh
npx wrangler workflows trigger idx-kit-listing-sync '{"resume":true}' \
  --config packages/engine/wrangler.sync.jsonc
```

For a manual deployment, set `triggers.crons` to `[]` in the installed version's
config and redeploy using the [manual command](#deploy-manually).
For Workers Builds, run only `npm run sync:deploy` from the currently installed
version with `IDX_SYNC_SCHEDULE=off` and the existing deployment inputs.

Wait for the change to take effect and all active runs to finish.
[Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/#remove-a-cron-trigger)

Cloudflare says adding, changing or removing a Cron Trigger can take up to
15 minutes to take effect. In the hosted test, a new schedule first ran about
8 minutes after deployment. [Cloudflare Cron Trigger changes](https://developers.cloudflare.com/workers/configuration/cron-triggers/)

### Measured processor time on Workers

On November 27, 2026, the stand-in feed Worker and sync Worker ran on
Cloudflare with 300 heavy invented listings. Cloudflare reports processor
time per Workflow run. These runs handled at most one page each.

| Listings per page | Typical | Range | Runs |
| --- | --- | --- | --- |
| No work to do | 22 ms | 20 to 40 ms | 4 |
| 1 | 22 ms | 8 to 40 ms | 7 |
| 25 | 30 ms | 17 to 58 ms | 8 |
| 50 | 48 ms | 43 to 73 ms | 6 |
| 100 | 65 ms | 41 to 75 ms | 3 |

Two runs of five 25-listing pages used 165 and 176 ms. Each page took
0.4 to 0.9 seconds of wall time and used about 9 to 10 database statements.
These are small samples from one test. Real feeds differ.

The sync Worker sets Cloudflare's Paid CPU limit to five minutes (default 30 seconds).
Paid allows 10,000 steps per Workflow by default. Waiting on the network or
database does not use CPU time. Cloudflare lists 10 ms per step on Workers Free.
[Cloudflare Workflows limits](https://developers.cloudflare.com/workflows/reference/limits/)

Workers Paid is required for the sync Worker and includes 500,000 Workflow steps
per month. Requests, CPU time and stored Workflow state also have included allowances.
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Workflows pricing](https://developers.cloudflare.com/workflows/reference/pricing/)

For runs with several pages, the reported total does not show how much
processor time any single step used. The one-page runs in the table are the
closest estimates of processor time for a page step.

The [stand-in feed Worker](../tests/workers/wrangler.stand-in-feed.jsonc) serves
invented listings for hosted sync tests. Its records come from the repository's
[synthetic fixtures](../fixtures/RIGHTS.md).

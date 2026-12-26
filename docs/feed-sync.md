# Operate a listing feed

## Before you start

- Have a direct PostgreSQL connection for an owner that can create roles.
  CI tests PostgreSQL 18.
- Install the repository's pinned Node version and run `npm ci` from the repository
  root. Choose one host for sync per feed. Use a [server timer](#run-on-your-own-server)
  or the [Cloudflare sync Worker](#keep-a-feed-current-on-workers).

Get the Property URL and a bearer token. A username and password alone
won't work. Choose a sync schedule your feed agreement allows.

Ask your MLS or feed supplier these questions.

- How do you get a [bearer token](#set-the-environment), how long does it last,
  and how do you renew it?
- Does the Property endpoint match the [feed format and support the listed
  requests](#check-the-feed-format)? Which filter, if any, belongs in its URL?
- How many [requests](#run-and-check-the-feed) are allowed, and how does the
  feed report removed listings?
- Does the [change time](#check-the-feed-format) advance when a photo or its
  display permission changes?
- How often must you [refresh listings](api-rules.md#display-rules-and-withdrawals)?
- Which notices must you show, and which details may you show? See
  [feed settings](#set-up-the-database).

## Check the feed format

Use HTTPS. HTTP on loopback is for local synthetic feeds only. A deployed sync
Worker needs an HTTPS endpoint reachable from the public internet.

Use a standard RESO Property feed. If your supplier requires a separate request
for photos, include `$expand=Media` in the configured Property URL. Request full
Property records so the engine can retain the details your supplier sends.

```json
{
  "value": [
    {
      "ListingKey": "listing_example",
      "ModificationTimestamp": "2026-11-01T12:00:00.000001Z",
      "StandardStatus": "ActiveUnderContract",
      "ListPrice": 425000.00,
      "BedroomsTotal": 2,
      "StreetNumber": "12",
      "StreetName": "Example",
      "StreetSuffix": "Lane",
      "City": "Example City",
      "StateOrProvince": "EX",
      "PostalCode": "00000",
      "InternetAddressDisplayYN": true,
      "InternetEntireListingDisplayYN": true,
      "Media": [
        {
          "MediaCategory": "Photo",
          "MediaStatus": "Active",
          "Order": 1,
          "Permission": ["IDX"],
          "MediaURL": "https://images.example.test/example.jpg",
          "ShortDescription": "Front of house"
        }
      ]
    }
  ]
}
```

| Field | Rules beyond the example |
| --- | --- |
| `ListingKey` | Stable, nonempty text without NUL or unpaired surrogates. IDs may be text or whole numbers without a sign. Numeric IDs are read as text. New keys allow up to 1,024 UTF-8 bytes and up to 2,048 bytes combined with the feed ID. |
| `ModificationTimestamp` | ISO date and time with seconds and either `Z` or an offset such as `-05:00`. The engine converts to UTC, requires a UTC year from 0001 to 9999, and keeps the first six fractional digits. Sync applies revisions up to five minutes ahead of the sync clock immediately. |
| `StandardStatus` | Active, Active Under Contract, Coming Soon, or Pending, ignoring case and spaces. Any other value or a missing status withdraws the listing. |
| `ListPrice` | A nonnegative JSON number in USD with up to 64 whole digits and up to 32 fractional digits. The API continues to return price as text. |
| `BedroomsTotal` | A nonnegative safe integer when known. |
| Address | The engine joins the street parts and unit. If `StreetName` is missing, it uses `UnparsedAddress`. The city, state or province, and postal code allow up to 1,024 UTF-8 bytes each. `Country` uses a two-letter code and defaults to US. |
| Display flags | Both flags must be JSON booleans. A `false` address flag hides the address and photos. A `false` listing flag withdraws the listing. |
| `Media` | Only photos with Public or IDX permission are eligible. Deleted photos, photos with no permission, and photos marked Agent Only, Firm Only, Office Only or Private are skipped. The engine sorts by `Order` and retains up to 128 valid photos. Use an HTTPS `MediaURL` without credentials or a root-relative path, up to 2,048 characters. The engine returns a root-relative path as supplied, so it resolves at the root of the website displaying the listing. A missing or blank `ShortDescription` becomes `Property photo`. |

You can omit unreported price, bedrooms, address and media. Other Property
details are stored as one private JSON document per listing, preserving the
digits in numbers. Empty values and Media records are excluded. For rooms, unit
types, green building verifications, power production and public open houses,
only selected fields are kept. Other nested records, including change history,
are excluded. When the address is withheld, the engine keeps selected numeric,
date, yes-or-no, pick-list, and identifier fields, along with names and contact
details for agents, offices, teams, and schools, including listing attribution
contacts. For these details, the address filter uses field names alone.
Agent-only and MLS-specific details are saved only when the address may be
shown. Only the updater and schema owner can read the original document. The
engine can read details approved for display, a searchable copy of those
details, and a per-feed catalog of their names and types.

Verify that the configured change field advances by at least one microsecond
every time a listing, its photos, or their permissions change. If the supplier
tracks photo changes separately, choose a change field that advances for both
listing and photo changes. Otherwise, sync can miss photo updates.

Conflicting versions with one timestamp are outside the feed contract. During
the change read, tied listing and address display flags use the stricter rules.
Missing or invalid required facts cause rejection and can hide a stored listing.
Check rejection counts in the [run report](#run-and-check-the-feed).

Use the full Property endpoint as `propertyUrl`. It can include one `$filter`,
and must leave out `$top`, `top`, `$skip` and `skip`. Sync combines the
configured filter with each request's own filter, refuses redirects and bounds
each reply to 8 MiB. If the feed uses a timestamp other than
`ModificationTimestamp`, set `changeField` to its field name.

Check that the feed accepts `$top` and can sort by the change field and then
`ListingKey`, both ascending. For a time `X` and last listing key `K`, try
these filters, where `T` is the configured change field:

- `T ge X`
- `(T gt X or (T eq X and ListingKey gt 'K'))`

Try `$select=ListingKey`, `$orderby=ListingKey asc`, and `ListingKey gt 'K'`
together for the ID check, and `ListingKey eq 'K'` for an individual lookup.
Sync requests 200 full records by default. Set `pageSize` from 1 to 200 to
change that size. For the ID check, sync requests 1,000 IDs. The feed may
return fewer at a time. Verify it returns an empty `value` array once there
are no more matches, and that the full ID check fits within 500 requests
minus the requests the change read needs on that run.

## Set up the database

If you already run IDX Kit, follow [Upgrade](#upgrade).

Save the feed settings in a protected YAML file. Set the feed ID, the
[Property endpoint](#check-the-feed-format), the `synthetic` flag and the approved notices.
An invalid `propertyUrl` is refused as invalid sync settings before any
page is fetched. Node sync exits `1`, and Cloudflare records a failed run.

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
`IDX_SYNC_FEED_FILE` to the YAML file above.

```sh
npm run setup
```

Setup runs migrations, applies writer grants, and approves the exact feed
address including query parameters. Repeating setup with the same address
preserves progress. To change addresses, pause the schedule, let the active
run finish, update the settings and rerun setup. The next run starts a new
read from the approved address.

The release includes a default list of public details. For feed-specific MLS
permissions, add an optional `details` entry with `show` for approved additions
and `hide` for defaults the MLS excludes. Use exact field names. A field in both
lists stays hidden. Setup refuses agent-only additions and unknown names in
`hide`. Here is a sample setting.

```yaml
details:
  show: [LocalGardenBedCount]
  hide: [YearBuilt]
```

To change the detail list later, pause updates, run setup with the revised
settings, then resume using those same settings.

### Keep price and status history

History is off by default. Only if your signed feed terms allow storage, add
this top-level setting before the first setup to capture the first load.

```yaml
keepListingHistory: true
```

Before enabling history, confirm the supplier omits withheld prices or sends
`ListPrice` as `null`. The updater cannot detect a withheld price sent as a
number with a separate suppression flag. Leave history off for those feeds.

The updater saves the first listing it accepts and each later price or status
change in feed time order, including multiple changes on one page. Only the
updater and schema owner can read history. A hold, withdrawal or deletion
erases history. If a home returns on the same page after a withdrawal, its
history starts over at the return time, even at the original price.

To stop recording, pause updates, let the current run finish, remove the setting
and rerun setup. Existing history remains subject to withholding corrections
and erasure. A return adds no history while recording is off.
If the terms require removal, run
this as the schema owner with your feed ID before resuming updates.

```sql
DELETE FROM idx.listing_history h USING idx.source_mappings m
WHERE h.listing_id = m.listing_id AND m.feed_id = 'feed_example';
```

### Set login passwords

Set passwords for new logins from the owner's `psql` session.

```text
\password idx_runtime
\password idx_listing_writer
```

### Keep inquiry details out of database logs

Before accepting inquiries, have a PostgreSQL superuser or an administrator
with the required role and `SET` privileges apply these settings. Replace
`idx_example` with your database name. They take effect on new connections.

```sql
ALTER ROLE idx_runtime IN DATABASE idx_example SET log_parameter_max_length = 0;
ALTER ROLE idx_runtime IN DATABASE idx_example SET log_parameter_max_length_on_error = 0;
ALTER ROLE idx_runtime IN DATABASE idx_example SET log_error_verbosity = 'terse';
```

These settings keep submitted values and failed check details out of
PostgreSQL's standard text logs. CSV and JSON logs can still include a
rejected row. If you use either format, also run this command. It suppresses
ordinary errors and warnings for the engine login.

```sql
ALTER ROLE idx_runtime IN DATABASE idx_example SET log_min_messages = 'fatal';
```

On a managed database, use the provider's settings or ask the provider to
apply them.

[PostgreSQL 18 logging settings](https://www.postgresql.org/docs/18/runtime-config-logging.html) ·
[Role defaults](https://www.postgresql.org/docs/18/sql-alterrole.html)

Visitor details stay in the database until the owner deletes the inquiry. Copies
can remain in database backups and in the inquiry email if delivery is enabled.

## Upgrade

Listings can be briefly unavailable while setup prepares saved homes for search.
If setup fails, run it again after fixing the problem. It resumes with the first
database upgrade that still needs to run.

1. Choose a quiet time and make sure your website can retry inquiries with the
   same form values and key or use its fallback if a save fails during setup.
2. Pause scheduled updates and let any active run finish.
3. Run setup from the new version for each feed. Use `npm run setup`
   with `DATABASE_URL` and `IDX_SYNC_FEED_FILE`, or `npm run sync:prepare`
   with the [Workers Builds settings](#deploy-with-workers-builds).
   Wait for setup to succeed for every feed.
4. On your own server, compare your service files with the current ones in
   [Run on your own server](#run-on-your-own-server). Update any that differ
   and reload the changed definitions. Deploy the new engine and updater
   with the same feed settings.
5. Resume scheduled updates.
6. Update the website.

## Authorize a site

With `DATABASE_URL` still set to the owner's connection, name the site and feed
it can display. Add `--new-site` when deliberately creating a site, and keep
using the site's existing key if it already has one. For a new key, choose the
scopes it needs and a protected path where the file does not already exist.
To serve listings on Node, follow [Run on your own server](#run-on-your-own-server).
For Cloudflare, follow [Serve the engine API on Workers](#serve-the-engine-api-on-workers).

```sh
npm run key -- authorize site_example feed_example --new-site
npm run key -- create site_example listings:read /path/to/private/site.secret
```

### Replace or revoke a site key

Use the owner's connection in `DATABASE_URL`.

1. Create a new key for the same site with the same
   [scopes](api-rules.md#secret-keys-and-scopes) as the old key. The command
   prints the new key's ID and writes the secret once to a file with mode
   `0600`. Store the file outside the repository.

   ```sh
   npm run key -- create site_example listings:read /path/to/private/replacement.secret
   ```

   If the old key had a custom [listing request limit](api-rules.md#listing-request-limit),
   set it again using the new key's ID.
2. Put the new secret in the website's server configuration and deploy the site.
3. Confirm the deployment is using the new key and the site's listings load.
4. Revoke the old key. Use the ID printed when it was created.

   ```sh
   npm run key -- revoke OLD_KEY_ID
   ```

Both keys work until you revoke the old one. An exposed key keeps working until
it is revoked. Revoke it first if stopping access matters more than a short gap
while you deploy the replacement.

## Set the environment

- `LISTING_WRITER_DATABASE_URL` uses the restricted `idx_listing_writer` login.
- `IDX_SYNC_FEED_FILE` points to the [feed YAML](#set-up-the-database).
- `IDX_SYNC_FEED_TOKEN` holds the feed's bearer token. Both hosts add the
  `Bearer` prefix. Replace an expired token in the host's protected configuration.

## Run and check the feed

```sh
npm run sync
```

The server command and the Cloudflare schedule run the same update. Changed
notices take effect at the start of a run with the approved address, including
when a supplier wait is active.

Each run starts ten minutes before the latest saved change time, or reads
from the beginning if it has no saved time. Sync saves a later usable time
from a record with a usable key, up to the time the run started. Later times
can still advance requests within the run. After the first page, sync asks
for records after the last usable time and key, using the supplier's original
timestamp. If a page has records but none has both a usable time and key, or
the page ends at the same time and key as the prior page, sync writes the page,
keeps the saved time and reports `invalid_change_cursor`. If usable times go
backward, sync restores the time saved at the start and reports `unordered_feed`.

An empty reply completes the read and sets `refreshedAt` to the run's start.
An empty first reply fails with `empty_feed` when there is no saved time.
A refused request ends the run.
If the change read reaches the page limit without advancing the saved time,
the run fails with `no_progress`. A larger `pageSize` can help when the ten
minutes of overlap contain more homes than the updater can read in one run.

After a change read, an ID check runs if the last completed check was at least
6 hours ago. It reads IDs into memory and starts over if interrupted. It
counts unreadable IDs and uses the rest. If a nonempty page has no usable ID
or ends at the same key as the prior page, sync reports `invalid_id_cursor`.
If the check runs out of requests before an empty reply, it reports
`id_page_limit`. A list with no usable IDs or an unfinished list leaves homes up.

Sync asks about displayed homes missing from the list and held homes present
on it. It asks the least recently checked first. A hold or lookup starts a
six-hour wait before the next lookup for that home. A clear HTTP 200 reply with
an empty list confirms an absent home. While a home is held, sync keeps its
identity and latest usable timestamp and removes the listing details. Withdrawals
in the change feed can advance that timestamp. Only a usable lookup response
releases a hold. A withdrawal in that response leaves the home off the site.
If the lookup restores the listing, its display permissions apply even if an
earlier copy with the same timestamp was more restrictive.
A refused or unclear reply ends the check. Each run can read 500 pages across
changes and IDs, plus up to 500 single-home lookups.

Each `listing.sync` report gives a result code, changes and IDs read,
single-home lookups, confirmed absences, and counts of rejected changes, IDs
and lookups. A run that reads change records and rejects every one reports
a failure even if the read reaches a limit. A failed run
exits nonzero on the server and records a Cron Trigger failure on Workers.
Sync saves valid `Retry-After` waits from 429 and 503 replies for up to 24
hours, and a run skips requests when the feed has an active wait at startup.

Use an uptime check on the API's `refreshedAt` to detect stopped updates.
Monitor a licensed listing from the feed you want to check. Once its first
read completes, the value gives the start of the last completed change read.
Alert if it stops advancing within your operating window. An ID check failure
appears in the run report even when the change read completed.

## Run on your own server

Export `RUNTIME_DATABASE_URL` in your shell using the `idx_runtime` connection
string. Run `npm run engine` to start the API in the foreground at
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
Use one schedule per feed. When moving hosts, pause the old schedule and
let its active run finish before starting the new one.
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
ExecStart=/opt/node/bin/node --no-warnings packages/engine/src/runtime/sync.ts
```

`idx-kit-sync.timer`

```ini
[Timer]
OnActiveSec=1min
OnUnitInactiveSec=30min

[Install]
WantedBy=timers.target
```

Enable the units and check the latest sync report in the journal.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now idx-kit-engine.service idx-kit-sync.timer
sudo journalctl -u idx-kit-sync.service
```

## Serve the engine API on Workers

Complete [database setup](#set-up-the-database) and [site authorization](#authorize-a-site).

### Sign in with Wrangler

From the repository root, run this and approve access in the browser.

```sh
npx wrangler login
```

If you have several Cloudflare accounts, open **Workers & Pages** in the account
you'll use for both the Worker and its Hyperdrive configuration. Copy the account
ID from **Account Details** and set it in the shell you deploy from.

```sh
export CLOUDFLARE_ACCOUNT_ID=your_account_id
```

[Wrangler login](https://developers.cloudflare.com/workers/wrangler/commands/general/#login) ·
[Find the account ID](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/#find-account-id-in-workers-pages) ·
[Wrangler environment variables](https://developers.cloudflare.com/workers/wrangler/system-environment-variables/#supported-environment-variables)

### Deploy the API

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
   Deployment replaces any existing schedule on the Worker with an inquiry
   email check every five minutes, even with email off, so the account needs
   one available Cron Trigger slot.
   [Cron Trigger settings](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
   · [Account limits](https://developers.cloudflare.com/workers/platform/limits/#account-plan-limits)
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
Saving an inquiry records that email is due when email is on or partly configured.
Every five minutes the engine retries up to ten outstanding emails. It starts
with those waiting longest since they were received or last tried, whichever
came later, and checks the current address permissions again. It gives the first
send one minute to finish and stops retrying 23 hours after saving the inquiry.
Each attempt uses the same inquiry ID within the mail service's 24-hour window.
When the service accepts delivery, the engine records it once. The engine's
database login can read visitor details only for the batch it takes to retry.

Find first-attempt failures in the `inquiry.email` logs using the inquiry ID or
Request-Id. With email on or partly configured, every run writes an
`inquiry.email.retry` log with the configuration mode and counts for attempts,
sends, waiting and expired inquiries, including zero counts. With email off,
the retry check skips the database. To list inquiries for which the engine never
recorded an email, run this as the database owner.

```sql
SELECT id, site_id, received_at
FROM idx.inquiries
WHERE email_requested AND email_sent_at IS NULL
ORDER BY received_at, id;
```

Node requires all three email settings at startup if any are present. Workers
with partial settings log an error for each newly saved inquiry and keep its
email due. Fix the settings within the retry window to send waiting inquiries.
Inquiries saved with every email setting off stay out of retries.

Before enabling the spam check, render the Turnstile widget on your inquiry
form with its public site key. When the form is submitted, have your website
server forward the widget's token to the engine in the `Turnstile-Token` header.
[Turnstile widget setup](https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/)

If the API returns `422 spam_check_failed`, refresh the widget so the visitor
can resubmit with a fresh token. Find failures in the `inquiry.spam_check` logs
using the Request-Id. If the check is unavailable or misconfigured, the engine
logs it as skipped and proceeds with the inquiry. The API can replay a saved
receipt without a new token.

We recommend setting `TURNSTILE_SECRET_KEY`. It removes the new inquiry limit,
even if verification is temporarily unavailable. With no secret configured,
each site can save 10 new inquiries in any 60-second period by default, and
replays still return the original receipt. If your site uses other spam
protection, the database owner can raise its `idx.sites.inquiry_limit` to a
positive whole number.

On `429 rate_limited`, the engine saves nothing. Keep the visitor's form
values and retry with the same key and body after the 60-second wait, or
deliver the inquiry through your site's fallback.
[Inquiry rules](api-rules.md#inquiries-and-receipts)

## Keep a feed current on Workers

The sync Worker uses Workers Paid and runs every 30 minutes. Check that your
feed's pages finish within a scheduled Worker's limits. After a cutoff, the
next run resumes ten minutes before the saved change time.
[Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/)

Complete [database setup](#set-up-the-database) and create a separate Hyperdrive
configuration using the direct connection for `idx_listing_writer`. Disable
query caching so runs read the latest saved position.
[Disable Hyperdrive caching](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/#disable-caching)

Choose **one** deployment method below.

### Deploy manually

1. [Sign in with Wrangler](#sign-in-with-wrangler). Save a protected
   `worker-secrets.env` file outside the repository and replace the invented token.
   Keep the token out of the feed YAML, including the Property URL.

   ```dotenv
   # Listing feed token
   IDX_SYNC_FEED_TOKEN=synthetic-feed-token
   ```

2. From the repository root, deploy with the writer's Hyperdrive ID and the
   same YAML file you used for [database setup](#set-up-the-database).

   ```sh
   SYNC_HYPERDRIVE_ID=your_hyperdrive_id \
     IDX_SYNC_FEED_FILE=/path/to/protected/feed.yaml \
     npm run sync:deploy -- \
     --secrets-file /path/to/protected/worker-secrets.env
   ```

   Wrangler saves the token as a runtime secret. On later deployments you can
   omit `--secrets-file` unless you need to supply a new token.
   [Upload secrets with Wrangler](https://developers.cloudflare.com/workers/configuration/secrets/#upload-secrets-alongside-code)

### Deploy with Workers Builds

Connect `idx-kit-sync` to the repository. Use the repository root, the pinned
Node version and the default dependency installation. Set the production branch
to `main` and turn off non-production branch builds before adding secrets.
Set the build command to `npm run sync:prepare` and the deploy command to
`npm run sync:deploy`.

| Setting | Where it belongs | Value |
| --- | --- | --- |
| `MIGRATION_DATABASE_URL` | Build secret | Direct PostgreSQL connection for the schema owner, with the required TLS settings. The owner must be able to create the runtime and writer roles. |
| `IDX_SYNC_FEED_JSON` | Build variable | JSON equivalent of the YAML above. Use a feed URL without credentials. |
| `SYNC_HYPERDRIVE_ID` | Build variable | ID of the writer's Hyperdrive configuration. |
| `IDX_SYNC_SCHEDULE` | Optional build variable | Set to `off` when the server runs the timer. Leave unset for `*/30 * * * *`. |
| `IDX_SYNC_FEED_TOKEN` | Worker runtime secret | Feed bearer token. Add it as a **Secret** under the Worker's Variables and Secrets settings, outside the build. |

Workers Builds runs the same database setup as `npm run setup` and reapplies
the configured address on every build.

### Monitor and pause sync

Find `listing.sync` in the Worker's Observability logs and use the
[run report and uptime check](#run-and-check-the-feed) to monitor progress.
[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#view-logs-from-the-dashboard)

For either deployment method, run `npm run sync:deploy` with
`IDX_SYNC_SCHEDULE=off` and the existing deploy settings. In Workers Builds,
set the build variable so later builds keep the schedule paused. Wait for the
trigger removal to take effect and active runs to finish before moving the
schedule. To resume, unset `IDX_SYNC_SCHEDULE` and redeploy.
[Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/#remove-a-cron-trigger)

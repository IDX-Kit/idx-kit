# IDX Kit API rules

The [OpenAPI contract](../openapi/v1/openapi.yaml) defines v1 paths, headers,
and schemas. Generate wire types and the TypeScript client from that file.
Keep hand-written database and domain types at the engine boundary.

## Versions and discovery

Start with anonymous `GET /api`. It returns the engine release identifier and
the supported versions, each with a path major, contract version, and capability
names. Check the major and the capabilities your integration uses. The engine
release identifier is for diagnostics.

The engine advertises `v1` with contract version `1.10.0` and the capabilities
`listingSearch`, `listingSearchFirstPhoto`, `listingFilters`, `listingPins`, `listingDetail`, `displayRulesV1`,
`inquiryCreate`, `inquiryForms`, and `inquiryReceipt`. Anonymous
`GET /api/v1/openapi.json` serves the installed engine's contract as a JSON document.

Include the major in each business path. An unversioned business request returns
`400 api_version_required`. An unsupported major returns `404 api_version_unsupported`.
Keep existing paths, inputs, field meanings, limits, and retry guarantees
compatible within a major. Increment the contract minor for compatible additions
and the patch for corrections that preserve behavior. Use a new major for
breaking changes. New mandatory display semantics require a new major or an
explicit opt-in that preserves current rendering for other clients.

## Names and values

- JSON field names and capabilities use camelCase. Resource paths are plural.
  Machine error codes use snake_case.
- Treat resource IDs as opaque, URL-safe strings. Retain returned IDs for links
  within the same engine. A listing ID identifies a source record.
- Timestamps use RFC 3339 UTC with a trailing `Z`. Counts use safe JSON integers.
  A known bedroom count is a nonnegative integer.
- Money has `amount` and `currency`. Keep `amount` as a nonnegative decimal string
  in major units with optional fractional digits. Format it with the supplied
  currency and preserve its precision. Country and currency accept open uppercase
  ISO 3166-1 alpha-2 and ISO 4217 alphabetic codes, respectively.
- Accept unfamiliar response members and withheld field names. Render unfamiliar
  listing statuses with a neutral label. Send only documented request fields and
  values.

## HTTP and search

Success bodies use `data` and `meta`. Listing detail, pins and search also include
page-level `display`, and each listing has its own `display`. The contract
document is returned as raw JSON.

A listing's optional `details` object has the supplier's field names and JSON
values. An absent object or field means the detail is unknown to the website.
Render supplier text as plain text and escape it when inserting it into HTML.
Numbers can exceed JavaScript's exact range. Use a lossless JSON reader when
you need the exact digits. The listing page receives all permitted details.
Search includes permitted values for the fields below.

`ListingId` (MLS number), `BathroomsTotalInteger`, `BathroomsFull`, `BathroomsHalf`, `LivingArea`,
`LivingAreaUnits`, `LotSizeArea`, `LotSizeUnits`, `PropertyType`,
`PropertySubType`, `YearBuilt`, `ListAgentFullName`, `ListOfficeName`,
`ListOfficePhone`, and `AttributionContact`.

Use `GET /api/v1/listings` with these query parameters. Encode values as
percent-encoded UTF-8. The filters combine with AND.

| Parameter | Meaning |
| --- | --- |
| `bounds` | Inclusive map rectangle in west,south,east,north order. |
| `street` | Literal start of the displayed street line, trimmed and case-insensitive, up to 200 characters. |
| `filters` | JSON list of 1 to 10 detail filters, at most 1,500 UTF-8 bytes before URL encoding. |
| `city` | Trimmed, case-insensitive exact match up to 100 characters. |
| `minPrice`, `maxPrice` | Inclusive USD bounds using decimal major units. |
| `minBedrooms` | Inclusive integer minimum from 0 to 100. |
| `sort` | `price` (default), `-price` or `newest`. Missing sort values come last. ID ascending breaks ties. |
| `limit` | Positive safe integer, default 20. The engine caps the page at 50. |
| `after` | The previous page's opaque `meta.page.nextCursor`. |
| `images` | `first` returns at most the first permitted photo per result. Requires `listingSearchFirstPhoto`. Omit to get all stored photos permitted for display. |
| `total` | `true` requests the number of matching homes across all pages in `meta.total`. |

Before requesting `total=true`, check that `GET /api` reports contract version
`1.9.0` or later for `v1`. The count uses the same licenses, visible details and
filters as the page, ignoring the cursor and page size. If counting takes longer
than 500 ms, the page still returns with `meta.total` set to `null`. Omit the
option to skip counting and leave `meta.total` out of the response.

Before requesting `sort=newest`, check that `GET /api` reports contract version
`1.8.0` or later for `v1`. Earlier versions also advertise `listingSearch`.

`newest` orders homes by descending market day. It uses a visible `OnMarketDate`
(real YYYY-MM-DD date), falling back to the UTC day of a visible RFC 3339
`OriginalEntryTimestamp`. Invalid or hidden values count as missing. Price,
status, feed reloads and update times do not determine the market day.

The engine lowercases the trimmed query and compares it with the city
lowercased under the database's default locale. Use the UTF-8 database locale
in the [quick start](demo-setup.md) for accented case matching. Accents
remain significant.

Numeric filters exclude records where the filtered value is null. Unsupported
or repeated parameters, invalid values, and inverted price bounds return 400.
The encoded query excluding the `after` pair and its separator is limited to
2,048 bytes. The cursor is limited to 4,096 bytes and the encoded `after` pair
to 4,102 bytes.

Pass the cursor unchanged with the same Site, normalized filters, sort, and
effective page size. You can add or remove `images=first` or `total=true` on any page.
Restart at
the first page on `400 cursor_invalid`. Each page can reflect intervening changes
and checks current visibility. Stop when `nextCursor` is null and `hasMore` is
false.

### Map search and pins

Check for `listingPins` before using bounds or pins. Send the same filters to
both reads, restarting the list at the first page whenever the map moves.

```http
GET /api/v1/listings?bounds=-62.2,18.1,-62,18.4&minBedrooms=2
GET /api/v1/pins?bounds=-62.2,18.1,-62,18.4&minBedrooms=2
```

Use WGS84 decimal degrees. West and east range from -180 to 180, south and
north from -90 to 90. South must be less than north. West and east must differ.
West greater than east crosses the date line. A box from 180 to -180 has zero
width and is invalid. A box from -180 to 180 covers all longitudes.
All four edges count. Invalid boxes return 400.
Only public numeric `Longitude` and `Latitude` in range give a home a position.
A withheld address always removes the position. Homes without positions
remain eligible for search without bounds and never appear as pins.

Pins accept the search filters only. Omit `sort`, `limit`, `after`, `images` and
`total`. Each pin gives the listing ID, longitude, latitude, price (possibly
null) and its required `display` instructions. Honor these alongside the page
`display` notices. When `meta.zoomIn` is true, only the newest 500 matching
homes are shown. Ask the visitor to zoom in or narrow the filters.

### Discovering and using details

Check for `listingFilters` before using `street`, `filters` or `GET /api/v1/filters`.
The latter returns `data` entries with a case-sensitive `field` and its observed
`type` from the latest licensed feed catalogs. Types can be mixed. Add
`?choices=PropertyType,GarageYN` to request current scalar choices for up to five
comma-separated fields. Arrays contribute individual values. If `tooMany` is
true, the first 50 choices are only a sample. `GET /api/v1/filters` shares the
listing request budget. Hidden and unknown names are absent and match no homes.

Use `StandardStatus` for the displayed status (for example, `active` or
`pending`) and `PostalCode` for the displayed ZIP code as text (for example,
`00042`). A withheld status or address removes the corresponding value from
search and choices. These fields remain in `status` and `address.postalCode`
on the listing and are not repeated in `details`.

Pass a JSON string as `filters`. The client URL-encodes it. For example, to
find either MLS number and require a garage, use this value.

```json
[{"field":"ListingId","anyOf":["00042","00043"]},{"field":"GarageYN","is":true}]
```

Use `anyOf` for 1 to 20 exact strings, plain decimal numbers or booleans,
including array members. Preserve leading zeros in text. Use `is` for a boolean
or `hasValue: true` for presence, including structured details. For a scalar
range, send `atLeast`, `atMost` or both as inclusive plain decimal strings or
calendar dates in `YYYY-MM-DD` format. A value of the wrong kind cannot match.
On a temporary 503, retry later.

## Secret keys and scopes

Send `Authorization: Bearer <secret key>` from server code. Use HTTPS outside
loopback development. Keep keys out of browser code, URLs, and logs. A request
carrying a bearer credential and an `Origin` header is refused. The API sends no
CORS headers.

| Scope | Operations |
| --- | --- |
| `listings:read` | Discover filters, search, read pins and read listing detail. |
| `inquiries:write` | Create an inquiry or replay its creation response. |
| `inquiries:read` | Read receipts for the key's Site. |

The engine resolves the Site from the key. Its data licenses govern which
listings it may read. The installer guide shows how to
[create a site key](feed-sync.md#authorize-a-site) and how to
[replace or revoke it](feed-sync.md#replace-or-revoke-a-site-key). Both keys for
the same Site work until you revoke the old one.

### Listing request limit

Each key gets 60 listing requests per 60-second window by default. Search pages, pins,
property detail and `GET /api/v1/filters` draw from the same budget.
The first admitted request starts the window by the database clock. Once a request passes the key and
scope checks and is admitted, it counts even if a later check returns an
error. `GET /api`, `GET /api/v1/openapi.json`, inquiry submissions, replays and
receipt reads are outside the budget.

The database owner can set a positive whole-number ceiling for a key using
its internal ID. The change applies to the next request, including in an
active window. A new key starts with the default ceiling and opens its own
window on its first admitted request.

```sql
UPDATE idx.site_secret_keys SET listing_request_limit = 120 WHERE id = 'key_example';
```

When the budget is spent, listing reads return `429 rate_limited` and
`Retry-After` gives the seconds until the window ends, rounded up. The
engine's request log records the internal `keyId` and UTC `timestamp` for
admitted and rate-limited listing requests.

See [Limit and report suspected scraping](scraping.md) for edge limits and log counts.

## Errors and Request-Id

Errors use `application/problem+json` with `type`, `title`, `status`, `detail`,
`code`, and `requestId`. The body status matches the HTTP status. Use `code`
for decisions, falling back to HTTP status for unfamiliar codes. Optional
`errors` entries can identify a field, query parameter, or header.

| Status | Meaning |
| --- | --- |
| 400 | Invalid query, request syntax, or required version or header. |
| 401 | Missing, invalid, or revoked key. Includes `WWW-Authenticate: Bearer`. |
| 403 | Insufficient scope or forbidden use with `Origin`. |
| 404 | Unknown path, unsupported major, or unavailable record. |
| 405 | Unsupported method. `Allow` gives the supported method. |
| 413 / 415 | Inquiry body too large or unsupported content type. |
| 422 | Invalid inquiry fields, changed retry body, or failed spam check. |
| 429 | Listing request or new inquiry limit reached. Wait for the number of seconds in `Retry-After`. |
| 500 / 503 | Unexpected failure or temporary service unavailability. |

Every response includes a fresh server-generated `Request-Id`, including errors
and inquiry replays. The problem body's `requestId` matches the header. Record
the ID with the operation and status to correlate failures in server logs.
Exclude credentials, query values, and inquiry details from logs.

## Display rules and withdrawals

Render listing facts together with their listing and page display blocks. Use
the order, placement, and prominence supplied, escape block text as plain text,
and keep site branding and inquiry controls outside the listing body. Render
page disclosures on an empty search too. Preserve the informational-use
disclaimer when a closed listing appears. Suppress the listing display if any
required rules version, placement, or prominence is unfamiliar.

Each listing includes `status`, `price`, `address`, `bedrooms`, and `images`.
A null named in `withheldFields` is withheld. Other null facts are unknown.
Render either as unavailable and keep withheld facts out of descriptions,
media, and metadata. Search and detail return an empty `images` array for a
listing with a withheld address, or `null` if `images` is also withheld.
Search with `images=first` preserves empty and null image values. The engine
stores up to 128 permitted photos per listing. Listing detail returns all stored
photos permitted for display. Handle any number of images or display blocks.

The engine omits withdrawn and unlicensed listings from search and returns the
same generic 404 for their detail as for a missing listing. Display-permitted
listings stay available when updates stop. Follow the refresh schedule required
by your MLS agreement.

For a listing, `ingestedAt` is when it was saved, and `refreshedAt` is the start
of its feed's last completed change read or the listing's `ingestedAt` before the
first read finishes. Search reports the earliest values from stored times for
licensed feeds, listings on the page, and the current time.

`sourceUpdatedAt` can be unknown. The deprecated `expiresAt` field remains in
v1 responses and always returns `9999-12-31T23:59:59Z`. It carries no expiry
information.
Apply new visibility on the next request. Honor `Cache-Control: private, no-store`
on listing and filter reads and `no-store` on `GET /api`, `GET /api/v1/openapi.json`,
receipts and errors.

## Inquiries and receipts

For an existing installation, follow the [upgrade guide](feed-sync.md#upgrade).
Check `/api` for `inquiryForms` before using the new inquiry fields because
older engines reject unknown fields.

Send JSON to `POST /api/v1/inquiries` with a 16 KiB body limit. Include
`context.pagePath`, `visitor.name`, and at least one of `visitor.email` and
`visitor.phone`. Email must pass the browser's email field check and contain
a dot in the domain. The engine keeps the phone as entered. It must be 1 to
50 characters long and contain at least one non-whitespace character.
With neither contact detail, the engine returns `422 invalid_input` at `/visitor`.
Leave blank fields out of the request. `listingId`, `message`, and `form` are
optional. Use a short, nonpersonal name such as `contact` or `seller` for `form`,
using the same rule as campaign tokens (1 to 64 lowercase letters, digits,
underscores or hyphens).
All forms for a Site save to the same inquiry list.

The engine saves inquiries without a listing and about missing, withdrawn, or
unlicensed listings. If inquiry email is configured, it includes a listing
address only when the Site can see it and the lookup finishes within its
timeout. Inquiries without a listing ID skip the lookup.
`context.landingPagePath` is optional. Use allowlisted site paths and configured,
nonpersonal attribution tokens. Keep visitor values in the request body.

Generate a lowercase UUIDv4 per submission and send it with double quotes in
`Idempotency-Key`. After the inquiry commits, the engine returns 201 and a
`Location` for `GET /api/v1/inquiries/{inquiryId}`. A receipt contains `id`
and `receivedAt` and confirms durable acceptance. Delivery is separate.
A missing receipt or one owned by another Site returns the same generic 404.

After a lost response or temporary failure, keep the form values and retry
with the same key and logical JSON body. The engine returns the same receipt
and Location while the row exists. The Site and key identify the action even
when the site switches to a new secret key. Reusing the idempotency key with a
changed body that passes validation returns `422 idempotency_mismatch`. Ask the
visitor to use a new key for a changed submission. A body that fails field
validation returns `422 invalid_input` before the key lookup.
If the engine cannot answer, keep the visitor's text and deliver the inquiry
yourself, for example by email.

### Spam checks and inquiry limits

When the engine's spam check is enabled, send a fresh `Turnstile-Token` for a
new inquiry. A missing, oversized, or rejected token returns
`422 spam_check_failed`. Refresh the challenge and allow another submission.
If the check is unavailable or misconfigured, the engine logs it as skipped
and proceeds with the inquiry. Find failures in the `inquiry.spam_check` logs
using the Request-Id. A matching stored inquiry can replay without a token.

Without the spam check, each Site can save 10 new inquiries in any 60-second
period by default. Replays still return the saved receipt and use none of the
allowance. On `429 rate_limited`, the engine saves nothing and returns
`Retry-After: 60`. Keep the visitor's form values, wait, and retry with the same
key and body, or use your website's fallback to deliver the inquiry.

We recommend turning on the spam check with `TURNSTILE_SECRET_KEY`. This removes
the limit even when verification is unavailable. If you use other spam
protection, the database owner can set a positive whole-number limit for the Site.

```sql
UPDATE idx.sites SET inquiry_limit = 30 WHERE id = 'site_example';
```

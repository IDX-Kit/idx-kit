`@idx-kit/client` is the TypeScript client for the IDX Kit listings API.

Run this command from your website project.

```bash
npm install --save-exact https://github.com/IDX-Kit/idx-kit/releases/download/client-v0.2.0/idx-kit-client-0.2.0.tgz
```

This release includes contract 1.3.0. Inquiries accept email, phone, or both.
The listing ID, form name, and message are optional. When reading
`visitor.email` from an `InquiryInput`, first check `"email" in input.visitor`.

Run the [database setup](https://github.com/IDX-Kit/idx-kit/blob/main/docs/feed-sync.md#set-up-the-database)
from the new version against your existing database, then update the engine,
then the website. Check discovery for `inquiryForms` before using the new fields.

Since client 0.1.0, listing search and detail share a per-key request limit.
Listings stay visible as the feed ages, and `expiresAt` no longer sets a
deadline. New inquiries can use the optional spam check, and an unavailable
check lets the inquiry proceed.

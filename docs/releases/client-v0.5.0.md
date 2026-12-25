`@idx-kit/client` is the TypeScript client for the IDX Kit listings API.

Run this command from your website project.

```bash
npm install --save-exact https://github.com/IDX-Kit/idx-kit/releases/download/client-v0.5.0/idx-kit-client-0.5.0.tgz
```

Contract 1.6.0 documents `429 rate_limited` for new inquiries when the site's
allowance is spent and the engine's spam check is off. Keep the visitor's form
values and retry the same key and body after `Retry-After`, or use your site's
fallback to deliver the inquiry. Saved inquiries still replay their receipts.

Upgrade the database at a quiet time before deploying the new engine, since
inquiry saves can fail briefly and need a same-key retry or your site's fallback.

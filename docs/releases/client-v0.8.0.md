`@idx-kit/client` is the TypeScript client for the IDX Kit listings API.

Run this command from your website project.

```bash
npm install --save-exact https://github.com/IDX-Kit/idx-kit/releases/download/client-v0.8.0/idx-kit-client-0.8.0.tgz
```

Contract 1.9.0 adds `total: "true"` to `searchListings`. Upgrade the engine
before requesting the count. If counting takes longer than 500 ms, the page
still returns with `meta.total` set to `null`.

For an existing installation, follow the
[upgrade guide](https://github.com/IDX-Kit/idx-kit/blob/main/docs/feed-sync.md#upgrade).

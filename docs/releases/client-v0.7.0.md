`@idx-kit/client` is the TypeScript client for the IDX Kit listings API.

Run this command from your website project.

```bash
npm install --save-exact https://github.com/IDX-Kit/idx-kit/releases/download/client-v0.7.0/idx-kit-client-0.7.0.tgz
```

Contract 1.8.0 adds `sort: "newest"` to `searchListings`. The default remains
ascending price. Upgrade the engine before requesting newest first.

For an existing installation, follow the
[upgrade guide](https://github.com/IDX-Kit/idx-kit/blob/main/docs/feed-sync.md#upgrade).

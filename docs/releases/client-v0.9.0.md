`@idx-kit/client` is the TypeScript client for the IDX Kit listings API.

Run this command from your website project.

```bash
npm install --save-exact https://github.com/IDX-Kit/idx-kit/releases/download/client-v0.9.0/idx-kit-client-0.9.0.tgz
```

Contract 1.10.0 adds map bounds to `searchListings` and a new `listPins`
operation at `GET /api/v1/pins`. Upgrade the engine and check for `listingPins` before using either.
Show the required notices and prompt visitors to zoom in when `meta.zoomIn` is true.

For an existing installation, follow the
[upgrade guide](https://github.com/IDX-Kit/idx-kit/blob/main/docs/feed-sync.md#upgrade).

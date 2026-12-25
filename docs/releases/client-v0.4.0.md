`@idx-kit/client` is the TypeScript client for the IDX Kit listings API.

Run this command from your website project.

```bash
npm install --save-exact https://github.com/IDX-Kit/idx-kit/releases/download/client-v0.4.0/idx-kit-client-0.4.0.tgz
```

Contract 1.5.0 adds `images: "first"` to the search query. Use it for result cards
to get at most one permitted photo per listing. Check `/api` for the
`listingSearchFirstPhoto` capability before sending it.

Omit the option to get all stored photos permitted for display. You can use the
same search cursor with either choice. Listing detail continues to return
all stored photos permitted for display.

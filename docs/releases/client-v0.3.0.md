`@idx-kit/client` is the TypeScript client for the IDX Kit listings API.

Run this command from your website project.

```bash
npm install --save-exact https://github.com/IDX-Kit/idx-kit/releases/download/client-v0.3.0/idx-kit-client-0.3.0.tgz
```

Contract 1.4.0 adds optional listing details such as bathrooms, living area, and
public remarks. Search includes selected details for result cards. Check whether
a detail is present before displaying it.

Run the [database setup](https://github.com/IDX-Kit/idx-kit/blob/main/docs/feed-sync.md#set-up-the-database)
for your feeds before updating the engine. Existing clients can keep using the
same listing endpoints.

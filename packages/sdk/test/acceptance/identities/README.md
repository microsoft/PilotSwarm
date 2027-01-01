# Logical identity acceptance tests

These tests judge the logical identity requirements from outside. They run a made-up deployment with three identities as
real worker and portal processes against PostgreSQL. They act through the web API and the model's tools, and observe what
the model, the tool servers and other people see. Only the setup uses the SDK. No test reads the database or product code.

```bash
npm run build
ACCEPTANCE_DATABASE_URL=postgresql://user@127.0.0.1:5432/empty_database npm run test:acceptance:identities
```

| Requirement | Tests |
|---|---|
| 1, 2 Deployment-defined identities | the list a person can choose from |
| 4 No fallback | unregistered names; an identity the deployment stops offering |
| 6 Choice at create, per person | who may choose what; no choice is the default |
| 7, 8 One identity per tree, never changed | children, attempts to change it |
| 9 Sharing per identity | two shareable identities, a private one with its own words, and one that uses its owner's sign-in at each level |
| 10 Messages across trees | the deployment's rule in both directions |
| 11 Tools | caller and executor of each call, `runAs`, `visibleTo` (listed, omitted, `[]`), replacement for built-ins, faulty rows, shell |
| 14 Shared data | facts, artifacts and canvases of a second identity |
| 15 MCP servers | HTTP methods, STDIO process per session, environment, listing, conflicting `runAs` |
| 16 Catalog tool | descriptions, the owner's access, the current identity |
| 17 Models | the same list for every identity |

Not here: signing in and expired sign-ins (3, 5, 12), upgrades (2a), and Workflows that use a person's credential (13).
Those need a deployment with a real credential provider; its own acceptance tests judge them.

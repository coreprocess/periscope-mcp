# Deployment on Azure

Periscope runs as one container per project and environment, next to the data sources it reads. This guide uses the Terraform module in [`terraform/`](../terraform/) and Azure Container Apps. The same image runs anywhere that provides the environment variables.

## 1. Prerequisites

- A Container Apps environment with VNet integration, from which the sources are reachable (private endpoints, delegated subnets, on-premises routes).
- A public gateway with a **verified custom domain**, e.g. `https://periscope.example.com`, that forwards to the Container App's internal FQDN. Application Gateway and Front Door work. The gateway must not buffer responses (`/mcp` uses server-sent events). Idle timeouts of about 10 seconds are fine.
- For exports, a [Lighttable](https://github.com/coreprocess/lighttable) that Periscope can reach.
- A Key Vault for the signing key and source credentials.
- Permission to create Entra app registrations, and an Entra group for the people who may use Periscope.

## 2. Terraform

```hcl
module "periscope" {
  source = "github.com/coreprocess/periscope-mcp//terraform?ref=v0.1.0"

  name                         = "periscope-tst"
  resource_group_name          = "rg-app-tst"
  location                     = "germanywestcentral"
  container_app_environment_id = azurerm_container_app_environment.main.id
  key_vault_id                 = azurerm_key_vault.main.id
  public_url                   = "https://tst-periscope.example.com"

  sources = [
    { name = "appdata", type = "cosmos", settings = { endpoint = "https://…documents.azure.com:443/", auth = "azure", database = "main" } },
    { name = "logs", type = "loganalytics", settings = { workspace_id = azurerm_log_analytics_workspace.main.workspace_id } },
    { name = "erp", type = "oracle", secrets = { connect_string = "<kv secret id>", user = "<kv secret id>", password = "<kv secret id>" } },
  ]

  data_role_assignments = [
    { scope = azurerm_log_analytics_workspace.main.id, role_definition_name = "Log Analytics Reader" },
  ]
  cosmos_data_readers = [{ resource_group_name = "rg-app-tst", account_name = "cosmos-app-tst" }]
  readers             = [azuread_group.periscope_users.object_id]

  artifact_hosts = ["https://lighttable.example.com"]
}
```

The module creates:

- **A user-assigned identity for Periscope.** Don't reuse the application's own identity, which usually holds write roles.
- **A private result storage account** with a lifecycle rule that deletes a day after the retention period what Periscope has not deleted itself. The module creates the result container (Periscope expects it to exist), and the identity gets *Storage Blob Data Contributor* on that container only.
- **The Entra app registration** described in step 3.
- **The signing key** in Key Vault, for file references.
- **The Container App**, with a minimum of one replica, so running queries survive.

Point the gateway at the `internal_fqdn` output.

## 3. Entra ID

Choose the mode by the host name (concept §7.2):

- **`PERISCOPE_AUTH=entra`** if the Periscope host is on a domain verified in your tenant. Entra issues the tokens. The Terraform module uses this mode.
- **`PERISCOPE_AUTH=entra-broker`** otherwise. No Claude client can change the `resource` parameter that Entra matches against the Application ID URI, so Periscope runs the OAuth flow itself and signs users in at Entra.

### Direct mode (`entra`)

The module applies this configuration. If you configure Entra by hand, the order and exactness matter:

1. **Set the access token version to 2 first.** Apps on v1 tokens cannot use custom HTTPS identifier URIs.
2. **Set the Application ID URI to exactly the MCP URL:** `https://periscope.example.com/mcp`, with no trailing slash, on a verified domain. MCP clients send this URL as the `resource` parameter, and Entra accepts it only if it matches exactly.
3. **Expose the scope `Periscope.Access`.** Clients request `https://periscope.example.com/mcp/Periscope.Access`.
4. **Add the app role** `Periscope.Reader`. Every caller needs it, and it grants access to every source that names no roles of its own; add one more app role for each role that sources name in `ROLES` ([configuration](configuration.md#access-per-source)). Set *assignment required* on the enterprise application and assign groups.
5. **Add redirect URIs:**
   - `https://claude.ai/api/mcp/auth_callback` (web, for the claude.ai connector)
   - `http://localhost` and `http://127.0.0.1` (mobile and desktop, for Claude Code)
6. **Grant admin consent** for the scope.

**Roles per source.** To open a source only to some callers, name app roles in its `ROLES` setting and create those roles in the app registration (module: `source_roles`, a map from role value to the object IDs of its users, groups and service principals). Their holders need `Periscope.Reader` as well:

```hcl
  sources = [
    { name = "logs", type = "loganalytics", settings = { workspace_id = "…" } },
    { name = "ledger", type = "postgres", settings = { roles = "Periscope.Finance" }, secrets = { url = "<kv secret id>" } },
  ]
  readers      = [azuread_group.periscope_users.object_id]
  source_roles = { "Periscope.Finance" = [azuread_group.finance.object_id] }
```

**Applications without a user.** A service that runs unattended can sign in as itself. Allow *Applications* as member type of the app role, and assign the role to the service's service principal or managed identity (module: `applications`). The service requests a token for `<client ID of the app registration>/.default` and sends it as bearer token; no scope is involved.

Periscope validates the following claims:

| Claim | Expected value |
|---|---|
| `iss` | `https://login.microsoftonline.com/<tenant>/v2.0` |
| `tid` | the configured tenant |
| `aud` | the app's client ID (v2 tokens carry the GUID, not the URL) |
| `scp` | contains `Periscope.Access`; absent in the token of an application, where `sub` equals `oid` |
| `roles` | contains the required app role |

### Broker mode (`entra-broker`)

One app registration per deployment:

1. **Add a web redirect URI** `https://periscope.example.com/oauth/callback`. No Application ID URI and no exposed scope are needed.
2. **Add the app role** `Periscope.Reader`, and one more for each role that sources name in `ROLES`, as in direct mode. Set *assignment required* on the enterprise application and assign groups. The roles must reach the ID token, which they do for app roles assigned to users and groups.
3. **Add a credential**, preferably a **federated identity credential**, so no secret is needed (audience `api://AzureADTokenExchange` in both cases):
   - **AKS:** for Periscope's Kubernetes service account: issuer = the cluster's OIDC issuer URL, subject `system:serviceaccount:<namespace>:<service account>`. Periscope presents the token that workload identity mounts (`AZURE_FEDERATED_TOKEN_FILE`).
   - **Container Apps, App Service:** for Periscope's user-assigned managed identity: issuer `https://login.microsoftonline.com/<tenant>/v2.0`, subject = the identity's object (principal) ID. Set `PERISCOPE_AUTH_ASSERTION_IDENTITY` to the identity's client ID.
   - Alternatively set `PERISCOPE_AUTH_CLIENT_SECRET`.
4. **Grant admin consent** for `openid profile offline_access` (Microsoft Graph), so users aren't prompted.

Set `PERISCOPE_AUTH=entra-broker`, `PERISCOPE_AUTH_TENANT_ID`, `PERISCOPE_AUTH_CLIENT_ID`, `PERISCOPE_PUBLIC_URL` and `PERISCOPE_SIGNING_KEY` (it seals the OAuth tokens).

## 4. Connect Claude

**claude.ai custom connector (recommended).** An organization admin adds a custom connector with:

- the URL `https://periscope.example.com/mcp`
- the client ID (Terraform output `client_id`)
- the client secret (output `connector_client_secret`)

Each user signs in once. The connector is then available:

- in Claude Code on the web
- in scheduled cloud tasks, which act as the user who owns the task
- in local Claude Code, when you are logged in with the claude.ai account

**Claude Code without the connector:**

```bash
claude mcp add --transport http --client-id <client-id> --callback-port 8765 periscope https://periscope.example.com/mcp
```

**In broker mode** clients register themselves: the claude.ai connector needs only the URL, and Claude Code only `claude mcp add --transport http periscope https://periscope.example.com/mcp`.

**One tool per source.** Every source is a tool of its own, named as the source, so a client that switches tools on and off decides source by source what an agent reaches. A new source is a new tool: clients read the list of tools again when they connect, and where tools are off unless switched on, someone switches the new one on.

**Exports.** Agents take results out as files with `export_result`, which writes to an artifact in Lighttable ([configuration](configuration.md#exports)):

- Set `PERISCOPE_ARTIFACT_HOSTS` (module: `artifact_hosts`) to Lighttable's public address. If Periscope reaches it under another address inside the network, add that one: `https://lighttable.example.com=http://lighttable.internal:8080`.
- Allow Periscope's outbound connections to that address. Where a gateway in front of Lighttable limits the size of a request, Periscope's uploads need as much as Lighttable allows for one file; the internal address avoids the gateway.
- Agents need Lighttable's tools as well, to create the artifact and to get its upload link. What they read in a sandbox comes from Lighttable: the network allowlist of a cloud environment needs Lighttable's host, not Periscope's.

## 5. Sources and credentials

Read-only does not depend on the credential, but read-only credentials are a free extra layer where they are easy to set up:

| Source | Read-only credential |
|---|---|
| Cosmos DB | Managed identity with *Cosmos DB Built-in Data Reader* (`cosmos_data_readers`), or the account's read-only key |
| Blob Storage | Managed identity with *Storage Blob Data Reader*, or a SAS with `sp=rl` |
| Log Analytics | Managed identity with *Log Analytics Reader*. A source with `DISCOVER=true` finds every workspace the identity may read: assign the role on the workspaces it shall find, or on a resource group, subscription or management group above them, and nothing that writes |
| Resource Graph | Managed identity with *Reader* on the subscriptions in scope, plus *Security Reader* for Defender for Cloud (`securityresources`). *Reader* reads the whole configuration of a resource, a secret in it included: where there is one, `SECRETS_QUERY` names it and Periscope takes it out of every result ([configuration.md](configuration.md#resourcegraph)) |
| PostgreSQL | A role with `pg_read_all_data` or per-schema `SELECT`; Entra login for the managed identity. The system relations with credentials that such a role reads (user mappings, password hashes, settings) are closed by Periscope. |
| Oracle | A user with `CREATE SESSION` and `READ` grants. Add `SELECT_CATALOG_ROLE` for the precise routine analysis. Without it, user-defined routines are blocked unless allowlisted. |
| SQL Server | A login with `db_datareader`. Add `VIEW DEFINITION` for the function inventory and `SHOWPLAN` for `explain`. A sysadmin login, `xp_cmdshell`, OLE Automation, CLR, a `TRUSTWORTHY` database or linked servers switch the source to strict mode, where user-defined functions are blocked unless allowlisted. With Azure SQL, prefer an Entra login for the managed identity (`AUTH=azure`) or a readable secondary (`READ_INTENT=true`). |
| MySQL / MariaDB | An account with `SELECT` and `SHOW VIEW` on the schemas agents read, and nothing else; without `SHOW VIEW` views are blocked. Add `SELECT` on `mysql.func` so loadable functions can be listed. Stored functions are blocked unless allowlisted. With Azure Database for MySQL, prefer an Entra login for the managed identity (`AUTH=azure`). The source reaches `HOST`:`PORT` only, with verified TLS by default; through an SSH server (`SSH_HOST`) it reaches only that server, whose user needs the right to forward to the database and nothing else (OpenSSH: `PermitOpen`, `AllowTcpForwarding local`, `ForceCommand /bin/false`) |
| KIM | A service account with an API key and only the built-in *Reader* role on the stage (or narrower assignments). Periscope's HTTP client additionally blocks every request outside its read allowlist. |
| Redis | An ACL user with `+@read -@write -@dangerous -@scripting`, or a *Data Reader* access policy |
| REST | For an API that accepts Entra tokens, the Periscope identity itself (`AUTH=azure`, `AUTH_SCOPE`): assign it only an app role or application user that reads. Otherwise a read-only API user or token where the API offers one, passed to the script as `VAR_*` secrets. Without a read-only credential, `ALLOW` is what keeps the source read-only: list only requests the API documents as reads. |
| SFTP | A user of its own that may only list and read under the source's `ROOT`, confined to SFTP and its directory where the server can (OpenSSH: `ForceCommand internal-sftp`, `ChrootDirectory`), with a key instead of a password. The source reaches `HOST`:`PORT` only, and needs the fingerprint of the server's host key (`HOST_KEY`) |

A source's tool, called without arguments, shows the source's credential state (`read-only verified`, `unverified` or `write-capable`).

**Recommended for Oracle,** with DBA approval: a `BEFORE DDL` trigger that raises an error when `SYS_CONTEXT('USERENV', 'MODULE') = 'periscope'`. Periscope sets this module name on every connection.

### Source groups

Where Periscope is reached through a host that implements the configuration extension
([configuration-extension.md](configuration-extension.md)), a person forms groups of sources on a page of Periscope
that the host shows, and the host sends the result with every request. Nothing of it is stored in Periscope, and the
deployment needs no further resource and no second host name.

- Set `PERISCOPE_CONFIGURATION=required` (in the module: `settings = { PERISCOPE_CONFIGURATION = "required" }`)
  when the server is used only through such a host. A request without a configuration then gets nothing, instead of
  every source the caller's roles allow.
- Groups are no access control against other callers: whoever may call Periscope can send any configuration.
  Separate audiences with `ROLES` (step 3) and with identities of their own.
- A `loganalytics` source with `discover = "true"` in its `settings` offers every workspace its identity may read,
  for groups to choose from. `DISCOVER_ENDPOINT` has to be `https`.

## 6. Operations

- **Audit log.** JSON lines on stdout (`stream: "audit"`), with one event per tool call, per start and end of a query (`query.start`, `query.end`) and of an export (`export.start`, `export.end`: files, bytes, and the ID and version of the artifact or the directory). Neither result data nor the link of an export is ever logged.
- **Retention.** Results expire after `PERISCOPE_RESULTS_RETENTION` (default 24 hours). Their status becomes `expired`, and Periscope deletes them with its next sweep (every ten minutes), except those that are still being exported. The storage lifecycle rule is only a safety net and has to run at least a day later; the Terraform module derives both from `results_retention_days`.
- **Health.** `GET /healthz`.
- **Update from a version with `list_sources`, `describe` and `query`.** These tools are gone; each source is a tool of its own (see [the concept](CONCEPT.md), §5). Change prompts, skills and tool settings that name them, and rename a source that is named `get_result`, `read_result`, `export_result` or `cancel_query`.
- **Update from a version with downloads.** Periscope serves no files any more (`/r/…` is gone); results leave through `export_result`.
  - Rename `PERISCOPE_DOWNLOAD_SIGNING_KEY` to `PERISCOPE_SIGNING_KEY` and keep its value: a new one signs everybody out in broker mode. The Terraform module renames the Key Vault secret from `<name>-download-signing-key` to `<name>-signing-key` and keeps the value.
  - Remove `PERISCOPE_DOWNLOAD_URL_TTL`, and set `PERISCOPE_ARTIFACT_HOSTS`.
  - Change prompts and skills that download with `curl` from `download.manifestUrl`; `get_result` now answers `content` (format, number of files, size) instead of `download`.
  - Drop gateway rules that were only for `/r/…`: long responses, byte ranges, access logs switched off for those paths.
- **Update to a version with source groups.** Nothing has to change: without `PERISCOPE_CONFIGURATION` and without a
  host that sends a configuration, Periscope offers what it did. A source named `get_configuration_options` or
  `validate_configuration` has to be renamed. Over http the server now also declares the capability `resources`
  and the extension.
- **Update from 0.8.0 or earlier: the Log Analytics check (security fix).** Up to 0.8.0 a query could leave its
  workspace past `ALLOW_CROSS_RESOURCE=false`: in spellings the check read differently than the service does (a
  comment ended by a lone carriage return or a Unicode line end, a bracketed name written as another kind of string,
  a name in braces, typed literals, characters that cannot be seen, and a few more), and by means the check did not
  look for at all (`externaldata`, external tables, stored query results, entity groups, plugins of `evaluate` that
  send requests). The check now parses the query with Microsoft's own KQL parser and compares that with the plain
  text ([configuration.md](configuration.md), `loganalytics`; `docs/CONCEPT.md` §7.3). What changes for a
  deployment:
  - A source with `ALLOW_CROSS_RESOURCE=false` rejects more than before: every query that is not valid KQL;
    `externaldata`, `external_table()`, `stored_query_result()`, `graph()`, entity groups, `macro-expand`, `alias`,
    `declare pattern`, words that start with `__`, and `evaluate` with any plugin but the 26 that only compute, as
    well as a call of a function by the name of one of the other plugins; `table()` and `materialized_view()` with
    anything but one plain name in plain quotes (`table(tableName)` with a name that is handed in is rejected); a
    query in which `workspace(`, `app(`, `resource(`, `adx(`, `arg(`, `cluster(`, `database(` or one of the texts
    above only stands in a string or a comment, or that holds the word `evaluate` elsewhere than before an accepted
    plugin; one of the seven names with a bracket behind it, as the last value a statement assigns, or anywhere
    outside a pipe without a call; a column named like one of the seven, in any case of its letters, right before a
    parenthesis (`by Resource, (bin(…))`); zero-width characters, unusual blanks or line ends, a line that starts
    with `#`; more than 100,000 characters, nesting deeper than 200 levels, or a query that cannot be checked within
    a second. Change prompts and saved queries that do so; [configuration.md](configuration.md) says how to write
    each of them instead.
  - Every Log Analytics query is checked before it is sent, on a source with the default
    `ALLOW_CROSS_RESOURCE=true` as well. Such a source still runs every query, also one that could not be checked
    (nested too deep, not read in time, the parser not loaded, too many checks waiting); what the check finds there only
    decides which source groups answer for the result. One thing is new for it: the check takes a few milliseconds
    per query (for a query of several ten thousand characters up to a second), and longer while others wait to be
    checked.
  - On every source type, a query now needs a free place of its caller (`PERISCOPE_MAX_CONCURRENT_QUERIES`) before
    it is checked. A caller at the limit gets `limit_exceeded` also for a query that would have been rejected.
  - The checks are done one after the other; the ones that wait take turns by caller, and at most 32 wait. A caller
    is the identity that signed in. **Where a host signs in with its own identity and runs many agents, all of them
    are one caller**: they share its `PERISCOPE_MAX_CONCURRENT_QUERIES` places (default 4) and its turn among the
    waiting checks, and one agent that fills them holds up the others. Raise `PERISCOPE_MAX_CONCURRENT_QUERIES` for
    such a deployment to about the number of queries its agents run at the same time, and the container's memory
    limit with it (below). An agent that is turned away at the limit is told that the queries are those of its
    sign-in: it may have none of its own running.
  - What stays open: a function saved in a workspace may itself name other workspaces, read external data or call a
    plugin. Review the functions saved in a workspace before you confine a source to it, and check who may write to
    it.
  - Memory: the parser runs in a thread of its own that starts with the first Log Analytics query, in about 0.6 s.
    From then on the pod uses 150 to 260 MB more (resident memory; the thread's heap is capped at 256 MB, the heap of
    the main thread does not grow). Raise a tight memory limit by 300 MB. A deployment without a `loganalytics`
    source does not start it.
  - Memory of running queries (not new, but it counts once `PERISCOPE_MAX_CONCURRENT_QUERIES` is raised): a query
    whose result is a table (the SQL sources and Log Analytics) writes each Parquet part in a thread of its own,
    one at a time for a query. The thread starts with the first rows and ends when the part is closed or the query
    ends; its heap is capped at 512 MB, which bounds one thread and not the process. A result of documents has no
    such thread. So the memory a pod needs follows the number of queries that run at the same time. One
    measurement from a test run, not a guarantee: 193 MB resident with no query, 386 MB after one, 1.4 GB with 30
    queries at once, 2.5 GB with 58, and less again afterwards. Set the container's memory limit for the number
    of queries the raised limit lets run at once, and watch it under that load: a pod that reaches its limit ends
    with every query it runs.
  - Requests to the Log Analytics query API, to Resource Graph and to Entra's token endpoint no longer follow
    redirects; an `ENDPOINT` that answers with one has to be set to the address it points to.
- **Update from 0.8.0 or earlier: limits of a call.** Four kinds of call that were accepted are now refused, on
  every source type ([configuration.md](configuration.md#limits-of-a-call) has the texts of the answers):
  - a `query` of more than 100,000 characters (`query_rejected`), also on a `loganalytics` source with
    `ALLOW_CROSS_RESOURCE=true`, which ran such a query unchecked before;
  - a glob of more than 4,096 characters as the query of a `blob` or `sftp` source, and a `filter` of more than
    4,096 characters when describing (`invalid_argument`); a path in the `ALLOW` of a `rest` source that is longer
    is a configuration Periscope does not start with (`config_invalid`);
  - `read_result` with more than 500 `columns`, or with one of more than 256 characters.

  Up to a megabyte of such text was read on the thread that serves every request, and some of it took that thread
  for seconds to minutes. Nothing has to be configured. A prompt or a tool that generates queries of that size has
  to send smaller ones: several queries, or a join against a table instead of a list of values. What is left after
  these limits is in `docs/CONCEPT.md` (§7.1, "Known limits"), per query and per request. The part an operator
  acts on: a query of 100,000 characters that is made for it still takes Postgres' parser one to two and a half
  seconds on the serving thread, a request body holds about ten of them, and as many as the caller has places
  (`PERISCOPE_MAX_CONCURRENT_QUERIES`) are read in a row. Measured with eight places, one body held the thread for
  19 s (about half with the default of four), and `/healthz` was not answered meanwhile. A caller who is signed in
  and repeats such bodies can so make the liveness probe fail and the replica restart, with everyone's running
  queries. Until the parse runs in a thread of its own (not built yet): set the liveness probe's timeout and the
  number of failures it accepts so that such a body does not reach them (the Terraform module leaves the
  platform's defaults: every 10 s, 1 s, three failures), keep the circle of those who may sign in small
  (assignment required on the Entra application), and look for long queries in the audit log. Describes take no
  place of their caller, but a listing that is held against a filter or a glob gives way to other requests every
  4 ms, and a pattern no longer costs by its length. Many such listings at once can still hold the server for
  seconds (one name of each per turn), so the advice on the probe and on who may sign in covers them, too.
- **Update from 0.8.0 or earlier: Log Analytics results that are too large.** A query whose result exceeds the
  service's cap is fetched in time windows only if its rows do not depend on the window. More queries count as
  depending on it now and fail with `too_large` instead: those with `reduce`, `getschema`, `invoke`, `toscalar`,
  `range`, `print`, `datatable`, `externaldata`, `row_cumsum` and the other `row_…` functions, or a graph operator,
  and those with a pipe inside parentheses (`in (Other | project Id)`, `union (T | …), (U | …)`,
  `mv-apply … on (… | …)`). Before, such a query could come back with the rows of each window put together, which
  are not the rows of the query. Aggregate further or narrow the timespan. Still split like a table, because the
  text does not tell: a function stored in the workspace and called by its name, `in (OtherTable)`, and a `let`
  whose value is a query.
- **Limits.** Per source, `MAX_QUERY_DURATION` and `MAX_RESULT_BYTES`; for Cosmos `MAX_RU_PER_SEC`; for Redis `MAX_OPS_PER_SEC`; per user, `PERISCOPE_MAX_CONCURRENT_QUERIES`, for queries and for exports. A user is the identity that signed in: an application that signs in as itself is one user, however many agents it runs, so raise that limit for it, and the container's memory limit with it: a running query with a table as its result holds a thread with a heap of up to 512 MB (the update notes above have a measurement).

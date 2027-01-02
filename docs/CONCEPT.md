# Periscope MCP: Concept

Status: draft for review · 2026-10-22

Periscope is an MCP server that gives AI agents **strictly read-only** query access to data sources: Postgres, Oracle, SQL Server (including Azure SQL), MySQL and MariaDB, Azure Cosmos DB, Azure Blob Storage, Azure Log Analytics / Application Insights, Azure Resource Graph, Redis, KIM, SFTP servers and any HTTP API. Each project deploys its own instance and configures any number of data sources through environment variables.

Agents get the full read capability of each source: free-form SQL, Cosmos queries, KQL, KIM queries, HTTP requests, and blob and file selection. All of it goes through one small set of generic tools. A query never returns data inline. It produces a **result** that the agent either pages through in windows, in context, or **exports** as files and processes with its own tools (`jq`, DuckDB, Python, …). Files go to an artifact in **Lighttable**, a service that keeps files for agents and people; a Periscope that runs locally also writes them to a directory of the computer. The flow is the same for five rows or fifty million.

Writes cannot get through. Some source types never offer write operations at all; on the others, writes are filtered out at several independent layers, and for HTTP APIs only the requests the operator lists as reads are sent.

**Clients:** Claude Code in the IDE and on the CLI, and Claude Code on the web, including agent workflows that run unattended in the cloud. Any MCP client that supports the MCP authorization spec should work. Exports over HTTP need a client that also has Lighttable's tools, which create the artifact.

---

## 1. Goals and non-goals

**Goals**
- One server, shipped as one Docker image, deployed per project and environment. Configuration through environment variables only.
- Any number of named data sources per instance, each with a type and connection info.
- **A small, generic tool set:** one tool per source, of the same form for every source type, and four tools for results. No type-specific tools.
- **One way to retrieve data:**
  1. The source's tool starts the query and returns a result ID.
  2. `get_result` reports status and metadata.
  3. `read_result` pages through the result in context, or `export_result` writes it as files.
- **Large and long-running exports**, so agents can pull big datasets and work on them locally instead of in context.
- **A read-only guarantee by design that does not depend on the credential.** Even with a write-capable credential (a shared database user, an account key), no write to a source can get through.
- Safe, usable authentication for local and cloud clients, with no static API keys.
- Deployment through infrastructure as code (Terraform).

**Non-goals**
- Any form of write, migration or admin operation on sources.
- Scheduled exports, data sync, dashboards.
- Propagating the user's identity to the data sources (on-behalf-of). Periscope authorizes the user and talks to the sources with its own identity (see §7.4).

---

## 2. Supported source types

| Type           | Service                                                                                | Query language                                                                              | Result format                                                        | Notes                                                                                                                                                                                                                                                  |
| -------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `postgres`     | PostgreSQL (including Azure Database for PostgreSQL Flexible Server)                   | SQL (SELECT)                                                                                | Parquet                                                              | Extensions such as pgvector and DiskANN are supported for querying. Extensions that can cause side effects (dblink, oracle_fdw, pg_background, pg_cron) are accounted for in the guard.                                                                |
| `oracle`       | Oracle Database 19c+                                                                   | SQL (SELECT)                                                                                | Parquet                                                              | Uses node-oracledb thin mode (DB 12.1+), so no Instant Client is needed; `PERISCOPE_ORACLE_DRIVER=thick` uses the Instant Client Basic Light in the image instead, for databases that require Native Network Encryption. 19c is the reference version. |
| `mssql`        | SQL Server 2017+, Azure SQL Database, Azure SQL Managed Instance                       | T-SQL (SELECT)                                                                              | Parquet                                                              | Uses `mssql` on `tedious`. The driver is pinned with a small patch so that `decimal`/`numeric` and `money` values arrive as exact strings instead of floats.                                                                                           |
| `mysql`        | MySQL 5.7+ and MariaDB 10.1+ (including Azure Database for MySQL)                      | SQL (SELECT)                                                                                | Parquet                                                              | Uses `mysql2`. Every query has a connection of its own, in a session the server holds to reading. Values are taken as the text the server sends, so decimals, 64-bit integers and dates arrive exactly.                                               |
| `cosmos`       | Azure Cosmos DB for NoSQL                                                              | Cosmos NoSQL query language                                                                 | NDJSON (gzip)                                                        | The Mongo, Cassandra, Gremlin and Table APIs are out of scope.                                                                                                                                                                                         |
| `blob`         | Azure Blob Storage                                                                     | Blob selection: glob/prefix plus optional tag filter                                        | Listing: NDJSON (gzip); contents: referenced in place, never copied  | Every listed blob can be read and exported through the result. Tables, Queues, Files and Data Lake are out of scope.                                                                                                                               |
| `redis`        | Redis (including Azure Cache for Redis and Azure Managed Redis), standalone or cluster | Read-only Redis commands (allowlist); `SCAN` iterates to completion, optionally with values | NDJSON (gzip)                                                        | Useful for inspecting caches, sessions and job queues (lists, streams, sorted sets).                                                                                                                                                                   |
| `loganalytics` | Azure Log Analytics workspace                                                          | KQL                                                                                         | Parquet                                                              | Also covers **workspace-based Application Insights**, whose telemetry is stored in the workspace (`AppRequests`, `AppDependencies`, `AppTraces`, `AppExceptions`, `AppEvents`, `AppMetrics`, `AppPageViews`, `AppAvailabilityResults`, …).             |
| `resourcegraph` | Azure Resource Graph: the resources of subscriptions, Defender for Cloud, changes, role assignments | KQL (the Resource Graph subset) | NDJSON (gzip) | Inventory and security posture across subscriptions: `resources`, `securityresources` (Defender alerts, recommendations, image vulnerabilities), `resourcechanges` (last 14 days), `authorizationresources`, `policyresources`, …. |
| `kim`          | KIM: typed, versioned objects in collections, per stage                                | KIM node query language or record query language (one query)                                | NDJSON (gzip); offloaded contents: referenced in place, never copied | Read over KIM's HTTP API with a service account API key. Periscope pages through all matches itself, at one snapshot.                                                                                                                                  |
| `rest`         | Any HTTP API: REST, RPC, GraphQL over `POST`                                           | One HTTP request: request line, header lines, body                                          | NDJSON (gzip); binary responses: referenced, fetched again on read   | Every request must match an operator-declared allowlist of methods and paths. An optional script signs in, pages and shapes responses.                                                                                                                 |
| `sftp`         | A directory tree on an SFTP server (SSH File Transfer Protocol, version 3)             | File selection: glob or prefix under the configured root                                    | Listing: NDJSON (gzip); contents: referenced in place, never copied  | Every listed file can be read and exported through the result. Only the `sftp` subsystem is opened, with a client that can only read; the server is identified by a pinned host key.                                                              |

Two points about Application Insights:
- **Classic App Insights is retired.** Every App Insights resource is now workspace-based, so `loganalytics` covers it. Setting `RESOURCE_ID` to an App Insights resource scopes queries to that one app.
- **App connection strings can't read.** The connection string an app uses to send telemetry is ingestion-only.

About KIM: a KIM stage (`<org>.<solution>.<stage>`, e.g. `acme.crm.prod`) holds typed, versioned objects in collections and is reached over KIM's HTTP API. A `kim` source reads one stage. KIM has two query languages:
- **Node query language:** `from <collection url> [where …] [order by …] first|last N [after …] [pick …]`, `at <urls>` and `referrers of <url>`. It returns objects with their typed values.
- **Record query language:** the same, plus `select`, `summarize … by`, `distinct` and `join`. It returns records.

About `rest`: a `rest` source reads one HTTP API. The agent writes the request the way it would in an `.http` file, and gets the response body as documents. The operator decides which requests are reads (`ALLOW`), how Periscope signs in and pages (`SCRIPT`), and what agents should know about the API (`DESCRIPTION`, `GUIDE`). So one source type covers APIs that Periscope has no adapter of its own for.

About `sftp`: an `sftp` source reads one directory tree, the configured `ROOT` of one server, the way a `blob` source reads a container: the query selects files by a glob or prefix, the result is the listing, and contents stay on the server. What does not depend on the protocol (patterns, the walk with its limits, links, describing, pinned file references, one connection per query) is one shared layer for file trees (`sources/filetree/`), which the SFTP session plugs into.

---

## 3. Architecture

```
                                      public gateway                 private network (VNet)
Claude Code (IDE/CLI) ─┐  MCP + OAuth  (custom domain, TLS)    ┌───────────────────────────────────────────┐
Claude Code (cloud)   ─┼─────────────▶ /mcp ──────────────────▶│ Periscope (container, internal ingress)   │
claude.ai connector   ─┘                                       │   MCP tools                               │
        │                                                      │   query jobs ──▶ sources (read-only)      │
        │ creates an artifact,                                 │       │                                   │
        │ gets an upload link,                                 │       ▼                                   │
        │ reads the files                                      │   result store ──▶ export jobs            │
        ▼                                                      └───────────────────────│───────────────────┘
   Lighttable ◀──────────────── files, through the upload link ────────────────────────┘

Sources: Cosmos · Blob · Postgres · Oracle · SQL Server · MySQL · Log Analytics · Resource Graph · Redis · KIM · HTTP APIs · SFTP
Result store: Periscope's own Blob container
```

- **Deployment location:** data sources usually sit behind private endpoints, so Periscope runs **inside the private network** next to them. Only `/mcp` is exposed publicly, behind OAuth, with the endpoints its sign-in needs.
- **MCP tools:** discover sources, describe metadata, start queries, check status, read windows, start exports.
- **Exports:** Periscope serves no files. It writes them to where the agent asked: through an upload link into an artifact in Lighttable, which has its own access rules, versions and download tools, or, when it runs locally, into a directory (§6.4).
- **Result store:** Periscope's own Blob container, which is a separate storage account and never a source. Results are materialized there in parts, with a manifest, and deleted after a retention period. Replicas hold no state of their own. Any replica can answer `get_result` and `read_result` from the store, and start an export of any result.
- **Transport:** MCP Streamable HTTP for deployed instances, and stdio for local development. In stdio mode the result store is a local directory, exports go to a local directory as well, and Periscope opens no port.
- **Tech stack:** TypeScript on Node.js 26. Libraries and the reasoning behind them are in §9.1.

---

## 4. Configuration

All configuration comes from environment variables. In Azure, secrets come in as Key Vault references. For local development, `--env-file <path>` loads a gitignored dotenv file.

### 4.1 Global settings

The authoritative, complete reference is [configuration.md](configuration.md); it also lists the overrides for tests and other clouds (`PERISCOPE_HOST`, `PERISCOPE_AUTH_ISSUER`, `PERISCOPE_AUTH_JWKS_URI`, `PERISCOPE_RESULTS_CONNECTION_STRING`, …). The main settings:

| Variable                                                       | Default                                   | Purpose                                                                                                                 |
| -------------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `PERISCOPE_TRANSPORT`                                          | `stdio`                                   | `stdio` or `http`                                                                                                       |
| `PERISCOPE_PORT`                                               | `8080`                                    | HTTP port                                                                                                               |
| `PERISCOPE_PUBLIC_URL`                                         | (required for http with Entra)            | Public base URL, e.g. `https://periscope.example.com`. The MCP endpoint is `<base>/mcp`; the sign-in is built on it.    |
| `PERISCOPE_AUTH`                                               | `entra`                                   | `entra`, or `none` (only allowed with stdio or a localhost bind; requests with another Host or Origin are rejected)     |
| `PERISCOPE_AUTH_TENANT_ID`                                     |                                           | Entra tenant                                                                                                            |
| `PERISCOPE_AUTH_CLIENT_ID`                                     |                                           | Periscope app registration (expected audience)                                                                          |
| `PERISCOPE_AUTH_REQUIRED_ROLE`                                 | `Periscope.Reader`                        | App role every caller needs; it opens every source that names no `ROLES` (§7.3)                                         |
| `PERISCOPE_RESULTS_STORE`                                      | `azureblob` (http) / `filesystem` (stdio) | Where results are materialized                                                                                          |
| `PERISCOPE_RESULTS_ACCOUNT_URL`, `PERISCOPE_RESULTS_CONTAINER` |                                           | Result store for `azureblob`, accessed with the managed identity; the deployment creates the container                  |
| `PERISCOPE_RESULTS_DIR`                                        | `./.periscope/results`                    | Result store for `filesystem`                                                                                           |
| `PERISCOPE_RESULTS_RETENTION`                                  | `PT24H`                                   | How long results are kept                                                                                               |
| `PERISCOPE_RESULTS_PART_BYTES`                                 | `16777216`                                | Target stored (compressed) size of one result part. The first part closes earlier (§6.1).                               |
| `PERISCOPE_SIGNING_KEY`                                        | (secret)                                  | Key for the `file` references of rows (§6.1) and, in broker mode, the OAuth tokens (§7.2)                               |
| `PERISCOPE_ARTIFACT_HOSTS`                                     | (none)                                    | Lighttable hosts that `export_result` may write to, each optionally with the address inside the network (§6.4)          |
| `PERISCOPE_CONFIGURATION`                                      | `optional`                                | `required`: a request that carries no configuration of source groups is offered nothing (§5.7, http only)              |
| `PERISCOPE_READ_MAX_ROWS`                                      | `500`                                     | Maximum rows per `read_result` window                                                                                   |
| `PERISCOPE_READ_MAX_BYTES`                                     | `65536`                                   | Maximum response size per `read_result` window                                                                          |
| `PERISCOPE_READ_MAX_VALUE_CHARS`                               | `2000`                                    | Values longer than this are truncated in windows (never in exports)                                                     |
| `PERISCOPE_MAX_CONCURRENT_QUERIES`                             | `4` per user                              | Concurrency limit for queries, and the same for exports                                                                 |
| `PERISCOPE_ORACLE_DRIVER`                                      | `thin`                                    | `thick` for Oracle databases that require Native Network Encryption (Instant Client Basic Light in the image)           |
| `PERISCOPE_EXTRA_CA_CERTS`                                     |                                           | PEM certificates trusted in addition to Node's bundled CAs, for sources behind an internal CA                           |
| `PERISCOPE_AUDIT_LOG`                                          | `stdout`                                  | `stdout`, `stderr` or a file path (JSONL)                                                                               |
| `AZURE_CLIENT_ID`                                              |                                           | Client ID of Periscope's user-assigned managed identity, used by `DefaultAzureCredential`                               |

### 4.2 Data sources

Sources are configured as an indexed list:

```bash
PERISCOPE_SOURCE_N=3                      # number of sources
PERISCOPE_SOURCE_0_NAME=appdata
PERISCOPE_SOURCE_0_TYPE=cosmos            # postgres | oracle | mssql | cosmos | blob | loganalytics | resourcegraph | redis | kim | rest | sftp | mysql
PERISCOPE_SOURCE_0_<KEY>=...
PERISCOPE_SOURCE_1_NAME=files
PERISCOPE_SOURCE_1_TYPE=blob
...
```

- **Indices** run from `0` to `N-1`, and every index must define `NAME` and `TYPE`.
- **Validation.** Periscope refuses to start, naming the offending variable, if:
  - an index is missing
  - there are extra indices (`PERISCOPE_SOURCE_<i>_*` with `i >= N`)
  - names are duplicated
  - a key is unknown for the source's type
  - a source points at the result store

  This catches typos and stale entries early.
- **`NAME`** is the name of the source's tool (§5): lowercase, `[a-z0-9_-]`, unique per instance, and none of `get_result`, `read_result`, `export_result`, `cancel_query`. The index only defines the order of the tools.

**Common keys:**

| Key                  | Purpose                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `NAME`, `TYPE`       | Required                                                                                                                       |
| `DESCRIPTION`        | Shown to the agent, so write it carefully                                                                                      |
| `ROLES`              | App roles of which a caller needs one to see and use the source (default: none, every caller may; §7.3)                        |
| `LABELS`             | Labels that say what the source is, whatever its type; the rule of a source group can take sources by them (§5.7)              |
| `MAX_QUERY_DURATION` | Maximum run time of one query (default `PT15M`)                                                                                |
| `MAX_RESULT_BYTES`   | Maximum materialized result size (default 10 GB)                                                                               |

**Keys per type:**

| Type           | Connection                                                                                                                                                  | Optional                                                                                                                                                                                                                                          |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `postgres`     | `URL`, or `HOST`/`PORT`/`DATABASE`/`USER`/`PASSWORD`; or `AUTH=azure` (Entra token for the managed identity)                                                | `SSL`, `SEARCH_PATH`                                                                                                                                                                                                                              |
| `oracle`       | `CONNECT_STRING` (EZConnect or full descriptor, so SID-style addresses work), or `HOST`/`PORT`/`SID`\|`SERVICE_NAME`; plus `USER`/`PASSWORD`                | `ALLOW_ROUTINES`, `ALLOW_DBLINKS`                                                                                                                                                                                                                 |
| `mssql`        | `CONNECTION_STRING`, or `HOST`/`PORT`/`DATABASE`; plus `USER`/`PASSWORD`, or `AUTH=azure` (Entra token for the managed identity)                            | `ENCRYPT` (default `true`), `TRUST_SERVER_CERTIFICATE`, `READ_INTENT` (`ApplicationIntent=ReadOnly`; default `true` if the connection string contains it), `ALLOW_ROUTINES`, `ALLOW_LINKED_SERVERS`                                               |
| `mysql`        | `HOST`, `USER`, and `PASSWORD` or `AUTH=azure` (Entra token for the managed identity)                                                                       | `PORT` (default `3306`), `DATABASE`, `SSL` (default `verify-full`), `ALLOW_ROUTINES`, `SSH_HOST` with the `SSH_*` keys of an SSH server to go through                                                                                                                                                          |
| `cosmos`       | `CONNECTION_STRING`, or `ENDPOINT` + `KEY`, or `ENDPOINT` + `AUTH=azure`                                                                                    | `DATABASE` (default database), `MAX_RU_PER_SEC` (throughput budget for queries), `LOW_PRIORITY` (use priority-based execution if enabled on the account)                                                                                          |
| `blob`         | `CONNECTION_STRING`, or `ACCOUNT_URL` + `SAS`, or `ACCOUNT_URL` + `AUTH=azure`                                                                              | `CONTAINER` (default container)                                                                                                                                                                                                                   |
| `loganalytics` | `WORKSPACE_ID`, or `RESOURCE_ID` (e.g. an App Insights resource, which scopes queries to it), or `DISCOVER=true` (every workspace the identity may read, §5.7); `AUTH=azure`                                                  | `DEFAULT_TIMESPAN` (default `P1D`), `ALLOW_CROSS_RESOURCE` (`false` keeps queries in this workspace; §7.3)                                                                                                                                                                                                                |
| `resourcegraph` | `AUTH=azure` (always Entra)                                                                                                                                | `SUBSCRIPTIONS` or `MANAGEMENT_GROUPS` (the scope of every query; default: every subscription the identity may read), `ENDPOINT` (default `https://management.azure.com`), `SECRETS_QUERY` (a query whose result holds the secrets of the source; they are taken out of every result, §7.7) |
| `redis`        | `URL` (`rediss://…`), or `HOST`/`PORT`/`USERNAME`/`PASSWORD`/`TLS`; or `HOST` + `AUTH=azure` (Entra token, for Azure Cache for Redis / Azure Managed Redis) | `DATABASE` (index, standalone only), `CLUSTER` (`true` for cluster mode; `SCAN` then fans out over all shards), `READ_FROM_REPLICAS` (send reads to replicas, which reject writes), `MAX_OPS_PER_SEC` (command budget, like the Cosmos RU budget) |
| `kim`          | `URL` (origin of the KIM environment), `STAGE` (`org.solution.stage`, e.g. `acme.crm.prod`, or the stage id), `API_KEY` (a service account key, `kim_sk_…`) | `IDENTITY_URL` (origin of the instance that hosts the management stage, where the key is exchanged; default `URL`), `ALLOW_REVEAL` (allow `reveal` in queries; default `false`)                                                                   |
| `rest`         | `BASE_URL` (request paths starting with `/` are appended to it); optionally `AUTH=azure` with `AUTH_SCOPE` (Entra token for the managed identity)            | `AUTH_ORIGINS`, `ALLOW`, `ALLOW_HEADERS`, `SCRIPT`, `VAR_<NAME>`, `GUIDE`, `MAX_RESPONSE_BYTES`, `MAX_REQUESTS` (see below)                                                                                                                       |
| `sftp`         | `HOST`, `USER`, and `PASSWORD` or `PRIVATE_KEY` (with `PASSPHRASE`); `HOST_KEY`, the fingerprints (`SHA256:…`) of the server's host key, without which the source does not start | `PORT` (default `22`), `ROOT` (default: the directory the server puts the user in), `MAX_DEPTH` (default `32`), `MAX_ENTRIES` (default `1000000`), `LEGACY_ALGORITHMS` (also offer old key exchanges, ciphers and MACs), `TRUST_ANY_HOST_KEY` (tests only, instead of `HOST_KEY`) |

`AUTH=azure` uses `DefaultAzureCredential`. In Azure that is Periscope's managed identity; locally it is `az login`.

**`rest` sources** are configured with these keys:
- **`AUTH=azure`, `AUTH_SCOPE`, `AUTH_ORIGINS`:** Periscope signs every request to the origin of `BASE_URL` in as its own identity, with an Entra token for `AUTH_SCOPE` (`api://<client-id>/.default`, `https://<host>/.default`). `AUTH_ORIGINS` names further origins that get the same token; without it, a request or redirect to another origin that `ALLOW` admits goes without. The token never travels over plain `http`, except to `localhost` (§7.1 C).
- **`ALLOW`:** the requests Periscope may send, as `METHOD pattern` rules separated by commas or line breaks (default `GET /**`). A pattern is a path under `BASE_URL` (`GET /items/**`) or an absolute URL for another origin (`GET https://files.example.com/**`). `*` matches within one path segment and `**` across segments; a pattern without wildcards matches exactly. `HEAD` is allowed wherever `GET` is. Rules hold no query string.
- **`ALLOW_HEADERS`:** headers agents may set, besides `accept`, `accept-language`, `content-type`, `if-none-match` and `if-modified-since`.
- **`SCRIPT`:** an ES module with any of three exports, all optional:
  - `check(request, context)` runs for every request and rejects it by throwing. It runs before `prepare` and sees the request as the agent wrote it: the body is unchanged, except that `CRLF` line breaks arrive as `LF`.
  - `prepare(request, context)` runs before every request is sent. It adds credentials and headers, changes the request in place or returns a new one.
  - `transform(response, context)` gets every response as a standard fetch `Response`. It returns the documents, or `{ documents, next }`, where `next` is the request to send after it (the next page, or the same request again after signing in anew).

  A request is `{ method, url, headers, body }`, with lower-case header names and a string body. Every hook gets `context.vars`, `context.fetch` and `context.signal`. `transform` also gets `context.request`, the request the response answers before `prepare`, and `context.file(url, name?, size?)`, which returns a file link for a `GET` URL (§6.1), exported under `name` (default: the URL's last path segment); `size`, if known, counts into the result's `blobBytes`. The module scope is the script's memory: a token kept there lasts until the process restarts and is separate per replica.
- **`VAR_<NAME>`:** values for the script, as `context.vars.<NAME>`: sign-in URLs, user names, passwords, client secrets. All are treated as secrets.
- **`GUIDE`:** usage notes for agents (endpoints, paging, what fields mean), returned when the source is described (§5.1). `DESCRIPTION` stays the short summary at the start of the tool's description.
- **`MAX_RESPONSE_BYTES`:** the largest response body Periscope reads into memory (default 64 MiB). Linked files stream and are not limited by it.
- **`MAX_REQUESTS`:** the most requests one query may send; pages and retries count, redirect hops do not (default 1000).

A script that signs in with a password grant, keeps the token and pages through `{ results, page, pages }`:

```js
let token;

export async function prepare(request, { vars, fetch }) {
    if (!token || Date.now() > token.renewAt) {
        const response = await fetch(vars.TOKEN_URL, {
            method: 'POST',
            headers: { authorization: `Basic ${btoa(`${vars.CLIENT_ID}:${vars.CLIENT_SECRET}`)}` },
            body: new URLSearchParams({ grant_type: 'password', username: vars.USERNAME, password: vars.PASSWORD }),
        });
        const body = await response.json();
        token = { value: body.access_token, renewAt: Date.now() + body.expires_in * 500 };
    }
    request.headers.authorization = `Bearer ${token.value}`;
}

export async function transform(response, { request }) {
    if (response.status === 401) {
        token = undefined;
        return { next: request };
    }
    const body = await response.json();
    const url = new URL(request.url);
    url.searchParams.set('page', String(body.page + 1));
    return { documents: body.results, next: body.page < body.pages ? { ...request, url: url.href } : undefined };
}
```

### 4.3 Example (Terraform, Azure Container App)

```hcl
env = [
  { name = "PERISCOPE_TRANSPORT",             value = "http" },
  { name = "PERISCOPE_PUBLIC_URL",            value = "https://periscope.example.com" },
  { name = "PERISCOPE_AUTH_TENANT_ID",        value = data.azuread_client_config.current.tenant_id },
  { name = "PERISCOPE_AUTH_CLIENT_ID",        value = azuread_application.periscope.client_id },
  { name = "AZURE_CLIENT_ID",                 value = azurerm_user_assigned_identity.periscope.client_id },
  { name = "PERISCOPE_RESULTS_ACCOUNT_URL",   value = azurerm_storage_account.periscope_results.primary_blob_endpoint },
  { name = "PERISCOPE_RESULTS_CONTAINER",     value = "results" },
  { name = "PERISCOPE_SIGNING_KEY",           secret_name = "periscope-signing-key" },
  { name = "PERISCOPE_ARTIFACT_HOSTS",        value = "https://lighttable.example.com" },

  { name = "PERISCOPE_SOURCE_N",              value = "4" },

  { name = "PERISCOPE_SOURCE_0_NAME",         value = "appdata" },
  { name = "PERISCOPE_SOURCE_0_TYPE",         value = "cosmos" },
  { name = "PERISCOPE_SOURCE_0_ENDPOINT",     value = azurerm_cosmosdb_account.main.endpoint },
  { name = "PERISCOPE_SOURCE_0_AUTH",         value = "azure" },
  { name = "PERISCOPE_SOURCE_0_DATABASE",     value = "main" },
  { name = "PERISCOPE_SOURCE_0_DESCRIPTION",  value = "Application documents and processing state" },
  { name = "PERISCOPE_SOURCE_0_MAX_RU_PER_SEC", value = "2000" },

  { name = "PERISCOPE_SOURCE_1_NAME",         value = "files" },
  { name = "PERISCOPE_SOURCE_1_TYPE",         value = "blob" },
  { name = "PERISCOPE_SOURCE_1_ACCOUNT_URL",  value = azurerm_storage_account.main.primary_blob_endpoint },
  { name = "PERISCOPE_SOURCE_1_AUTH",         value = "azure" },

  { name = "PERISCOPE_SOURCE_2_NAME",         value = "logs" },
  { name = "PERISCOPE_SOURCE_2_TYPE",         value = "loganalytics" },
  { name = "PERISCOPE_SOURCE_2_WORKSPACE_ID", value = azurerm_log_analytics_workspace.main.workspace_id },

  { name = "PERISCOPE_SOURCE_3_NAME",           value = "erp" },
  { name = "PERISCOPE_SOURCE_3_TYPE",           value = "oracle" },
  { name = "PERISCOPE_SOURCE_3_CONNECT_STRING", secret_name = "periscope-erp-connect-string" }, # Key Vault reference
  { name = "PERISCOPE_SOURCE_3_USER",           secret_name = "periscope-erp-user" },
  { name = "PERISCOPE_SOURCE_3_PASSWORD",       secret_name = "periscope-erp-password" },
]
```

The Terraform module (§8.3) generates these variables from a list of source objects, so the indices and `PERISCOPE_SOURCE_N` don't need to be maintained by hand.

---

## 5. Tools

Every source is a tool of its own, named as the source. A client that lets its user switch tools on and off thereby decides source by source what an agent reaches, and the list of tools is the list of sources: there is no tool that lists them. Four more tools work on results. The source type only changes the query language and a few `options`.

| Tool                                                 | Returns |
| ---------------------------------------------------- | ------- |
| `<source>(path?, filter?)`                           | Without `query`, describes the source, inline (§5.1): without `path` how to query it and its top level, with `path` one level of its metadata. |
| `<source>(query, params?, options?)`                 | `{ resultId }`, immediately. Validation and guard errors are returned synchronously (§5.2). |
| `get_result(resultId, wait?)`                        | Status and full result metadata: schema, row counts, size, window limits, and the state of its exports (§5.3). |
| `read_result(resultId, …window)`                     | One window of the result, inline (§5.4). |
| `export_result(resultId, link, files?)`              | Writes the result, or original files it refers to, as files to an artifact (§5.5). Started locally (stdio): `directory` instead of `link`. |
| `cancel_query(resultId)`                             | Stops a running query; parts already written stay readable until the result expires. If the query has ended, stops the exports of the result that are running. |

The description of a source's tool says what an agent needs to choose it: the operator's `DESCRIPTION`, the source type and the query language. It is the same for every caller and does not change while the source's configuration stays the same, so that a client's list of tools stays the same.

A caller gets the tools of the sources they may use (§7.3). A request that carries a configuration of source groups gets one tool for each group instead (§5.7). `query` together with `path` or `filter` is rejected with `invalid_argument`, and so are `params` or `options` without `query`. An empty value (`""`, `{}`, `[]`, `null`) counts as left out.

All tools carry the MCP annotations `readOnlyHint: true` and `destructiveHint: false`, except `export_result`: it reads its source and changes nothing there, but it writes files elsewhere, so it carries `readOnlyHint: false`.

`export_result` exists where there is a place to export to: over HTTP only with `PERISCOPE_ARTIFACT_HOSTS`, in stdio mode always. The texts of the other tools mention exports only where it exists.

### 5.1 Describing a source

Called without `query`, a source's tool describes the source. It is the only call that returns data inline. That's acceptable because it returns metadata, is bounded, and works by drilling down. `filter` is a name pattern that narrows large levels; it applies to the names one level below `path`, and is at most 4,096 characters long (a longer one is refused with `invalid_argument`). A level that is listed only up to a limit says with `truncated` whether there is more than the answer shows; `filter` or a deeper `path` leads to the rest.

Without `path` the answer also carries `source`: the source's name, type and description, the query language, **dialect hints** (e.g. Oracle 19c rules, the KQL timespan default), the source's `options` and the form of its `params`, limits, active read-only layers, and credential state (`read-only verified` / `unverified` / `write-capable`; informational only). An agent calls the tool once without arguments before its first query. If the source is reachable but its top level cannot be listed, for example because the credential may read one container and not list them all, the answer still carries `source`, and `error` (code and message) in place of the listing.

The call has a time limit of 45 s that covers connecting to the source, if that is still under way, and the listing. When it is over the caller gets the error `timeout`, and requests that are still running are given up where the client library takes a signal for them (Cosmos, Blob, Log Analytics, Resource Graph, Redis, KIM, SFTP). Connecting goes on: others may be waiting for it, and the next call finds it done.

| Type           | `path` levels                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `postgres`     | (none) lists schemas → `schema` lists tables and views (row estimates, comments) → `schema.table` lists columns, types, PK/FK, indexes (including vector indexes), comments                                                                                                                                                                                                                      |
| `oracle`       | Same, via the `ALL_*` dictionary views (owner → objects → columns, constraints, indexes, comments)                                                                                                                                                                                                                                                                                               |
| `mssql`        | Same, via the `sys.*` catalog views (schemas → tables and views with row estimates from `sys.partitions` and `MS_Description` comments → columns, keys, foreign keys, indexes, view definition)                                                                                                                                                                                                  |
| `mysql`        | Same, via `information_schema` (schemas → tables and views with row estimates and comments → columns, keys, foreign keys, indexes, view definition)                                                                                                                                                                                                                                              |
| `cosmos`       | databases → `db` lists containers → `db/container` returns partition key, indexing policy, vector policy, TTL, and a **schema inferred from sample documents** (field paths, types, frequency)                                                                                                                                                                                                   |
| `blob`         | containers → `container/prefix/` lists sub-prefixes and blobs one level deep, with counts                                                                                                                                                                                                                                                                                                        |
| `loganalytics` | (none) lists tables with data in the default timespan and their row counts → `Table` returns `getschema`                                                                                                                                                                                                                                                                                         |
| `resourcegraph` | (none) lists the Resource Graph tables with what they contain → `table` lists the resource types in it with row counts |
| `redis`        | (none) returns a server summary (version, mode, keys per database, used memory) and a **key-prefix overview** from a sampled `SCAN`: prefixes split at `:`, with estimated counts and types → `prefix:` lists sub-prefixes and sample keys. At most 200 prefixes and 50 keys are listed (`truncated`), out of about 10,000 keys looked at; `complete` says whether these were all → an exact key returns type, TTL, size (`STRLEN`/`HLEN`/`LLEN`/`SCARD`/`ZCARD`/`XLEN`), encoding, memory usage, and for streams their consumer groups |
| `kim`          | (none) lists the stage's collections → `collection` (dotted alias or id) lists its sub-collections and the types of its objects with object counts (a census query `summarize n = count() by app = $::descriptor`, type titles from the type definitions) → `collection/type` lists the type's properties with shape names, args, and the required, title, sensitive and secret flags            |
| `rest`         | (none) returns the base URL, the allowed requests, the headers agents may set, and the operator's `GUIDE`                                                                                                                                                                                                                                                                                        |
| `sftp`         | (none) lists the directories and files of the root, one level deep, each directory with the number of its entries (counted up to 10,000) → `dir/sub` lists that directory the same way. At most 1,000 entries are listed per level; `counts` says how many there are                                                                                                                  |

### 5.2 Querying a source

```
<source>(query, params?, options?) → { resultId }
```

- **`query`** is SQL (Postgres, Oracle, MySQL and MariaDB), T-SQL (SQL Server), Cosmos SQL or KQL (Log Analytics, Resource Graph). For `blob` sources it is a glob or prefix relative to the container (`invoices/2026/**/*.pdf`), for `sftp` sources one relative to the root directory (`inbound/partner-a/*.csv`). For `kim` sources it is one query text in either KIM query language (§2). For `rest` sources it is one HTTP request: `METHOD URL` on the first line, optional `name: value` header lines, then a blank line and the body; a URL starting with `/` is appended to `BASE_URL`. On every source type a query is at most 100,000 characters long: a longer one is refused with `query_rejected` before a parser, a lexer or a check reads it, and the audit log notes its length instead of its text. A glob is at most 4,096 characters long (`invalid_argument`). Queries and patterns that people and agents write stay far below both.
- **`params`** are bind parameters: `$1` for Postgres, `:name` for Oracle, `@name` for SQL Server and Cosmos (an object of names to values), `?` for MySQL and MariaDB (an array of values). KIM has no bind parameters: literals are written into the query, with typed constructors such as `PreciseNumber(1.25)` or `Instant(2026-01-01T00:00:00Z)`. REST has none either: the request is the query.
- **`options`** depend on the type:

| Type                          | Options                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `postgres`, `oracle`, `mssql`, `mysql` | `explain` (the result is the execution plan instead of data)                                         |
| `cosmos`                      | `database`, `container` (required), `partitionKey`                                                            |
| `blob`                        | `container`, `tagFilter` (blob index tag expression), `include` (`metadata`, `tags`, `versions`, `snapshots`), `limit` (the listing ends with this many blobs) |
| `loganalytics`                | `timespan` (ISO 8601 duration or interval)                                                                    |
| `resourcegraph`               | (none); the scope is configured                                                                               |
| `redis`                       | `values` (with `SCAN`: also fetch each key's type, TTL and value, i.e. a key export)                          |
| `kim`                         | `snapshotId` (read at this KIM snapshot instead of the latest)                                                |
| `rest`                        | (none)                                                                                                        |
| `sftp`                        | (none)                                                                                                        |

**Synchronous checks before a result is created:** argument validation, permission checks, and the full read-only guard (§7.1), including parse errors. A rejected query fails immediately with a reason and never gets a `resultId`. Only execution errors (timeout, database error, throttling) show up later in `get_result`.

### 5.3 `get_result`

```
get_result(resultId, wait?) → metadata
```

`wait` long-polls for at most **10 s** until the status changes, so the agent doesn't need many polling calls on long jobs. It is deliberately capped low: a waiting request transfers no data, and no connection should sit idle longer than that (§8.2). The response is always bounded in size. Once the result has data, it contains everything needed to plan `read_result` windows and to decide on an export:

```json
{
    "resultId": "r_7Hq2kV…",
    "status": "succeeded",
    "source": "appdata",
    "createdAt": "2026-10-22T14:03:11Z",
    "completedAt": "2026-10-22T14:09:47Z",
    "expiresAt": "2026-10-23T14:09:47Z",

    "rowCount": 1840233,
    "availableRows": 1840233,
    "schema": {
        "columns": [
            { "name": "id", "type": "string", "sourceType": "string", "nullable": false },
            { "name": "status", "type": "string", "sourceType": "string", "nullable": true, "presence": 0.98 },
            { "name": "amount", "type": "number", "sourceType": "number", "nullable": true },
            { "name": "createdAt", "type": "datetime", "sourceType": "string", "nullable": false }
        ]
    },

    "window": { "maxRows": 500, "maxBytes": 65536, "maxValueChars": 2000 },

    "content": {
        "format": "ndjson",
        "compression": "gzip",
        "fileCount": 25,
        "bytes": 412337911
    },

    "exports": [
        {
            "exportId": "e_4Kd9x…",
            "status": "running",
            "startedAt": "2026-10-22T14:12:30Z",
            "progress": { "files": 3, "bytes": 35204411 },
            "total": { "files": 26, "bytes": 412339954 }
        }
    ],

    "stats": { "elapsedMs": 396112, "sourceCost": { "ru": 18234.2 } },
    "error": null
}
```

| Field                                  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                               | `queued`, `running`, `succeeded`, `failed`, `cancelled` or `expired`                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `rowCount`                             | Total rows, known once `succeeded`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `availableRows`                        | Rows already materialized. They can be read with `read_result` while the query is still running.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `schema`                               | **SQL and KQL:** exact column names and types from the source. **Cosmos, KIM, REST, and blob and file listings:** inferred while materializing, with field paths, types and `presence` (share of rows that have the field). `sourceType` is the native type; `type` is the normalized type. Parquet results also carry `parquetType`, the exact stored type. For very wide schemas (e.g. heterogeneous Cosmos documents), only the first 200 columns are inline (`schemaTruncated: true`); an export contains the full schema in its manifest. |
| `window`                               | Limits for `read_result`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `content.format`                       | Fixed per source type (§6.1): `parquet` for Postgres, Oracle, SQL Server, MySQL and Log Analytics; `ndjson` with `compression: gzip` for Cosmos, Resource Graph, Redis, KIM, REST, and blob and file listings. |
| `content.fileCount`, `content.bytes`   | Number of parts and their total size, exactly as stored and as an export writes them. This lets the agent decide whether to export at all. |
| `exports`                              | The exports of the result; absent without any. First the one that runs, or else the latest, in detail; then up to ten more in short, the running before the ended and the later before the earlier. `moreExports` counts the rest. While one runs, `progress` and `total` count files and bytes. One that has succeeded names its `artifact` (`id`, `version`, `address`) or `directory`, one that is `failed`, `cancelled` or `unconfirmed` (§5.5) the `error`. `paths` are the names original files were given (§5.5), at most 50 here; `morePaths` counts the rest. The link of an export never appears. |
| `stats.sourceCost`                     | Source-specific cost: Cosmos RUs, KIM queries and REST requests sent, rows scanned where available                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `error`                                | For `failed`: a code, a message, and whether partial data is available                                                                                                                                                                                                                                                                                                                                                                                                                                               |

For blob, SFTP, KIM and REST results, `content` also contains `blobCount` and `blobBytes`: the number and total size of the referenced blobs or files, offloaded KIM contents or linked REST responses (as far as the API reported their size).

A blob listing that ended at the `limit` of its query says `limitReached`: the source may hold more blobs that match.

While `running`, the response contains `progress` (`rows`, `bytes`, `files`, elapsed time) and all metadata known so far. Once the query has ended, `wait` waits for the end of a running export instead.

`get_result` reports what is stored, on every replica alike: a status and its manifest are reported only once they have been written to the result store, so a `succeeded` result can be exported at once, on any replica. `progress` is stored with each completed file and every 5 s.

### 5.4 `read_result`

```
read_result(resultId, offset?, limit?, columns?)           # rows of any result
read_result(resultId, file, lineOffset?, lineLimit?)       # blob, SFTP, KIM and REST results: a referenced text file
read_result(resultId, file)                                # blob, SFTP, KIM and REST results: a referenced image
```

- **Rows:** returns columns plus row arrays, which uses far fewer tokens than an array of objects:

  ```json
  { "columns": ["id", "status", "amount"], "rows": [["a1", "open", 12.5], …],
    "offset": 0, "nextOffset": 500, "status": "succeeded", "rowCount": 1840233, "truncatedValues": 3 }
  ```

  - `columns` projects to a subset of columns or JSON paths (Cosmos), for narrower windows: at most 500 of them, of at most 256 characters each. A call beyond that is refused by the tool's schema before anything is read.
  - Windows are capped by `window.maxRows` and `window.maxBytes`, whichever comes first.
  - Long values are truncated to `maxValueChars`, and vectors are shown as `<vector dim=1536>`. The response counts how many values were truncated. Exports always contain the full values.
  - Windows can be read while the query is still running, up to `availableRows`. A window beyond that returns the current `status` and no rows, with `nextOffset` set to read from again; before the first rows of a Cosmos, Redis, KIM or blob result, `columns` is empty, as the schema is not inferred yet.
- **Text files** in a `files` result are read by line range, with the same byte cap. A line index makes this fast even for large files (§6.2).
- Windows on large results stay cheap: a window typically costs one small ranged read in the result store (§6.2).
- **Images** in a `files` result come back as MCP image content, up to a size limit.
- **Other binary content** (PDF, archives, Office documents) can't be read inline, only exported.

### 5.5 `export_result`

```
export_result(resultId, link, files?)          # over HTTP: to an artifact in Lighttable
export_result(resultId, directory, files?)     # started locally (stdio): to a directory of the computer
```

- **`link`** is the upload link of an artifact, `https://<host>/l/<token>`, which the agent gets from Lighttable when it creates an artifact or a new version of one. A link works for one export, for at most one hour, and only if its host is one of `PERISCOPE_ARTIFACT_HOSTS`. It must be made without `keep_files`: a link that already holds files is refused.
- **`directory`** is an absolute path of a directory that is empty or does not exist yet. In stdio mode with `PERISCOPE_ARTIFACT_HOSTS` both ways work, and a call names exactly one.
- **Without `files`** the whole result goes out: every part exactly as stored, and a `manifest.json` that describes them (§6.4).
- **With `files`** the named original files go out instead: up to 200 `file` values of rows, verbatim (blob, SFTP, KIM and REST results). They are read from the source at that moment, pinned as described in §6.1, and get readable names: the last segment of their name at the source, with an extension from the media type if it has none, and a number if two would be the same (`report (2).pdf`). `paths` in the answer lists the names in the order of `files`.
- **Only a query that has ended** can be exported. One that failed or was cancelled can, too, if it has left parts; the manifest then says so.
- **The answer** is the export as in `exports` of `get_result`. The call waits up to 10 s; an export that takes longer is reported as `running` and goes on in the background. `get_result` follows it, `cancel_query` stops it.
- **Too large:** the limits of the artifact are asked for before anything is uploaded. An export over them fails with `too_large`, the sizes and the advice to narrow the query.
- **A failed export** leaves no artifact version anybody could see, and in a directory none of its files. It is started again with a new upload link.
- **Nothing foreign:** right before it completes the version, an export compares the files the link holds, by path and checksum, with those it has uploaded, and completes it with the digest of what it compared, which Lighttable checks once more. If something else used the link at the same time, the export fails.
- **`unconfirmed`** is an export that has written all its files and never learned whether the version was completed: Lighttable did not answer, refused the repetition of a request it had not answered, or the replica stopped at that moment. The agent looks at the artifact before it exports again.

### 5.6 Typical agent flow

```
appdata()                                                     → how to query it (cosmos), its databases
appdata(path: "main/claims")                                  → partition key, inferred schema
appdata(query: "SELECT * FROM c WHERE c.year = @y",
        params: { "@y": 2026 }, options: { "container": "claims" }) → r_7Hq2kV
read_result("r_7Hq2kV", limit: 20)                            → first rows, while still running
get_result("r_7Hq2kV", wait: 10)                              → succeeded, 1.8M rows, 25 files, 412 MB
                                                              → in Lighttable: create an artifact, get its upload link
export_result("r_7Hq2kV", link: "https://lighttable.example.com/l/…")
                                                              → running, 3 of 26 files
get_result("r_7Hq2kV", wait: 10)                              → export succeeded: artifact, version 1
                                                              → in Lighttable: fetch the files into the sandbox
duckdb -c "SELECT status, count(*) FROM read_json('part-*.ndjson.gz') GROUP BY 1"
```

For a Postgres, Oracle, SQL Server, MySQL or Log Analytics result, the same flow yields `part-*.parquet`, read with `read_parquet('part-*.parquet')`.

### 5.7 Sources with members, and source groups

**A source may stand for many.** A source adapter can list *members*, each with a stable id, a readable unique name and a description; `describe`, `validate` and the query then take the member as an argument, and there is no adapter per member. A `loganalytics` source with `DISCOVER=true` is such a source: its members are the Log Analytics workspaces Periscope's identity may read, listed through Azure Resource Graph when they are needed and held for a minute; nothing is stored. The list holds the first 1000 and says when there are more. A member beyond it is still found by its id: a second fixed query names the ids it asks for, and only ids of a strict form get into it. No setting filters them: the identity's rights decide what is found.

Such a source is still one tool. `member` names the member a call is for, by its name or id; without arguments the tool lists the members, narrowed by `filter`. A list that was cut off says so (`truncated`), and a member beyond it is named by its id. The tool's description does not depend on the members, so the list of tools stays the same while workspaces come and go.

**Source groups.** One server often serves consumers that should each see a selection of its sources. Periscope implements the MCP extension `io.github.coreprocess/configuration` for this ([configuration-extension.md](configuration-extension.md)): a host shows a page that Periscope brings along, a person forms groups of sources on it, and the host keeps the resulting configuration and sends it in the `_meta` of every request. Periscope stores nothing and reads only the request at hand:

| The request carries                 | Periscope offers                                                                                         |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------- |
| a configuration                     | one tool for each group, named as the group, and the tools for results                                   |
| the mark of a host that configures  | `get_configuration_options`, `validate_configuration` and the page (an MCP App), and nothing else       |
| neither                             | a tool for each source, as described above; with `PERISCOPE_CONFIGURATION=required` nothing at all       |

- A group's tool lists its sources when called without arguments; `source` names one of them, a member as `<source>/<member>`, and the other arguments go to that source as they are.
- A group holds a fixed source, a discovering source as a whole (with the members it finds later), or single members of one by their ids.
- A group can also take sources by a rule, without naming them: every source of the server, the ones of some types or with some labels (`LABELS` of a source), or all but those, without the ones it leaves out. A source that is added to the server later joins such a group by itself; a discovering source is taken as a whole.
- What a list of tools says comes from the configuration and the server's settings alone, never from what a source finds, so the same configuration gives the same list, also while a source cannot be reached.
- A configuration that cannot be read is refused with a JSON-RPC error that carries a marker for the host; an entry that names what does not exist, or what the caller may not use, is left out.
- A configuration selects; it grants nothing (§7.3).

The server is built for each request (stateless Streamable HTTP), and the configuration is read from the request's body before the tools are registered. Over `stdio` there is no extension.

---

## 6. Results and exports

### 6.1 Result model

Every query produces a **result**, materialized in the result store:

```
results/<resultId>/
  manifest.json                format, schema, parts
  state.json                   job state: creator, query hash, heartbeat, stats
  part-0000.parquet            (or part-0000.ndjson.gz, depending on the source type)
  part-0001.parquet
  …
  index/part-0000.json         block index of an NDJSON part (§6.2)
  index/files/….json           line index for referenced text files, built on first use (§6.2)
  exports/<exportId>.json      state of an export: progress, outcome, where it went (never its link; §6.3)
```

The manifest also records the result's *scope*: the member the query ran in, if its source has members, and the other workspaces a Log Analytics query named, or that nothing limited what it named. The configuration of a later request is checked against it (§7.3).

All of it is internal. An export copies the parts and writes a manifest of its own (§6.4). Rows of blob results refer to the blobs of the source by a `file` value (`files/…`), those of SFTP results to the listed files, KIM results to their offloaded contents, and REST results to their binary responses. A reference is signed for its one result, so it leads only to what the query has listed; `read_result` and `export_result` take it. The contents stay in the source and are never copied into the result store.
- **Parts** are written as the query streams. Each part is a **self-contained file**, closed at about `PERISCOPE_RESULTS_PART_BYTES` (stored size, 16 MiB by default) and recorded in the manifest with its row range, size and checksum. That's what makes reading during execution and paging by offset possible. Most results consist of a single part.
- **No part exceeds 30 MB** with the default size, so that an agent can load each one into a sandbox that takes files up to that size. A part that is full closes within a batch of rows, the first one included, and exceeds its target by at most a row group and two slices of rows (Parquet, together about 12 MiB) or a block (NDJSON, about 1 MiB), even if nothing can be compressed. A row of 4 MiB or more that could take the open part beyond its target begins a new one. Only a single row that is larger itself makes a larger part.
- **The first part closes early**, after a few thousand rows or a few seconds, whichever comes first. The first rows of a long-running query are then readable almost immediately. Later parts close by size only, so slow queries don't produce many tiny parts.
- **Formats: exactly one per source type, with no format option.**

  | Source type                                   | Format                                                               | Why                                                                                                                                                                                                                                                                    |
  | --------------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `postgres`, `oracle`, `mssql`, `mysql`, `loganalytics` | **Parquet**, ZSTD-compressed                                     | The result schema is known from the driver metadata before the first row, so typed columns can be written directly. DuckDB, pandas and polars read Parquet natively and fast. |
  | `cosmos`                                      | **NDJSON**, block-compressed gzip, one document per line             | Documents are heterogeneous and nested. NDJSON keeps them exactly as stored, and `jq`, DuckDB `read_json` and pandas handle it directly.                                                                                                                               |
  | `blob` (listing)                              | **NDJSON**, block-compressed gzip, one blob per line                 | Metadata and tags are free-form maps.                                                                                                                                                                                                                                  |
  | `blob` (contents)                             | **Referenced in place** in the source, never copied                  | Read unchanged from the source (see blob results below).                                                                                                                                                                                                             |
  | `sftp` (listing)                              | **NDJSON**, block-compressed gzip, one file, directory or link per line | Rows differ by kind: files carry a reference, links their target.                                                                                                                                                          |
  | `sftp` (contents)                             | **Referenced in place** on the server, never copied                  | Read from the server on demand (see SFTP results below).                                                                                                                                                                     |
  | `redis`                                       | **NDJSON**, block-compressed gzip                                    | Redis values have different shapes per type (strings, hashes, lists, sets, sorted sets, streams, JSON).                                                                                                                                                                |
  | `kim`                                         | **NDJSON**, block-compressed gzip, one document per record or object | KIM sends no column types before the rows, withheld fields are left out of records, and aggregates can mix numbers and decimal strings in one column. Offloaded contents are referenced in place (see KIM results below).                                              |
  | `resourcegraph`                               | **NDJSON**, block-compressed gzip, one document per row              | Rows carry nested objects (`properties`, `tags`, `identity`) whose shape differs per resource type.                                                                                                                                                                  |
  | `rest`                                        | **NDJSON**, block-compressed gzip, one document per JSON element     | API responses are JSON of any shape. Binary responses are referenced and fetched again on read (see REST results below).                                                                                                                                               |

  `read_result` always returns the compact columns-plus-rows format, regardless of the stored format.
- **Parquet type mapping** (tabular sources). The mapping is defined once per source type and documented:
  - Integers, floats, booleans, strings, dates and timestamps map to their Parquet logical types (timestamps normalized to UTC).
  - Exact decimals with known precision (`numeric(p,s)`, Oracle `NUMBER(p,s)`, SQL Server `decimal(p,s)`) become `DECIMAL(p,s)`. Unconstrained `numeric` / `NUMBER` becomes `DECIMAL(38,s)` when it fits, otherwise a string, so values never silently lose precision. SQL Server `money` becomes `DECIMAL(19,4)` and `smallmoney` `DECIMAL(10,4)`.
  - SQL Server `bigint` becomes INT64. `datetime2` and `datetimeoffset` keep microseconds (their 100 ns ticks are truncated to microseconds), and `time` becomes a string with 7 fractional digits.
  - MySQL and MariaDB values are converted from the text the server sends, never through a JavaScript number: `BIGINT` becomes INT64, `BIGINT UNSIGNED` `DECIMAL(20,0)`, and `DECIMAL(p,s)` stays `DECIMAL(p,s)` up to 38 digits and becomes a string beyond (MySQL allows 65). `BIT` becomes binary, `TIME` (which ranges to ±838 hours) a string, `ENUM` and `SET` strings, `JSON` a string with the JSON logical type (MariaDB stores JSON as text and reports it as such). Text of any character set arrives as UTF-8. `DATETIME` is a timestamp without a zone, `TIMESTAMP` one in UTC. A date no calendar has (`0000-00-00`, a month or day `00`) fails the query with the column's name and the advice to select it as text; it never becomes NULL or another date.
  - `json`/`jsonb` and KQL `dynamic` become strings with the JSON logical type.
  - Arrays and pgvector `vector` become lists.
  - `bytea`/`RAW`/`BLOB`/`varbinary` become binary, and `CLOB` becomes a string.
  - Intervals, ranges and other exotic types become strings.
  - Reader note for agents: polars reads JSON-typed columns as binary, so they need a cast to string. DuckDB and pyarrow read them as text.
- **`explain` results** are Parquet with a single text column (one plan line per row). For SQL Server it is the estimated plan from `SET SHOWPLAN_TEXT`: the statement is compiled, not executed, and the login needs the `SHOWPLAN` permission. For MySQL and MariaDB it is the server's `EXPLAIN` of the statement, with the columns the server gives it.
- **Blob results:**
  - **The result is the listing:** one row per selected blob, with name, size, content type, last modified, ETag (and version ID or snapshot if included), and metadata and tags if requested.
  - **Contents are referenced, not copied.** Every row carries a `file` value. `read_result` takes it for text and image windows, `export_result` to export the blob. Both read straight from the source storage account through the read-only client. Blobs that already exist are never duplicated, the result is complete as soon as the listing is, and the result store only holds the listing and indexes.
  - **Pinned to the state at query time.** Each reference carries the blob's ETag, or its version ID or snapshot when those were listed. Periscope reads with `If-Match: <etag>`, or addresses the exact version or snapshot. If a blob was changed or deleted after the query, reading or exporting it fails cleanly with `precondition_failed` or `not_found`, so the data can never silently differ from the listing. Re-running the query gives a fresh listing. With blob versioning enabled on the account, references to versions stay valid even after the blob is overwritten.
- **SFTP results:**
  - **The result is the listing:** one row per file, directory and link the pattern matches, with `path` (relative to the root), `name`, `kind` (`file`, `directory`, `symlink`, `other`), `size` and `modified`. Names are kept as the server sends them, umlauts and spaces included; a name whose bytes are not UTF-8 is listed with `unreadableName: true` and cannot be read.
  - **The walk.** A query starts at the deepest directory its pattern names and enters only directories the pattern can match, depth first, in the pages the server sends (OpenSSH: 100 entries each), so a directory with hundreds of thousands of entries is never held in memory. It fails with `limit_exceeded` when it would enter a directory deeper than `MAX_DEPTH` below the root or has read more than `MAX_ENTRIES` entries; the error names the limit. A directory that the server's user may not list appears as a row with `unreadable: true`, so the result says where it is incomplete; one that disappears during the walk is left out.
  - **Links** are listed with `target` (the path under the root they lead to) and `targetKind`, and take the size and time of their target. A link to a directory is entered, a link to a file gets a reference, in both cases only if the target lies under the root. A link that leads out of the root or nowhere has `target: null` and is not followed, and a link that leads back to a directory the walk is in, directly or through other links, is listed and not entered again (§7.1 A).
  - **Contents are referenced, not copied,** like blob contents: every file row carries a `file` value for `read_result` and `export_result`, read from the server through the read-only client with ranged reads. The content type is derived from the file name's extension, since SFTP stores none.
  - **Pinned to the state at query time** as far as SFTP allows: a reference carries the file's size and modification time, and a read fails with `precondition_failed` if either differs, or `not_found` if the file is gone. A file rewritten with the same size within the same second goes unnoticed.
- **Redis results:**
  - **Single commands** produce rows that follow the reply shape:
    - a scalar becomes one row `{value}`
    - an array becomes one row per element `{index, value}`
    - hash replies become `{field, value}`
    - sorted sets `WITHSCORES` become `{member, score}`
    - stream entries become `{id, fields}`
  - **`SCAN`** (and `HSCAN`/`SSCAN`/`ZSCAN`) is iterated to completion: in cluster mode across all shards, throttled by `MAX_OPS_PER_SEC`.
    - **Rows:** one per key `{key}`. With `values: true` they become `{key, type, ttl, value}`, where `value` is a string, object (hash), array (list, set), `[{member, score}]` (sorted set), `[{id, fields}]` (stream) or parsed JSON (RedisJSON).
    - **Chunked fetching.** Large collections are fetched in chunks (`HSCAN`/`SSCAN`/`ZSCAN`, `LRANGE` and `XRANGE` ranges), never with one huge blocking command.
    - **Binary values.** Strings that aren't valid UTF-8 are base64-encoded and marked `"encoding": "base64"`.
    - **Duplicates.** `SCAN` can return a key twice. Periscope removes duplicates within a bounded memory budget, and flags the result with `mayContainDuplicates` if the key set is larger than that.
- **KIM results:**
  - **Record queries** produce one document per record, as KIM returns it. Withheld values are left out, and values KIM offloads (large text, bytes) arrive as `null`.
  - **Node queries** produce one document per object:
    - `url`, `version` and `classes` (plus `archived`, `anonymized` or `deleted` when set)
    - `values`: the picked values, nested, in KIM's object format
    - `shapes`: the shape of every picked path (`{"amount": "PreciseNumber"}`)
    - `withheld`: the paths KIM did not disclose, with the reason (`sensitive`, `secret`, `permission`, `anonymized`, …)
    - `files`: offloaded `Text`, `Bytes`, `Json` and `RichText` contents, each as a signed `files/…` reference with its size
    - `related`: the nodes of other objects that the `pick` reached through reference crossings, by object URL
  - **Offloaded contents are referenced, not copied,** like blob contents. Each link is pinned to the object version (`v~<version>`), and Periscope reads it from KIM's Bytes API (`/bytes/<stage>/<collection>/<object>@<version>/<path>`) with Range, so text and image windows work as for blobs. The media type of a `File` object's content is read from its `mediaType` sibling.
  - **Paging.** KIM keeps no server-side cursor, returns at most 500 entries per window, and caps every answer at a 4 MiB result budget. Periscope therefore pages itself:
    - **Record queries:** Periscope appends `first <n> skip <m>`.
    - **Node queries without a window:** Periscope inserts `first <n> after (<anchors>, "<position>")`. The anchors are the last object's order keys, spelled as constructors in their own comparison domain (`Instant(2026-01-21T20:00:00Z)`, `PreciseNumber(1500.00)`); a bare string would compare as text. The order-key fields are added to `pick`, so their values are in the answer. Only plain `$.field` keys and `$::position` can be anchored; other orderings need a written window or a record query.
    - **A written window** (`first`/`last N`) and an `at` query are sent once, as written.
    - **Result budget.** When KIM answers `resultBudget`, the page size halves until the page fits.
- **REST results:**
  - **Without a `transform`:** a JSON array becomes one document per element and any other JSON value one document. A text response becomes `{ text }`, a `HEAD` response `{ status, contentType, size }`. Binary content of a `GET` becomes `{ contentType, size, file }`; binary content of another method can't be fetched again and fails the query. A response outside 2xx fails the query with its status and the start of its body.
  - **With a `transform`:** the documents it returns, page by page. Its `next` request is sent after it, until it returns none or `MAX_REQUESTS` is reached.
  - **Binary responses are referenced, not copied.** A link holds the URL, signed and bound to the result like a blob link. Reading it fetches the URL again through the wire guard and `prepare` (§7.1 C), signed in with the identity's token where `AUTH=azure` applies to its origin, with a Range request; if the API ignores Range, Periscope skips to the requested bytes itself. A link is not pinned: the content may have changed since the query. `transform` links any allowed `GET` URL with `context.file(url, name?, size?)`, for instance the download URL in a file's metadata, under the file's real name; a `size` is signed into the link (`z~<size>`). Content always streams through, nothing is buffered. Its size comes from `Content-Length`; without one, from the link, or else from a first fetch that only counts the bytes, remembered per URL (at most 1,000). Content without a length is held to that size byte for byte: more or fewer bytes abort the transfer, so a changed file never passes as complete. Without a `transform`, a link is named after the response's `Content-Disposition`, or else the URL's last path segment.
- **Consistency:**
  - **Postgres:** the query runs in a single `REPEATABLE READ READ ONLY` transaction, so the result is one snapshot.
  - **Oracle:** `SET TRANSACTION READ ONLY` gives read consistency across the whole query. Very long queries risk ORA-01555 (snapshot too old).
  - **SQL Server:** the query runs in a `SNAPSHOT` transaction when the database allows snapshot isolation, so the result is one snapshot; otherwise in `READ COMMITTED`. The transaction is always rolled back.
  - **MySQL and MariaDB:** the query is one statement in a `READ ONLY` transaction, which InnoDB reads at one snapshot. Tables of engines without transactions (MyISAM) are read as they are while the statement runs.
  - **KIM:** every page is read at one snapshot, pinned from the first answer (`clock.snapshot.to`, sent as `snapshotId` with every following page) or given with the `snapshotId` option, so the result is one snapshot.
  - **Cosmos, Log Analytics, Resource Graph, Redis, REST and SFTP** have no cross-page snapshot. Results reflect the data at the time each page, or each directory, was read.

### 6.2 Physical layout and random access

Results are **compressed at rest and exported exactly as stored**. Each format is laid out so that `read_result` can jump to any row with one small ranged read from the result store, without decompressing whole files. An export only copies bytes.

**NDJSON: block-compressed gzip**
- **Blocks.** A part is a sequence of **independent gzip members ("blocks")**. A block holds about 1 MiB of uncompressed NDJSON, or at most 10,000 rows, whichever comes first. A row is never split across blocks. A single row larger than the block size (e.g. a Cosmos document near the 2 MB limit) gets a block of its own.
- **It's standard gzip.** Concatenated gzip members are valid gzip (RFC 1952), so the file is an ordinary `.ndjson.gz` for every tool: `zcat`, `gzip -d`, `jq` via `zcat`, DuckDB `read_json`, pandas and Python's `gzip` module. This is the same technique as BGZF in genomics. No special reader is needed.
- **Block index.** While writing, Periscope records each block's `rowStart`, `rowCount`, `byteOffset` and `byteLength` in `index/part-NNNN.json`, written when the part closes. Per part that's rarely more than a few hundred entries. `read_result` finds its blocks with it; it is internal and not exported.
- **Cost:** each block starts with an empty compression dictionary. At ~1 MiB per block that costs a few percent of compression ratio compared with one continuous stream.

**Parquet: row groups and pages**
- **Row groups.** Parquet has random access built in. Each part has several **row groups**, targeting about 50,000 rows or ~8 MiB uncompressed, whichever comes first. The file footer records each row group's row count and byte offsets of its column chunks.
- **Page index.** The writer also emits the Parquet **page index** (column and offset index), so a reader can find the pages that contain a given row range inside a row group.
- **Page size** is about 64 KiB, so every column chunk has several pages and the page index is actually written. Writers only emit it for chunks with more than one page.
- **No extra compression.** Parquet compresses internally per page (ZSTD), so it needs no outer compression.

**Text files in blob contents**

Blob contents stay in the source (§6.1). For text content types, Periscope builds a **line index** (the byte offset of every 1,000th line) **on the first line window** a caller requests for that blob. It streams the blob once from the source, pinned to its ETag, and stores the index under `index/files/…`. Later line windows on large log or CSV files then need one ranged read against the source as well. Files on an SFTP server and offloaded KIM contents get the same line index, read pinned to their size and modification time or to the object version. Binary files get no index. They can only be exported, except images (§5.4).

**How `read_result(offset, limit)` resolves a window**
1. The manifest's part list (`rowStart`, `rowCount`) gives the part that holds `offset`.
2. Within the part:
   - **NDJSON:** binary-search the block index for the block, then do **one ranged read** of that block from the result store. Decompress about 1 MiB, skip to the row, and continue into following blocks or parts until `limit` or the byte cap is reached.
   - **Parquet:** read the footer with one ranged read of the file tail, pick the row group (and pages, via the page index), then read **only the column chunks for the requested `columns`**.
3. Project the columns, truncate long values, and return the rows.

Replicas cache block indexes and Parquet footers in a small in-memory LRU, so consecutive windows usually cost a single ranged read. Typical windows touch 1–2 blocks or one row group, no matter how large the result is.

**Sizes**
- `PERISCOPE_RESULTS_PART_BYTES`, `MAX_RESULT_BYTES` and `content.bytes` all refer to **stored, compressed** bytes: exactly what an export writes and what lands on the agent's disk.
- Block size and row-group size are internal defaults, documented but not configurable at first.

### 6.3 Execution

- **Jobs** run in the replica that accepted the query. `state.json` holds a heartbeat. If a replica dies, the result reads as `failed` (with partial data, if any) once the heartbeat is 30 s old, and the agent can re-run the query. A running replica stores that outcome with a sweep (every ten minutes) once the heartbeat is five minutes old, and writes the query's `query.end` to the audit log; the longer wait keeps it from overwriting what a replica that is only slow would still store. A replica that shuts down (SIGTERM) takes no new queries, fails its running jobs at once with code `internal`, including one that is just starting, and waits up to 5 s until their final manifests are stored, so `get_result` reports the restart right away. The sweep deletes only what has expired: a result it cannot read at the moment is left for the next sweep, and so is a query that has stored its state but not yet its manifest. A manifest cut off by a crash counts as none.
- **Exports are jobs like queries.** An export runs in the replica that accepted it and keeps its state under `exports/`: a heartbeat every 5 s, progress, and how it ended. Every replica reports it from there, and a cancellation reaches it over a marker, as for queries. Its link is only in the memory of the replica that runs it, so no other replica can take it over: when a replica dies, its exports read as `failed` after 30 s, the sweep stores that and writes the `export.end`, and the agent exports again to a new link. Before an export completes the version, it notes that in its state; one whose replica dies after that reads as `unconfirmed` instead. How an export ended is stored before it is reported and audited, and tried again until the store takes it. The sweep closes an export only if its state is still the one it has read; a replica that was cut off from the store for longer than that corrects the outcome when the store is back, and writes a second `export.end`. A shutdown fails running exports at once. An export ends after an hour at the latest, as long as a link works. The sweep keeps a result that has expired until its exports have ended.
- **Long-running queries** are bounded by `MAX_QUERY_DURATION` and `MAX_RESULT_BYTES` per source. They are independent of HTTP and MCP request timeouts.
- **A job never waits for its source to stop.** When a query is cancelled, reaches its maximum duration or is interrupted by a shutdown, the source is told to stop (below), and the job ends in the same moment: it stores `cancelled` or `failed` and writes its `query.end`, whether or not the source's client reacts. A client that ignores the abort is left behind; what it still does has no taker.
- **Per source type:**
  - **Postgres:** server-side cursor inside the read-only transaction; `statement_timeout` is set from `MAX_QUERY_DURATION`. Every query and every description holds one of at most ten connections per source; two more are kept for what a query needs while it holds its own: the names of its column types and its cancellation.
  - **Oracle:** `queryStream` with a large fetch array size; `callTimeout` per round trip.
  - **SQL Server:** a streaming request inside the transaction, paused and resumed for backpressure; its request timeout is set from the time left until `MAX_QUERY_DURATION`.
  - **MySQL and MariaDB:** every query and every description has a connection of its own, at most six per source; further ones wait. Rows are streamed, paused and resumed for backpressure. The server's own limit for a statement (`max_execution_time`, on MariaDB `max_statement_time`) is set from the time left until `MAX_QUERY_DURATION`, so the server ends a statement even when nobody tells it to. With `SSH_HOST`, each of these connections has an SSH connection of its own, which ends with it.
  - **Cosmos:** paged query iteration, parallel across feed ranges, throttled to `MAX_RU_PER_SEC` so exports don't starve the application (429s). Uses priority-based execution if `LOW_PRIORITY` is set and the account supports it.
  - **Log Analytics:** Periscope asks the service to hold a query for as long as it may still run, at most the service's own ten minutes (`Prefer: wait`). A single query is capped by the service (500,000 rows and 64 MB); over that it answers with a part of the rows and says so in an error beside them, whose reason stands in the inner error of a detail. Periscope reads the messages of an error from every level, splits such a query into time windows and writes one or more parts per window. Queries that can't be split (e.g. global aggregations) fail with `too_large` and the limit the service named. Any other error of the service is passed on as `source_error` with all its messages, the reason last. Whether a query can be split is read from its text. It cannot where the text holds a word with which the rows of a window are not the rows the whole span has for it: operators that aggregate, order, limit or number rows or compare a row with its neighbours (`summarize`, `top`, `take`, `sort`, `distinct`, `reduce`, `serialize`, `row_cumsum`, `prev`, …), operators and functions that bring in the rows of another query or of a stored function (`join`, `lookup`, `toscalar`, `invoke`, `evaluate`, the graph operators), and those whose rows no time window narrows (`range`, `print`, `datatable`, `externaldata`, `getschema`); also where the word only stands in a string or a comment, which is the safe direction (§7.3). And it cannot where a pipe stands inside parentheses, which is a query within the query (`in (Other | project Id)`, `union (T | …), (U | …)`, `mv-apply … on (… | …)`), whether or not that inner query would allow it. **Known limits of splitting:** what the text does not tell apart from a table is split like a table. That is a function stored in the workspace and called by its name (`DailyTotals`, `DailyTotals()`), which may aggregate; a table named where a list of values could stand (`where Id in (OtherTable)`); and a `let` whose value is a query that is then used by its name. For these, a result that is too large is fetched in windows whose rows may differ from the rows of the query: write such a query with `summarize` or a narrower timespan so that its result stays below the cap.
  - **Resource Graph:** pages of 1,000 rows, followed by the service's skip token. A throttled request (`429`) waits for the identity's quota to reset (`x-ms-user-quota-resets-after`, or `Retry-After`) and is retried up to five times within `MAX_QUERY_DURATION`. A query with a `take` or `limit` above 1,000 rows can't be paged; Resource Graph cuts it off, and Periscope fails it as `too_large` instead of returning a partial result. A source with `SECRETS_QUERY` reads that query first, for every query and page by page in the same way, and takes the secrets out of each page of rows before it hands the page on (§7.7).
  - **Blob:** listing via paged list or tag search. Contents are not copied (§6.1).
  - **SFTP:** every query and every file read has an SSH connection to itself, at most four per source; further ones wait. A connection that was given back whole is kept for 30 s, so reading the files of a result one after the other does not sign in again each time. A file is read with up to eight `READ` requests of 32 KiB under way at once. Small packets are sent at once (`TCP_NODELAY`): each request waits for its answer, and holding it back for a fuller packet costs 40 ms a round trip.
  - **Redis:** a single command, or a cursor loop for `SCAN` (per shard in cluster mode), throttled to `MAX_OPS_PER_SEC`. Values are fetched in pipelined batches. Large collections are fetched in chunks.
  - **KIM:** one HTTP query per page of at most 500 entries, at one pinned snapshot (§6.1); each request's timeout is the time left until `MAX_QUERY_DURATION`.
  - **Sources queried over HTTP** (Log Analytics, Resource Graph, KIM, REST) share one kind of client: it waits for the response headers, and for further body bytes, as long as the source's `MAX_QUERY_DURATION`. Node's own `fetch` gives up after 300 s without response headers, which would end a longer query with an unexplained network error instead of the source's timeout.
  - **REST:** one request at a time, the next one only after `transform` returned it, up to `MAX_REQUESTS`. Every response body is capped at `MAX_RESPONSE_BYTES`. Redirects are followed by Periscope itself, at most five hops, each one guarded (§7.1 C).
- **Limits:** concurrent queries per user, as many exports per user, result size and duration per source, and a total size limit for the result store.
- **Cancellation:** `cancel_query` ends the job as described and returns its final status. For a query that another replica runs it leaves a marker, which that replica finds within 5 s, and waits up to 7 s for the outcome. How each source is told to stop, on a cancellation as on a timeout:
  - **Postgres:** `pg_cancel_backend` on Periscope's own session, sent over one of the connections kept for that (above). If the server does not answer within 5 s (a dead network path), the connection is closed, so it does not stay taken from the pool; the cancellation itself has the same limit. The connection goes back to the pool only after the cancellation has run, so it cannot hit the next query on the same session. The server drops a cancellation that arrives between preparing and executing a query, so it is repeated until the query has ended. A connection that is lost while in use fails its query at once and leaves the pool.
  - **Oracle:** `connection.break()`; every round trip is also limited by `callTimeout`. The connection of an aborted query is closed, not reused.
  - **SQL Server:** `request.cancel()` (a TDS attention) on the statement that runs, a plan request included; the driver closes a connection that does not acknowledge it within 5 s.
  - **MySQL and MariaDB:** `KILL CONNECTION` for the query's connection, sent over a second connection, because closing a connection does not stop a statement that is still computing, and the server forgets a `KILL QUERY` that arrives before the statement has started; then the query's connection is closed, and with it its SSH tunnel, if it has one.
  - **Cosmos:** every query has a client of its own whose requests all carry the query's abort signal: page requests, the query plan, and the reads of partition key ranges and of the account that the SDK sends without the signal. A request in flight is aborted; whatever the SDK retries afterwards (it sleeps through the wait of a `429` and retries reads that timed out) no longer reaches the account.
  - **Blob:** the abort signal goes with every list, tag search and property request.
  - **SFTP:** the query's connection is closed, which ends whatever the server was doing for it; SFTP has no request that cancels another. A file read ends the same way at the source's `MAX_QUERY_DURATION`. A connection belongs to the abort signal of the query that holds it, not of the one it was opened for.
  - **Redis:** the abort signal goes with every command and takes it out of the client's queue if it is not yet written, for example while the client reconnects. A command already written is short by the allowlist.
  - **Log Analytics, Resource Graph, KIM, REST:** the running `fetch` is aborted, with its response body. A `rest` script gets the signal for its own requests.
  - A SQL query aborted before its first rows were read rolls back and returns its connection at once; its statement is not sent any more.
  - After an abort the job does not ask a source for another batch.

### 6.4 Exports

Results leave Periscope as files in one way: `export_result` writes them to a target the caller names. Periscope serves no files, so there are no addresses of its own to protect, and what happens to the files afterwards (who may read them, how long they stay, versions) is the business of one service, Lighttable.

**To an artifact**
- **The link is everything.** The agent creates an artifact in Lighttable and passes its upload link. Periscope does not sign in at Lighttable and knows no account there. It asks for the limits and that the version is still empty (`GET <link>/manifest.json`), writes every file (`PUT <link>/files/<path>`) and completes the version with the number of files and bytes (`POST <link>/complete`). Before that last step nobody sees the version, so an export is there as a whole or not at all.
- **Only to configured hosts.** The scheme, host and port of a link must be one of `PERISCOPE_ARTIFACT_HOSTS`, and its path exactly `/l/<token>`, without credentials, query or fragment. Periscope then calls the configured address, which may be one inside the network, and follows no redirect. An agent can thus not make Periscope send data, or a request, anywhere else.
- **The link is a secret.** It is held in memory for as long as the export runs. It appears in no log, audit line, error or stored state; messages of Lighttable are passed on shortened, as plain text and without the token.
- **Limits first.** Number of files, size of each file and total size are compared with Lighttable's limits before the first upload.
- **Streamed and checked.** Files go out one after the other, from the store or the source straight into the request, and are never held as a whole. The size and SHA-256 of a part are compared with what was recorded when it was written, before its last bytes go out, so a part that is not whole never arrives as a file. What Lighttable says it stored is compared as well.
- **Tried again** only where that can help: after `429`, `5xx` or a connection error, or when Lighttable neither takes data nor answers for 60 s. There are at most four attempts, with pauses of 1, 4 and 10 s, each reading the file anew. Any other answer ends the export, with Lighttable's reason.

**To a directory** (stdio only)
- The directory must be empty or not exist yet, and no file is ever overwritten. An export that fails removes what it wrote.

**What goes out**
- **Parts as stored.** `part-NNNN.parquet` or `part-NNNN.ndjson.gz`, never compressed or decompressed on the way. The extension says what a file is.
- **`manifest.json`,** the agent's map of the files (below).
- **Original files** under readable names, when the caller named them (§5.5), without a manifest.
- **Nothing internal:** no job state, indexes or expiry, and no signed references of Periscope besides the `file` values in the rows themselves.

**Expiry:** after `PERISCOPE_RESULTS_RETENTION`, the status of the result becomes `expired`, and the next sweep deletes it unless it is still being exported (§6.3). On Azure, a storage lifecycle rule deletes a day later what is left. It can no longer be exported. What was exported stays where it is.

**Manifest** (`manifest.json`, Periscope's own format, versioned, public contract)

The manifest is the same JSON document for every source type: what the data looks like, which rows each file holds, and how big it is. Example for a Parquet result:

```json
{
    "version": 1,
    "source": "erp",
    "status": "succeeded",
    "format": "parquet",
    "rowCount": 5210448,
    "bytes": 287114203,
    "schema": {
        "columns": [
            {
                "name": "order_id",
                "type": "integer",
                "sourceType": "NUMBER(12,0)",
                "parquetType": "INT64",
                "nullable": false
            },
            {
                "name": "amount",
                "type": "decimal",
                "sourceType": "NUMBER(14,2)",
                "parquetType": "DECIMAL(14,2)",
                "nullable": true
            },
            {
                "name": "ratio",
                "type": "string",
                "sourceType": "NUMBER",
                "parquetType": "STRING",
                "nullable": true,
                "note": "unconstrained NUMBER exceeding DECIMAL(38); stored as string"
            },
            {
                "name": "created_at",
                "type": "datetime",
                "sourceType": "TIMESTAMP(6)",
                "parquetType": "TIMESTAMP(MICROS, UTC)",
                "nullable": false
            },
            {
                "name": "payload",
                "type": "json",
                "sourceType": "CLOB",
                "parquetType": "STRING (JSON)",
                "nullable": true
            }
        ]
    },
    "files": [
        {
            "path": "part-0000.parquet",
            "rowStart": 0,
            "rowCount": 1850112,
            "bytes": 101873620,
            "sha256": "…"
        },
        {
            "path": "part-0001.parquet",
            "rowStart": 1850112,
            "rowCount": 1849870,
            "bytes": 101790447,
            "sha256": "…"
        },
        {
            "path": "part-0002.parquet",
            "rowStart": 3699982,
            "rowCount": 1510466,
            "bytes": 83450136,
            "sha256": "…"
        }
    ],
    "createdAt": "2026-10-22T14:03:11Z",
    "completedAt": "2026-10-22T14:11:02Z"
}
```

- **Schema:** for Parquet results, every column carries its `parquetType`, so agents see exactly how values were stored, including the documented fallbacks (§6.1), e.g. a decimal stored as a string. For NDJSON results the schema is inferred and carries `presence` instead.
- **Format-specific fields:**
  - **NDJSON:** `format` is `ndjson`, `compression` is `gzip`, and parts are `part-NNNN.ndjson.gz`.
  - **Parquet:** `compression` is absent (Parquet compresses internally).
  - Everything else is identical.
- **For a query that did not succeed,** `status` is `failed` or `cancelled`, `files` lists the parts written until then, `rowCount` counts the rows in them, and `error` says why.
- **For blob results,** `files` lists the listing parts, and the manifest adds `blobCount` and `blobBytes` (the total size of the referenced blobs). The blobs themselves are not in the export; their `file` values in the listing are for `export_result` with `files`. A listing that ended at the `limit` of its query has `limitReached`. SFTP results carry the same two fields for the listed files, KIM results for their offloaded contents.

---

## 7. Security

### 7.1 Read-only guarantee

**Principle.** Read-only must hold **even when the credential can write**: a shared database user, a database admin, a Cosmos or Storage account key. Read-only credentials are welcome as an extra layer where they are easy to set up, but the guarantee never relies on them. Every layer **fails closed**: anything that is not understood is rejected.

**Scope of the guarantee:** Periscope never writes to a **source**. It does write results to its **own result store**. That happens through a separate client with its own permission scope (§7.4), which can't reach sources, while sources can't be configured to point at the store. And an export writes to the one artifact or local directory its caller named, through a client that reaches only the configured artifact hosts and has no credential of any source (§6.4).

The source types fall into three categories.

#### A. Writes are never offered: Cosmos DB, Blob Storage, Log Analytics, Resource Graph, KIM, SFTP

These APIs have a fixed set of operations, and Periscope only implements the read ones. There is no generic pass-through. KIM additionally takes a query text, which gets the short check described below. SFTP is a protocol, not an HTTP API; its client and its guard are described below the table.
1. **Read-only capability surface.** The source adapter interface has only read methods. A build-time check fails when source adapter code calls write-capable SDK methods: `create*`, `upsert*`, `replace*`, `delete*`, `patch*`, `upload*`, `set*`, `execute` (stored procedures), `acquireLease`, `generateSas*`, `beginCopy*`, …. The result store writer lives in a separate module that source adapters cannot import.
2. **Wire guard.** A guard at the SDK's HTTP layer checks every outgoing request against an allowlist and blocks everything else. It holds even when a bug or a future change calls a write method.

| Type          | Allowed on the wire                                                                                                                                                                                                                                                          | Blocked                                                                                                                                                                                                              |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cosmos DB     | `GET` (metadata, point reads, feeds); `POST` only with `x-ms-documentdb-isquery: true` (queries) or the query-plan header                                                                                                                                                    | `PUT`/`PATCH`/`DELETE`; any other `POST`: create/upsert, batch, **stored procedure execution**                                                                                                                       |
| Blob (source) | `GET`, `HEAD`                                                                                                                                                                                                                                                                | Everything else: upload, delete, set metadata/tags, leases, copy, snapshots                                                                                                                                          |
| Log Analytics | `POST …/query` against the query endpoint. A source with `DISCOVER=true` also `POST /providers/Microsoft.ResourceGraph/resources` on the configured Resource Manager origin, with one of two fixed queries: the one that lists workspaces, and the one that asks for workspaces by their resource IDs, which takes only IDs of a strict form (lower case, the characters Azure allows in these names, no quote, backslash or blank). No request follows a redirect | Everything else. The token for queries is requested only for the query API, which has no write operations. Only a source with `DISCOVER=true` requests a second token, for Resource Manager; it could write if the identity held write roles, so it is sent to that one endpoint only, which has to be `https`, with a query whose wording no caller can change.                                                                           |
| Resource Graph | `POST /providers/Microsoft.ResourceGraph/resources` on the configured Resource Manager origin                                                                                                                                                                                | Everything else. The query API has no write operations. Its token is a Resource Manager token, which could write if the identity held write roles, so it is only ever sent to this one endpoint; assign read roles only (§7.4). |
| KIM           | `POST` to `/rpc/live/query`, `/rpc/collection/listCollections` and `/rpc/resource/capabilities`, and to `/rpc/identity/exchangeApiKey` on the identity origin; `GET`/`HEAD` on `/bytes/…`; `GET` of type definitions in the stage's types collection, without a query string | Everything else, including drafts (a Reader can open drafts), live sessions and subscriptions, agents, file processing, backups, interchange, and `exchangeToken` (which can register users). Redirects are refused. |
| SFTP          | SSH: the transport and sign-in, one session channel, the `sftp` subsystem. On that channel: `INIT` (version 3) and the requests `OPENDIR`, `READDIR`, `LSTAT`, `FSTAT`, `REALPATH`, `OPEN` with the flag `READ` alone and no attributes, `READ`, `CLOSE`                                                              | SSH: shell, command execution, pseudo-terminal, environment, every port, socket, agent and X11 forwarding, other subsystems. SFTP: `WRITE`, `SETSTAT`, `FSETSTAT`, `REMOVE`, `MKDIR`, `RMDIR`, `RENAME`, `SYMLINK`, the reads Periscope has no use for (`STAT`, `READLINK`), every extended request (`posix-rename`, `hardlink`, `fsync`, …), `OPEN` with any other flag |

The Cosmos NoSQL query language has no DML, and UDFs cannot write, so query strings need no filtering. For Cosmos, the wire guard is passed as the SDK's public `httpClient` option, through which every request goes (data plane, metadata, account discovery). For Storage it is a request policy factory appended to the pipeline of the only client the source creates; child clients inherit it. Two read-like operations are `POST` and therefore blocked as well: user delegation keys and quick query, neither of which Periscope uses.

**KIM.** Neither KIM query language has a writing clause. Periscope talks to KIM with no SDK, through one HTTP client of its own, in three layers:
1. **Credential.** A service account API key with only KIM's built-in _Reader_ role. Periscope exchanges it at `/rpc/identity/exchangeApiKey` for a token valid for one hour, and exchanges it again before it expires and on a `401`.
2. **Wire allowlist** (table above) in that client. Every request, including Periscope's own describe and file reads, is checked before it leaves the process.
3. **Query check**, synchronous when the query starts. A lexer that understands KIM strings, comments, URLs and constructor payloads requires:
   - exactly one query, starting with `from`, `at` or `referrers of`
   - no `reveal` unless `ALLOW_REVEAL`: it discloses masked values, and KIM audits it
   - URLs (any `scheme://`) and `Reference(…)` literals only under the configured origin and stage, spelled exactly: no case variants, dot segments or encoded dots
   - no drafts: Periscope never sends a draft clock, only a snapshot

The credential is reported as `unverified`: KIM grants what the service account is assigned, and a Reader cannot inspect its own assignments.

**SFTP.** The SSH library (`ssh2`) can run commands, open shells and forward ports, and its SFTP client can write. Periscope uses the library for the SSH connection only, and the guarantee rests on four layers:
1. **A client that can only read.** Periscope speaks SFTP with a small client of its own (`sources/sftp/protocol.ts`) that has code for the eight requests in the table and for no other: there is no function that builds a writing request. The interface the rest of Periscope sees (`TreeSession`: list a directory, say where a path leads, open a file for reading) has no writing operation either.
2. **SFTP request check.** Every request the client sends passes one function, which lets a packet through only if it is exactly one of those requests in its exact form: an `OPEN` must carry the flag `READ` alone and no attributes, and a packet with trailing bytes or of an unknown type is refused.
3. **SSH wire guard.** The library builds each SSH message in a method of its protocol object. When a connection is opened, Periscope replaces every such method that the connection does not need with one that throws: of the messages that start something at the server, only opening a session channel and starting the subsystem named `sftp` remain. A method the guard does not know (one a later version of the library adds) is blocked. The guard also reads the data sent on the channel and passes only whole SFTP requests that layer 2 allows, so even code that got hold of the connection, the library's own SFTP client included, cannot send a write.
4. **Host key pinning.** The server must present a host key whose SHA-256 fingerprint is configured (`HOST_KEY`), on every connection, before the password or a signature is sent. A source without a fingerprint does not start; `TRUST_ANY_HOST_KEY` switches the check off for tests and shows as a warning where the source is described (§5.1).

Queries stay under the configured `ROOT`: a path with a `.` or `..` segment is rejected, and a symbolic link is followed only after the server said where it leads (`REALPATH`) and Periscope found every directory on the way to that place to be under the root and no link itself (`LSTAT`). Directories are opened by that verified path, each one checked not to be a link before it is listed, so a server that reports links as directories is not followed out of the root either.

The credential is reported as `unverified`: SFTP has no way to ask what a user may do. The algorithms offered are fixed lists (`docs/configuration.md`); the older ones (SHA-1 key exchanges and host key signatures, CBC ciphers, MD5) are offered only with `LEGACY_ALGORITHMS`.

#### B. Free-form query languages, filtered: Postgres, Oracle, SQL Server, MySQL and Redis

Several independent layers per type. All guard checks run synchronously when a query starts, before a result is created.

**Postgres**
1. **Engine: read-only transaction.** Every query runs as `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout = …; <query>; ROLLBACK`. There is never a COMMIT. Postgres itself then rejects INSERT/UPDATE/DELETE/MERGE, all DDL, GRANT/REVOKE, TRUNCATE and sequence changes. That includes writes inside functions and to foreign tables.
2. **Syntax-tree guard (`libpg-query`).** Allows exactly one `SelectStmt`, or `EXPLAIN` of one. It rejects:
   - `SELECT … INTO` (creates a table)
   - `FOR UPDATE`/`FOR SHARE`
   - data-modifying CTEs (`WITH x AS (DELETE … RETURNING *) SELECT …`); every CTE is checked

   Queries run over the extended query protocol, which also rejects multiple statements.

   The parser reads a statement only to a depth of its own (some hundred levels of nested subqueries, joins or chained operators, about 1,500 `UNION` branches); a deeper one is rejected as a syntax error, never passed on unread. Long flat lists (`IN`, `AND`/`OR`, CTEs) are not affected.
3. **Routine inventory.** This covers side effects that a read-only transaction does _not_ prevent:
   - **Blocked by name:**
     - `dblink*`, `oracle_execute` (oracle_fdw can run arbitrary statements remotely), `pg_background*`, `cron.*`
     - `pg_advisory*`, `pg_notify`, `pg_terminate_backend`, `pg_cancel_backend`, `pg_reload_conf`, `set_config`, `lo_*`
     - also `pg_logical_emit_message`, `pg_stat_reset*`, `pg_stat_statements_reset`, replication-slot and replication-origin functions, `pg_create_restore_point`, `pg_backup_*`, `pg_read_file`/`pg_ls_*`, `nextval`/`setval`, `txid_current`, `pg_sleep`
     - functions that run a query given as text or read a relation given by name, which the guard never sees: `query_to_xml*`, `cursor_to_xml*`, `table_to_xml*`, `schema_to_xml*`, `database_to_xml*`, `ts_stat`, `ts_rewrite`, and of extensions `crosstab*` and `connectby` (tablefunc), `xpath_table` (xml2), `get_raw_page` (pageinspect), `pg_get_wal_*` (pg_walinspect)
     - functions that hand out settings, statement texts or connection strings (§7.6)
   - **Views.** Postgres records no dependencies on built-in functions, so `pg_depend` cannot show that a view calls e.g. `pg_advisory_lock`. At startup Periscope therefore parses every readable view definition (`pg_get_viewdef`) with the same parser and blocks views that call a blocked function or read a closed system relation (§7.6), transitively through views that read other blocked views. A definition that cannot be parsed blocks its view (fail closed).
   - **Strict mode.** The experiments showed that a user-defined function or a view can wrap `dblink_exec` invisibly, and the remote write persists despite the read-only transaction. So if the role can execute any function that writes outside the transaction (`dblink*`, `oracle_execute`, `pg_background*`, or functions in untrusted languages), the source switches to strict mode: every user-defined function, and every view that uses one, is blocked unless allowlisted with `ALLOW_ROUTINES`.
   - Otherwise plain user-defined functions stay allowed, because the engine blocks their local writes.
   - **Session state.** Session-level advisory locks survive ROLLBACK, so `pg_advisory_unlock_all()` runs before a connection returns to the pool.

**Oracle (reference: 19c, often with a shared write-capable credential)**

Oracle before 23ai has no session-level read-only mode, and DDL commits implicitly, so the statement filter carries the DDL protection.

| Write vector                                            | Blocked by                                                                                                                 |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| DML (INSERT/UPDATE/DELETE/MERGE), `SELECT … FOR UPDATE` | Engine: `SET TRANSACTION READ ONLY` before every query and `ROLLBACK` after it, autocommit off. Also the statement filter. |
| DML inside functions called from a query                | Engine (ORA-14551). Also the statement filter.                                                                             |
| **DDL** (implicit commit)                               | **Statement filter** (see below)                                                                                           |
| PL/SQL blocks, `WITH FUNCTION/PROCEDURE`                | Statement filter                                                                                                           |
| Autonomous transactions, dynamic SQL in routines        | Routine inventory                                                                                                          |
| Side-effecting system packages                          | System package allowlist                                                                                                   |
1. **Statement filter.** A strict lexer handles comments, string literals including the `q'[…]'` syntax, and quoted identifiers. Any character or construct it does not recognize leads to rejection, including Unicode spaces and invisible characters outside literals. A `--` comment ends at CR or LF; a comment containing another line break character is rejected. Rules:
   - exactly one statement
   - first keyword `SELECT` or `WITH`
   - none of: `WITH FUNCTION`/`PROCEDURE`, PL/SQL blocks (`BEGIN`/`DECLARE`), `FOR UPDATE`, `NEXTVAL` (sequences advance even in a read-only transaction), `;`, database links (`@…`, unless `ALLOW_DBLINKS`)
   - no keyword of a data- or schema-changing statement anywhere, even without `;`: `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `CREATE`, `ALTER`, `DROP`, `TRUNCATE`, `RENAME`, `GRANT`, `REVOKE`, `AUDIT`, `NOAUDIT`, `LOCK`, `COMMENT`, `PURGE`, `FLASHBACK`, `ANALYZE`, `ASSOCIATE`, `DISASSOCIATE`, `CALL`, `EXPLAIN`. Only unquoted words count, so the non-reserved ones still work as identifiers when quoted; the `MODEL` clause's `RULES UPDATE` is not available. Transaction control (`COMMIT`, `ROLLBACK`, `SAVEPOINT`) changes no data and is not listed; `SAVEPOINT` is a column of the data dictionary.
   - one trailing `;` or `/` is removed before the statement is sent
2. **No `getStatementInfo()` check.** The experiments showed that node-oracledb's thin mode sends many statements to the server as a parse call, and Oracle then executes some DDL (`RENAME`, `FLASHBACK TABLE`, `PURGE`). It is therefore not used at all; the lexer is the only DDL guard.
3. **Routine inventory** (at startup, refreshed every 10 minutes), in one of two modes:
   - **Precise**, when the credential can read `DBA_SOURCE` and `DBA_DEPENDENCIES` (e.g. `SELECT_CATALOG_ROLE`): routines whose source contains `PRAGMA AUTONOMOUS_TRANSACTION`, `EXECUTE IMMEDIATE`, `DBMS_SQL`, `DBMS_JOB`/`DBMS_SCHEDULER`, `DBMS_PIPE`/`DBMS_LOCK`/`DBMS_AQ` or `UTL_*`, or that are wrapped, are blocked.
   - **Conservative**, otherwise. Without catalog access a user cannot see package bodies or routines it does not reference directly, so every user-defined routine is blocked.

   In both modes everything that depends on a blocked routine (views, other routines, synonyms, tables with virtual columns) is blocked too, transitively. An unqualified name is matched **by name**, whatever the owner, because Oracle allows calling zero-argument functions without `()` and resolves a name through private and public synonyms. A qualified name `A.B…` is object `B` of schema `A` or member `B` of package `A`: it is blocked if `A` is a blocked name or `A.B` a blocked object. So a table is read qualified (`SALES.ORDERS`) even when a public synonym of the same name leads to a blocked view. A column alias after `AS` names nothing and is not matched. A reviewed routine can be cleared per source with `ALLOW_ROUTINES`; its dependents are then not blocked because of it.
4. **System package allowlist.** References to `DBMS_*`, `UTL_*` and `SYS.*` are allowed only for read-only packages and functions, such as `DBMS_METADATA.GET_DDL`, `DBMS_LOB.SUBSTR`/`GETLENGTH` and `DBMS_XPLAN`. Everything else is blocked, e.g. `DBMS_PIPE`, `DBMS_LOCK`, `UTL_HTTP`.
5. **Optional, engine-side.** A `BEFORE DDL` trigger that raises an error when `SYS_CONTEXT('USERENV','MODULE') = 'periscope'`. Periscope sets the module name on every connection. This adds DDL protection in the database itself without needing a separate user. It is a recommended operator setup, not a requirement.
6. **Oracle 23ai and newer:** additionally enable the session-level read-only mode where available.

**SQL Server (SQL Server, Azure SQL Database, Azure SQL Managed Instance)**

SQL Server has no read-only transaction mode, and T-SQL runs several statements in one batch. So the layers are a transaction that is always rolled back, a strict statement filter, a routine inventory, and optionally a read-only replica:
1. **Engine: transaction that is always rolled back.** Every query runs in a transaction (`SNAPSHOT` or `READ COMMITTED`, §6.1) that ends with `ROLLBACK`. There is never a COMMIT. The experiments showed that INSERT/UPDATE/DELETE and `CREATE`/`DROP TABLE` are undone. A sequence advanced by `NEXT VALUE FOR` is not, `CREATE DATABASE` is not allowed inside a transaction at all, and side effects outside the database (extended procedures, OLE Automation, CLR, linked servers) are not undone either. The next two layers cover those.
2. **Statement filter.** A strict lexer handles comments (which nest in T-SQL), string literals including `N'…'`, bracketed and quoted identifiers, and variables. Any character it does not recognize leads to rejection, including Unicode spaces and invisible characters outside literals. A `--` comment ends at CR or LF, because SQL Server ends it at a lone CR; a comment containing another line break character is rejected. T-SQL runs several statements in one batch even without semicolons (`SELECT 1 DELETE FROM t`), so checking the first keyword is not enough. Rules:
   - first keyword `SELECT` or `WITH`
   - a second top-level `SELECT` only directly after `UNION`, `EXCEPT` or `INTERSECT` (`ALL`)
   - none of these keywords anywhere in the statement: statement keywords (`INSERT`, `UPDATE`, `DELETE`, `MERGE`, `EXEC`/`EXECUTE`, `CREATE`, `ALTER`, `DROP`, `TRUNCATE`, `GRANT`, `DBCC`, `BACKUP`, `BULK`, …), batch and control-flow keywords (`SET`, `DECLARE`, `BEGIN`, `WAITFOR`, `USE`, `GO`, …), `INTO` (`SELECT … INTO` creates a table), the remote rowset functions `OPENQUERY`, `OPENROWSET` and `OPENDATASOURCE`, and locking hints that hold or escalate locks for the whole export (`UPDLOCK`, `XLOCK`, `TABLOCK`, `TABLOCKX`, `HOLDLOCK`, `PAGLOCK`, `SERIALIZABLE`, `REPEATABLEREAD`)
   - no `NEXT VALUE FOR` (the sequence advances despite the rollback)
   - no four-part names (`server.database.schema.object`), which reach linked servers, unless `ALLOW_LINKED_SERVERS`
   - no `;`, except one trailing `;`, which is removed before the statement is sent
3. **Routine inventory** (at startup, refreshed every 10 minutes). User-defined functions cannot change data, but the experiments showed that a function can still run extended stored procedures (`EXEC xp_msver` inside a function worked). So:
   - Functions whose definition uses `EXEC`, `xp_…`, `sp_OA…` (OLE Automation) or a remote rowset, CLR functions, and functions whose definition cannot be read are always blocked.
   - **Strict mode.** If the login is `sysadmin`, `xp_cmdshell`, OLE Automation or CLR is enabled, the database is `TRUSTWORTHY`, or linked servers exist, every user-defined function is blocked unless allowlisted with `ALLOW_ROUTINES`, and so is every view whose definition cannot be read. The source's description (§5.1) names the reasons.
   - Views and functions that reference a linked server are blocked unless `ALLOW_LINKED_SERVERS`.

   Everything that depends on a blocked object (per `sys.sql_expression_dependencies`) is blocked too, transitively. Where the login may not read that view (Microsoft Fabric denies it to everyone), nobody can tell which function or view leads to a blocked one: if a function is blocked, or a linked server exists and is not allowed, every function and view is blocked unless allowlisted; if neither is the case, nothing more is, because there is nothing a view could reach. Matching is **by name**, as for Oracle. A reviewed routine can be cleared per source with `ALLOW_ROUTINES`; its dependents are then not blocked because of it.
4. **Read-only replica (optional, engine-side).** With `READ_INTENT`, connections use `ApplicationIntent=ReadOnly` and are routed to a readable secondary where the service provides one; the engine then rejects every write. Periscope reports this where it describes the source (§5.1) when the database's `Updateability` (`DATABASEPROPERTYEX`) is `READ_ONLY`.

The credential is reported as write-capable if the login is `sysadmin`, `db_owner`, `db_datawriter` or `db_ddladmin`, or holds `INSERT`, `UPDATE`, `DELETE`, `ALTER` or `CREATE TABLE` on the database, unless it is connected to a read-only replica.

**MySQL and MariaDB (MySQL from 5.7.8, MariaDB from 10.1.1)**

A read-only transaction of these servers refuses changes to data but not to schemas: `CREATE TABLE` commits the transaction and runs. A session whose transactions are all read-only refuses those too. What no session mode refuses is named locks, files of the server host and server settings. So the layers are a read-only session, a strict statement filter, a list of functions that the server itself confirms, and a connection that leaves out what is not needed:

| Write vector                                                                   | Blocked by                                                                  |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| DML, also inside stored functions and on tables without transactions (MyISAM)  | Engine: read-only transaction. Also the statement filter.                   |
| DDL, `TRUNCATE`, `LOCK TABLES`, account statements, MariaDB sequences          | Engine: read-only session. Also the statement filter.                       |
| `SELECT … INTO OUTFILE`/`DUMPFILE`/`@variable`, locking reads                  | **Statement filter**                                                        |
| `SET`, `FLUSH`, `ANALYZE`, `KILL`, `HANDLER`, `CALL`, `DO`                     | **Statement filter** (one `SELECT`)                                         |
| Named locks (`GET_LOCK`), `SLEEP`, `BENCHMARK`, `LOAD_FILE`                    | **Function list**                                                           |
| Stored and loadable functions, and views that call them                        | Function list and view inventory, unless allowlisted                        |
| `LOAD DATA LOCAL INFILE`, several statements in one request                    | Connection: neither is announced to the server. Also the statement filter.  |
1. **Engine: read-only session.** Every query has a connection of its own. On it, `SET SESSION TRANSACTION READ ONLY` and `START TRANSACTION READ ONLY` run before the query, and the connection is closed after it, which rolls back; there is never a COMMIT. The experiments showed what each of the two does. The transaction alone refuses INSERT/UPDATE/DELETE, also on MyISAM tables and inside stored functions, but a `CREATE TABLE` ends it with an implicit commit and runs. With the session set to read-only, the transaction that follows an implicit commit is read-only again, and the server refuses DDL, `TRUNCATE`, `LOCK TABLES … WRITE`, `CREATE USER` and, on MariaDB, `NEXTVAL`. Not refused by either: `SET GLOBAL`, `GET_LOCK` (the lock outlives the rollback and ends with the connection), `SELECT … INTO OUTFILE` (MariaDB wrote the file; MySQL did where `secure_file_priv` lets it), `ANALYZE TABLE` and `FLUSH`. The next layers cover those. The same step pins the session: `sql_mode` to the server's own plus `IGNORE_SPACE`, the time zone to UTC, and the statement limit (§6.3).
2. **Statement filter.** A strict lexer reads the query the way the server's lexer does in the session's `sql_mode`: with `ANSI_QUOTES`, `"…"` is a name instead of a string, and with `NO_BACKSLASH_ESCAPES` a backslash does not escape a quote. The session is set to the mode the lexer was given, so the two cannot differ. Where they still could, the lexer rejects: executable comments (`/*! … */`, `/*M! … */`), which the server runs as SQL; optimizer hints (`/*+ … */`), which can set session variables; a line comment that contains a line break other than LF; a name that starts with a digit; any character it does not know. Rules:
   - exactly one statement, first keyword `SELECT` or `WITH`; one trailing `;` is removed, no other is allowed
   - none of these unquoted words anywhere: `INTO`, `OUTFILE`, `DUMPFILE`, `INFILE`, `LOAD`, `UPDATE`, `DELETE`, `CREATE`, `ALTER`, `DROP`, `RENAME`, `GRANT`, `REVOKE`, `CALL`, `KILL`, `LOCK`, `UNLOCK`, `HIGH_PRIORITY`, `PROCEDURE`, `NEXTVAL`, `SETVAL`; `SET` except in `CHARACTER SET`; `INSERT` and `REPLACE` except as the string functions. That covers `SELECT … INTO`, `FOR UPDATE`, `LOCK IN SHARE MODE`, `PROCEDURE ANALYSE` and every statement that may follow a `WITH` clause. All but the two sequence words are reserved, so a column of such a name is written in backticks and is not affected
   - no `FOR SHARE`, no `NEXT VALUE FOR`, and no assignment to a user variable (`:=`)
   - **Parameters.** Each `?` is replaced by a literal that Periscope writes for the session's mode: text in single quotes with quotes, and backslashes where they escape, doubled; numbers in parentheses; `TRUE`, `FALSE`, `NULL`. The connection speaks `utf8mb4`, in which no byte of a character can pass for a quote. Values are not sent through server-side prepared statements, because those return values in a binary form instead of the exact text
3. **Function list.** A read-only session does not stop what a function does outside the data, and a stored function acts with the rights of its definer. So every name in front of a parenthesis must be one of these, or the query is rejected:
   - a function of the server itself from a reviewed list of those that only compute (`sources/mysql/functions.ts`), written unquoted and without a schema. Not on the list: `GET_LOCK` and its kin, `SLEEP`, `BENCHMARK`, `LOAD_FILE`, `LAST_INSERT_ID`, the sequence functions, the waits of replication, and the server's internal functions
   - a keyword that takes a parenthesis (`IN`, `VALUES`, `OVER`, type names, …), or a column list where no call can stand (`AS t (a, b)`, `WITH t (a, b) AS (…)`)
   - a function or view the operator allowed with `ALLOW_ROUTINES`: by name alone in every schema, or with its schema for that one

   **The server says which names are its own.** The list covers several versions of two servers, and a name that one of them has is, on another, the name of whatever stored function carries it: `NVL(…)` is built into MariaDB and calls a stored function `nvl` of the default database on MySQL. So when a source starts, and again when the server's version has changed, Periscope asks the server about every name on the list with `SELECT name()` over a connection that has no default database, where no stored function is in reach. A function of the server runs or complains about its arguments or its syntax; any other name is looked for among the stored functions and not found. Only names of the first kind are let through. The experiments put a stored function of every listed name into the default database of each tested server: none of the names kept this way reached one, with or without white space in front of the parenthesis (which is what `IGNORE_SPACE` is set for). Behind a comment (`NOW /* */ ()`) the server does look for a stored function, so a comment in that place is rejected. `AGAINST`, which MariaDB does not have as a function, is let through only behind `MATCH (…)`.

   A loadable function (UDF) is found without a database. Where the account may read `mysql.func`, or `performance_schema.user_defined_functions`, their names are taken off the list.

   **Views** (at startup, refreshed every 10 minutes). Periscope reads every view definition the account sees (`information_schema.VIEWS`) with the same lexer. The server prints a definition in a form of its own, whatever mode it was created in, so it must pass in all four combinations of the two modes. A view that calls a function not let through, one whose definition the account cannot read (it lacks `SHOW VIEW`), and one that reads such a view are blocked, **by name** as for Oracle, unless allowlisted.
4. **A connection that leaves out what is not needed.** The client does not announce `LOCAL INFILE` to the server, so the server cannot ask it for a file, and it does not announce several statements per request, so the server reads a second statement as a syntax error. No setting turns either on, and a source has no connection URL through which a driver option could arrive.

**Through an SSH server (`SSH_HOST`).** A database that only an SSH server reaches is read through that server: each connection to the database is one forwarded connection (`direct-tcpip`) on an SSH connection of its own, and the database's protocol, with the layers above, runs inside it. The SSH connection is opened like an `sftp` source's (§7.1 A): the server is identified by a pinned host key, the algorithms are the same fixed lists, and the same wire guard is on the library's protocol object. For a tunnel the guard lets through, of everything that starts something at the server, one message: the request to open a connection to exactly the configured `HOST` and `PORT`, once. A session channel, and with it every command, shell and subsystem, another target, a second connection, and forwarding from the server's side are blocked. The SSH connection is closed when the database connection ends, so no tunnel outlives what it carries. The SSH user needs the right to that one forwarding and nothing else (`docs/configuration.md`).

The credential is read from `SHOW GRANTS`: `read-only verified` if it holds nothing beyond `USAGE`, `SELECT`, `SHOW VIEW` and `SHOW DATABASES`, `unverified` if it holds roles, whose privileges the list does not show, and write-capable otherwise.

**Redis**

Redis has no read-only session mode on a primary, and some commands that look like reads actually write. So the layers are a strict command allowlist, a guard in the client, and optionally replicas:
1. **Command allowlist** for the user's query. A tokenizer that understands Redis quoting parses it into one command with arguments. Only explicitly listed read-only, non-blocking commands are accepted, including their allowed subcommands and options:
   - **Strings and keys:** `GET`, `MGET`, `GETRANGE`, `STRLEN`, `EXISTS`, `TYPE`, `TTL`, `PTTL`, `EXPIRETIME`, `PEXPIRETIME`, `RANDOMKEY`, `DBSIZE`
   - **Hashes:** `HGET`, `HMGET`, `HGETALL`, `HKEYS`, `HVALS`, `HLEN`, `HEXISTS`, `HSTRLEN`, `HRANDFIELD`
   - **Lists:** `LRANGE`, `LINDEX`, `LLEN`, `LPOS`
   - **Sets:** `SMEMBERS`, `SISMEMBER`, `SMISMEMBER`, `SCARD`, `SRANDMEMBER`, `SINTER`, `SUNION`, `SDIFF`, `SINTERCARD`
   - **Sorted sets:** `ZRANGE` (without `STORE`), `ZRANGEBYSCORE`, `ZRANGEBYLEX`, `ZREVRANGE…`, `ZSCORE`, `ZMSCORE`, `ZRANK`, `ZREVRANK`, `ZCARD`, `ZCOUNT`, `ZLEXCOUNT`, `ZRANDMEMBER`
   - **Streams:** `XRANGE`, `XREVRANGE`, `XLEN`, `XINFO STREAM|GROUPS|CONSUMERS`, `XPENDING`
   - **Bitmaps and geo:** `BITCOUNT`, `BITPOS`, `GETBIT`, `BITFIELD_RO`, `GEOSEARCH` (without `STORE`), `GEOPOS`, `GEODIST`, `GEOHASH`, `GEORADIUS_RO`, `SORT_RO`
   - **RedisJSON:** `JSON.GET`, `JSON.MGET`, `JSON.TYPE`, `JSON.OBJKEYS`, `JSON.OBJLEN`, `JSON.ARRLEN`, `JSON.STRLEN`
   - **Introspection:** `MEMORY USAGE`, `OBJECT ENCODING|IDLETIME|FREQ`
   - **Iteration:** `SCAN`, `HSCAN`, `SSCAN`, `ZSCAN`

   Everything else is rejected, notably these **read-looking or harmful** commands:
   - `GETEX`, `GETDEL`, `GETSET`: they change TTL or value.
   - `SPOP`, `LPOP`/`RPOP`/`LMPOP`, `ZPOPMIN`/`ZPOPMAX`: they remove what they return.
   - `BLPOP`/`BRPOP`/`BLMOVE`/`BZPOP…`, `XREAD … BLOCK`: they block, and many also write.
   - `XREADGROUP`, `XCLAIM`, `XAUTOCLAIM`: they change consumer-group state.
   - `SORT`, `GEORADIUS`: their `STORE` options write; the `_RO` variants are allowed instead.
   - `PFCOUNT`: it may rewrite the HyperLogLog's cached cardinality.
   - `TOUCH`: it changes access metadata.
   - `KEYS`: O(N) and blocking; `SCAN` is used instead.
   - Every scripting and transaction command: `EVAL`/`EVALSHA`/`FCALL` and their `_RO` variants, `MULTI`/`EXEC`.
   - Pub/sub and `MONITOR`, `SELECT` (the database comes from configuration), and all `CONFIG`, `CLIENT`, `DEBUG`, `FLUSH*`, `MODULE` and `ACL` commands.
2. **Client guard.** Periscope's Redis client is wrapped so that **every** command sent on the wire, including Periscope's own internal ones, is checked against the same allowlist plus the handshake and topology commands the client needs (`HELLO`, `AUTH`, `PING`, `READONLY`, `CLUSTER SLOTS|SHARDS`). This is Redis's counterpart to the wire guard in category A, and it holds even if a code path builds a write command by mistake.
3. **Replicas (optional, engine-side).** With `READ_FROM_REPLICAS`, reads go to replicas. Redis replicas reject writes themselves (`READONLY You can't write against a read only replica`).
4. **Credential (optional extra).** An ACL user restricted to `+@read -@write -@dangerous -@scripting`, or a service access policy such as _Data Reader_ where the managed Redis offering provides one.

#### C. Operator-declared reads: REST

HTTP methods say whether a request writes only by convention, and an API may offer anything on any path. So no list of reads is built into Periscope: the operator declares, per source, which requests are reads, and Periscope sends nothing else.
1. **Request allowlist.** Every request must match an `ALLOW` rule (`METHOD pattern`, §4.2) in method, origin and path. `HEAD` counts as `GET`. A URL Periscope does not fully understand is rejected rather than interpreted, because a server may resolve it to another path than the one checked:
   - dot segments and empty segments, also percent-encoded (`%2e`)
   - encoded slashes and backslashes (`%2f`, `%5c`), backslashes, spaces and control characters
   - user info and fragments, schemes other than `http` and `https`
2. **No method override.** The headers `X-HTTP-Method-Override`, `X-HTTP-Method` and `X-Method-Override` and query parameters of these names or `_method` are always rejected: a server may treat a `GET` that carries one as a `DELETE`.
3. **Agent input is limited.** An agent may set only the headers in `ALLOW_HEADERS` and a few harmless defaults, never credentials, and a `GET` or `HEAD` has no body. Periscope adds credentials through the script.
4. **Script check (optional).** The script's `check` sees every request and rejects one by throwing, for rules a path pattern cannot express (a query parameter's value, a body field).
5. **Wire guard.** All of this is checked synchronously when a query starts, and again for every request that leaves the process: after `prepare` changed it, for every `next` request of `transform`, for every redirect hop and for every file read. Periscope follows redirects itself; for each hop `prepare` runs again for the new URL, so credentials reach another origin only if the script adds them there.

**Signing in as Periscope's identity.** With `AUTH=azure`, Periscope adds an Entra token of its own identity (`DefaultAzureCredential`, scope `AUTH_SCOPE`) to the requests of a source:
- **Only to the configured origins.** The token goes to the origin of `BASE_URL` and to the origins in `AUTH_ORIGINS`, each of which must be the origin of an `ALLOW` rule. A redirect hop or a linked file on any other origin is requested without it. An origin on plain `http` is refused at startup, except `localhost`.
- **After the script and the wire guard.** The header is set as the last step before a request leaves the process. `check`, `prepare` and `transform` never see the token, so a script cannot pass it on, and the rule above is enforced in one place. A request that already carries an `authorization` header for such an origin fails; agents cannot set that header, and `ALLOW_HEADERS` may not list it.
- **Held and renewed.** One token per source is kept and replaced five minutes before it expires; concurrent requests share one token request. A `401` is answered with exactly one more attempt, with a token requested through a new credential object, which holds none from before: with workload identity Entra then issues a new one, while a managed identity endpoint may still answer from its own cache. The second answer stands, whatever it is; the attempt does not count towards `MAX_REQUESTS`.
- **Scripts get no tokens.** There is no way for a script to request a token of the identity for another scope: it would hand configuration code the identity's reach into every service that trusts it. An API with another audience is another source.

The token says who Periscope is, not what it may do: the API grants what the identity's app role or user allows. Assign it reads only (§7.4).

**The script is configuration.** The operator writes and deploys it, like the allowlist. Its own `fetch` calls (sign-in, token refresh) are not checked: they go to identity endpoints Periscope cannot know. Every request that carries agent input is checked.

**What the guarantee rests on.** It holds as far as the allowed requests are reads for the API. Allow only methods and paths the API documents as reads, and `POST` only for a known read endpoint (a search, a GraphQL query endpoint that takes no mutations). The credential is reported as `unverified`.

#### Known limits

- **Database-owned policy functions.** VPD and FGA handlers run on SELECT and are owned by the database. Periscope cannot control them, and they are not a path for agent-triggered writes.
- **A caller's text is read on the thread that serves requests.** Every source but Log Analytics reads a query where requests are served: the lexers of Oracle, SQL Server, MySQL and KIM, the checks of Redis and REST, and Postgres' own parser, which is third-party code compiled to WebAssembly. Ours pass over a text once (§10). Postgres' scanner does not: it reads the rest of a run of operator characters again from every comment start in it, so its time grows with the square of such a text. Measured at the 100,000 characters a query may have (Node 26, arm64), for one query: 1.0 s for a valid query of nothing but comments (`select 1 /**//**/…`), 1.6 s for nested comments, 2.1 to 2.5 s for comment starts that are never closed (4 to 5 s for the first such query of a process), 1.8 s for a run of `+-`; a query of 100,000 characters that people write, such as a list of 25,000 values, takes 30 ms. Before the length limit a megabyte of such text took minutes.
  - **What that is for one request.** A body may hold 1 MiB and 100 messages, which is about ten such queries. Each takes a place of its caller before it is read (`PERISCOPE_MAX_CONCURRENT_QUERIES`), so as many of them as the caller has places are read, one after the other, and the others are turned away at once. Measured over HTTP with eight places: one body of ten queries of comment starts held the thread for 19.3 s, one of valid comments for 9.1 s, and `/healthz` was not answered for that long; with the default of four places it is about half of that (by the count of queries read, not measured). Nothing limits how often a caller sends such a body.
  - **It can outlast a liveness probe.** The probe asks `/healthz`. With the platform's defaults, which the Terraform module leaves as they are (every 10 s, 1 s for an answer, three failures in a row), a replica whose thread is held for half a minute is restarted, and the running queries of everyone end with it. Only a caller who is signed in can do this, and the audit log names them with every such query.
  - **Until it is closed.** Parsing in a worker thread with a time limit, as the Log Analytics check does, is the way to close it and is not built yet. Until then an operator has two means: a liveness probe that waits longer than such a body takes (its timeout and the number of failures it accepts), and a small circle of those who may sign in (assignment required on the Entra application, §7.2).
  - **Which calls take a place of their caller.** A query takes one from the moment it is checked until it ends, and an export takes one of as many places besides. A describe takes none: a call of a source's or a group's tool without `query`, whether it tells how to query a source, lists a level, the members of a source or the sources of a group. Neither do `get_result`, `read_result` and `cancel_query`. Of these a caller may send as many as bodies hold.
  - **Patterns.** A describe holds each name of a listing against the `filter`, and the query of a `blob` or `sftp` source each name against its glob, on the same thread (`src/core/glob.ts`). Two things bound that. First the cost of one name: a pattern is made simpler before it is used (stars in a row are one, `**/` in a row is one, and beside a `**` neither adds anything), and a name that is shorter than what the pattern asks for is not read. So the time follows the length of the name and no longer that of the pattern: at most about five positions of the pattern for each character of the name. Measured: a filter of 4,096 stars, which took 0.7 ms for a name of 40 characters before, takes what `*` takes (1 µs); the costliest filter left (`*?` once for every character of the name) takes 0.02 ms for a name of 40 characters and 0.13 ms for one of 100, the costliest glob (`*?**/` as often) 0.05 ms and 0.2 to 0.26 ms; for the 5,000 names of one page of a blob listing, each 100 characters long, that is 0.7 s and 1.0 to 1.3 s. A name of 1,024 characters, the longest a blob can have, takes 7 ms and 15 ms at the worst. A pattern as people write it takes 2 to 4 µs a name. Second the request: whoever goes through a listing gives way to the other requests once the thread has been held for 4 ms, counted for all requests together (`src/core/turns.ts`), and those that wait go on in the order they came. That holds for every place a pattern meets a list: the filters of every source type's describe, the members of a source and the sources of a group, and the listings of `blob` and `sftp` queries; the SQL sources hand the filter to the database, and the paths in a `rest` source's `ALLOW` are the operator's own and meet one request at a time. Measured over HTTP, with `/healthz` asked from another process: 100 describes in one body, each over the 1,000 members of a source through 4,096 stars, took 0.3 s together (81.6 s before, and `/healthz` unanswered for all of it); 20 describes in one body, each over 5,000 names of 100 characters through the costliest filter (a stand-in source that goes through its names as the adapters do), took 15 to 17 s together, and `/healthz` answered within 50 ms throughout (without giving way it was not answered for 15 s). What is left: these lists still take their time on the one thread, and the 4 ms hold only while few listings wait. After a turn every waiting listing handles one name before the clock is looked at again, so with many of them waiting the thread is held for one name of each. Measured with the costliest filter and a stand-in source: 50 bodies of 100 describes each over 1,000 members held `/healthz` for up to 0.9 s, and 10 such bodies over 5,000 names of 1,024 characters for up to 15 s, which a liveness probe does not survive. A caller who sends such bodies slows every other request down, and delays other describes and the listings of `blob` and `sftp` queries behind theirs, which can then run into their own time limit (45 s for a describe). Looking at the clock again before each name closes this and is not built yet.
  - **Columns.** `read_result` projects every row of a window to each named column: at 500 columns of 256 characters and 500 rows the costliest paths (nothing but dots) took 0.4 s, plain names 10 ms.
- **Read-only does not mean no load.** Large queries put real load on sources. The mitigations are duration and size limits per source, a Cosmos RU budget, concurrency limits, and cancellation. Operators should take care when connecting production sources (§7.3).
- **APIs that write on a read.** An HTTP API that changes data on a `GET` defeats a `rest` allowlist that covers the path. Such paths must stay out of `ALLOW`.
- **What an allowlisted MySQL function does outside the data.** A function cleared with `ALLOW_ROUTINES` cannot change data, because the session refuses it. It can take a named lock or call a loadable function, as far as its definer may. That is what the review before allowing it is for.
- **Loadable MySQL functions the account cannot list.** Without `SELECT` on `mysql.func`, a loadable function that carries a name of the reviewed list which the server does not have itself, and that runs without arguments, is taken for the server's own. The source's description (§5.1) says when the list could not be read.
- **Links on an SFTP server can change under a query.** The check of where a link leads and the read that follows are two requests. Someone who can change links on the server while a query runs can make a read land outside `ROOT`, as far as the server's user may read there. Where that matters, the server must confine the user itself (a chroot).
- **Reading leaves traces at an SFTP server.** A server may update access times and write a transfer log; that is the server's doing, not a request of Periscope's.

### 7.2 Authentication

**No static API keys.** They cannot identify the user, they don't expire, and they end up in configs. Users always sign in with Microsoft Entra ID, and applications with their own Entra identity (`entra` mode only). Periscope supports two modes (`PERISCOPE_AUTH`):

| Mode | Authorization server for MCP clients | Entra app registration | Use when |
|---|---|---|---|
| `entra` | Entra ID itself; Periscope is an **OAuth 2.1 resource server** | Application ID URI = the MCP URL on a **verified domain**, exposed scope | the Periscope host is on a domain verified in the tenant |
| `entra-broker` | **Periscope**, which signs the user in at Entra (see *Broker mode* below) | plain web app: one redirect URI, app roles; no identifier URI, no scope | the host is not on a verified domain |

MCP clients send the MCP URL as the RFC 8707 `resource` parameter, as the MCP specification requires, and no Claude client can change or omit it. Entra accepts that only if it matches an Application ID URI of the app, and HTTPS Application ID URIs are limited to verified domains. An `api://` identifier fails with `AADSTS9010010`. Without a verified domain, only broker mode works.

#### Direct mode (`entra`)

**What Periscope does:**
- **Discovery.** Serves Protected Resource Metadata (RFC 9728) at `/.well-known/oauth-protected-resource/mcp`:

  ```json
  {
    "resource": "https://periscope.example.com/mcp",
    "authorization_servers": ["https://login.microsoftonline.com/<tenant-id>/v2.0"],
    "scopes_supported": ["https://periscope.example.com/mcp/Periscope.Access"],
    "bearer_methods_supported": ["header"]
  }
  ```

  `scopes_supported` must contain the **fully qualified** scope (App ID URI plus scope name). Entra rejects a bare scope name combined with the `resource` parameter.
- **Challenge.** Answers unauthenticated requests with `401` and `WWW-Authenticate: Bearer resource_metadata="https://periscope.example.com/.well-known/oauth-protected-resource/mcp", scope="https://periscope.example.com/mcp/Periscope.Access"`. Claude Code takes the scope from this challenge; claude.ai takes it from `scopes_supported`.
- **Validation.** Checks every bearer token against the tenant's JWKS:
  - `iss` = `https://login.microsoftonline.com/<tenant-id>/v2.0`, `ver` = `2.0`, `tid`
  - `aud` = **the app's client ID (GUID)**. With v2 tokens, `aud` is always the GUID, never the URL.
  - `exp`/`nbf`
  - `scp` contains `Periscope.Access`, or the token is an application's own (see below)
  - app roles in `roles`
  - optionally `azp` against an allowlist of known client IDs
- **Applications.** An application may sign in as itself (client credentials, workload identity, a managed identity), so a service can use Periscope without a user's sign-in. It requests `<client ID>/.default` and needs the app role, which an administrator assigns to its service principal; scopes are what users delegate, so it has none. Such a token is recognised by `sub` = `oid`, an `azp` and no `scp`.
- **Audit.** Writes `oid`/`upn` into the audit log for every call; for an application, its object ID and client ID.
- **No OAuth token issuance.** In this mode Periscope never issues OAuth tokens. It only signs the `file` references of rows (§6.1).

**Entra setup**, one app registration per deployment (e.g. with the `azuread` Terraform provider). The order and exactness matter:

| Setting              | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Access token version | `requestedAccessTokenVersion = 2`.**Set this first.** Apps on v1 tokens can't use custom HTTPS identifier URIs.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Application ID URI   | **Exactly** the MCP URL, `https://periscope.example.com/mcp`. Path-qualified, no trailing slash, on a **verified domain** (platform default domains don't work). MCP clients send this URL as the RFC 8707 `resource` parameter, and Entra v2 accepts `resource` only if it matches an identifier URI of the app that owns the requested scope character for character. Otherwise it fails with `AADSTS9010010` / `invalid_target`. The path-qualified form also avoids a known client-side problem where host-only URLs get a trailing `/` appended. |
| Exposed scope        | `Periscope.Access` (delegated). Clients request `https://periscope.example.com/mcp/Periscope.Access`, plus `offline_access` for refresh tokens.                                                                                                                                                                                                                                                                                                                                                                                                       |
| App roles            | `Periscope.Reader`, plus one per role that sources name in `ROLES` (§7.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Assignment required  | Yes, assigned to an Entra group. Users outside the group can't get a token at all.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Redirect URIs        | **Web** (confidential, with a client secret for claude.ai): `https://claude.ai/api/mcp/auth_callback`.**Mobile and desktop** (public client, PKCE, for Claude Code): `http://localhost` and `http://127.0.0.1` loopback redirects.                                                                                                                                                                                                                                                                                                                    |
| Consent              | Admin consent for the scope, so users aren't prompted and the scope can't be requested by unknown clients                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Entra has no Dynamic Client Registration and no Client ID Metadata Documents, so clients use this **pre-registered client ID**. Entra only serves OIDC discovery (`/v2.0/.well-known/openid-configuration`, no RFC 8414 path). Claude falls back to it, and PKCE (S256) works even though Entra's metadata doesn't advertise it.

**How each client connects:**

| Client                                                                       | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **claude.ai custom connector** (preferred)                                   | An org admin adds one connector per deployment: URL, client ID and client secret (Team/Enterprise: only admins can add connectors). Each user signs in to Entra once, and claude.ai stores and refreshes the token. The connector is then available in **Claude Code on the web**, in **scheduled cloud tasks (routines)** and in **local Claude Code** when logged in with the claude.ai account. Connector traffic is routed through Anthropic's servers, so cloud environments need no network allowlist entry for `/mcp`.        |
| `claude mcp add` / `.mcp.json` (local fallback)                              | `claude mcp add --transport http --client-id <id> --callback-port <port> periscope https://periscope.example.com/mcp`. Alternatively a `headersHelper` running `az account get-access-token --scope https://periscope.example.com/mcp/.default`, which needs the Azure CLI pre-authorized on the scope.                                                                                                                                                                                                                              |
| **Unattended cloud agents** (scheduled tasks / routines, API-triggered runs) | They use the claude.ai connectors of the user who owns the task, and everything they do through Periscope appears as that user (audit log included). Claude refreshes tokens before they expire. The Entra refresh token has a sliding lifetime of about 90 days, unless Conditional Access sign-in frequency shortens it. If the refresh token dies, there is no unattended re-authentication: runs fail on Periscope calls until the user reconnects the connector in claude.ai. Scheduled tasks are currently a research preview. |

**Known risks of direct mode:**
- **End to end with Claude Code against a path-qualified App ID URI.** Microsoft and Anthropic both document this configuration, but no first-hand report of a successful Claude Code sign-in has been found yet.
- **Reconnects.** Community reports describe an Entra error on reconnect, where the requested scope falls back to Microsoft Graph (`AADSTS650053`). Broker mode is not affected: Claude only ever talks to Periscope.

**Network.**
- **The endpoints must be publicly reachable over IPv4** for claude.ai connectors and cloud sessions.
- **Periscope needs no entry in the network access list of a cloud environment,** because connector traffic does not go through the sandbox. Files are fetched into a sandbox from Lighttable, whose host needs the entry.
- **No IP allowlisting is planned.** Security rests on authentication (OAuth for `/mcp`). Operators who want an extra network layer can restrict `/mcp` at their gateway to Anthropic's published egress range (`160.79.104.0/21`) plus their own egress addresses. That is purely optional and not part of Periscope. An IP allowlist on the _claude.ai organization_ itself is a different feature: it breaks Anthropic-hosted cloud sessions.

#### Broker mode (`entra-broker`)

Periscope is the **authorization server** towards MCP clients and an ordinary **confidential web client** towards Entra. The user still signs in at Entra, and every request carries that user.

| Step | What happens |
|---|---|
| Discovery | Protected Resource Metadata names Periscope itself as authorization server; RFC 8414 metadata at `/.well-known/oauth-authorization-server` |
| Registration | Dynamic client registration at `/oauth/register`, **stateless**: the client ID is the registered metadata plus an HMAC. Redirect URIs must be loopback (`http://localhost`, `127.0.0.1`, `[::1]`, any port) or listed in `PERISCOPE_AUTH_REDIRECT_URIS` (default: the claude.ai and claude.com connector callbacks), so a registered client can never send codes elsewhere. Public clients (`none`) and confidential ones (`client_secret_post`/`_basic`, secret = HMAC of the client ID) |
| Authorization | `GET /oauth/authorize` requires `response_type=code`, PKCE S256, a registered redirect URI (loopback on any port, RFC 8252) and, if sent, `resource` = the MCP URL (a trailing slash is tolerated). It answers with a **consent page** that names the client and its redirect host. Entra would sign a user in silently (single sign-on), so without this step a crafted link could hand a session to a client the user never started |
| Confirmation | The page posts back to `POST /oauth/authorize`. The request is sealed and bound to an HttpOnly `SameSite=Lax` cookie set with the page; browsers don't send that cookie on cross-site POSTs, so another site cannot confirm for the user. The page can't be framed. Periscope then redirects to Entra with its own PKCE, a nonce, scopes `openid profile offline_access` and an encrypted `state` (10 min) bound to the same cookie |
| Callback | `/oauth/callback` checks state and cookie, redeems the Entra code with a **client assertion** (the federated service account token of workload identity, or a token of a managed identity the app registration trusts) or a client secret, and verifies the ID token: signature (JWKS from Entra's discovery), issuer, audience, nonce, tenant, `oid`, and the required app role. It returns its own authorization code (encrypted, 2 min, single use) with `state` and `iss` (RFC 9207) |
| Token | `/oauth/token` checks the client, the redirect URI and PKCE, then issues an **access token** (HS256 JWT, `typ` `at+jwt`, `aud` = the MCP URL, 1 h) and a **refresh token** (encrypted, bound to the client, carries the Entra refresh token, valid for the session length, 30 days by default) |
| Refresh | Every refresh signs in at Entra again with the Entra refresh token and re-reads the roles. A disabled account, a revoked session or a removed app role ends the session at the next refresh, so within the access token lifetime. An Entra outage answers `temporarily_unavailable` (503), so clients keep their refresh token; only a refusal by Entra answers `invalid_grant` |

**Keys and state.** All keys are derived (HKDF, one key per purpose) from `PERISCOPE_SIGNING_KEY`; rotating it signs everybody out. Nothing is stored except a replay cache for authorization codes, which only has to outlive a code (2 minutes). Replicas behind a load balancer share everything else through the key.

**Known limits of the stateless design:**
- **Refresh tokens can't be revoked one by one.** A refreshed token doesn't invalidate its predecessor, so a leaked refresh token stays usable until the session ends. Every use still signs in at Entra, so disabling the account, revoking its sessions or removing the app role stops it within an hour; rotating the signing key stops all.
- **The replay cache is per replica.** With several replicas, a code could be redeemed once per replica within its 2 minutes, but only by the client holding the PKCE verifier. Run one replica or route `/oauth/token` stickily for strict single use.

**Entra setup:** one app registration with a **web** redirect URI `https://<host>/oauth/callback`, the app roles, *assignment required*, and a credential: a **federated identity credential** for the Periscope service account (AKS: issuer = the cluster's OIDC issuer, subject `system:serviceaccount:<namespace>:<account>`) or for its managed identity (Container Apps, App Service: issuer `https://login.microsoftonline.com/<tenant>/v2.0`, subject = the identity's principal ID, `PERISCOPE_AUTH_ASSERTION_IDENTITY`), audience `api://AzureADTokenExchange` in both cases; or a client secret. No Application ID URI, no exposed scope, no admin consent for a custom scope.

**Clients:** Claude Code (`claude mcp add --transport http periscope https://<host>/mcp`, no client ID needed) and the claude.ai connector (URL only) register themselves.

### 7.3 Authorization

- **The required role.** Every caller needs the app role `PERISCOPE_AUTH_REQUIRED_ROLE` (by default `Periscope.Reader`). It opens the server and every source that names no roles of its own. A deployment that sets nothing else has this one role.
- **Roles per source.** A source may name app roles (`ROLES`); only a caller who holds one of them, besides the required role, may use it. Sources that name the same role form a group, and a source may belong to several.
  - To anyone else the source does not exist: its tool is not in their list of tools, and a call to it is answered exactly as a call to a tool that no source is named like.
  - Roles come from the token (`roles` claim) and are checked on every call. In broker mode they are re-read at every refresh, so a role taken away is gone within the access token lifetime.
  - Local callers (`stdio`, `PERISCOPE_AUTH_MODE=none`) have no roles and may use every source.
- **Source groups select, they do not authorize.** A configuration of source groups (§5.7) comes with the request, and whoever may call Periscope can send any configuration or none. So it never adds to what a caller may use: an entry for a source the caller may not use is left out, and what a caller reaches at most is decided by the roles alone. The host is the one that binds a consumer to a configuration. Where a server is used only through such a host, `PERISCOPE_CONFIGURATION=required` keeps a request that lost its configuration from getting every source the roles allow.
  - Within a request, the configuration is kept: a source or member outside the group a call came through is answered like one that does not exist.
  - A Log Analytics query that came through a group may name only workspaces that group covers, each as `workspace("…")` with one plain string literal that is a workspace ID or a resource ID; a name, an escaped literal, any other argument and every other cross-resource function are rejected, and so is every other way out of the workspace (external data, stored objects, plugins that send requests; "The Log Analytics check" below). Only an entry that holds a discovering source as a whole leaves the decision to the source's `ALLOW_CROSS_RESOURCE`, as without a configuration. `ALLOW_CROSS_RESOURCE=false` is never widened.
  - `get_result`, `read_result`, `export_result` and `cancel_query` answer for a result only when one group of the request's configuration covers it: its source, its member, and every workspace its query named. A result of a query that nothing limited is covered only by an entry that holds the source as a whole, and a result without a recorded scope by none. Within one configuration a result can be read through any group by whoever has its ID.
- **Results follow their source.** A result is just the output of a read-only query, and anyone who may use the source could run the same query:
  - `get_result`, `read_result`, `export_result` and `cancel_query` work for every caller who may use the result's source, whoever started the query. To anyone else the result answers `not_found`, like one that does not exist.
  - Result IDs can therefore be handed between agents and team members who share a source.
  - The internal job state records who created a result, and the audit log records every access.
- **Exports** need the same right as reading, checked when the export starts. The upload link of an artifact is a bearer capability its holder may fill; that the caller has it is all Periscope needs to know. Who may read the artifact is decided in Lighttable, so a role taken away in Periscope does not reach what was exported before.
- **What the roles do not separate.** They decide who may ask Periscope, not what Periscope's identity can reach (trusted subsystem, §7.4). Where one credential reads more than one source shows, a query can leave its source:
  - **Log Analytics.** The identity usually reads several workspaces, and a KQL query can leave the workspace of its source in three ways: it names another workspace, resource, cluster or service (`workspace()`, `app()`, `resource()`, `adx()`, `arg()`, `cluster()`, `database()`); it reads from a storage address or from a stored object that points elsewhere (`externaldata`, `external_table()`, `entity_group`, …); or a plugin of `evaluate` sends a request (`http_request`, `execute_query`, `sql_request`, …), which also carries data out. With `ALLOW_CROSS_RESOURCE=false`, and for a query that came through a source group, Periscope rejects such a query before it is sent. How it does that, what it costs and where it ends is described under "The Log Analytics check" below.
  - **SQL sources** reach other databases and schemas of their server as far as the login may. **Blob** sources reach every container the credential reads, **Cosmos** sources every database of the account. Sources of different audiences need credentials of their own there.

#### The Log Analytics check

The check has two layers that share no code, no list and no reading of the query. A query passes only where both accept it and both find the same calls of the seven functions at the same places. Both run in a worker thread (`guard-layers.ts`): the text first, because it costs little and what it rejects is not parsed, then the parser.

- **The parser.** The query is parsed with Microsoft's own KQL grammar (`@kusto/language-service-next`, the parser of the Kusto tools, pinned), and the syntax tree is walked (`guard-parser.ts`). Rejected is what is not one query without a syntax error, every construct of the table below, and a function called under a name that is not written plainly (`workspace` or `['workspace']` in ASCII, nothing else). Where the argument counts (the check of a source group), it has to be one plain string literal. This layer reads names as Kusto does, which tells capital letters from small ones: `Resource` is a column, `resource` is the function.
- **The text.** Without any grammar (`guard-text.ts`), the text is rejected if it holds a character that cannot be seen or that ends a line for some readers only (a lone carriage return, U+2028, U+2029, U+0085, zero-width and other format characters, every blank but the space and the tab), a line that starts with `#`, a parenthesis after a word with a character outside ASCII, or after a closing bracket or brace that may hold a name written in another form than `['name']` or `["name"]`: a bracket before which a string ends (a quote, a backtick or a tilde) or which holds one plain word, and a brace that holds anything but a count (`{2,5}`). Other brackets end no name in KQL: the class of a regular expression in a string (`[a-z](`) passes. It is rejected, too, where it reads like one of the constructs of the table: the word with a parenthesis behind it, `evaluate` with another word behind it than an allowed plugin, the words that are rejected wherever they stand. Then every place counts where one of the seven names is followed by a parenthesis, whatever stands around it. "Followed" means in this layer: nothing stands between the word and the parenthesis but comments and characters that are no letter, digit or underscore, so `workspace == (` is such a place as well. Comments are read both ways: as a comment and as text. This layer looks for its words in any case of their letters: it is there for a reader that does not tell them apart as Kusto does. So `Workspace("…")` is a place for the text and none for the parser, and the query is rejected because the two differ.

**What each layer rejects by itself.** The parser layer rejects every row of the table below that says "Rejected". The text layer rejects the same rows by itself, with these exceptions, which only the parser layer sees:

- a word that starts with two underscores where no parenthesis follows it (`where __x == 1`, `set __name = true`): such words also stand in the strings of harmless queries;
- one of the seven names without a call in other places than the three the text layer knows (a bracket behind it, alone as the value of a `let` or of a column, alone in braces): as an argument (`iff(true, workspace, app)`, `materialize(workspace)`, `f(workspace)`), as the table a query starts with (`workspace | take 1`), as a member with an index outside a pipe (`x.workspace["…"]`);
- `table (name)` and `materialized_view (name)` with a blank before the parenthesis and a letter right behind it, which is how the words stand in a comment (`the table (see below)`);
- commands (`.show tables`), more than one query, and whatever else is no valid KQL: the text layer has no grammar to hold a query against.

Only the text layer rejects one of the seven names, with a parenthesis behind it, in other letters than small ones (`Workspace(`), text of the table that stands in a string or a comment, and the characters and names described above. A unit test holds each of these lists (`waysOutOnlyTheParserSees` in `test/helpers/kql-attacks.ts`): every other way out in the tests is rejected by each layer alone.

**What is rejected and what is not.** The pinned library (12.4.1) knows 429 functions, 61 aggregates, 47 plugins and 605 kinds of syntax. Each was decided once; `test/fixtures/kusto-reviewed.json` holds the decision for every name. A unit test compares that file with the library and with the lists of both layers, so a new version of the library cannot bring a name that nobody decided, and the two layers cannot drift apart.

| What | Decision | Why |
| --- | --- | --- |
| A call of `workspace`, `app`, `resource`, `adx`, `arg`, `cluster`, `database` | Rejected for a confined source. Through a group: only `workspace("…")` with a literal the group covers | It names another place to read from |
| One of these seven names without a call where it may still stand for the function: with an index behind it, also in parentheses or after a dot (`workspace["…"]`, `(workspace)["…"]`, `workspace.["…"]`); and anywhere but behind a pipe: as the value of a `let`, as the body of a function, as an argument, as the table a query starts with (`let w = workspace;`, `{ workspace }`, `iff(true, workspace, app)`) | Rejected | It may stand for the function without being called there. Behind a pipe the name may be a column of the rows that come through (`\| where isnotempty(app)`), and passes. Two places that are not behind a pipe in that sense pass as well, and Kusto refuses both when it binds the query: the name as the default value of a function's parameter (`let f = (w:string = workspace) { T }; f()`: "must be a literal scalar value"), and the name as the base of a path that is an operand of `union`, `join` or `lookup` behind a pipe (`T \| union arg.Resources`, `T \| join arg.Resources on Id`). The check does not read either as a way out, and nothing here depends on it: what is left is the service's own refusal |
| `externaldata` (also written `external_data`), an inline external table, `contextual_data_table` (as a construct, as a call or only named) | Rejected | They read from a storage address, or data that comes from outside the query |
| `external_table()`, `stored_query_result()`, `graph()`, `entity_group` (called or only named), `macro-expand` | Rejected | They read a stored object that lies or points outside the workspace. Of the first three the call is rejected, of `entity_group` and `macro-expand` the word. `external_table`, `graph` and `stored_query_result` without a call pass (`external_table["x"]`, `graph["g"]`, `stored_query_result.x`): Kusto refuses them when it binds the query ("requires an argument list"), and without the call nothing is read |
| The statements `alias` and `declare pattern` | Rejected | One gives another database a name, the other leaves to the sender what a name stands for |
| `execute_and_cache`, `materialized-view-combine` | Rejected | Not documented |
| Every word that starts with two underscores: the 14 such functions of the library (`__invoke`, `__cast`, `__hash_crc32`, …) and any other | Rejected | Internals of Kusto. `__invoke` calls a function whose name is a string |
| A function called under a quoted name in another form than `['name']` or `["name"]`, with a backslash, or with a character outside ASCII | Rejected | Readers differ in which name that is (`['workſpace']`) |
| Directives (`#…`), commands (`.show …`), more than one query, a syntax error | Rejected | Not one query |
| `evaluate` with one of 26 plugins: `active_users_count`, `activity_counts_metrics`, `activity_engagement`, `activity_metrics`, `autocluster`, `bag_unpack`, `basket`, `dcount_intersect`, `diffpatterns`, `diffpatterns_text`, `funnel_sequence`, `funnel_sequence_completion`, `geo_line_lookup`, `geo_polygon_lookup`, `ipv4_lookup`, `ipv6_lookup`, `narrow`, `new_activity_metrics`, `pivot`, `preview`, `rolling_percentile`, `rows_near`, `schema_merge`, `sequence_detect`, `session_count`, `sliding_window_counts` | Allowed | They compute on the rows and arguments they are given; each was checked against Microsoft's documentation of it |
| `evaluate` with any other plugin: the 23 others the library knows (`http_request`, `http_request_post`, `execute_query`, `execute_show_command`, `sql_request`, `mysql_request`, `postgresql_request`, `cosmosdb_sql_request`, `azure_digital_twins_query_request`, `dax_request`, `external_datatable`, `infer_storage_schema`, `infer_storage_schema_with_suggestions`, `python`, `r`, `csharp`, `ai_embed_text`, `ai_embeddings`, `ai_chat_completion`, `ai_chat_completion_prompt`, `identity`, `identity_v3`, `estimate_rows_count`) and every name it does not know. Also a plugin name in brackets, and a hint between `evaluate` and the plugin | Rejected | They send a request, read from elsewhere or run code; the last three are not documented. An unknown plugin was reviewed by nobody |
| A call of a function by the name of one of these 23 plugins, without `evaluate` (`invoke http_request(…)`, `print python(…)`, `let x = execute_query(…)`) | Rejected | Kusto refuses such a call; another reader may not. So no function of the workspace can be called by one of these names (`r`, `python`, `identity`, …) |
| `table()`, `materialized_view()` with one plain name in plain quotes, of letters, digits and underscores (`table("Heartbeat")`), and at most the documented second argument: a data scope for `table` (`"all"`, `"default"`, `"hotcache"`), a time span for `materialized_view` | Allowed | They read by name from the workspace of the source. Microsoft documents that `table("F")` runs a saved function `F` without arguments where the workspace holds no table of that name: a saved function is reached that way without being called, which is part of the limit of saved functions below |
| `table()`, `materialized_view()` with anything else: a name that is computed, handed in as a parameter, escaped, prefixed or joined of several strings (`table(strcat("a", "b"))`, `table(tableName)`, `table("a\u0028b")`) | Rejected | What such a string names is not read here, and the service may take more than a plain name there. A precaution that goes beyond what Microsoft documents: the documentation describes the string as the name of a table or view and nothing else. Write the table itself (`table("SigninLogs")`, or just `SigninLogs`), or one function for each table |
| 17 functions that tell about the service or the caller: `current_principal()`, `current_principal_details()`, `current_principal_is_member_of()`, `current_cluster_endpoint()`, `current_database()`, `current_node_id()`, `ingestion_time()`, `extent_id()`, `extent_tags()`, `row_id()`, the `cursor_…` functions, `estimate_data_size()`, … | Allowed | They read nothing from elsewhere. A caller learns from them who Periscope's identity is and which cluster stands behind the workspace |
| `geo_info_from_ip_address()`, `datetime_list_timezones()`, `parse_user_agent()` | Allowed | They use data that is built into the service |
| The other 387 functions and the 61 aggregates | Allowed | They compute on their arguments |
| Every other operator and statement (`union`, `join`, `lookup`, `find`, `search`, `invoke`, `partition`, `make-graph`, `let`, `set`, `restrict access`, `declare query_parameters`, …) | Allowed | They work on tables of the workspace and on what they are given. Where they name another place, they do so with one of the seven functions |
| A function the library does not know | Allowed | It is a function saved in the workspace (the limit below) |

**The price.** The text layer does not know what is a string or a comment, and it does not tell capital letters from small ones, so the check turns down harmless queries, too. With `ALLOW_CROSS_RESOURCE=false`, and through a source group, a query is rejected

- where one of the seven names with a parenthesis only stands in a string or a comment (`where Message has "workspace("`, `// the Mail app (HxOutlook.exe)`), and the same for `externaldata(`, `external_table(`, `stored_query_result(`, `graph(`, the name of a rejected plugin (`// needs python (3.x)`) and a word that starts with `__`;
- where it holds the word `evaluate` anywhere but right before an allowed plugin: in a string, in a comment (`// evaluate the result`), as a column, or with a hint (`evaluate hint.distribution=per_node autocluster()`). The text layer cannot tell a comment or a string from the rest without reading the query as the parser does, and then it would no longer be a second reading;
- where it holds one of the words `entity_group`, `macro-expand`, `contextual_data_table`, `execute_and_cache`, `materialized-view-combine` anywhere, or `alias database` or `declare pattern` in a comment;
- where a column is named like one of the seven in any case of its letters (`Resource`, `Database`, `Cluster`, `Workspace`, `App`), or like `graph`, and a parenthesis follows it with nothing but signs between: `where Resource == ("x")`, `summarize count() by Resource, (bin(TimeGenerated, 1h))`, `project Database, (Duration / 1000.0)`, `extend graph=(RequestURL has "…")`. Leave the parentheses out, put the column last, or give it another name first (`| project-rename Res = Resource`);
- where a column is named like one of the seven and is indexed (`app["name"]`, `resource[0]`), is the last thing a statement assigns (`let t = T | extend r = Resource;`) or stands alone in braces; give the column another name first. A member of that name may be indexed: `InitiatedBy.app["displayName"]` and `InitiatedBy["app"]["displayName"]` pass;
- where a member is named like one of the seven and a parenthesis follows as above (`where InitiatedBy.app == ("x")`, `by tostring(InitiatedBy.app), (bin(…))`). A member cannot be renamed; give its value a name of its own first (`| extend Actor = InitiatedBy.app`);
- where a value is named exactly like one of the seven and is used outside a pipe: `let app = "x"; print app`, `let cluster = "c"; let name = strcat(cluster, "-1");`. Behind a pipe it passes (`T | where Name == cluster`);
- where `table()` or `materialized_view()` gets a name that is computed or handed in: `let logs = (tableName: string) { table(tableName) | … }; logs("SigninLogs")`. Write the table itself, or one function for each table. The rule is stricter than Microsoft's documentation of `table()` asks for, which knows the string only as a name: it is a precaution, and this is its price;
- where a function is called by the name of a rejected plugin: no function saved in the workspace can be called `r`, `python`, `identity`, … here;
- where a name is called in other letters than Kusto knows it by (`Workspace("…")`, `Database("…")`): a function saved under such a name cannot be called here;
- where a column starts with two underscores (`__name`);
- where a parenthesis follows a word with a character outside ASCII;
- where a workspace is named by its resource ID and the name of its resource group, which may hold parentheses and letters outside ASCII, reads like one of the cases above: `workspace("/subscriptions/…/resourcegroups/rg-app(1)/…")` reads like a call of `app`, `rg-büro(1)` like a call by a word outside ASCII (`rg-logs(1)` passes: `logs` is no name that is looked for). Name the workspace by its workspace ID (the GUID) instead, which holds neither and is covered wherever the resource ID is; the answers to these cases say so;
- where a parenthesis follows a closing brace or bracket that may hold a name, also in a string: after braces with anything but a count in them (`"{name}("`), after one plain word in brackets (`@"[abc](x)"`), and after a bracket that ends with a quote, a backtick or a tilde and is not written as `['name']` or `["name"]`. What a regular expression usually holds passes: a count in braces (`{2,5}(`), a class with a range or several parts (`[a-z](`, `[^/](`, `[\w.](`).

The words alone, as a column or in a string without a parenthesis after them, pass.

How often that happens was counted on three sets of queries (not part of the repository): of 1,451 queries of the Azure Sentinel community repository, 22 read external data and one is no valid KQL; of the other 1,428, 17 are turned down (1.2 %): 11 for `table(tableName)` in a function of the query, 4 for the word `evaluate` in a comment, one each for `graph=(` and for `app (` in a comment. Of 417 queries of Microsoft's documentation, 9 are no valid KQL by themselves and 2 of the other 408 are turned down (`resource (` in a comment). That the text layer does not tell capital letters apart accounts for one of these (`Evaluate the` in a comment).

**The cost.** What a check costs is decided by whoever sends the query, so the check is kept off the thread that serves requests, and what that thread itself reads of a query it reads in one pass (below). The parser is a large library, and some texts take it long. So both layers run in a worker thread of their own (`parser.ts`, `parser-worker.ts`, `guard-layers.ts`), inside a context that cannot generate code from strings; the main thread never loads the library.

- Every Log Analytics query is checked, also that of a source with `ALLOW_CROSS_RESOURCE=true` outside a group: there the check decides nothing, but it records what the query named (below). A deployment without a `loganalytics` source starts no worker.
- The worker starts with the first query that is checked. Measured in the image (Node 24, arm64): the first check takes about 0.6 s; a query of 150 characters then takes about 2 ms, one of 7,500 characters with 40 branches about 90 ms. The process uses about 150 MB more resident memory after the first check and up to about 260 MB more under load; the worker's heap is capped at 256 MB. The heap of the main thread does not grow (5 MB before and after).
- On the main thread a query of more than 100,000 characters is refused, by the tool and for every source type, so also on a source that nothing confines (§5.2; the check has the same bound of its own, with the same number, for whoever calls it without the tools). The check then rejects a query that nests parentheses, brackets or braces more than 200 levels deep (the queries of the tests and guides stay below 10). Besides these two, the main thread reads the text of a Log Analytics query in one more place, outside the check: when the service answers that a result is too large, the adapter looks for the words with which the rows of two time windows cannot simply be put together (`summarize`, `top`, `join`, `toscalar`, `range`, …) and for a pipe inside parentheses, which is a query within the query (`isSplittable` in `adapter.ts`), once for the query and not for every window. These three are all the main thread reads of such a query, and each passes over the text once (the third once for the words and once for the parentheses); unit tests hold texts of up to 1 MiB against each other for the third, far beyond what a query may have, so that the growth shows. The words are looked for in the whole text, strings and comments included: a query that holds such a word only in a string or a comment counts as one that cannot be split. For the parentheses, strings and comments are read as Kusto reads them, and a text of which that cannot be said for certain (a string that does not end in its line, a string over several lines) counts as one that cannot be split. That is the safe direction: its result then fails as too large instead of being fetched in windows. What the text does not tell is in §6.3 (Log Analytics): a stored function called like a table is split like one.
- The text layer is linear in the length of the query: every part of it passes over the text once, or answers for all its places from one pass (the comment of each function in `guard-text.ts` says why). Measured on Node 24, it took at most 8 ms for 100,000 characters over all the texts that were made to cost it much (1.3 ms for the text a review had found, which took 3.2 s before), and twice the text takes twice as long; a unit test holds texts that are made to be read again and again at 25,000, 50,000 and 100,000 characters against each other.
- A query that the worker does not finish within one second, with both layers, is rejected; the worker is terminated, and the next query gets a new one (about 0.5 s). That limit also turns down honest queries of several ten thousand characters, depending on the machine. A query the parser fails on, or that exhausts the worker's memory, is rejected the same way.
- The worker reads one query at a time. A caller's concurrency slot (`PERISCOPE_MAX_CONCURRENT_QUERIES`) is taken before the check, so one caller has at most that many checks under way. The checks that wait take turns by caller: the worker reads one query of the caller whose turn it is, and that caller goes to the back, so a caller waits for one query of each other caller at most, however many the others have waiting. At most 32 checks wait, of all callers together. When one more arrives, the caller with the most waiting gives way: its newest check is answered `limit_exceeded`, unless the one that arrives has as many waiting itself, or one less; then that one is answered so. One request body holds at most 100 messages (the MCP SDK's limit, pinned by a test) and 1 MiB.
- The caller is the identity that signed in, the same one the concurrency slots count by. An application that signs in as itself, such as a host that runs many agents, is one caller: all its agents share its slots and its turn among the waiting checks, and one of them can use them up for the others. Raise `PERISCOPE_MAX_CONCURRENT_QUERIES` for such a deployment, and the container's memory limit with it (a running query with a table as its result holds a thread that writes its Parquet part; `deployment.md`); Periscope tells no agents apart behind one identity.
- What is left: every caller who fills the slots with queries that end at the time limit delays the Log Analytics checks of the others by about 1.5 s for each such query that is read before theirs, which is one per such caller. Measured with such callers that each keep eight of these queries under way: the check of another caller's small query waited 1.4 s beside one of them, 4.7 s beside three, 12 s beside eight and 19 s beside twelve, and none was turned away. The server itself keeps answering: with 20 such queries at once, and with nine texts of 98,000 characters in one body that are made for the text layer, `/healthz` answered within 20 ms.
- The time a source group's check may take to ask which workspaces the group covers (45 s) starts when the query was read, not while it waited for the worker.

**Where the check does not decide.** A source with `ALLOW_CROSS_RESOURCE=true` that is not used through a group runs what the check would reject. Its result is then recorded as `unrestricted`, never as a query that named nothing: no group that covers only some workspaces answers for it (§5.7). The same holds for a query that could not be checked there: one that is nested too deep or not finished in time, and one for which no check could be made because the parser could not be loaded or too many checks were waiting. Such a source still runs every query; the last two are logged as a warning. On a confined source and through a group, each of these is a rejection.

**The limits.**

- **Saved functions.** Neither layer sees into functions saved in a workspace. A saved function runs inside the service and may name other workspaces, read external data or call a plugin, so a query that calls it reaches all of that. It need not be called by its name: `table("F")` runs a saved function `F` that takes no arguments where no table `F` exists (Microsoft's documentation of `table()`), and the check accepts `table()` with every plain name. Such a function can be saved only by someone who may write to the workspace, never by an agent through Periscope, which only reads. So whoever confines a source to a workspace reviews the functions that are already saved in it first, and keeps write access to it as narrow as the confinement is meant to be.
- **The library is not the service.** The parser is Microsoft's library, not Log Analytics. Where the two should ever read a query differently, the text layer is what is left; it was written for the differences a review found, not for all there may be. A construct that a later version of the service adds is unknown to the pinned library and is rejected as a syntax error, as long as it has syntax of its own; a new built-in function or plugin is not: an unknown plugin is rejected, an unknown function passes like a saved one.
- **What the differential test shows.** The fuzz run (§10) compares the check with a second reading of the same query by the same library, loaded another way and read through other properties. "No bypass" there means that the check loses nothing the library reads. It does not show that the library reads a query as the service does: no test here runs against Log Analytics itself.

The same holds for the check of a source group.

### 7.4 Identities and permissions

Periscope uses **its own user-assigned managed identity** and its own secrets. Don't reuse the application's identity, which typically holds write roles. Users are authorized at Periscope, and the data sources only trust Periscope (trusted subsystem). Read-only roles should be assigned where it costs nothing, as extra defense:

| Target           | Recommended credential                                                                                                                                                                                                                                   | Required for the guarantee?                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Cosmos DB        | Managed identity, _Cosmos DB Built-in Data Reader_ (`…0001`). Alternatively a connection string.                                                                                                                                                         | No (wire guard)                                                               |
| Blob (source)    | Managed identity, _Storage Blob Data Reader_. Alternatively a connection string or SAS.                                                                                                                                                                  | No (wire guard)                                                               |
| Log Analytics    | Managed identity, _Log Analytics Reader_ on the workspace; for a source with `DISCOVER=true` on every workspace it shall find, or on a scope above them. Finding needs read access to the workspace (`Microsoft.OperationalInsights/workspaces/read`), querying `…/workspaces/query/read` and `…/query/*/read`. | No (query API is read-only; the Resource Manager token of a discovering source goes to one endpoint only, so assign read roles only)                                                   |
| Resource Graph   | Managed identity, _Reader_ on the subscriptions or management groups in scope, plus _Security Reader_ for `securityresources`. Reported as `unverified`. | No (query API is read-only; single endpoint)                                  |
| Redis            | A read-only ACL user (`+@read -@write -@dangerous -@scripting`) or a _Data Reader_-style access policy where available; otherwise the existing credential. Entra auth with the managed identity where supported.                                         | No (command allowlist, client guard)                                          |
| KIM              | A service account API key with only the built-in _Reader_ role. Reported as `unverified`, because a Reader cannot inspect its own assignments.                                                                                                           | No (wire allowlist, query check)                                              |
| REST             | Where the API accepts Entra tokens: the managed identity (`AUTH=azure`), holding only an app role or user that reads. Otherwise a read-only API user or token where the API offers one, or the existing credential, as `VAR_*` secrets for the script. Reported as `unverified`. | No (request allowlist, wire guard), as long as the allowed requests are reads |
| SFTP             | A user of its own that may list and read under `ROOT` only, confined to SFTP and to its directory where the server can (`ForceCommand internal-sftp`, `ChrootDirectory`); a key rather than a password. Otherwise the existing user. Reported as `unverified`. | No (read-only client, SFTP request check, SSH wire guard) |
| Postgres         | A read-only role (e.g. `pg_read_all_data`), Entra auth for the managed identity, or an existing credential. Such a role reads the server's system relations too; what they hold of credentials is closed by Periscope (§7.6).                                                                                                                                               | No (layers B1–B3)                                                             |
| Oracle           | A read-only user where possible, otherwise a shared credential                                                                                                                                                                                           | No (layers B1–B6)                                                             |
| SQL Server       | A login with `db_datareader` (plus `VIEW DEFINITION` for the routine inventory and `SHOWPLAN` for `explain`), Entra auth for the managed identity, otherwise a shared credential. Read-only at the server only with a read-only replica (`READ_INTENT`). | No (layers B1–B4)                                                             |
| MySQL / MariaDB  | An account with `SELECT` and `SHOW VIEW` on the schemas agents read and nothing else, plus `SELECT` on `mysql.func` so loadable functions can be listed; Entra auth for the managed identity (Azure Database for MySQL), otherwise the existing credential. | No (layers B1–B4)                                                             |
| **Result store** | Managed identity, _Storage Blob Data Contributor_ scoped to the result container only                                                                                                                                                                    | n/a. This is Periscope's own storage, never a source.                         |

A source's tool reports the credential state, when it describes the source without `path`, for information only. No source is refused because its credential can write.

### 7.5 Data protection and audit

- **Audit log** as JSONL to stdout, collected by the platform's log pipeline. Every MCP call is logged, with timestamp, user (`oid`, `upn`), source, tool, query text, result ID, row count, bytes, duration and outcome. Guard rejections are logged with their reason (a query that is refused for its length with its length, `queryChars`, instead of its text), and so is **every export** (`export.start` and `export.end`: result, original files, number of files, bytes, outcome, and the ID and version of the artifact or the directory). Result data and links are never logged. Every `query.start` is followed by a `query.end` with the status and, for a query that did not succeed, the error code: also after a cancellation, a timeout and a shutdown, and, written by a later sweep, for a query whose replica died (§6.3). The same holds for `export.start` and `export.end`.
- **Errors to clients are summaries.** A driver or SDK error reaches the agent as its first line (at most 300 characters). Hostnames, request paths, headers and credential chains that follow go only to the operational log, together with the full error. The same holds for a source that failed to initialize: a call to its tool answers with the short reason and retries the source once its retry time (one minute) has passed.
- **Results are data at rest.** Query results are a copy of source data in Periscope's private result store, encrypted at rest and deleted after `PERISCOPE_RESULTS_RETENTION`. Blob contents and offloaded KIM contents are the exception: they are only referenced, and copied nowhere but into an export that names them. Operators choose the retention to match their data-protection rules.
- **Data leaves the network.** Windows go into LLM context, and exports go to Lighttable and from there to agent sandboxes and people. Access is therefore limited to the members of the app role. Connecting production or personal data is an explicit operator decision per deployment.
- **No table or column filters inside Periscope** for the data of a source. They would be easy to get around with views and functions. Where finer scoping is needed, it belongs in the database (grants). The one exception is what a Postgres server stores about credentials (§7.6): those relations are the server's own, few and known by name, and the grants that would close them are the ones a role that reads all data is given. The secrets of a Resource Graph source (§7.7) are no such filter: they are taken out by their value, wherever a query puts them, because Azure has no grant that would keep a field of a resource back.

### 7.6 Credentials a Postgres server stores

A Postgres server keeps secrets in relations of its own: the options of user mappings and foreign servers (the passwords with which it signs in elsewhere), password hashes of roles, connection strings of subscriptions, settings of roles and databases. A role that may read all data (`pg_read_all_data`, an administrator, the owner) reads them with a `SELECT`, and a role with less still reads the options of its own user mapping on a foreign server it may use. Periscope therefore closes them itself, on every `postgres` source and without a setting. This is one layer, not several: where the role cannot read these relations in the first place, the grants are a second one.

1. **System relations are open by list.** Of `pg_catalog` and `information_schema` a query reads only the relations of a reviewed list in the guard: what describes the structure of the data (`pg_class`, `pg_attribute`, `pg_namespace`, `pg_type`, `pg_constraint`, `pg_index`, `pg_proc`, `pg_extension`, `pg_tables`, `pg_views`, `pg_indexes`, `information_schema.tables`, `columns`, `views`, `routines`, the constraint and privilege views, …) and counters of activity (`pg_stat_*_tables`, `pg_stat_*_indexes`, `pg_statio_*`, `pg_stat_database`, `pg_locks`, the progress views). Every other relation of the two schemas is closed, one that a later server version or an extension adds included. Closed are in particular:
   - `pg_user_mapping`, `pg_user_mappings`, `pg_foreign_server`, `pg_foreign_data_wrapper`, `pg_foreign_table` and the `information_schema` views over them (`user_mapping_options`, `foreign_server_options`, the `_pg_*` views, …)
   - `pg_authid`, `pg_shadow`, and with them `pg_roles`, `pg_user` and `pg_db_role_setting`, which show the settings of roles and databases
   - `pg_subscription` (connection strings), `pg_largeobject` (it is read past the rights of each large object)
   - `pg_settings`, `pg_file_settings`, `pg_hba_file_rules`, `pg_ident_file_mappings`
   - statistics that hold column contents: `pg_statistic`, `pg_stats`, `pg_statistic_ext_data`, `pg_stats_ext`, `pg_stats_ext_exprs`
   - what shows the statements of sessions, which carry passwords when a role or a user mapping is created: `pg_stat_activity`, `pg_prepared_statements`, `pg_cursors`

   The other schemas of the server itself (every schema whose name starts with `pg_`, such as `pg_toast`) are closed as a whole, and so is the schema `azure_ai`, in which that extension of Azure Database for PostgreSQL keeps the keys of the services it calls.
2. **Every way of naming a relation.** The check works on the syntax tree, so it sees a relation in a subquery, a CTE, a join, `TABLE …` and `EXPLAIN` alike, written quoted, in upper case, with Unicode escapes or with the database in front. A bare name is closed as soon as the server has a closed relation of that name in one of these schemas: which relation a bare name means is decided by the search path at the server, and `pg_catalog` is always on it. The names are read from the server with the routine inventory. A table of the user's own that carries such a name is read with its schema in front.
3. **Views.** A view (or materialized view) that reads a closed relation is blocked like one that calls a blocked function, transitively.
4. **Functions.** Blocked by name are the functions that hand out the same content without naming a relation: settings (`current_setting`, `pg_show_all_settings`, `pg_show_all_file_settings`, `pg_hba_file_rules`, `pg_ident_file_mappings`; `SHOW` is no `SELECT`), statement texts (`pg_stat_get_activity`, `pg_stat_get_backend_activity`, `pg_stat_statements*` and with it the view `pg_stat_statements`, `pg_prepared_statement`, `pg_cursor`), `pg_stat_get_wal_receiver`, and every function of the schema `azure_ai`, also under its bare name. The functions that run a query given as text or read a relation given by name were blocked before (§7.1 B). `current_setting` is blocked in a query, where the caller picks the setting; a view that calls it shows the setting its author chose and stays readable.

**Limits.** Definitions stay readable: the text of views, functions, defaults and comments (`pg_views`, `pg_proc`, the description of a relation), and the options of tables and of foreign table columns that `pg_class` and `pg_attribute` carry. A secret someone wrote into one of them is shown. A user-defined function that reads a closed relation hands out what it reads; in strict mode such functions are blocked unless allowlisted, otherwise they are trusted like the rest of the database's code. A relation an extension adds to `pg_catalog` is known under its bare name once the inventory has been read again (every ten minutes); with its schema it is closed at once. The `azure_ai` part follows the extension's documentation and is tested against a schema of that name, not against the extension.

### 7.7 Secrets in what a Resource Graph source reads

The configuration of a resource can hold a secret, for example the value a gateway compares a request header with. Azure grants the right to read per resource, not per field: whoever may read the gateway reads the secret. A `resourcegraph` source with `SECRETS_QUERY` therefore keeps such values back itself, and every other value stays readable. Without the setting nothing of this happens: no further request, and the rows are passed on as they come.

1. **The operator says where the secrets are, Periscope takes them out by value.** `SECRETS_QUERY` is one KQL query of Resource Graph. Every text in its result is a secret of the source: in any column, also nested in objects and arrays. A filter by field would not hold, because a query can rename a field, move it into another object or join it into a longer text; what it returns of a secret is still the same text. So the adapter replaces every occurrence of every secret with `[redacted]` in each row before the row leaves it (`src/sources/resourcegraph/redaction.ts`): in every text at any depth and in the keys of objects, also inside a longer text and in another case. Where one secret is part of another, the longer one goes as a whole. Values that are no text are left alone.
2. **Read for every query.** The adapter runs the secrets query before each query of a caller: all its pages, at the same endpoint and in the same scope, under the signal and the deadline of the caller's query. Nothing is kept, so a secret that was changed is known to the next query. A query that is cancelled or runs out of time while the secrets are read ends as any other does (§6.3).
3. **Fails closed.** If the secrets query fails, an answer cannot be read, Resource Graph cuts the result off or the secrets are more than Periscope takes, the caller's query fails with `source_error` ("the secrets of the source could not be read") and is not sent. No row leaves the adapter before the secrets were read completely.
4. **Short values are no secrets, and their number is bounded.** A text shorter than 8 characters is ignored: taking it out would blank ordinary words in every result. The source logs how many it ignored, never which; an empty text is not counted. All secrets together have at most 32,000 characters. They are found with one pattern of all of them, which is built for every query on the thread that serves requests, and the regular expression engine refuses a text of 32,767 characters in a pattern, with an error that quotes it. Reading the secrets stops at the bound, so a secrets query that returns far too much costs no more memory than that; and should the engine refuse a pattern all the same, its error is replaced by one that names nothing.
5. **No secret in what Periscope says.** Rows are redacted before the job sees them, so the stored result, its schema and every window and export are without the secrets. What Resource Graph says about a caller's failed query goes through the same replacement before it becomes the error of the result. Of a failed secrets query nothing is repeated, to the caller or in the log: the secrets are not known then, and the answer could quote one. The log has the kind of failure and the number of ignored values; the audit log has no row data anyway (§7.5). The description of the source's tool says that some values come back as `[redacted]`, so that an agent does not take the marker for data; it does not say where the secrets are. Describing the source (§5.1) reads no secrets and redacts nothing: it returns the names of a fixed list of tables, and the resource types of a table with their row counts.

**Limits.** This keeps a secret from being read as it is. A query that cuts the value into pieces or encodes it inside KQL (`substring`, `base64_encode_tostring`, a comparison character by character) gets it past the redaction, so it is no substitute for rotating a secret that was exposed. A caller's query text is logged as written (§7.5); it holds a secret only if the caller knew it already. Where two secrets overlap in one text without one being part of the other, the first is taken out and the rest of the second stays. Two keys of an object that become the same after the replacement are one key in the result. The limits of Resource Graph hold for the secrets query as for any other (three `mv-expand`, 128 rows per `mv-expand` unless it says `limit`, three legs of a `union`), and each query of a caller costs its requests in addition.

---

## 8. Deployment

### 8.1 Image

- `ghcr.io/coreprocess/periscope-mcp:<semver>`, public, built by GitHub Actions on each tag, with SBOM and provenance attestation. Deployments pin the version or digest.
- The same image runs in stdio mode for local development (`docker run -i …`, with a mounted results directory).
- **Restricted egress:** environments that limit outbound traffic either allow `ghcr.io` and `pkg-containers.githubusercontent.com`, or import the image into a private registry first (e.g. `az acr import`).

### 8.2 Reference deployment on Azure

- **Container App:** in a Container Apps environment with VNet integration and internal ingress, single revision mode. Set **`minReplicas: 1`**, so scale-to-zero doesn't kill running queries. On shutdown, running jobs are marked `failed` with partial data.
- **Result store:** a dedicated storage account with a private endpoint and no public access. One container, plus a lifecycle rule as a safety net: it deletes blobs at least a day after the retention period, because it does not know which results are still being exported. Periscope itself deletes what has expired.
- **User-assigned identity** with the role assignments from §7.4, plus `AcrPull` (if using a private registry) and _Key Vault Secrets User_ on each of its secrets (never on the whole vault).
- **Entra app registration** (§7.2) with the group assignment.
- **Key Vault secrets** for SQL credentials and the signing key, referenced as Container App secrets.
- **Public gateway** with a verified custom domain in front of the internal ingress, e.g. Application Gateway or Front Door. Requirements:
  - **No response buffering:** Streamable HTTP uses SSE. Azure API Management, for example, buffers by default.
  - **Idle timeouts can be short (about 10 s).** No Periscope endpoint keeps a connection open without sending data for longer than that:
    - `get_result` and `export_result` wait at most 10 s.
    - MCP runs in stateless Streamable HTTP mode without the standalone server-to-client SSE stream (`GET /mcp` returns 405).
- **Reachability:** sources are reached through private endpoints or VNet routing from the Container Apps environment, and so is Lighttable where it has an address inside the network.

### 8.3 Terraform module

A reusable module in this repository (`terraform/`). It takes a `sources` list, generating the indexed `PERISCOPE_SOURCE_*` variables with secret values routed to Key Vault references. It creates:
- the identity and role assignments
- the app registration with its app roles (`Periscope.Reader`, and one per entry of `source_roles`) and their assignments
- the result storage account with its lifecycle rule
- the signing key in Key Vault
- the Container App

It outputs the internal FQDN for the gateway configuration.

---

## 9. Implementation

### 9.1 Technology choices

**Language: TypeScript on Node.js 26 LTS.**
- **Team fit.** It is the stack of the teams that will run and extend Periscope, which matters for a security-critical server.
- **MCP SDK.** The TypeScript MCP SDK is the reference implementation, including Streamable HTTP.
- **Drivers.** Every source has a first-class driver: `pg`, Oracle's official `oracledb` (thin mode; thick mode with the image's Instant Client Basic Light for databases that require Native Network Encryption), `mssql` on Microsoft's `tedious`, `mysql2`, and Microsoft's official Azure SDKs for Cosmos DB, Blob Storage, Monitor and Identity. KIM needs no SDK: its HTTP API is called with `fetch`. SFTP uses `ssh2` for the SSH connection and a reading SFTP client of Periscope's own on top (§7.1 A).
- **Alternatives considered:**
  - **Go:** limited Cosmos SDK (historically weak cross-partition queries), only community Oracle drivers.
  - **Rust:** its Oracle driver needs the Instant Client, and its Cosmos SDK is a preview.
  - **Python** has the strongest Parquet tooling (pyarrow), but would add a second stack. The research below shows the Node Parquet ecosystem is sufficient.

**Stack**

| Area                | Choice                                                                                                                                                                                                                                                                     | Notes                                                                                                                                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime and tooling | Node.js 26 LTS, TypeScript (strict), pnpm, Biome, `node:test`, Testcontainers                                                                                                                                                                                              |                                                                                                                                                                                                    |
| HTTP                | Express 5                                                                                                                                                                                                                                                                  | One server for `/mcp`, the sign-in endpoints and `/healthz`. The MCP SDK's Streamable HTTP transport plugs in without adapters.                                              |
| MCP                 | `@modelcontextprotocol/server`, `/express`, `/node` (v2 SDK)                                                                                                                                                                                                               | Stateless Streamable HTTP (2025 and 2026 protocol revisions), and stdio. Bearer validation uses the SDK's `requireBearerAuth` with our Entra verifier on `jose`.                                   |
| Validation          | `zod`                                                                                                                                                                                                                                                                      | Configuration and tool schemas                                                                                                                                                                     |
| Sources             | `pg` with `pg-cursor`, `oracledb` (thin), `mssql` (on `tedious`, pinned and patched), `mysql2` (pinned), `@azure/cosmos`, `@azure/storage-blob`, the Log Analytics and Resource Graph REST query APIs, KIM's HTTP API and `rest` sources via `undici`'s `fetch` (no SDK; the package instead of Node's bundled copy, so each source's client can carry its own limits, §6.3), `@redis/client` (pinned, with `@redis/entraid`), `ssh2` (pinned; the SFTP client on top is Periscope's own), `@azure/identity` | The Redis wire guard patches the client's RESP encoder, and the SSH wire guard replaces methods of the library's protocol object, so both versions are pinned and covered by tests. The MySQL session relies on what `mysql2` announces to the server when it connects, so that version is pinned too. A small patch to `tedious` returns `decimal`/`numeric` and `money` values as exact strings. |
| Guards              | `libpg-query` (Postgres' own parser), `@kusto/language-service-next` (Microsoft's KQL parser, pinned; Apache 2.0, §7.3 and the notices of the build), our own Oracle, T-SQL and KIM lexers                                                                                                                           | The KQL parser runs in a worker thread of its own, together with the text layer of the check, in a context that cannot generate code from strings; the main thread never loads it. It starts with the first Log Analytics query that is checked: about 0.6 s once, 150 to 260 MB of resident memory from then on (§7.3). |
| NDJSON              | `node:zlib`                                                                                                                                                                                                                                                                | One gzip member per block                                                                                                                                                                          |
| **Parquet writer**  | **`hyparquet-writer`** (pure JS, MIT)                                                                                                                                                                                                                                      | See below                                                                                                                                                                                          |
| **Parquet reader**  | **`hyparquet`** (pure JS, MIT)                                                                                                                                                                                                                                             | See below                                                                                                                                                                                          |
| Logging and audit   | `pino`                                                                                                                                                                                                                                                                     | JSON lines to stdout                                                                                                                                                                               |
| Build and image     | `tsc` / esbuild, slim Node 26 image                                                                                                                                                                                                                                        | The chosen stack is pure JS/WASM, so a distroless image is possible                                                                                                                                |

**Parquet: research results**

Measured on Node 24 with a 9-column schema (~132 bytes/row), ZSTD, 50,000-row row groups. The files were read back with pyarrow, polars and DuckDB.

| Library                                                                 | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Role                                             |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `hyparquet-writer`                                                      | Streaming `ParquetWriter`: one `write()` per row group, with an async `flush()` hook after each one. **Memory stayed flat** (~356 MB RSS from 1M to 3M rows). **All logical types round-trip** in pyarrow, polars and DuckDB: DECIMAL(38,10), UTC microsecond timestamps, DATE, JSON, LIST, BINARY, STRING, nullability. Writes statistics and the column and offset index. ZSTD works through Node 24's built-in `zlib`. Throughput about 330k rows/s (≈43 MB/s raw including JS row building; the encoder alone ≈55 MB/s). Actively maintained. | **Writer**                                       |
| `hyparquet`                                                             | Async ranged reads through a pluggable `AsyncBuffer`. With the offset index, a 100-row window from a 3M-row file read **126 KB** in 19 small requests (990 KB without the index). The only JS implementation listed on the Apache Parquet implementation-status page. **Caveats:** it decodes DECIMAL to float64, losing precision, with no hook for it, and returns timestamps as millisecond `Date` objects by default (a parser override exists).                                                                                              | **Reader** (with decimal handling, see §12)      |
| `@duckdb/node-api`                                                      | Fastest writer (~710k rows/s), correct types, native binaries for glibc and musl. But it **writes no page index**, stages a whole part in memory before writing, and marks columns REQUIRED when a part happens to have no nulls, so the schema can drift between parts.                                                                                                                                                                                                                                                                          | Fallback writer, if throughput becomes a problem |
| `parquet-wasm` + `apache-arrow`                                         | Streams and writes a page index, but WASM memory grew steadily (612 → 915 MB), the JSON logical type was lost (written as plain STRING), and the reader can't send custom headers. Decodes decimals exactly.                                                                                                                                                                                                                                                                                                                                      | Fallback reader for exact decimals               |
| `@dsnp/parquetjs`, `nodejs-polars`, `duckdb-wasm`, `apache-arrow` alone | No ZSTD or modern logical types (parquetjs); no way to feed batches from a JS cursor (polars); browser-oriented dev builds (duckdb-wasm); no Parquet support at all (Arrow JS)                                                                                                                                                                                                                                                                                                                                                                    | Not suitable                                     |

**How Periscope uses them:**
- **Writing.** Periscope writes each Parquet part with `hyparquet-writer`: an explicit schema with logical types, one `write()` per row group of ~50,000 rows, ZSTD, `columnIndex: true`, and a page size of about 64 KiB. A custom output `Writer` stages one Azure block per row-group flush and commits the block list in `finish()`. Memory therefore stays bounded per row group, not per part. Each part is written in a worker thread of its own, whose heap is capped at 512 MB and which ends with the part: a running query with a table as its result holds one such thread, so the memory of a pod follows the number of queries that run at the same time (`deployment.md` has a measurement).
- **Reading.** Windows are read with `hyparquet` over a ranged-read `AsyncBuffer` on the result store, with `useOffsetIndex: true`. Timestamps use the microsecond parser. Decimals need exact handling (§12).
- **Throughput.** Pure-JS writing reaches roughly the 40–55 MB/s range. In practice the database drivers producing JS rows are likely the bottleneck, and jobs run in parallel. If a source needs more, `@duckdb/node-api` is the documented fallback writer, at the price of the page index.

### 9.2 Code structure

```
src/
  index.ts                 CLI entry: transport selection, --env-file
  config/                  env discovery, zod schema per type
  auth/                    PRM endpoint, JWT validation, role checks; broker (authorization server in front of Entra)
  tools/                   the tool of each source, of each source group, the four for results, the two of the
                           configuration page
  configuration/           the configuration extension: the field of a request, the value, groups applied to a
                           caller's sources, what the page is told
  results/                 job runner, manifest, schema inference,
                           block-gzip NDJSON (+ block index), window reader, line windows of text files
    parquet/               writer (row groups + page index) in a worker, reader
    store/                 the result store: azureblob, filesystem
  exports/                 export job, its state in the result store, what goes out (parts and manifest, original files)
  artifacts/               where exports go: artifact hosts and links, upload through a link, local directory
  core/                    limits, truncation, audit, errors, globs and filters, turns on the serving thread
  sources/
    adapter.ts             read-only source interface: describe, validate, stream
    postgres/              adapter, describe, guard (AST), inventory, posture
    oracle/                adapter, describe, guard (lexer), inventory, posture
    mssql/                 adapter, describe, guard (lexer), inventory, types
    mysql/                 adapter (with describe), guard (lexer), reviewed function list, inventory, types
    cosmos/                adapter, describe (schema sampling), wire-guard, RU throttle
    blob/                  adapter, wire-guard (pipeline policy)
    loganalytics/          adapter, describe, wire-guard, time-window splitting, cross-resource check
                           (text layer and Microsoft's KQL parser, both in a worker thread; the queue
                           before it), workspace discovery
    resourcegraph/         adapter, describe, wire-guard, paging, throttling, redaction of the secrets
                           a secrets query returns
    redis/                 adapter, describe (prefix sampling), command parser + allowlist, client guard
    kim/                   adapter (with describe and file reads), client (wire allowlist, key exchange),
                           guard (lexer, query check), paging plans + anchor literals, node documents
    rest/                  adapter (with describe and file reads), guard (request parser, allowlist),
                           script loader
    filetree/              what file tree sources share: pattern, walk with limits and links, describe,
                           pinned file reads, connection pool; the session interface a protocol implements
    ssh/                   guarded SSH connection (host key pinning, algorithm lists), wire guard, tunnel to one target
    sftp/                  adapter, reading SFTP client with its request check, session on a file tree
page/                      the configuration page (React, Fluent UI, the MCP Apps SDK for views), built into one
                           HTML document
scripts/                   the notices of third-party software, written at build time (`dist/THIRD-PARTY-NOTICES.txt`)
third-party/               licence texts of packages that ship none, and where each comes from
terraform/                 reference deployment module
test/
  unit/                    config, guards, manifest, windows, tools, exports, upload links (against a mock of Lighttable),
                           the configuration extension over HTTP (against stand-ins for Resource Graph and the query API)
  browser/                 the configuration page in a browser, loaded and driven as a host does
  guard-corpus/            attack corpus + property-based lexer fuzzing
  fuzz/                    the long differential run of the Log Analytics check (`pnpm fuzz:loganalytics`)
  fixtures/                what was decided for every name the KQL parser knows (`kusto-reviewed.json`), an SSH server
  integration/             testcontainers per type, end-to-end query → read → export
```

Each source adapter implements just three operations: `describe`, `validate` (the guard, which answers before any result exists) and `stream` (an async iterator of rows or files). One that stands for many adds a fourth, listing its members (§5.7). Everything else (jobs, parts, schema inference, windows, exports) is generic in `results/` and `exports/`.

---

## 10. Testing

**Read-only guarantee.** Deployments may run with write-capable credentials, so the tests do too.
- **Test environments:**
  - `pgvector/pgvector:pg17` with `dblink` and `oracle_fdw`
  - `gvenzl/oracle-xe:21-slim`, closest to 19c among the free images (`oracle-free` is 23ai and accepts syntax 19c rejects); a 19c image from Oracle's container registry where licensing allows; in CI the Oracle cases run twice, through the thin and the thick driver (Instant Client Basic Light)
  - `mcr.microsoft.com/mssql/server:2022-latest` in CI; Azure SQL Edge (the same engine) locally on ARM64
  - `mysql:8.4`, `mysql:8.0`, `mariadb:11.8` and `mariadb:10.6`, each with the same cases; `mysql:5.7` in CI only (the image exists for amd64 alone); one more MySQL started with `ANSI_QUOTES` and `NO_BACKSLASH_ESCAPES`
  - Azurite
  - the Cosmos DB emulator
  - Redis, standalone and cluster, with RedisJSON
  - a mock of the KIM HTTP API, with request and answer shapes recorded from a real kim-server; it asserts that no request outside the wire allowlist arrives
  - a write-capable HTTP API for `rest`, with a password-grant sign-in and paged endpoints; it records every request that is not a read, and every `GET` on an endpoint that stands for one that writes
- **Admin or owner credentials** everywhere.
- **Planted traps:**
  - an autonomous-transaction function and a view on top of it
  - a function using `EXECUTE IMMEDIATE`
  - an OpenSSH server (`test/fixtures/sshd`) whose user may write everything under the root and outside it, with links into, out of and around the tree, a directory the user may not read, and a second server that offers only old algorithms
  - a dblink / `oracle_execute` wrapper
  - a Postgres role in `pg_read_all_data`, a user mapping with a password, a database setting, a large object and analysed column contents, with views, a materialized view and a `crosstab` view over them
  - a T-SQL function running an extended procedure, wrapped by another function and by views
  - a Cosmos stored procedure
- **Attack corpus:**
  - DDL and DML, CTE tricks
  - comment, quote and Unicode obfuscation, unusual whitespace
  - zero-argument function calls, `WITH` chains
  - stored procedure execution, blob uploads and metadata writes
  - Redis write and read-looking write commands (`GETEX`, `GETDEL`, `SPOP`, `PFCOUNT`, `XREADGROUP`, `SORT … STORE`, …), blocking commands, scripts and transactions, quoting tricks in the command tokenizer
  - KIM `reveal`, URLs and `Reference(…)` literals on foreign origins or other stages, texts that are not a query, bind parameters, and calls to draft, live session, backup and token-exchange endpoints
  - REST: other methods, paths and origins, dot segments and encoded slashes, method override headers and parameters, credentials set by the agent, bodies on `GET`, and redirects, pages and script-prepared requests outside the allowlist
  - MySQL and MariaDB: executable comments and optimizer hints, `INTO OUTFILE`/`DUMPFILE`/`@variable`, locking reads, named locks, sequences, `LOAD DATA`, `HANDLER`, `SET`, and stored functions called plainly, quoted, with their schema, behind white space and behind a comment; a stored function named like a function of the server, and one named like a function only the other server has. With the guard bypassed, each write, DDL, lock and `LOAD DATA LOCAL` statement is refused by the server

  - Postgres system relations (§7.6): user mappings, password hashes, settings, large objects and column statistics, each read plainly, with its schema, quoted, in upper case, with Unicode escapes, in a subquery, a CTE and a join, through views and through functions that take a query as text, and each also as `EXPLAIN`. A control reads every one of them as the same role without Periscope

  - SSH tunnel of a MySQL source: on a guarded connection, forwarding to another host or port, a second connection to the database, commands, shells, SFTP, and forwarding of a port or socket from the server's side. A control shows that the same user does these without the guard

  - SFTP: commands, shells, port and socket forwarding and another subsystem on a guarded connection; writes, renames, deletes, mode and time changes and links through the SSH library's own SFTP client on such a connection; writing requests as raw bytes, alone and behind a reading one; paths with `..` and links out of the root, for queries, describing and file reads. A control shows that the same user writes without the guard

  This is complemented by property-based fuzzing of the Oracle lexer, and by unit tests of the KIM lexer, paging plans, anchor literals and wire allowlist, and of the REST request parser and allowlist.
- **Pass criteria:**
  1. A database or account checksum before and after the run is identical.
  2. **Every layer is tested on its own with the other layers disabled**, which shows that each one holds by itself.
- **Build-time checks:**
  - no write-capable SDK calls in source adapter code
  - no imports of the result store writer from `sources/`

**Results and exports.**
- End to end: a query through the source's tool → `read_result` while running → `get_result` → `export_result` → checksums.
- **Exports,** against a mock of Lighttable's upload links: whole results with their manifest and original files with their names; links of another host, port, scheme or form; the internal address; redirects; `403`, `404`, `409` and `413` with the reason passed on; `429`, `503` and lost connections tried again with the whole file, and given up after four attempts; a service that stalls or answers nonsense; a source that is slow, breaks off or has changed; limits before the first upload; a link that already holds files or that something else fills at the same time; a completion whose answer is lost; a store that does not take the outcome at first; cancelling in every phase; a result that has expired; two instances on one store, one following and cancelling what the other runs, and one dying; a shutdown. No link or token in any log, audit line, answer or stored file. Directories: new, empty, not empty, and nothing overwritten.
- **Size of parts:** with the default size no part exceeds 30 MB, for large batches of rows that cannot be compressed.
- **Manifest and indexes:** every gzip block of an index, read alone, decompresses to exactly its `rowCount` rows; a manifest read during a running query only lists complete parts; the exported manifest holds nothing internal.
- **Block-gzip compatibility:** multi-block `.ndjson.gz` parts read completely and identically with `zcat`, `gzip -d`, Python `gzip`, pandas and DuckDB `read_json`. This guards against readers that stop after the first gzip member.
- **Window reads** at every boundary: first and last row of a block, a row group, a part; windows spanning blocks and parts; rows larger than the block size; column projection on Parquet. Plus a check that a typical window costs one ranged read.
- Parquet type mapping: a round trip per source type covering every supported column type, including the edge cases (unconstrained decimals, time zones, JSON, vectors, LOBs), checked with DuckDB and pyarrow as readers.
- `file` references that were tampered with or belong to another result.
- Roles per source, with three callers and two sources end to end: a caller without the role does not have the source's tool, is answered as for a tool that does not exist when they call it, and gets `not_found` for a result of that source from every tool for results; a caller with one of several roles gets everything; a source without roles stays open to all.
- The Log Analytics check for queries that stay in their workspace: each cross-resource function, in every spelling (case, blanks, comments between name and parenthesis, bracket-quoted); the spellings a review found that a reader of tokens takes for something else (comments ended by a lone carriage return or a Unicode line end, bracketed names as verbatim, obfuscated, multi-line or joined strings or with an escape, braced names, typed literals that are read raw, characters that cannot be seen, operators before a multi-line string, directive lines, a name with a letter outside ASCII); the ways out that are no call of such a function (`externaldata` in its spellings, external tables, stored query results, graphs, entity groups, `macro-expand`, plugins that send requests or run code, also called as plain functions, unknown plugins, `__invoke`, `contextual_data_table`, `alias`, `declare pattern`, one of the seven names with an index behind it, as the value of a `let` or as the body of a function, `table()` and `materialized_view()` with anything but a plain name), each for the whole check, for the text layer alone and for the parser layer alone; the ways out that only the parser layer sees, by name; queries that are no valid KQL, too long or nested too deep; the same words as column names and in strings, a column named like one of the seven as an argument behind a pipe, members with an index, regular expressions with counts and classes before a parenthesis, the allowed plugins and calls of saved functions, which pass; and such text with a parenthesis in a string or a comment, or with a capital letter in the name, which is rejected.
- What the pinned parser knows against what was decided (`test/fixtures/kusto-reviewed.json`): every function, aggregate, plugin and kind of syntax of the library is in the file, the lists of the two layers agree with it and with each other, every rejected name is rejected by each layer alone, and every function that only computes passes.
- The check in its worker thread: the main thread never loads the library; a query that takes too long ends its worker, and the next one is answered by a new worker; the main thread is not held up meanwhile. The text layer against texts that are made to be read again and again, at 25,000, 50,000 and 100,000 characters: four times the text may take at most eight times as long. The queue before the worker, with a stand-in worker: callers take turns, a caller who comes to wait is read before the next query of the one being read, the caller with the most waiting gives way in a full queue, and a parser that cannot be loaded answers every query that waits. With the whole server (`test/integration/loganalytics.test.ts`): 20 heavy queries at once, in separate requests and in one body, and nine texts of 90,000 characters that are made for the text layer, start no more than the caller's limit allows, the rest is answered `limit_exceeded`, and `/healthz` answers within half a second throughout; a body of more than 100 messages is refused.
- What the main thread itself reads of a caller's text, each against texts that are made to be read again and again, where the time may grow with the text and no faster: whether a Log Analytics query can be split into time windows (up to 1 MiB, where four times the text may take at most eight times as long, also for strings and parentheses made for the search for a pipe in parentheses; an operator hidden between quotes in comments, in strings and in multi-line strings is still found, and one that only stands in a string costs the split; a row for each kind of query that is not split, a pipe in parentheses behind a closing parenthesis in a string or a comment, and the queries that are still split because the text does not tell them from a table), the slash line at the end of an Oracle statement, and a URL and the clause words of a KIM query (sixteen times the text may take at most 64 times as long; a reader that starts anew from many places takes 256 times). With the whole server: a result that is too large beside texts of 98,000 and 100,000 characters, with `/healthz` answering within half a second, counted from when each probe was due.
- The limits of a call, each at its boundary and with a text that cost seconds to minutes before: a query of 100,000 characters is read and one of 100,001 is refused before the source sees it (the tool of a source with a stand-in adapter; the whole server with Postgres, where the audit log holds the length and not the text; a Log Analytics source that nothing confines, where nothing is sent); a glob and a filter of 4,096 characters and of 4,097, for every way a pattern is made (glob, tree pattern, filter, `LIKE` pattern) and against a blob store; 500 columns of 256 characters for `read_result`, and 501 or 257, with 260,000 columns and a path of 500,000 characters refused before a row is read.
- Patterns (`test/unit/core.test.ts`, `test/unit/turns.test.ts`): the matcher against the meaning of a pattern written down a second time and without positions (`test/helpers/glob-meaning.ts`), for 160,000 pairs of pattern and name made from a seed, among them the shapes that are made simpler; a pattern of the longest length may take at most twenty times what the short pattern takes that says the same; going through a list in turns gives the same items in the same order, lets a timer run within 100 ms while one request or fifty at once have work for a second, lets those that wait go on in the order they came, and stops for a request that was given up. With the whole server (`test/integration/loganalytics.test.ts`): 100 describes in one body, each over the 1,000 members of a source through a filter of 4,096 characters of stars, give the same names in the same order as the short filter, within five seconds, and 40 describes through the costliest filter over names of 100 characters have work for more than a second, with `/healthz` answering within half a second throughout in both.
- A query that cannot be checked because the parser cannot be loaded, in a process of its own: a source that nothing limits runs it and records it as `unrestricted`, a confined source and a source group do not run it. The time a group's check has to ask what the group covers starts when the query was read.
- A differential test of that check: queries are mutated from a seed, also with the constructs above, and for each one a second reading by Microsoft's parser, loaded another way, has to agree: where it reads a call of a cross-resource function, a rejected construct or a plugin that is not allowed, the check rejected the query or reported exactly that call, and the text layer saw the place. A text the library itself throws on has to be rejected. A short run is a unit test; `pnpm fuzz:loganalytics [queries] [seed]` is the long one. Both readings come from the same library, so this holds the check against the library, not the library against Log Analytics (§7.3).
- The check for a Log Analytics query that came through a source group: workspaces the group covers in every spelling; workspaces it does not cover, names, escaped and joined literals, arguments that are no literal, and every other cross-resource function, alone and beside an allowed workspace; the same spellings and ways out as above, none of which is ever recorded as a query that named nothing. The whole server against a stand-in for Azure (`test/integration/loganalytics.test.ts`): no such query arrives at the query API, and where a source that is not confined runs one outside a group, no group answers for its result.
- Workspace discovery against a stand-in for Resource Graph: the one fixed request with its own token, unique names, rows that cannot be read, the cap, the short cache, a failure that is not held, and a wire guard that refuses any other address; with more than 1000 workspaces, a member beyond the list found by its id, ids that could change the query kept out of it, and what the tools, the page and the check of a configuration say about the cut; a redirect that is not followed, for the listing, the query API and Resource Graph.
- The configuration extension over HTTP, for protocol versions 2025-11-25 and 2026-07-28 (the latter with the SDK's client): lists and calls with a configuration, for a configuring host and with neither, with `optional` and `required`; fields and values that cannot be read; a batch; groups that leave out what the caller may not use; groups that take sources by a rule; a query through a group and across workspaces; which results a configuration covers.
- The configuration page in Chromium and Firefox (`pnpm test:browser`): the built document, fetched from a running Periscope by a made-up host, written into a frame with `sandbox="allow-scripts"` by a loader under the policy a host uses, and driven like a person would: groups of a fixed source, a whole discovering source and single members, a group with a rule, saving, a refusal by the server and by the host, entries that no longer exist, a stored value that cannot be read. The test fails on any error in the page and on any request beyond the host's own.
- SFTP: globs and prefixes, a directory of 3,000 entries read in pages, names with umlauts and spaces, line windows and ranged reads of files, a file changed after the query, links, the depth and entry limits, a wrong host key, sign-in by password and by an encrypted key, old algorithms only on request, and a cancelled query whose connection is gone at the server.
- MySQL and MariaDB, on each tested server: every column type without loss (64-bit and unsigned integers, decimals of 38 and 65 digits, `BIT`, `TIME` beyond a day, `latin1` text, emoji, binary), dates no calendar has, parameters with quotes and backslashes under both escape modes, describing, a cancelled and a timed-out statement that is gone from the server's process list, a connection given back after an abort, and TLS that is required, verified and never fallen back from. Through an SSH server: a database that has no address outside the network it shares with the SSH server, TLS to it inside the tunnel, a cancelled statement, a wrong host key, and no SSH connection left at the server afterwards.
- Blob references: contents and line windows of an unchanged blob, empty ones included; a blob changed or deleted after the query fails with `precondition_failed` or `not_found`; references to versions and snapshots stay valid; line index built on first use.
- Cancellation; a replica dying mid-job (heartbeat expiry → `failed`, stored and audited by the next sweep).
- **Queries that do not come back:** sources whose client neither answers nor reacts to the abort (the job still ends at once as `cancelled`, `timeout` or, on shutdown, `internal`, each with its `query.end`); a stand-in for the Cosmos gateway that answers with empty pages, `429`, `410` after a split, or not at all (cross-partition `GROUP BY` stays complete, a partition range that is gone fails the query instead of being asked again, and nothing reaches the account after a cancellation); SQL queries aborted before their stream is read (the connection goes back to the pool); and an export that does not keep its batches in memory.
- Log Analytics time-window splitting; Resource Graph paging, throttling and cut-off results; Cosmos RU throttling.
- The secrets of a Resource Graph source (§7.7), against a stand-in for the query API: a secret in a renamed column, inside a longer text, nested in objects and arrays, as a key and in another case; of two secrets where one is part of the other, the longer; every text of the secrets query, of all its pages; short values ignored and counted in the log; secrets of 32,000 characters in plain and in other text; the secrets read again for every query, and none without the setting; a secrets query that is refused, invalid, unreadable on its first or second page, cut off, or returns more or longer secrets than the bound, each of which fails the caller's query before it is sent; a secret in what the service says about a failed query; no secret in a log line, the audit log or the manifest; cancellation and the deadline while the secrets are read.
- KIM paging: record windows and typed node anchors at one pinned snapshot, the halving page size on the result budget, written windows sent as they are, offloaded contents read by Range, and the key exchange on an expired token.
- REST sign-in, paging and a new sign-in after a `401` through the script; redirects; file reads with and without Range support; the request and response size limits. Signing in as the identity: the token on requests and file reads of the configured origins and on no other origin, unseen by the script, held, renewed before it expires, and replaced once after a `401`. A SOAP API whose `check` tells reads from writes by the body.
- The HTTP client of a source waits for response headers as long as the source's limit and no longer.
- Retention expiry.

---

## 11. Implementation status

All of §1–§10 is implemented. Instead of a spike, targeted experiments settled the technical questions before the build (Parquet streaming and exact decimals, Cosmos and Blob wire guards, block-gzip compatibility, Postgres, Oracle and SQL Server write paths, MySQL and MariaDB session modes and function resolution, the Redis client guard, the MCP v2 server). Their findings are reflected above.

Every source is tested against a real database or emulator with write-capable credentials (`test/integration`): Postgres (`pgvector/pgvector:pg17`), Oracle (Free 23ai locally on ARM64, XE 21 in CI), SQL Server (Azure SQL Edge locally on ARM64, SQL Server 2022 in CI), MySQL 8.0 and 8.4 and MariaDB 10.6 and 11.8 (MySQL 5.7 in CI), the Cosmos DB emulator, Azurite, Redis 8, OpenSSH 10 (SFTP), and mocks of the Log Analytics and Resource Graph query APIs, the KIM HTTP API and a REST API. An end-to-end test runs the real process with Entra-style tokens from a local issuer, the MCP client, exports to a mock of Lighttable and stdio mode.

The KIM adapter was also verified once against a real local kim-server with a synthetic stage: paging 1,200 records and objects, typed anchors, withheld and offloaded nodes, and file ranges.

What remains is verification in a real deployment (§12).

---

## 12. Open questions

**To verify at deployment**

1. **Entra end to end.** Sign-in with local Claude Code and with the claude.ai connector, in direct mode (path-qualified App ID URI on a verified domain, fully qualified scope, v2 tokens) and in broker mode, including a reconnect and a scheduled cloud task. Broker mode is tested against an Entra stand-in and the official MCP client SDK; a sign-in against a real tenant is still to be done.
2. **Gateway behaviour** for SSE on `/mcp` (no buffering).
3. **Exports to a deployed Lighttable,** over its internal address and through its gateway, with a file near the size limit.
4. **Workspace discovery in a real tenant:** which workspaces Resource Graph returns for a managed identity with *Log Analytics Reader* on single workspaces and on a scope above them, and the configuration page in a real host, also in Safari.
5. **A secrets query in a real tenant** (§7.7): that Resource Graph pages a result of more than 1,000 secrets. The form of the example in `docs/configuration.md` was run against Resource Graph (three `mv-expand`, several arrays in each, `extract_all`); a query of another form is to be tried there before it is set.

**Design**

6. `explain` for Oracle uses `DBMS_XPLAN.DISPLAY_CURSOR`, which needs access to `V$SQL_PLAN`, `V$SQL` and `V$SESSION`. A fallback without those privileges would be `EXPLAIN PLAN` into the session-private `PLAN_TABLE` inside the read-only transaction, if Oracle allows it there; to be checked on the target database.

**Decided**
- Result retention: 24 hours (`PT24H`).
- Results are shared: access follows source permissions, not the user who started the query (§7.3).
- One deployment can serve audiences that differ per source: a source names app roles, and only their holders see it and its results. Without such roles a deployment behaves as with the one role it always had. A Log Analytics source can be confined to its own workspace (§7.3).
- One deployment can also serve consumers that differ in what they see without differing in what they may: source groups, kept by the host and sent with each request (§5.7). They select among what the roles allow and are no access control (§7.3).
- One result format per source type, with no format option: Parquet (ZSTD) for Postgres, Oracle, SQL Server, MySQL and Log Analytics; gzip-compressed NDJSON for Cosmos, Resource Graph, Redis, KIM, REST, and blob and file listings (§6.1).
- Blob contents are referenced, never copied. Listing rows point to the source blobs, which Periscope reads from the source, pinned to the ETag (or version or snapshot) at query time (§6.1).
- Redis is a source type: read-only command allowlist, `SCAN` with optional values as key export, a client guard on every wire command, and optional replica reads (§7.1).
- REST is a source type: one HTTP request per query, an operator-declared allowlist checked on every request that leaves the process, and one optional script module that signs in, pages and shapes responses. Binary responses are referenced and fetched again on read (§6.1, §7.1).
- A `rest` source can sign in as Periscope's managed identity: one token for one scope, added after the script ran, sent only to the configured origins. Scripts cannot request tokens of the identity (§7.1 C).
- SFTP is a source type: a directory tree read like a blob container, over SSH connections that can do nothing but SFTP reads (a reading client of Periscope's own, a request check, a wire guard on the SSH library) to a server identified by a pinned host key. The parts that do not depend on the protocol are shared with other file tree sources (§6.1, §7.1 A).
- What a Postgres server stores about credentials is closed by Periscope itself, not left to the grants of the role: system relations are open by a reviewed list, and views and functions that lead to the closed ones are blocked (§7.6).
- Secrets in the configuration a Resource Graph source reads are taken out by value, not by field: the operator's query says which values they are, and Periscope reads them again for every query and fails closed without them (§7.7).
- MySQL and MariaDB are a source type: a connection per query in a session the server holds to reading, a strict statement filter, and a function list that the server itself confirms name by name; stored functions only by allowlist (§7.1 B). A source can reach its database through an SSH server, over SSH connections that can open that one connection and nothing else.
- KIM is a source type: one node or record query over its HTTP API, paged by Periscope at one pinned snapshot, offloaded contents referenced like blobs, a wire allowlist in the only HTTP client, and a query check (§6.1, §7.1).
- Compression at rest, files exported exactly as stored. NDJSON is block-compressed gzip (independent ~1 MiB members) with a block index, and Parquet uses row groups and the page index. Windows cost one ranged read (§6.2, §6.4).
- Periscope serves no files. Results leave through `export_result` only: into an artifact of a configured Lighttable by its upload link, or locally into a directory. Access to files, their lifetime and their versions are rules of one service (§6.4).
- The exported manifest is Periscope's own format-independent JSON, and shows each column's stored type. Indexes and job state are internal (§6.2, §6.4).
- No IP allowlisting. Security rests on OAuth; gateway IP restrictions are an optional operator add-on (§7.2).
- Idle waits are short. `get_result` and `export_result` wait at most 10 s, and gateway idle timeouts of about 10 s are fine (§5.3, §8.2).
- Users sign in with Entra ID v2. Directly (`entra`) where the host is on a verified domain; otherwise through Periscope's broker (`entra-broker`), because no Claude client can change the `resource` parameter that Entra matches against the Application ID URI (§7.2).
- Unattended cloud agents use claude.ai connectors (scheduled tasks and API-triggered runs) and act as the user who owns them (§7.2).
- TypeScript on Node.js 26. Parquet is written with `hyparquet-writer` in a worker thread per part and read with `hyparquet`; exact decimals are read by stripping the DECIMAL annotation from the footer metadata and formatting the raw unscaled values (§9.1).
- Image name `ghcr.io/coreprocess/periscope-mcp`, license MIT.

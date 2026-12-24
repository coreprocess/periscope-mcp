# Configuration reference

All configuration comes from environment variables. For local use, `--env-file <path>` loads one or more dotenv files. Periscope refuses to start, naming the variable, if anything is missing, unknown or invalid.

## Global settings

| Variable | Default | Description |
|---|---|---|
| `PERISCOPE_TRANSPORT` | `stdio` | `stdio` (local MCP over stdin/stdout) or `http` (Streamable HTTP for deployments) |
| `PERISCOPE_HOST` | `0.0.0.0` | Bind address of the HTTP listener (`http` only; `stdio` opens no port) |
| `PERISCOPE_PORT` | `8080` | HTTP port (`http` only) |
| `PERISCOPE_PUBLIC_URL` | derived from host and port | Public base URL, e.g. `https://periscope.example.com`; the MCP endpoint is `<base>/mcp`. The sign-in is built on it (the resource clients ask a token for, the OAuth endpoints and the callback of `entra-broker`), so it is required for http with Entra auth. With `PERISCOPE_AUTH=none` its host is allowed besides localhost. No effect in `stdio` |
| `PERISCOPE_AUTH` | `entra` (http), `none` (stdio) | `entra`: Entra issues the tokens (needs the host on a verified domain). `entra-broker`: Periscope is the authorization server and signs users in at Entra (any host). `none` is only allowed with stdio or a localhost bind, and then rejects requests whose Host or Origin is not localhost or the public URL's host (DNS rebinding) |
| `PERISCOPE_AUTH_TENANT_ID` | | Entra tenant ID (required for `entra` and `entra-broker`) |
| `PERISCOPE_AUTH_CLIENT_ID` | | Client ID of the Periscope app registration: the expected token audience (`entra`) or the client Periscope signs in as (`entra-broker`) |
| `PERISCOPE_AUTH_CLIENT_ASSERTION_FILE` | `AZURE_FEDERATED_TOKEN_FILE` | `entra-broker`: file with the federated token Periscope presents to Entra (AKS workload identity provides it) |
| `PERISCOPE_AUTH_ASSERTION_IDENTITY` | | `entra-broker`: client ID of a user-assigned managed identity; its token is presented to Entra (Container Apps, App Service). The app registration trusts the identity as federated credential |
| `PERISCOPE_AUTH_CLIENT_SECRET` | | `entra-broker`: client secret instead of a federated token |
| `PERISCOPE_AUTH_REDIRECT_URIS` | `https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback` | `entra-broker`: HTTPS redirect URIs MCP clients may register; loopback (`http://localhost`, `127.0.0.1`, `[::1]`, any port) is always allowed |
| `PERISCOPE_AUTH_ACCESS_TOKEN_TTL` | `PT1H` | `entra-broker`: access token lifetime; roles are re-read from Entra at every refresh |
| `PERISCOPE_AUTH_SESSION_TTL` | `P30D` | `entra-broker`: refresh token lifetime, after which users sign in again |
| `PERISCOPE_AUTH_REQUIRED_ROLE` | `Periscope.Reader` | The app role every caller needs. It opens the server and every source that names no `ROLES` of its own, with its results |
| `PERISCOPE_AUTH_SCOPE` | `Periscope.Access` | `entra`: name of the delegated scope; clients request `<public url>/mcp/<scope>`. Applications that sign in without a user need only the app role |
| `PERISCOPE_AUTH_ISSUER` | `https://login.microsoftonline.com/<tenant>/v2.0` | Entra issuer; `entra-broker` reads its endpoints from the issuer's discovery document (override for sovereign clouds or tests) |
| `PERISCOPE_AUTH_JWKS_URI` | `https://login.microsoftonline.com/<tenant>/discovery/v2.0/keys` | Signing keys (override for sovereign clouds or tests) |
| `PERISCOPE_AUTH_AUTHORIZATION_SERVER` | the issuer | `entra`: authorization server announced in the protected resource metadata |
| `PERISCOPE_RESULTS_STORE` | `azureblob` (http), `filesystem` (stdio) | Where results are written |
| `PERISCOPE_RESULTS_ACCOUNT_URL` | | Result store account for `azureblob`, accessed with the managed identity |
| `PERISCOPE_RESULTS_CONNECTION_STRING` | | Alternative to the account URL (e.g. Azurite) |
| `PERISCOPE_RESULTS_CONTAINER` | `results` | Result store container; the deployment creates it, Periscope does not |
| `PERISCOPE_RESULTS_DIR` | `./.periscope/results` | Result store directory for `filesystem` |
| `PERISCOPE_RESULTS_RETENTION` | `PT24H` | How long results are kept (ISO 8601 duration) |
| `PERISCOPE_RESULTS_PART_BYTES` | `16777216` | Target stored size of one result part; the first part closes early. With the default no part exceeds 30 MB, unless a single row does |
| `PERISCOPE_SIGNING_KEY` | random per process | Secret (≥ 32 bytes) from which the keys for the `file` references of rows and for the OAuth tokens of `entra-broker` are derived. Required when replicas share an Azure result store and for `entra-broker`. Rotating it makes the `file` references of existing results invalid and signs everybody out |
| `PERISCOPE_ARTIFACT_HOSTS` | none | The Lighttable hosts `export_result` may write to, comma-separated, see [Exports](#exports). Without it there is no export over http |
| `PERISCOPE_READ_MAX_ROWS` | `500` | Maximum rows per `read_result` window |
| `PERISCOPE_READ_MAX_BYTES` | `65536` | Maximum response size per window |
| `PERISCOPE_READ_MAX_VALUE_CHARS` | `2000` | Longer values are truncated in windows (never in exports) |
| `PERISCOPE_MAX_CONCURRENT_QUERIES` | `4` | Running queries per user and replica, and as many running exports besides; an application that signs in as itself counts as one user |
| `PERISCOPE_MAX_QUERY_DURATION` | `PT15M` | Default maximum query duration for sources |
| `PERISCOPE_MAX_RESULT_BYTES` | `10737418240` | Default maximum stored result size for sources |
| `PERISCOPE_AUDIT_LOG` | `stdout` (http), `stderr` (stdio) | `stdout`, `stderr` or a file path (JSON lines) |
| `PERISCOPE_LOG_LEVEL` | `info` | Operational log level |
| `PERISCOPE_ORACLE_DRIVER` | `thin` | `thick`: every Oracle source connects through Oracle's client libraries, the Instant Client Basic Light shipped in the image, which databases that require Native Network Encryption or checksumming need. Basic Light supports the database character sets US7ASCII, WE8DEC, WE8ISO8859P1, WE8MSWIN1252, UTF8 and AL32UTF8 (national: AL16UTF16, UTF8). |
| `PERISCOPE_EXTRA_CA_CERTS` | | PEM certificates trusted in addition to Node's bundled CAs, for every TLS connection: sources behind an internal CA (an on-premises API, a database with TLS) |
| `AZURE_CLIENT_ID` | | Client ID of a user-assigned managed identity for `DefaultAzureCredential` |
| `PERISCOPE_VERSION` | set by the image build | Version reported by `--version` and to MCP clients; the release pipeline sets it from the tag |

## Exports

`export_result` writes a result as files to an artifact in Lighttable. The agent creates the artifact there and passes
its upload link; Periscope writes through that link and needs no account at Lighttable. `PERISCOPE_ARTIFACT_HOSTS`
names the hosts whose links Periscope accepts:

```bash
PERISCOPE_ARTIFACT_HOSTS=https://lighttable.example.com
# reached under another address inside the network, and a second host:
PERISCOPE_ARTIFACT_HOSTS=https://lighttable.example.com=http://lighttable.internal:8080, https://files.example.com
```

- An entry is the address people and agents use, as scheme, host and, if it is not the default, port. A link is
  accepted only if all three are the same. The address has to be `https`; `http` is only for `localhost` and loopback
  addresses.
- `=` adds the address Periscope calls instead, where Lighttable is reached inside the network. It may be `http`.
- An entry with anything else (a path, credentials, the same host twice) keeps Periscope from starting.
- Periscope follows no redirect of an artifact host, and never logs or stores a link.
- The limits for one artifact (files, size of a file, total size) are Lighttable's. Periscope asks for them before it
  uploads, and refuses an export that is over them.
- Over `http`, the tool `export_result` exists only with this setting. In `stdio` it always exists and writes to a
  directory of the computer (`directory`); with this setting it takes a `link`, too.

An export runs in the background for at most one hour, as long as an upload link works.

## Sources

```bash
PERISCOPE_SOURCE_N=3                 # number of sources; indices run 0 … N-1
PERISCOPE_SOURCE_<i>_NAME=…          # identifier used in tool calls: [a-z0-9_-]{1,64}, unique
PERISCOPE_SOURCE_<i>_TYPE=…          # postgres | oracle | mssql | cosmos | blob | loganalytics | resourcegraph | redis | kim | rest | sftp | mysql
PERISCOPE_SOURCE_<i>_<KEY>=…
```

The name of a source is the name of its tool, so `get_result`, `read_result`, `export_result` and `cancel_query`, the tools for results, cannot be used.

Keys for every source:

| Key | Description |
|---|---|
| `DESCRIPTION` | Starts the description of the source's tool; describe what the data is |
| `ROLES` | App roles, comma-separated: only callers who hold one of them see and use the source. Default: none, every caller may (see *Access per source* below) |
| `MAX_QUERY_DURATION` | ISO 8601 duration, overrides the global default. For sources queried over HTTP (`loganalytics`, `resourcegraph`, `kim`, `rest`) it is also how long Periscope waits for an answer; Log Analytics itself ends a query after ten minutes |
| `MAX_RESULT_BYTES` | Overrides the global default |

`AUTH=azure` uses `DefaultAzureCredential`: the managed identity in Azure, `az login` locally.

### Access per source

Every caller needs the app role `PERISCOPE_AUTH_REQUIRED_ROLE`. Without further settings that role opens every
source, as it always did. A source that names `ROLES` is open only to callers who hold one of those roles as well:

```bash
PERISCOPE_SOURCE_0_NAME=shop                # no ROLES: every caller
PERISCOPE_SOURCE_1_NAME=ledger
PERISCOPE_SOURCE_1_ROLES=Periscope.Finance  # only callers with this app role
PERISCOPE_SOURCE_2_NAME=payroll
PERISCOPE_SOURCE_2_ROLES=Periscope.Finance, Periscope.Audit   # callers with either
```

- The roles are app roles of Periscope's app registration, assigned to users, groups or applications in Entra like
  the required role (the Terraform module creates them from `source_roles`). To group sources, give them the same
  role. A role value has no blanks and at most 120 characters.
- To a caller without the role the source does not exist: its tool is not in their list of tools, a call to it is
  answered like a call to a tool that does not exist, and its results answer like results that do not exist,
  whoever started them. Among the
  callers who may use a source, results stay shared.
- Roles are read from the token on every call. A role taken away is gone with the caller's next token (within the
  access token lifetime). What was exported before is in Lighttable, under Lighttable's own access rules.
- Without sign-in (`stdio`, or `PERISCOPE_AUTH_MODE=none` on localhost) there are no roles, and the local user sees
  every source.
- The roles decide who may ask Periscope, not what Periscope's own identity can reach. Two sources that the same
  credential can read both stay apart only as far as their queries do: a `loganalytics` source reaches other
  workspaces through `workspace()` unless `ALLOW_CROSS_RESOURCE=false`, a SQL source other databases of its server
  through three-part names unless the login may not. Give sources of different audiences credentials of their own
  where the source type has them.

### `postgres`

| Key | Description |
|---|---|
| `URL` | Connection string, e.g. `postgres://user:password@host:5432/db?sslmode=require` |
| `HOST`, `PORT`, `DATABASE`, `USER`, `PASSWORD` | Alternative to `URL` |
| `AUTH` | `azure`: Entra token as password (Azure Database for PostgreSQL) |
| `SSL` | `disable`, `require` or `verify-full` (both verify the server certificate and host name), or `no-verify` (encrypted without a certificate check, open to interception) |
| `SEARCH_PATH` | Session search path |
| `ALLOW_ROUTINES` | Comma-separated functions (`schema.name` or `name`) cleared after review; only relevant in strict mode |

**System relations.** Of `pg_catalog` and `information_schema` a query reads what describes the structure of the data and counters of activity, by a reviewed list. Relations that hold credentials or lead to them are closed on every `postgres` source, whatever the role may read, and no key opens them: user mappings and foreign servers, `pg_authid`, `pg_shadow`, `pg_roles`, `pg_user`, `pg_db_role_setting`, `pg_subscription`, `pg_largeobject`, `pg_settings`, `pg_stats` and `pg_statistic`, `pg_stat_activity`, the schemas `pg_toast` and `azure_ai`; with them `current_setting`, the view `pg_stat_statements`, and every view that reads one of them (`docs/CONCEPT.md` §7.6). A query that names one is rejected. A table of your own that carries such a name is read with its schema in front (`public.pg_shadow`).

### `oracle`

| Key | Description |
|---|---|
| `CONNECT_STRING` | EZConnect (`host:1521/service`) or a full descriptor |
| `HOST`, `PORT`, `SID` or `SERVICE_NAME` | Alternative to `CONNECT_STRING`; `SID` builds a descriptor |
| `USER`, `PASSWORD` | Required |
| `ALLOW_ROUTINES` | Comma-separated routines (`OWNER.NAME` or `NAME`) cleared after review |
| `ALLOW_DBLINKS` | `true` to allow `@dblink` references |

A database that requires Native Network Encryption fails in the default thin driver with NJS-533; set `PERISCOPE_ORACLE_DRIVER=thick` for the whole instance.

### `mssql`

SQL Server 2017+, Azure SQL Database and Azure SQL Managed Instance.

| Key | Description |
|---|---|
| `CONNECTION_STRING` | ADO.NET style, e.g. `Server=tcp:host,1433;Database=db;User Id=…;Password=…;Encrypt=true`. A value that contains `;` goes in double quotes (`Password="a;b"`); `;;` is not an escape. `Encrypt` and `TrustServerCertificate` in the string take precedence over the keys below: `Encrypt=true` (or `yes`, `mandatory`), `Encrypt=strict` (TDS 8.0: SQL Server 2022+ or Azure SQL, the certificate is always verified) and `Encrypt=false` (or `no`, `optional`: encrypted only if the server insists). Leave them out of the string to use `ENCRYPT` and `TRUST_SERVER_CERTIFICATE`. |
| `HOST`, `PORT`, `DATABASE`, `USER`, `PASSWORD` | Alternative to `CONNECTION_STRING`; `PORT` defaults to `1433` |
| `AUTH` | `azure`: Entra token instead of `USER`/`PASSWORD` (Azure SQL) |
| `ENCRYPT` | Default `true`; applies unless the connection string sets `Encrypt` |
| `TRUST_SERVER_CERTIFICATE` | Default `false`; `true` only for self-signed test servers |
| `READ_INTENT` | `true`: connect with `ApplicationIntent=ReadOnly` (readable secondary). Defaults to `true` when the connection string contains it. |
| `ALLOW_ROUTINES` | Comma-separated functions (`schema.name` or `name`) cleared after review |
| `ALLOW_LINKED_SERVERS` | `true` to allow four-part names and views that use linked servers |

### `mysql`

MySQL from 5.7.8 and MariaDB from 10.1.1, including Azure Database for MySQL. Tested against MySQL 8.0 and 8.4 and
MariaDB 10.6 and 11.8; MySQL 5.7 is tested in CI only, since its image exists for amd64 alone.

| Key | Description |
|---|---|
| `HOST` | Host name or address of the server |
| `PORT` | Default `3306` |
| `DATABASE` | The session's default database: the one a table name without a schema means. Optional |
| `USER` | Account to sign in as |
| `PASSWORD` | Its password |
| `AUTH` | `azure`: Entra token as the password (Azure Database for MySQL), instead of `PASSWORD`; `USER` is the database user created for the identity. Needs `SSL=require` or `verify-full`, because the token is sent as it is |
| `SSL` | `verify-full` (default) or `require`: TLS, and the server's certificate and host name are verified. `no-verify`: TLS without that check, open to interception. `disable`: no TLS |
| `ALLOW_ROUTINES` | Comma-separated stored functions and views (`schema.name` or `name`) cleared after review |
| `SSH_HOST` | Reach the database through this SSH server (see *Through an SSH server* below). Default: none, the database is reached directly |
| `SSH_PORT`, `SSH_USER`, `SSH_PASSWORD`, `SSH_PRIVATE_KEY`, `SSH_PASSPHRASE`, `SSH_HOST_KEY`, `SSH_TRUST_ANY_HOST_KEY`, `SSH_LEGACY_ALGORITHMS` | The SSH server's port (default `22`), user, password or private key, and host key fingerprints: each as the key of the same name of an [`sftp`](#sftp) source. `SSH_USER`, `SSH_HOST_KEY` and one of `SSH_PASSWORD` and `SSH_PRIVATE_KEY` are required with `SSH_HOST` |

`PASSWORD`, `SSH_PASSWORD`, `SSH_PRIVATE_KEY` and `SSH_PASSPHRASE` are secrets; keep each in a secret of its own.
There is no key for a connection URL: a URL carries driver options, and nothing in the
configuration can turn on what the connection leaves out (several statements in one request, `LOCAL INFILE`).

```bash
PERISCOPE_SOURCE_0_NAME=erp
PERISCOPE_SOURCE_0_TYPE=mysql
PERISCOPE_SOURCE_0_DESCRIPTION="ERP database: orders, invoices, customers"
PERISCOPE_SOURCE_0_HOST=db.example.com
PERISCOPE_SOURCE_0_DATABASE=erp
PERISCOPE_SOURCE_0_USER=periscope
PERISCOPE_SOURCE_0_PASSWORD=…             # from the secret store
```

**The network.** The source opens TCP connections to `HOST`:`PORT` and to nothing else: two when Periscope starts
and every ten minutes while it is used (reading the server and its views), one per running query or description, at
most six at a time, and a short one that tells the server to stop a cancelled statement. With `AUTH=azure`, the
token comes from Entra like every token of the identity.

**Through an SSH server.** With `SSH_HOST`, every one of these connections goes through an SSH connection of its
own to `SSH_HOST`:`SSH_PORT`, which is then the only address Periscope itself reaches for the source; `HOST` and
`PORT` are the database as the SSH server reaches it, and the SSH server opens that connection. The SSH connection
ends with the database connection it carries. It is checked like an `sftp` source's: the server must present a host
key of `SSH_HOST_KEY`, and the same algorithms are offered. On it Periscope can ask for one connection to
`HOST`:`PORT` and nothing else: no command, no shell, no file transfer, no other forwarding (concept §7.1 B). The
SSH user needs no more than that: on OpenSSH, `PermitOpen <HOST>:<PORT>` with `AllowTcpForwarding local`, no
terminal and no command (`ForceCommand /bin/false`, `PermitTTY no`). TLS to the database works as without the
tunnel: `require` and `verify-full` check the certificate against `HOST`. Signing in to the SSH server for each
connection adds a fraction of a second to every query. Only `mysql` sources have this.

```bash
PERISCOPE_SOURCE_0_HOST=db.internal.example.com      # as the SSH server reaches it
PERISCOPE_SOURCE_0_SSH_HOST=bastion.example.com
PERISCOPE_SOURCE_0_SSH_USER=periscope
PERISCOPE_SOURCE_0_SSH_PRIVATE_KEY=…                 # from the secret store
PERISCOPE_SOURCE_0_SSH_HOST_KEY=SHA256:Zm9yLWV4YW1wbGUtb25seS1ub3QtYS1yZWFsLWtleQo
```

**The account's rights.** `SELECT` on the tables and views agents should read, and `SHOW VIEW` on the same schemas:
without it the account cannot read a view's definition, and a view whose definition is unread is blocked. Optionally
`SELECT` on `mysql.func`, so Periscope can list loadable functions. Nothing else: `EXECUTE` only for a function named
in `ALLOW_ROUTINES`. The source's tool, called without arguments, shows `read-only verified` for an account that holds no more than `SELECT` and
`SHOW VIEW`, `unverified` for one that holds roles (their privileges are not read), and `write-capable` otherwise.
Periscope does not write whatever the account may do (concept §7.1 B).

**TLS.** With `require` and `verify-full`, `HOST` must be a name the certificate carries, and the certificate must
lead to a certificate authority the process trusts; a private one is added with `PERISCOPE_EXTRA_CA_CERTS`. A
server that does not offer TLS, or whose certificate does not pass, is not connected to: there is no fallback to an
unencrypted connection. TLS 1.2 is the oldest version spoken, so a server that offers only TLS 1.0 or 1.1 (MySQL 5.7
builds before 5.7.28 without OpenSSL) is reached only with `SSL=disable`, in a network that is trusted. An account of
MySQL 8 with the default `caching_sha2_password` signs in over TLS only.

**Queries.** One `SELECT` (or `WITH … SELECT`), with `?` placeholders and `params` as an array of text, numbers,
booleans or `null`. A query may call the server's own functions that only compute. Stored and loadable functions,
and views that use them, are blocked unless named in `ALLOW_ROUTINES`; so are `GET_LOCK`, `SLEEP`, `BENCHMARK`,
`LOAD_FILE` and sequences. A function cleared with `ALLOW_ROUTINES` still cannot change data, but it can do what no
session mode refuses, such as taking a named lock: review it first. On MariaDB, `JSON_TABLE` is rejected as well,
because there the name can also mean a stored function; `ALLOW_ROUTINES=JSON_TABLE,COLUMNS` clears it where no such
function exists.

**The session.** It runs with the server's own `sql_mode` plus `IGNORE_SPACE`, and in UTC: `NOW()` and `TIMESTAMP`
values are UTC, `DATETIME` values are returned as stored. Values arrive exactly (concept §6.1). A date no calendar
has (`0000-00-00`, a month or day `00`) fails the query and names the column; select it as text
(`CAST(col AS CHAR)`).

### `cosmos`

| Key | Description |
|---|---|
| `CONNECTION_STRING` | `AccountEndpoint=…;AccountKey=…;` (a read-only key is recommended) |
| `ENDPOINT` + `KEY` or `ENDPOINT` + `AUTH=azure` | Alternatives |
| `DATABASE` | Default database |
| `MAX_RU_PER_SEC` | Request-unit budget for queries of this source |
| `LOW_PRIORITY` | `true`: send queries with priority-based execution `Low` |

### `blob`

| Key | Description |
|---|---|
| `CONNECTION_STRING` | Storage connection string (account key or SAS) |
| `ACCOUNT_URL` + `SAS` or `ACCOUNT_URL` + `AUTH=azure` | Alternatives |
| `CONTAINER` | Default container |

### `loganalytics`

| Key | Description |
|---|---|
| `WORKSPACE_ID` | Log Analytics workspace (customer) ID |
| `RESOURCE_ID` | Alternative: an Application Insights resource ID; queries are scoped to it and classic table names work |
| `DEFAULT_TIMESPAN` | Default `P1D` |
| `ALLOW_CROSS_RESOURCE` | `false`: reject queries that name another workspace, resource or service: `workspace()`, `app()`, `resource()`, `adx()`, `arg()`, `cluster()`, `database()`. Default `true`, where the identity's role assignments alone decide what a query reaches |
| `ENDPOINT` | Default `https://api.loganalytics.io` (other clouds) |

Authentication is always Entra (`DefaultAzureCredential`) with the role *Log Analytics Reader*.

Periscope's identity usually reads several workspaces, and a KQL query can name any of them. Set
`ALLOW_CROSS_RESOURCE=false` on a source whose callers must not get from it to the others, in particular together
with `ROLES`. The check reads the query text; it does not see into functions saved in the workspace, so a saved
function that itself names another workspace still reaches it.

### `resourcegraph`

| Key | Description |
|---|---|
| `SUBSCRIPTIONS` | Comma-separated subscription IDs every query covers |
| `MANAGEMENT_GROUPS` | Alternative: comma-separated management group IDs |
| `ENDPOINT` | Default `https://management.azure.com` (other clouds); only its origin is used |

Without `SUBSCRIPTIONS` or `MANAGEMENT_GROUPS`, queries cover every subscription the identity may read. Within its scope, Resource Graph returns only the resources the identity has read access to: an identity with a narrow role gets correspondingly few rows. Authentication is always Entra (`DefaultAzureCredential`) with a Resource Manager token. Assign read roles only: *Reader* on the subscriptions or management groups in scope, and *Security Reader* to see Defender for Cloud (`securityresources`). Periscope sends the token to the Resource Graph query endpoint only.

### `redis`

| Key | Description |
|---|---|
| `URL` | `redis://` or `rediss://` URL with credentials |
| `HOST`, `PORT`, `USERNAME`, `PASSWORD`, `TLS` | Alternative to `URL` |
| `AUTH` | `azure`: Entra token (Azure Cache for Redis, Azure Managed Redis) |
| `DATABASE` | Database index (standalone only) |
| `CLUSTER` | `true` for cluster mode; `SCAN` covers all shards |
| `READ_FROM_REPLICAS` | `true`: send reads to replicas |
| `MAX_OPS_PER_SEC` | Command budget for queries of this source |

### `kim`

| Key | Description |
|---|---|
| `URL` | Origin of the stage's KIM environment, e.g. `https://kim.example.com` |
| `STAGE` | Stage as `org.solution.stage` or stage id |
| `API_KEY` | API key (`kim_sk_…`) of a service account; assign it only the built-in *Reader* role |
| `IDENTITY_URL` | Origin of the instance hosting the management stage, where the key is exchanged; default `URL` |
| `ALLOW_REVEAL` | `true` to allow `reveal` clauses (they disclose masked values and are audited by KIM); default `false` |

### `rest`

Any HTTP API. The query is one HTTP request; the response body becomes the documents of the result (concept §2, §6.1).

| Key | Description |
|---|---|
| `BASE_URL` | Required. Base URL of the API, e.g. `https://api.example.com/v1`; request paths starting with `/` are appended to it |
| `AUTH` | `azure`: every request to the origin of `BASE_URL` carries an Entra token of Periscope's identity as `Authorization: Bearer …`. Needs `AUTH_SCOPE`, and a `BASE_URL` on `https` (plain `http` only to `localhost`) |
| `AUTH_SCOPE` | The scope of that token: `api://<client-id>/.default` for an API with its own app registration, `https://<host>/.default` for services addressed by host (Dataverse, Microsoft Graph, Resource Manager) |
| `AUTH_ORIGINS` | Comma-separated further origins that get the same token, e.g. `https://files.example.com`; each must be the origin of an `ALLOW` rule. Default: none, so a request or a redirect to another origin goes without the token |
| `ALLOW` | The requests Periscope may send, as `METHOD pattern` rules separated by commas or line breaks; default `GET /**`. A pattern is a path under `BASE_URL` or an absolute URL for another origin; `*` matches within a path segment, `**` across segments, a pattern without wildcards matches exactly. `HEAD` is allowed wherever `GET` is. Allow only reads (concept §7.1 C). |
| `ALLOW_HEADERS` | Comma-separated headers agents may set, besides `accept`, `accept-language`, `content-type`, `if-none-match` and `if-modified-since`. Method override headers are never allowed. |
| `SCRIPT` | An ES module exporting any of `check`, `prepare` and `transform`: rejects requests, adds credentials, pages and shapes responses (concept §4.2) |
| `VAR_<NAME>` | A value for the script, available as `context.vars.<NAME>`; every `VAR_*` key is treated as a secret |
| `GUIDE` | Usage notes for agents (endpoints, paging, field meanings), returned when the source's tool is called without `query` |
| `MAX_RESPONSE_BYTES` | Largest response body read into memory; default `67108864` (64 MiB). Linked files stream and are not limited by it |
| `MAX_REQUESTS` | Most requests one query may send, pages and retries included; default `1000` |

The script is trusted configuration: its own `fetch` calls, such as a sign-in, are not checked against `ALLOW`. Every request that carries the agent's query is.

**Signing in as Periscope's identity (`AUTH=azure`).** For APIs that expect an Entra token of the caller: an API behind an app registration that checks an app role, the Dataverse Web API of a CRM, Microsoft Graph, Azure AI Search, Resource Manager.

```bash
PERISCOPE_SOURCE_0_NAME=archive
PERISCOPE_SOURCE_0_TYPE=rest
PERISCOPE_SOURCE_0_BASE_URL=https://archive.example.com/api
PERISCOPE_SOURCE_0_AUTH=azure
PERISCOPE_SOURCE_0_AUTH_SCOPE=api://11111111-2222-3333-4444-555555555555/.default
PERISCOPE_SOURCE_0_ALLOW=GET /documents/*, GET /documents/*/content
```

- The token is held and replaced five minutes before it expires. A `401` is answered with one more attempt, with a token requested anew; that attempt does not count towards `MAX_REQUESTS`.
- Periscope adds the token after `prepare` and after the allowlist check, as the last step before the request leaves. No hook of the script sees it, and `context.request` in `transform` does not hold it. A request that already carries an `authorization` header for one of the token's origins fails, and `ALLOW_HEADERS` must not list `authorization`.
- A script gets no tokens of the identity for other scopes. An API with another audience is another source.
- Linked files (binary responses) are read with the token as well, when their URL is on one of the token's origins.
- The identity needs what the API asks for and no more: the app role the API checks, assigned to the managed identity's service principal; an application user with a read-only security role (Dataverse); read permissions only (Microsoft Graph application permissions such as `Sites.Selected` with read, *Search Index Data Reader*, *Reader*).

**SOAP.** A SOAP API is a `rest` source: every operation is a `POST` on one path, so the path says nothing about whether a request reads. `check` decides by the body. It runs in `query` and again before every request is sent, each time before `prepare`, and sees the request as the agent wrote it: method, URL, the agent's headers, and the body unchanged except that `CRLF` line breaks arrive as `LF`.

```js
const READS = new Set(['GetPolicy', 'FindClaims']);
// the envelope, then its body at once (no header block, no comment), then the operation element
const ENVELOPE = /^\s*(?:<\?xml[^>]*\?>\s*)?<([\w.-]+):Envelope\b[^>]*>\s*<\1:Body>\s*<(?:[\w.-]+:)?([\w.-]+)[\s/>]/;

export function check(request) {
    const operation = ENVELOPE.exec(request.body ?? '')?.[2];
    if (!READS.has(operation)) throw new Error(`SOAP operation ${operation ?? '(not recognised)'} is not allowed`);
    // an API that picks the operation by the SOAPAction header must find the same one there
    const action = request.headers.soapaction;
    if (action !== undefined && !action.endsWith(`/${operation}"`)) throw new Error('SOAPAction names another operation');
}
```

with `ALLOW=POST /service` and, where the API needs it, `ALLOW_HEADERS=soapaction`. The pattern is anchored at the start and accepts only what it recognises: an envelope that begins with a header block, a comment or anything else is rejected, because the API might read another operation from it than the one checked. List only operations the API documents as reads.

### `sftp`

A directory tree on an SFTP server. The query selects files by a glob or prefix; the result is the listing, and file
contents stay on the server and are read through the result (concept §2, §6.1).

| Key | Description |
|---|---|
| `HOST` | Host name or address of the server |
| `PORT` | Default `22` |
| `USER` | User to sign in as |
| `PASSWORD` | Password; also answers a keyboard-interactive prompt |
| `PRIVATE_KEY` | Private key, instead of or in addition to `PASSWORD`, in the OpenSSH format (`-----BEGIN OPENSSH PRIVATE KEY-----`, as `ssh-keygen` writes it) or the older PEM format. Line breaks may be written as `\n` |
| `PASSPHRASE` | Passphrase of an encrypted `PRIVATE_KEY` |
| `HOST_KEY` | Fingerprints of the server's host key, comma-separated: `SHA256:…` as `ssh-keygen -l` prints them. Required. Periscope checks it on every connection and refuses a server that presents another key |
| `TRUST_ANY_HOST_KEY` | `true`: accept whatever key the server presents, instead of `HOST_KEY`. For tests only: anyone who can answer at the address then gets the password; the source's tool, called without arguments, shows a warning |
| `LEGACY_ALGORITHMS` | `true`: also offer the older algorithms listed below; default `false` |
| `ROOT` | Directory that queries are relative to and cannot leave; default `.`, the directory the server puts the user in |
| `MAX_DEPTH` | Deepest directory level below `ROOT` a query enters; default `32` |
| `MAX_ENTRIES` | Most directory entries one query reads; default `1000000` |

`PASSWORD`, `PRIVATE_KEY` and `PASSPHRASE` are secrets; keep each in a secret of its own. A source needs `PASSWORD`
or `PRIVATE_KEY`.

```bash
PERISCOPE_SOURCE_0_NAME=exchange
PERISCOPE_SOURCE_0_TYPE=sftp
PERISCOPE_SOURCE_0_DESCRIPTION="File exchange with partners: inbound/<partner>/ and outbound/<partner>/"
PERISCOPE_SOURCE_0_HOST=sftp.example.com
PERISCOPE_SOURCE_0_USER=periscope
PERISCOPE_SOURCE_0_PRIVATE_KEY=…          # from the secret store
PERISCOPE_SOURCE_0_HOST_KEY=SHA256:Zm9yLWV4YW1wbGUtb25seS1ub3QtYS1yZWFsLWtleQo
PERISCOPE_SOURCE_0_ROOT=/exchange
```

**The host key.** Ask the server's operator for the fingerprint. `ssh-keyscan -p 22 sftp.example.com | ssh-keygen -lf -`
prints what the server presents, one line per key type with the fingerprint second; that is only as trustworthy as
the network it is run in, so compare it with what the operator names. Periscope prefers the server's Ed25519 key,
then ECDSA, then RSA; name the fingerprint of the first of these the server has, or all of them. Before a server
changes its key, add the new fingerprint next to the old one. A source whose server presents another key does not
start; a call to its tool tells the fingerprint that was presented.

**The network.** The source opens TCP connections to `HOST`:`PORT` and to nothing else: one when Periscope starts,
then one per running query or file read, at most four at a time. A connection that is not in use is closed after 30
seconds.

**The user's rights.** The user needs to list and read under `ROOT`, and no more. Periscope cannot write whatever
the user may do (concept §7.1 A), but give it a user that may only read where the server offers one, and keep it to
SFTP (`ForceCommand internal-sftp` with a `ChrootDirectory` on OpenSSH): the server then refuses what Periscope never
asks for.

**Queries.** `inbound/partner-a/*.csv`, `outbound/**/*.xml`, or a prefix such as `archive/2026-`. `*` and `?` match
within one path segment, `**` across segments. Each row is a file, a directory or a link, with `path`, `name`, `kind`,
`size` and `modified`; files carry a `file` path to read or export them through the result. A query reads only the
directories its pattern can match, starting at the deepest directory the pattern names; it fails with
`limit_exceeded` when it would go deeper than `MAX_DEPTH` or read more than `MAX_ENTRIES` entries.

**Links.** A symbolic link is listed with where it leads (`target`, `targetKind`). It is followed, for listing and
for reading, only if it leads to something under `ROOT`; a link that leads elsewhere or nowhere is listed with
`target: null`. Periscope asks the server where a link leads and then checks every directory on the way, so this
holds on servers that do not resolve links themselves. It is a check at the time of the query: someone who can
change links on the server while a query runs can win a race against it. Where that matters, confine the user on the
server (`ChrootDirectory`).

**Files that change.** A file is read only as it was listed: if its size or modification time differ, reading it
through the result fails and the query has to be run again. A file that is rewritten with the same size within the
same second is not noticed; SFTP offers nothing better to tell by.

**Algorithms.** Periscope offers what a current OpenSSH client offers, as far as its SSH library has it:

| | Offered | With `LEGACY_ALGORITHMS=true` also |
|---|---|---|
| Key exchange | `curve25519-sha256` (and `@libssh.org`), `ecdh-sha2-nistp256`/`384`/`521`, `diffie-hellman-group-exchange-sha256`, `diffie-hellman-group16-sha512`, `diffie-hellman-group18-sha512`, `diffie-hellman-group14-sha256` | `diffie-hellman-group-exchange-sha1`, `diffie-hellman-group14-sha1`, `diffie-hellman-group1-sha1` |
| Host key | `ssh-ed25519`, `ecdsa-sha2-nistp256`/`384`/`521`, `rsa-sha2-512`, `rsa-sha2-256` | `ssh-rsa` (SHA-1), `ssh-dss` |
| Cipher | `aes128-gcm@openssh.com`, `aes256-gcm@openssh.com`, `chacha20-poly1305@openssh.com`, `aes128-ctr`, `aes192-ctr`, `aes256-ctr` | `aes256-cbc`, `aes192-cbc`, `aes128-cbc`, `3des-cbc` |
| MAC | `hmac-sha2-256`, `hmac-sha2-512`, `hmac-sha1`, each also as `-etm@openssh.com` | `hmac-md5` |

Not offered at all: the post-quantum key exchanges of OpenSSH 9 and later (`sntrup761x25519-sha512`,
`mlkem768x25519-sha256`), which the library does not have; compression; and SFTP versions other than 3, the version
OpenSSH and nearly every other server speaks. A server that shares no algorithm fails at start with
`no matching key exchange algorithm` (or cipher, host key, MAC); set `LEGACY_ALGORITHMS=true` only for a server that
cannot be brought up to date, since these algorithms no longer protect against an attacker in the network path.

## Query options and parameters

| Type | `params` | `options` |
|---|---|---|
| `postgres` | array for `$1, $2, …` | `explain`, `analyze` |
| `oracle` | object for `:name` or array for `:1, :2` | `explain` |
| `mssql` | object for `@name` | `explain` (estimated plan, `SET SHOWPLAN_TEXT`) |
| `mysql` | array for `?` | `explain` (the server's `EXPLAIN` of the statement) |
| `cosmos` | `{ "@name": value }` or `[{ name, value }]` | `database`, `container` (required), `partitionKey` |
| `blob` | not used | `container`, `tagFilter`, `include` (`metadata`, `tags`, `versions`, `snapshots`) |
| `loganalytics` | not used | `timespan` (ISO 8601 duration or `start/end` interval) |
| `resourcegraph` | not used | none |
| `redis` | not used | `values` (with `SCAN`: fetch type, TTL and value of every key) |
| `kim` | not used; literals go into the query (`PreciseNumber(1.25)`, `Instant(…)`) | `snapshotId` (read at this snapshot) |
| `rest` | not used; the request is the query | none |
| `sftp` | not used | none |

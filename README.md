# Periscope MCP

Periscope is an MCP server that gives AI agents **strictly read-only** query access to data sources:

| Source | Query language | Result format |
|---|---|---|
| PostgreSQL | SQL (one `SELECT`) | Parquet |
| Oracle Database (19c+) | SQL (one `SELECT`) | Parquet |
| SQL Server / Azure SQL | T-SQL (one `SELECT`) | Parquet |
| MySQL / MariaDB | SQL (one `SELECT`) | Parquet |
| Azure Cosmos DB for NoSQL | Cosmos NoSQL query language | NDJSON (gzip) |
| Azure Blob Storage | Glob or prefix, optional tag filter | NDJSON listing; contents referenced in place |
| Azure Log Analytics / Application Insights | KQL | Parquet |
| Azure Resource Graph (resources, Defender for Cloud, changes, role assignments) | KQL | NDJSON (gzip) |
| Redis (standalone or cluster) | One read-only Redis command; `SCAN` as key export | NDJSON (gzip) |
| KIM | Node or record query language | NDJSON (gzip); offloaded contents referenced in place |
| Any HTTP API (`rest`) | One HTTP request: request line, headers, body | NDJSON (gzip); binary responses referenced, fetched again on read |
| SFTP server | Glob or prefix under a root directory | NDJSON listing; contents referenced in place |

Agents get the full read capability of each source. Writes cannot get through: on the API-based sources and on SFTP servers, write operations are never offered and are blocked on the wire; on the query-language sources they are filtered at several independent layers; for HTTP APIs, only the requests the operator declares as reads are sent. The guarantee holds even when the configured credential could write.

A query never returns data inline. It produces a **result** that the agent either pages through in small windows (`read_result`) or exports as files (`export_result`) and processes with its own tools (DuckDB, `jq`, pandas). Files go to an artifact in Lighttable, a service that keeps files for agents and people, or, when Periscope runs locally, to a directory of the computer. The flow is the same for five rows or fifty million.

The full design is in [docs/CONCEPT.md](docs/CONCEPT.md).

## Tools

| Tool | Purpose |
|---|---|
| `<source>` | One tool per source, named as the source. Without `query` it describes the source: how to query it (query language, dialect hints, options, limits), and its metadata, drilled down step by step with `path` (schemas → tables → columns, containers → sampled schemas, prefixes, …). With `query` it starts a query and returns a `resultId` immediately; non-read-only queries are rejected synchronously |
| `get_result` | Status, schema, row counts, window limits, size, and the state of the result's exports |
| `read_result` | One window of rows, or (blob, SFTP, KIM and REST results) lines of a text file or an image |
| `export_result` | Writes the whole result as files, exactly as stored and with a manifest, or named original files of the source: to a Lighttable artifact by its upload link (`link`), or locally to a directory (`directory`). Long exports go on in the background |
| `cancel_query` | Stops a running query, or the running exports of a result |

A host that implements the MCP extension `io.github.coreprocess/configuration` can show Periscope's configuration page, on which a person forms **groups of sources**, by naming them or by a rule that also takes the sources added later, and send the result with every request. Each group is then one tool (`<group>(source: "<source>", query: …)`) and no source is a tool of its own. Groups select among the sources a caller may use; they are no access control. See [docs/configuration-extension.md](docs/configuration-extension.md).

A typical session:

```text
appdata()                                              → how to query it (cosmos), its databases
appdata(path: "main/claims")                           → partition key, inferred schema
appdata(query: "SELECT * FROM c WHERE c.year = @y",
        params: { "@y": 2026 },
        options: { "container": "claims" })            → r_7Hq2kV…
read_result("r_7Hq2kV…", limit: 20)                    → first rows (already while running)
get_result("r_7Hq2kV…", wait: 10)                      → succeeded, 1.8M rows, 25 files, 412 MB
export_result("r_7Hq2kV…",
        link: "https://lighttable.example.com/l/…")    → running: 3 of 26 files; get_result tells when it is done
```

The agent gets the upload link from Lighttable, where it creates the artifact, and reads the files there or in its sandbox:

```bash
duckdb -c "SELECT status, count(*) FROM read_json('part-*.ndjson.gz') GROUP BY 1"
```

## Run locally (stdio)

Requires Node.js 26 and pnpm.

```bash
pnpm install
cp .env.example .env.periscope   # add your sources
node src/index.ts --env-file .env.periscope
```

Register it with Claude Code:

```bash
claude mcp add periscope -- node /path/to/periscope-mcp/src/index.ts --env-file /path/to/.env.periscope
```

In stdio mode, results are stored in `./.periscope/results`, and `export_result` writes to a directory you or the agent name; it has to be new or empty. Periscope opens no port.

With Docker (the published image runs the HTTP transport by default). Exports land in the container, so mount the directory they go to, writable for the user with ID 1000:

```bash
docker run -i --rm --env-file .env.periscope \
  -e PERISCOPE_TRANSPORT=stdio -e PERISCOPE_RESULTS_DIR=/tmp/results \
  -v "$PWD/exports:/exports" \
  ghcr.io/coreprocess/periscope-mcp:0.1.0
```

## Deploy

Periscope is built to run as one container per project and environment, inside the network where the data sources are reachable, protected by Microsoft Entra ID (OAuth 2.1, MCP authorization spec; one app role for the server, optionally further roles per source): directly when the host is on a domain verified in the tenant, otherwise through Periscope's built-in authorization server, which signs users in at Entra (`PERISCOPE_AUTH=entra-broker`). See [docs/deployment.md](docs/deployment.md) and the Terraform module in [terraform/](terraform/).

## Configuration

Everything is configured through environment variables; sources are an indexed list:

```bash
PERISCOPE_SOURCE_N=2
PERISCOPE_SOURCE_0_NAME=shop
PERISCOPE_SOURCE_0_TYPE=postgres
PERISCOPE_SOURCE_0_URL=postgres://reader:secret@db:5432/shop
PERISCOPE_SOURCE_1_NAME=cache
PERISCOPE_SOURCE_1_TYPE=redis
PERISCOPE_SOURCE_1_URL=rediss://default:secret@cache:6380
```

The full reference is in [docs/configuration.md](docs/configuration.md).

## How read-only is enforced

| Source | Layers |
|---|---|
| Cosmos DB | Only read/query operations implemented; HTTP guard on the SDK lets only `GET`/`HEAD` and query `POST`s through |
| Blob Storage | Only list/read operations implemented; pipeline guard lets only `GET`/`HEAD` through; contents read pinned to ETag/version/snapshot |
| Log Analytics | Query API only (it has no write operations); control commands rejected. A source that discovers its workspaces lists them with fixed Resource Graph queries; its Resource Manager token is sent to that one endpoint only. With `ALLOW_CROSS_RESOURCE=false` or through a source group, queries that leave their workspace are rejected (another workspace, resource or cluster, external data, plugins that send requests): parsed with Microsoft's KQL parser and checked against the plain text, both in a thread of its own. Functions already saved in a workspace are not seen: review them before confining a source |
| Resource Graph | Query API only (it has no write operations); its Resource Manager token is sent to that one endpoint only. With `SECRETS_QUERY`, the values that query returns are taken out of every result (`[redacted]`), by value and wherever a query puts them; a query that cuts a value up or encodes it gets it past that, so it replaces no rotation |
| PostgreSQL | `READ ONLY` transaction, always rolled back; syntax-tree guard with the Postgres parser (single `SELECT`, no locking, no data-modifying CTEs); side-effect function denylist; inventory that parses view definitions and switches to strict mode when `dblink`-style functions are reachable. System relations are open by a reviewed list: those with credentials (user mappings, password hashes, settings) are closed, whatever the role may read |
| Oracle | `SET TRANSACTION READ ONLY`, always rolled back; strict lexer (single `SELECT`, no PL/SQL, no DML/DDL keywords, no `FOR UPDATE`, no `NEXTVAL`); system package allowlist; routine inventory against autonomous transactions and dynamic SQL |
| SQL Server | Transaction that is always rolled back; strict T-SQL lexer (single `SELECT`, no `EXEC`, no DML/DDL, no `SELECT … INTO`, no `NEXT VALUE FOR`, no remote rowsets or locking hints); function inventory against extended procedures, OLE Automation, CLR and linked servers, with strict mode for sysadmin logins and risky server settings; optional `ApplicationIntent=ReadOnly` |
| Redis | Static allowlist of read-only, non-blocking commands; guard on every command the client writes to the socket; optional replica reads |
| KIM | Service account key with only the Reader role; allowlist on every HTTP request (query, collection listing, type definitions, byte reads; no drafts, sessions, agents or exports); query check (no `reveal` unless allowed, no foreign origins) |
| REST | Operator-declared allowlist of `METHOD pattern` rules, checked on every request, page, redirect hop and file read; no method override headers or parameters, no dot segments or encoded slashes; agents cannot set credentials; optional script check; with `AUTH=azure` the managed identity's token goes only to the configured origins. Holds as far as the allowed requests are reads for the API. |

Each layer is tested on its own against real databases with write-capable credentials (see `test/integration`).

## Development

```bash
pnpm lint          # Biome
pnpm typecheck     # TypeScript
pnpm test          # unit tests
pnpm test:integration   # needs Docker: Postgres, Oracle, SQL Server, Cosmos emulator, Azurite, Redis; KIM and REST run against mocks
pnpm test:browser  # the configuration page in Chromium and Firefox; once: pnpm exec playwright install chromium firefox
pnpm build         # the server (dist/), the configuration page (page/dist/index.html) and the third-party notices
```

`pnpm dev` builds the configuration page and starts the server from its sources; `pnpm build:page` builds the page alone.

## License

MIT

Third-party software: `pnpm build` writes `dist/THIRD-PARTY-NOTICES.txt` (`scripts/notices.ts`), and the image holds
it as `/app/dist/THIRD-PARTY-NOTICES.txt`. It names every package the server runs with (`pnpm licenses list --prod`)
and every package built into the configuration page (Vite's list of what it bundled), each with its licence texts.
The build fails when a package has no licence text. Texts that a package's authors publish only in their repository
are kept in `third-party/`; `third-party/SOURCES.md` says where each comes from. Microsoft's KQL parser
(`@kusto/language-service-next`) ships no licence file and contains Bridge.NET: both are under the Apache License 2.0,
and both texts are in the notices.

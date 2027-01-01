# Source groups: the configuration extension

One Periscope often serves several consumers that should each see a selection of its sources: one agent the logs of
operations, another the data of a shop. Periscope implements the MCP extension `io.github.coreprocess/configuration`
for this. A host (an MCP client with a user interface) shows Periscope's configuration page to a person, keeps the
configuration that comes out of it without interpreting it, and sends it with every request. Periscope applies it:
the sources become *groups*, and each group is one tool.

Periscope stores nothing of this. It reads the configuration from the request at hand and from nowhere else, so it
stays stateless and one server serves any number of configurations.

**A configuration is no access control.** Whoever may call Periscope can send any configuration or none. What a
caller reaches at most is decided by the roles of the sources (`ROLES`, [configuration.md](configuration.md)); a
configuration selects among that and never adds to it. The host is the one that binds a consumer to a
configuration.

The extension works over the `http` transport. Over `stdio` Periscope does not declare it, and no request carries a
configuration there.

## Declaration

Periscope names the extension in its capabilities, in the result of `initialize` and, from protocol version
2026-07-28 on, of `server/discover`:

```json
"capabilities": {
  "tools": {},
  "resources": {},
  "extensions": {
    "io.github.coreprocess/configuration": {
      "options": "get_configuration_options",
      "validate": "validate_configuration",
      "required": false
    }
  }
}
```

`options` and `validate` name the two tools of the configuration page (below). `required` is `true` when the server
is set to `PERISCOPE_CONFIGURATION=required`.

## The field of a request

Every request except `initialize` and `server/discover` may carry the field
`params._meta["io.github.coreprocess/configuration"]`, an object with exactly one member. What Periscope offers
depends on this field alone, never on what a client declared or sent before:

| Field | What Periscope offers |
|---|---|
| `{ "value": … }` | One tool for each group of the configuration, and the tools for results. No source is a tool of its own |
| `{ "configuring": true }` | `get_configuration_options`, `validate_configuration` and the page, and nothing else. `PERISCOPE_CONFIGURATION` plays no part |
| absent, `PERISCOPE_CONFIGURATION=optional` (the default) | What Periscope offers without the extension: one tool for each source, and the tools for results |
| absent, `PERISCOPE_CONFIGURATION=required` | Nothing: every list is empty, every call is refused |

Refusals are JSON-RPC errors with code `-32602` and a marker in `error.data`:

```json
{ "code": -32602, "message": "…", "data": { "io.github.coreprocess/configuration": "invalid" } }
```

- `"invalid"`: the field is not an object with exactly one of `value` and `configuring: true`, or the value is no
  configuration Periscope reads (below). Lists and calls are refused alike, with what is wrong in the message.
- `"required"`: a call without a configuration to a server that requires one.

A batch of requests must not carry the field; one that does is refused as a whole (HTTP 400, marker `invalid`,
`"id": null`).
`initialize` and `server/discover` are answered whatever they carry.

## The configuration

A configuration is one JSON value: a version and a list of groups.

```json
{
  "version": 1,
  "groups": [
    {
      "name": "shop",
      "description": "Orders and the cache of the shop",
      "entries": [
        { "source": "orders" },
        { "source": "cache" }
      ]
    },
    {
      "name": "operations-logs",
      "description": "Logs of the platform",
      "entries": [
        { "source": "platform-logs", "members": "all" },
        {
          "source": "team-logs",
          "members": [
            "/subscriptions/00000000-0000-0000-0000-000000000000/resourcegroups/rg-example/providers/microsoft.operationalinsights/workspaces/example"
          ]
        }
      ]
    },
    {
      "name": "application-data",
      "description": "Every database and store, also the ones that are added later",
      "entries": [],
      "all": { "exceptTypes": ["loganalytics", "resourcegraph"], "exceptLabels": ["logs"], "except": ["archive"] }
    }
  ]
}
```

- `version` is `1`.
- A group has a `name` (`[a-z0-9_-]{1,64}`, unique in the configuration, and none of `get_result`, `read_result`,
  `export_result`, `cancel_query`, `get_configuration_options`, `validate_configuration`), a `description` of at
  most 500 characters and `entries`. An empty list of groups is a configuration: it offers the tools for results and
  nothing else.
- An entry names a `source` of the server, at most once per group. For a source that is one source, that is all. For
  a source that discovers its members (a `loganalytics` source with `DISCOVER=true`), `members` says what of it:
  `"all"` for the source as a whole, with the members it finds later, or a list of member ids. The id of a
  workspace is its Azure resource ID in lower case.
- A group can have a rule, `all`, beside its entries or in place of them. With it the group takes every source of
  the server that fits, without naming it, and so also a source that is added to the server later; a source that is
  removed leaves by itself. A rule says which sources to take or which not to, never both: `types` and `labels`
  take the sources of these types and the ones that carry one of these labels; `exceptTypes` and `exceptLabels`
  take every source but those; a rule with none of the four takes every source. A label is what the server's
  settings say a source is, whatever its type (`PERISCOPE_SOURCE_<i>_LABELS`, [configuration.md](configuration.md)).
  `except` names single sources the rule leaves out. A source that discovers its members is taken as a whole, as
  with `"members": "all"`. An entry decides for its source: a source the group names is in it as the entry says
  (for example with single members), whatever the rule says.
- Limits: 100 groups, 200 entries per group, 1000 members per entry, 1024 characters per member id, 50 types, 50
  labels and 200 sources left out per rule, 256,000 bytes for the whole value, serialised (UTF-8).
- A configuration holds no credentials, and nothing else: a key Periscope does not know makes the value invalid.

`validate_configuration` returns a configuration in its normal form: descriptions on one line, no member, type or
label or left-out source twice, and `except` in every rule. Periscope reads both forms.

What a configuration names and what exists are two things:

- An entry that names a source that does not exist (any more), that the caller may not use, or that is of the other
  kind (members for a source that is one source, none for a source that discovers them) is left out. So is a member
  that is not found (any more). The configuration gets smaller, never invalid.
- A rule takes what is there when a request arrives: the sources of the server that the caller may use. A source
  or a label it names that does not exist takes or leaves out nothing.
- A value Periscope cannot read at all is refused with the marker `invalid`.

A rule is for a consumer that is to see everything of a kind: whoever adds a source to the server then decides with
it, by its type and its labels, that every group whose rule fits offers it, and nobody has to store the
configuration again. The roles still
come first; a rule selects among what a caller may use and adds nothing to it.

## Groups as tools

With a configuration, each group is one tool, named as the group. Its description comes from the configuration and
the server's own settings alone: the group's description and the names and types of its sources, the named ones
first and then the ones its rule takes, and for a discovering source whether the group holds all its members or
chosen ones. It names no members and no numbers,
which change by themselves, and listing the tools asks no source anything. So the same configuration gives the same
list of tools for as long as the server's settings stay, also while a source cannot be reached.

```text
operations-logs()                                          → the sources of the group, with how to go on
operations-logs(source: "team-logs")                       → the members of the source that the group holds
operations-logs(source: "team-logs/example")               → how to query it, its tables
operations-logs(source: "team-logs/example",
                query: "AppRequests | summarize count()")  → r_7Hq2kV…
shop(source: "orders", path: "public.orders")              → columns
```

`source` names a source of the group, or a member of one as `<source>/<member>`, by the member's name or its id.
The other arguments (`query`, `params`, `options`, `path`, `filter`) are the ones of a source's own tool and go to
that source. A source or a member that is not in the group is answered like one that does not exist.

### Queries that leave their workspace

A KQL query can name other workspaces than the one it runs in, and it can leave its workspace in other ways.
Through a group this is limited to the group:

- A query that came through an entry which holds a discovering source **as a whole** (`"members": "all"`, or the
  source is taken by the rule of the group) is checked as without a configuration: the source's
  `ALLOW_CROSS_RESOURCE` decides.
- Every other query, the one to a source that is one workspace included, may name only workspaces the group covers,
  each as `workspace("…")` with one plain string literal that is the workspace ID or the resource ID of that
  workspace. The workspace ID (the GUID) always works; a resource ID is turned down where the name of its resource
  group reads like a call (`rg-app(1)`, or a parenthesis after a word with a letter outside ASCII), and the answer
  then says to use the workspace ID. A group covers the workspaces of its `loganalytics` sources that are one workspace, the members it
  names, and every member of a source it holds as a whole. A workspace's plain name is not accepted, because a name
  does not say which workspace is meant; neither is a literal with a backslash in it, an argument that is not a
  literal, or any of `app()`, `resource()`, `adx()`, `arg()`, `cluster()` and `database()`.
- Such a query may not reach out in any other way either: `externaldata`, external tables, stored query results,
  stored graphs, entity groups, `macro-expand` and every plugin of `evaluate` but the ones that only compute are
  rejected, and `table()` takes one plain name in quotes only ([configuration.md](configuration.md),
  `loganalytics`, has the list).
- `ALLOW_CROSS_RESOURCE=false` stays what it is: such a source's queries name no other place, whatever the group
  covers.

The check parses the query with Microsoft's KQL parser and, apart from that, reads its text without any grammar; a
query passes only where both agree ([configuration.md](configuration.md), `loganalytics`). It is strict: a query is
also rejected where `workspace(`, `externaldata(` or one of the other texts only stands in a string or a comment,
and where it holds the word `evaluate` elsewhere than before an accepted plugin. Where no check can be made (the
parser cannot be loaded, too many checks are waiting), the query does not run. It does not see into functions
saved in a workspace: a saved function runs inside the service and may itself name another workspace or read
external data, as far as the identity's rights go. Only someone who may write to the workspace can save one; whoever
puts a workspace into a group reviews the functions saved in it first.

A source held as a whole covers, for the queries of the group's other sources, the members its list shows: the
first 1000. A query that names a workspace beyond them is rejected. A member the group names is covered wherever it
stands in the list.

### Results

A result records where its query ran (the member, if the source has members) and which other workspaces the query
named, or that nothing limited what it named. `get_result`, `read_result`, `export_result` and `cancel_query` answer
for a result only when a group of the request's configuration covers it, which means that the query could have run
through that group as it is now. A source the rule of a group takes counts like one the group names, a discovering
one as held as a whole:

- the group holds the result's source, and for a source with members the result's member;
- every workspace the query named is covered by the same group;
- a result of a query that nothing limited is covered only by an entry that holds its source as a whole. That is
  also the result of a query that left its workspace in another way than by naming a workspace (it ran because its
  source is not confined and it did not come through a group), and of one that could not be checked;
- a result that was stored before results recorded this is covered by no configuration.

A result that is not covered is answered like one that does not exist. Within one configuration a result can be
read through any of its groups' tools by whoever has its ID, as results are shared among the callers of a source
without a configuration. Without a configuration nothing changed: the roles of the result's source decide.

## The two tools and the page

For a request that carries `{ "configuring": true }` Periscope lists two tools, both with
`_meta.ui.visibility: ["app"]` (MCP Apps), so that no model sees or calls them, and one resource.

**`get_configuration_options`** takes `{ "configuration": <the stored value, or null> }` and answers with the data
in `structuredContent`, once. `content` is one line of text that says what the data holds
(`3 sources can be chosen, 1 of them with members (212 members listed); no configuration is stored. The data is in
the structured content.`); the page reads `structuredContent` and nothing else.

```json
{
  "sources": [
    { "name": "orders", "type": "postgres", "description": "Orders of the shop", "labels": ["shop"], "discovers": false },
    {
      "name": "team-logs", "type": "loganalytics", "description": "", "labels": [], "discovers": true,
      "members": [{ "id": "/subscriptions/…/workspaces/example", "name": "example", "description": "…" }],
      "truncated": false
    }
  ],
  "types": ["postgres", "oracle", "mssql", "cosmos", "blob", "loganalytics", "resourcegraph", "redis", "kim", "rest", "sftp", "mysql"],
  "stored": { "state": "readable", "configuration": { "version": 1, "groups": [] }, "missing": [] }
}
```

- `sources`: the sources the caller may use, each with the `labels` the server's settings give it. A discovering
  source has its `members` as they are listed now, up to
  1000; `truncated` says that it has more, `error` why they cannot be listed (the source can still be chosen as a
  whole). Members the stored configuration names are looked up by their ids, so each of them that exists is in
  `members`, after the listed ones, also where the list was cut off. One limit is kept: an id is looked up only in
  the form Azure gives it (lower case; a resource group named in letters and digits of any script and `-`, `_`,
  `.`, `(`, `)`; a workspace named in ASCII letters, digits and hyphens). An id with any other character names no
  member beyond the list.
- The answer stays below 4,000,000 bytes, so that it fits into what a host takes (below). A source with 1000 listed
  members takes about 0.29 MB, so 13 such sources fit as they are. With more, every list of members is cut to the
  same length, the longest with which the answer fits (988 each with 14 such sources, 691 with 20, 345 with 40), and
  is marked `truncated`; the members the stored configuration names stay.
- A member beyond a list that was cut off cannot be picked on the page; it joins a group with the whole source, or
  by its id in a configuration the host stores.
- `types`: the types of source the server knows, which the rule of a group can name, whether or not it has a source
  of each now.
- `stored`: how the value it was given stands. `none` for `null`; `readable` with the configuration in its normal
  form and with `missing`, the entries (`group`, `source`, and `member` for a single member) that name something
  which can no longer be chosen, whatever the size of the list; `unreadable` with `problems` for a value that is no configuration, so that a person
  can make a new one.

The tool has the page as its view (`_meta.ui.resourceUri`, and the older key `ui/resourceUri`). It changes nothing.

**`validate_configuration`** takes `{ "configuration": … }` and checks it. For a configuration it accepts it
answers with the configuration in its normal form and one line that says what it holds:

```json
{ "configuration": { "version": 1, "groups": [] }, "summary": "2 groups, 4 sources" }
```

What is wrong in itself (the form, a name, a size, an entry that takes a source for the other kind, a rule that
names a type the server does not know) is a result with `isError: true` whose text says what is wrong and where, one line each, for example
`groups[0].name: must match [a-z0-9_-]{1,64}`, or for a member id
`groups[0].entries[0].members[0]: holds a blank or a control character: a member id is the id its source lists for
the member (of a workspace: its Azure resource ID in lower case), 1 to 1024 characters without blanks or control
characters`. What a configuration names and cannot be found is not wrong: it is
counted in the summary (`1 group, 3 sources, 1 of them not found`). For a group with a rule the summary counts the
sources the rule takes now and says that it is a rule
(`2 groups, 62 sources; 2 groups take sources by a rule, 62 now and the ones added later`). Where a source the configuration uses has
more members than its list shows, the summary says so
(`1 group, 2 sources; 'team-logs' has more members than its list shows`). The tool stores nothing; the host keeps
what it accepted.

A result of `validate_configuration` has one of two forms and no other: an error (`isError: true`, text, no
`structuredContent`), or `structuredContent` with exactly the members `configuration` (an object, never `null`) and
`summary` (a string), where `isError` is left out. Periscope writes every answer with one JSON serialiser from an
object, so no member stands twice in it. A host can therefore refuse to store anything else (a `configuration` of
`null`, a member that stands twice, an `isError` that is no boolean or stands twice); a test holds Periscope's
answers against that.

Both tools answer within 35 seconds. Where a source cannot list its members in that time, `get_configuration_options`
still answers, with `error` for that source, and `validate_configuration` still accepts the configuration and counts
no member of that source as not found. Neither tool acts on `notifications/cancelled`: over http every request is served on its own, so the notice is
accepted (`202`) and finds nothing to stop. Work for a step its host gave up ends by itself: the tool at its 35
seconds, a listing of workspaces after 30 seconds at most, and what was listed is kept for a minute for the next
call.

**The page** is the resource `ui://periscope/configuration` of type `text/html;profile=mcp-app`: one HTML document
with its scripts and styles inside, which loads nothing and stores nothing in the browser. It lists the groups, lets
a person add and remove groups and sources (a fixed source, a discovering source as a whole, or single members from
a list that can be searched), lets a group take sources by a rule (every source, the ones of some types or labels,
or all but those, with the sources the rule takes now shown and each of them to be left out), marks what no longer
exists, and on *Save* calls `validate_configuration` through the
host and shows the summary or what was refused. While a save is under way nothing on the page can be changed, so
that what is shown afterwards is what was saved.

Of its host the page needs the MCP Apps handshake (`ui/initialize`, `ui/notifications/initialized`), the answer of
`get_configuration_options` as `ui/notifications/tool-result`, and `tools/call` for `validate_configuration`. It
reads the stored configuration from that answer (`stored`), not from the tool's input. It runs in a frame with
`sandbox="allow-scripts"` under a policy that allows inline script, inline style and `data:` images and fonts and
nothing else; the browser test loads it exactly so.

The page's sources are in `page/` (React, Fluent UI, the MCP Apps SDK for views). `pnpm build:page` builds it into
`page/dist/index.html`, which the image contains and the server reads once.

## What a host does

Periscope's side of the extension is all this document describes. A host that uses it

- declares the extension, decides who may configure, and sends `configuring` only for that person;
- lists the tools with `configuring`, reads the resource of the tool named by `options`, calls that tool with the
  stored value (or `null`), and shows the page in a sandboxed frame;
- forwards the page's `tools/call` for the tools of that list, each with `configuring`, and keeps the
  `configuration` and the `summary` of a `validate_configuration` result that is no error;
- sends the kept configuration as `value` with every other request, and reads the lists anew after it stored a new
  one;
- shows a person the way back to the page when a request is refused with the marker `invalid` or `required`.

### What Periscope expects of a host's limits

The answers are made to fit a host that takes a tool result of up to 5 MB, gives one step 45 seconds and lets the
page make at most 4 calls at a time:

- `get_configuration_options` answers with less than 4,000,000 bytes (above); `validate_configuration` with the
  configuration, which is at most 256,000 bytes, and one line.
- Both tools end after 35 seconds, so their answer arrives before a step of 45 seconds is given up.
- The page makes one call at a time: the host calls `get_configuration_options` for it once, and each *Save* is one
  call of `validate_configuration`, during which the page takes no input.
- The page itself is one document of about 0.9 MB.

A host with smaller limits has to raise them or cut the number of discovering sources a caller may use.

## Settings

| Variable | |
|---|---|
| `PERISCOPE_CONFIGURATION` | `optional` (default) or `required`; see [configuration.md](configuration.md) |
| `PERISCOPE_SOURCE_<i>_DISCOVER` | A `loganalytics` source that stands for every workspace the identity may read |
| `PERISCOPE_SOURCE_<i>_LABELS` | What a source is, for the rules of groups: labels, comma-separated |

Set `PERISCOPE_CONFIGURATION=required` on a server that is used only through a host that configures: a request that
lost its configuration then gets nothing instead of everything the caller's roles allow.

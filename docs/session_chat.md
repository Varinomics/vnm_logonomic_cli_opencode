# Native rich session chat

`session-chat@2` is prepared for the original interactive launch and lists live
native candidates for explicit selection. A persistent authenticated connection
captures the plugin instance, host correlation and selected conversation. Moving
the terminal to another root or hiding its page does not retarget that connection.
Native source loss, deletion, reconnect generations, plugin disposal and EOF
retire the affected authority. Reopening requires a fresh explicit selection.
The original plugin generation retains its documented idle-picker limitation.

The C++ adapter uses the SDK's finite native client/decoder. The provider owns
native clients, projection, forms and app authority in
`logonomic_opencode_chat.mjs`, wired through the original server plugin and current
TUI integration. The old SQLite live-chat projection and `chat-watch` route are
removed. Finite export still uses its separate SQLite/native-history contract.

## Native content by generation

| Runtime integration | Source and history coverage | Human input |
| --- | --- | --- |
| Original `opencode-ai` server plugin | Its actually injected original SDK supplies one bounded `session.messages(limit: 200)` snapshot. Full native message/part events then update by native IDs; an unknown delta prefix explicitly invalidates the source. Complete native SessionUpdated info controls revert/clear filtering. | `session.promptAsync` preserves the previously observed native agent/model/variant and typed text/file parts. Live get/status and outstanding requests are checked before dispatch. |
| Current `@opencode/cli` TUI | The native `data.session.message` loaded window and existing reactive selection effect supply content and hydration. `data.listen` runs after native store updates. There is no second history reader or sampling timer. | `session.prompt` adds a native User inbox item for the captured conversation, with `delivery: "queue"` and `resume: true`. Native queue rules own execution. |

Both advertise `retained_window`, not complete historical coverage. Ordered
Markdown/Mermaid, reasoning, tools and structured results preserve native message
and block identities. The original SDK's human message ID and assistant parent
ID group a turn; the current TUI rows expose no turn ID and leave that field
empty. Large structured values and inline media
become opaque resources. A provider URI is never interpreted as a host path.
Media whose bytes are absent from the native loaded window remain explicitly
unavailable. Host-selected input files are read once with an aggregate 8 MiB bound
and sent as native data URIs. A remote native server cannot reinterpret a host
selection as a different file on its own machine.

Accepted input means native admission was acknowledged. It does not mean the
model finished. A post-dispatch lost or malformed receipt is uncertain and cannot
trigger automatic replay. Native results survive a later view close or resource
generation change; result-resource failure cannot turn a confirmed native action
into a supposedly undispatched operation.

## Typed native interactions

The current TUI integration snapshots root/child-family permissions and forms
from the native store. Terminal responses, cancellation and withdrawal remove
the rich request. Reintroduced requests advance revision; old responses cannot
revive an earlier callback.

| Rich shape | Native route |
| --- | --- |
| Approval `data.decisions` and response `{decision: "once" | "always" | "reject"}` | `permission.reply({sessionID,requestID,decision})`; “always” is offered only when the native request has save rules. Cancel selects rejection. |
| Form `data.schema`, `ui_schema`, `initial_value`; response is the typed object | `session.form.reply({sessionID,formID,answer})`; cancellation uses `session.form.cancel`. |
| External form field | A separate URL row plus an explicit required boolean acknowledgment in the native form. Opening a URL never completes the acknowledgment. |

Boolean, integer, number, string and multiselect values remain JSON values.
Conditional visibility uses per-field `ui_schema.when` for simple equalities and
`visibility_schema` with JSON Schema `required`, `contains`, `not` and `allOf` for
other native conditions. An unanswered reference does not satisfy equality or
inequality. Inactive fields are excluded from the submitted form; native
validation remains authoritative. Definite native stale/invalid-answer errors
are rejected, while transport ambiguity remains uncertain.

The original injected SDK has `postSessionIdPermissionsPermissionId`, whose true
response acknowledges a processed permission. It does not expose the newer
question, form or Apps methods. Observed older questions are visible with a
precise unavailable response reason. The integration does not instantiate a
different SDK client using guessed credentials.

## Interactive MCP Apps

Widgets are available only when the existing native `mcp_apps` flag is enabled
and the injected client exposes `experimental.mcp.app.resource` and `.call`.
This add-on does not enable experimental configuration. The originating completed
tool's `metadata.mcpApp` binds server, original tool and resource URI. Native
location-switched rows reconstruct the tool's original location; the current
terminal location cannot replace it.

The original native resource supplies HTML, metadata, CSP and permissions. Its
descriptor contains completed `tool_input`, original `tool_result`, declared
`action_names` and capability flags. The standard `tools/call` and
`resources/read` widget routes carry only typed tool arguments or a resource URI.
The provider supplies the captured server/location/session. The native API owns
catalog visibility and permission enforcement. Browser-provided server/account
metadata never chooses authority.

Every action checks the current displayed block, widget identity, tool call,
resource ID/version and generation. Origin replacement, relevant native MCP
changes or resource reset revokes old frames. Native resource reads are bounded;
the initial HTML and large results use opaque host resource references. The host
renders supported apps through its official MCP Apps SDK bridge and sandbox.

## Bounds, package and qualification

Managed assets include `logonomic_opencode_chat.mjs` alongside the existing
bridge/wake/TUI modules; package capability is `session-chat@2`. Records retain at
most 8 MiB / 16384 blocks and 128 pending requests. Resources are capped at 256 /
64 MiB, with 32 KiB reads. The authenticated transport allows 128 views, 4096 used
view identities and 1024 operation IDs per view. At most 32 operations per view
can be pending. Private frames and queued writes are capped at 16 MiB. Capacity
failure is explicit; no admitted operation ID is evicted to make room for a retry.

`opencode_chat_native_tests` imports the packaged production bridge and both
integration modules with deterministic native client/store implementations. It
checks finite original-SDK acquisition, deltas and revert/clear, exact typed
permission/form calls, native app origin and resource calls, immutable selection,
stale requests/resources, receipt uncertainty and close after native dispatch.
These are native-protocol fixtures, not execution of an installed stock OpenCode
TUI or a real MCP server. Stock runtime checks and actual remote app actions are
separate qualification evidence.

Source oracles:

- [Current native source](https://github.com/anomalyco/opencode/tree/892e12f6e42e1c1f9c4471c7363eb1da590d1c5b):
  generated client `SessionPromptInput`, form/permission reply types,
  `ExperimentalMcpAppResourceInput` / `ExperimentalMcpAppCallInput`, the native
  TUI data layer, form service and MCP tool/app view implementation.
- [Original injected SDK and plugin source](https://github.com/anomalyco/opencode/tree/v1.18.11/packages):
  `@opencode-ai/plugin` injection, original `@opencode-ai/sdk` client,
  `Permission` reply handling and session revert filtering. The newer sibling
  SDK is not the injected original client.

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
| Original `opencode-ai` server plugin | Its actually injected original SDK supplies one bounded `session.messages(limit: 200)` snapshot. Full native message/part events then update by native IDs. OpenCode stores a part's text when the part is complete, so the integration keeps the parts in progress for a view that opens in between, and nothing else of the conversation. A delta whose beginning it has not seen is left out; the complete part brings it. Complete native SessionUpdated info controls revert/clear filtering. | `session.promptAsync` preserves the previously observed native agent/model/variant and typed text/file parts. Live get/status and outstanding requests are checked before dispatch. |
| Current `@opencode/cli` TUI | The native `data.session.message` loaded window and existing reactive selection effect supply content and hydration. `data.listen` runs after native store updates. There is no second history reader or sampling timer. | `session.prompt` adds a native User inbox item for the captured conversation, with `delivery: "queue"` and `resume: true`. Native queue rules own execution. |

The TUI reports `retained_window`. The original plugin reports `complete` when
its snapshot covers the conversation in this launch and `retained_window`
when the snapshot may omit earlier messages. Ordered
Markdown/Mermaid, reasoning, tools and structured results preserve native message
and block identities. The original SDK's human message ID and assistant parent
ID group a turn; the current TUI rows expose no turn ID and leave that field
empty. Large structured values and inline media
become opaque resources. A provider URI is never interpreted as a host path.
Media whose bytes are absent from the native loaded window or exceed the
64 MiB limit of one `session-chat@2` resource remain explicitly unavailable
in their own records. Each host-selected file must fit one such resource
when OpenCode echoes the message. A larger file rejects the entire submission
before dispatch with `native_input_capacity`. Files that fit are read once
and sent as native data URIs so a remote server cannot reinterpret a host
selection as a different file on its own machine.

`session-chat-note@2` lets a host send a note for the model with a message. The
original server plugin sends it as a `synthetic` text part, which OpenCode
gives to the model and shows nobody; the chat leaves out every synthetic text,
OpenCode's own accounts of attached files among them. The prompt of the current
TUI client is a single text, which has no place for a note, so there a message
with one is rejected as a whole.

`session-chat-interrupt@1` ends the answer of the original server plugin with
`session.abort`. While a confined OpenCode waits for a tool of the host, the
plugin keeps the request back until OpenCode has the result. From acceptance
until OpenCode reports the turn idle, `tool.execute.before` refuses further
calls even if the native abort fails. The interruption of a message
that OpenCode has confirmed, but not begun to answer, waits until OpenCode asks
the model, seen in the hook `chat.params`. When OpenCode is ended while it first
loads something that an answer needs, it never answers such a message again.
The request names no answer, so the chat takes the next message only when
OpenCode has dealt with it.
The integration for the current TUI client does not offer it, so there it is
rejected.

A program confined with `tool-confinement@2` has a configuration of its own and
private directories. It uses the person's sign-ins, and of the person's global
configuration only `provider`, `model`, `small_model`, `enabled_providers`,
`disabled_providers`, and the model and variant of the default agent. Project
configurations and the variables that change OpenCode's configuration have no
part in it.

The database is in the host's conversation directory (`OPENCODE_DB`), beside it
the id of its session. When the host goes on with this conversation, the package
opens that session, and gives `conversation_unavailable` when OpenCode does not
have it. OpenCode answers in the directory that it keeps with the session, so the
package first moves the session to the directory of this launch: the host may have
moved the conversation. The model gets what was said and what the tools answered from OpenCode.
The history of `session-chat@2` begins with the launch, and has neither the
summary with which OpenCode replaces a conversation that is too long for the
model, nor the message that OpenCode repeats behind it.

The data directory ends with the program. It holds the logs, and a hard link to
the person's `auth.json`. OpenCode writes a renewed sign-in into this file, so
the person's other sessions have it as well. This needs both directories on one
volume. Without that, and with a sign-in of the type
`wellknown`, which brings a configuration of its server, the launch gives
`tool_confinement_unavailable`. A key in a variable is found when the
configuration names the variable, or OpenCode's model list names it for a
provider that the person has configured or used.

The model is the one that OpenCode's terminal would take: that of the default
agent, else the configured one, else the first available of those used last,
which OpenCode keeps in `model.json` in its state directory, with the variant
that is stored there. The model list is the one of the person's own OpenCode,
and a confined program does not renew it. OpenCode has a few models of its maker
that need no sign-in. One that the person has configured or used is taken, but
when nothing is set up the chat gives `sign_in_required` instead of taking one.

OpenCode 2 keeps the sign-ins and the conversations in one database, so
`tool-confinement@2` refuses it for now.

Nobody can sign in to a confined program. When the error of an answer says that
the provider did not take the sign-in, the chat accepts no more input and gives
`sign_in_required`. That is a missing key, the status 401, a renewal that was
refused, or Google's reason `API_KEY_INVALID`. A 403 is not taken for it,
because providers answer the same to a message that they object to.

Any other error of an answer ends a confined turn with a record of the program
as `tool-confinement@2` describes it, and the chat accepts further input. The
text is the provider's sentence from the body of its answer, else OpenCode's
sentence, else the name of the error. A message without an answer, for example
for a model that OpenCode does not know, gets the error that OpenCode reports
for the session. OpenCode's own repeated attempts end with such an error or
with an answer, and are not shown.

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

Managed assets include `logonomic_opencode_chat.mjs` alongside the bridge,
wake and TUI modules. The SDK's `session-chat@2` projection retains the native
window's records and pending requests. A view can hold any number of resources,
each up to 64 MiB, with reads of up to 32 KiB. Identical bytes with the same
media type share a reference within a generation.

The private bridge reads requests up to the runtime's `MAX_STRING_LENGTH`
in bytes, including the newline. Outgoing events can carry complete native
text blocks, including events queued while a view opens. The SDK delivers
text to the host in chunks of up to 16 KiB on pages of up to 96 KiB.
The authenticated transport allows 128 views, 4096 used view identities and
1024 operation IDs per view. At most 32 operations per view can be pending.
Capacity failure is explicit and admitted operation IDs remain reserved.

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

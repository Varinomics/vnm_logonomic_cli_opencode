# Live session chat

`session-chat@1` is independently offered and prepared for the verified original
interactive launch. Its private binding selects that native plugin instance and
its frozen database family/path through `VNM_OPENCODE_CHAT_SOURCE`. Export and
mailbox wake remain separate contracts. A native root ID and activation must be
known before opening; no terminal text or recently modified session is used to
guess them. Generation 1 retains its documented idle-picker limitation.

Open establishes an authenticated persistent `chat-watch` connection before its
initial SQLite snapshot. Native content events carry affected message IDs or an
explicit branch reset. Events racing the initial capture remain buffered. EOF,
native selection changes, session deletion and plugin disposal release that
observation. There is no transcript poll, generic lifecycle-triggered export,
repeated read timeout or timer-based recovery. Unsupported/overflowed native
event transport invalidates the subscription for explicit resynchronization.

The retained reader normalizes both native SQLite families using the same
message decoders as finite export. It reads new ordered rows and exact affected
messages only after real events. Staged/cleared reverts rebuild the selected
prefix; message deletion removes its record. The generation 1 Updated event is
a complete native Info snapshot, so an omitted `revert` after serialization
means a cleared branch. Title/status-only changes with an unchanged branch do
not trigger transcript acquisition. Generation 2 observes durable text,
reasoning, tool and other persisted message events; ephemeral token deltas do
not claim SQL persistence or trigger transcript reads.

Human input is distinct from synthetic mailbox notifications:

| Native generation | Human submission |
| --- | --- |
| `opencode-ai` hooks | `session.promptAsync` for the exact root, retaining the observed agent/model/variant. A prior native user turn must have supplied that context. Busy execution or an approval blocker rejects without dispatch; an interrupted idle session can accept explicit human input. |
| `@opencode/cli` TUI | `session.prompt` adds a native User inbox item with `delivery: "queue"` and `resume: true`. It retains the current selected root and native model state, and rechecks permissions/forms before dispatch. |

Both paths leave native editor text untouched. Accepted means the native API
acknowledged admission, not that the model finished. A lost reply after dispatch
is uncertain; SDK and native receipt ownership prevent automatic replay.
Accepted/uncertain receipts survive temporary readiness changes. Conflicting
human text under an already-admitted message ID is rejected.

The SDK bounds normalized state to 8MiB/16384 records, encoded pages to 96KiB and
16 changes, and admitted IDs to 1024 per stream. The native bridge has a separate
human ledger with the same 1024-ID bound, scoped to exact native session,
activation and watched stream. At capacity, new input is refused without
dispatch and existing receipts remain valid. Closing the watch fences further
admission; an already-dispatched operation keeps its final or uncertain outcome
through settlement, then its ledger can be released. Reopening under a fresh
stream identity provides fresh capacity in the original process without replaying
earlier input. The existing 256-entry mailbox receipt table keeps its independent
plugin lifetime and capacity. Native event handoff is bounded; socket
backpressure closes that observer instead of growing an unbounded queue.
Native plugin/session correlation limits remain explicit.

`opencode_chat_native_tests` exercises the actual packaged bridge and both native
integration modules with fixture public clients: exact-session push, EOF release,
native human admission, approval guards, uncertainty, invalid frames and disposal.
`opencode_conversation_tests` checks retained SQLite append/update/delete and
staged/cleared branch behavior. These gates do not establish a live installed CLI
or every platform. Token display advances at actual native persistence/events.

Native source references:

- [Generation 2 public prompt input](https://github.com/anomalyco/opencode/blob/68bc26b7da1990ce10ffecfbc1e09eb13aa5d824/packages/client/src/effect/api/api.ts)
- [Generation 2 event schemas](https://github.com/anomalyco/opencode/blob/68bc26b7da1990ce10ffecfbc1e09eb13aa5d824/packages/schema/src/session-event.ts)
- [Generation 2 SQLite projector](https://github.com/anomalyco/opencode/blob/68bc26b7da1990ce10ffecfbc1e09eb13aa5d824/packages/core/src/session/projector.ts)
- [Generation 1 complete session updates](https://github.com/anomalyco/opencode/blob/51ef4be1d3c122f18fefb510dca8d778571f4f18/packages/opencode/src/session/session.ts)

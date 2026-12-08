import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { pathToFileURL } from "node:url"

const bridge_path = process.argv[2] ?? "package/assets/logonomic_opencode_bridge.mjs"
const wake_path = process.argv[3] ?? "package/assets/logonomic_opencode_wake.mjs"
const tui_path = process.argv[4] ?? "package/assets/logonomic_opencode_tui.mjs"
const { create_wake_bridge } = await import(pathToFileURL(resolve(bridge_path)))
const { create_session_wake } = await import(pathToFileURL(resolve(wake_path)))
const { create_tui_integration } = await import(pathToFileURL(resolve(tui_path)))
const root = await mkdtemp(join(tmpdir(), "opencode-chat-"))
const nonce = "d".repeat(32)
const default_stream = "c".repeat(32)
const message_id = (number) => number.toString(16).padStart(32, "0")

async function bounded(promise, label) {
  let deadline
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error(`${label} did not complete`)), 3000)
    })])
  } finally { clearTimeout(deadline) }
}

async function open(binding, request) {
  const socket = connect(binding.port, "127.0.0.1")
  const reader = createInterface({ input: socket, crlfDelay: Infinity })
  const lines = reader[Symbol.asyncIterator]()
  socket.on("error", () => {})
  await bounded(once(socket, "connect"), "native connection")
  socket.write(`${JSON.stringify({ ...binding, provider_session_id: "ses_primary",
    transition_nonce: nonce, stream_id: default_stream, ...request })}\n`)
  return {
    socket,
    async next() {
      const line = await bounded(lines.next(), "native response")
      assert.equal(line.done, false, "native connection closed before its response")
      return JSON.parse(line.value)
    },
    async close() {
      if (socket.closed) return
      const closed = once(socket, "close")
      socket.end()
      await bounded(closed, "native EOF release")
      reader.close()
    },
  }
}

async function send(binding, request) {
  const connection = await open(binding, request)
  try { return await connection.next() }
  finally { await connection.close() }
}

async function rejected_frame(binding, value) {
  const socket = connect(binding.port, "127.0.0.1")
  const chunks = []
  socket.on("error", () => {})
  socket.on("data", (chunk) => chunks.push(chunk))
  const closed = new Promise((resolve) => socket.once("close", resolve))
  try {
    await bounded(once(socket, "connect"), "invalid-frame connection")
    socket.write(`${JSON.stringify(value)}\n`)
    await bounded(closed, "invalid-frame release")
    assert.equal(Buffer.concat(chunks).length, 0, "invalid native frames cannot enter the bridge contract")
  } finally { socket.destroy() }
}

async function bridge_contract() {
  const calls = []
  let input_available = true
  let inspect_throws = false
  const registration = join(root, "bridge.json")
  const bridge = await create_wake_bridge({
    inspect: () => ({ available: true }),
    chat_inspect: (id) => {
      if (inspect_throws) throw new Error("native readiness failed")
      return input_available && ["ses_primary", "ses_other"].includes(id)
        ? { available: true } : { available: false, reason: "provider_session_unavailable" }
    },
    async notify(id, text, signal, mark_submitted) {
      mark_submitted()
      calls.push({ kind: "wake", id, text })
      return { disposition: "accepted" }
    },
    async chat_submit(id, text, signal, mark_submitted) {
      if (text === "reject before dispatch") return { disposition: "rejected", reason: "native_draft_present" }
      mark_submitted()
      calls.push({ kind: "chat", id, text })
      if (text === "acceptance lost") throw new Error("native reply lost after dispatch")
      return { disposition: "accepted" }
    },
  }, registration)
  assert(bridge)
  const binding = JSON.parse(await readFile(registration, "utf8"))
  const watches = []
  try {
    for (const invalid of [null, [], 42, true, "chat-watch"]) await rejected_frame(binding, invalid)
    inspect_throws = true
    await rejected_frame(binding, { ...binding, operation: "chat-watch",
      provider_session_id: "ses_primary", transition_nonce: nonce, stream_id: default_stream })
    inspect_throws = false
    const watch = await open(binding, { operation: "chat-watch", stream_id: message_id(100) })
    watches.push(watch)
    assert.deepEqual(await watch.next(), { watching: true })
    bridge.changed("ses_other", { ids: ["wrong-session"], reset: false })
    bridge.changed("ses_primary", { ids: ["assistant-message"], reset: false })
    assert.deepEqual(await watch.next(), { ids: ["assistant-message"], reset: false },
      "the native push must belong to the exact watched conversation")

    // The connection's EOF owns release. Fill the bounded native socket table,
    // close one watch, and prove that its slot immediately admits a successor.
    for (let index = 1; index < 8; ++index) {
      const next = await open(binding, { operation: "chat-watch", stream_id: message_id(100 + index) })
      watches.push(next)
      assert.deepEqual(await next.next(), { watching: true })
    }
    await watches.shift().close()
    const successor = await open(binding, { operation: "chat-watch", stream_id: message_id(108) })
    watches.push(successor)
    assert.deepEqual(await successor.next(), { watching: true }, "EOF must release the observation slot")
    await Promise.all(watches.splice(0).map((value) => value.close()))
    const input_watch = await open(binding, { operation: "chat-watch" })
    watches.push(input_watch)
    assert.deepEqual(await input_watch.next(), { watching: true })

    const accepted_request = { operation: "chat-submit", message_id: message_id(1), text: "Human markdown **prompt**" }
    const accepted = await send(binding, accepted_request)
    assert.equal(accepted.disposition, "accepted")
    assert.deepEqual(await send(binding, accepted_request), accepted)
    assert.equal(calls.length, 1, "a repeated accepted message cannot dispatch twice")
    assert.equal(calls[0].kind, "chat", "human chat must use native user submission")
    assert.equal(calls[0].id, "ses_primary")
    assert.deepEqual(await send(binding, { ...accepted_request, text: "Different prompt" }), {
      disposition: "rejected", reason: "session_chat_message_conflict",
    }, "one native message identity cannot be reused for different text")
    assert.equal(calls.length, 1)
    input_available = false
    assert.deepEqual(await send(binding, accepted_request), accepted,
      "the original accepted receipt survives a later native readiness change")
    input_available = true

    const rejected = await send(binding, { operation: "chat-submit", message_id: message_id(2), text: "reject before dispatch" })
    assert.deepEqual(rejected, { disposition: "rejected", reason: "native_draft_present" })
    assert.equal(calls.length, 1, "rejection leaves the native input untouched")
    const uncertain_request = { operation: "chat-submit", message_id: message_id(3), text: "acceptance lost" }
    const uncertain = await send(binding, uncertain_request)
    assert.equal(uncertain.disposition, "uncertain")
    assert.deepEqual(await send(binding, uncertain_request), uncertain)
    assert.equal(calls.length, 2, "a lost acceptance must never trigger automatic replay")

    const notified = await send(binding, { operation: "notify", notification_id: message_id(1), instruction: "Read the mailbox" })
    assert.equal(notified.disposition, "accepted")
    assert.equal(calls.length, 3)
    assert.equal(calls[2].kind, "wake", "wake and human input have separate receipt identities")
    assert.notEqual(notified.receipt, accepted.receipt)
    assert.equal((await send(binding, { ...accepted_request, token: "0".repeat(64) })).error, "invalid_binding")
    assert.equal((await send(binding, { ...accepted_request, provider_session_id: "ses_absent" })).disposition, "unavailable")

    const revoked = await open(binding, { operation: "chat-watch" })
    watches.push(revoked)
    assert.deepEqual(await revoked.next(), { watching: true })
    const closed = once(revoked.socket, "close")
    bridge.revoke("ses_primary")
    await bounded(closed, "native correlation revocation")
    assert.equal((await send(binding, { ...accepted_request, message_id: message_id(4) })).disposition, "unavailable")
    assert.equal(calls.length, 3, "revoked native correlation cannot accept a new message")
  } finally {
    for (const watch of watches) watch.socket.destroy()
    await bounded(bridge.dispose(), "native bridge disposal")
  }
}

async function public_user_prompt_contract() {
  const prompts = []
  let fail_after_dispatch = false
  const registration = join(root, "user-prompt.json")
  const client = { session: {
    get: async ({ path }) => ({ data: { id: path.id } }),
    status: async () => ({ data: {} }),
    promptAsync: async (request) => {
      prompts.push(request)
      if (fail_after_dispatch) throw new Error("acceptance reply lost")
      return {}
    },
  } }
  const native = await create_session_wake(client, registration)
  assert(native)
  const binding = JSON.parse(await readFile(registration, "utf8"))
  let watch
  try {
    const event = (type, properties) => native.event({ type, properties })
    event("session.created", { info: { id: "ses_primary" } })
    native.chat_message({ sessionID: "ses_primary" }, { message: {
      id: "native-user", agent: "plan", model: { providerID: "test", modelID: "native", variant: "careful" },
    } })
    event("session.status", { sessionID: "ses_primary", status: { type: "idle" } })
    assert.equal((await send(binding, { operation: "inspect" })).reason, "provider_interrupted")

    watch = await open(binding, { operation: "chat-watch" })
    assert.deepEqual(await watch.next(), { watching: true })
    event("message.part.updated", { part: { sessionID: "ses_other", messageID: "other-message" } })
    event("message.part.updated", { part: { sessionID: "ses_primary", messageID: "native-assistant" } })
    assert.deepEqual(await watch.next(), { ids: ["native-assistant"], reset: false })
    event("session.updated", { info: { id: "ses_primary", revert: { messageID: "native-assistant" } } })
    assert.deepEqual(await watch.next(), { ids: [], reset: true })
    event("session.updated", { info: { id: "ses_primary" } })
    assert.deepEqual(await watch.next(), { ids: [], reset: true },
      "a complete native session snapshot clears revert when the field is omitted")

    const accepted = await send(binding, { operation: "chat-submit", message_id: message_id(10), text: "Please continue\n\n- detail" })
    assert.equal(accepted.disposition, "accepted", "explicit human input can continue an interrupted native turn")
    assert.equal(prompts.length, 1)
    assert.deepEqual(prompts[0].path, { id: "ses_primary" })
    assert.deepEqual(prompts[0].body, { agent: "plan", model: { providerID: "test", modelID: "native" },
      variant: "careful", parts: [{ type: "text", text: "Please continue\n\n- detail" }] })

    event("permission.asked", { sessionID: "ses_primary", id: "approval" })
    const rejected = await send(binding, { operation: "chat-submit", message_id: message_id(11), text: "Blocked prompt" })
    assert.equal(rejected.disposition, "rejected", "pending native approval must be rechecked at submission")
    assert.equal(prompts.length, 1)
    event("permission.replied", { sessionID: "ses_primary", requestID: "approval" })
    fail_after_dispatch = true
    const request = { operation: "chat-submit", message_id: message_id(12), text: "One uncertain prompt" }
    const uncertain = await send(binding, request)
    assert.equal(uncertain.disposition, "uncertain")
    assert.deepEqual(await send(binding, request), uncertain)
    assert.equal(prompts.length, 2, "the public native prompt is not replayed after lost acceptance")
    const closed = once(watch.socket, "close")
    event("session.deleted", { info: { id: "ses_primary" } })
    await bounded(closed, "native session deletion")
  } finally {
    watch?.socket.destroy()
    await bounded(native.dispose(), "native user-prompt disposal")
  }
}

async function native_tui_user_queue_contract() {
  const registration = join(root, "native-tui.json")
  const environment = Object.fromEntries(["OPENCODE_LOGONOMIC_EVENT_RELAY_ENABLED",
    "OPENCODE_LOGONOMIC_WAKE_REGISTRATION", "LOGONOMIC_PROVIDER_HELPERS_DIR"].map((name) => [name, process.env[name]]))
  process.env.OPENCODE_LOGONOMIC_EVENT_RELAY_ENABLED = "1"
  process.env.OPENCODE_LOGONOMIC_WAKE_REGISTRATION = JSON.stringify(registration)
  delete process.env.LOGONOMIC_PROVIDER_HELPERS_DIR
  const prompts = []
  const synthetic = []
  let route = { type: "session", sessionID: "ses_primary" }
  let listener
  let permissions = []
  let forms = []
  let fail_after_dispatch = false
  const sessions = new Map([["ses_primary", { id: "ses_primary", outcome: "interrupted" }],
    ["ses_other", { id: "ses_other" }]])
  let native
  let watch
  try {
    native = await create_tui_integration({
      ui: { router: { current: () => route } },
      data: {
        listen(callback) { listener = callback; return () => { listener = undefined } },
        session: {
          get: (id) => sessions.get(id), status: () => "running", family: (id) => [id],
          pending: { list: () => [{ id: "already-queued" }] },
          permission: { list: () => [] }, form: { list: () => [] },
        },
      },
      client: {
        session: {
          get: async ({ sessionID }) => sessions.get(sessionID), active: async () => ({ ses_primary: {} }),
          inbox: { list: async () => [{ id: "already-queued" }] }, form: { list: async () => forms },
          synthetic: async (request) => { synthetic.push(request); return { id: "synthetic", type: "synthetic", sessionID: request.sessionID } },
          prompt: async (request, options) => {
            prompts.push({ request, options })
            if (fail_after_dispatch) throw new Error("native queue acknowledgement lost")
            return { id: "native-inbox-user", type: "user", sessionID: request.sessionID }
          },
        },
        permission: { list: async () => permissions },
      },
    })
    assert(native)
    native.select()
    await Promise.resolve()
    const binding = JSON.parse(await readFile(registration, "utf8"))
    assert.equal((await send(binding, { operation: "inspect" })).reason, "provider_busy")
    watch = await open(binding, { operation: "chat-watch" })
    assert.deepEqual(await watch.next(), { watching: true })
    listener({ details: { type: "session.text.delta", data: { sessionID: "ses_primary", assistantMessageID: "ephemeral" } } })
    listener({ details: { type: "session.text.ended", data: { sessionID: "ses_other", assistantMessageID: "other" } } })
    listener({ details: { type: "session.text.ended", data: { sessionID: "ses_primary", assistantMessageID: "persisted-message" } } })
    assert.deepEqual(await watch.next(), { ids: ["persisted-message"], reset: false },
      "native persisted boundaries push only the watched conversation's records")

    const request = { operation: "chat-submit", message_id: message_id(20), text: "A queued human follow-up" }
    const accepted = await send(binding, request)
    assert.equal(accepted.disposition, "accepted", "human queue input must remain available during native execution")
    assert.deepEqual(prompts[0].request, { sessionID: "ses_primary", text: request.text, delivery: "queue", resume: true })
    assert(prompts[0].options.signal instanceof AbortSignal)
    assert.equal(synthetic.length, 0, "explicit human input cannot enter the synthetic wake operation")
    assert.deepEqual(await send(binding, request), accepted)
    assert.equal(prompts.length, 1)

    permissions = [{ id: "native-approval", sessionID: "ses_primary" }]
    assert.equal((await send(binding, { ...request, message_id: message_id(21) })).disposition, "rejected")
    assert.equal(prompts.length, 1, "native approvals are rechecked before queue mutation")
    permissions = []
    forms = [{ id: "native-question", sessionID: "ses_primary" }]
    assert.equal((await send(binding, { ...request, message_id: message_id(22) })).disposition, "rejected")
    assert.equal(prompts.length, 1)
    forms = []
    fail_after_dispatch = true
    const uncertain_request = { ...request, message_id: message_id(23) }
    const uncertain = await send(binding, uncertain_request)
    assert.equal(uncertain.disposition, "uncertain")
    assert.deepEqual(await send(binding, uncertain_request), uncertain)
    assert.equal(prompts.length, 2, "native queue acknowledgement loss cannot resend the user prompt")

    const closed = once(watch.socket, "close")
    route = { type: "session", sessionID: "ses_other" }
    native.select()
    await bounded(closed, "native TUI selection change")
    assert.equal((await send(binding, { ...request, message_id: message_id(24) })).disposition, "unavailable")
    assert.equal(prompts.length, 2, "a different selected native conversation cannot receive the old prompt")
  } finally {
    watch?.socket.destroy()
    await bounded(native?.dispose(), "native TUI disposal")
    assert.equal(listener, undefined, "native data listener belongs to the integration lifetime")
    for (const [name, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

function deferred() {
  let resolve
  const promise = new Promise((accept) => { resolve = accept })
  return { promise, resolve }
}

async function stream_receipt_lifetime_contract() {
  const registration = join(root, "stream-receipts.json")
  let human_calls = 0
  let wake_calls = 0
  let pending
  const bridge = await create_wake_bridge({
    inspect: () => ({ available: true }),
    chat_inspect: () => ({ available: true }),
    async notify(_id, _text, _signal, mark_submitted) {
      mark_submitted()
      ++wake_calls
      return { disposition: "accepted" }
    },
    async chat_submit(_id, text, signal, mark_submitted) {
      if (text === "close before dispatch") {
        pending.entered.resolve()
        await pending.release.promise
      }
      mark_submitted()
      ++human_calls
      if (text === "close after dispatch" || text === "uncertain after close") {
        pending.entered.resolve()
        await pending.release.promise
        assert.equal(signal.aborted, false, "closing observation cannot abort already-dispatched human input")
      }
      if (text === "uncertain after close") throw new Error("native acceptance response lost")
      return { disposition: "accepted" }
    },
  }, registration)
  assert(bridge)
  const binding = JSON.parse(await readFile(registration, "utf8"))
  let watch
  try {
    const stream = message_id(5000)
    watch = await open(binding, { operation: "chat-watch", stream_id: stream })
    assert.deepEqual(await watch.next(), { watching: true })
    let first
    for (let index = 0; index < 1024; ++index) {
      const response = await send(binding, { operation: "chat-submit", stream_id: stream,
        message_id: message_id(10000 + index), text: `Human prompt ${index}` })
      assert.equal(response.disposition, "accepted", "human receipts must not exhaust the mailbox table")
      if (!index) first = response
    }
    assert.equal(human_calls, 1024)
    assert.deepEqual(await send(binding, { operation: "chat-submit", stream_id: stream,
      message_id: message_id(12000), text: "At capacity" }), {
      disposition: "unavailable", reason: "session_chat_message_capacity",
    })
    assert.deepEqual(await send(binding, { operation: "chat-submit", stream_id: stream,
      message_id: message_id(10000), text: "Human prompt 0" }), first,
      "capacity cannot evict an admitted ID or contradict its receipt")
    const notice = { operation: "notify", notification_id: "mailbox-receipt", instruction: "Read the mailbox" }
    const wake = await send(binding, notice)
    assert.equal(wake.disposition, "accepted", "human traffic cannot consume mailbox receipt capacity")
    assert.equal(wake_calls, 1)
    await watch.close()
    const replacement = message_id(5001)
    watch = await open(binding, { operation: "chat-watch", stream_id: replacement })
    assert.deepEqual(await watch.next(), { watching: true })
    assert.equal((await send(binding, { operation: "chat-submit", stream_id: stream,
      message_id: message_id(10000), text: "Human prompt 0" })).disposition, "unavailable",
      "retired native stream cannot dispatch after its watch closes")
    assert.equal((await send(binding, { operation: "chat-submit", stream_id: replacement,
      message_id: message_id(12001), text: "New explicit prompt" })).disposition, "accepted",
      "a new watched stream has fresh bounded capacity in the same original native process")
    assert.equal(human_calls, 1025)
    assert.deepEqual(await send(binding, notice), wake)
    assert.equal(wake_calls, 1, "closing chat cannot retire mailbox receipts")
    await watch.close()
    for (let index = 0; index < 129; ++index) {
      watch = await open(binding, { operation: "chat-watch", stream_id: message_id(7000 + index) })
      assert.deepEqual(await watch.next(), { watching: true }, "closed native ledgers must release their bounded stream slots")
      await watch.close()
    }

    for (const [index, text, expected, increment] of [
      [0, "close before dispatch", "unavailable", 0],
      [1, "close after dispatch", "accepted", 1],
      [2, "uncertain after close", "uncertain", 1],
    ]) {
      const stream_id = message_id(6000 + index)
      watch = await open(binding, { operation: "chat-watch", stream_id })
      assert.deepEqual(await watch.next(), { watching: true })
      pending = { entered: deferred(), release: deferred() }
      const request = { operation: "chat-submit", stream_id, message_id: message_id(13000 + index), text }
      const before = human_calls
      const result = send(binding, request)
      await bounded(pending.entered.promise, "native input phase")
      await watch.close()
      pending.release.resolve()
      const outcome = await result
      assert.equal(outcome.disposition, expected, text)
      assert.equal(human_calls, before + increment, text)
      assert.equal((await send(binding, request)).disposition, "unavailable",
        "closed stream cannot replay a final or uncertain operation")
      assert.equal(human_calls, before + increment)
    }
  } finally {
    pending?.release.resolve()
    watch?.socket.destroy()
    await bounded(bridge.dispose(), "native receipt stream disposal")
  }
}

try {
  await bridge_contract()
  await public_user_prompt_contract()
  await native_tui_user_queue_contract()
  await stream_receipt_lifetime_contract()
} finally {
  await rm(root, { recursive: true, force: true })
}

import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtemp, open as open_file, readFile, rm, truncate, writeFile } from "node:fs/promises"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { mock } from "node:test"
import { pathToFileURL } from "node:url"

const { create_wake_bridge } = await import(pathToFileURL(resolve(process.argv[2] ?? "package/assets/logonomic_opencode_bridge.mjs")))
const { create_session_wake } = await import(pathToFileURL(resolve(process.argv[3] ?? "package/assets/logonomic_opencode_wake.mjs")))
const { create_tui_integration } = await import(pathToFileURL(resolve(process.argv[4] ?? "package/assets/logonomic_opencode_tui.mjs")))
const root = await mkdtemp(join(tmpdir(), "opencode-native-chat-"))
const id = number => number.toString(16).padStart(32, "0")
const nonce = "d".repeat(32)
const resource_limit = 64 * 1024 * 1024
const defer = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
async function bounded(promise, message) {
  let timer
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), 3000) })]) }
  finally { clearTimeout(timer) }
}
async function open(binding, operation, payload) {
  const socket = connect(binding.port, "127.0.0.1")
  const reader = createInterface({ input: socket, crlfDelay: Infinity }), lines = reader[Symbol.asyncIterator]()
  socket.on("error", () => {})
  await bounded(once(socket, "connect"), "native endpoint did not connect")
  socket.write(JSON.stringify({ ...binding, version: 2, provider_session_id: "ses_primary", transition_nonce: nonce, operation, payload }) + "\n")
  return {
    socket,
    async next() { const value = await bounded(lines.next(), "native event did not arrive"); assert.equal(value.done, false); return JSON.parse(value.value) },
    async close() { if (socket.closed) return; const closed = once(socket, "close"); socket.end(); await bounded(closed, "native view did not close"); reader.close() },
  }
}
async function send(binding, operation, payload) {
  const request = await open(binding, operation, payload)
  try { return await request.next() } finally { await request.close() }
}
function projection(connection) {
  const records = new Map(), requests = new Map(), resources = new Map()
  let state, sequence = 0
  return {
    records, requests, resources,
    get state() { return state },
    async until(condition) {
      for (let count = 0; count < 30; ++count) {
        const event = await connection.next()
        assert.equal(event.sequence, ++sequence, "provider event order is contiguous")
        assert.equal(event.unavailable, undefined)
        if (event.reset) { records.clear(); requests.clear(); resources.clear() }
        for (const resource of event.resources ?? []) resources.set(resource.id, resource)
        for (const change of event.changes) {
          if (change.kind === "upsert") records.set(change.record.id, change.record)
          if (change.kind === "append_text") { records.get(change.id).text += change.text; records.get(change.id).revision = change.revision }
          if (change.kind === "remove") records.delete(change.id)
          if (change.kind === "request_upsert") requests.set(change.request.id, change.request)
          if (change.kind === "request_remove") requests.delete(change.id)
        }
        if (event.state) state = event.state
        if (condition({ records, requests, resources, state, event })) return event
      }
      assert.fail("native condition did not settle within the finite event budget")
    },
  }
}

// A native update may arrive before the open receipt. Its full text belongs
// on the private stream, where the SDK can later page it for the host.
async function opening_frame_contract() {
  const registration = join(root, "opening.json")
  const text = "a".repeat(17 * 1024 * 1024)
  const rich = {
    open({ stream_id, conversation_id }, emit) {
      const record = { id: "block", message_id: "message", turn_id: "", role: "assistant", phase: "unknown",
        kind: "markdown", state: "in_progress", revision: 1, label: "", text, tool_call_id: "", data: {} }
      emit({ sequence: 1, reset: true, changes: [{ kind: "upsert", record, after_id: "" }] })
      return {
        result: { available: true, stream_id, conversation_id, title: "", features: [], input_available: true },
        view: { close() {} },
        start: () => emit({ sequence: 2, changes: [{ kind: "append_text", id: record.id, revision: 2, text: "!" }] }),
      }
    },
    dispose() {},
  }
  const bridge = await create_wake_bridge({ rich }, registration)
  let watch
  try {
    const binding = JSON.parse(await readFile(registration, "utf8"))
    watch = await open(binding, "chat-open", { stream_id: id(1), conversation_id: "ses_primary" })
    assert.equal((await watch.next()).result.conversation_id, "ses_primary")
    await projection(watch).until(({ records }) => records.get("block")?.text === text + "!")
  } finally { watch?.socket.destroy(); await bridge.dispose() }
}

async function legacy_contract() {
  let snapshots = 0, current_revert, fail_prompt = false, busy = false
  const prompts = [], decisions = []
  const native_rows = [{ info: { id: "msg_10", role: "assistant", parentID: "user_01", sessionID: "ses_primary", time: { created: 1 } },
    parts: [{ id: "part_1", type: "text", text: "Native **prefix**", sessionID: "ses_primary", messageID: "msg_10" },
      { id: "part_2", type: "reasoning", text: "A separate thought", sessionID: "ses_primary", messageID: "msg_10" },
      { id: "part_3", type: "step-finish", reason: "stop", sessionID: "ses_primary", messageID: "msg_10" }] }]
  const client = { session: {
    messages: async () => { ++snapshots; return { data: structuredClone(native_rows) } },
    get: async ({ path }) => ({ data: { id: path.id, ...(current_revert ? { revert: current_revert } : {}) } }),
    status: async () => ({ data: busy ? { ses_primary: { type: "busy" } } : {} }),
    promptAsync: async request => { prompts.push(request); if (fail_prompt) throw new Error("native ACK lost"); return {} },
  }, postSessionIdPermissionsPermissionId: async request => { decisions.push(request); return { data: true } } }
  const registration = join(root, "legacy.json"), native = await create_session_wake(client, registration)
  const event = (type, properties) => native.event({ type, properties })
  const binding = JSON.parse(await readFile(registration, "utf8"))
  let watch
  try {
    event("session.created", { info: { id: "ses_primary" } })
    native.chat_message({ sessionID: "ses_primary" }, { message: { id: "user_01", agent: "plan", model: { providerID: "source", modelID: "native", variant: "careful" } } })
    event("session.status", { sessionID: "ses_primary", status: { type: "idle" } })
    assert.equal((await send(binding, "chat-list", { limit: 32, cursor: "" })).result.candidates[0].id, "ses_primary")
    watch = await open(binding, "chat-open", { stream_id: id(1), conversation_id: "ses_primary" })
    assert.equal((await watch.next()).result.conversation_id, "ses_primary")
    const view = projection(watch)
    await view.until(({ records }) => records.size === 2)
    assert.equal(view.state.history_complete, true)
    assert.equal(view.state.history_coverage, "complete")
    assert.equal(view.state.features.find(item => item.id === "widgets").available, false,
      "the injected original SDK cannot advertise its newer sibling's Apps client")
    // Full Part.Updated establishes the prefix; subsequent native deltas need
    // no history fetch, export helper or SQLite projection.
    event("message.part.updated", { part: { ...native_rows[0].parts[0], time: { start: 1 } } })
    event("message.part.delta", { sessionID: "ses_primary", messageID: "msg_10", partID: "part_1", field: "text", delta: " Δ" })
    await view.until(({ records }) => [...records.values()].some(item => item.text === "Native **prefix** Δ"))
    assert.equal(snapshots, 1)
    const approval = { id: "perm_original", sessionID: "ses_primary", title: "Read", type: "read", metadata: {}, time: { created: 1 } }
    event("permission.updated", approval)
    await view.until(({ requests }) => requests.size === 1)
    const pending = [...view.requests.values()][0]
    const response = { stream_id: id(1), operation_id: id(2), request_id: pending.id, revision: pending.revision, kind: "answer", response: { decision: "once" } }
    assert.equal((await send(binding, "chat-respond", response)).result.disposition, "accepted")
    assert.deepEqual(decisions[0].path, { id: "ses_primary", permissionID: approval.id })
    assert.deepEqual(decisions[0].body, { response: "once" })
    assert.equal((await send(binding, "chat-respond", response)).result.disposition, "accepted")
    assert.equal(decisions.length, 1)
    event("permission.replied", { sessionID: "ses_primary", permissionID: approval.id, response: "once" })
    await view.until(({ requests }) => requests.size === 0)
    event("permission.updated", approval)
    await view.until(({ requests }) => requests.size === 1)
    assert([...view.requests.values()][0].revision > pending.revision)
    assert.equal((await send(binding, "chat-respond", { ...response, operation_id: id(3) })).result.disposition, "rejected")
    event("permission.replied", { sessionID: "ses_primary", permissionID: approval.id, response: "once" })
    await view.until(({ requests }) => requests.size === 0)
    const input = { stream_id: id(1), operation_id: id(4), inputs: [{ kind: "text", text: "Keep **typed** input" }] }
    assert.equal((await send(binding, "chat-submit", input)).result.disposition, "accepted")
    assert.deepEqual(prompts[0].body, { agent: "plan", model: { providerID: "source", modelID: "native" }, variant: "careful", parts: [{ type: "text", text: input.inputs[0].text }] })
    // OpenCode confirms a message before it reports the turn.
    const works = ({ state }) => !state.input_available && state.input_reason === "native_turn_busy"
    const waits = ({ state }) => state.input_available && !state.input_reason
    await view.until(works)
    const between = (await send(binding, "chat-submit", { ...input, operation_id: id(8) })).result
    assert.equal(between.disposition, "rejected")
    assert.equal(between.reason, "native_turn_busy")
    event("session.status", { sessionID: "ses_primary", status: { type: "busy" } })
    event("session.status", { sessionID: "ses_primary", status: { type: "idle" } })
    await view.until(waits)
    const long_text = "x".repeat(20 * 1024 * 1024) + " Δ"
    assert.equal((await send(binding, "chat-submit", { ...input, operation_id: id(9),
      inputs: [{ kind: "text", text: long_text }] })).result.disposition, "accepted")
    const submitted = prompts.pop().body.parts[0]
    assert(submitted.text === long_text, "a long message reaches OpenCode whole")
    await view.until(works)
    const echo = { info: { id: "msg_long", role: "user", sessionID: "ses_primary", time: { created: 2 } },
      parts: [{ ...submitted, id: "part_long", messageID: "msg_long", sessionID: "ses_primary" }] }
    native_rows.push(echo)
    event("message.updated", { info: echo.info })
    event("message.part.updated", { part: echo.parts[0] })
    const echoed = ({ records }) => [...records.values()].some(item =>
      item.message_id === echo.info.id && item.role === "user" && item.text === long_text)
    await view.until(echoed)
    event("session.status", { sessionID: "ses_primary", status: { type: "idle" } })
    await view.until(waits)
    const reopened = await open(binding, "chat-open", { stream_id: id(10), conversation_id: "ses_primary" })
    try {
      assert.equal((await reopened.next()).result.conversation_id, "ses_primary")
      const again = projection(reopened)
      await again.until(echoed)
      assert.equal(again.records.size, 3, "the earlier answer and the person's message are still there")
    } finally { await reopened.close() }
    native_rows.pop()
    event("message.removed", { sessionID: "ses_primary", messageID: echo.info.id })
    await view.until(({ records }) => records.size === 2)
    event("message.updated", { info: { ...native_rows[0].info, error: { name: "APIError", data: { statusCode: 401 } } } })
    const noted = { ...input, operation_id: id(7), note: "Order 3 was confirmed." }
    assert.equal((await send(binding, "chat-submit", noted)).result.disposition, "accepted",
      "a person can sign in again in the terminal after a refused key")
    assert.deepEqual(prompts.pop().body.parts, [{ type: "text", text: noted.note, synthetic: true },
      { type: "text", text: input.inputs[0].text }], "the model can tell the host's note from the person's text")
    await view.until(works)
    event("message.updated", { info: { id: "msg_11", role: "user", sessionID: "ses_primary", time: { created: 2 } } })
    event("message.part.updated", { part: { id: "part_4", type: "text", text: noted.note, synthetic: true,
      sessionID: "ses_primary", messageID: "msg_11" } })
    event("message.part.updated", { part: { id: "part_5", type: "text", text: "And the next one?",
      sessionID: "ses_primary", messageID: "msg_11" } })
    await view.until(({ records }) => records.size === 3)
    assert(![...view.records.values()].some(item => item.text === noted.note), "a note is no message of the person")
    event("session.error", { sessionID: "ses_primary", error: { name: "UnknownError", data: { message: "Model not found" } } })
    await view.until(waits)
    event("message.removed", { sessionID: "ses_primary", messageID: "msg_11" })
    await view.until(({ records }) => records.size === 2)
    busy = true
    const early = (await send(binding, "chat-submit", { ...input, operation_id: id(6) })).result
    assert.equal(early.disposition, "rejected")
    assert.equal(early.reason, "native_turn_busy")
    event("session.status", { sessionID: "ses_primary", status: { type: "busy" } })
    await view.until(works)
    busy = false
    event("session.status", { sessionID: "ses_primary", status: { type: "idle" } })
    await view.until(waits)
    fail_prompt = true
    const lost = { ...input, operation_id: id(5) }
    assert.equal((await send(binding, "chat-submit", lost)).result.disposition, "uncertain")
    assert.equal((await send(binding, "chat-submit", lost)).result.disposition, "uncertain")
    assert.equal(prompts.length, 2, "ACK loss cannot replay native input")
    await view.until(works)
    await view.until(waits)
    current_revert = { messageID: "msg_10", partID: "part_2" }
    event("session.updated", { info: { id: "ses_primary", revert: current_revert } })
    await view.until(({ records, event }) => event.reset && records.size === 1)
    current_revert = undefined
    event("session.updated", { info: { id: "ses_primary" } })
    await view.until(({ records, event }) => event.reset && records.size === 2)
    assert.equal(snapshots, 2, "only opening a view reads native history, including across revert and clear")
    event("message.part.delta", { sessionID: "ses_primary", messageID: "msg_10", partID: "part_2", field: "text", delta: "unsafe overlap" })
    event("message.part.updated", { part: { ...native_rows[0].parts[1], text: "The complete thought" } })
    await view.until(({ records }) => {
      const texts = [...records.values()].map(({ text }) => text)
      assert(!texts.some(text => text.includes("unsafe overlap")), "a piece whose beginning is unknown is not appended to what was read")
      return texts.includes("The complete thought")
    })
  } finally { watch?.socket.destroy(); await native.dispose() }
}

// What happens in OpenCode while nobody looks at the chat is no reason to refuse
// it later. OpenCode stores the text of a part when the part is complete, so
// what has been written of it before can only come from its events.
async function long_running_contract() {
  const rows = [], acquisition = { ready: undefined }
  const client = { session: {
    messages: async () => { await acquisition.ready; return { data: structuredClone(rows) } },
    get: async ({ path }) => ({ data: { id: path.id } }),
    status: async () => ({ data: { ses_primary: { type: "busy" } } }),
    promptAsync: async () => ({}),
  } }
  const registration = join(root, "long_running.json"), native = await create_session_wake(client, registration)
  const event = (type, properties) => native.event({ type, properties })
  const binding = JSON.parse(await readFile(registration, "utf8"))
  const watches = []
  const look = async number => {
    const watch = await open(binding, "chat-open", { stream_id: id(number), conversation_id: "ses_primary" })
    watches.push(watch)
    assert.equal((await watch.next()).result.conversation_id, "ses_primary")
    return projection(watch)
  }
  const texts = view => [...view.records.values()].map(({ text }) => text)
  const message = (info, part) => {
    const parts = part ? [{ ...part, messageID: info.id, sessionID: info.sessionID }] : []
    event("message.updated", { info })
    for (const value of parts) event("message.part.updated", { part: value })
    return { info, parts }
  }
  const write = (partID, delta) => event("message.part.delta",
    { sessionID: "ses_primary", messageID: "msg_9000", partID, field: "text", delta })
  try {
    event("session.created", { info: { id: "ses_primary" } })
    // Ten long tool results, 10 MiB, in an earlier part of the conversation ...
    for (let number = 0; number < 10; ++number) message(
      { id: `msg_${1000 + number}`, role: "assistant", sessionID: "ses_primary", time: { created: number, completed: number } },
      { id: `part_${number}`, type: "tool", tool: "read", callID: `call_${number}`,
        state: { status: "completed", input: {}, output: "x".repeat(1024 * 1024) } })
    // ... and 200 tasks that OpenCode has given to agents of its own.
    for (let number = 0; number < 200; ++number) {
      event("session.created", { info: { id: `ses_task_${number}`, parentID: "ses_primary" } })
      message({ id: `msg_task_${number}`, role: "user", sessionID: `ses_task_${number}`, time: { created: number } })
    }

    rows.push(message({ id: "msg_9000", role: "assistant", sessionID: "ses_primary", time: { created: 9000 } },
      { id: "part_text", type: "text", text: "", time: { start: 1 } }))
    write("part_text", "Written before ")
    assert.equal((await send(binding, "chat-list", { limit: 32, cursor: "" })).result.candidates?.[0].id, "ses_primary")

    let deliver
    acquisition.ready = new Promise(resolve => { deliver = resolve })
    const first = look(1)
    await new Promise(resolve => setTimeout(resolve, 50))
    write("part_text", "and while ")
    deliver()
    const view = await first
    await view.until(() => texts(view).includes("Written before and while "))
    write("part_text", "it is open.")
    await view.until(() => texts(view).includes("Written before and while it is open."))

    // A second view has the same, and each of them takes a piece only once.
    const second = await look(2)
    await second.until(() => texts(second).includes("Written before and while it is open."))
    write("part_text", " End")
    for (const each of [view, second]) await each.until(() => texts(each).includes("Written before and while it is open. End"))

    const text = { ...rows[0].parts[0], text: "The complete text.", time: { start: 1, end: 2 } }
    event("message.part.updated", { part: text })
    await view.until(() => texts(view).includes("The complete text."))
    event("message.part.removed", { sessionID: "ses_primary", messageID: "msg_9000", partID: "part_text" })
    await view.until(({ records }) => records.size === 0)
  } finally { for (const watch of watches) watch.socket.destroy(); await native.dispose() }
}

// Screenshots are attachments. They do not count as text of the conversation,
// and there can be many of them.
async function pictures_contract() {
  const picture = (number, size) => { const value = Buffer.alloc(size); value.writeUInt32BE(number); return `data:image/png;base64,${value.toString("base64")}` }
  const message = (number, parts) => ({ info: { id: `msg_${1000 + number}`, role: "assistant", sessionID: "ses_primary",
    time: { created: number, completed: number } }, parts: parts.map((part, index) => ({ id: `part_${number}_${index}`,
    sessionID: "ses_primary", messageID: `msg_${1000 + number}`, ...part })) })
  const screenshot = (number, size) => message(number, [{ type: "tool", tool: "screenshot", callID: `call_${number}`,
    state: { status: "completed", input: {}, output: "Taken", attachments: [
      { type: "file", mime: "image/png", filename: "screen.png", url: picture(number, size) }] } }])
  const rows = Array.from({ length: 12 }, (_, number) => screenshot(number, 1024 * 1024))
  const client = { session: {
    messages: async () => ({ data: structuredClone(rows) }),
    get: async ({ path }) => ({ data: { id: path.id } }),
    status: async () => ({ data: {} }),
    promptAsync: async () => ({}),
  } }
  const registration = join(root, "pictures.json"), native = await create_session_wake(client, registration)
  const binding = JSON.parse(await readFile(registration, "utf8"))
  let watch
  try {
    native.event({ type: "session.created", properties: { info: { id: "ses_primary" } } })
    watch = await open(binding, "chat-open", { stream_id: id(1), conversation_id: "ses_primary" })
    assert.equal((await watch.next()).result.conversation_id, "ses_primary", "12 MiB of pictures are no 12 MiB of text")
    const view = projection(watch)
    const pictures = () => [...view.records.values()].filter(({ kind }) => kind === "image")
    await view.until(() => pictures().length === 12)
    assert(pictures().every(({ resource }) => resource.byte_length === 1024 * 1024))
    const results = [...view.records.values()].filter(({ kind }) => kind === "tool_result")
    assert(results.every(({ data, data_resource }) => !data_resource && data.attachments[0].filename === "screen.png"),
      "a picture is not held a second time in the result that it belongs to")

    const many = message(12, Array.from({ length: 300 }, (_, number) =>
      ({ type: "file", mime: "image/png", filename: "photo.png", url: picture(100 + number, 1024) })))
    native.event({ type: "message.updated", properties: { info: many.info } })
    for (const part of many.parts) native.event({ type: "message.part.updated", properties: { part } })
    while (pictures().length < 312) {
      const event = await watch.next()
      assert.equal(event.unavailable, undefined, "the number of pictures ended the view")
      for (const change of event.changes) view.records.set(change.record.id, change.record)
    }
  } finally { watch?.socket.destroy(); await native.dispose() }
}

const providers = [
  { id: "opencode", options: { apiKey: "public" }, models: { free: {} } },
  { id: "local", options: {}, models: { scripted: {}, careful: { variants: { high: {} } } } },
]

const session_file = join(root, "session")
const directory    = join(root, "work")

async function confined_program(config, { recent = [], variants = {}, offered = providers, continues = false, stored = true,
    stored_in = directory, moves = true, messages = [] } = {}) {
  const created = [], prompts = [], aborts = [], answers = { status: undefined, messages }
  const client = { _client: { post: async ({ url, body }) => {
    assert.deepEqual([url, body.sessionID], ["/experimental/control-plane/move-session", "ses_confined"])
    if (moves) stored_in = body.destination.directory
    return {}
  } }, session: {
    create: async ({ body }) => { created.push(body); return { data: { id: "ses_confined", title: body.title } } },
    messages: async ({ query }) => ({ data: structuredClone(answers.messages.slice(-query.limit)) }),
    get: async ({ path }) => {
      if (!stored) throw { name: "NotFoundError", data: { message: "Session not found" } }
      return { data: { id: path.id, directory: stored_in } }
    },
    status: async () => {
      answers.checking?.resolve()
      await answers.status
      return { data: answers.busy ? { ses_confined: { type: "busy" } } : {} }
    },
    promptAsync: async request => { prompts.push(request); return {} },
    abort: async ({ path }) => { aborts.push(path.id); await answers.abort; return { data: true } },
  }, config: {
    get: async () => ({ data: { agent: { assistant: {} }, ...config } }),
    providers: async () => ({ data: { providers: offered, default: { opencode: "free", local: "scripted" } } }),
  } }
  const registration = join(root, "confined.json")
  const native = await create_session_wake(client, registration,
    { agent: "assistant", recent, variants, file: session_file, continues }, directory)
  return { native, created, prompts, aborts, answers, binding: JSON.parse(await readFile(registration, "utf8")) }
}

async function retained_window_contract() {
  const sessionID = "ses_confined"
  const info  = { id: "msg_1", role: "user", sessionID, time: { created: 1 } }
  const parts = Array.from({ length: 16385 }, (_, number) =>
    ({ id: `part_${number}`, messageID: info.id, sessionID, type: "text", text: String(number) }))
  const { native, binding } = await confined_program({ model: "local/scripted" }, { messages: [{ info, parts }] })
  let watch
  try {
    await send(binding, "chat-list", { limit: 32, cursor: "" })
    native.event({ type: "session.created", properties: { info: { id: sessionID } } })
    for (let number = 0; number < 129; ++number) {
      native.event({ type: "permission.asked", properties: { id: `perm_${number}`, sessionID, title: "Read" } })
    }
    watch = await open(binding, "chat-open", { stream_id: id(1), conversation_id: sessionID })
    assert.equal((await watch.next()).result.conversation_id, sessionID)
    const view = projection(watch)
    await view.until(({ state }) => state.history_complete)
    assert.equal(view.records.size, parts.length)
    assert.equal(view.requests.size, 129)
  } finally { watch?.socket.destroy(); await native.dispose() }
}

// The session-chat resource limit applies to a single file. Native history can
// contain that file, further attachments and repeated uses of the same bytes.
async function attachment_contract() {
  const { native, prompts, answers, binding } = await confined_program({ model: "local/scripted" })
  const sessionID = "ses_confined"
  const path = join(root, "capture.png")
  let watch
  const look = async number => {
    watch = await open(binding, "chat-open", { stream_id: id(number), conversation_id: sessionID })
    assert.equal((await watch.next()).result.conversation_id, sessionID)
    const view = projection(watch)
    await view.until(({ state }) => state.input_available)
    return view
  }
  const read = async (number, reference, offset, max_bytes = 32768) => {
    const { result } = await send(binding, "chat-resource", { stream_id: id(number), resource_id: reference.id,
      version: reference.version, offset, max_bytes })
    if (result.available) {
      assert.deepEqual(result.resource, reference)
      assert.equal(result.offset, offset)
    }
    return result
  }
  try {
    await send(binding, "chat-list", { limit: 32, cursor: "" })
    native.event({ type: "session.created", properties: { info: { id: sessionID } } })
    const view = await look(1)
    const send_picture = async number => {
      const inputs = [{ kind: "image", path, mime_type: "image/png" }]
      const { result } = await send(binding, "chat-submit", { stream_id: id(1), operation_id: id(number), inputs })
      assert.equal(result.disposition, "accepted")
      const info = { id: `msg_${number}`, role: "user", sessionID, time: { created: number } }
      const part = { ...prompts.pop().body.parts[0], id: `part_${number}`, messageID: info.id, sessionID }
      answers.messages.push({ info, parts: [part] })
      native.event({ type: "message.updated", properties: { info } })
      native.event({ type: "message.part.updated", properties: { part } })
      native.event({ type: "session.status", properties: { sessionID, status: { type: "idle" } } })
      await view.until(({ records, state }) => records.size === number && state.input_available)
      return [...view.records.values()].at(-1).resource
    }
    await writeFile(path, Buffer.from([1, 2, 3]))
    const small = await send_picture(1)
    assert.deepEqual(await send_picture(2), small)
    assert.equal(view.resources.size, 1)
    await truncate(path, resource_limit)
    const large = await send_picture(3)
    assert.equal(large.byte_length, resource_limit)
    assert.equal(view.resources.size, 2)
    assert.equal((await read(1, small, 0)).bytes_base64, "AQID", "the first resource remains readable")
    const first = await read(1, large, 0)
    assert.equal(first.eof, false)
    const chunk = Buffer.from(first.bytes_base64, "base64")
    assert.equal(chunk.length, 32768)
    assert.deepEqual(chunk.subarray(0, 3), Buffer.from([1, 2, 3]))
    assert.equal((await read(1, large, 0, 32769)).available, false)
    await watch.close()
    const again = await look(2)
    const pictures = [...again.records.values()].map(item => item.resource)
    assert.deepEqual(pictures.map(item => item.byte_length), [3, 3, resource_limit])
    assert.equal((await read(2, pictures[0], 0)).bytes_base64, "AQID")
    const last = await read(2, pictures[2], resource_limit - 1)
    assert.equal(last.eof, true)
    assert.equal(last.bytes_base64, "AA==")

    // A native answer can also supply files that no host submitted.
    const info = { id: "msg_4", role: "assistant", sessionID, time: { created: 4, completed: 5 } }
    const part = { id: "part_4", messageID: info.id, sessionID, type: "file", mime: "image/png",
      url: `data:image/png;base64,${Buffer.alloc(resource_limit + 1).toString("base64")}` }
    native.event({ type: "message.updated", properties: { info } })
    native.event({ type: "message.part.updated", properties: { part } })
    await again.until(({ records }) => records.size === 4)
    assert.equal([...again.records.values()].at(-1).data.unavailable_reason, "native_chat_resource_capacity")
    assert.equal((await read(2, pictures[0], 0)).bytes_base64, "AQID")
  } finally { watch?.socket.destroy(); await native.dispose() }
}

// The oracle is what OpenCode 1.18.33 takes in its terminal, in
// packages/tui/src/context/local.tsx, except that nobody gets a model of its
// maker unasked.
async function confined_model() {
  const model = (providerID, modelID) => ({ providerID, modelID })
  const careful = model("local", "careful"), used = { "local/careful": "high", "local/scripted": "default" }
  for (const [name, config, program, expected] of [
    ["the configured one", { model: "local/scripted" }, { recent: [careful] }, { model: model("local", "scripted") }],
    ["the agent's own", { model: "local/scripted", agent: { assistant: { model: "local/careful" } } }, {}, { model: careful }],
    ["one that the provider may know", { model: "local/team/small" }, {}, { model: model("local", "team/small") }],
    ["a configured one without a sign-in", { model: "hosted/large" }, { recent: [careful] }, undefined],
    ["the last one that is offered", {}, { recent: [model("gone", "gone"), model("local", "gone"), careful], variants: used },
      { model: careful, variant: "high" }],
    ["no variant that is not offered", {}, { recent: [model("local", "scripted")], variants: used }, { model: model("local", "scripted") }],
    ["one of the maker that was used last", {}, { recent: [model("opencode", "free")] }, { model: model("opencode", "free") }],
    ["the default of a provider with a sign-in", {}, {}, { model: model("local", "scripted") }],
    ["none when nothing is set up", {}, { offered: providers.slice(0, 1) }, undefined],
  ]) {
    const { native, created, prompts, binding } = await confined_program(config, program)
    let watch
    try {
      const { result } = await send(binding, "chat-list", { limit: 32, cursor: "" })
      assert.equal(result.reason ?? "", expected ? "" : "sign_in_required", name)
      assert.equal(created.length, expected ? 1 : 0, name)
      if (!expected) continue
      watch = await open(binding, "chat-open", { stream_id: id(1), conversation_id: "ses_confined" })
      await watch.next()
      await send(binding, "chat-submit", { stream_id: id(1), operation_id: id(2), inputs: [{ kind: "text", text: "First" }] })
      assert.deepEqual(prompts[0].body, { agent: "assistant", ...expected, parts: [{ type: "text", text: "First" }] }, name)
    } finally { watch?.socket.destroy(); await native.dispose() }
  }
}

// A program that nobody types into has its conversation before the first message.
async function confined_contract() {
  const { native, created, prompts, answers, binding } = await confined_program({ model: "local/scripted" })
  let watch
  try {
    const list = () => send(binding, "chat-list", { limit: 32, cursor: "" })
    const listed = await Promise.all([list(), list()])
    assert.deepEqual(listed.map(({ result }) => result.candidates[0].id), ["ses_confined", "ses_confined"])
    assert.equal(created.length, 1, "repeated requests create one conversation")
    native.event({ type: "session.created", properties: { info: { id: "ses_confined" } } })
    watch = await open(binding, "chat-open", { stream_id: id(1), conversation_id: "ses_confined" })
    assert.equal((await watch.next()).result.conversation_id, "ses_confined")
    const status = type => native.event({ type: "session.status", properties: { sessionID: "ses_confined", status: { type } } })
    const input = { stream_id: id(1), operation_id: id(2), inputs: [{ kind: "text", text: "First" }] }
    assert.equal((await send(binding, "chat-submit", input)).result.disposition, "accepted")
    status("busy")
    status("idle")

    const view = projection(watch)
    const answer = error => native.event({ type: "message.updated", properties: { info: {
      id: "msg_1", role: "assistant", sessionID: "ses_confined", time: { created: 1, completed: 1 }, error } } })
    const api_key_invalid = JSON.stringify({ error: { status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } })
    const refusals = [{ name: "APIError", data: { statusCode: 401 } }, { name: "ProviderAuthError", data: { providerID: "local" } },
      { name: "APIError", data: { statusCode: 400, responseBody: api_key_invalid } },
      { name: "UnknownError", data: { message: "Token refresh failed: 401" } }]
    for (const [index, refusal] of refusals.entries()) {
      answer(refusal)
      await view.until(({ state }) => !state.input_available && state.input_reason === "sign_in_required")
      const next = await send(binding, "chat-submit", { ...input, operation_id: id(10 + index) })
      assert.equal(next.result.reason, "sign_in_required")
      answer()
      await view.until(({ state }) => state.input_available)
    }
    answer({ name: "APIError", data: { statusCode: 403, responseBody: "The message was flagged." } })
    assert.equal((await send(binding, "chat-submit", { ...input, operation_id: id(3) })).result.disposition, "accepted",
      "an objection to one message is no refused key")
    status("busy")
    status("idle")
    assert.equal(prompts.length, 2)

    const last = () => [...view.records.values()].at(-1)
    const notice = async text => {
      if (last()?.text !== text) await view.until(() => last()?.text === text)
      const { role, kind, state, data } = last()
      assert.deepEqual({ role, kind, state, data }, { role: "system", kind: "text", state: "failed", data: {} })
      assert.equal(view.state.input_available, true)
    }
    await notice("The message was flagged.")
    for (const [error, text] of [
      [{ name: "APIError", data: { statusCode: 404, message: "Not Found", metadata: { url: "https://models.example/v1?key=secret" },
        responseBody: JSON.stringify({ error: { message: "The model `small` does not exist." } }) } }, "The model `small` does not exist."],
      [{ name: "APIError", data: { statusCode: 502, message: "Bad Gateway", responseBody: "<html></html>" } }, "Bad Gateway"],
      [{ name: "MessageOutputLengthError", data: {} }, "MessageOutputLengthError"],
    ]) {
      answer(error)
      await notice(text)
    }
    answer({ name: "MessageAbortedError", data: { message: "Aborted" } })
    await view.until(({ records }) => records.size === 0)

    const session_error = message => native.event({ type: "session.error", properties: { sessionID: "ses_confined", error: { name: "UnknownError", data: { message } } } })
    session_error("OpenCode shortens the conversation and goes on.")
    native.event({ type: "message.updated", properties: { info: { id: "msg_2", role: "user", sessionID: "ses_confined", time: { created: 2 } } } })
    session_error("Model not found: local/small.")
    session_error("Error: Model not found\n    at prompt.ts:1")
    await notice("Model not found: local/small.")
    assert.equal(view.records.size, 1)

    // OpenCode says that it is idle before it says how the answer failed.
    const failure = { name: "APIError", data: { statusCode: 404, message: "No such model." } }
    const failed = rest => native.event({ type: "message.updated", properties: { info: {
      id: "msg_3", role: "assistant", sessionID: "ses_confined", time: { created: 3 }, ...rest } } })
    status("busy")
    failed({})
    await view.until(({ state }) => !state.input_available && state.input_reason === "native_turn_busy")
    native.event({ type: "session.error", properties: { sessionID: "ses_confined", error: failure } })
    status("idle")
    setTimeout(() => failed({ time: { created: 3, completed: 4 }, error: failure }), 100)
    await view.until(({ state }) => state.input_available)
    assert.equal(last().text, "No such model.", "a message that waits for the end of an answer learns first that it has failed")

    // OpenCode 1.18.33 leaves an answer as it is that failed before the model
    // was asked for it, and reports the error right after it is idle.
    const unfinished = async (message, created) => {
      status("busy")
      native.event({ type: "message.updated", properties: { info: {
        id: message, role: "assistant", sessionID: "ses_confined", time: { created } } } })
      await view.until(({ state }) => !state.input_available && state.input_reason === "native_turn_busy")
      status("idle")
    }
    let answer_status
    answers.status = new Promise(resolve => { answer_status = resolve })
    await unfinished("msg_4", 5)
    setTimeout(() => session_error("Error: The instructions are missing.\n    at prompt.ts:1"), 100)
    await view.until(({ state }) => state.input_available)
    assert.equal(last().text, "Error: The instructions are missing.", "a message that waits learns first that the answer has failed")
    answer_status()

    // Without a report the next message can go.
    await unfinished("msg_5", 6)
    await view.until(({ state }) => state.input_available)

    // An answer that was left like that does not hold up what comes after it.
    assert.equal((await send(binding, "chat-submit", { ...input, operation_id: id(4) })).result.disposition, "accepted")
    await view.until(({ state }) => !state.input_available && state.input_reason === "native_turn_busy")
    session_error("Agent not found.")
    await notice("Agent not found.")

    // OpenCode does not store why a message has no answer.
    watch.socket.destroy()
    answers.messages = [{ info: { id: "msg_2", role: "user", sessionID: "ses_confined", time: { created: 2 } }, parts: [] }]
    watch = await open(binding, "chat-open", { stream_id: id(2), conversation_id: "ses_confined" })
    await watch.next()
    const again = projection(watch)
    await again.until(({ records }) => [...records.values()].some(({ text }) => text === "Model not found: local/small."))
  } finally { watch?.socket.destroy(); await native.dispose() }
}

// session-chat@2 requires native_turn_busy when a submission crosses the
// beginning of a turn so that the host can keep the message for later.
async function concurrent_views_contract() {
  const sessionID = "ses_confined"
  const path = join(root, "delayed.png")
  const file = await open_file(path, "w")
  const handles = Object.getPrototypeOf(file)
  try { await file.writeFile(Buffer.from([1, 2, 3])) } finally { await file.close() }
  const { native, prompts, aborts, answers, binding } = await confined_program({ model: "local/scripted" })
  const watches = [], views = []
  let operation = 0
  const submit = (stream, input) => send(binding, "chat-submit",
    { stream_id: id(stream), operation_id: id(++operation), inputs: [input] })
  const picture = { kind: "image", path, mime_type: "image/png" }
  const status = type => native.event({ type: "session.status", properties: { sessionID, status: { type } } })
  const delayed_picture = async (stream, during, lookup = false) => {
    const entered = defer(), release = defer()
    let held
    if (lookup) {
      answers.checking = entered
      answers.status = release.promise
    } else {
      const read_file = handles.readFile
      held = mock.method(handles, "readFile", async function (...args) {
        entered.resolve()
        await release.promise
        return read_file.apply(this, args)
      })
    }
    const delayed = submit(stream, picture)
    try {
      await bounded(entered.promise, "the view did not reach the pending submission")
      answers.checking = answers.status = undefined
      await during()
    } finally { held?.mock.restore(); release.resolve() }
    return (await delayed).result
  }
  try {
    await send(binding, "chat-list", { limit: 32, cursor: "" })
    native.event({ type: "session.created", properties: { info: { id: sessionID } } })
    for (const stream of [1, 2]) {
      const watch = await open(binding, "chat-open", { stream_id: id(stream), conversation_id: sessionID })
      watches.push(watch)
      assert.equal((await watch.next()).result.conversation_id, sessionID)
      const view = projection(watch)
      await view.until(({ state }) => state.input_available)
      views.push(view)
    }

    const wrong_refusals = {}
    const check_busy = (phase, { disposition, reason }) => {
      if (disposition !== "rejected" || reason !== "native_turn_busy") wrong_refusals[phase] = [disposition, reason]
    }
    for (const phase of ["interrupt", "pending", "message", "status", "both", "lookup"]) {
      const interrupt = phase === "interrupt"
      const reported = ["status", "both", "lookup"].includes(phase)
      const result = await delayed_picture(1, async () => {
        assert.equal((await submit(2, { kind: "text", text: "Check the order" })).result.disposition, "accepted")
        if (interrupt) assert.equal((await send(binding, "chat-interrupt",
          { stream_id: id(2), operation_id: id(++operation) })).result.disposition, "accepted")
        assert.equal(prompts.length, 1)
        assert.equal(prompts[0].body.parts[0].text, "Check the order")
        assert.deepEqual(aborts, [])
        // OpenCode can report the message and then the turn before the
        // first view has finished checking its target or reading the file.
        if (phase === "message" || phase === "both")
          native.chat_message({ sessionID }, { message: { id: `msg_${operation}`, ...prompts[0].body } })
        if (reported) status("busy")
      }, phase === "lookup")
      assert.equal(prompts.length, 1, "the first view sent a stale prompt while the other view owned the turn")
      check_busy(phase, result)
      for (const view of views) await view.until(({ state }) => state.input_reason === "native_turn_busy")
      if (!reported) status("busy")
      native.before_model({ sessionID, agent: "host" })
      assert.deepEqual(aborts, interrupt ? [sessionID] : [])
      status("idle")
      for (const view of views) await view.until(({ state }) => state.input_available)
      prompts.length = aborts.length = 0
    }

    // A whole answer can fit inside either wait. The host needs to know
    // that a turn started even when it also learns that the answer failed.
    for (const wait of ["lookup", "read"]) {
      const lookup = wait === "lookup"
      const invalid = { disposition: lookup ? "rejected" : "unavailable", reason: "native_state_changed" }
      for (const outcome of ["status", "completed", "ending", "finishing", "failed", "late_error",
        "message_error", "aborted", "permission"]) {
        const turn = `msg_${id(operation)}`, answer = turn + "_answer"
        const report = defer()
        const aborted = outcome === "aborted"
        const error = aborted ? { name: "MessageAbortedError", data: { message: "Aborted" } }
          : { name: "UnknownError", data: { message: "The answer failed." } }
        const failure = () => native.event({ type: "session.error", properties: { sessionID, error } })
        const message = extra => native.event({ type: "message.updated", properties: { info: {
          id: answer, sessionID, parentID: turn, role: "assistant", time: { created: 1 }, ...extra } } })
        const finish = result => message({ time: { created: 1, completed: 2 }, ...result })
        const result = await delayed_picture(1, async () => {
          assert.equal((await submit(2, { kind: "text", text: "Check the order" })).result.disposition, "accepted")
          if (outcome === "status") { status("busy"); status("idle"); return }
          native.chat_message({ sessionID }, { message: { id: turn, ...prompts[0].body } })
          status("busy")
          native.before_model({ sessionID, agent: "host" })
          message()
          if (outcome === "permission") {
            native.event({ type: "permission.asked", properties: { sessionID, id: "perm_turn", title: "Check" } })
            return
          }
          if (aborted) {
            native.event({ type: "message.part.updated", properties: { part: {
              id: answer + "_text", messageID: answer, sessionID, type: "text", text: "Checking" } } })
            assert.equal((await send(binding, "chat-interrupt",
              { stream_id: id(2), operation_id: id(++operation) })).result.disposition, "accepted")
            assert.deepEqual(aborts, [sessionID])
          }
          if (outcome === "late_error") { status("idle"); failure(); return }
          if (outcome === "completed") finish({ finish: "stop" })
          else if (outcome === "ending") answers.status = report.promise
          else {
            if (outcome !== "message_error") failure()
            if (outcome !== "finishing") finish({ error })
          }
          status("idle")
        }, lookup)
        assert.equal(prompts.length, 1)
        for (const view of views) await view.until(({ state }) => state.input_reason === "native_turn_busy")
        check_busy(wait + "_" + outcome, result)
        if (outcome === "permission") {
          native.event({ type: "permission.replied", properties: { sessionID, requestID: "perm_turn" } })
          finish({ finish: "stop" })
          status("idle")
        }
        if (outcome === "ending") {
          failure()
          report.resolve()
          answers.status = undefined
        }
        if (outcome === "finishing") finish({ error })
        for (const view of views) {
          await view.until(({ state }) => state.input_available)
          if (!["completed", "status", "permission"].includes(outcome)) {
            const state = aborted ? "cancelled" : "failed"
            assert([...view.records.values()].some(record => record.message_id === answer && record.state === state))
          }
        }
        prompts.length = aborts.length = 0
      }

      // These events can also occur without a new turn.
      assert.deepEqual(await delayed_picture(1, () => {
        native.event({ type: "session.error", properties: { sessionID,
          error: { name: "UnknownError", data: { message: "The model was unavailable." } } } })
      }, lookup), invalid)
      assert.deepEqual(await delayed_picture(1, () => {
        native.event({ type: "permission.asked", properties: { sessionID, id: "perm_open", title: "Check" } })
      }, lookup), invalid)
      native.event({ type: "permission.replied", properties: { sessionID, requestID: "perm_open" } })
      assert.deepEqual(await delayed_picture(1, () => {
        native.event({ type: "permission.asked", properties: { sessionID, id: "perm_order", title: "Check" } })
        native.event({ type: "permission.replied", properties: { sessionID, requestID: "perm_order" } })
      }, lookup), invalid)
      assert.deepEqual(await delayed_picture(1, () => status("idle"), lookup), invalid)
      assert.equal(prompts.length, 0)
    }

    assert.equal((await submit(1, picture)).result.disposition, "accepted")
    assert.deepEqual(prompts.map(prompt => prompt.body.parts[0].url), ["data:image/png;base64,AQID"])
    status("idle")

    // Busy alone cannot promise a retry if the context, view or root went away.
    const lost_context = await delayed_picture(1, () => {
      native.chat_message({ sessionID }, { message: { id: "msg_unknown" } })
      status("busy")
    })
    assert.deepEqual(lost_context, { disposition: "unavailable", reason: "native_state_changed" })
    native.chat_message({ sessionID }, { message: { id: "msg_known", ...prompts[0].body } })
    status("idle")
    const closed = await delayed_picture(1, async () => {
      status("busy")
      await watches[0].close()
    })
    assert.deepEqual(closed, { disposition: "unavailable", reason: "native_state_changed" })
    status("idle")
    const changed = await delayed_picture(2, () => {
      status("busy")
      native.event({ type: "session.updated", properties: { info: { id: sessionID, parentID: "ses_parent" } } })
    })
    assert.deepEqual(changed, { disposition: "unavailable", reason: "native_state_changed" })
    assert.equal(prompts.length, 1)
    assert.deepEqual(wrong_refusals, {}, "the host needs native_turn_busy for every submission that crossed a turn start")
  } finally { for (const watch of watches) watch.socket.destroy(); await native.dispose() }
}

// The oracle for the events is OpenCode 1.18.33, packages/opencode/src/session/processor.ts.
async function interrupted_contract() {
  const { native, prompts, aborts, answers, binding } = await confined_program({ model: "local/scripted" })
  const sessionID = "ses_confined"
  let watch, operation = 1, arrives
  try {
    await send(binding, "chat-list", { limit: 32, cursor: "" })
    native.event({ type: "session.created", properties: { info: { id: sessionID } } })
    watch = await open(binding, "chat-open", { stream_id: id(1), conversation_id: sessionID })
    await watch.next()
    const view = projection(watch)
    const native_event = (type, properties) => native.event({ type, properties: { sessionID, ...properties } })
    const status = type => native_event("session.status", { status: { type } })
    const message = (number, role, rest = {}) => native_event("message.updated", { info: {
      id: `msg_${number}`, role, sessionID, time: { created: number }, ...rest } })
    const part = (number, name, value) => native_event("message.part.updated", { part: {
      id: `part_${name}`, messageID: `msg_${number}`, sessionID, ...value } })
    const tool = (name, state, number = 2) => part(number, name,
      { type: "tool", tool: "host_order", callID: `call_${name}`, state: { input: {}, ...state } })
    const interrupt = async () => (await send(binding, "chat-interrupt", { stream_id: id(1), operation_id: id(++operation) })).result
    const submit = async text => (await send(binding, "chat-submit",
      { stream_id: id(1), operation_id: id(++operation), inputs: [{ kind: "text", text }] })).result.disposition
    const state_of = (kind, call = "") => [...view.records.values()].find(value =>
      value.message_id === "msg_2" && value.kind === kind && value.tool_call_id === call)?.state

    assert.deepEqual(await interrupt(), { disposition: "unavailable", reason: "native_turn_idle" })

    // Oracle: packages/opencode/src/effect/instance-state.ts of 1.18.33. What
    // it was loading when the answer was ended is never there afterwards.
    const asks_model = (agent = "host") => native.before_model({ sessionID, agent })
    assert.equal(await submit("Good morning"), "accepted")
    status("busy")
    assert.equal((await interrupt()).disposition, "accepted")
    asks_model("title")
    assert.deepEqual(aborts, [], "OpenCode answers nothing after this")
    asks_model()
    assert.deepEqual(aborts, [sessionID])
    status("idle")
    await view.until(({ state }) => state.input_available)
    prompts.length = aborts.length = 0

    assert.equal(await submit("Order two filters"), "accepted")
    message(1, "user")
    status("busy")
    asks_model()
    message(2, "assistant", { parentID: "msg_1" })
    native.before_tool({ sessionID, callID: "call_first" })
    tool("first", { status: "running" })
    assert.equal((await interrupt()).disposition, "accepted")
    assert.equal((await interrupt()).disposition, "accepted")
    assert.throws(() => native.before_tool({ sessionID, callID: "call_second" }), /Nothing was done/)
    tool("second", { status: "error", error: "The answer was ended before this call. Nothing was done." })
    assert.deepEqual(aborts, [], "OpenCode does not learn what a tool of the host has done")
    tool("first", { status: "completed", output: "Ordered" })
    assert.deepEqual(aborts, [sessionID])
    part(2, "text", { type: "text", text: "I have", time: { start: 2 } })
    const error = { name: "MessageAbortedError", data: { message: "Aborted" } }
    native_event("session.error", { error })
    status("idle")
    await view.until(() => view.records.size >= 5)
    assert.equal(view.state.input_reason, "native_turn_busy", "the next message can go before the end of the answer is known")
    part(2, "text", { type: "text", text: "I have", time: { start: 2, end: 3 } })
    message(2, "assistant", { parentID: "msg_1", time: { created: 2, completed: 3 }, error })
    await view.until(({ state }) => state.input_available)
    assert.deepEqual(
      [state_of("tool_call", "call_first"), state_of("tool_result", "call_first"),
        state_of("tool_call", "call_second"), state_of("markdown")],
      ["completed", "completed", "cancelled", "cancelled"])
    assert([...view.records.values()].every(({ state }) => state !== "failed"), "an answer that a person has ended has failed")

    // OpenCode has the message, but has not begun to answer it.
    assert.equal(await submit("Order one more"), "accepted")
    assert.equal((await interrupt()).disposition, "accepted")
    assert.equal(aborts.length, 1, "OpenCode would lose the request")
    message(3, "user")
    status("busy")
    assert.equal(aborts.length, 1)
    asks_model()
    assert.equal(aborts.length, 2)
    status("idle")
    await view.until(({ state }) => state.input_available)

    // The answer is complete before the request to end it has reached OpenCode.
    answers.abort = new Promise(resolve => { arrives = resolve })
    assert.equal(await submit("And the rest"), "accepted")
    message(4, "user")
    status("busy")
    asks_model()
    assert.equal((await interrupt()).disposition, "accepted")
    message(5, "assistant", { parentID: "msg_4", time: { created: 5, completed: 6 } })
    status("idle")
    assert.equal(await submit("Thank you"), "rejected", "OpenCode would end the answer to the next message")
    arrives()
    await view.until(({ state }) => state.input_available)

    // The next answer is not ended by that.
    assert.equal(await submit("Thank you"), "accepted")
    message(6, "user")
    answers.busy = true
    status("busy")
    asks_model()
    message(7, "assistant", { parentID: "msg_6" })
    native.before_tool({ sessionID, callID: "call_third" })
    assert.deepEqual([aborts.length, prompts.length], [3, 4])

    // The host's tool finishes before the abort. OpenCode can refuse the abort
    // and continue the answer, but the person has already ended its tool use.
    tool("third", { status: "running" }, 7)
    const pending = defer()
    answers.abort = pending.promise.then(() => { throw new Error("OpenCode could not end the answer") })
    assert.equal((await interrupt()).disposition, "accepted")
    assert.equal(aborts.length, 3)
    tool("third", { status: "completed", output: "Confirmed" }, 7)
    assert.equal(aborts.length, 4)
    pending.resolve()
    assert.equal(await submit("Wait until idle"), "rejected")
    assert.throws(() => native.before_tool({ sessionID, callID: "call_fourth" }), /Nothing was done/,
      "a rejected abort let the interrupted answer call another host tool")
    tool("fourth", { status: "error", error: "The answer was ended before this call. Nothing was done." }, 7)
    message(7, "assistant", { parentID: "msg_6", time: { created: 7, completed: 8 } })
    answers.busy = false
    status("idle")
    await view.until(({ state, records }) => state.input_available &&
      [...records.values()].some(item => item.tool_call_id === "call_fourth" && item.state === "cancelled"))
    assert([...view.records.values()].some(item => item.tool_call_id === "call_third" && item.text === "Confirmed"))
    assert.equal(await submit("Check the order"), "accepted")
    status("busy")
    asks_model()
    native.before_tool({ sessionID, callID: "call_fifth" })
    assert.deepEqual([aborts.length, prompts.length], [4, 5])
  } finally { watch?.socket.destroy(); await native.dispose() }
}

// The host goes on with the conversation of confined_contract.
async function continued_contract() {
  const config = { model: "local/scripted" }
  const { native, created, binding } = await confined_program(config, { continues: true, stored_in: join(root, "before"),
    messages: [{ info: { id: "msg_0", role: "user", sessionID: "ses_confined", time: { created: 0 } },
      parts: [{ id: "part_0", type: "text", text: "Said earlier" }] }] })
  let watch
  try {
    const { result } = await send(binding, "chat-list", { limit: 32, cursor: "" })
    assert.deepEqual([result.candidates[0].id, created.length], ["ses_confined", 0])
    watch = await open(binding, "chat-open", { stream_id: id(1), conversation_id: "ses_confined" })
    await watch.next()
    const view = projection(watch)
    await view.until(({ state }) => state.history_complete)
    assert.deepEqual([view.records.size, view.state.history_coverage], [0, "complete"])

    // Oracle: packages/opencode/src/session/compaction.ts of 1.18.33. The
    // message that did not fit comes a second time behind the summary.
    const say = (number, role, parts, extra = {}) => {
      const messageID = "msg_" + number, sessionID = "ses_confined"
      native.event({ type: "message.updated", properties: { info: { id: messageID, role, sessionID, time: { created: number }, ...extra } } })
      parts.forEach((part, index) => native.event({ type: "message.part.updated",
        properties: { part: { id: `part_${number}_${index}`, messageID, sessionID, ...part } } }))
    }
    const text = value => [{ type: "text", text: value }]
    say(1, "user", text("A long message"))
    say(2, "user", [{ type: "compaction", auto: true, overflow: true }])
    say(3, "assistant", text("A summary"), { summary: true })
    say(4, "user", text("A long message"))
    say(5, "assistant", text("The answer"))
    say(6, "user", text("Thanks"))
    await view.until(({ records }) => [...records.values()].some(record => record.text === "Thanks"))
    assert.deepEqual([...view.records.values()].map(record => record.text), ["A long message", "The answer", "Thanks"])
  } finally { watch?.socket.destroy(); await native.dispose() }

  // OpenCode does not have the session, or leaves it in a directory that is no longer there.
  for (const state of [{ stored: false }, { stored_in: join(root, "before"), moves: false }]) {
    const gone = await confined_program(config, { continues: true, ...state })
    try {
      const { result } = await send(gone.binding, "chat-list", { limit: 32, cursor: "" })
      assert.deepEqual([result.available, result.reason], [false, "conversation_unavailable"])
    } finally { await gone.native.dispose() }
  }
}

async function tui_contract() {
  const environment = Object.fromEntries(["OPENCODE_LOGONOMIC_EVENT_RELAY_ENABLED", "OPENCODE_LOGONOMIC_WAKE_REGISTRATION", "LOGONOMIC_PROVIDER_HELPERS_DIR"].map(name => [name, process.env[name]]))
  const registration = join(root, "tui.json")
  process.env.OPENCODE_LOGONOMIC_EVENT_RELAY_ENABLED = "1"
  process.env.OPENCODE_LOGONOMIC_WAKE_REGISTRATION = JSON.stringify(registration)
  delete process.env.LOGONOMIC_PROVIDER_HELPERS_DIR
  let route = { type: "session", sessionID: "ses_primary" }, listener, enabled = true, fail_prompt = false, reject_form = false, pending_prompt
  let permissions = [{ id: "perm_child", sessionID: "ses_child", action: "read", save: [] }]
  let forms = [{ id: "form_1", sessionID: "ses_primary", title: "Typed native form", fields: [
    { key: "count", type: "integer", required: true, default: 2 }, { key: "tags", type: "multiselect", options: [{ label: "A", value: "a" }], default: ["a"] },
    { key: "confirm", type: "boolean", when: [{ key: "count", op: "eq", value: 2 }] },
    { key: "member", type: "string", when: [{ key: "tags", op: "neq", value: "a" }] },
    { key: "external", type: "external", title: "Complete the sign-in", url: "https://example.test/authorize" },
  ] }]
  const sessions = new Map([["ses_primary", { id: "ses_primary", location: { directory: "/new" }, outcome: "interrupted" }],
    ["ses_other", { id: "ses_other", location: { directory: "/other" } }], ["ses_child", { id: "ses_child", parentID: "ses_primary" }]])
  const rows = new Map([["ses_primary", [{ id: "user1", type: "user", text: "A human question" },
    { id: "assistant1", type: "assistant", time: { completed: 1 }, content: [
      { type: "text", text: "```mermaid\ngraph TD\n  A --> B\n```" },
      { type: "tool", id: "tool_original", name: "native_app", state: { status: "completed", input: { count: 2 }, content: [{ type: "text", text: "Ready" }], metadata: { mcpApp: {
        server: "origin_server", tool: "origin_tool", resourceUri: "ui://origin/view", content: [{ type: "text", text: "Native result" }],
        structuredContent: { count: 2 }, meta: { context: "native" },
      } } } },
    ] }, { id: "location2", type: "location-switched", previous: { location: { directory: "/old" } } }]],
    ["ses_other", [{ id: "other_user", type: "user", text: "Other conversation" }]]])
  const calls = [], prompts = [], replies = [], synthetic = []
  const data = {
    listen(callback) { listener = callback; return () => { listener = undefined } },
    location: { flag: (name) => name === "mcp_apps" && enabled },
    session: {
      get: key => sessions.get(key), status: () => "running", family: key => key === "ses_primary" ? ["ses_child"] : [],
      pending: { list: () => [] }, permission: { list: key => permissions.filter(item => item.sessionID === key) },
      form: { list: key => forms.filter(item => item.sessionID === key) },
      message: { list: key => rows.get(key) ?? [], get: (session, message) => rows.get(session)?.find(row => row.id === message), loading: () => false },
    },
  }
  const client = {
    session: {
      get: async ({ sessionID }) => sessions.get(sessionID), active: async () => ({ ses_primary: {} }), inbox: { list: async () => [] },
      synthetic: async request => { synthetic.push(request); return { id: "synthetic", type: "synthetic", sessionID: request.sessionID } },
      prompt: async request => { prompts.push(request); if (pending_prompt) { pending_prompt.entered.resolve(); await pending_prompt.release.promise }
        if (fail_prompt) throw new Error("native ACK lost"); return { id: "native_user_" + prompts.length, type: "user", sessionID: request.sessionID } },
      form: { list: async () => forms, reply: async request => {
        if (reject_form) throw { _tag: "FormAlreadySettledError" }
        replies.push(request)
      }, cancel: async request => { replies.push(request) } },
    },
    permission: { list: async () => permissions, reply: async request => { replies.push(request) } },
    experimental: { mcp: { app: {
      resource: async request => { calls.push({ kind: "resource", request }); return { location: request.location,
        data: { server: request.server, uri: request.uri, contents: [{ type: "text", uri: request.uri, mimeType: "text/html;profile=mcp-app", text: "<div>Native app</div>", _meta: { ui: { csp: { connectDomains: ["https://example.test"] }, permissions: {} } } }] } } },
      call: async request => { calls.push({ kind: "call", request }); return { location: request.location, data: { isError: false, content: [{ type: "text", text: "Action result" }], structuredContent: { checked: true } } } },
    } } },
  }
  let native, watch
  try {
    native = await create_tui_integration({ client, data, ui: { router: { current: () => route } } })
    native.select()
    const binding = JSON.parse(await readFile(registration, "utf8"))
    watch = await open(binding, "chat-open", { stream_id: id(20), conversation_id: "ses_primary" })
    assert.equal((await watch.next()).result.conversation_id, "ses_primary")
    const view = projection(watch)
    await view.until(({ records }) => [...records.values()].some(record => record.kind === "widget"))
    const widget = [...view.records.values()].find(record => record.kind === "widget")
    assert.deepEqual(widget.widget.data.tool_input, { count: 2 }, "widget input is the completed original arguments")
    assert.deepEqual(calls[0].request, { server: "origin_server", location: { directory: "/old" }, sessionID: "ses_primary", uri: "ui://origin/view" })
    const pending_form = [...view.requests.values()].find(request => request.kind === "form")
    assert.deepEqual(pending_form.data.ui_schema.confirm.when, { count: 2 })
    assert.deepEqual(pending_form.data.ui_schema.member.visibility_schema.allOf[0], { required: ["tags"], properties: { tags: { not: { contains: { const: "a" } } } } })
    assert.equal(pending_form.data.schema.properties.external.const, true, "native external acknowledgments stay explicit typed fields")
    const answer = { count: 7, tags: [], member: "typed", external: true }
    const response = { stream_id: id(20), operation_id: id(21), request_id: pending_form.id, revision: pending_form.revision, kind: "answer", response: answer }
    assert.equal((await send(binding, "chat-respond", response)).result.disposition, "accepted")
    assert.deepEqual(replies[0], { sessionID: "ses_primary", formID: "form_1", answer })
    reject_form = true
    assert.equal((await send(binding, "chat-respond", { ...response, operation_id: id(31) })).result.disposition, "rejected",
      "a native definitive settlement error is not transport uncertainty")
    reject_form = false
    const approval = [...view.requests.values()].find(request => request.kind === "approval")
    assert.equal((await send(binding, "chat-respond", { ...response, operation_id: id(22), request_id: approval.id, revision: approval.revision, response: { decision: "once" } })).result.disposition, "accepted")
    assert.deepEqual(replies[1], { sessionID: "ses_child", requestID: "perm_child", decision: "once" })
    const action = { stream_id: id(20), operation_id: id(23), message_id: widget.message_id, record_id: widget.id,
      widget_id: widget.widget.id, tool_call_id: widget.tool_call_id, resource_id: widget.widget.resource.id,
      resource_version: widget.widget.resource.version, name: "tools/call", arguments: { name: "refresh", arguments: { count: 9 } } }
    const acted = await send(binding, "chat-app-action", action)
    assert.equal(acted.result.disposition, "accepted")
    assert.deepEqual(acted.result.data.structuredContent, { checked: true })
    assert.deepEqual(calls.at(-1).request, { server: "origin_server", location: { directory: "/old" }, sessionID: "ses_primary", name: "refresh", arguments: { count: 9 } })
    assert.equal((await send(binding, "chat-app-action", { ...action, operation_id: id(24), name: "resources/read", arguments: { uri: "ui://origin/secondary" } })).result.disposition, "accepted")
    assert.equal(calls.at(-1).request.server, "origin_server")
    rows.get("ses_primary")[1].content[1].state.metadata.mcpApp.server = "replacement_server"
    listener({ details: { type: "session.tool.updated", data: { sessionID: "ses_primary" } } })
    await view.until(({ records, event }) => event.reset || [...records.values()].some(record => record.kind === "widget" && record.widget.id !== widget.widget.id))
    assert.equal((await send(binding, "chat-app-action", { ...action, operation_id: id(32) })).result.disposition, "unavailable",
      "replacing the originating native server revokes the old frame before dispatch")
    route = { type: "session", sessionID: "ses_other" }; native.select()
    const attachment = join(root, "native-image.png")
    await writeFile(attachment, Buffer.from([1, 2, 3]))
    const input = { stream_id: id(20), operation_id: id(25), inputs: [{ kind: "text", text: "Explicitly selected original chat" },
      { kind: "image", path: attachment, mime_type: "image/png" }] }
    assert.equal((await send(binding, "chat-submit", { ...input, operation_id: id(33), note: "Order 3 was confirmed." })).result.reason,
      "native_note_unavailable", "a note never becomes part of the person's text")
    await truncate(attachment, resource_limit + 1)
    const oversized = (await send(binding, "chat-submit", { ...input, operation_id: id(34) })).result
    assert.equal(oversized.disposition, "rejected", "an unrepresentable file reached OpenCode")
    assert.equal(oversized.reason, "native_input_capacity")
    assert.equal(prompts.length, 0)
    await truncate(attachment, 3)
    assert.equal((await send(binding, "chat-submit", input)).result.disposition, "accepted")
    assert.equal(prompts[0].sessionID, "ses_primary", "terminal selection cannot retarget held chat")
    assert.deepEqual(prompts[0].files, [{ uri: "data:image/png;base64,AQID", name: "native-image.png" }],
      "the native server receives chosen file bytes, never a path that could name a different remote file")
    assert.equal(prompts[0].delivery, "queue"); assert.equal(synthetic.length, 0)
    enabled = false; listener({ details: { type: "mcp.updated", data: {} } })
    await view.until(({ state, event }) => event.reset && !state.features.find(feature => feature.id === "widgets").available)
    assert.equal((await send(binding, "chat-app-action", { ...action, operation_id: id(26) })).result.disposition, "unavailable")
    assert.equal((await send(binding, "chat-resource", { stream_id: id(20), resource_id: widget.widget.resource.id, version: widget.widget.resource.version, offset: 0, max_bytes: 4096 })).result.available, false)
    forms = []; permissions = []; listener({ details: { type: "session.form.replied", data: { sessionID: "ses_primary" } } })
    await view.until(({ requests }) => requests.size === 0)
    assert.equal((await send(binding, "chat-respond", { ...response, operation_id: id(27) })).result.disposition, "rejected")
    fail_prompt = true
    const lost = { ...input, operation_id: id(28) }
    assert.equal((await send(binding, "chat-submit", lost)).result.disposition, "uncertain")
    assert.equal((await send(binding, "chat-submit", lost)).result.disposition, "uncertain")
    assert.equal(prompts.length, 2)
    fail_prompt = false; pending_prompt = { entered: defer(), release: defer() }
    const submitted = send(binding, "chat-submit", { ...input, operation_id: id(29) })
    await bounded(pending_prompt.entered.promise, "native prompt did not enter")
    await watch.close(); pending_prompt.release.resolve()
    assert.equal((await submitted).result.disposition, "accepted", "closing presentation cannot erase a known native ACK")
  } finally {
    pending_prompt?.release.resolve(); watch?.socket.destroy(); await native?.dispose()
    assert.equal(listener, undefined)
    for (const [name, value] of Object.entries(environment)) if (value === undefined) delete process.env[name]; else process.env[name] = value
  }
}

try {
  for (const check of [opening_frame_contract, legacy_contract, long_running_contract, pictures_contract,
    retained_window_contract, attachment_contract, confined_model, confined_contract, interrupted_contract,
    continued_contract, concurrent_views_contract, tui_contract]) {
    try { await check() }
    catch (error) { console.error(check.name, error); process.exitCode = 1 }
  }
  if (!process.exitCode) console.log("OpenCode native protocol fixtures passed (deterministic clients; no stock model turn).")
}
finally { await rm(root, { recursive: true, force: true }) }

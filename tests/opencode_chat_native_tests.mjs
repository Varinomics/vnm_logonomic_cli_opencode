import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { pathToFileURL } from "node:url"

const { create_session_wake } = await import(pathToFileURL(resolve(process.argv[3] ?? "package/assets/logonomic_opencode_wake.mjs")))
const { create_tui_integration } = await import(pathToFileURL(resolve(process.argv[4] ?? "package/assets/logonomic_opencode_tui.mjs")))
const root = await mkdtemp(join(tmpdir(), "opencode-native-chat-"))
const id = number => number.toString(16).padStart(32, "0")
const nonce = "d".repeat(32)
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
    event("message.part.updated", { part: native_rows[0].parts[0] })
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
    busy = true
    const early = (await send(binding, "chat-submit", { ...input, operation_id: id(6) })).result
    assert.equal(early.disposition, "rejected")
    assert.equal(early.reason, "native_turn_busy")
    busy = false
    fail_prompt = true
    const lost = { ...input, operation_id: id(5) }
    assert.equal((await send(binding, "chat-submit", lost)).result.disposition, "uncertain")
    assert.equal((await send(binding, "chat-submit", lost)).result.disposition, "uncertain")
    assert.equal(prompts.length, 2, "ACK loss cannot replay native input")
    current_revert = { messageID: "msg_10", partID: "part_2" }
    event("session.updated", { info: { id: "ses_primary", revert: current_revert } })
    await view.until(({ records, event }) => event.reset && records.size === 1)
    current_revert = undefined
    event("session.updated", { info: { id: "ses_primary" } })
    await view.until(({ records, event }) => event.reset && records.size === 2)
    assert.equal(snapshots, 1, "native revert/clear operates on held native data")
    event("message.part.delta", { sessionID: "ses_primary", messageID: "unknown", partID: "missing-prefix", field: "text", delta: "unsafe overlap" })
    assert.equal((await watch.next()).unavailable, "native_session_source_unavailable",
      "an unobserved delta prefix cannot be guessed from a possibly newer HTTP snapshot")
  } finally { watch?.socket.destroy(); await native.dispose() }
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

try { await legacy_contract(); await tui_contract(); console.log("OpenCode native protocol fixtures passed (deterministic clients; no stock model turn).") }
finally { await rm(root, { recursive: true, force: true }) }

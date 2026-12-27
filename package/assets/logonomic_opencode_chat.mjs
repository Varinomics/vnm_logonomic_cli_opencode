import { createHash, randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { basename, isAbsolute } from "node:path"
import { native_chat_record_changes, native_error_sentence } from "./session_chat_native_endpoint.mjs"

const max_state_bytes = 8 * 1024 * 1024
const max_resource_bytes = 64 * 1024 * 1024
const max_data_bytes = 16384
const history_window = 200
const identity = (value) => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\x00-\x20]/.test(value)
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const copy = (value) => JSON.parse(JSON.stringify(value))
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8")
const hash = (value) => createHash("sha256").update(value).digest("hex")
const unavailable = (reason) => ({ disposition: "unavailable", reason })
const rejected = (reason) => ({ disposition: "rejected", reason })
const accepted = (receipt, data = {}) => ({ disposition: "accepted", ...(receipt ? { receipt } : {}), data })
const feature = (id, available = true, reason = "native_route_unavailable") => ({ id, available, ...(!available ? { reason } : {}) })
const label = (value) => {
  let result = "", length = 0
  for (const point of typeof value === "string" ? value : "") {
    length += Buffer.byteLength(point, "utf8")
    if (length > 512) break
    result += point
  }
  return result
}

// Whether OpenCode's error of an answer says that the provider did not take the
// key, or that there is none. A 403 does not, since providers also object to a
// message with it. Google answers 400 and names the reason in the body. For a
// sign-in that could not be renewed, OpenCode has only a sentence.
function key_refused({ name, data }) {
  if (data?.statusCode === 401 || !data?.statusCode && name === "ProviderAuthError") return true
  if (!data?.statusCode && /token refresh failed\b.*\b40[013]\b/i.test(data?.message)) return true
  try { return JSON.parse(data.responseBody).error.details.some(({ reason }) => reason === "API_KEY_INVALID") }
  catch { return false }
}

// OpenCode's own message is no more than the status when the provider has none.
const error_sentence = ({ name, data }) => native_error_sentence([data?.responseBody, data?.message]) ?? name

async function native_inputs(inputs, signal) {
  const result = []
  for (const input of inputs) {
    if (signal.aborted) throw new Error("native_input_cancelled")
    if (input.kind === "text") { result.push({ type: "text", text: input.text }); continue }
    if (!["image", "audio", "file"].includes(input.kind) || !isAbsolute(input.path)) throw new Error("native_input_path_invalid")
    const mime = input.mime_type || "application/octet-stream"
    if (typeof mime !== "string" || !/^[\w.+-]+\/[\w.+-]+$/.test(mime)) throw new Error("native_input_mime_invalid")
    // These are host-selected input paths, not provider resource URIs. Send
    // captured bytes: a remote native server must not reinterpret a host path
    // as a different file on its own machine.
    const content = await readFile(input.path, { signal })
    result.push({ type: "file", mime, filename: basename(input.path), url: `data:${mime};base64,${content.toString("base64")}` })
  }
  return result
}

function record(message, suffix, kind, text = "", extra = {}) {
  return { id: `block:${hash(`${message.id}\0${suffix}`)}`, message_id: message.id,
    turn_id: message.turn_id ?? "", role: message.role ?? message.type ?? "assistant", phase: "unknown",
    kind, state: "completed", revision: 1, label: "", text, tool_call_id: "", data: {}, ...extra }
}

const error_record = (message, error) =>
  record({ ...message, role: "system" }, "error", "text", error_sentence(error), { state: "failed" })

function schema_form(form) {
  const schema = { type: "object", properties: {}, additionalProperties: false }
  const ui_schema = {}, initial_value = {}
  const required = [], conditions = [], external = []
  const fields = new Map(form.fields.map((field) => [field.key, field]))
  for (const field of form.fields) {
    if (field.type === "external") {
      external.push(field)
      schema.properties[field.key] = { type: "boolean", const: true,
        title: field.title ?? "I completed the external step", description: field.description ?? "" }
      required.push(field.key)
      continue
    }
    const property = { type: field.type === "multiselect" ? "array" : field.type }
    for (const name of ["title", "description", "format", "minLength", "maxLength", "pattern", "minimum", "maximum", "minItems", "maxItems"]) {
      if (field[name] !== undefined && (!(["minimum", "maximum"].includes(name)) || Number.isFinite(field[name]))) property[name] = field[name]
    }
    if (field.required && field.type === "string") property.minLength = Math.max(property.minLength ?? 0, 1)
    if (field.type === "multiselect") property.items = { type: "string" }
    if (Array.isArray(field.options) && field.options.length && !field.custom) {
      const options = field.options.map((option) => ({ const: option.value, title: option.label,
        ...(option.description ? { description: option.description } : {}) }))
      if (field.type === "multiselect") property.items.oneOf = options
      else property.oneOf = options
    }
    schema.properties[field.key] = property
    if (field.default !== undefined && !(typeof field.default === "number" && !Number.isFinite(field.default)) &&
        !(["number", "integer"].includes(field.type) && typeof field.default !== "number")) initial_value[field.key] = field.default
    const visibility = field.when?.length ? { allOf: field.when.map((when) => {
      const match = fields.get(when.key)?.type === "multiselect" ? { contains: { const: when.value } } : { const: when.value }
      return { required: [when.key], properties: { [when.key]: when.op === "eq" ? match : { not: match } } }
    }) } : undefined
    const simple = field.when?.length && field.when.every((when) => when.op === "eq" && fields.get(when.key)?.type !== "multiselect") &&
      new Set(field.when.map((when) => when.key)).size === field.when.length
    ui_schema[field.key] = {
      ...(field.hidden ? { "ui:widget": "hidden" } : {}),
      ...(field.placeholder ? { "ui:placeholder": field.placeholder } : {}),
      ...(visibility ? simple ? { when: Object.fromEntries(field.when.map((when) => [when.key, when.value])) }
        : { visibility_schema: visibility } : {}),
    }
    if (visibility) conditions.push({ if: visibility, then: field.required ? { required: [field.key] } : {},
      else: { not: { required: [field.key] } } })
    else if (field.required) required.push(field.key)
  }
  if (required.length) schema.required = required
  if (conditions.length) schema.allOf = conditions
  return { schema, ui_schema, initial_value, external }
}

// A file is an attachment of its own. The result that it came with names it.
const without_bytes = (file, address) => typeof file[address] === "string" && file[address].startsWith("data:")
  ? { ...file, [address]: undefined } : file

// Every view is one immutable selection. The native integration supplies data;
// this provider-owned projection never reads a database or transcript path.
class Rich_view {
  constructor(owner, id, session_id, emit) {
    this.owner = owner
    this.id = id
    this.session_id = session_id
    this.emit = emit
    this.records = new Map()
    this.order = []
    this.requests = new Map()
    this.native_requests = new Map()
    this.resources = new Map()
    this.resource_keys = new Map()
    this.shown_media = new Map()
    this.added_resources = []
    this.resource_size = 0
    this.request_revision = 0
    this.sequence = 0
    this.generation = 0
    this.widgets = new Map()
    this.widget_failures = new Map()
    this.loading_widgets = new Map()
    this.closed = false
    this.state = { history_complete: false, history_coverage: "retained_window", features: [], input_available: true }
  }

  resource(content, mime_type) {
    const value = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(content, "utf8")
    const key = hash(Buffer.concat([Buffer.from(mime_type), value]))
    const previous = this.resource_keys.get(key)
    if (previous) return previous
    if (value.length > max_resource_bytes || this.resource_size + value.length > max_resource_bytes) throw new Error("native_chat_resource_capacity")
    const reference = { id: randomBytes(16).toString("hex"), version: key, mime_type, byte_length: value.length }
    this.resources.set(reference.id, { reference, value })
    this.resource_keys.set(key, reference)
    this.resource_size += value.length
    this.added_resources.push(reference)
    return reference
  }

  data(target, value) {
    const encoded = JSON.stringify(value)
    if (Buffer.byteLength(encoded, "utf8") > max_data_bytes) {
      target.data = {}
      target.data_resource = this.resource(encoded, "application/json")
    } else target.data = value
    return target
  }

  media(message, suffix, uri, mime, name) {
    const kind = mime?.startsWith("image/") ? "image" : mime?.startsWith("audio/") ? "audio" : mime?.startsWith("video/") ? "video" : "file"
    const result = record(message, suffix, kind, "", { label: label(name) })
    // A conversation can have many pictures, and every piece of an answer shows
    // all of it again.
    const shown = this.shown_media.get(result.id)
    if (shown && shown.uri === uri && shown.mime === mime) { result.resource = shown.reference; return result }
    const match = typeof uri === "string" ? /^data:([^;,]+);base64,([A-Za-z0-9+/]*={0,2})$/.exec(uri) : undefined
    if (!match || match[2].length % 4 !== 0 || Buffer.from(match[2], "base64").toString("base64") !== match[2]) {
      result.data = { unavailable_reason: "native_media_bytes_unavailable", mime_type: mime ?? "application/octet-stream" }
      return result
    }
    result.resource = this.resource(Buffer.from(match[2], "base64"), mime || match[1])
    this.shown_media.set(result.id, { uri, mime, reference: result.resource })
    return result
  }

  pending(kind, native, data, available, reason = "native_response_unavailable", suffix = "") {
    const id = `request:${hash(`${kind}\0${native.sessionID}\0${native.id}\0${suffix}`)}`
    const next = this.data({ id, revision: 1, kind, message_id: "", record_id: "",
      title: label(native.title ?? native.action ?? ""), prompt: native.message ?? "", data: {},
      response_available: available, ...(!available ? { response_reason: reason } : {}) }, data)
    const prior = this.requests.get(id)
    next.revision = prior?.revision ?? ++this.request_revision
    if (prior && JSON.stringify(next) !== JSON.stringify(prior)) next.revision = ++this.request_revision
    this.native_requests.set(id, { native: copy(native), kind, suffix })
    return next
  }

  publish(next_records, next_requests, state, reset = false) {
    if (this.closed) return
    if (next_records.length > 16384 || bytes(next_records) > max_state_bytes || next_requests.length > 128) {
      this.fail("native_chat_retained_capacity")
      return
    }
    const changes = []
    const next_ids = new Set(next_records.map((entry) => entry.id))
    const next_request_ids = new Set(next_requests.map((entry) => entry.id))
    for (const id of this.order) if (!next_ids.has(id)) changes.push({ kind: "remove", id })
    for (const id of this.requests.keys()) if (!next_request_ids.has(id)) {
      changes.push({ kind: "request_remove", id })
      this.native_requests.delete(id)
    }
    const projected = native_chat_record_changes(next_records, this.records, this.order)
    changes.push(...projected.changes)
    for (const request of next_requests) if (JSON.stringify(this.requests.get(request.id)) !== JSON.stringify(request)) changes.push({ kind: "request_upsert", request })
    this.records = projected.records
    this.order = projected.order
    this.requests = new Map(next_requests.map((entry) => [entry.id, entry]))
    const changed_state = JSON.stringify(this.state) !== JSON.stringify(state)
    this.state = state
    if (!reset && !changes.length && !this.added_resources.length && !changed_state) return
    this.emit({ sequence: ++this.sequence, reset, resources: this.added_resources.splice(0), changes, state })
  }

  reset() {
    ++this.generation
    this.records.clear(); this.order = []; this.requests.clear(); this.native_requests.clear()
    this.resources.clear(); this.resource_keys.clear(); this.shown_media.clear(); this.added_resources = []; this.resource_size = 0
    this.widgets.clear(); this.widget_failures.clear(); this.loading_widgets.clear()
  }

  fail(reason) {
    if (!this.closed) this.emit({ sequence: ++this.sequence, changes: [], unavailable: reason })
    this.close()
  }

  close() {
    this.closed = true
    ++this.generation
    this.owner.views.delete(this.id)
    this.resources.clear(); this.resource_keys.clear(); this.shown_media.clear(); this.widgets.clear(); this.widget_failures.clear(); this.native_requests.clear()
  }

  read_resource(request) {
    const held = this.resources.get(request.resource_id)
    if (this.closed || !held || held.reference.version !== request.version || !Number.isSafeInteger(request.offset) ||
        request.offset < 0 || request.offset > held.value.length || !Number.isSafeInteger(request.max_bytes) || request.max_bytes < 1 || request.max_bytes > 32768) {
      return { result: { available: false, reason: "native_resource_unavailable" } }
    }
    const end = Math.min(request.offset + request.max_bytes, held.value.length)
    return { result: { available: true, resource: held.reference, offset: request.offset,
      bytes_base64: held.value.subarray(request.offset, end).toString("base64"), eof: end === held.value.length } }
  }

  response(result, generation = this.generation) {
    const start = this.added_resources.length
    const data = result.data
    if (data && bytes(data) > max_data_bytes) {
      const encoded = JSON.stringify(data)
      // The operation may have a known native outcome after its old view or
      // resource generation ends. Its result reference remains revoked; never
      // install those bytes into a newer authority just to preserve a receipt.
      const revoked = () => ({ id: randomBytes(16).toString("hex"), version: hash(encoded),
        mime_type: "application/json", byte_length: Buffer.byteLength(encoded, "utf8") })
      let resource
      try { resource = this.closed || generation !== this.generation ? revoked() : this.resource(encoded, "application/json") }
      catch (error) {
        // A successful native mutation has already happened. Exhausting this
        // view's resource budget retires its presentation, not that receipt.
        if (error?.message !== "native_chat_resource_capacity") throw error
        resource = revoked()
        this.fail("native_chat_resource_capacity")
      }
      result = { ...result, data: {}, data_resource: resource }
    }
    return { result, resources: this.added_resources.splice(start) }
  }
}

// The maintained server-plugin generation injects the original public SDK
// client, whose messages are {info,parts}. Its newer sibling SDK is not silently
// instantiated with guessed credentials. Capabilities follow this actual client.
export function create_legacy_chat(client, native) {
  if (typeof client?.session?.messages !== "function") return
  const owner = { views: new Map(), disposed: false }
  // The parts that OpenCode has begun and not completed, with the text so far.
  // It stores that text only with the complete part, so a view that opens in
  // between cannot read it. Everything else is read when a view opens.
  const writing = new Map()
  // The last message by session, for the events that end an answer without naming it.
  const latest = new Map()
  // Why messages have no answer, by message. OpenCode reports that once and does not store it.
  const failures = new Map()
  const pending = new Map()
  const reverts = new Map()
  // By session: OpenCode takes no message during a turn. "asked" stands from a
  // message of this chat until OpenCode reports the turn that it begins, or the
  // error that kept it from beginning one.
  const busy = new Map()
  // The answers that have ended without saying how, by session. OpenCode is idle
  // before it has written down or reported why one failed.
  const ending = new Map()
  // The answers that a person has ended, by session: "asked", then "told" when
  // OpenCode has the request.
  const interrupted = new Map()
  // The sessions for whose present answer OpenCode has asked the model. It loads
  // some things only when an answer first needs them. When that answer is ended
  // while it loads, none that needs them ever comes.
  const asked_model = new Set()
  // The host's tools that a confined OpenCode calls, by the identity of the call,
  // until it has their result. A call that came after the end of the answer was
  // refused, and stays here because its part does not say that.
  const calls = new Map()

  const root = (id) => native.sessions().includes(id)
  // Nobody can sign in to a confined program or give it another key.
  const needs_sign_in = (view) => native.confined &&
    [...view.messages.values()].some(({ info }) => info?.error && key_refused(info.error))
  // OpenCode reports errors in its terminal, which nobody sees when it is confined.
  const reported = (error) => native.confined && error && error.name !== "MessageAbortedError" && !key_refused(error)
  const message_of = ({ info, part, messageID }) => info?.id ?? part?.messageID ?? messageID
  function remember(id, { type, properties: value }) {
    const message_id = message_of(value)
    switch (type) {
      case "message.updated":
        if (!(latest.get(id)?.id > message_id))
          latest.set(id, { id: message_id, role: value.info.role, completed: Boolean(value.info.time?.completed) })
        break
      case "message.removed":
        if (latest.get(id)?.id === message_id) latest.delete(id)
        failures.delete(message_id)
        break
      case "message.part.updated":
        if (value.part.time?.start && !value.part.time.end) writing.set(value.part.id, copy(value.part))
        else writing.delete(value.part.id)
        break
      case "message.part.removed": writing.delete(value.partID); break
      case "message.part.delta": writing.get(value.partID)[value.field] += value.delta; break
      default: break
    }
    if (type === "message.removed" || value.info?.time?.completed) {
      if (ending.get(id) === message_id) ending.delete(id)
      for (const [part_id, part] of writing) if (part.messageID === message_id) writing.delete(part_id)
    }
  }
  function apply(messages, { type, properties: value }) {
    const message_id = message_of(value)
    if (type === "message.removed") { messages.delete(message_id); return }
    if (!messages.has(message_id)) messages.set(message_id, { info: undefined, parts: new Map() })
    const message = messages.get(message_id)
    switch (type) {
      case "message.updated":      message.info = value.info; break
      case "message.part.updated": message.parts.set(value.part.id, value.part); break
      case "message.part.removed": message.parts.delete(value.partID); break
      case "message.part.delta":   message.parts.get(value.partID)[value.field] += value.delta; break
      default: break
    }
  }
  // When a conversation gets too long for the model, OpenCode puts a summary in
  // its place, and then can repeat the message that did not fit. A person whose
  // program is confined reads what was said and nothing of this.
  function shown_messages(messages) {
    if (!native.confined) return messages
    let overflow = false, repeats = false
    return messages.flatMap((message) => {
      const { info, parts } = message
      const start = parts.find(({ type }) => type === "compaction")
      if (start) { overflow = start.overflow === true; return [] }
      if (info.role === "assistant" && info.summary) { repeats = overflow && !info.error; return [{ ...message, parts: [] }] }
      if (info.role === "user" && repeats) { repeats = false; return [] }
      return [message]
    })
  }
  function native_records(view) {
    const revert = reverts.get(view.session_id)
    const messages = [...view.messages.values()].filter(({ info }) => info).sort((left, right) =>
      (left.info.time?.created ?? 0) - (right.info.time?.created ?? 0) || left.info.id.localeCompare(right.info.id))
    return shown_messages(messages.map(({ info, parts }) => ({ info, parts: [...parts.values()] }))).flatMap(({ info, parts }) => {
      if (revert) {
        if (info.id > revert.messageID || info.id === revert.messageID && !revert.partID) return []
        if (info.id === revert.messageID) {
          const index = parts.findIndex((part) => part.id === revert.partID)
          if (index < 0) throw new Error("native_revert_part_unavailable")
          parts = parts.slice(0, index)
        }
      }
      const message = { id: info.id, role: info.role, turn_id: info.role === "assistant" ? info.parentID ?? "" : info.id }
      const error = info.error ?? failures.get(info.id)?.error
      const notice = reported(error) ? [error_record(message, error)] : []
      // OpenCode writes one part after the other, so only the last was cut off.
      const aborted = info.error?.name === "MessageAbortedError"
      const cut_off = aborted && parts.findLast(({ type }) => ["text", "reasoning", "tool"].includes(type))
      return parts.flatMap((part) => {
        // Text for the model alone: a note of the host, or OpenCode's own
        // account of an attached file. OpenCode does not show it either.
        if (part.type === "text" && part.synthetic) return []
        const state = part === cut_off ? "cancelled" : info.error && !aborted ? "failed" : part.time?.end || info.time?.completed ? "completed" : info.role === "assistant" ? "in_progress" : "completed"
        if (part.type === "text" || part.type === "reasoning") return [view.data(record(message, part.id,
          part.type === "text" ? "markdown" : "reasoning", part.text, { state }), part.metadata ? { metadata: part.metadata } : {})]
        if (part.type === "file") return [view.media(message, part.id, part.url, part.mime, part.filename)]
        // The bounds of one model call within a turn are no content of the conversation.
        if (part.type === "step-start" || part.type === "step-finish") return []
        if (part.type !== "tool") return [view.data(record(message, part.id, "tool_result", "", { label: label(part.type) }), part)]
        const call_state = part.state.status === "completed" ? "completed" : part.state.status !== "error" ? "in_progress"
          : part.state.metadata?.interrupted || calls.get(part.callID)?.refused ? "cancelled" : "failed"
        const call = view.data(record(message, `${part.id}:call`, "tool_call", "", { label: label(part.tool), tool_call_id: part.callID,
          state: call_state }), { input: part.state.input, metadata: part.state.metadata ?? {} })
        const result = [call]
        if (part.state.status === "completed" || part.state.status === "error") {
          const attachments = part.state.attachments ?? []
          result.push(view.data(record(message, `${part.id}:result`, "tool_result", part.state.output ?? "", {
            state: call.state, tool_call_id: part.callID, label: label(part.tool) }),
            { ...part.state, ...(attachments.length ? { attachments: attachments.map((file) => without_bytes(file, "url")) } : {}) }))
          for (const [index, attachment] of attachments.entries()) result.push(view.media(message,
            `${part.id}:file:${index}`, attachment.url, attachment.mime, attachment.filename))
        }
        return result
      }).concat(notice)
    })
  }
  function native_requests(view) {
    const result = []
    for (const request of pending.values()) {
      if (request.sessionID !== view.session_id) continue
      if (request.kind === "approval") result.push(view.pending("approval", request, { decisions: [
        { id: "once", label: "Allow once", value: "once" },
        { id: "always", label: "Allow and save", value: "always" },
        { id: "reject", label: "Deny", value: "reject" },
      ], detail: request }, typeof client.postSessionIdPermissionsPermissionId === "function"))
      else result.push(view.pending("choice", request, { questions: (request.questions ?? []).map((question, index) => ({
        id: String(index), label: question.header ?? "", prompt: question.question, multiple: question.multiple === true,
        options: (question.options ?? []).map((option) => ({ label: option.label, value: option.label, description: option.description })),
        allow_other: question.custom !== false,
      })) }, false, "native_plugin_client_has_no_question_response_route"))
    }
    return result
  }
  function capture(view, reset = false) {
    if (view.closed || !view.messages) return
    if (!root(view.session_id)) { view.fail("native_session_source_unavailable"); return }
    try {
      if (reset) view.reset()
      const features = ["text", "markdown", "reasoning", "tools", "image", "audio", "video", "file", "resources"].map((id) => feature(id))
      features.push(...["input_text", "input_image", "input_audio", "input_file"].map((id) => feature(id, typeof client.session.promptAsync === "function")))
      features.push(feature("approval", typeof client.postSessionIdPermissionsPermissionId === "function"),
        feature("choice", false, "native_plugin_client_has_no_question_response_route"),
        feature("form", false, "native_plugin_client_has_no_form_route"),
        feature("widgets", false, "native_plugin_client_has_no_mcp_app_route"))
      view.publish(native_records(view), native_requests(view), {
        history_complete: true, history_coverage: view.history_coverage, features,
        ...(needs_sign_in(view) ? { input_available: false, input_reason: "sign_in_required" }
          : busy.get(view.session_id) || ending.has(view.session_id) || interrupted.has(view.session_id)
            ? { input_available: false, input_reason: "native_turn_busy" }
          : native.context(view.session_id) ? { input_available: true }
          : { input_available: false, input_reason: "native_turn_context_unavailable" }),
      }, reset)
    } catch (error) {
      if (!reset && error?.message === "native_chat_resource_capacity") { capture(view, true); return }
      view.fail(error?.message === "native_chat_resource_capacity" ? error.message : "native_chat_projection_unavailable")
    }
  }
  function set_idle(id) {
    busy.set(id, false)
    asked_model.delete(id)
    if (interrupted.get(id) === "asked") interrupted.delete(id)
  }
  function set_busy(id, value) {
    if (value) busy.set(id, value)
    else set_idle(id)
    for (const view of [...owner.views.values()]) if (view.session_id === id) capture(view)
  }
  // What OpenCode has not reported of a turn when it answers another request
  // does not come.
  async function await_reports() {
    try { await client.session.status({ throwOnError: true }) } catch { /* It has had the time all the same. */ }
  }
  // OpenCode reports a failure right after it is idle.
  async function await_failure(id, message_id) {
    await await_reports()
    if (ending.get(id) !== message_id) return
    ending.delete(id)
    for (const view of [...owner.views.values()]) if (view.session_id === id) capture(view)
  }
  // What a tool of the host does cannot be taken back. OpenCode, and with it the
  // model, has to know of it before the answer ends. The request names no answer:
  // when this one has ended by itself meanwhile, OpenCode ends whatever it does
  // then. So it is given nothing until it has dealt with the request.
  async function end_answer(id) {
    if (interrupted.get(id) !== "asked" || busy.get(id) !== true || !asked_model.has(id) ||
        [...calls.values()].some(({ session_id, refused }) => session_id === id && !refused)) return
    interrupted.set(id, "told")
    try { await client.session.abort({ path: { id }, throwOnError: true }) } catch { /* The answer goes on. */ }
    await await_reports()
    interrupted.delete(id)
    for (const view of [...owner.views.values()]) if (view.session_id === id) capture(view)
  }
  function update(event) {
    const value = event?.properties
    const id = value?.sessionID ?? value?.info?.sessionID ?? value?.part?.sessionID ?? value?.info?.id
    if (!identity(id)) return
    if (event.type === "session.deleted") {
      latest.delete(id)
      reverts.delete(id)
      busy.delete(id)
      ending.delete(id)
      interrupted.delete(id)
      for (const [call_id, { session_id }] of calls) if (session_id === id) calls.delete(call_id)
      for (const held of [writing, failures, pending])
        for (const [key, { sessionID }] of held) if (sessionID === id) held.delete(key)
      for (const view of owner.views.values()) if (view.session_id === id) view.fail("native_session_deleted")
      return
    }
    const last = latest.get(id)
    const unfinished = last?.role === "assistant" && !last.completed
    if (event.type === "session.status") {
      const idle = value.status?.type === "idle"
      if (idle && busy.get(id) && unfinished && !failures.has(last.id) && !ending.has(id)) {
        ending.set(id, last.id)
        void await_failure(id, last.id)
      }
      if (idle) set_idle(id)
      else busy.set(id, true)
    }
    let reset = false
    if (["session.created", "session.updated"].includes(event.type) && value.info?.id === id && !value.info.parentID) {
      const revert = copy(value.info.revert ?? null)
      reset = JSON.stringify(reverts.get(id) ?? null) !== JSON.stringify(revert)
      reverts.set(id, revert)
    }
    if (event.type === "session.error") {
      // An answer that fails gets its own error and its end after this event.
      // A message without an answer, for example because OpenCode does not know
      // the model, has only this event, and a stack trace in a second one. So
      // has an answer that failed before the model was asked for it: OpenCode is
      // idle then and leaves it as it is. While it has only been asked, it has
      // not begun another one.
      if (unfinished && busy.get(id) === true) ending.set(id, last.id)
      else {
        if ((unfinished || last?.role === "user") && reported(value.error) && !failures.has(last.id))
          failures.set(last.id, { sessionID: id, error: copy(value.error) })
        ending.delete(id)
      }
      if (busy.get(id) === "asked") set_idle(id)
    }
    const of_message = event.type.startsWith("message.") && identity(message_of(value))
    // A piece whose beginning is unknown has no place in the text that a view has
    // read. The complete part brings it.
    if (event.type === "message.part.delta" && typeof writing.get(value.partID)?.[value.field] !== "string") return
    if (of_message) remember(id, event)
    if (event.type === "message.part.updated" && ["completed", "error"].includes(value.part.state?.status) &&
        !calls.get(value.part.callID)?.refused) calls.delete(value.part.callID)
    void end_answer(id)
    if (["permission.updated", "permission.asked", "question.asked"].includes(event.type) && identity(value.id))
      pending.set(value.id, { ...copy(value), kind: event.type.startsWith("permission.") ? "approval" : "choice" })
    if (["permission.replied", "question.replied", "question.rejected"].includes(event.type)) pending.delete(value.requestID ?? value.permissionID ?? value.id)
    for (const view of [...owner.views.values()]) {
      if (view.session_id !== id) continue
      if (of_message && view.messages) apply(view.messages, copy(event))
      else if (of_message) view.missed.push(copy(event))
      capture(view, reset)
    }
  }
  return {
    views: owner.views,
    async list() {
      try {
        const reason = await native.ensure_conversation()
        if (reason) return { available: false, reason }
      } catch { return { available: false, reason: "native_session_creation_failed" } }
      const id = native.selected() ?? native.sessions()[0]
      return root(id) ? { available: true, candidates: [{ id, title: "" }], more: false, cursor: "" }
        : { available: false, reason: "native_session_source_unavailable" }
    },
    async open(request, emit) {
      if (owner.disposed || !root(request.conversation_id)) return
      const view = new Rich_view(owner, request.stream_id, request.conversation_id, emit)
      // What happens while the messages are read is applied to them afterwards.
      view.missed = [...writing.values()].filter(({ sessionID }) => sessionID === view.session_id)
        .map((part) => ({ type: "message.part.updated", properties: { part: copy(part) } }))
      owner.views.set(view.id, view)
      try {
        const [response, selected, status] = await Promise.all([
          client.session.messages({ path: { id: view.session_id }, query: { limit: history_window }, throwOnError: true }),
          client.session.get({ path: { id: view.session_id }, throwOnError: true }),
          client.session.status({ throwOnError: true }),
        ])
        if (view.closed || response.error || !Array.isArray(response.data) || selected.error ||
            selected.data?.id !== view.session_id || selected.data.parentID || status.error) { view.close(); return }
        if (!reverts.has(view.session_id)) reverts.set(view.session_id, copy(selected.data.revert ?? null))
        if (!busy.has(view.session_id)) busy.set(view.session_id, (status.data?.[view.session_id]?.type ?? "idle") !== "idle")
        // The host of a confined program has what was said before this launch.
        const earlier = native.last_earlier_message()
        view.messages = new Map(response.data.filter(({ info }) => info.id > earlier).map(({ info, parts }) =>
          [info.id, { info, parts: new Map(parts.map((part) => [part.id, part])) }]))
        for (const event of view.missed.splice(0)) apply(view.messages, event)
        view.history_coverage = response.data.length < history_window || view.messages.size < response.data.length ? "complete" : "retained_window"
      } catch { view.close(); return }
      view.submit = async (request, signal, mark) => {
        const context = native.context(view.session_id)
        const generation = native.generation(view.session_id)
        if (view.closed || !root(view.session_id) || !context) return view.response(unavailable("native_turn_context_unavailable"))
        if (needs_sign_in(view)) return view.response(unavailable("sign_in_required"))
        const [session, status] = await Promise.all([
          client.session.get({ path: { id: view.session_id }, signal, throwOnError: true }),
          client.session.status({ signal, throwOnError: true }),
        ])
        if (view.closed || native.generation(view.session_id) !== generation || session.error || session.data?.id !== view.session_id || session.data.parentID || status.error ||
            [...pending.values()].some((item) => item.sessionID === view.session_id)) return view.response(rejected("native_state_changed"))
        // OpenCode ends a turn shortly after its last answer is complete.
        if ((status.data?.[view.session_id]?.type ?? "idle") !== "idle" || busy.get(view.session_id) === "asked" ||
            interrupted.has(view.session_id))
          return view.response(rejected("native_turn_busy"))
        let parts
        try { parts = await native_inputs(request.inputs, signal) }
        catch (error) { return view.response(rejected(error?.message?.startsWith("native_input_") ? error.message : "native_input_unavailable")) }
        if (view.closed || native.generation(view.session_id) !== generation || !root(view.session_id))
          return view.response(unavailable("native_state_changed"))
        if (request.note) parts.unshift({ type: "text", text: request.note, synthetic: true })
        mark()
        // OpenCode confirms a message before it reports the turn.
        set_busy(view.session_id, "asked")
        let taken = false
        try {
          const result = await client.session.promptAsync({ path: { id: view.session_id }, body: { ...context, parts }, signal, throwOnError: true })
          taken = !result.error
        } finally {
          if (!taken && busy.get(view.session_id) === "asked") set_busy(view.session_id, false)
        }
        return view.response(taken ? accepted(request.operation_id) : { disposition: "uncertain", reason: "native_prompt_receipt_invalid" })
      }
      view.interrupt = async (request) => {
        const id = view.session_id
        if (view.closed || !busy.get(id)) return view.response(unavailable("native_turn_idle"))
        // OpenCode ends nothing while it has not yet begun the turn.
        if (!interrupted.has(id)) interrupted.set(id, "asked")
        void end_answer(id)
        return view.response(accepted(request.operation_id))
      }
      view.respond = async (request, signal, mark) => {
        const held = view.requests.get(request.request_id)
        const source = view.native_requests.get(request.request_id)
        if (view.closed || !held || held.revision !== request.revision || !source || source.kind !== "approval" ||
            !pending.has(source.native.id) || !held.response_available) return view.response(rejected("native_request_resolved"))
        const decision = request.kind === "cancel" ? "reject" : request.response.decision
        if (!["once", "always", "reject"].includes(decision)) return view.response(rejected("native_approval_invalid"))
        mark()
        try {
          const result = await client.postSessionIdPermissionsPermissionId({
            path: { id: view.session_id, permissionID: source.native.id }, body: { response: decision }, signal, throwOnError: true,
          })
          return view.response(!result.error && result.data === true ? accepted(source.native.id)
            : { disposition: "uncertain", reason: "native_approval_receipt_invalid" })
        } catch (error) {
          if (["BadRequest", "NotFoundError"].includes(error?.name) && object(error.data))
            return view.response(rejected("native_approval_rejected"))
          throw error
        }
      }
      view.capture = (reset) => capture(view, reset)
      return { view, result: { available: true, stream_id: view.id, conversation_id: view.session_id,
        title: "", features: [], input_available: false, input_reason: "native_history_loading" }, start: () => capture(view, true) }
    },
    event: update,
    // OpenCode asks for a title beside the first answer, while that one loads.
    before_model(session_id, agent) {
      if (agent === "title") return
      asked_model.add(session_id)
      void end_answer(session_id)
    },
    // Throws when the host's tool is not to be run.
    before_tool(session_id, call_id) {
      if (!native.confined) return
      const refused = interrupted.has(session_id)
      calls.set(call_id, { session_id, refused })
      if (refused) throw new Error("The answer was ended before this call. Nothing was done.")
    },
    context_changed(id) {
      for (const view of owner.views.values()) if (view.session_id === id) capture(view)
    },
    dispose() {
      owner.disposed = true
      for (const view of [...owner.views.values()]) view.fail("native_runtime_closed")
      writing.clear(); latest.clear(); failures.clear(); pending.clear(); reverts.clear()
      interrupted.clear(); asked_model.clear(); calls.clear()
    },
  }
}

function current_locations(rows, location) {
  const result = new Map()
  let current = location && { directory: location.directory }
  for (const row of [...rows].reverse()) {
    result.set(row.id, current)
    if (row.type === "location-switched") current = row.previous?.location && { directory: row.previous.location.directory }
  }
  return result
}

export function create_tui_chat(context, selection) {
  const { client, data } = context
  if (typeof data?.session?.message?.list !== "function" || typeof data?.session?.message?.get !== "function") return
  const owner = { views: new Map(), disposed: false }
  const session = (id) => {
    const value = data.session.get(id)
    return value?.id === id && !value.parentID ? value : undefined
  }
  const known = (id) => id === selection() || [...owner.views.values()].some((view) => view.session_id === id)
  const apps = (location) => Boolean(location && data.location?.flag?.("mcp_apps", location) &&
    typeof client.experimental?.mcp?.app?.resource === "function" && typeof client.experimental?.mcp?.app?.call === "function")

  async function load_widget(view, row, part, location) {
    const origin = part.state.metadata?.mcpApp
    if (!origin) return
    const key = `${row.id}\0${part.id}`
    if (view.widgets.has(key) || view.loading_widgets.has(key) || view.widget_failures.has(key)) return
    if (!apps(location) || !identity(origin.server) || !identity(origin.tool) ||
        typeof origin.resourceUri !== "string" || !origin.resourceUri.startsWith("ui://")) {
      view.widget_failures.set(key, "native_app_origin_or_capability_unavailable")
      return
    }
    const generation = view.generation
    const loading = { generation }
    view.loading_widgets.set(key, loading)
    try {
      const response = await client.experimental.mcp.app.resource({ server: origin.server, location,
        sessionID: view.session_id, uri: origin.resourceUri })
      if (view.closed || generation !== view.generation) return
      if (response?.location?.directory !== location.directory ||
          response.data?.server !== origin.server || response.data.uri !== origin.resourceUri) throw new Error("native_app_resource_unavailable")
      const content = response.data.contents?.find((item) => item.uri === origin.resourceUri) ?? response.data.contents?.[0]
      if (!content || content.mimeType !== undefined && !content.mimeType.startsWith("text/html")) throw new Error("native_app_resource_unavailable")
      let html
      if (content.type === "text" && typeof content.text === "string") html = Buffer.from(content.text, "utf8")
      if (content.type === "blob" && typeof content.blob === "string" && Buffer.from(content.blob, "base64").toString("base64") === content.blob) html = Buffer.from(content.blob, "base64")
      if (!html) throw new Error("native_app_resource_unavailable")
      const resource = view.resource(html, content.mimeType ?? "text/html;profile=mcp-app")
      const descriptor = { tool_input: part.state.input, tool_result: {
        content: origin.content ?? [], structuredContent: origin.structuredContent, _meta: origin.meta,
      }, metadata: content._meta ?? {}, csp: content._meta?.ui?.csp ?? {}, permissions: content._meta?.ui?.permissions ?? {},
      action_names: ["tools/call", "resources/read"], capabilities: { tools: { call: true }, resources: { read: true } }, native_family: "opencode_mcp" }
      const value = record(row, `widget:${part.id}`, "widget", "", { tool_call_id: part.id,
        widget: { id: randomBytes(16).toString("hex"), tool_call_id: part.id, resource, data: descriptor } })
      if (bytes(descriptor) > max_data_bytes) {
        value.data_resource = view.resource(JSON.stringify(descriptor), "application/json")
        value.widget.data = { action_names: descriptor.action_names, capabilities: descriptor.capabilities, native_family: descriptor.native_family }
      }
      view.widgets.set(key, { record: value, origin: copy(origin), location: { ...location }, generation })
      capture(view)
    } catch {
      if (!view.closed && generation === view.generation) view.widget_failures.set(key, "native_app_resource_unavailable")
    }
    finally {
      if (view.loading_widgets.get(key) === loading) view.loading_widgets.delete(key)
      if (!view.closed && generation === view.generation && view.widget_failures.has(key)) capture(view)
    }
  }

  function records(view, rows, selected) {
    const locations = current_locations(rows, selected.location)
    return rows.flatMap((original) => {
      const row = copy(original)
      if (!identity(row.id)) throw new Error("native_message_identity")
      row.role = row.type === "assistant" ? "assistant" : row.type === "user" ? "user" : "system"
      // The end of a turn.
      if (row.type === "idle") return []
      if (row.type !== "assistant") {
        const result = []
        if (typeof row.text === "string") result.push(record(row, "text", "markdown", row.text))
        for (const [index, file] of (row.files ?? []).entries()) result.push(view.media(row, `file:${index}`,
          `data:${file.mime};base64,${file.data}`, file.mime, file.name))
        if (!result.length) result.push(view.data(record(row, "native", "tool_result", "", { label: label(row.type) }), row))
        return result
      }
      const result = []
      for (const [index, part] of row.content.entries()) {
        const state = row.error ? "failed" : row.time?.completed ? "completed" : "in_progress"
        if (part.type === "text" || part.type === "reasoning") {
          result.push(view.data(record(row, `${part.type}:${index}`, part.type === "text" ? "markdown" : "reasoning", part.text,
            { state }), part.native ? { native: part.native } : {}))
          continue
        }
        if (part.type !== "tool") {
          result.push(view.data(record(row, `block:${index}`, "tool_result"), part)); continue
        }
        const call = record(row, `tool:${part.id}`, "tool_call", "", { tool_call_id: part.id, label: label(part.name),
          state: part.state.status === "error" ? "failed" : part.state.status === "completed" ? "completed" : "in_progress" })
        result.push(view.data(call, { input: part.state.input, metadata: part.state.metadata ?? {}, native: part.native ?? {} }))
        if (part.state.status === "completed" || part.state.status === "error") {
          const key = `${row.id}\0${part.id}`
          const held = view.widgets.get(key)
          if (held && (JSON.stringify(held.origin) !== JSON.stringify(part.state.metadata?.mcpApp) ||
              held.location.directory !== locations.get(row.id)?.directory)) throw new Error("native_widget_origin_changed")
          if (!view.widgets.has(key)) void load_widget(view, row, part, locations.get(row.id))
          const content = part.state.content ?? []
          result.push(view.data(record(row, `result:${part.id}`, "tool_result", "", {
            tool_call_id: part.id, state: call.state, label: label(part.name) }),
            { ...part.state, ...(content.length ? { content: content.map((item) => without_bytes(item, "uri")) } : {}),
              ...(view.widget_failures.has(key) ? { app_unavailable_reason: view.widget_failures.get(key) } : {}) }))
          for (const [ordinal, item] of content.entries()) {
            if (item.type === "text") result.push(record(row, `result:${part.id}:${ordinal}`, "markdown", item.text, { tool_call_id: part.id }))
            if (item.type === "file") result.push(view.media(row, `result:${part.id}:${ordinal}`, item.uri, item.mime, item.name))
          }
          if (view.widgets.has(key)) result.push(copy(view.widgets.get(key).record))
        }
      }
      return result
    })
  }

  function requests(view) {
    const result = []
    const family = [view.session_id, ...(data.session.family?.(view.session_id) ?? [])]
    for (const id of family) {
      for (const permission of data.session.permission?.list?.(id) ?? []) {
        if (permission.sessionID !== id || !identity(permission.id)) continue
        result.push(view.pending("approval", permission, { decisions: [
          { id: "once", label: "Allow once", value: "once" },
          ...(permission.save?.length ? [{ id: "always", label: "Allow and save", value: "always" }] : []),
          { id: "reject", label: "Deny", value: "reject" },
        ], detail: copy(permission) }, typeof client.permission?.reply === "function"))
      }
      for (const form of data.session.form?.list?.(id) ?? []) {
        if (form.sessionID !== id || !identity(form.id) || !Array.isArray(form.fields)) continue
        const normalized = schema_form(form)
        result.push(view.pending("form", form, { schema: normalized.schema, ui_schema: normalized.ui_schema,
          initial_value: normalized.initial_value }, typeof client.session.form?.reply === "function" && typeof client.session.form?.cancel === "function"))
        for (const field of normalized.external) result.push(view.pending("url", form, { url: field.url }, false,
          "native_url_completion_is_external", field.key))
      }
    }
    return result
  }

  function capture(view, reset = false) {
    if (view.closed || owner.disposed) return
    const selected = session(view.session_id)
    if (!selected) { view.fail("native_session_unavailable"); return }
    try {
      const rows = data.session.message.list(view.session_id)
      if (!Array.isArray(rows)) throw new Error("native_message_window_unavailable")
      // These reads run inside the native TUI's reactive selection effect too.
      // Its hydration and loaded-window replacement therefore notify us without
      // starting a second history reader or sampling on a timer.
      const loading = data.session.message.loading?.(view.session_id) === true
      const features = ["text", "markdown", "reasoning", "tools", "image", "audio", "video", "file", "resources", "url"].map((id) => feature(id))
      features.push(...["input_text", "input_image", "input_audio", "input_file"].map((id) => feature(id, typeof client.session.prompt === "function")),
        feature("approval", typeof data.session.permission?.list === "function" && typeof client.permission?.reply === "function"),
        feature("form", typeof data.session.form?.list === "function" && typeof client.session.form?.reply === "function" && typeof client.session.form?.cancel === "function"),
        feature("widgets", apps(selected.location), "native_mcp_apps_disabled_or_unavailable"))
      const state = { history_complete: !loading, history_coverage: "retained_window", features,
        input_available: typeof client.session.prompt === "function", ...(!client.session.prompt ? { input_reason: "native_prompt_unavailable" } : {}) }
      if (reset) view.reset()
      const content = records(view, rows, selected)
      if (loading && !rows.length) state.input_available = false, state.input_reason = "native_history_loading"
      view.publish(content, requests(view), state, reset)
    } catch (error) {
      if (!reset && ["native_chat_resource_capacity", "native_widget_origin_changed"].includes(error?.message)) { capture(view, true); return }
      view.fail(error?.message === "native_chat_resource_capacity" ? error.message : "native_chat_projection_unavailable")
    }
  }

  function current_request(view, request) {
    const held = view.requests.get(request.request_id)
    const native = view.native_requests.get(request.request_id)
    if (!held || !native || held.revision !== request.revision || !held.response_available) return
    const collection = native.kind === "approval" ? data.session.permission?.list?.(native.native.sessionID) : data.session.form?.list?.(native.native.sessionID)
    if (!collection?.some((item) => item.id === native.native.id)) return
    return native
  }

  return {
    views: owner.views,
    list() {
      const id = selection()
      const selected = session(id)
      return selected ? { available: true, candidates: [{ id, title: label(selected.title ?? selected.name ?? "") }], more: false, cursor: "" }
        : { available: false, reason: "native_session_unavailable" }
    },
    async open(request, emit) {
      if (owner.disposed || !known(request.conversation_id) || !session(request.conversation_id)) return
      const view = new Rich_view(owner, request.stream_id, request.conversation_id, emit)
      owner.views.set(view.id, view)
      view.submit = async (request, signal, mark) => {
        if (view.closed || !session(view.session_id)) return view.response(unavailable("native_session_unavailable"))
        // The prompt is one text, in which a note would be the person's words.
        if (request.note) return view.response(rejected("native_note_unavailable"))
        let parts
        try { parts = await native_inputs(request.inputs, signal) }
        catch (error) { return view.response(rejected(error?.message?.startsWith("native_input_") ? error.message : "native_input_unavailable")) }
        if (view.closed || !session(view.session_id)) return view.response(unavailable("native_session_unavailable"))
        const text = parts.filter((item) => item.type === "text").map((item) => item.text).join("\n")
        const files = parts.filter((item) => item.type === "file").map((item) => ({ uri: item.url, name: item.filename }))
        mark()
        const result = await client.session.prompt({ sessionID: view.session_id, text, ...(files.length ? { files } : {}), delivery: "queue", resume: true }, { signal })
        return view.response(result?.sessionID === view.session_id && result.type === "user" && identity(result.id)
          ? accepted(result.id) : { disposition: "uncertain", reason: "native_prompt_receipt_invalid" })
      }
      view.respond = async (request, signal, mark) => {
        const held = current_request(view, request)
        if (view.closed || !held) return view.response(rejected("native_request_resolved"))
        const id = held.native.id
        try {
          if (held.kind === "approval") {
            const decision = request.kind === "cancel" ? "reject" : request.response.decision
            const allowed = decision === "once" || decision === "reject" || decision === "always" && held.native.save?.length
            if (!allowed) return view.response(rejected("native_approval_invalid"))
            mark()
            await client.permission.reply({ sessionID: held.native.sessionID, requestID: id, decision }, { signal })
          } else {
            mark()
            if (request.kind === "cancel") await client.session.form.cancel({ sessionID: held.native.sessionID, formID: id }, { signal })
            else await client.session.form.reply({ sessionID: held.native.sessionID, formID: id, answer: request.response }, { signal })
          }
          return view.response(accepted(id))
        } catch (error) {
          if (["PermissionNotFoundError", "FormNotFoundError", "FormAlreadySettledError", "FormInvalidAnswerError"].includes(error?._tag)) return view.response(rejected("native_request_rejected"))
          throw error
        }
      }
      view.app_action = async (request, signal, mark) => {
        const generation = view.generation
        const widget = [...view.widgets.values()].find((item) => item.record.id === request.record_id)
        const displayed = view.records.get(request.record_id)
        if (view.closed || !widget || !displayed?.widget || displayed.widget.id !== widget.record.widget.id ||
            widget.generation !== view.generation || widget.record.message_id !== request.message_id ||
            widget.record.widget.id !== request.widget_id || widget.record.tool_call_id !== request.tool_call_id ||
            widget.record.widget.resource.id !== request.resource_id || widget.record.widget.resource.version !== request.resource_version ||
            !apps(widget.location)) return view.response(unavailable("native_widget_retired"))
        const parameters = { server: widget.origin.server, location: widget.location, sessionID: view.session_id }
        let response
        if (request.name === "tools/call" && identity(request.arguments.name) && object(request.arguments.arguments)) {
          mark()
          response = await client.experimental.mcp.app.call({ ...parameters, name: request.arguments.name,
            arguments: request.arguments.arguments }, { signal })
        } else if (request.name === "resources/read" && typeof request.arguments.uri === "string" && request.arguments.uri.length <= 8192) {
          mark()
          response = await client.experimental.mcp.app.resource({ ...parameters, uri: request.arguments.uri }, { signal })
        } else return view.response(rejected("native_app_action_invalid"))
        if (response?.location?.directory !== widget.location.directory || !object(response.data) ||
            request.name === "resources/read" && (response.data.server !== widget.origin.server || response.data.uri !== request.arguments.uri))
          return view.response({ disposition: "uncertain", reason: "native_app_receipt_invalid" })
        return view.response(accepted(undefined, response.data), generation)
      }
      view.capture = (reset) => capture(view, reset)
      const selected = session(view.session_id)
      return { view, result: { available: true, stream_id: view.id, conversation_id: view.session_id,
        title: label(selected.title ?? selected.name ?? ""), features: [], input_available: false,
        input_reason: "native_history_loading" }, start: () => capture(view, true) }
    },
    capture() {
      // Read the selected native window even before a view opens so this
      // integration's Solid effect tracks hydration of that exact collection.
      const id = selection()
      if (identity(id)) {
        data.session.message.list(id)
        data.session.message.loading?.(id)
        data.session.permission?.list?.(id)
        data.session.form?.list?.(id)
      }
      for (const view of owner.views.values()) capture(view)
    },
    event(event) {
      if (owner.disposed) return
      const id = event?.data?.sessionID ?? event?.data?.form?.sessionID
      for (const view of [...owner.views.values()]) {
        if (["server.connected", "server.disconnected"].includes(event?.type)) { view.fail("native_connection_generation_changed"); continue }
        if (event?.type === "session.deleted" && id === view.session_id) { view.fail("native_session_deleted"); continue }
        if (event?.type?.startsWith("mcp.")) { capture(view, true); continue }
        if (id === view.session_id || (data.session.family?.(view.session_id) ?? []).includes(id)) capture(view, event.type.startsWith("session.revert."))
      }
    },
    dispose() {
      owner.disposed = true
      for (const view of [...owner.views.values()]) view.fail("native_runtime_closed")
    },
  }
}

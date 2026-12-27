import { constants } from "node:buffer"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { unlinkSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { createServer } from "node:net"

// A chat request is as long as what a person sends. The runtime holds no longer
// text than this, so nothing beyond it is kept.
const max_request_bytes = constants.MAX_STRING_LENGTH
const max_sessions = 128
const max_receipts = 256
const max_chat_streams = 128
const max_retired_correlations = 256
const operation_timeout_ms = 4000

export const wake_identity = (value) => typeof value === "string" &&
  value.length > 0 && value.length <= 256 && !/[\x00-\x20]/.test(value)

export const wake_unavailable = (reason) => ({ available: false, reason })

// Both native plugin contracts share one launch-owned transport. Mailbox
// receipts keep their instance lifetime; human receipts belong to a watched
// stream. Only the native implementation decides when submission is possible.
export async function create_wake_bridge(native, registration_file) {
  if (!registration_file) return
  const token = randomBytes(32).toString("hex")
  const instance_id = randomBytes(16).toString("hex")
  const correlations = new Map()
  const retired_correlations = new Set()
  const receipts = new Map()
  const submitting = new Set()
  const sockets = new Set()
  const operations = new Map()
  const rich_submissions = new Map()
  const rich_streams = new Map()
  const rich_retired = new Set()
  const rich_operations = new Set()
  let disposed = false
  let registered = false
  function unregister() {
    if (!registered) return
    registered = false
    process.off("exit", unregister)
    // Only the bridge that exclusively created this launch's file owns it.
    try { unlinkSync(registration_file) } catch {}
  }

  function readiness(session_id) {
    if (disposed) return wake_unavailable("provider_disposed")
    if (submitting.has(session_id) || rich_submissions.has(session_id)) return wake_unavailable("provider_busy")
    return native.inspect(session_id)
  }

  function authenticated(request) {
    return request && request.instance_id === instance_id &&
        typeof request.token === "string" && /^[a-f0-9]{64}$/.test(request.token) &&
        timingSafeEqual(Buffer.from(request.token), Buffer.from(token)) &&
        wake_identity(request.provider_session_id) && /^[a-f0-9]{32}$/.test(request.transition_nonce ?? "")
  }

  const rich_authority = (request) => `${request.instance_id}\0${request.provider_session_id}\0${request.transition_nonce}`
  function write_rich(socket, value) {
    const bytes = `${JSON.stringify(value)}\n`
    if (Buffer.byteLength(bytes, "utf8") > 16 * 1024 * 1024 || socket.writableLength + Buffer.byteLength(bytes, "utf8") > 16 * 1024 * 1024) {
      socket.destroy()
      return false
    }
    socket.write(bytes)
    return true
  }

  async function rich_dispatch(request, socket, clear_deadline) {
    if (!authenticated(request) || !native.rich || !request.payload || typeof request.payload !== "object" || Array.isArray(request.payload)) {
      socket.end(`${JSON.stringify({ result: { available: false, reason: "native_chat_bridge_unavailable" } })}\n`)
      return
    }
    const payload = request.payload
    if (request.operation === "chat-list") {
      socket.end(`${JSON.stringify({ result: await native.rich.list(payload) })}\n`)
      return
    }
    if (!/^[a-f0-9]{32}$/.test(payload.stream_id ?? "")) { socket.destroy(); return }
    if (request.operation === "chat-open") {
      if (rich_streams.size >= max_chat_streams || rich_retired.size + rich_streams.size >= 4096 ||
          rich_streams.has(payload.stream_id) || rich_retired.has(payload.stream_id)) {
        socket.end('{"result":{"available":false,"reason":"native_chat_stream_capacity"}}\n')
        return
      }
      // Reserve before native acquisition. EOF cannot leave an invisible view
      // alive or let the same stream identity be reacquired after retirement.
      const held = { authority: rich_authority(request), socket, view: undefined, receipts: new Map(), pending: 0, closed: false }
      rich_streams.set(payload.stream_id, held)
      socket.once("close", () => {
        held.closed = true
        held.view?.close()
        rich_streams.delete(payload.stream_id)
        rich_retired.add(payload.stream_id)
      })
      let active = false
      const queued = []
      let queued_bytes = 0
      const opened = await native.rich.open(payload, (value) => {
        if (held.closed) return
        if (active) {
          write_rich(socket, value)
          if (value.unavailable) socket.end()
          return
        }
        queued_bytes += Buffer.byteLength(JSON.stringify(value), "utf8")
        if (queued_bytes > 16 * 1024 * 1024) { socket.destroy(); return }
        queued.push(value)
      })
      held.view = opened?.view
      if (held.closed || !opened?.result?.available) {
        held.view?.close()
        socket.end('{"result":{"available":false,"reason":"native_session_unavailable"}}\n')
        return
      }
      clear_deadline()
      socket.unref()
      if (!write_rich(socket, { result: opened.result })) return
      active = true
      for (const value of queued) {
        if (!write_rich(socket, value)) return
        if (value.unavailable) { socket.end(); return }
      }
      opened.start()
      return
    }
    const held = rich_streams.get(payload.stream_id)
    if (!held || held.closed || held.authority !== rich_authority(request)) {
      socket.end(`${JSON.stringify({ result: request.operation === "chat-resource"
        ? { available: false, reason: "native_chat_closed" }
        : { disposition: "unavailable", reason: "native_chat_closed" } })}\n`)
      return
    }
    if (request.operation === "chat-resource") {
      const result = await held.view.read_resource(payload)
      write_rich(socket, result)
      socket.end()
      return
    }
    const method = { "chat-submit": "submit", "chat-respond": "respond", "chat-app-action": "app_action",
      "chat-interrupt": "interrupt" }[request.operation]
    if (!method || typeof held.view[method] !== "function" || !/^[a-f0-9]{32}$/.test(payload.operation_id ?? "")) {
      socket.end('{"result":{"disposition":"rejected","reason":"native_chat_operation_invalid"}}\n')
      return
    }
    const digest = createHash("sha256").update(JSON.stringify([request.operation, payload])).digest("hex")
    const prior = held.receipts.get(payload.operation_id)
    if (prior) {
      socket.end(`${JSON.stringify(prior.digest === digest ? prior.result : {
        result: { disposition: "rejected", reason: "native_chat_operation_conflict" },
      })}\n`)
      return
    }
    if (held.receipts.size >= 1024 || held.pending >= 32) {
      socket.end('{"result":{"disposition":"unavailable","reason":"native_chat_operation_capacity"}}\n')
      return
    }
    const entry = { digest, result: { result: { disposition: "uncertain", reason: "native_chat_operation_in_flight" } } }
    held.receipts.set(payload.operation_id, entry)
    ++held.pending
    const session_id = held.view.session_id
    if (method === "submit") rich_submissions.set(session_id, (rich_submissions.get(session_id) ?? 0) + 1)
    let dispatched = false
    const controller = new AbortController()
    rich_operations.add(controller)
    const timer = setTimeout(() => controller.abort(), 60000)
    try {
      entry.result = await held.view[method](payload, controller.signal, () => {
        if (disposed || held.closed || controller.signal.aborted) throw new Error("native_chat_closed")
        dispatched = true
      })
    } catch {
      entry.result = { result: { disposition: dispatched ? "uncertain" : "unavailable",
        reason: dispatched ? "native_chat_dispatch_uncertain" : "native_chat_operation_unavailable" } }
    } finally {
      clearTimeout(timer)
      rich_operations.delete(controller)
      --held.pending
      if (method === "submit") {
        const count = rich_submissions.get(session_id) - 1
        if (count) rich_submissions.set(session_id, count)
        else rich_submissions.delete(session_id)
      }
    }
    write_rich(socket, entry.result)
    socket.end()
  }

  async function dispatch(request) {
    if (!authenticated(request)) return { error: "invalid_binding" }
    const session_id = request.provider_session_id
    const correlation = correlations.get(session_id)
    if ((correlation && correlation !== request.transition_nonce) ||
        retired_correlations.has(`${session_id}\0${request.transition_nonce}`)) {
      return request.operation === "inspect" ? wake_unavailable("provider_correlation_changed") : {
        disposition: "unavailable", reason: "provider_correlation_changed",
      }
    }
    if (request.operation !== "inspect" &&
        (request.operation !== "notify" || !wake_identity(request.notification_id) ||
         typeof request.instruction !== "string" || !request.instruction.trim() ||
         Buffer.byteLength(request.instruction, "utf8") > 16384)) return { error: "invalid_request" }
    const id = request.notification_id
    const key = `${session_id}\0${id}`
    const previous = receipts.get(key)
    if (previous && request.operation !== "inspect") return previous
    const ready = readiness(session_id)
    if (!correlation && request.operation === "inspect" && ready.reason !== "provider_session_unavailable") {
      if (correlations.size >= max_sessions || retired_correlations.size >= max_retired_correlations) return wake_unavailable("provider_session_capacity")
      correlations.set(session_id, request.transition_nonce)
    }
    if (request.operation === "inspect") return ready
    if (!ready.available) return {
      disposition: ready.reason === "provider_busy" || ready.reason === "provider_awaiting_input"
        ? "deferred" : "unavailable", reason: ready.reason,
    }
    if (!correlations.has(session_id)) return { disposition: "unavailable", reason: "provider_inspection_required" }
    // Eviction would allow a retried notification to start a second turn.
    if (receipts.size >= max_receipts) return { disposition: "unavailable", reason: "provider_receipt_capacity" }
    submitting.add(session_id)
    const controller = new AbortController()
    operations.set(controller, session_id)
    const timer = setTimeout(() => controller.abort(), operation_timeout_ms)
    let submitted = false
    try {
      const result = await native.notify(session_id, request.instruction, controller.signal, () => {
        if (disposed || controller.signal.aborted || correlations.get(session_id) !== request.transition_nonce) {
          throw new Error("Wake was cancelled before submission")
        }
        submitted = true
        receipts.set(key, { disposition: "uncertain", reason: "provider_acceptance_unknown" })
      })
      if (submitted && result?.disposition === "accepted") {
        const accepted = { disposition: "accepted", receipt: `${instance_id}:${id}` }
        receipts.set(key, accepted)
        return accepted
      }
      return submitted ? receipts.get(key) : result
    } catch {
      return submitted ? receipts.get(key) : { disposition: "unavailable", reason: "provider_status_unavailable" }
    } finally {
      clearTimeout(timer)
      operations.delete(controller)
      submitting.delete(session_id)
    }
  }

  const server = createServer((socket) => {
    if (disposed || sockets.size >= 256) { socket.destroy(); return }
    sockets.add(socket)
    let deadline = setTimeout(() => socket.destroy(), operation_timeout_ms + 1000)
    socket.on("error", () => {})
    socket.on("close", () => {
      clearTimeout(deadline)
      sockets.delete(socket)
    })
    const chunks = []
    let byte_count = 0
    let received = false
    socket.on("data", (chunk) => {
      if (received) { socket.destroy(); return }
      if (byte_count + chunk.length > max_request_bytes) { socket.destroy(); return }
      chunks.push(chunk)
      byte_count += chunk.length
      const newline = chunk.indexOf(10)
      if (newline < 0) return
      received = true
      if (newline !== chunk.length - 1) { socket.destroy(); return }
      const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, byte_count)
      chunks.length = 0
      let request
      try { request = JSON.parse(bytes.subarray(0, byte_count - 1).toString("utf8")) }
      catch { socket.destroy(); return }
      if (!request || typeof request !== "object" || Array.isArray(request)) { socket.destroy(); return }
      if (request.version === 2 && request.operation?.startsWith("chat-")) {
        clearTimeout(deadline)
        deadline = setTimeout(() => socket.destroy(), 65000)
        void rich_dispatch(request, socket, () => clearTimeout(deadline)).catch(() => socket.destroy())
        return
      }
      if (byte_count > 32768) { socket.destroy(); return }
      void dispatch(request).then(
        (response) => socket.end(`${JSON.stringify(response)}\n`),
        () => socket.destroy(),
      )
    })
  })
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolve)
    })
    await writeFile(registration_file, JSON.stringify({
      version: 1, port: server.address().port, token, instance_id,
    }), { encoding: "utf8", flag: "wx", mode: 0o600 })
    registered = true
    process.once("exit", unregister)
    server.unref()
  } catch {
    server.close()
    return
  }

  return {
    bound(session_id) {
      return correlations.has(session_id) || submitting.has(session_id)
    },
    revoke(session_id) {
      const correlation = correlations.get(session_id)
      if (correlation) {
        retired_correlations.add(`${session_id}\0${correlation}`)
        correlations.delete(session_id)
      }
      for (const [controller, session] of operations) {
        if (session === session_id) controller.abort()
      }
    },
    async dispose() {
      disposed = true
      for (const controller of operations.keys()) controller.abort()
      for (const controller of rich_operations) controller.abort()
      native.rich?.dispose()
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
      unregister()
      correlations.clear()
      retired_correlations.clear()
      receipts.clear()
      rich_submissions.clear()
      rich_streams.clear()
      rich_retired.clear()
    },
  }
}

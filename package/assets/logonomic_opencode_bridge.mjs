import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { unlinkSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { createServer } from "node:net"

const max_request_bytes = 524288
const max_sessions = 128
const max_receipts = 256
const max_chat_receipts = 1024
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
  const chat_watches = new Map()
  const chat_streams = new Map()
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
    if (submitting.has(session_id)) return wake_unavailable("provider_busy")
    return native.inspect(session_id)
  }

  function authenticated(request) {
    return request && request.instance_id === instance_id &&
        typeof request.token === "string" && /^[a-f0-9]{64}$/.test(request.token) &&
        timingSafeEqual(Buffer.from(request.token), Buffer.from(token)) &&
        wake_identity(request.provider_session_id) && /^[a-f0-9]{32}$/.test(request.transition_nonce ?? "")
  }

  function chat_readiness(session_id) {
    if (disposed || typeof native.chat_inspect !== "function") return wake_unavailable("provider_chat_unavailable")
    return native.chat_inspect(session_id)
  }

  function bind(request) {
    const id = request.provider_session_id
    const current = correlations.get(id)
    if ((current && current !== request.transition_nonce) ||
        retired_correlations.has(`${id}\0${request.transition_nonce}`)) return false
    if (!current) {
      if (correlations.size >= max_sessions || retired_correlations.size >= max_retired_correlations) return false
      correlations.set(id, request.transition_nonce)
    }
    return true
  }

  const chat_key = (request) => `${request.provider_session_id}\0${request.transition_nonce}\0${request.stream_id}`
  function collect_chat_stream(stream) {
    if (stream.closed && stream.pending === 0 && chat_streams.get(stream.key) === stream) {
      chat_streams.delete(stream.key)
      stream.receipts.clear()
      stream.inputs.clear()
    }
  }

  function close_chat_watch(socket) {
    const watch = chat_watches.get(socket)
    if (!watch) return
    chat_watches.delete(socket)
    const stream = watch.stream
    stream.watches.delete(socket)
    if (stream.watches.size) return
    // Admission closes before pending native calls settle. A dispatched call
    // retains its stream object and final/uncertain result through completion.
    stream.closed = true
    collect_chat_stream(stream)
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
    const human = request.operation === "chat-submit"
    if (human) {
      if (!/^[a-f0-9]{32}$/.test(request.message_id ?? "") || typeof request.text !== "string" ||
          !request.text.length || request.text.includes("\0") || Buffer.byteLength(request.text, "utf8") > 49152 ||
          !/^[a-f0-9]{32}$/.test(request.stream_id ?? "") ||
          typeof native.chat_submit !== "function") return { error: "invalid_request" }
    }
    if (!human && request.operation !== "inspect" &&
        (request.operation !== "notify" || !wake_identity(request.notification_id) ||
         typeof request.instruction !== "string" || !request.instruction.trim() ||
         Buffer.byteLength(request.instruction, "utf8") > 16384)) return { error: "invalid_request" }
    const id = human ? `chat:${request.message_id}` : request.notification_id
    const key = `${session_id}\0${id}`
    const stream = human ? chat_streams.get(chat_key(request)) : undefined
    if (human && (!stream || stream.closed)) return { disposition: "unavailable", reason: "session_chat_closed" }
    const held_receipts = human ? stream.receipts : receipts
    const digest = human ? createHash("sha256").update(request.text).digest("hex") : undefined
    const previous = held_receipts.get(key)
    if (previous && request.operation !== "inspect") {
      if (human && stream.inputs.get(key) !== digest) return {
        disposition: "rejected", reason: "session_chat_message_conflict",
      }
      return previous
    }
    const ready = human ? chat_readiness(session_id) : readiness(session_id)
    if (human) {
      if (!ready.available || !bind(request)) return { disposition: "unavailable", reason: ready.reason ?? "provider_correlation_changed" }
      if (submitting.has(session_id)) return { disposition: "rejected", reason: "provider_input_in_flight" }
    }
    if (!correlation && request.operation === "inspect" && ready.reason !== "provider_session_unavailable") {
      if (correlations.size >= max_sessions || retired_correlations.size >= max_retired_correlations) {
        return request.operation === "inspect" ? wake_unavailable("provider_session_capacity") : {
          disposition: "unavailable", reason: "provider_session_capacity",
        }
      }
      correlations.set(session_id, request.transition_nonce)
    }
    if (request.operation === "inspect") return ready

    if (!ready.available) return {
      disposition: ready.reason === "provider_busy" || ready.reason === "provider_awaiting_input"
        ? "deferred" : "unavailable", reason: ready.reason,
    }
    if (!correlations.has(session_id)) return {
      disposition: "unavailable", reason: "provider_inspection_required",
    }
    // Eviction would allow a retried notification to start a second turn.
    if (held_receipts.size >= (human ? max_chat_receipts : max_receipts)) return {
      disposition: "unavailable", reason: human ? "session_chat_message_capacity" : "provider_receipt_capacity",
    }
    submitting.add(session_id)
    if (human) ++stream.pending
    const controller = new AbortController()
    operations.set(controller, session_id)
    const timer = setTimeout(() => controller.abort(), operation_timeout_ms)
    let submitted = false
    try {
      const submit = human ? native.chat_submit : native.notify
      const result = await submit(session_id, human ? request.text : request.instruction, controller.signal, () => {
        if (disposed || controller.signal.aborted || (human && stream.closed) ||
            correlations.get(session_id) !== request.transition_nonce) {
          throw new Error("Wake was cancelled before submission")
        }
        submitted = true
        if (human) stream.inputs.set(key, digest)
        held_receipts.set(key, { disposition: "uncertain", reason: "provider_acceptance_unknown" })
      })
      if (submitted && result?.disposition === "accepted") {
        const accepted = { disposition: "accepted", receipt: `${instance_id}:${id}` }
        held_receipts.set(key, accepted)
        return accepted
      }
      return submitted ? held_receipts.get(key) : result
    } catch {
      return submitted ? held_receipts.get(key) : {
        disposition: "unavailable", reason: human && stream.closed ? "session_chat_closed" : "provider_status_unavailable",
      }
    } finally {
      clearTimeout(timer)
      operations.delete(controller)
      submitting.delete(session_id)
      if (human) { --stream.pending; collect_chat_stream(stream) }
    }
  }

  const server = createServer((socket) => {
    if (disposed || sockets.size >= 8) { socket.destroy(); return }
    sockets.add(socket)
    const deadline = setTimeout(() => socket.destroy(), operation_timeout_ms + 1000)
    socket.on("error", () => {})
    socket.on("close", () => {
      clearTimeout(deadline)
      sockets.delete(socket)
      close_chat_watch(socket)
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
      if (request?.operation !== "chat-submit" && byte_count > 32768) { socket.destroy(); return }
      if (request.operation === "chat-watch") {
        if (!/^[a-f0-9]{32}$/.test(request.stream_id ?? "")) { socket.destroy(); return }
        let ready
        try { ready = authenticated(request) ? chat_readiness(request.provider_session_id) : wake_unavailable("invalid_binding") }
        catch { socket.destroy(); return }
        if (!ready.available || !bind(request)) {
          socket.end(`${JSON.stringify({ error: ready.reason ?? "provider_correlation_changed" })}\n`)
          return
        }
        const key = chat_key(request)
        let stream = chat_streams.get(key)
        if (stream?.closed || (!stream && chat_streams.size >= max_chat_streams)) {
          socket.end(`${JSON.stringify({ error: "session_chat_stream_unavailable" })}\n`)
          return
        }
        if (!stream) {
          stream = { key, closed: false, pending: 0, watches: new Set(), receipts: new Map(), inputs: new Map() }
          chat_streams.set(key, stream)
        }
        // The socket itself owns this observation. EOF, activation replacement
        // and plugin disposal release it without a polling lease or timer.
        stream.watches.add(socket)
        chat_watches.set(socket, { session_id: request.provider_session_id, nonce: request.transition_nonce, stream })
        clearTimeout(deadline)
        socket.unref()
        socket.write('{"watching":true}\n')
        return
      }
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
    changed(session_id, change) {
      const bytes = `${JSON.stringify(change)}\n`
      for (const [socket, watch] of chat_watches) {
        if (watch.session_id !== session_id) continue
        // Backpressure is explicit loss. Reopening captures fresh history;
        // unbounded native token/event queues are never retained here.
        if (Buffer.byteLength(bytes, "utf8") > 65536 || !socket.write(bytes)) socket.destroy()
      }
    },
    bound(session_id) {
      return correlations.has(session_id) || submitting.has(session_id)
    },
    revoke(session_id) {
      for (const [socket, watch] of chat_watches) {
        if (watch.session_id === session_id) socket.destroy()
      }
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
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
      unregister()
      correlations.clear()
      retired_correlations.clear()
      receipts.clear()
      chat_watches.clear()
      chat_streams.clear()
    },
  }
}

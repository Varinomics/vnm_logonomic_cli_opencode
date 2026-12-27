// Logonomic managed OpenCode event plugin

import { Buffer } from "node:buffer"
import { spawn } from "node:child_process"
import { join } from "node:path"
import { create_session_wake } from "./logonomic_opencode_wake.mjs"
import { create_event_delivery } from "./logonomic_opencode_relay.mjs"
import { randomBytes } from "node:crypto"
import { Assistant_reply_evidence } from "./logonomic_opencode_reply.mjs"

const maxMetadataCharacters = 256
const maxPendingItems = 32
const maxPendingTurnCandidates = 8
const maxChildSessions = 128
const maxModelActors = maxChildSessions + 1
const maxChildParentDepth = 16
const childObservationCapacityLost = Symbol("child observation capacity lost")
const maxSessionDiffManifestBytes = Number(
  "201326592",
)
const maxSessionDiffResultBytes = 1024 * 1024
const sessionDiffCancellationHelperMilliseconds = 1000
// The wrapper may wait five seconds for its private core, force it, then wait
// five more seconds before its artifact guard runs.
const sessionDiffCooperativeCancellationMilliseconds = 11000
const sessionDiffTreeReapMilliseconds = 5000
// Deletion and assistant updates can each emit two independent deliveries.
const maxProjectedDeliveriesPerItem = 2
const clientLookupTimeoutMilliseconds = 250
const deliveryReapTimeoutMilliseconds = 500
const disposeItemSettlementMarginMilliseconds =
  deliveryReapTimeoutMilliseconds
const finalCleanupReservationMilliseconds =
  deliveryReapTimeoutMilliseconds +
  disposeItemSettlementMarginMilliseconds
const maxTimerMilliseconds = 2147483647
const maxDeliveryTimeoutMilliseconds =
  Math.floor(
    (maxTimerMilliseconds -
      clientLookupTimeoutMilliseconds -
      finalCleanupReservationMilliseconds) /
      maxProjectedDeliveriesPerItem,
  ) - deliveryReapTimeoutMilliseconds

const positiveMilliseconds = (value) => {
  if (!/^[1-9][0-9]*$/.test(value ?? "")) return
  const milliseconds = Number(value)
  return Number.isSafeInteger(milliseconds) &&
    milliseconds <= maxDeliveryTimeoutMilliseconds
    ? milliseconds
    : undefined
}

const reportDeliveryFailure = (reason) => {
  console.error(`Logonomic OpenCode event delivery failed: ${reason}.`)
}

const metadata = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= maxMetadataCharacters &&
  !/[\0\r\n]/.test(value)
    ? value
    : undefined

const context_identity = (value) => {
  const text = metadata(value)
  return text && !/[\u0000-\u001f]/.test(text) &&
    Buffer.byteLength(text, "utf8") <= maxMetadataCharacters
    ? text : undefined
}

const context_count = (value) => Number.isSafeInteger(value) && value >= 0

const context_sample = (event) => {
  const info = event.properties?.info
  const compacted = event.type === "session.compacted"
  if (!compacted && (info?.role !== "assistant" || info.summary === true)) return
  const provider_session_id = context_identity(compacted
    ? event.properties?.sessionID : info.sessionID)
  const event_id = context_identity(event.id)
  if (!provider_session_id || !event_id) return
  if (compacted) return { provider_session_id, event_id, compacted: true }

  // Native assistant usage is replaced at each step. Its cache and reasoning
  // components are disjoint from input/output; billing totals are unrelated.
  const tokens = info.tokens
  const components = [tokens?.input, tokens?.output, tokens?.reasoning,
    tokens?.cache?.read, tokens?.cache?.write]
  const used_tokens = components.every(context_count)
    ? components.reduce((total, value) => total + value, 0) : undefined
  if (used_tokens === 0) return
  return {
    provider_session_id, event_id,
    provider_id: metadata(info.providerID),
    model_id: metadata(info.modelID),
    ...(context_count(used_tokens) ? { used_tokens } : { usage_unavailable: true }),
  }
}

const native_model_value = (value) => typeof value === "string" && value.length > 0 &&
  Buffer.byteLength(value, "utf8") <= 512 && !/[\u0000-\u001f\u007f-\u009f]/u.test(value) &&
  Buffer.from(value, "utf8").toString("utf8") === value

// Native message objects mutate after an event; keep the observed model text.
const native_model_text = (event) => {
  const info = event?.properties?.info
  if (event?.type !== "message.updated" || info?.role !== "assistant" || info.summary === true) return
  const actor = metadata(info.sessionID)
  const turn_id = metadata(info.parentID)
  const provider = info.providerID
  const model = `${provider}/${info.modelID}`
  const message_id = metadata(info.id)
  if (!actor || !turn_id || !message_id || !native_model_value(provider) ||
      !native_model_value(info.modelID) || !native_model_value(model)) return
  return { actor, turn_id, message_id, provider, model }
}

// OpenCode's processor publishes a step-start part for the assistant message it
// dispatches. Task wrappers and shell records are assistant messages with no step.
const native_model_step = (event) => {
  const part = event?.properties?.part
  if (event?.type !== "message.part.updated" || part?.type !== "step-start") return
  const actor = metadata(part.sessionID)
  const message_id = metadata(part.messageID)
  return actor && message_id ? { actor, message_id } : undefined
}

const millisecondsUntil = (deadline) =>
  Math.max(0, deadline - Date.now())

const settlesBeforeDeadline = async (promise, deadline) => {
  const milliseconds = millisecondsUntil(deadline)
  if (milliseconds === 0) return false
  let deadlineTimer
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise((resolve) => {
        deadlineTimer = setTimeout(() => resolve(false), milliseconds)
        deadlineTimer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(deadlineTimer)
  }
}

const sessionDiffFailure = (message, details = {}) => {
  const error = new Error(message)
  Object.assign(error, details)
  return error
}

const runCancellationProcess = (
  program,
  arguments_,
  timeoutMilliseconds,
) => new Promise(
  (resolve) => {
    let child
    let settled = false
    let timedOut = false
    let timer
    const settle = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ...result, timedOut })
    }
    try {
      child = spawn(program, arguments_, {
        env: process.env,
        shell: false,
        stdio: "ignore",
        windowsHide: true,
      })
      timer = setTimeout(() => {
        timedOut = true
        try {
          child.kill("SIGKILL")
        } catch {
          // The close observer still owns settlement for a started helper.
        }
      }, timeoutMilliseconds)
      child.once("error", (error) => settle({ error }))
      child.once("close", (code, signal) => settle({ code, signal }))
    } catch (error) {
      settle({ error })
    }
  },
)

const posixProcessGroupExists = (processID) => {
  try {
    process.kill(-processID, 0)
    return true
  } catch (error) {
    return error?.code !== "ESRCH"
  }
}

const waitForPosixProcessGroupExit = async (processID, deadline) => {
  while (posixProcessGroupExists(processID) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return !posixProcessGroupExists(processID)
}

const requestCooperativeCancellation = async (wrapperPath, processID) => {
  if (process.platform !== "win32") {
    try {
      process.kill(processID, "SIGTERM")
      return true
    } catch (error) {
      return error?.code === "ESRCH"
    }
  }
  const result = await runCancellationProcess(
    wrapperPath,
    ["--cancel-process", String(processID)],
    sessionDiffCancellationHelperMilliseconds,
  )
  return !result.timedOut && result.code === 0
}

const hardTerminateTree = async (processID, childClosed) => {
  const deadline = Date.now() + sessionDiffTreeReapMilliseconds
  if (process.platform !== "win32") {
    try {
      process.kill(-processID, "SIGKILL")
    } catch (error) {
      if (error?.code !== "ESRCH") return false
    }
    const [groupExited, wrapperClosed] = await Promise.all([
      waitForPosixProcessGroupExit(processID, deadline),
      settlesBeforeDeadline(childClosed, deadline),
    ])
    return groupExited && wrapperClosed
  }

  const windowsRoot = process.env.SystemRoot || process.env.WINDIR
  if (!windowsRoot) return false
  const taskkill = await runCancellationProcess(
    join(windowsRoot, "System32", "taskkill.exe"),
    ["/PID", String(processID), "/T", "/F"],
    sessionDiffTreeReapMilliseconds,
  )
  const wrapperClosed = await settlesBeforeDeadline(childClosed, deadline)
  return wrapperClosed && (taskkill.code === 0 || taskkill.code === 128)
}

const createChangesInvocation = (
  manifestJson,
  abortSignal,
  changedFilePaths,
) => {
  const changedFilesRequest = Array.isArray(changedFilePaths)
  const requestDescription = changedFilesRequest
    ? "selected changed-file"
    : "Session-diff"
  let cancelInvocation = async () => {}
  const result = new Promise((resolve, reject) => {
    if (!changedFilesRequest &&
        (typeof manifestJson !== "string" || manifestJson.length === 0)) {
      reject(sessionDiffFailure(
        "The Logonomic Session-diff manifest must be a non-empty string.",
      ))
      return
    }
    if (!changedFilesRequest && Buffer.byteLength(manifestJson, "utf8") >
        maxSessionDiffManifestBytes) {
      reject(sessionDiffFailure(
        "The Logonomic Session-diff manifest exceeds the 192 MiB limit.",
      ))
      return
    }
    if (changedFilesRequest && (changedFilePaths.length === 0 ||
        changedFilePaths.some((path) =>
          typeof path !== "string" || path.length === 0))) {
      reject(sessionDiffFailure(
        "The Logonomic changed-file selection requires non-empty paths.",
      ))
      return
    }

    const wrapperPath = process.env.LOGONOMIC_VNMCTL_PATH
    if (!wrapperPath) {
      reject(sessionDiffFailure(
        "LOGONOMIC_VNMCTL_PATH is unavailable in this Logonomic session.",
      ))
      return
    }
    if (abortSignal?.aborted) {
      reject(sessionDiffFailure(
        `The Logonomic ${requestDescription} request was cancelled.`,
      ))
      return
    }

    let child
    let settled = false
    let closeResult
    let closeResultResolve
    let cancellationFailure
    let cancellationPromise
    let processTreeSettlementPromise
    let startFailure
    let outputBytes = 0
    const stdout = []
    const stderr = []
    const childClosed = new Promise((closedResolve) => {
      closeResultResolve = closedResolve
    })
    const settle = (failure, result) => {
      if (settled) return
      settled = true
      abortSignal?.removeEventListener("abort", abort)
      if (failure) reject(failure)
      else resolve(result)
    }
    const ensureProcessTreeSettled = () => {
      if (!processTreeSettlementPromise) {
        // Defer the owner body so the shared promise is installed before any
        // cleanup callback can synchronously request cancellation.
        processTreeSettlementPromise = Promise.resolve().then(async () => {
          if (!child?.pid) return true
          if (cancellationFailure && !closeResult) {
            const cooperative = await requestCooperativeCancellation(
              wrapperPath,
              child.pid,
            )
            const closedCooperatively = cooperative &&
              await settlesBeforeDeadline(
                childClosed,
                Date.now() +
                  sessionDiffCooperativeCancellationMilliseconds,
              )
            if (process.platform !== "win32" &&
                posixProcessGroupExists(child.pid)) {
              return hardTerminateTree(child.pid, childClosed)
            }
            if (!closedCooperatively) {
              return hardTerminateTree(child.pid, childClosed)
            }
            return true
          }
          if (process.platform !== "win32" &&
              posixProcessGroupExists(child.pid)) {
            return hardTerminateTree(child.pid, childClosed)
          }
          return true
        })
      }
      return processTreeSettlementPromise
    }
    const settleFromClose = async () => {
      if (settled || cancellationFailure || !closeResult) return
      const reaped = await ensureProcessTreeSettled()
      if (cancellationFailure || settled) return
      if (!reaped) {
        settle(sessionDiffFailure(
          `The Logonomic ${requestDescription} wrapper exited but its ` +
            "process tree " +
            "could not be reaped.",
        ))
        return
      }
      if (startFailure) {
        settle(startFailure)
        return
      }
      const standardOutput = Buffer.concat(stdout).toString("utf8")
      const standardError = Buffer.concat(stderr).toString("utf8")
      if (closeResult.code !== 0) {
        const reason = standardError.trim() || standardOutput.trim() ||
          (closeResult.signal
            ? `The wrapper was terminated by ${closeResult.signal}.`
            : `The wrapper exited with status ${closeResult.code}.`)
        settle(sessionDiffFailure(reason, {
          exitCode: closeResult.code,
          signal: closeResult.signal,
          stderr: standardError,
          stdout: standardOutput,
        }))
        return
      }
      settle(undefined, standardOutput || "Changes sent to Logonomic.")
    }
    const requestCancellation = (failure) => {
      if (settled) return Promise.resolve()
      if (cancellationPromise) return cancellationPromise
      cancellationFailure = failure
      cancellationPromise = (async () => {
        if (!child?.pid) {
          settle(failure)
          return
        }
        const reaped = await ensureProcessTreeSettled()
        if (!reaped) {
          settle(sessionDiffFailure(
            `${failure.message} Logonomic could not confirm that the wrapper ` +
              "process tree was terminated.",
            { cause: failure },
          ))
          return
        }
        settle(failure)
      })()
      return cancellationPromise
    }
    cancelInvocation = (message) => requestCancellation(sessionDiffFailure(
      message,
    ))
    const abort = () => {
      void cancelInvocation(
        `The Logonomic ${requestDescription} request was cancelled.`,
      )
    }
    const capture = (destination, chunk) => {
      if (cancellationFailure) return
      outputBytes += chunk.length
      if (outputBytes > maxSessionDiffResultBytes) {
        void requestCancellation(sessionDiffFailure(
          `The Logonomic ${requestDescription} wrapper returned too much output.`,
        ))
        return
      }
      destination.push(chunk)
    }

    try {
      child = spawn(
        wrapperPath,
        changedFilesRequest
          ? [
              "call",
              "logonomic.diff",
              "show_changed_files",
              "--",
              ...changedFilePaths,
            ]
          : ["call", "logonomic.diff", "show", "--manifest-stdin"],
        {
          env: process.env,
          detached: process.platform !== "win32",
          shell: false,
          stdio: [changedFilesRequest ? "ignore" : "pipe", "pipe", "pipe"],
          windowsHide: true,
        },
      )
      child.stdout.on("data", (chunk) => capture(stdout, chunk))
      child.stderr.on("data", (chunk) => capture(stderr, chunk))
      child.once("error", (error) => {
        startFailure = sessionDiffFailure(
          `The Logonomic ${requestDescription} wrapper could not be started: ` +
            error.message,
          { cause: error },
        )
      })
      child.once("close", (code, signal) => {
        closeResult = { code, signal }
        closeResultResolve(closeResult)
        void settleFromClose()
      })
      if (!changedFilesRequest) {
        child.stdin.once("error", (error) => {
          void requestCancellation(sessionDiffFailure(
            `The Logonomic Session-diff manifest could not be sent: ${error.message}`,
            { cause: error },
          ))
        })
      }
      abortSignal?.addEventListener("abort", abort, { once: true })
      if (abortSignal?.aborted) {
        abort()
        return
      }
      if (!changedFilesRequest) child.stdin.end(manifestJson, "utf8")
    } catch (error) {
      const failure = sessionDiffFailure(
        `The Logonomic ${requestDescription} wrapper could not be started: ` +
          error.message,
        { cause: error },
      )
      if (child?.pid) void requestCancellation(failure)
      else settle(failure)
    }
  })
  return {
    result,
    cancel: (message) => cancelInvocation(message),
    disposalMessage: changedFilesRequest
      ? "The Logonomic changed-file request was cancelled because the " +
        "OpenCode plugin was disposed."
      : "The Logonomic Session-diff request was cancelled because the " +
        "OpenCode plugin was disposed.",
  }
}

export const Logonomic = async ({ client, directory }, options = {}) => {
  const session_wake = process.env.OPENCODE_LOGONOMIC_EVENT_RELAY_ENABLED === "1"
    ? await create_session_wake(client, (options.session_wake ?? options.session_chat)?.registration_file, options.conversation, directory)
    : undefined
  const managedDeliveryTimeoutMilliseconds =
    "47000"
  const deliveryTimeoutMilliseconds = positiveMilliseconds(
    managedDeliveryTimeoutMilliseconds,
  )
  const disposeTimeoutMilliseconds =
    clientLookupTimeoutMilliseconds +
    maxProjectedDeliveriesPerItem *
      ((deliveryTimeoutMilliseconds ?? 0) +
        deliveryReapTimeoutMilliseconds) +
    finalCleanupReservationMilliseconds
  const rootTurnIDs = new Map()
  const pending_questions = new Map()
  const pending_permissions = new Map()
  const assistant_replies = new Map()
  const reply_text = new Map()
  const hint_candidates = new Set()
  const pendingRootTurns = new Map()
  const degradedRootSessions = new Set()
  const sessionRecords = new Map()
  const activeChildRuns = new Map()
  const stoppedChildRuns = new Map()
  const context_samples = new Map()
  const pendingItems = []
  const pending_deliveries = []
  const lookupControllers = new Set()
  const lookupPromises = new Set()
  const activeSessionDiffInvocations = new Set()
  let accepting = true
  let lookupsAllowed = true
  let deliveryCutoffReached = false
  let projection_promise
  let delivery_promise
  let stopLookupsPromise
  let disposePromise
  let sessionDiffDisposalStarted = false
  let incompleteDrainReported = false
  let context_model
  let input_sequence = 0
  let selected_input_sequence = 0

  // Model facts follow the lifecycle's own serial root selections and child
  // runs. Hooks capture each input's nonce and immutable native model text
  // before asynchronous work; projection binds them in native arrival order, so
  // a delayed observation of A cannot use A's nonce after A -> B -> A.
  const native_models = new Map()
  // Each actor's latest assistant record awaits its own step. It keeps the
  // activation that admitted it and the pending input its parent names.
  const model_candidates = new Map()
  let native_model_activation
  let native_model_sequence = 0n
  // A fact with no lifecycle carrier waits in one queued carrier per actor. Its
  // newest fact replaces the older one until delivery, so optional evidence
  // never occupies core lifecycle capacity.
  const open_model_carriers = new Map()
  const queued_model_carriers = new Map()
  // A native model step is optional. It waits in a slot at its arrival position
  // among core items, shared by a repeated step of the same actor and message
  // until the next core item arrives. Slots never count toward core capacity.
  const open_step_slots = new Map()
  let queued_step_slots = 0

  const clear_pending_items = () => {
    pendingItems.length = 0
    open_step_slots.clear()
    queued_step_slots = 0
  }

  const record_model = (actor, text) => {
    const activation = native_model_activation
    if (native_model_sequence >= 18446744073709551615n ||
        (!native_models.has(actor) && native_models.size >= maxModelActors)) return false
    native_models.set(actor, {
      provider_session_id: activation.id, transition_nonce: activation.nonce,
      sequence: String(++native_model_sequence), agent_id: actor === activation.id ? "" : actor,
      state: "confirmed", provider: text.provider, model: text.model, source: "opencode.message.updated",
    })
    return true
  }

  // The host opens a root transition only for a selected input or a first
  // resume; the model activation changes exactly there, under that source's nonce.
  const select_model_root = (session_id, nonce, text) => {
    native_model_activation = { id: session_id, nonce }
    native_model_sequence = 0n
    native_models.clear()
    open_model_carriers.clear()
    if (text) record_model(session_id, text)
  }

  const evictInactiveChildSession = () => {
    for (const [childSessionID, record] of sessionRecords) {
      if (record.kind !== "child") continue
      if (activeChildRuns.has(childSessionID)) continue
      sessionRecords.delete(childSessionID)
      stoppedChildRuns.delete(childSessionID)
      return true
    }
    return false
  }

  const childSessionCount = () => {
    let count = 0
    for (const record of sessionRecords.values()) {
      if (record.kind === "child") ++count
    }
    return count
  }

  const rememberStoppedChildRun = (childSessionID) => {
    stoppedChildRuns.delete(childSessionID)
    stoppedChildRuns.set(childSessionID, true)
    if (stoppedChildRuns.size <= maxChildSessions) return
    stoppedChildRuns.delete(stoppedChildRuns.keys().next().value)
  }

  const childObservationLoss = () => {
    accepting = false
    clear_pending_items()
    return { event: "logonomic.delivery_overflow" }
  }

  const clear_attention_state = (session_id, preserve_children = false) => {
    assistant_replies.delete(session_id)
    hint_candidates.delete(session_id)
    for (const pending of [pending_questions, pending_permissions]) {
      for (const [id, request] of pending) {
        if (preserve_children && request.agent_id) continue
        if (request.session_id === session_id || request.agent_id === session_id) pending.delete(id)
      }
    }
  }

  const complete_reply = (session_id, turn_id, projected) => {
    const reply = assistant_replies.get(session_id)
    const pending_question = [...pending_questions.values()]
      .some((question) => question.session_id === session_id)
    clear_attention_state(session_id, true)
    if (reply?.turn_id === turn_id && reply.normal &&
        reply.evidence !== undefined && !pending_question) {
      if (hint_candidates.size >= maxPendingItems) return childObservationLoss()
      projected.normal_completion = true
      projected.assistant_reply_evidence = reply.evidence
      hint_candidates.add(session_id)
    }
    return projected
  }

  const clearSessionProjectionState = (sessionID) => {
    clear_attention_state(sessionID)
    rootTurnIDs.delete(sessionID)
    pendingRootTurns.delete(sessionID)
    degradedRootSessions.delete(sessionID)
    activeChildRuns.delete(sessionID)
    context_samples.delete(sessionID)
  }

  const clearRootCorrelationState = (sessionID) => {
    clear_attention_state(sessionID, true)
    rootTurnIDs.delete(sessionID)
    pendingRootTurns.delete(sessionID)
    degradedRootSessions.delete(sessionID)
    context_samples.delete(sessionID)
  }

  const classifiedSessionKind = (sessionID) =>
    sessionRecords.get(sessionID)?.kind

  const reduceSessionFact = (info, source) => {
    const sessionID = metadata(info?.id)
    if (!sessionID) return
    const retained = sessionRecords.get(sessionID)
    const suppliedParentID = info?.parentID
    const isRoot = suppliedParentID === undefined ||
      suppliedParentID === null || suppliedParentID === ""
    if (isRoot) {
      if (retained?.kind === "child" && source !== "created") {
        return "child"
      }
      if (retained?.kind === "unresolved" && source === "lookup") return
      const evidence = source === "lookup" ? "inferred" : "observed"
      const published = retained?.kind === "root" && retained.published === true
      if (source === "created") stoppedChildRuns.delete(sessionID)
      if (retained?.kind === "child") clearSessionProjectionState(sessionID)
      sessionRecords.set(sessionID, {
        kind: "root",
        evidence: retained?.kind === "root" &&
            retained.evidence === "observed"
          ? "observed"
          : evidence,
        published,
      })
      return "root"
    }

    const parentID = metadata(suppliedParentID)
    if (!parentID) {
      if (source === "lookup") return
      if (retained?.kind === "root" && retained.published) return "root"
      if (retained?.kind === "root" || !retained ||
          retained.kind === "unresolved") {
        clearSessionProjectionState(sessionID)
        sessionRecords.set(sessionID, { kind: "unresolved" })
        return "unresolved"
      }
      return retained.kind
    }

    if (retained?.kind === "root") {
      if (retained.published ||
          (source === "created" && retained.evidence === "observed")) {
        return "root"
      }
    } else if (retained?.kind === "child" &&
        retained.parentID !== parentID) {
      return "child"
    } else if (retained?.kind === "unresolved" && source === "lookup") {
      return
    }
    if (retained?.kind !== "child" &&
        childSessionCount() >= maxChildSessions &&
        !evictInactiveChildSession()) return childObservationCapacityLost
    const agentLabel = metadata(info?.agent)
    const record = { kind: "child", parentID }
    if (retained?.kind === "child" && retained.rootSessionID) {
      record.rootSessionID = retained.rootSessionID
    }
    if (agentLabel) record.agentLabel = agentLabel
    else if (retained?.kind === "child" && retained.agentLabel) {
      record.agentLabel = retained.agentLabel
    }
    clearRootCorrelationState(sessionID)
    sessionRecords.set(sessionID, record)
    return "child"
  }

  // A null timeout waits until the lookup settles or disposal aborts it.
  const lookup_client = async (
    lookup,
    timeoutMilliseconds = clientLookupTimeoutMilliseconds,
  ) => {
    if (!lookupsAllowed || deliveryCutoffReached) return
    const controller = new AbortController()
    const timeoutToken = Symbol("lookup timeout")
    let timeout
    let abort
    const settled = Promise.resolve()
      .then(() => lookup(controller.signal))
      .then(
        (response) => ({ response }),
        () => ({}),
      )
    const interrupted = new Promise((resolve) => {
      abort = () => resolve(timeoutToken)
      controller.signal.addEventListener("abort", abort, { once: true })
    })
    const completion = Promise.race([
      settled,
      interrupted,
      ...(timeoutMilliseconds === null ? [] : [new Promise((resolve) => {
        timeout = setTimeout(() => {
          controller.abort()
          resolve(timeoutToken)
        }, timeoutMilliseconds)
      })]),
    ])
    lookupControllers.add(controller)
    lookupPromises.add(completion)
    try {
      const outcome = await completion
      if (outcome === timeoutToken) return
      return outcome.response?.data
    } finally {
      clearTimeout(timeout)
      controller.signal.removeEventListener("abort", abort)
      lookupControllers.delete(controller)
      lookupPromises.delete(completion)
    }
  }

  const sessionInfo = (sessionID, timeoutMilliseconds = clientLookupTimeoutMilliseconds) =>
    lookup_client((signal) => client.session.get({
      path: { id: sessionID }, signal,
    }), timeoutMilliseconds)

  const native_context_window = async ({ provider_id, model_id }) => {
    if (!provider_id || !model_id) return
    if (context_model?.provider_id === provider_id && context_model.model_id === model_id) {
      return context_model.window
    }
    const providers = await lookup_client((signal) => client.provider.list({ signal }))
    const provider = Array.isArray(providers?.all)
      ? providers.all.find((item) => item?.id === provider_id) : undefined
    const window = provider?.models?.[model_id]?.limit?.context
    if (!context_count(window)) return
    // OpenCode reports zero for a configured model with no known capacity.
    context_model = { provider_id, model_id, window: window || undefined }
    return context_model.window
  }

  const project_context = async (name, sample) => {
    if (!sample || classifiedSessionKind(sample.provider_session_id) !== "root") return
    if (sample.compacted) {
      context_samples.delete(sample.provider_session_id)
      return { event: name, session_id: sample.provider_session_id, context_updates: [sample] }
    }
    const window = sample.usage_unavailable ? undefined : await native_context_window(sample)
    const previous = context_samples.get(sample.provider_session_id)
    if (previous && previous.used_tokens === sample.used_tokens &&
        previous.usage_unavailable === sample.usage_unavailable &&
        previous.provider_id === sample.provider_id && previous.model_id === sample.model_id &&
        previous.window === window) return
    context_samples.set(sample.provider_session_id, { ...sample, window })
    return {
      event: name,
      session_id: sample.provider_session_id,
      context_updates: [{
        provider_session_id: sample.provider_session_id,
        event_id: sample.event_id,
        ...(sample.usage_unavailable ? { usage_unavailable: true } : { used_tokens: sample.used_tokens }),
        ...(window !== undefined ? { context_window: window } : {}),
      }],
    }
  }

  const stopLookups = async () => {
    lookupsAllowed = false
    for (const controller of lookupControllers) controller.abort()
    while (lookupPromises.size > 0) {
      await Promise.all(lookupPromises)
    }
  }

  const stopLookupsOnce = () => {
    stopLookupsPromise ??= stopLookups()
    return stopLookupsPromise
  }

  const reportIncompleteDrain = () => {
    if (incompleteDrainReported) return
    incompleteDrainReported = true
    reportDeliveryFailure(
      "plugin disposal cancelled an incomplete delivery drain",
    )
  }

  const resolveSessionKind = async (sessionID) => {
    const retained = sessionRecords.get(sessionID)
    if (retained?.kind === "child") return "child"
    if (retained?.kind === "unresolved") return
    if (retained?.kind === "root" &&
        (retained.evidence === "observed" || retained.published)) {
      return "root"
    }

    const lookedUp = await sessionInfo(sessionID)
    if (metadata(lookedUp?.id) !== sessionID) return
    return reduceSessionFact(lookedUp, "lookup") ??
      classifiedSessionKind(sessionID)
  }

  const managedRootForChild = async (
    childSessionID,
    allowUnpublishedRoot = false,
  ) => {
    const initialKind = await resolveSessionKind(childSessionID)
    if (initialKind !== "child") return
    const traversed = []
    const visited = new Set()
    let sessionID = childSessionID
    let depth = 0
    while (true) {
      if (visited.has(sessionID)) return
      visited.add(sessionID)
      const child = sessionRecords.get(sessionID)
      if (child?.kind !== "child") {
        if (child?.kind !== "root" ||
            (!child.published && !allowUnpublishedRoot)) return
        for (const record of traversed) record.rootSessionID = sessionID
        return sessionID
      }
      const retainedRoot = sessionRecords.get(child.rootSessionID)
      if (child.rootSessionID && retainedRoot?.kind === "root" &&
          (retainedRoot.published || allowUnpublishedRoot)) {
        for (const record of traversed) {
          record.rootSessionID = child.rootSessionID
        }
        return child.rootSessionID
      }
      if (depth >= maxChildParentDepth) return
      ++depth
      traversed.push(child)
      sessionID = child.parentID
      const kind = await resolveSessionKind(sessionID)
      if (kind === childObservationCapacityLost) {
        return childObservationCapacityLost
      }
      if (!kind) return
    }
  }

  const childProjection = (eventName, rootSessionID, childSessionID, child) => {
    const projected = {
      event: eventName,
      session_id: rootSessionID,
      agent_id: childSessionID,
    }
    if (child.agentLabel) projected.agent_label = child.agentLabel
    return projected
  }

  const startChildRun = async (childSessionID) => {
    if (activeChildRuns.has(childSessionID)) return
    const rootSessionID = await managedRootForChild(childSessionID)
    if (rootSessionID === childObservationCapacityLost) {
      return childObservationCapacityLost
    }
    const child = sessionRecords.get(childSessionID)
    if (!rootSessionID || !child ||
        child.kind !== "child" ||
        sessionRecords.get(rootSessionID)?.published !== true ||
        activeChildRuns.size >= maxChildSessions) return
    const active = {
      rootSessionID,
      agentLabel: child.agentLabel,
    }
    activeChildRuns.set(childSessionID, active)
    stoppedChildRuns.delete(childSessionID)
    return childProjection(
      "logonomic.subagent.started",
      rootSessionID,
      childSessionID,
      active,
    )
  }

  const stopChildRun = async (childSessionID, authoritative = false) => {
    const active = activeChildRuns.get(childSessionID)
    if (active) {
      activeChildRuns.delete(childSessionID)
      rememberStoppedChildRun(childSessionID)
      return childProjection(
        "logonomic.subagent.stopped",
        active.rootSessionID,
        childSessionID,
        active,
      )
    }
    if (!authoritative || stoppedChildRuns.has(childSessionID)) return
    const rootSessionID = await managedRootForChild(childSessionID, true)
    if (rootSessionID === childObservationCapacityLost) {
      return childObservationCapacityLost
    }
    const child = sessionRecords.get(childSessionID)
    if (!rootSessionID || child?.kind !== "child") return
    rememberStoppedChildRun(childSessionID)
    return childProjection(
      "logonomic.subagent.stopped",
      rootSessionID,
      childSessionID,
      child,
    )
  }

  const forgetChildrenOfRoot = (rootSessionID) => {
    for (const [childSessionID, active] of activeChildRuns) {
      if (active.rootSessionID === rootSessionID) {
        activeChildRuns.delete(childSessionID)
        rememberStoppedChildRun(childSessionID)
      }
    }
    const forgotten = new Set()
    for (let pass = 0; pass < maxChildSessions; ++pass) {
      let changed = false
      for (const [childSessionID, child] of sessionRecords) {
        if (child.kind === "child" && !forgotten.has(childSessionID) &&
            (child.rootSessionID === rootSessionID ||
             child.parentID === rootSessionID ||
             forgotten.has(child.parentID))) {
          forgotten.add(childSessionID)
          changed = true
        }
      }
      if (!changed) break
    }
    for (const childSessionID of forgotten) {
      sessionRecords.delete(childSessionID)
      clearSessionProjectionState(childSessionID)
    }
  }

  const degradeTurnCorrelation = (sessionID, degradationType) => {
    if (degradedRootSessions.has(sessionID)) return
    degradedRootSessions.add(sessionID)
    clear_attention_state(sessionID, true)
    rootTurnIDs.delete(sessionID)
    pendingRootTurns.delete(sessionID)
    return {
      event: "logonomic.turn_correlation_degraded",
      session_id: sessionID,
      degradation_type: degradationType,
    }
  }

  const markTurnCorrelationAmbiguous = (sessionID, degradationType) => {
    const kind = classifiedSessionKind(sessionID)
    if (kind === "child" || kind === "unresolved") return
    rootTurnIDs.delete(sessionID)
    const pending = pendingRootTurns.get(sessionID) ?? { turns: new Map() }
    pending.turns.clear()
    pending.confirmedTurnID = undefined
    pending.degradationType ??= degradationType
    pendingRootTurns.set(sessionID, pending)
    if (classifiedSessionKind(sessionID) === "root") {
      return degradeTurnCorrelation(sessionID, pending.degradationType)
    }
  }

  const project_attention = (event, session_id, source_session_id) => {
    const properties = event.properties
    const question = event.type.startsWith("question.")
    const asked = event.type.endsWith(".asked")
    const pending = question ? pending_questions : pending_permissions
    const request_id = metadata(asked ? properties.id : properties.requestID)
    if (!request_id) return
    const prior = pending.get(request_id)
    if (!asked) {
      if (!prior || prior.session_id !== session_id ||
          (prior.agent_id ?? prior.session_id) !== source_session_id) return
      if (event.type === "question.replied" && typeof properties.answer_nonempty !== "boolean") return
      pending.delete(request_id)
      return {
        ...prior, event: event.type,
        ...(event.type === "question.replied" ? { answer_nonempty: properties.answer_nonempty } : {}),
      }
    }

    const root_request = source_session_id === session_id
    const turn_id = root_request ? rootTurnIDs.get(session_id) : undefined
    if (root_request && !turn_id) return
    const tool = question ? properties.tool : undefined
    if (tool !== undefined &&
        (!metadata(tool?.messageID) || !metadata(tool?.callID) ||
         (root_request &&
          assistant_replies.get(session_id)?.message_id !== tool.messageID))) return
    if (prior) {
      if (prior.session_id !== session_id || prior.turn_id !== turn_id ||
          (prior.agent_id ?? prior.session_id) !== source_session_id) {
        return degradeTurnCorrelation(session_id, "conflicting_confirmation")
      }
      return
    }
    if (pending.size >= maxPendingItems) return childObservationLoss()
    // A background child can outlive the root turn or overlap its next turn.
    // Its native request identifies the child, not an active root turn.
    const projected = {
      event: event.type, session_id,
      ...(root_request ? { turn_id } : { agent_id: source_session_id }),
      ...(question ? { question_id: request_id } : { permission_id: request_id }),
      ...(tool ? { tool_message_id: tool.messageID, tool_call_id: tool.callID } : {}),
    }
    pending.set(request_id, projected)
    return projected
  }

  const projectEvent = async (event, wake_record) => {
    const properties = event?.properties
    if (!properties || typeof properties !== "object") return

    if (event.type === "session.created" ||
        event.type === "session.updated") {
      const sessionID = metadata(properties.info?.id)
      if (!sessionID) return
      const kind = reduceSessionFact(
        properties.info,
        event.type === "session.created" ? "created" : "updated",
      )
      if (kind === childObservationCapacityLost) {
        return childObservationLoss()
      }
      return
    }

    if (event.type === "session.deleted") {
      const sessionID = metadata(properties.info?.id)
      if (!sessionID) return
      const reduced = reduceSessionFact(properties.info, "deleted")
      const kind = reduced ?? classifiedSessionKind(sessionID)
      if (kind === childObservationCapacityLost) {
        return childObservationLoss()
      }
      const publishedRoot = sessionRecords.get(sessionID)?.published === true
      const degradationType = pendingRootTurns.get(sessionID)
        ?.degradationType
      const projected = degradationType && kind === "root" && publishedRoot
        ? degradeTurnCorrelation(sessionID, degradationType)
        : undefined
      if (kind === "child") {
        const stopped = await stopChildRun(
          sessionID,
          true,
        )
        sessionRecords.delete(sessionID)
        clearSessionProjectionState(sessionID)
        if (stopped === childObservationCapacityLost) {
          return childObservationLoss()
        }
        return stopped
      }
      forgetChildrenOfRoot(sessionID)
      sessionRecords.delete(sessionID)
      clearSessionProjectionState(sessionID)
      if (native_model_activation?.id === sessionID) {
        native_model_activation = undefined
        native_models.clear()
        open_model_carriers.clear()
      }
      if (kind !== "root" || !publishedRoot) return
      const deletion = { event: event.type, session_id: sessionID }
      return projected ? [projected, deletion] : deletion
    }

    if (event.type === "message.updated") {
      const info = properties.info
      const sessionID = metadata(info?.sessionID)
      const messageID = metadata(info?.id)
      const parentID = metadata(info?.parentID)
      if (
        info?.role !== "assistant" ||
        !sessionID ||
        !messageID ||
        !parentID ||
        ["child", "unresolved"].includes(
          classifiedSessionKind(sessionID),
        )
      ) return
      if (degradedRootSessions.has(sessionID)) return
      const pending = pendingRootTurns.get(sessionID)
      if (rootTurnIDs.get(sessionID) === parentID ||
          pending?.turns.has(parentID)) {
        const retained = assistant_replies.get(sessionID)
        if (!retained && assistant_replies.size >= maxPendingItems) {
          return childObservationLoss()
        }
        const reply = retained?.message_id === messageID
          ? retained : { message_id: messageID, turn_id: parentID }
        reply.normal = info.finish === "stop" && !info.error &&
          Number.isFinite(info.time?.completed) && info.time.completed > 0
        assistant_replies.set(sessionID, reply)
      }
      if (
        !pending ||
        pending.degradationType ||
        !pending.turns.has(parentID)
      ) return
      if (
        pending.confirmedTurnID &&
        pending.confirmedTurnID !== parentID
      ) {
        return markTurnCorrelationAmbiguous(
          sessionID,
          "conflicting_confirmation",
        )
      }
      pending.confirmedTurnID = parentID
      return
    }

    const sourceSessionID = metadata(properties.sessionID)
    if (!sourceSessionID) return
    let sessionID = sourceSessionID
    const kind = await resolveSessionKind(sessionID)
    session_wake?.session_kind(sessionID, kind, wake_record)
    if (kind === childObservationCapacityLost) {
      return childObservationLoss()
    }
    const attentionEvent = [
      "permission.asked", "permission.replied",
      "question.asked", "question.replied", "question.rejected",
    ].includes(event.type)
    if (kind === "child") {
      if (event.type === "session.status") {
        const statusType = properties.status?.type
        if (statusType === "busy" || statusType === "retry") {
          const started = await startChildRun(sessionID)
          return started === childObservationCapacityLost
            ? childObservationLoss()
            : started
        }
        if (statusType === "idle") {
          const stopped = await stopChildRun(
            sessionID,
            true,
          )
          return stopped === childObservationCapacityLost
            ? childObservationLoss()
            : stopped
        }
        return
      }
      if (event.type === "session.idle" ||
          event.type === "session.error") {
        const stopped = await stopChildRun(
          sessionID,
          true,
        )
        return stopped === childObservationCapacityLost
          ? childObservationLoss()
          : stopped
      }
      if (!attentionEvent) return
      // The native root UI presents its children's prompts, including children
      // still running after the root turn has completed.
      sessionID = await managedRootForChild(sourceSessionID)
      if (sessionID === childObservationCapacityLost) return childObservationLoss()
      if (!sessionID) return
    }
    else if (kind !== "root") return

    const pendingDegradationType = pendingRootTurns.get(sessionID)
      ?.degradationType
    if (pendingDegradationType) {
      return degradeTurnCorrelation(
        sessionID,
        pendingDegradationType,
      )
    }

    if (degradedRootSessions.has(sessionID)) return

    if (attentionEvent) return project_attention(event, sessionID, sourceSessionID)

    if (event.type === "session.status") {
      const statusType = properties.status?.type
      if (!["busy", "retry", "idle"].includes(statusType)) return
      let turnID = rootTurnIDs.get(sessionID)
      if (statusType === "busy" || statusType === "retry") {
        const pending = pendingRootTurns.get(sessionID)
        // A late confirmation of an older input must not reclaim another root.
        const input = pending?.turns.get(pending.confirmedTurnID)
        const input_order = input?.order
        if (input_order < selected_input_sequence && !sessionRecords.get(sessionID)?.published) {
          // The host cannot fence a session it has never admitted.
          pendingRootTurns.delete(sessionID)
          return
        }
        const fresh_user_turn = input_order > selected_input_sequence && pending.confirmedTurnID !== turnID
        if (pending?.confirmedTurnID) {
          turnID = pending.confirmedTurnID
          pendingRootTurns.delete(sessionID)
          rootTurnIDs.set(sessionID, turnID)
        }
        if (!turnID) return
        const root = sessionRecords.get(sessionID)
        if (root?.kind !== "root") return
        if (fresh_user_turn) {
          selected_input_sequence = input_order
          session_wake?.select_root(sessionID, wake_record)
          if (native_model_activation?.id !== sessionID) {
            select_model_root(sessionID, input.nonce, input.model)
          }
        }
        sessionRecords.set(sessionID, {
          ...root,
          published: true,
        })
        return {
          event: event.type,
          session_id: sessionID,
          turn_id: turnID,
          status_type: statusType,
          ...(fresh_user_turn ? { fresh_user_turn: true } : {}),
        }
      } else {
        rootTurnIDs.delete(sessionID)
        pendingRootTurns.delete(sessionID)
        if (!turnID) return
      }
      const projected = {
        event: event.type,
        session_id: sessionID,
        turn_id: turnID,
        status_type: statusType,
      }
      return complete_reply(sessionID, turnID, projected)
    }

    if (event.type === "session.idle") {
      const turnID = rootTurnIDs.get(sessionID)
      rootTurnIDs.delete(sessionID)
      pendingRootTurns.delete(sessionID)
      if (!turnID) return
      return complete_reply(sessionID, turnID, {
        event: event.type,
        session_id: sessionID,
        turn_id: turnID,
      })
    }

    if (event.type === "session.error") {
      clear_attention_state(sessionID, true)
      const turnID = rootTurnIDs.get(sessionID)
      rootTurnIDs.delete(sessionID)
      pendingRootTurns.delete(sessionID)
      if (!turnID) return
      return {
        event: event.type,
        session_id: sessionID,
        turn_id: turnID,
        error_type: properties.error?.name === "MessageAbortedError"
          ? "aborted"
          : "failed",
      }
    }
  }

  const projectChatMessage = async ({ input, output, activation_nonce }) => {
    const sessionID = metadata(input?.sessionID)
    const turnID = metadata(output?.message?.id)
    if (!sessionID || !turnID || !Array.isArray(output?.parts)) return
    if (!output.parts.some((part) =>
      part && typeof part === "object" && part.synthetic !== true)) return
    const kind = classifiedSessionKind(sessionID)
    if (kind === "child" || kind === "unresolved") return
    if (degradedRootSessions.has(sessionID)) return
    const submitted = hint_candidates.delete(sessionID)
      ? { event: "chat.message", session_id: sessionID, turn_id: turnID }
      : undefined
    const pending = pendingRootTurns.get(sessionID)
    if (!pending) {
      pendingRootTurns.set(sessionID, {
        turns: new Map([[turnID, { order: ++input_sequence, nonce: activation_nonce }]]),
      })
      return submitted
    }
    if (
      pending.degradationType ||
      pending.turns.has(turnID)
    ) return
    if (pending.turns.size >= maxPendingTurnCandidates) {
      return markTurnCorrelationAmbiguous(sessionID, "candidate_capacity")
    }
    pending.turns.set(turnID, { order: ++input_sequence, nonce: activation_nonce })
    return submitted
  }

  const project_completed_text = ({ session_id, message_id, evidence }) => {
    const reply = assistant_replies.get(session_id)
    if (reply?.message_id === message_id) reply.evidence = evidence
  }

  // Logonomic resumes a session by relaunching OpenCode with --session, which
  // opens it without emitting any event. The resumed session is reported once
  // this OpenCode's own store has it, so Logonomic can confirm the resume
  // before the user's first turn. The lookup waits for the instance to finish
  // bootstrapping, however long that takes: Logonomic's own resume deadline
  // decides failure, and disposal ends the wait.
  const confirmResumedSession = async (sessionID) => {
    const info = await sessionInfo(sessionID, null)
    if (metadata(info?.id) !== sessionID) return
    enqueue({ kind: "resumed", info: { id: info.id, parentID: info.parentID },
      activation_nonce: randomBytes(16).toString("hex") })
  }

  const projectResumedSession = ({ info, activation_nonce }) => {
    if (reduceSessionFact(info, "lookup") !== "root") return
    // Like the host, a resume selects only a runtime's first root.
    if (!native_model_activation) select_model_root(info.id, activation_nonce)
    return { event: "logonomic.session.resumed", session_id: info.id }
  }

  const event_delivery = create_event_delivery(
    deliveryTimeoutMilliseconds, () => !deliveryCutoffReached,
  )
  const deliver = event_delivery.deliver

  const project_native = async (item) => {
    if (item.kind === "overflow") {
      return { event: "logonomic.delivery_overflow" }
    }
    if (item.kind === "chat.message") return projectChatMessage(item)
    if (item.kind === "completed_text") return project_completed_text(item)
    if (item.kind === "resumed") return projectResumedSession(item)
    if (item.kind === "model_step") return
    if (item.event.type === "session.compacted") {
      return project_context(item.event.type, item.context_sample)
    }
    if (item.event.type === "message.updated") {
      const lifecycle = await projectEvent(item.event, item.wake_record)
      const context = await project_context(item.event.type, item.context_sample)
      return lifecycle && context ? [lifecycle, context] : lifecycle ?? context
    }
    return projectEvent(item.event, item.wake_record)
  }

  // Bind model facts after the lifecycle has projected this item: its root
  // selection and child runs are then decided, including by native lookups.
  const project = async (item) => {
    const native = await project_native(item)
    const activation = native_model_activation
    const admitted = (text) => activation && (text.actor === activation.id ||
      activeChildRuns.get(text.actor)?.rootSessionID === activation.id)
    const input_of = (text) => pendingRootTurns.get(text.actor)?.turns.get(text.turn_id)
    // An assistant record names its model before any model step runs. Only the
    // native step of that same message confirms the model, under the activation
    // that admitted the record or the one its input's own nonce opened.
    const text = item.model_text
    const admitted_text = text && admitted(text)
    const pending_input = text ? input_of(text) : undefined
    if (admitted_text || pending_input) {
      model_candidates.delete(text.actor)
      model_candidates.set(text.actor, {
        text, activation: admitted_text ? activation : undefined, input: pending_input,
      })
      // Future inputs can have assistant records before they select a root.
      // Those records may use spare slots, but never displace an admitted actor.
      if (model_candidates.size > maxModelActors + maxPendingItems) {
        for (const [actor, candidate] of model_candidates) {
          if (!admitted(candidate.text)) {
            model_candidates.delete(actor)
            break
          }
        }
      }
    }
    const step = item.model_step
    const candidate = step && model_candidates.get(step.actor)
    let recorded
    if (candidate && candidate.text.message_id === step.message_id) {
      model_candidates.delete(step.actor)
      const served = candidate.text
      if (admitted(served) && (activation === candidate.activation ||
          activation.nonce === candidate.input?.nonce))
      {
        recorded = record_model(served.actor, served) ? served.actor : undefined
      }
      else
      if (candidate.input && input_of(served) === candidate.input) {
        // A reply establishes its input's model before that input selects its
        // root. A session that proves to be a child discards it with the input.
        candidate.input.model = served
      }
    }
    if (!activation) return native
    const deliveries = Array.isArray(native) ? native : native ? [native] : []
    const carried = new Set()
    for (const delivery of deliveries) {
      if (delivery.session_id !== activation.id) continue
      const actor = delivery.agent_id ?? activation.id
      if (actor === activation.id &&
          (delivery.fresh_user_turn || delivery.event === "logonomic.session.resumed"))
      {
        delivery.activation_nonce = activation.nonce
      }
      // Each child run starts without a model or an unserved record, so none is
      // inherited, and a late update or step after its stop has no run to belong to.
      if (delivery.event.startsWith("logonomic.subagent.")) model_candidates.delete(actor)
      if (delivery.event === "logonomic.subagent.started") native_models.delete(actor)
      // A later fact for this actor is delivered after this lifecycle fact.
      open_model_carriers.delete(actor)
      const update = native_models.get(actor)
      if (update && !carried.has(actor)) {
        delivery.model_state = { version: 1, updates: [update] }
        carried.add(actor)
      }
      if (delivery.event === "logonomic.subagent.stopped") native_models.delete(actor)
    }
    if (recorded && !carried.has(recorded)) {
      const update = native_models.get(recorded)
      const open = open_model_carriers.get(recorded)
      if (open) {
        open.model_state.updates[0] = update
      }
      else {
        const carrier = { event: "message.updated", session_id: activation.id,
          model_state: { version: 1, updates: [update] } }
        open_model_carriers.set(recorded, carrier)
        queued_model_carriers.set(carrier, recorded)
        deliveries.push(carrier)
      }
    }
    return deliveries.length === 1 ? deliveries[0] : deliveries.length ? deliveries : undefined
  }

  // Deliveries leave in projection order, one helper at a time.
  const start_delivery = () => {
    if (delivery_promise || deliveryCutoffReached) return
    delivery_promise = (async () => {
      while (!deliveryCutoffReached && pending_deliveries.length > 0) {
        const delivery = pending_deliveries.shift()
        // A sent carrier is closed; a later fact for its actor needs a new one.
        const carried_actor = queued_model_carriers.get(delivery)
        if (carried_actor !== undefined) {
          queued_model_carriers.delete(delivery)
          if (open_model_carriers.get(carried_actor) === delivery) {
            open_model_carriers.delete(carried_actor)
          }
        }
        await deliver(delivery)
      }
    })().finally(() => {
      delivery_promise = undefined
      if (!deliveryCutoffReached && pending_deliveries.length > 0) start_delivery()
    })
  }

  // Projection follows native arrival order without waiting for earlier helper
  // deliveries, so an item that projects no delivery releases its capacity.
  const start_projection = () => {
    if (projection_promise || deliveryCutoffReached) return
    projection_promise = (async () => {
      while (!deliveryCutoffReached && pendingItems.length > 0) {
        const item = pendingItems.shift()
        if (item.kind === "model_step") {
          --queued_step_slots
          if (open_step_slots.get(item.model_step.actor) === item) open_step_slots.delete(item.model_step.actor)
        }
        const projected = await project(item)
        if (!projected || deliveryCutoffReached) continue
        pending_deliveries.push(...(Array.isArray(projected) ? projected : [projected]))
        start_delivery()
      }
    })().finally(() => {
      projection_promise = undefined
      if (!deliveryCutoffReached && pendingItems.length > 0) start_projection()
    })
  }

  const enqueue = (item) => {
    if (!accepting) return false
    // The bound counts retained core work: unprojected core items and
    // undelivered lifecycle facts. Model step slots and carriers are bounded apart.
    const retained = pendingItems.length - queued_step_slots +
      pending_deliveries.length - queued_model_carriers.size
    if (retained >= maxPendingItems) {
      accepting = false
      clear_pending_items()
      pendingItems.push({ kind: "overflow" })
      start_projection()
      return false
    }
    // Later steps follow this core item in their own slots.
    open_step_slots.clear()
    pendingItems.push(item)
    start_projection()
    return true
  }

  // Steps with no core item between them are projected under the same
  // activation and records, so a repeated step of the same message adds nothing.
  // A step of another message keeps its own slot; projection confirms the one
  // that matches its actor's latest record.
  const enqueue_step = (model_step) => {
    if (!accepting) return
    if (open_step_slots.get(model_step.actor)?.model_step.message_id === model_step.message_id) return
    if (queued_step_slots >= maxModelActors) return
    const slot = { kind: "model_step", model_step }
    open_step_slots.set(model_step.actor, slot)
    ++queued_step_slots
    pendingItems.push(slot)
    start_projection()
  }

  const awaitIdle = async () => {
    while (projection_promise || delivery_promise) await (projection_promise ?? delivery_promise)
  }

  const reachDeliveryCutoff = () => {
    let cutoffStarted = false
    if (!deliveryCutoffReached) {
      deliveryCutoffReached = true
      accepting = false
      clear_pending_items()
      pending_deliveries.length = 0
      open_model_carriers.clear()
      queued_model_carriers.clear()
      cutoffStarted = true
    }
    const lookupsStopped = stopLookupsOnce()
    if (cutoffStarted) reportIncompleteDrain()
    event_delivery.cancel(null)
    return lookupsStopped
  }

  const sessionDiffTool = {
    description:
      "Present an exact Session-change manifest in Logonomic's diff panel.",
    args: {
      manifest_json: {
        type: "string",
        description:
          "Exact UTF-8 JSON logonomic.session_diff version 1 manifest: " +
          '{"capability":"logonomic.session_diff","version":1,"entries":' +
          '[{"display_path":"<path>","unified_diff":"<unified diff>"}]}',
      },
    },
    async execute({ manifest_json: manifestJson }, context) {
      if (sessionDiffDisposalStarted) {
        throw sessionDiffFailure(
          "The Logonomic Session-diff tool is unavailable because the " +
            "OpenCode plugin was disposed.",
        )
      }
      const invocation = createChangesInvocation(
        manifestJson,
        context?.abort,
      )
      activeSessionDiffInvocations.add(invocation)
      try {
        return {
          title: "Session changes presented",
          output: await invocation.result,
        }
      } finally {
        activeSessionDiffInvocations.delete(invocation)
      }
    },
  }

  const changedFilesTool = {
    description:
      "Open a native Logonomic 'Session-selected changed files' panel for " +
      "repository-relative paths already known from this Session's conversation " +
      "context. Use for requests to bring up, open, show, or inspect modified or " +
      "changed files when context already supplies their paths; this tool presents " +
      "context-selected paths and does not discover repository status. It shows " +
      "current changes in this Session's launch worktree, not a commit, a " +
      "revision range or another worktree; use logonomic_show_changes for those. " +
      "Shared-file rows can include other Sessions' edits.",
    args: {
      paths: {
        type: "array",
        items: { type: "string" },
        description:
          "The complete ordered list of repository-relative paths already " +
          "known from this Session's conversation context. Preserve that " +
          "order and include only those paths.",
      },
    },
    async execute({ paths }, context) {
      if (sessionDiffDisposalStarted) {
        throw sessionDiffFailure(
          "The Logonomic changed-file tool is unavailable because the " +
            "OpenCode plugin was disposed.",
        )
      }
      const invocation = createChangesInvocation(
        undefined,
        context?.abort,
        paths,
      )
      activeSessionDiffInvocations.add(invocation)
      try {
        return {
          title: "Session-selected changed files shown",
          output: await invocation.result,
        }
      } finally {
        activeSessionDiffInvocations.delete(invocation)
      }
    },
  }

  const settleActiveSessionDiffInvocations = async () => {
    const activeInvocations = [...activeSessionDiffInvocations]
    await Promise.all(activeInvocations.map(async (invocation) => {
      await invocation.cancel(invocation.disposalMessage)
      await Promise.allSettled([invocation.result])
    }))
  }

  const dispose = () => {
    if (disposePromise) return disposePromise
    sessionDiffDisposalStarted = true
    disposePromise = (async () => {
      try {
        await session_wake?.dispose()
        accepting = false
        const sessionDiffSettlement = settleActiveSessionDiffInvocations()
        const deadline = Date.now() + disposeTimeoutMilliseconds
        const drainDeadline =
          deadline - finalCleanupReservationMilliseconds
        let drained = (!projection_promise && !delivery_promise) || await settlesBeforeDeadline(
          awaitIdle(),
          drainDeadline,
        )
        if (drained) {
          drained = await settlesBeforeDeadline(stopLookupsOnce(), deadline)
          if (drained) {
            await sessionDiffSettlement
            return
          }
        }

        const lookupsStopped = reachDeliveryCutoff()
        // The helper owns wrapper termination and reaping. Disposal waits
        // for that owner to settle; a timer cannot establish process cleanup.
        await Promise.allSettled([lookupsStopped, awaitIdle()])
        await sessionDiffSettlement
      } finally {
        rootTurnIDs.clear()
        pending_questions.clear()
        assistant_replies.clear()
        reply_text.clear()
        hint_candidates.clear()
        pendingRootTurns.clear()
        degradedRootSessions.clear()
        activeChildRuns.clear()
        stoppedChildRuns.clear()
        sessionRecords.clear()
        context_samples.clear()
      }
    })()
    return disposePromise
  }

  const relevantEvents = new Set([
    "session.created",
    "session.updated",
    "session.deleted",
    "session.compacted",
    "message.updated",
    "session.status",
    "session.idle",
    "session.error",
    "permission.asked",
    "permission.replied",
    "question.asked",
    "question.replied",
    "question.rejected",
  ])

  const hooks = {
    tool: {
      "logonomic_show_changes": sessionDiffTool,
      "logonomic_show_changed_files": changedFilesTool,
    },
    dispose,
  }
  if (process.env.OPENCODE_LOGONOMIC_EVENT_RELAY_ENABLED !== "1") {
    return hooks
  }
  hooks.event = ({ event }) => {
    try {
      const model_text = native_model_text(event)
      const wake_record = session_wake?.event(event)
      // Release native text state at native event order, before queued helper
      // delivery. An older queued completion must not erase a newer reply.
      const info = event?.properties?.info
      if (event?.type === "message.updated" && Number.isFinite(info?.time?.completed) &&
          info.time.completed > 0 && reply_text.get(info.sessionID)?.message_id === info.id) {
        reply_text.delete(info.sessionID)
      } else if (event?.type === "session.deleted") {
        reply_text.delete(info?.id)
      } else if (["session.error", "session.idle"].includes(event?.type) ||
          (event?.type === "session.status" && event.properties?.status?.type === "idle")) {
        reply_text.delete(event.properties?.sessionID)
      }
      const model_step = native_model_step(event)
      if (model_step) enqueue_step(model_step)
      if (relevantEvents.has(event?.type)) {
        if (event.type.startsWith("question.")) {
          const properties = event.properties
          if (!properties || typeof properties !== "object") return
          // Only an indication crosses the helper boundary; native answer and
          // question prose must never enter lifecycle metadata or diagnostics.
          const answers = properties.answers
          const valid_answers = Array.isArray(answers) && answers.every((answer) =>
            Array.isArray(answer) && answer.every((value) => typeof value === "string"))
          event = { type: event.type, properties: {
            id: properties.id, sessionID: properties.sessionID, requestID: properties.requestID,
            ...(properties.tool !== undefined ? { tool: {
              messageID: properties.tool?.messageID, callID: properties.tool?.callID,
            } } : {}),
            ...(event.type === "question.replied" && valid_answers ? {
              answer_nonempty: answers.some((answer) => answer.some((value) => value.trim().length > 0)),
            } : {}),
          } }
        }
        enqueue({ kind: "event", event, wake_record, model_text,
          ...(["message.updated", "session.compacted"].includes(event.type)
            ? { context_sample: context_sample(event) } : {}),
        })
      }
    } catch {
      // The editor lifecycle must not depend on Logonomic availability.
    }
  }
  hooks["chat.message"] = async (input, output) => {
    try {
      session_wake?.chat_message(input, output)
      // The input's own nonce opens its root transition if it selects one.
      enqueue({ kind: "chat.message", input, output, activation_nonce: randomBytes(16).toString("hex") })
    } catch {
      // The editor lifecycle must not depend on Logonomic availability.
    }
  }
  hooks["chat.params"] = async (input) => session_wake?.before_model(input)
  // OpenCode does not run a tool whose hook throws.
  hooks["tool.execute.before"] = async (input) => session_wake?.before_tool(input)
  hooks["experimental.text.complete"] = async (input, output) => {
    const session_id = metadata(input?.sessionID)
    const message_id = metadata(input?.messageID)
    const part_id = metadata(input?.partID)
    if (!accepting || !session_id || !message_id || !part_id) return
    let retained = reply_text.get(session_id)
    if (retained?.message_id !== message_id) {
      if (!retained && reply_text.size >= maxPendingItems) {
        enqueue({ kind: "overflow" })
        return
      }
      retained = { message_id, scan: new Assistant_reply_evidence() }
      reply_text.set(session_id, retained)
    }
    if (retained.part_id === part_id) return
    retained.part_id = part_id
    retained.scan.append(output?.text)
    enqueue({ kind: "completed_text", session_id, message_id,
      evidence: retained.scan.snapshot() })
  }
  const resumedSessionID = metadata(
    process.env.OPENCODE_LOGONOMIC_RESUME_SESSION,
  )
  if (resumedSessionID) void confirmResumedSession(resumedSessionID)
  return hooks
}

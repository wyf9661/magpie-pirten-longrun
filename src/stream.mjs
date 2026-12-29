import { classifyErrorBody, classifyLimit } from "./continuity.mjs"

const MAX_PREFIX_BYTES = 64 * 1024
const STARTUP_TIMEOUT_MS = 1000

function eventInfo(block) {
  const lines = block.split(/\r?\n/)
  const event = lines.find((line) => line.startsWith("event:"))?.slice(6).trim()
  const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n")
  let payload
  try { payload = JSON.parse(data) } catch {}
  return { event, data, payload, type: payload?.type ?? event }
}

function emptyPrelude(type, payload) {
  if (type === "response.output_item.added" || type === "response.output_item.done") {
    const item = payload?.item
    if (item?.type === "message" && Array.isArray(item.content) && item.content.length === 0) return true
    return item?.type === "reasoning" && Array.isArray(item.summary) && item.summary.length === 0
      && typeof item.encrypted_content !== "string"
  }
  if ([
    "response.content_part.added", "response.content_part.done",
    "response.reasoning_summary_part.added", "response.reasoning_summary_part.done",
    "response.reasoning_part.added", "response.reasoning_part.done",
  ].includes(type)) {
    const part = payload?.part
    return ["output_text", "summary_text", "reasoning_text"].includes(part?.type) && part.text === ""
  }
  return false
}

function hasOutput(payload, type) {
  if (!payload) return false
  if (emptyPrelude(type, payload)) return false
  if (Array.isArray(payload.response?.output) && payload.response.output.length > 0) return true
  if (Array.isArray(payload.output) && payload.output.length > 0) return true
  if (type === "response.output_item.added" && payload.item) {
    const item = payload.item
    if (Array.isArray(item.content) && item.content.length > 0) return true
    if (typeof item.type === "string" && item.type !== "message") return true
    if (typeof item.output_text === "string" && item.output_text) return true
    if (typeof item.arguments === "string" && item.arguments) return true
    if (typeof item.input === "string" && item.input) return true
  }
  return [
    "response.output_item.added", "response.output_item.done", "response.content_part.added",
    "response.content_part.done", "response.output_text.delta", "response.output_text.done",
    "response.reasoning_summary_part.added", "response.reasoning_summary_text.delta",
    "response.reasoning_text.delta", "response.function_call_arguments.delta",
    "response.function_call_arguments.done", "response.custom_tool_call_input.delta",
  ].includes(type)
}

class Scanner {
  decoder = new TextDecoder()
  text = ""
  started = false
  ended = false
  limit = null
  errorText = ""
  terminalFailure = false

  push(chunk, final = false) {
    this.text += this.decoder.decode(chunk, { stream: !final })
    if (final) this.text += "\n\n"
    let boundary
    while ((boundary = this.text.match(/\r?\n\r?\n/))) {
      const block = this.text.slice(0, boundary.index)
      this.text = this.text.slice(boundary.index + boundary[0].length)
      const info = eventInfo(block)
      if (hasOutput(info.payload, info.type)) this.started = true
      const doneMark = info.data.trim() === "[DONE]"
      if (!this.ended && (info.type === "response.failed" || info.type === "error")) {
        this.terminalFailure = true
        if (!this.started) {
          const error = info.payload?.response?.error ?? info.payload?.error ?? info.payload
          const message = typeof error?.message === "string" ? error.message
            : typeof error === "string" ? error : info.data
          this.errorText = message.slice(0, 1000)
          this.limit = classifyLimit(message)
        }
        this.ended = true
      } else if (info.type === "response.completed" || info.type === "response.incomplete" || doneMark) {
        this.terminalFailure = this.terminalFailure || info.type === "response.incomplete"
        this.ended = true
      } else if (info.type && !["response.created", "response.in_progress", "ping"].includes(info.type)
        && !emptyPrelude(info.type, info.payload)
        && !(info.type === "response.output_item.added" && hasOutput(info.payload, info.type))) {
        this.started = true
      }
    }
  }
}

function rebuild(response, body) {
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  headers.delete("transfer-encoding")
  const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers })
  for (const name of ["url", "redirected", "type"]) {
    try { Object.defineProperty(wrapped, name, { value: response[name] }) } catch {}
  }
  return wrapped
}

export async function inspectStream(response, {
  peek = true,
  startupTimeoutMs = STARTUP_TIMEOUT_MS,
} = {}) {
  const contentType = response.headers.get("content-type") ?? ""
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase()
  if (!peek || !response.body || mediaType !== "text/event-stream") {
    return { response, limit: null, errorText: "", started: false }
  }
  const reader = response.body.getReader()
  const scanner = new Scanner()
  const prefix = []
  let pending
  let finished = false
  let bytes = 0
  const release = () => { try { reader.releaseLock() } catch {} }
  try {
    const deadline = Date.now() + Math.max(1, startupTimeoutMs)
    while (!scanner.started && !scanner.ended && bytes < MAX_PREFIX_BYTES) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      pending = reader.read()
      pending.catch(() => {})
      let timer
      const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), remaining) })
      let chunk
      try { chunk = await Promise.race([pending, timeout]) } finally { clearTimeout(timer) }
      if (chunk === null) break
      pending = undefined
      if (chunk.done) {
        finished = true
        scanner.push(undefined, true)
        break
      }
      const inspected = chunk.value.subarray(0, MAX_PREFIX_BYTES - bytes)
      const remainder = chunk.value.subarray(inspected.byteLength)
      prefix.push(inspected)
      bytes += inspected.byteLength
      scanner.push(inspected)
      if (remainder.byteLength) pending = Promise.resolve({ done: false, value: remainder })
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    release()
    throw error
  }
  const retryable = !scanner.started && scanner.ended
    ? scanner.limit ?? classifyLimit(scanner.errorText)
    : null
  const errorText = retryable ? scanner.errorText : ""
  const terminalFailure = scanner.terminalFailure
  let index = 0
  const body = new ReadableStream({
    async pull(controller) {
      try {
        if (index < prefix.length) {
          controller.enqueue(prefix[index])
          prefix[index++] = undefined
          return
        }
        if (finished) {
          release()
          controller.close()
          return
        }
        const next = pending ?? reader.read()
        pending = undefined
        const chunk = await next
        if (chunk.done) {
          finished = true
          scanner.push(undefined, true)
          release()
          controller.close()
        } else {
          scanner.push(chunk.value)
          controller.enqueue(chunk.value)
        }
      } catch (error) {
        controller.error(error)
        await reader.cancel(error).catch(() => {})
        release()
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {})
      release()
    },
  })
  return { response: rebuild(response, body), limit: retryable, errorText, started: scanner.started, terminalFailure }
}

function concatChunks(chunks) {
  const length = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const out = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export async function probeNonStream(response, { maxBytes = 64 * 1024 } = {}) {
  if (!response.body) return { limit: null, response }
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  let done = false
  let failure
  try {
    while (size <= maxBytes) {
      const next = await reader.read()
      if (next.done) {
        done = true
        break
      }
      chunks.push(next.value)
      size += next.value.byteLength
    }
  } catch (error) {
    failure = error
  } finally {
    if (failure) {
      await reader.cancel(failure).catch(() => {})
      try { reader.releaseLock() } catch {}
    }
  }
  if (failure) throw failure
  const buffer = concatChunks(chunks)
  const kind = classifyErrorBody(buffer, { status: response.status })
  if (kind) {
    if (!done) await reader.cancel().catch(() => {})
    try { reader.releaseLock() } catch {}
    return { limit: kind, response: null }
  }
  if (done) {
    try { reader.releaseLock() } catch {}
    return { limit: null, response: rebuild(response, buffer) }
  }
  let index = 0
  const body = new ReadableStream({
    async pull(controller) {
      try {
        if (index < chunks.length) {
          controller.enqueue(chunks[index++])
          return
        }
        const next = await reader.read()
        if (next.done) {
          try { reader.releaseLock() } catch {}
          controller.close()
        } else {
          controller.enqueue(next.value)
        }
      } catch (error) {
        controller.error(error)
        await reader.cancel(error).catch(() => {})
        try { reader.releaseLock() } catch {}
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {})
      try { reader.releaseLock() } catch {}
    },
  })
  return { limit: null, response: rebuild(response, body) }
}

import { BASE } from "./context.mjs"
import { errorResponse } from "./http.mjs"
import { foldResponsesInput, normalizeConfig, redactResponsesBody } from "./continuation.mjs"
import { enforceTokenBudget, estimateTokens } from "./budget.mjs"
import {
  identityKey, rewriteRequestForAlias, sessionHash,
} from "./continuity.mjs"
import { inspectStream, probeNonStream } from "./stream.mjs"

export const CODEX_UA = "codex_cli_rs/0.178.0"
const MIN_CODEX_VERSION = [0, 178, 0]
const DEFAULT_TRIGGER_TURNS = 90
const DEFAULT_RETAINED_TURNS = 14
const DEFAULT_MAX_INPUT_TOKENS = 170_000
const MAX_CALL_RETRIES = 2
const MAX_CONTEXT_RETRIES = 2
const DEFAULT_TURN_HOLD_TURNS = 1
const BUDGET_TTL_MS = 2 * 60 * 60 * 1000
const BUDGET_MAX_ENTRIES = 512
const RESPONSES_PATH = `${new URL(BASE).pathname.replace(/\/+$/, "")}/responses`
const BASE_URL = new URL(BASE)
const HOP_HEADERS = new Set([
  "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "content-length", "content-encoding",
  "expect", "authorization", "x-api-key", "x-goog-api-key",
  "cookie", "set-cookie", "origin", "referer", "forwarded", "dnt", "proxy-connection", "x-real-ip",
])
const BOUNDARY_MESSAGES = {
  call_100: "Pirten session alias handoff was not accepted after bounded local recovery; retry with another account or start a new session.",
  turn_100: "Pirten conversation handoff was not accepted after bounded local recovery; retry with another account or start a new session.",
  context_250k: "Pirten input handoff was not accepted after bounded local recovery; retry with another account or start a new session.",
}

const isObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value))
const nonempty = (value) => typeof value === "string" && value.trim().length > 0

function compareVersion(parts) {
  for (let index = 0; index < 3; index++) {
    const difference = Number(parts[index]) - MIN_CODEX_VERSION[index]
    if (difference !== 0) return difference > 0
  }
  return true
}

export function chooseUserAgent(current) {
  const value = String(current ?? "").trim()
  const match = /^codex_cli_rs\/(\d+)\.(\d+)\.(\d+)(?:$|[^\d.])/i.exec(value)
  return match && compareVersion(match.slice(1, 4)) ? value : CODEX_UA
}

function sameConfiguredOrigin(target) {
  return target.origin === BASE_URL.origin && target.protocol === BASE_URL.protocol
}

function cleanHeaders(source, apiKey, { json = false } = {}) {
  const outgoing = new Headers()
  for (const [name, value] of new Headers(source)) {
    const lower = name.toLowerCase()
    if (HOP_HEADERS.has(lower) || lower.startsWith("x-magpie-")
      || lower.startsWith("sec-") || lower.startsWith("x-forwarded-")) continue
    outgoing.set(name, value)
  }
  outgoing.set("authorization", `Bearer ${apiKey}`)
  outgoing.set("user-agent", chooseUserAgent(outgoing.get("user-agent")))
  outgoing.set("accept-encoding", "identity")
  if (json) outgoing.set("content-type", "application/json")
  return outgoing
}

async function requestShape(input, init = {}) {
  const request = input instanceof Request ? input : null
  const url = new URL(request ? request.url : String(input))
  const method = String(init.method ?? request?.method ?? "GET").toUpperCase()
  const headers = new Headers(request?.headers)
  if (init.headers !== undefined) {
    for (const [name, value] of new Headers(init.headers)) headers.set(name, value)
  }
  const signal = init.signal ?? request?.signal
  const body = init.body !== undefined
    ? init.body
    : request && method !== "GET" && method !== "HEAD"
      ? await request.clone().arrayBuffer()
      : undefined
  return { url, method, headers, signal, body }
}

function bodyText(body) {
  if (typeof body === "string") return body
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body)
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(body)
  return null
}

function transportFailure(error, signal) {
  if (signal?.aborted) throw error
  return errorResponse("Pirten request failed before a reply arrived.", 503, "upstream_unavailable")
}

function boundaryResponse(kind) {
  return errorResponse(BOUNDARY_MESSAGES[kind], 503, "upstream_unavailable")
}

function rebuildResponse(response, headers) {
  const wrapped = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
  for (const name of ["url", "redirected", "type"]) {
    try { Object.defineProperty(wrapped, name, { value: response[name] }) } catch {}
  }
  return wrapped
}

function stripTurnHoldHeader(response) {
  if (!response) return response
  const headers = new Headers(response.headers)
  if (!headers.has("x-magpie-turn-hold")) return response
  headers.delete("x-magpie-turn-hold")
  return rebuildResponse(response, headers)
}

function finalizeTurnHold(response, turns, terminalFailure = false) {
  if (!response) return response
  const headers = new Headers(response.headers)
  const contentType = (headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase()
  const eligible = !terminalFailure && Boolean(turns) && response.status >= 200 && response.status < 300
    && response.status !== 204 && response.status !== 205 && response.status !== 206
    && Boolean(response.body) && contentType === "text/event-stream"
  const old = headers.get("x-magpie-turn-hold")
  if (eligible) headers.set("x-magpie-turn-hold", String(turns))
  else headers.delete("x-magpie-turn-hold")
  const next = headers.get("x-magpie-turn-hold")
  if (next === old) return response
  return rebuildResponse(response, headers)
}

export function createLoader({ store, options = {} } = {}) {
  if (!store || typeof store.reserve !== "function") throw new Error("Pirten loader requires an alias store")
  const redactOptions = normalizeConfig(options)
  const triggerTurns = redactOptions.triggerTurns || DEFAULT_TRIGGER_TURNS
  const retainedTurns = redactOptions.maxRetainedTurns || DEFAULT_RETAINED_TURNS
  const maxInputTokens = Number(options.maxInputTokens) > 0 ? Number(options.maxInputTokens) : DEFAULT_MAX_INPUT_TOKENS
  const streamStartupTimeoutMs = Number(options.streamStartupTimeoutMs) > 0 ? Number(options.streamStartupTimeoutMs) : 1000
  const turnHoldTurns = Number.isSafeInteger(options.turnHoldTurns)
    ? Math.max(1, Math.min(8, options.turnHoldTurns))
    : DEFAULT_TURN_HOLD_TURNS
  const budgets = new Map()

  const pruneBudgets = () => {
    const cutoff = Date.now() - BUDGET_TTL_MS
    for (const [key, row] of budgets) if (row.until < cutoff) budgets.delete(key)
    while (budgets.size > BUDGET_MAX_ENTRIES) budgets.delete(budgets.keys().next().value)
  }

  const learnedBudget = (scope) => {
    const row = budgets.get(scope)
    if (!row) return undefined
    if (row.until < Date.now()) {
      budgets.delete(scope)
      return undefined
    }
    return row.cap
  }

  const tightenBudget = (scope, tokens) => {
    pruneBudgets()
    const floor = Math.min(48_000, maxInputTokens)
    const candidate = Math.max(floor, Math.min(maxInputTokens, Math.floor(tokens * 0.78)))
    const previous = learnedBudget(scope)
    const next = previous === undefined ? candidate : Math.min(previous, candidate)
    budgets.set(scope, { cap: next, until: Date.now() + BUDGET_TTL_MS })
    return next
  }

  function prepareBody(original, { maxTokens, forceTurns = null } = {}) {
    const redacted = redactResponsesBody(original, redactOptions)
    const source = redacted.changed ? redacted.body : original
    const next = { ...source }
    if (Array.isArray(source.input)) {
      let input = source.input
      const overheadTokens = estimateTokens(JSON.stringify([source.instructions ?? "", source.tools ?? []]))
      const folded = foldResponsesInput(input, {
        triggerTurns,
        maxRetainedTurns: forceTurns ?? retainedTurns,
        ...(forceTurns ? { force: true } : {}),
      })
      if (folded) {
        input = folded.input
        const budgeted = enforceTokenBudget(folded.input, {
          overheadTokens,
          maxTokens: maxTokens ?? maxInputTokens,
          maxTailTurns: forceTurns ?? retainedTurns,
        })
        if (budgeted.changed) input = budgeted.input
      } else {
        const budgeted = enforceTokenBudget(input, { overheadTokens, maxTokens: maxTokens ?? maxInputTokens })
        if (budgeted.changed) input = budgeted.input
      }
      next.input = input
    }
    delete next.previous_response_id
    delete next.conversation
    return next
  }

  async function directFetch(shape, apiKey) {
    try {
      const response = await globalThis.fetch(shape.url, {
        method: shape.method,
        headers: cleanHeaders(shape.headers, apiKey),
        body: shape.body,
        redirect: "manual",
        signal: shape.signal,
      })
      return stripTurnHoldHeader(response)
    } catch (error) {
      return transportFailure(error, shape.signal)
    }
  }

  async function fetchResponses(shape, getAuth) {
    const fresh = await getAuth()
    if (!fresh || fresh.type !== "api" || !nonempty(fresh.key)) {
      return errorResponse("Pirten API key is missing; sign in again.", 401, "sign_in_required", { signIn: "expired" })
    }
    const text = bodyText(shape.body)
    if (text === null) return directFetch(shape, fresh.key)
    let original
    try { original = JSON.parse(text) } catch { return directFetch(shape, fresh.key) }
    if (!isObject(original)) return directFetch(shape, fresh.key)

    const identity = identityKey(shape.headers, original)
    const scope = `${sessionHash(String(fresh.key))}\0${identity}`
    let contextBudget = learnedBudget(scope) ?? maxInputTokens
    let prepared = prepareBody(original, { maxTokens: contextBudget })
    let callRetries = 0
    let turnRetried = false
    let contextRetries = 0
    let reservation = store.reserve(scope)
    let alias = reservation.alias
    let clearTurnState = reservation.rotated

    const rotate = () => {
      const next = store.reserve(scope, { force: true, previousAlias: alias })
      alias = next.alias
      clearTurnState = true
    }

    for (;;) {
      const current = await getAuth()
      if (!current || current.type !== "api" || !nonempty(current.key)) {
        return errorResponse("Pirten API key is missing; sign in again.", 401, "sign_in_required", { signIn: "expired" })
      }
      const rewritten = rewriteRequestForAlias({
        headers: shape.headers,
        body: prepared,
        alias,
        clearTurnState,
      })
      const headers = cleanHeaders(rewritten.headers, current.key, { json: true })
      let response
      try {
        response = await globalThis.fetch(shape.url, {
          method: "POST",
          headers,
          body: JSON.stringify(rewritten.body),
          redirect: "manual",
          signal: shape.signal,
        })
      } catch (error) {
        return transportFailure(error, shape.signal)
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
      const inspected = contentType.includes("text/event-stream")
        ? await inspectStream(response, { peek: true, startupTimeoutMs: streamStartupTimeoutMs })
        : response.ok
          ? { response, limit: null }
          : await probeNonStream(response)

      if (!inspected.limit) return finalizeTurnHold(inspected.response, turnHoldTurns, inspected.terminalFailure === true)
      if (inspected.response?.body) await inspected.response.body.cancel().catch(() => {})
      const kind = inspected.limit

      if (kind === "call_100") {
        if (callRetries >= MAX_CALL_RETRIES) return boundaryResponse(kind)
        callRetries++
        rotate()
        continue
      }
      if (kind === "turn_100") {
        if (turnRetried) return boundaryResponse(kind)
        turnRetried = true
        rotate()
        prepared = prepareBody(original, { maxTokens: contextBudget, forceTurns: 4 })
        continue
      }
      if (kind === "context_250k") {
        if (contextRetries >= MAX_CONTEXT_RETRIES) return boundaryResponse(kind)
        contextRetries++
        const currentTokens = estimateTokens(JSON.stringify(prepared))
        const learned = tightenBudget(scope, currentTokens)
        contextBudget = Math.max(4000, Math.min(Math.floor(contextBudget * 0.62), learned))
        rotate()
        prepared = prepareBody(original, {
          maxTokens: contextBudget,
          forceTurns: contextRetries === 1 ? 8 : 4,
        })
        continue
      }
      return boundaryResponse(kind)
    }
  }

  return async function loader(getAuth) {
    const auth = await getAuth()
    if (!auth || auth.type !== "api" || !nonempty(auth.key)) return {}
    return {
      baseURL: BASE,
      apiKey: auth.key,
      headers: {},
      async fetch(input, init = {}) {
        const shape = await requestShape(input, init)
        if (!sameConfiguredOrigin(shape.url)) {
          return errorResponse("Pirten request target is outside the configured API origin.", 400, "invalid_request")
        }
        if (shape.method === "POST" && shape.url.pathname === RESPONSES_PATH) {
          return fetchResponses(shape, getAuth)
        }
        const fresh = await getAuth()
        if (!fresh || fresh.type !== "api" || !nonempty(fresh.key)) {
          return errorResponse("Pirten API key is missing; sign in again.", 401, "sign_in_required", { signIn: "expired" })
        }
        return directFetch(shape, fresh.key)
      },
    }
  }
}

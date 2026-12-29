import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { MagpiePirtenLongRunPlugin } from "../index.mjs"
import { countModelTurns } from "../src/continuation.mjs"

const BASE = "https://free.pirten.com/v1"
const MODEL = "gpt-6.3-astra"
const CALL_LIMIT = "Pirten: 本会话累计调用已达 100 次上限，请新开会话继续"
const TURN_LIMIT = "Pirten: 当前会话已达 100 轮上限，请新开会话继续"
const CONTEXT_LIMIT = "Pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续"

const event = (type, payload = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`

function jsonError(message, status = 400) {
  return Response.json({ error: { type: "invalid_request_error", message } }, { status })
}

function parseBody(init) {
  return typeof init.body === "string" ? JSON.parse(init.body) : JSON.parse(new TextDecoder().decode(init.body))
}

function conversation(turns, build = (index) => [
  { role: "user", content: `question ${index}` },
  { role: "assistant", content: `answer ${index}` },
]) {
  const input = []
  for (let index = 0; index < turns; index++) input.push(...build(index))
  return input
}

function heavyHistory(turns = 20, chars = 9000) {
  const input = [{ role: "user", content: "RULE keep src/project-alpha and all constraints" }]
  for (let index = 0; index < turns; index++) {
    input.push(
      { type: "function_call", call_id: `c_${index}`, name: "read_file", arguments: `{"path":"f${index}"}` },
      { type: "function_call_output", call_id: `c_${index}`, output: `OUT-${index}:` + "x".repeat(chars) },
    )
  }
  input.push({ role: "user", content: "LATEST continue" })
  return input
}

function assertToolPairs(input) {
  const pending = new Set()
  for (const item of input) {
    if (["function_call", "custom_tool_call", "local_shell_call"].includes(item.type)) pending.add(item.call_id)
    if (["function_call_output", "custom_tool_call_output", "local_shell_call_output"].includes(item.type)) {
      assert.equal(pending.has(item.call_id), true)
      pending.delete(item.call_id)
    }
  }
  assert.equal(pending.size, 0)
}

async function withPlugin(run, options = {}, initialKey = "sk-pirten-test-secret") {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-plugin-"))
  const originalFetch = globalThis.fetch
  try {
    const plugin = await MagpiePirtenLongRunPlugin({}, { stateDir: dir, ...options })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: initialKey }))
    await run({ dir, loader, plugin })
  } finally {
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  }
}

function send(loader, input, headers = {}, extra = {}) {
  return loader.fetch(BASE + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-session": "session-root", ...headers },
    body: JSON.stringify({ model: MODEL, stream: true, input, ...extra }),
  })
}

test("请求发往正确 Responses 地址、使用最新 key 与 Codex UA，并清理 Magpie 内部头", async () => {
  await withPlugin(async ({ dir, loader }) => {
    const seen = []
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), headers: new Headers(init.headers), body: parseBody(init) })
      return new Response('data: {"type":"response.output_text.delta","delta":"ok"}\\n\\n', {
        status: 200, headers: { "content-type": "text/event-stream" },
      })
    }
    const root = "01a2b104-64ad-79f0-9f27-90d5a5fb1ec4"
    const installation = "90c12379-d93f-4173-8000-111111111111"
    const response = await send(loader, [{ role: "user", content: "hello" }], {
      "x-magpie-session": root,
      "session-id": root,
      "thread-id": root,
      "x-client-request-id": root,
      "x-codex-window-id": `${root}:0`,
      "x-codex-turn-state": "old-state",
      "x-magpie-subagent": "child",
      "x-magpie-work-dir": "/tmp/work",
      "user-agent": "codex_cli_rs/0.200.1 (Windows; x64)",
    }, {
      prompt_cache_key: root,
      metadata: { session_id: root, installation_id: installation },
      client_metadata: {
        session_id: root,
        thread_id: root,
        installation_id: installation,
        "x-codex-window-id": `${root}:0`,
        "x-codex-turn-state": "old-state",
      },
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("x-magpie-turn-hold"), "1")
    assert.equal(seen.length, 1)
    assert.equal(seen[0].url, BASE + "/responses")
    assert.equal(seen[0].headers.get("authorization"), "Bearer sk-pirten-test-secret")
    assert.equal(seen[0].headers.get("user-agent"), "codex_cli_rs/0.200.1 (Windows; x64)")
    assert.equal(seen[0].headers.get("accept-encoding"), "identity")
    assert.equal([...seen[0].headers.keys()].some((name) => name.startsWith("x-magpie-")), false)
    const alias = seen[0].headers.get("session-id")
    assert.match(alias, /^[0-9a-f-]{36}$/)
    assert.notEqual(alias, root)
    assert.equal(seen[0].headers.get("thread-id"), alias)
    assert.equal(seen[0].headers.get("x-client-request-id"), alias)
    assert.equal(seen[0].headers.get("x-codex-window-id"), `${alias}:0`)
    assert.equal(seen[0].headers.get("x-codex-turn-state"), null)
    assert.equal(seen[0].body.prompt_cache_key, alias)
    assert.equal(seen[0].body.metadata.session_id, alias)
    assert.equal(seen[0].body.metadata.installation_id, installation)
    assert.equal(seen[0].body.client_metadata.session_id, alias)
    assert.equal(seen[0].body.client_metadata.installation_id, installation)
    assert.equal(seen[0].body.client_metadata["x-codex-window-id"], `${alias}:0`)
    assert.equal(JSON.stringify(seen[0].body).includes(root), false)

    const state = await readFile(join(dir, "sessions.json"), "utf8")
    assert.equal(state.includes("sk-pirten-test-secret"), false)
    assert.equal(state.includes(root), false)
  })
})

test("非流式成功响应保持原样但不申请成员 hold", async () => {
  await withPlugin(async ({ loader }) => {
    globalThis.fetch = async () => Response.json({ status: "completed", output: [] })
    const response = await send(loader, [{ role: "user", content: "hello" }], { "session-id": "non-stream" }, { stream: false })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("x-magpie-turn-hold"), null)
    assert.deepEqual(await response.json(), { status: "completed", output: [] })
  })
})

test("每次 fetch 重新读取 getAuth，旧或非 Codex UA 被替换", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-auth-"))
  const originalFetch = globalThis.fetch
  try {
    let key = "sk-first"
    let version = 1
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push({ auth: new Headers(init.headers).get("authorization"), ua: new Headers(init.headers).get("user-agent") })
      return Response.json({ ok: version++ })
    }
    const plugin = await MagpiePirtenLongRunPlugin({}, { stateDir: dir })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key }))
    await send(loader, [{ role: "user", content: "one" }], { "user-agent": "codex_cli_rs/0.170.9" })
    key = "sk-second"
    await send(loader, [{ role: "user", content: "two" }], { "user-agent": "magpie/1.2.3" })
    assert.deepEqual(seen, [
      { auth: "Bearer sk-first", ua: "codex_cli_rs/0.178.0" },
      { auth: "Bearer sk-second", ua: "codex_cli_rs/0.178.0" },
    ])
  } finally {
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  }
})

test("重试前重新读取最新 API key，并剥离 Cookie/Origin/Sec 等客户端头", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-retry-auth-"))
  const originalFetch = globalThis.fetch
  try {
    let key = "sk-first"
    let calls = 0
    const seen = []
    globalThis.fetch = async (_url, init) => {
      const headers = new Headers(init.headers)
      seen.push(headers)
      calls++
      if (calls === 1) {
        key = "sk-second"
        return jsonError(CALL_LIMIT)
      }
      return Response.json({ status: "completed", output: [] })
    }
    const plugin = await MagpiePirtenLongRunPlugin({}, { stateDir: dir })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key }))
    const response = await send(loader, [{ role: "user", content: "hi" }], {
      cookie: "session=abc",
      origin: "https://browser.example",
      referer: "https://browser.example/page",
      "sec-fetch-site": "cross-site",
      "x-forwarded-for": "203.0.113.1",
    })
    assert.equal(response.status, 200)
    assert.equal(calls, 2)
    assert.equal(seen[0].get("authorization"), "Bearer sk-first")
    assert.equal(seen[1].get("authorization"), "Bearer sk-second")
    for (const headers of seen) {
      for (const name of ["cookie", "origin", "referer", "sec-fetch-site", "x-forwarded-for"]) {
        assert.equal(headers.get(name), null, `${name} must not be forwarded`)
      }
    }
  } finally {
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  }
})

test("100 次上限零输出换 alias 重试且保留原历史", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push({ headers: new Headers(init.headers), body: parseBody(init) })
      return seen.length === 1 ? jsonError(CALL_LIMIT) : Response.json({ status: "completed", output: [] })
    }
    const input = conversation(25)
    const response = await send(loader, input, { "session-id": "call-session", "thread-id": "call-session" })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 2)
    assert.notEqual(seen[0].headers.get("session-id"), seen[1].headers.get("session-id"))
    assert.notEqual(seen[0].body.prompt_cache_key, seen[1].body.prompt_cache_key)
    assert.equal(countModelTurns(seen[1].body.input), 25)
    assert.equal(JSON.stringify(seen[1].body.input).includes("magpie-pirten-longrun-checkpoint"), false)
  })
})

test("100 轮上限强制折叠到最近 4 轮并换 alias", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push({ headers: new Headers(init.headers), body: parseBody(init) })
      return seen.length === 1 ? jsonError(TURN_LIMIT) : Response.json({ status: "completed", output: [] })
    }
    const response = await send(loader, conversation(40), { "session-id": "turn-session" })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 2)
    assert.notEqual(seen[0].headers.get("session-id"), seen[1].headers.get("session-id"))
    assert.equal(countModelTurns(seen[1].body.input), 4)
    assert.match(JSON.stringify(seen[1].body.input), /<magpie-pirten-longrun-checkpoint>/)
  })
})

test("100 轮上限同时超出 token 预算时，重试请求确实比首次更小", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return seen.length === 1 ? jsonError(TURN_LIMIT) : Response.json({ status: "completed", output: [] })
    }
    const input = [{ role: "user", content: "RULE start" }]
    for (let index = 0; index < 100; index++) {
      input.push(
        { type: "function_call", call_id: `c_${index}`, name: "read", arguments: "{}" },
        { type: "function_call_output", call_id: `c_${index}`, output: `OUT-${index}:` + "x".repeat(9000) },
      )
    }
    const response = await send(loader, input, { "session-id": "turn-heavy-session" })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 2)
    assert.ok(JSON.stringify(seen[1].input).length < JSON.stringify(seen[0].input).length)
    assert.ok(countModelTurns(seen[1].input) <= 5)
    assert.equal(JSON.stringify(seen[1].input).includes("RULE start"), true)
    assertToolPairs(seen[1].input)
  })
})

test("250K 上下文错误收紧预算重试；耗尽返回不含配额关键词的 503", async () => {
  await withPlugin(async ({ loader }) => {
    const bodies = []
    let calls = 0
    globalThis.fetch = async (_url, init) => {
      bodies.push(parseBody(init))
      calls++
      if (calls === 1) return jsonError(CONTEXT_LIMIT)
      return Response.json({ status: "completed", output: [] })
    }
    const response = await send(loader, heavyHistory(), { "session-id": "context-session" })
    assert.equal(response.status, 200)
    assert.equal(bodies.length, 2)
    assert.ok(JSON.stringify(bodies[1].input).length < JSON.stringify(bodies[0].input).length)
    assert.equal(JSON.stringify(bodies[1].input).includes("RULE keep"), true)
    assert.equal(JSON.stringify(bodies[1].input).includes("LATEST continue"), true)
    assertToolPairs(bodies[1].input)

    globalThis.fetch = async () => jsonError(CONTEXT_LIMIT)
    const failed = await send(loader, heavyHistory(10, 7000), { "session-id": "context-fail" })
    assert.equal(failed.status, 503)
    const payload = await failed.json()
    assert.equal(payload.error.code, "upstream_unavailable")
    assert.equal(/上限|额度|用量|\blimit\b|\bquota\b/i.test(JSON.stringify(payload)), false)
  }, { maxInputTokens: 60_000 })
})

test("并发同会话同时撞 100 次上限时复用同一个新 alias", async () => {
  await withPlugin(async ({ loader }) => {
    const byAlias = new Map()
    let initial
    globalThis.fetch = async (_url, init) => {
      const body = parseBody(init)
      const alias = body.prompt_cache_key
      if (!initial) initial = alias
      byAlias.set(alias, (byAlias.get(alias) ?? 0) + 1)
      return alias === initial ? jsonError(CALL_LIMIT) : Response.json({ status: "completed", output: [] })
    }
    const [left, right] = await Promise.all([
      send(loader, conversation(5), { "session-id": "concurrent-session" }),
      send(loader, conversation(6), { "session-id": "concurrent-session" }),
    ])
    assert.equal(left.status, 200)
    assert.equal(right.status, 200)
    assert.equal(byAlias.size, 2)
    assert.deepEqual([...byAlias.values()].sort((a, b) => a - b), [2, 2])
  })
})

test("SSE 初始上限失败可零输出重试，已输出失败不重放", async () => {
  await withPlugin(async ({ loader }) => {
    let attempts = 0
    const completed = event("response.completed", { response: { status: "completed", output: [] } })
    globalThis.fetch = async () => {
      attempts++
      if (attempts === 1) {
        return new Response(
          event("response.created", { response: { output: [] } }) +
          event("response.failed", { response: { error: { message: CALL_LIMIT } } }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        )
      }
      return new Response(completed, {
        status: 200,
        headers: { "content-type": "text/event-stream", "content-length": "999" },
      })
    }
    const ok = await send(loader, conversation(3), { "session-id": "sse-retry" })
    assert.equal(attempts, 2)
    assert.equal(await ok.text(), completed)
    assert.equal(ok.headers.get("content-length"), null)

    attempts = 0
    const partial = event("response.created", { response: { output: [] } }) +
      event("response.output_text.delta", { delta: "already sent" }) +
      event("response.failed", { response: { error: { message: TURN_LIMIT } } })
    globalThis.fetch = async () => {
      attempts++
      return new Response(partial, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    const handed = await send(loader, conversation(3), { "session-id": "sse-output" })
    assert.equal(attempts, 1)
    assert.equal(await handed.text(), partial)
  })
})

test("非上限 SSE 失败与 incomplete 终态不申请成员 hold", async () => {
  await withPlugin(async ({ loader }) => {
    for (const terminal of [
      event("response.failed", { response: { error: { message: "upstream exploded" } } }),
      event("response.incomplete", { response: { output: [] } }),
    ]) {
      globalThis.fetch = async () => new Response(
        event("response.created", { response: { output: [] } }) + terminal + "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )
      const response = await send(loader, conversation(2), { "session-id": `non-limit-${terminal.includes("incomplete")}` })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get("x-magpie-turn-hold"), null)
      await response.text()
    }
    const textProfile = new Response(JSON.stringify({ status: "completed" }), {
      status: 200,
      headers: { "content-type": 'application/json; profile="text/event-stream"' },
    })
    globalThis.fetch = async () => textProfile.clone()
    const response = await send(loader, conversation(2), { "session-id": "json-profile" })
    assert.equal(response.headers.get("x-magpie-turn-hold"), null)
    await response.text()
  })
})

test("成功 SSE 在首个输出事件后立即返回，不预读全文", async () => {
  await withPlugin(async ({ loader }) => {
    const encoder = new TextEncoder()
    let controller
    const stream = new ReadableStream({ start(value) { controller = value } })
    globalThis.fetch = async () => {
      controller.enqueue(encoder.encode(event("response.output_text.delta", { delta: "streaming" })))
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    const response = await Promise.race([
      send(loader, conversation(2), { "session-id": "sse-live" }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("loader waited for EOF")), 500)),
    ])
    const reader = response.body.getReader()
    const first = await reader.read()
    assert.match(new TextDecoder().decode(first.value), /streaming/)
    controller.enqueue(encoder.encode(event("response.completed", { response: { output: [] } })))
    controller.close()
    let finished = false
    while (!finished) finished = (await reader.read()).done
    assert.equal(finished, true)
  })
})

test("非三类错误原样透传，跨源请求不发送 API key", async () => {
  await withPlugin(async ({ loader }) => {
    let calls = 0
    const upstreamBody = JSON.stringify({ error: { code: "bad_request", message: "invalid arguments" } })
    globalThis.fetch = async () => {
      calls++
      return new Response(upstreamBody, { status: 400, headers: { "content-type": "application/json", "x-request-id": "keep", "x-magpie-turn-hold": "8" } })
    }
    const response = await send(loader, [{ role: "user", content: "hi" }], { "session-id": "ordinary-error" })
    assert.equal(calls, 1)
    assert.equal(response.status, 400)
    assert.equal(response.headers.get("x-request-id"), "keep")
    assert.equal(response.headers.get("x-magpie-turn-hold"), null)
    assert.equal(await response.text(), upstreamBody)

    const before = calls
    const blocked = await loader.fetch("https://evil.example/v1/responses", {
      method: "POST",
      headers: { "x-magpie-session": "evil" },
      body: JSON.stringify({ model: MODEL, input: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(calls, before)
    assert.equal(blocked.status, 400)
    assert.equal((await blocked.json()).error.code, "invalid_request")
  })
})

test("普通 400 回显限制字符串不重试，传输异常不泄露内部错误文本", async () => {
  await withPlugin(async ({ loader }) => {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return Response.json({
        error: { message: "invalid field" },
        echoed_prompt: TURN_LIMIT,
      }, { status: 400 })
    }
    const echoed = await send(loader, [{ role: "user", content: TURN_LIMIT }], { "session-id": "echo-limit" })
    assert.equal(echoed.status, 400)
    assert.equal(calls, 1)

    globalThis.fetch = async () => {
      throw new Error("proxy=http://user:password@example.com sk-leaked-secret")
    }
    const failed = await send(loader, [{ role: "user", content: "hi" }], { "session-id": "transport" })
    assert.equal(failed.status, 503)
    const text = await failed.text()
    assert.equal(text.includes("sk-leaked-secret"), false)
    assert.equal(text.includes("proxy="), false)
  })
})


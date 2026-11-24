import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { listModels, startBridge } from "./bridge.mjs";
import { codexInvocation, nativeArguments, tokenSource } from "./run.mjs";
import { catalogArguments } from "./model-config.mjs";

const localToken = "local-test-secret";
const localHeaders = {
  "authorization": `Bearer ${localToken}`,
  "content-type": "application/json",
};
const model = "gpt-5.4";
const payload = {
  model,
  stream: true,
  input: [{ role: "user", content: "Synthetic pilot" }],
};
const sse = (events) =>
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
const completed = {
  type: "response.completed",
  response: {
    id: "resp-1",
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  },
};

async function fixture(t, handler, options = {}) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const transport = (url, init) => {
    assert.equal(new URL(url).origin, "https://api.githubcopilot.com");
    return fetch(
      `http://127.0.0.1:${server.address().port}${new URL(url).pathname}`,
      init,
    );
  };
  const bridge = await startBridge({
    getToken: async () => "upstream-test-secret",
    localToken,
    model,
    transport,
    ...options,
  });
  t.after(async () => {
    await bridge.close();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  });
  return { ...bridge, transport };
}

function send(url, body = payload, options = {}) {
  return fetch(`${url}/responses`, {
    method: "POST",
    headers: localHeaders,
    body: JSON.stringify(body),
    ...options,
  });
}

test("one bridge routes newly advertised Sol/Astra 6.2 and keeps unregistered models denied", async (t) => {
  const seen = [];
  const models = ["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra"];
  const bridge = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push(JSON.parse(Buffer.concat(chunks)).model);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sse([completed]));
  }, { models });
  for (const model of models) {
    const response = await send(bridge.url, { ...payload, model });
    assert.equal(response.status, 200);
    await response.text();
  }
  const denied = await send(bridge.url, { ...payload, model: "unregistered-model" });
  assert.equal(denied.status, 400);
  assert.deepEqual(seen, models);
});

test(
  "active streams outlive the idle deadline without changing response bytes",
  { timeout: 5000 },
  async (t) => {
    const chunks = Array(16).fill(": activity\n\n");
    chunks.push(sse([completed]));
    const bridge = await fixture(
      t,
      async (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const chunk of chunks) {
          res.write(chunk);
          await delay(25);
        }
        res.end();
      },
      { streamIdleTimeoutMs: 200 },
    );
    assert.equal(await (await send(bridge.url)).text(), chunks.join(""));
  },
);

test(
  "inactive streams cancel upstream and return a redacted error without retry or fake completion",
  { timeout: 5000 },
  async (t) => {
    let requests = 0;
    const disconnected = Promise.withResolvers();
    const bridge = await fixture(
      t,
      (_req, res) => {
        requests++;
        res.on("close", disconnected.resolve);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": activity\n\n");
      },
      { streamIdleTimeoutMs: 100 },
    );
    const output = await (await send(bridge.url)).text();
    assert.match(output, /Copilot stream inactive for 100 ms/);
    assert.doesNotMatch(output, /response.completed|upstream-test-secret/);
    await disconnected.promise;
    assert.equal(requests, 1);
  },
);

test("preserves payload and SSE bytes; sets honest user/tool continuation headers", async (t) => {
  const requests = [];
  const events = sse([completed]);
  const bridge = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      path: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString(),
    });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(events.slice(0, 20));
    res.end(events.slice(20));
  });
  const continued = {
    ...payload,
    input: [
      ...payload.input,
      { type: "function_call_output", call_id: "c1", output: "ok" },
    ],
    include: ["reasoning.encrypted_content"],
    tools: [{ type: "custom", name: "apply_patch", format: { type: "text" } }],
  };
  for (const body of [payload, continued])
    assert.equal(await (await send(bridge.url, body)).text(), events);
  assert.deepEqual(
    requests.map(({ path, headers, body }) => ({
      path,
      auth: headers.authorization,
      initiator: headers["x-initiator"],
      agent: headers["user-agent"],
      body,
    })),
    [payload, continued].map((body, index) => ({
      path: "/responses",
      auth: "Bearer upstream-test-secret",
      initiator: index ? "agent" : "user",
      agent: "codex-copilot-pilot/0.1",
      body: JSON.stringify(body),
    })),
  );
});

test("rejects unauthorized, browser, wrong route and mismatched requests before upstream", async (t) => {
  let count = 0;
  const bridge = await fixture(t, (_req, res) => {
    count++;
    res.end();
  });
  const checks = [
    [bridge.url, payload, { headers: {} }, 401],
    [
      bridge.url,
      payload,
      { headers: { ...localHeaders, origin: "https://evil.example" } },
      401,
    ],
    [`${bridge.url}/unknown`, payload, {}, 404],
    [bridge.url, { ...payload, model: "other" }, {}, 400],
    [bridge.url, { ...payload, stream: false }, {}, 400],
  ];
  for (const [url, body, options, status] of checks) {
    const result = await send(url, body, options);
    assert.equal(result.status, status);
    await result.text();
  }
  assert.equal(count, 0);
});

test("forwards history above the old 8 MiB limit and at the 32 MiB boundary without changing bytes", async (t) => {
  const received = [];
  const bridge = await fixture(t, async (req, res) => {
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      hash.update(chunk);
    }
    received.push({ bytes, hash: hash.digest("hex") });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sse([completed]));
  });
  const expected = [];
  const overhead = Buffer.byteLength(JSON.stringify({ ...payload, input: "" }));
  for (const [bytes, chunked] of [
    [9 * 1024 * 1024, false],
    [32 * 1024 * 1024, true],
  ]) {
    const body = JSON.stringify({
      ...payload,
      input: "x".repeat(bytes - overhead),
    });
    expected.push({
      bytes,
      hash: createHash("sha256").update(body).digest("hex"),
    });
    const result = await send(bridge.url, payload, {
      body: chunked ? Readable.from([body]) : body,
      ...(chunked ? { duplex: "half" } : {}),
    });
    assert.equal(result.status, 200);
    assert.equal(await result.text(), sse([completed]));
  }
  assert.deepEqual(received, expected);
});

test("declared and chunked requests over 32 MiB stop before upstream with a native context-limit failure", async (t) => {
  let count = 0;
  const bridge = await fixture(t, (_req, res) => {
    count++;
    res.end();
  });
  const body = JSON.stringify({
    ...payload,
    input: "x".repeat(32 * 1024 * 1024),
  });
  for (const chunked of [false, true]) {
    const result = await send(bridge.url, payload, {
      body: chunked ? Readable.from([body]) : body,
      ...(chunked ? { duplex: "half" } : {}),
    });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("content-type"), "text/event-stream");
    const text = await result.text();
    assert.match(text, /"code":"context_length_exceeded"/);
    assert.match(text, /32 MiB/);
    assert.doesNotMatch(text, /response.completed|upstream-test-secret/);
  }
  assert.equal(count, 0);
});

test("redacts errors and makes no retries on auth, policy, quota or compatibility failures", async (t) => {
  for (const status of [400, 401, 403, 413, 429, 500]) {
    let count = 0;
    const bridge = await fixture(t, (_req, res) => {
      count++;
      res.writeHead(status, { "retry-after": "7" });
      res.end("upstream-test-secret private context");
    });
    const result = await send(bridge.url);
    assert.equal(result.status, status < 500 ? 200 : status);
    assert.equal(result.headers.get("retry-after"), "7");
    const text = await result.text();
    if (status < 500)
      assert.match(
        text,
        status === 413
          ? /"code":"context_length_exceeded"/
          : /"code":"invalid_prompt"/,
      );
    assert.doesNotMatch(text, /upstream-test-secret|private context/);
    assert.equal(count, 1);
  }
});

for (const status of [408, 499])
  test(`upstream HTTP ${status} enters native recovery without a bridge retry or leaked error body`, async (t) => {
    let count = 0;
    const diagnostics = [];
    const bridge = await fixture(
      t,
      (_req, res) => {
        count++;
        res.writeHead(status, { "retry-after": "3" });
        res.end("PRIVATE_PROMPT upstream-test-secret");
      },
      { onDiagnostic: (entry) => diagnostics.push(entry) },
    );
    const result = await send(bridge.url);
    const text = await result.text();
    assert.equal(result.status, status === 408 ? 408 : 502);
    assert.equal(result.headers.get("retry-after"), "3");
    assert.match(text, new RegExp(`HTTP ${status}`));
    assert.doesNotMatch(
      text,
      /invalid_prompt|authentication|budget|PRIVATE_|upstream-test-secret/,
    );
    assert.equal(count, 1);
    assert.equal(diagnostics.at(-1).upstream_status, status);
    assert.equal(diagnostics.at(-1).upstream_code, status === 408 ? "request_timeout" : "unknown");
    assert.equal(diagnostics.at(-1).context_exceeded, false);
  });

for (const status of [408, 499])
  test(
    `HTTP ${status} after caller cancellation leaves the caller cancelled`,
    { timeout: 5000 },
    async (t) => {
      const entered = Promise.withResolvers();
      const diagnosed = Promise.withResolvers();
      let count = 0;
      const bridge = await fixture(t, () => {}, {
        transport: async (_url, init) => {
          count++;
          const aborted = new Promise((resolve) =>
            init.signal.addEventListener("abort", resolve, { once: true }),
          );
          entered.resolve();
          await aborted;
          return new Response("PRIVATE_CANCELLATION", { status });
        },
        onDiagnostic: (entry) => {
          if (entry.code === "COPILOT_HTTP_ERROR") diagnosed.resolve(entry);
        },
      });
      const controller = new AbortController();
      const rejected = assert.rejects(
        send(bridge.url, payload, { signal: controller.signal }),
        { name: "AbortError" },
      );
      await entered.promise;
      controller.abort();
      await rejected;
      const diagnostic = await diagnosed.promise;
      assert.equal(diagnostic.upstream_status, status);
      assert.equal(diagnostic.caller_closed, true);
      assert.equal(count, 1);
    },
  );

test("does not follow upstream redirects", async (t) => {
  let count = 0;
  const bridge = await fixture(t, (_req, res) => {
    count++;
    res.writeHead(307, { location: "http://127.0.0.1:1/steal" });
    res.end();
  });
  const result = await send(bridge.url);
  assert.equal(result.status, 200);
  assert.match(await result.text(), /"code":"invalid_prompt"/);
  assert.equal(count, 1);
});

test("malformed JSON fails as a client request, without logging its contents or calling upstream", async (t) => {
  let count = 0;
  const diagnostics = [];
  const bridge = await fixture(
    t,
    () => {
      count++;
    },
    {
      onDiagnostic: (entry) => diagnostics.push(entry),
    },
  );
  const result = await send(bridge.url, payload, {
    body: '{"input":"PRIVATE_PROMPT"',
  });
  assert.equal(result.status, 400);
  assert.match(await result.text(), /COPILOT_INVALID_JSON/);
  assert.equal(count, 0);
  assert.equal(diagnostics.at(-1).code, "COPILOT_INVALID_JSON");
  assert.equal(diagnostics.at(-1).bridge_port, new URL(bridge.url).port * 1);
  assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_PROMPT/);
});

test("classified early errors retain a safe cause and only connection failures are retryable", async (t) => {
  for (const [code, status] of [
    ["ECONNRESET", 502],
    ["ENOSPC", 200],
    ["CERT_HAS_EXPIRED", 200],
  ]) {
    let count = 0;
    const diagnostics = [];
    const bridge = await fixture(t, () => {}, {
      transport: async () => {
        count++;
        throw new TypeError("PRIVATE_PROMPT Bearer SECRET", {
          cause: Object.assign(new Error("PRIVATE_REASONING"), { code }),
        });
      },
      onDiagnostic: (entry) => diagnostics.push(entry),
    });
    const result = await send(bridge.url);
    assert.equal(result.status, status);
    const text = await result.text();
    assert.match(text, new RegExp(code));
    if (status === 200) assert.match(text, /"code":"invalid_prompt"/);
    assert.equal(count, 1);
    assert.equal(diagnostics.at(-1).code, code);
    assert.doesNotMatch(
      text + JSON.stringify(diagnostics),
      /PRIVATE_|SECRET|response.completed/,
    );
  }
});

test("a cancelled error body cannot replace a real HTTP denial with a generic 502", async (t) => {
  const bridge = await fixture(t, () => {}, {
    transport: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("PRIVATE_UPSTREAM_ERROR"));
          },
        }),
        { status: 403 },
      ),
  });
  const result = await send(bridge.url);
  assert.equal(result.status, 200);
  const text = await result.text();
  assert.match(text, /HTTP 403/);
  assert.match(text, /"code":"invalid_prompt"/);
  assert.doesNotMatch(text, /PRIVATE_UPSTREAM_ERROR|502|response.completed/);
});

test(
  "cancelling the client closes the upstream stream",
  { timeout: 5000 },
  async (t) => {
    let closed;
    const diagnosed = Promise.withResolvers();
    const disconnected = new Promise((resolve) => {
      closed = resolve;
    });
    const bridge = await fixture(
      t,
      (_req, res) => {
        res.on("close", closed);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": heartbeat\n\n");
      },
      {
        onDiagnostic: (entry) => {
          if (entry.stage === "bridge") diagnosed.resolve(entry);
        },
      },
    );
    const controller = new AbortController();
    const result = await send(bridge.url, payload, {
      signal: controller.signal,
    });
    await result.body.getReader().read();
    controller.abort();
    await disconnected;
    assert.equal((await diagnosed.promise).code, "COPILOT_REQUEST_CANCELLED");
  },
);

test("catalog requires explicit policy and compatible capabilities", async () => {
  const enabled = {
    id: model,
    policy: { state: "enabled" },
    model_picker_enabled: true,
    supported_endpoints: ["/responses"],
    capabilities: { supports: { tool_calls: true, streaming: true } },
  };
  const data = [
    enabled,
    { ...enabled, policy: { state: "disabled" } },
    { ...enabled, policy: undefined },
    { ...enabled, supported_endpoints: ["/chat/completions"] },
  ];
  assert.deepEqual(
    await listModels(
      async () => "token",
      async () => Response.json({ data }),
    ),
    [enabled],
  );
});

test("credential source is explicit, and Codex receives only the local credential", async () => {
  assert.throws(
    () => tokenSource({ environment: { GH_TOKEN: "not-opted-in" } }),
    /Supply either/,
  );
  await assert.rejects(
    tokenSource({ command: process.execPath, environment: {} }),
    /Credential helper failed/,
  );
  const { env, args } = codexInvocation({
    model,
    url: "http://127.0.0.1:1234/v1",
    localToken,
    stateDir: "/pilot",
    args: ["exec", "synthetic"],
    environment: {
      PATH: "bin",
      COPILOT_PILOT_TOKEN: "upstream",
      GH_TOKEN: "github",
      OPENAI_API_KEY: "openai",
    },
  });
  assert.deepEqual(env, {
    PATH: "bin",
    CODEX_HOME: "/pilot",
    COPILOT_PILOT_LOCAL_TOKEN: localToken,
  });
  assert.equal(args.join(" ").includes("upstream"), false);
});

test("YOLO overrides the launcher's default approval flag", () => {
  const options = {
    model,
    url: "http://127.0.0.1:1234/v1",
    localToken,
    stateDir: "/pilot",
    environment: {},
  };
  const defaults = codexInvocation({ ...options, args: [] }).args;
  for (const flag of ["--yolo", "--dangerously-bypass-approvals-and-sandbox"]) {
    assert.deepEqual(codexInvocation({ ...options, args: [flag] }).args, [
      ...defaults.slice(0, -2),
      flag,
    ]);
  }
});

test("native exec config overrides share the provider scope and preserve literal prompt arguments", () => {
  const result = nativeArguments([
    "-c",
    "first=1",
    "exec",
    "--config=second=2",
    "-cthird=3",
    "--",
    "-c",
    "literal prompt",
  ]);
  assert.deepEqual(result, {
    config: ["-c", "first=1", "-c", "second=2", "-c", "third=3"],
    forwarded: ["exec", "--", "-c", "literal prompt"],
  });
  assert.throws(() => nativeArguments(["exec", "-c"]), /requires a value/);
});

test(
  "real native exec retains the Copilot provider when an exec-local config override is forwarded",
  {
    skip: !process.env.COPILOT_PILOT_CODEX_BIN,
    timeout: 30000,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "copilot-config-scope-"));
    await mkdir(join(root, "state"));
    const requests = [];
    const bridge = await fixture(t, async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        sse([
          {
            type: "response.output_item.done",
            item: {
              type: "message",
              id: "scope",
              role: "assistant",
              content: [{ type: "output_text", text: "COPILOT_SCOPE_OK" }],
            },
          },
          completed,
        ]),
      );
    });
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const invocation = codexInvocation({
      model,
      url: bridge.url,
      localToken,
      stateDir: join(root, "state"),
      args: [
        "--yolo",
        "exec",
        "--skip-git-repo-check",
        "-c",
        "features.multi_agent=false",
        "Check config scope.",
      ],
    });
    const pending = promisify(execFile)(
      process.env.COPILOT_PILOT_CODEX_BIN,
      invocation.args,
      {
        cwd: root,
        env: invocation.env,
        timeout: 20000,
        maxBuffer: 1024 * 1024,
      },
    );
    pending.child.stdin.end();
    const result = await pending;
    assert.equal(requests.length, 1);
    assert.equal(requests[0].model, model);
    assert.match(result.stdout, /COPILOT_SCOPE_OK/);
    assert.match(result.stderr, /provider: copilot-pilot/);
    assert.doesNotMatch(result.stderr, /provider: openai|api\.openai\.com/);
  },
);

test(
  "real Codex exchanges custom/function tools and resumes",
  { skip: !process.env.COPILOT_PILOT_CODEX_BIN, timeout: 60000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "copilot-smoke-"));
    t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    await writeFile(join(directory, "value.txt"), "before");
    await mkdir(join(directory, "state"));
    // This synthetic model is no longer bundled by current Codex. Give it the
    // same explicit tool/context metadata as the production host launcher.
    const definition = {
      id: model,
      capabilities: {
        supports: { reasoning_effort: ["max"] },
        limits: {
          max_context_window_tokens: 1050000,
          max_prompt_tokens: 922000,
          max_output_tokens: 128000,
        },
      },
    };
    const metadata = await catalogArguments(
      [definition],
      definition,
      "max",
      join(directory, "models.json"),
    );
    const captured = [];
    const bridge = await fixture(t, async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      captured.push(JSON.parse(Buffer.concat(chunks)));
      const declarations = [
        ...(captured[0].tools ?? []),
        ...(captured[0].input ?? []).flatMap((item) =>
          item.type === "additional_tools" ? item.tools : [],
        ),
      ];
      const tools = declarations.flatMap((tool) =>
        tool.type === "namespace"
          ? tool.tools.map((child) => ({ ...child, namespace: tool.name }))
          : [tool],
      );
      const executor = tools.find(
        (tool) => tool.name === "exec" || tool.name === "functions__exec",
      );
      assert.ok(
        executor,
        "The current native harness must advertise Code Mode: " +
          JSON.stringify(
            tools.map((tool) => ({
              type: tool.type,
              name: tool.name,
              namespace: tool.namespace,
            })),
          ),
      );
      const patchCode = `text(await tools.apply_patch(${JSON.stringify("*** Begin Patch\n*** Update File: value.txt\n@@\n-before\n+after\n*** End Patch")}));`;
      const item =
        captured.length === 1
          ? {
              type:
                executor.type === "custom"
                  ? "custom_tool_call"
                  : "function_call",
              call_id: "pilot-patch",
              name: executor.name,
              namespace: executor.namespace,
              ...(executor.type === "custom"
                ? { input: patchCode }
                : { arguments: JSON.stringify({ input: patchCode }) }),
            }
          : captured.length === 2
            ? {
                type: "function_call",
                call_id: "pilot-call",
                name: "exec_command",
                arguments: JSON.stringify({
                  cmd: "node -e \"if(require('node:fs').readFileSync('value.txt','utf8').trim()!=='after')process.exit(1);console.log('pilot-test-passed')\"",
                  max_output_tokens: 1000,
                }),
              }
            : {
                type: "message",
                role: "assistant",
                id: "msg-1",
                content: [{ type: "output_text", text: "pilot complete" }],
              };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        sse([
          { type: "response.created", response: { id: "resp-1" } },
          { type: "response.output_item.done", item },
          completed,
        ]),
      );
    });
    for (const args of [
      ["exec", "--skip-git-repo-check", "Run the synthetic pilot."],
      [
        "exec",
        "resume",
        "--last",
        "--skip-git-repo-check",
        "Confirm the earlier pilot.",
      ],
    ]) {
      const invocation = codexInvocation({
        model,
        url: bridge.url,
        localToken,
        stateDir: join(directory, "state"),
        args: [...metadata, ...args],
      });
      const pending = promisify(execFile)(
        process.env.COPILOT_PILOT_CODEX_BIN,
        invocation.args,
        {
          env: invocation.env,
          cwd: directory,
          timeout: 25000,
          maxBuffer: 1024 * 1024,
        },
      );
      pending.child.stdin.end();
      await pending;
    }
    assert.equal(captured.length, 4);
    assert.ok(
      captured[1].input.some(
        (item) =>
          item.type === "custom_tool_call_output" &&
          item.call_id === "pilot-patch",
      ),
    );
    const output = captured[2].input.find(
      (item) =>
        item.type === "function_call_output" && item.call_id === "pilot-call",
    );
    assert.ok(output);
    assert.ok(
      captured[3].input.some(
        (item) =>
          item.type === "function_call_output" && item.call_id === "pilot-call",
      ),
    );
    const blocked = output.output.includes(
      "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted",
    );
    await t.test(
      "file edit and shell test execution",
      {
        skip: blocked
          ? "Host denies nested sandbox loopback setup; no sandbox bypass attempted."
          : false,
      },
      async () => {
        assert.equal(
          (await readFile(join(directory, "value.txt"), "utf8")).trim(),
          "after",
          JSON.stringify({
            patch: captured[1].input.find(
              (item) =>
                item.call_id === "pilot-patch" &&
                item.type === "custom_tool_call_output",
            )?.output,
            shell: output.output,
          }),
        );
        assert.match(output.output, /pilot-test-passed/);
      },
    );
  },
);

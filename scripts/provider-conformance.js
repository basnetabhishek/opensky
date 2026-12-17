// Opt-in diagnostic suite: node --test scripts/provider-conformance.js
// No live API calls, actual screens, microphone, credentials or desktop input.
const test = require("node:test");
const assert = require("node:assert/strict");
const { OpenAI, Google } = require("../app/openai");
const { OpenRouter, OpenRouterText } = require("../app/openrouter");
const { Vercel, CustomGateway } = require("../app/vercel");
const { DeepSeek } = require("../app/deepseek");
const { TrustedRouter } = require("../app/trustedrouter");
const LocalVision = require("../app/local-vision");
const { Subscription } = require("../app/codex");

const step = { action: "scroll", dy: 200, effect: "none" };
const args = JSON.stringify({ steps: [step] });
const invalid = JSON.stringify({
  steps: [step, { action: "scroll", dy: 3001, effect: "none" }],
});
const question = "Show more of the sample page";
const answer = "Sample complete";
const image = (n) => "data:image/jpeg;base64," + (n === 1 ? "AA==" : "AQ==");
const json = (data) => ({ ok: true, json: async () => data });

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

function stream(events) {
  const bytes = new TextEncoder().encode(
    events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""),
  );
  let sent = false;
  return {
    ok: true,
    headers: { get: () => "text/event-stream" },
    body: {
      getReader: () => ({
        async read() {
          if (sent) return { done: true };
          sent = true;
          return { done: false, value: bytes };
        },
        async cancel() {},
        releaseLock() {},
      }),
    },
  };
}

function gatewayReply(Client, kind) {
  const isText = kind === "answer" || kind === "text-plan";
  const content = kind === "text-plan" ? args : answer;
  const call = kind === "malformed" ? "{" : kind === "invalid" ? invalid : args;
  const name = kind === "unknown-tool" ? "unknown" : "desktop";
  const id = "sample-1";
  const incomplete = kind === "incomplete";
  if (Client === OpenAI) {
    const output = isText
      ? [{ type: "message", content: [{ type: "output_text", text: content }] }]
      : [
          {
            type: "function_call",
            status: "completed",
            call_id: id,
            name,
            arguments: call,
          },
        ];
    return stream(
      incomplete
        ? [{ type: "response.output_item.done", item: output[0] }]
        : [
            {
              type: "response.completed",
              response: { status: "completed", output },
            },
          ],
    );
  }
  const part = isText
    ? { content }
    : {
        tool_calls: [
          {
            index: 0,
            id,
            type: "function",
            function: { name, arguments: call },
          },
        ],
      };
  const reason = isText ? "stop" : "tool_calls";
  if (Client === CustomGateway && !incomplete)
    return json({
      choices: [
        { message: { role: "assistant", ...part }, finish_reason: reason },
      ],
    });
  return stream([
    { choices: [{ index: 0, delta: part, finish_reason: null }] },
    ...(incomplete
      ? []
      : [{ choices: [{ index: 0, delta: {}, finish_reason: reason }] }]),
  ]);
}

function localReply(provider, kind) {
  const steps = kind === "invalid" ? JSON.parse(invalid).steps : [step];
  const plan = provider === "here" ? { steps } : { answer: "", steps };
  const final = provider === "here" ? { answer } : { answer, steps: [] };
  const content =
    kind === "malformed" ? "{" : JSON.stringify(kind === "answer" ? final : plan);
  const finish = kind === "incomplete" ? "length" : "stop";
  const message = { content };
  return json(
    provider === "ollama"
      ? { message, done: true, done_reason: finish }
      : { choices: [{ message, finish_reason: finish }] },
  );
}

const gateways = [
  OpenAI,
  Google,
  OpenRouter,
  OpenRouterText,
  Vercel,
  CustomGateway,
  DeepSeek,
  TrustedRouter,
].map((Client) => ({
  name: Client.name,
  local: false,
  retries: 1,
  reply: (kind) => gatewayReply(Client, kind),
  create: (callbacks, request) =>
    new Client(
      "synthetic-key",
      {
        ...callbacks,
        model: "sample/model",
        baseUrl: "https://gateway.example.invalid/v1",
      },
      request,
    ),
}));

const locals = ["ollama", "studio", "here"].map((provider) => ({
  name: provider,
  local: true,
  retries: 2,
  reply: (kind) => localReply(provider, kind),
  create: (callbacks, request) =>
    new LocalVision(
      null,
      {
        ...callbacks,
        provider,
        model: "sample",
        server: async () => "http://127.0.0.1:9000",
      },
      async (url, options) => {
        assert.ok(url.startsWith("http://127.0.0.1:"));
        if (url.endsWith("/api/show"))
          return json({ capabilities: ["vision"] });
        if (url.endsWith("/v1/models"))
          return json({
            data: [
              {
                owned_by: "monstarx-studio",
                id: "sample",
                capabilities: { vision: true },
              },
            ],
          });
        const payload = JSON.parse(options.body);
        if (
          provider === "here" &&
          payload.response_format?.json_schema?.schema?.properties?.kind
        )
          return json({
            choices: [
              {
                message: { content: JSON.stringify({ kind: "task" }) },
                finish_reason: "stop",
              },
            ],
          });
        return request(url, options);
      },
    ),
}));

function observations() {
  const actions = [];
  const answers = [];
  const errors = [];
  const requests = [];
  let frames = 0;
  return {
    actions,
    answers,
    errors,
    requests,
    frames: () => frames,
    callbacks: {
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => image(++frames),
      act: async (steps) => {
        actions.push(steps);
        return "Sample action completed";
      },
      done: (text) => answers.push(text),
      error: (text) => errors.push(text),
    },
  };
}

function harness(adapter, respond) {
  const h = observations();
  h.client = adapter.create(h.callbacks, async (_url, options) => {
    h.requests.push(JSON.parse(options.body));
    return respond(h.requests.length);
  });
  return h;
}

function noAction(h) {
  assert.deepEqual(h.actions, []);
  assert.deepEqual(h.answers, []);
}

for (const adapter of [...gateways, ...locals]) {
  const check = (name, run) =>
    test(adapter.name + " / " + name, { timeout: 5000 }, run);
  const reply = adapter.reply;

  check("completed answer", async () => {
    const h = harness(adapter, () => reply("answer"));
    await h.client.ask(question);
    assert.deepEqual(h.answers, [answer]);
    assert.deepEqual(h.actions, []);
    assert.deepEqual(h.errors, []);
    assert.equal(h.frames(), 1);
    h.client.close();
  });

  check("action and fresh observation", async () => {
    const h = harness(adapter, (n) => reply(n === 1 ? "tool" : "answer"));
    await h.client.ask(question);
    assert.deepEqual(h.actions, [[step]]);
    assert.deepEqual(h.answers, [answer]);
    assert.deepEqual(h.errors, []);
    assert.equal(h.frames(), 2);
    assert.equal(h.requests.length, 2);
    const next = JSON.stringify(h.requests[1]);
    assert.ok(next.includes("AQ=="));
    assert.ok(!next.includes("AA=="));
    assert.ok(next.includes("Sample action completed"));
    h.client.close();
  });

  for (const kind of ["invalid", "malformed", "incomplete"]) {
    check(kind + " reply never acts", async () => {
      const h = harness(adapter, () => reply(kind));
      await h.client.ask(question);
      noAction(h);
      assert.equal(h.errors.length, 1);
      const count = kind === "invalid" ? adapter.retries : 1;
      assert.equal(h.requests.length, count);
      assert.equal(h.frames(), count);
      h.client.close();
    });
  }

  check("interruption during inference", async () => {
    const entered = deferred();
    const late = deferred();
    const h = harness(adapter, () => {
      entered.resolve();
      return late.promise;
    });
    const work = h.client.ask(question);
    await entered.promise;
    h.client.interrupt();
    late.resolve(reply("tool"));
    await work;
    noAction(h);
    assert.deepEqual(h.errors, []);
    assert.equal(h.frames(), 1);
    h.client.close();
  });

  check("interruption during action", async () => {
    const entered = deferred();
    const late = deferred();
    const h = harness(adapter, () => reply("tool"));
    h.client.act = async (steps) => {
      h.actions.push(steps);
      entered.resolve();
      await late.promise;
    };
    const work = h.client.ask(question);
    await entered.promise;
    h.client.interrupt();
    late.resolve();
    await work;
    assert.deepEqual(h.actions, [[step]]);
    assert.deepEqual(h.answers, []);
    assert.deepEqual(h.errors, []);
    assert.equal(h.requests.length, 1);
    assert.equal(h.frames(), 1);
    h.client.close();
  });

  check("late reply cannot replace newer turn", async () => {
    const entered = deferred();
    const late = deferred();
    const h = harness(adapter, (n) => {
      if (n !== 1) return reply("answer");
      entered.resolve();
      return late.promise;
    });
    const old = h.client.ask(question);
    await entered.promise;
    await h.client.ask("Summarize the sample page");
    late.resolve(reply("tool"));
    await old;
    assert.deepEqual(h.actions, []);
    assert.deepEqual(h.answers, [answer]);
    assert.deepEqual(h.errors, []);
    assert.equal(h.requests.length, 2);
    h.client.close();
  });

  check("closed client ignores requests", async () => {
    const h = harness(adapter, () => reply("answer"));
    h.client.close();
    await h.client.ask(question);
    assert.equal(h.requests.length, 0);
    assert.equal(h.frames(), 0);
    noAction(h);
    assert.deepEqual(h.errors, []);
  });

  check("action refusal is not retried", async () => {
    const h = harness(adapter, () => reply("tool"));
    h.client.act = async () => {
      throw Error("Sample action refused");
    };
    await h.client.ask(question);
    assert.deepEqual(h.answers, []);
    assert.deepEqual(h.errors, ["Sample action refused"]);
    assert.equal(h.requests.length, 1);
    assert.equal(h.frames(), 1);
    h.client.close();
  });

  if (adapter.local) continue;

  check("unknown tool never acts", async () => {
    const h = harness(adapter, () => reply("unknown-tool"));
    await h.client.ask(question);
    noAction(h);
    assert.equal(h.errors.length, 1);
    assert.equal(h.requests.length, 1);
    h.client.close();
  });

  check("duplicate tool ID", async () => {
    const h = harness(adapter, () => reply("tool"));
    await h.client.ask(question);
    assert.deepEqual(h.actions, [[step]]);
    assert.deepEqual(h.answers, []);
    assert.equal(h.errors.length, 1);
    assert.equal(h.requests.length, 2);
    h.client.close();
  });

  for (const [name, failure] of [
    [
      "network failure",
      Object.assign(Error("synthetic private message"), {
        cause: { code: "ENOTFOUND" },
      }),
    ],
    [
      "timeout",
      Object.assign(Error("synthetic private message"), { name: "TimeoutError" }),
    ],
  ]) {
    check(name, async () => {
      const h = harness(adapter, () => {
        throw failure;
      });
      await h.client.ask(question);
      noAction(h);
      assert.equal(h.errors.length, 1);
      assert.ok(!h.errors[0].includes("synthetic private message"));
      assert.equal(h.requests.length, 1);
      h.client.close();
    });
  }

  check("plain-text tool plan never dispatches", async () => {
    const h = harness(adapter, () => reply("text-plan"));
    await h.client.ask(question);
    assert.deepEqual(h.actions, []);
    assert.deepEqual(h.errors, []);
    assert.equal(h.answers.length, 1);
    assert.ok(h.answers[0].includes(args));
    h.client.close();
  });
}

// Codex uses JSON-RPC rather than HTTP. This mock can deliver a reply and
// notifications synchronously, as readline can for two lines in one chunk.
function codex(early = false) {
  const h = observations();
  class Transport {
    messages = [];
    seq = 0;
    account() {
      return true;
    }
    async request(method) {
      if (method === "model/list")
        return { data: [{ model: "mock", inputModalities: ["image"] }] };
      if (method === "thread/start") return { thread: { id: "thread" } };
      if (method === "turn/start") {
        const id = "turn-" + ++this.seq;
        return new Promise((resolve) => {
          resolve({ turn: { id } });
          if (early) {
            this.onEvent(delta(id));
            this.onEvent(completed(id));
          }
        });
      }
    }
    send(message) {
      this.messages.push(message);
    }
    close() {}
  }
  h.callbacks.frame = async () => "synthetic-frame";
  h.client = new Subscription(null, h.callbacks, Transport);
  return h;
}

const delta = (id) => ({
  method: "item/agentMessage/delta",
  params: { threadId: "thread", turnId: id, delta: answer },
});
const completed = (id) => ({
  method: "turn/completed",
  params: { threadId: "thread", turn: { id, status: "completed" } },
});
const call = (turnId) => ({
  id: 10,
  method: "item/tool/call",
  params: {
    threadId: "thread",
    turnId,
    tool: "desktop",
    arguments: { steps: [step] },
  },
});

test("Codex / completed answer", async () => {
  const h = codex();
  await h.client.ask(question);
  await h.client.receive(delta("turn-1"));
  await h.client.receive(completed("turn-1"));
  assert.deepEqual(h.answers, [answer]);
  assert.deepEqual(h.errors, []);
  assert.equal(h.client.current, null);
  h.client.close();
});

test("Codex / completed tool call", async () => {
  const h = codex();
  await h.client.ask(question);
  await h.client.receive(call("turn-1"));
  assert.deepEqual(h.actions, [[step]]);
  assert.equal(h.client.server.messages.at(-1).result.success, true);
  await h.client.receive(delta("turn-1"));
  await h.client.receive(completed("turn-1"));
  assert.deepEqual(h.answers, [answer]);
  h.client.close();
});

test("Codex / interruption discards stale tool calls", async () => {
  const h = codex();
  await h.client.ask(question);
  h.client.interrupt();
  await h.client.receive(call("turn-1"));
  noAction(h);
  assert.equal(h.client.server.messages.at(-1).result.success, false);
  assert.deepEqual(h.errors, []);
  h.client.close();
});

test("Codex / same-batch completion is not lost", async () => {
  const h = codex(true);
  await h.client.ask(question);
  assert.deepEqual(h.answers, [answer]);
  assert.deepEqual(h.errors, []);
  assert.equal(h.client.current, null);
  h.client.close();
});

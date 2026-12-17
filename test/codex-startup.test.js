const test = require("node:test");
const assert = require("node:assert/strict");
const { Subscription } = require("../app/codex");

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const step = { action: "scroll", dy: 200 };
const notification = (method, params, turnId = "turn", threadId = "thread") => ({
  method,
  params: { threadId, turnId, ...params },
});
const delta = (text, turnId, threadId) =>
  notification("item/agentMessage/delta", { delta: text }, turnId, threadId);
const complete = (turnId = "turn", status = "completed") => ({
  method: "turn/completed",
  params: { threadId: "thread", turn: { id: turnId, status } },
});
const tool = (id = 1, turnId = "turn", steps = [step]) => ({
  id,
  ...notification(
    "item/tool/call",
    { tool: "desktop", arguments: { steps } },
    turnId,
  ),
});
const accepted = (id = "turn") => ({ turn: { id } });

function client(onStart) {
  const actions = [],
    answers = [],
    errors = [],
    statuses = [],
    requests = [];
  const entered = deferred();
  class Transport {
    messages = [];
    account() {
      return true;
    }
    request(method, params) {
      requests.push({ method, params });
      if (method === "model/list")
        return Promise.resolve({
          data: [{ model: "mock", inputModalities: ["image"] }],
        });
      if (method === "thread/start")
        return Promise.resolve({ thread: { id: "thread" } });
      if (method === "turn/start") {
        entered.resolve();
        return onStart(this);
      }
      return Promise.resolve({});
    }
    send(message) {
      this.messages.push(message);
    }
    close() {}
  }
  const bot = new Subscription(
    null,
    {
      arm() {},
      cancel() {},
      status: (s) => statuses.push(s),
      preferences: "",
      frame: async () => "sample-frame",
      act: async (steps) => {
        actions.push(steps);
        return "Executed";
      },
      done: (s) => answers.push(s),
      error: (e) => errors.push(e),
    },
    Transport,
  );
  return { bot, actions, answers, errors, statuses, requests, entered };
}

async function drain() {
  // Drain promise continuations without depending on wall-clock delays.
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

test("normal delivery after turn/start still completes exactly once", async () => {
  const h = client(() => Promise.resolve(accepted()));
  await h.bot.ask("sample");
  await h.bot.receive(delta("Ready"));
  await h.bot.receive(complete());
  await h.bot.receive(complete());
  assert.deepEqual(h.answers, ["Ready"]);
  assert.deepEqual(h.errors, []);
  assert.equal(h.bot.current, null);
  h.bot.close();
});

for (const order of ["response first", "notifications first"]) {
  test(order + ": early answer and completion are retained", async () => {
    const h = client((server) => new Promise((resolve) => {
      if (order === "response first") resolve(accepted());
      server.onEvent(delta("Re"));
      server.onEvent(delta("ady"));
      server.onEvent(complete());
      if (order === "notifications first") resolve(accepted());
    }));
    await h.bot.ask("sample");
    await drain();
    assert.deepEqual(h.answers, ["Ready"]);
    assert.deepEqual(h.errors, []);
    assert.equal(h.bot.current, null);
    h.bot.close();
  });
}

test("an early completed message supplies the final text", async () => {
  const h = client((server) => {
    server.onEvent(notification("item/completed", {
      item: { type: "agentMessage", text: "Final sample" },
    }));
    server.onEvent(complete());
    return Promise.resolve(accepted());
  });
  await h.bot.ask("sample");
  assert.deepEqual(h.answers, ["Final sample"]);
  h.bot.close();
});

test("early tool call waits for acknowledgement and uses normal validation", async () => {
  const response = deferred();
  const h = client(() => response.promise);
  const work = h.bot.ask("sample");
  await h.entered.promise;
  h.bot.server.onEvent(tool());
  await drain();
  assert.deepEqual(h.actions, []);
  response.resolve(accepted());
  await work;
  await drain();
  assert.deepEqual(h.actions, [[step]]);
  assert.equal(h.bot.server.messages.at(-1).result.success, true);
  await h.bot.receive(delta("Ready"));
  await h.bot.receive(complete());
  assert.deepEqual(h.answers, ["Ready"]);
  assert.deepEqual(h.errors, []);
  h.bot.close();
});

test("early foreign thread and stale turn events cannot affect the new turn", async () => {
  const h = client((server) => {
    server.onEvent(delta("foreign", "turn", "foreign-thread"));
    server.onEvent(delta("stale", "old"));
    server.onEvent(tool(3, "old"));
    server.onEvent(delta("Ready"));
    server.onEvent(complete());
    return Promise.resolve(accepted());
  });
  await h.bot.ask("sample");
  await drain();
  assert.deepEqual(h.answers, ["Ready"]);
  assert.deepEqual(h.actions, []);
  assert.deepEqual(h.bot.server.messages, [
    { id: 3, result: { success: false, contentItems: [] } },
  ]);
  h.bot.close();
});

test("Stop before acknowledgement discards queued events and aborts late turn", async () => {
  const response = deferred();
  const h = client(() => response.promise);
  const work = h.bot.ask("sample");
  await h.entered.promise;
  h.bot.server.onEvent(tool());
  h.bot.server.onEvent(delta("late"));
  h.bot.interrupt();
  response.resolve(accepted());
  await work;
  await drain();
  assert.deepEqual(h.actions, []);
  assert.deepEqual(h.answers, []);
  assert.deepEqual(h.errors, []);
  assert.equal(h.bot.current == null, true);
  assert.deepEqual(h.bot.server.messages, [
    { id: 1, result: { success: false, contentItems: [] } },
  ]);
  assert.ok(
    h.requests.some(
      (r) => r.method === "turn/interrupt" && r.params.turnId === "turn",
    ),
  );
  h.bot.close();
});

test("closing during startup cannot dispatch a queued tool", async () => {
  const response = deferred();
  const h = client(() => response.promise);
  const work = h.bot.ask("sample");
  await h.entered.promise;
  h.bot.server.onEvent(tool());
  h.bot.close();
  response.resolve(accepted());
  await work;
  await drain();
  assert.deepEqual(h.actions, []);
  assert.deepEqual(h.answers, []);
  assert.deepEqual(h.errors, []);
  assert.equal(h.bot.current, null);
});

test("after cancelled startup settles a new turn ignores old events", async () => {
  const response = deferred();
  let starts = 0;
  const h = client((server) => {
    if (++starts === 1) return response.promise;
    server.onEvent(tool(4, "turn"));
    server.onEvent(delta("New", "new"));
    server.onEvent(complete("new"));
    return Promise.resolve(accepted("new"));
  });
  const first = h.bot.ask("first");
  await h.entered.promise;
  h.bot.interrupt();
  response.resolve(accepted());
  await first;
  await h.bot.ask("second");
  await drain();
  assert.deepEqual(h.answers, ["New"]);
  assert.deepEqual(h.actions, []);
  assert.deepEqual(h.errors, []);
  assert.equal(h.bot.server.messages.at(-1).result.success, false);
  h.bot.close();
});

test("a rejected start discards queued tool calls and clears startup state", async () => {
  let starts = 0;
  const h = client((server) => {
    if (++starts === 1) {
      server.onEvent(tool());
      return Promise.reject(Error("sample start failure"));
    }
    return Promise.resolve(accepted("new"));
  });
  await assert.rejects(h.bot.ask("first"), /sample start failure/);
  assert.deepEqual(h.actions, []);
  assert.deepEqual(h.bot.server.messages, [
    { id: 1, result: { success: false, contentItems: [] } },
  ]);
  await h.bot.ask("second");
  await h.bot.receive(delta("New", "new"));
  await h.bot.receive(complete("new"));
  assert.deepEqual(h.answers, ["New"]);
  h.bot.close();
});

test("early invalid batch is rejected before any action", async () => {
  const h = client((server) => {
    server.onEvent(tool(1, "turn", [step, { action: "scroll", dy: 3001 }]));
    return Promise.resolve(accepted());
  });
  await h.bot.ask("sample");
  await drain();
  assert.deepEqual(h.actions, []);
  assert.deepEqual(h.answers, []);
  assert.match(h.errors[0], /Invalid scroll amount/);
  h.bot.close();
});

test("early overlapping tool calls fail before any action", async () => {
  const h = client((server) => {
    server.onEvent(tool(1));
    server.onEvent(tool(2));
    return Promise.resolve(accepted());
  });
  await assert.rejects(h.bot.ask("sample"), /Duplicate or overlapping/);
  assert.deepEqual(h.actions, []);
  assert.deepEqual(h.answers, []);
  assert.deepEqual(h.bot.server.messages, [
    { id: 1, result: { success: false, contentItems: [] } },
    { id: 2, result: { success: false, contentItems: [] } },
  ]);
  h.bot.close();
});

test("early terminal event alongside a tool call prevents dispatch", async () => {
  for (const events of [[tool(), complete()], [complete(), tool()]]) {
    const h = client((server) => {
      for (const event of events) server.onEvent(event);
      return Promise.resolve(accepted());
    });
    await assert.rejects(h.bot.ask("sample"), /ended the turn during an action/);
    assert.deepEqual(h.actions, []);
    assert.deepEqual(h.answers, []);
    assert.deepEqual(h.bot.server.messages, [
      { id: 1, result: { success: false, contentItems: [] } },
    ]);
    h.bot.close();
  }
});

test("overflow in the same chunk as acknowledgement cannot dispatch queued input", async () => {
  const h = client((server) => new Promise((resolve) => {
    resolve(accepted());
    server.onEvent(tool());
    for (let i = 0; i < 256; i++) server.onEvent(delta("x"));
  }));
  await h.bot.ask("sample");
  await drain();
  assert.deepEqual(h.actions, []);
  assert.deepEqual(h.answers, []);
  assert.match(h.errors[0], /Too many events/);
  assert.equal(h.bot.closed, true);
});

test("malformed start acknowledgement discards pending tool requests", async () => {
  const h = client((server) => {
    server.onEvent(tool());
    return Promise.resolve({ turn: {} });
  });
  await assert.rejects(h.bot.ask("sample"), /Invalid ChatGPT turn response/);
  assert.deepEqual(h.actions, []);
  assert.deepEqual(h.bot.server.messages, [
    { id: 1, result: { success: false, contentItems: [] } },
  ]);
  h.bot.close();
});

test("duplicate ID after a buffered tool succeeds cannot repeat the action", async () => {
  const h = client((server) => {
    server.onEvent(tool());
    return Promise.resolve(accepted());
  });
  await h.bot.ask("sample");
  await drain();
  await assert.rejects(h.bot.receive(tool()), /Duplicate or overlapping/);
  assert.deepEqual(h.actions, [[step]]);
  h.bot.close();
});

test("completion reporting failure does not publish success", async () => {
  const h = client((server) => {
    server.onEvent(complete("turn", "failed"));
    return Promise.resolve(accepted());
  });
  await h.bot.ask("sample");
  await drain();
  assert.deepEqual(h.answers, []);
  assert.match(h.errors[0], /ChatGPT request interrupted/);
  h.bot.close();
});

test("startup buffer overflow fails closed without running any queued input", async () => {
  const response = deferred();
  const h = client(() => response.promise);
  const work = h.bot.ask("sample");
  await h.entered.promise;
  h.bot.server.onEvent(tool());
  for (let i = 0; i < 256; i++) h.bot.server.onEvent(delta("x"));
  await drain();
  response.resolve(accepted());
  await work;
  assert.deepEqual(h.actions, []);
  assert.deepEqual(h.answers, []);
  assert.match(h.errors[0], /Too many events/);
  assert.equal(h.bot.closed, true);
});

test("a second start cannot ambiguously claim events of an unresolved start", async () => {
  const response = deferred();
  let starts = 0;
  const h = client(() =>
    ++starts === 1 ? response.promise : Promise.resolve(accepted("unexpected")),
  );
  const first = h.bot.ask("first");
  await h.entered.promise;
  h.bot.interrupt();
  try {
    await assert.rejects(h.bot.ask("second"), /Another ChatGPT turn is starting/);
  } finally {
    response.resolve(accepted());
    await first;
  }
  assert.equal(h.requests.filter((r) => r.method === "turn/start").length, 1);
  assert.deepEqual(h.actions, []);
  h.bot.close();
});

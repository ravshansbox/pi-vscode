import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import { Text } from "@earendil-works/pi-tui";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-companion-test-"));
process.env.TMPDIR = tmp;
const connectionDir = path.join(tmp, "pi-companion");

const handlers = {};
const tools = {};
let maxInjectedChars;
let maxToolFilePreviewChars;
const widgets = [];
const rawWidgets = [];
const notifications = [];
const placements = [];
const ctx = {
  ui: {
    setWidget: (_key, content, options) => {
      if (content === undefined) {
        rawWidgets.push("");
        widgets.push("");
        return;
      }
      const component = Array.isArray(content)
        ? { render: () => content.map((line) => new Text(line, 1, 0).render()[0]) }
        : content({}, { fg: (role, text) => `<${role}>${text}</${role}>` });
      const rendered = component.render(80).join("\n");
      rawWidgets.push(rendered);
      placements.push(options?.placement);
      widgets.push(rendered.replace(/<\/?\w+>/g, ""));
    },
    notify: (message) => { notifications.push(message); },
  },
};

function contextFor(file) {
  return {
    workspaceState: {
      openFiles: [{ timestamp: 1, isActive: true, ...file }],
      isTrusted: true,
      workspacePath: "/ws",
    },
  };
}

function startServer(onStream, connectionFile = "connection-1.json") {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === "/context") {
      res.setHeader("Content-Type", "application/json");
      res.end("{}");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.flushHeaders();
    onStream(res);
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      fs.mkdirSync(connectionDir, { recursive: true });
      fs.writeFileSync(
        path.join(connectionDir, connectionFile),
        JSON.stringify({ port: server.address().port, workspacePath: "/ws", authToken: "t" }),
      );
      resolve({
        stop: () => new Promise((r) => {
          for (const s of sockets) s.destroy();
          server.close(() => r());
        }),
      });
    });
  });
}

async function waitFor(predicate, timeoutMs = 8000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const lastWidget = () => widgets[widgets.length - 1];

before(async () => {
  process.env.TERM_PROGRAM = "";
  // Import inside before(): the extension reads os.tmpdir() at module load,
  // and TMPDIR is only set above at test-file run time.
  const mod = await import("../extensions/index.ts");
  maxInjectedChars = mod.MAX_INJECTED_CHARS;
  maxToolFilePreviewChars = mod.MAX_TOOL_FILE_PREVIEW_CHARS;
  mod.default({
    on: (name, fn) => { handlers[name] = fn; },
    registerTool: (tool) => { tools[tool.name] = tool; },
  });
});

after(async () => {
  await handlers.session_shutdown();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function notificationsWithoutServer(termProgram) {
  const savedTerm = process.env.TERM_PROGRAM;
  const savedPath = process.env.PATH;
  process.env.TERM_PROGRAM = termProgram;
  process.env.PATH = "";
  notifications.length = 0;
  try {
    await handlers.session_start({}, ctx);
    return [...notifications];
  } finally {
    await handlers.session_shutdown();
    process.env.TERM_PROGRAM = savedTerm;
    process.env.PATH = savedPath;
  }
}

test("does not warn about the server outside VS Code", async () => {
  const messages = await notificationsWithoutServer("");
  assert.ok(!messages.some((m) => m.includes("server not running")));
});

test("warns about the server inside VS Code", async () => {
  const messages = await notificationsWithoutServer("vscode");
  assert.ok(messages.some((m) => m.includes("server not running")));
});

async function inTerminal(termProgram, fn) {
  const savedTerm = process.env.TERM_PROGRAM;
  const savedPath = process.env.PATH;
  process.env.TERM_PROGRAM = termProgram;
  if (termProgram === "vscode") process.env.PATH = "";
  try {
    return await fn();
  } finally {
    process.env.TERM_PROGRAM = savedTerm;
    process.env.PATH = savedPath;
  }
}

async function widgetWithoutFiles(termProgram) {
  return inTerminal(termProgram, async () => {
    const server = await startServer((res) => {
      res.write(`data: ${JSON.stringify({ workspaceState: { openFiles: [], isTrusted: true, workspacePath: "/ws" } })}\n\n`);
    });
    try {
      widgets.length = 0;
      await handlers.session_start({}, ctx);
      await waitFor(() => ["", "vscode: no files"].includes(lastWidget()));
      return lastWidget();
    } finally {
      await handlers.session_shutdown();
      await server.stop();
    }
  });
}

test("hides the widget without files outside VS Code", async () => {
  assert.equal(await widgetWithoutFiles(""), "");
});

test("shows no files inside VS Code", async () => {
  assert.equal(await widgetWithoutFiles("vscode"), "vscode: no files");
});

async function widgetAfterServerStops(termProgram) {
  return inTerminal(termProgram, async () => {
    const server = await startServer((res) => {
      res.write(`data: ${JSON.stringify(contextFor({ path: "/ws/a.ts" }))}\n\n`);
    });
    try {
      await handlers.session_start({}, ctx);
      await waitFor(() => lastWidget() === "a.ts");
      await server.stop();
      fs.rmSync(connectionDir, { recursive: true, force: true });
      await waitFor(() => ["", "vscode: disconnected"].includes(lastWidget()));
      return lastWidget();
    } finally {
      await handlers.session_shutdown();
    }
  });
}

test("hides the widget when the server stops outside VS Code", async () => {
  assert.equal(await widgetAfterServerStops(""), "");
});

test("shows disconnected when the server stops inside VS Code", async () => {
  assert.equal(await widgetAfterServerStops("vscode"), "vscode: disconnected");
});

test("keeps retrying until the server comes back", async () => {
  let server = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws/a.ts" }))}\n\n`);
  });
  await handlers.session_start({}, ctx);
  await waitFor(() => lastWidget() === "a.ts");

  await server.stop();
  fs.rmSync(connectionDir, { recursive: true, force: true });
  await waitFor(() => lastWidget() === "");
  await new Promise((r) => setTimeout(r, 2500));

  server = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws/b.ts" }))}\n\n`);
  });
  try {
    await waitFor(() => lastWidget() === "b.ts");
  } finally {
    await handlers.session_shutdown();
    await server.stop();
  }
});

async function widgetFor(file) {
  const server = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor(file))}\n\n`);
  });
  try {
    await handlers.session_start({}, ctx);
    await waitFor(() => lastWidget()?.includes("a.ts"));
    return lastWidget();
  } finally {
    await handlers.session_shutdown();
    await server.stop();
  }
}

test("shows the widget without leading space", async () => {
  assert.equal(await widgetFor({ path: "/ws/a.ts" }), "a.ts");
});

test("shows the widget in the statusline colour", async () => {
  await widgetFor({ path: "/ws/a.ts" });
  assert.equal(rawWidgets[rawWidgets.length - 1], "<dim>a.ts</dim>");
});

test("shows the widget above the editor", async () => {
  await widgetFor({ path: "/ws/a.ts" });
  assert.equal(placements[placements.length - 1], "aboveEditor");
});

test("ignores the last line when the selection ends at its first character", async () => {
  const widget = await widgetFor({
    path: "/ws/a.ts",
    selectionStart: { line: 9, character: 1 },
    selectionEnd: { line: 15, character: 1 },
  });
  assert.equal(widget, "a.ts L9:14");
});

test("shows a single line when the selection ends at the start of the next line", async () => {
  const widget = await widgetFor({
    path: "/ws/a.ts",
    selectionStart: { line: 9, character: 1 },
    selectionEnd: { line: 10, character: 1 },
  });
  assert.equal(widget, "a.ts L9");
});

test("keeps the last line when the selection ends after its first character", async () => {
  const widget = await widgetFor({
    path: "/ws/a.ts",
    selectionStart: { line: 9, character: 1 },
    selectionEnd: { line: 15, character: 3 },
  });
  assert.equal(widget, "a.ts L9:15");
});

test("keeps multi-byte characters split across chunks", async () => {
  const content = "héllo ✓";
  const server = await startServer(async (res) => {
    const bytes = Buffer.from(`data: ${JSON.stringify(contextFor({ path: "/ws/c.ts", content }))}\n\n`);
    const split = bytes.indexOf(Buffer.from("✓")) + 1;
    res.write(bytes.subarray(0, split));
    await new Promise((r) => setTimeout(r, 100));
    res.write(bytes.subarray(split));
  });
  try {
    await handlers.session_start({}, ctx);
    await waitFor(() => lastWidget() === "c.ts");
    const result = await tools.get_current_file.execute();
    assert.equal(JSON.parse(result.content[0].text).content, content);
  } finally {
    await handlers.session_shutdown();
    await server.stop();
  }
});

test("connects to the server of its own VS Code window", async () => {
  const own = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws/own.ts" }))}\n\n`);
  }, "connection-1.json");
  const ownPort = JSON.parse(fs.readFileSync(path.join(connectionDir, "connection-1.json"), "utf8")).port;
  const other = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws/other.ts" }))}\n\n`);
  }, "connection-2.json");
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(connectionDir, "connection-2.json"), later, later);
  process.env.PI_COMPANION_PORT = String(ownPort);
  try {
    await handlers.session_start({}, ctx);
    await waitFor(() => ["own.ts", "other.ts"].includes(lastWidget()));
    assert.equal(lastWidget(), "own.ts");
  } finally {
    delete process.env.PI_COMPANION_PORT;
    await handlers.session_shutdown();
    await own.stop();
    await other.stop();
    fs.rmSync(connectionDir, { recursive: true, force: true });
  }
});

test("does not connect after shutdown during start", async () => {
  let openStreams = 0;
  const server = await startServer((res) => {
    openStreams++;
    res.on("close", () => openStreams--);
  });
  try {
    const starting = handlers.session_start({}, ctx);
    await handlers.session_shutdown();
    await starting;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(openStreams, 0);
  } finally {
    await server.stop();
    fs.rmSync(connectionDir, { recursive: true, force: true });
  }
});

async function injectionFor(file) {
  const server = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor(file))}\n\n`);
  });
  try {
    await handlers.session_start({}, ctx);
    await waitFor(() => lastWidget()?.includes("a.ts"));
    return await handlers.before_agent_start();
  } finally {
    await handlers.session_shutdown();
    await server.stop();
  }
}

test("injects the full file when it fits the budget", async () => {
  const result = await injectionFor({ path: "/ws/a.ts", content: "line1\nline2" });
  assert.equal(result.message.content, "Current file /ws/a.ts:\n```\nline1\nline2\n```");
});

test("caps the injected file snippet to the character budget", async () => {
  const content = Array.from({ length: 120 }, () => "x".repeat(20_000)).join("\n");
  const result = await injectionFor({ path: "/ws/a.ts", content });
  const injected = result.message.content;
  assert.ok(injected.startsWith("Current file /ws/a.ts (first 100 lines):"));
  assert.ok(injected.includes(`… [truncated: showing ${maxInjectedChars.toLocaleString("en-US")} of 2,000,099 chars]`));
  assert.ok(injected.length < maxInjectedChars + 1_000);
});

test("caps a large selection to the character budget", async () => {
  const result = await injectionFor({ path: "/ws/a.ts", selectedText: "y".repeat(200_000) });
  const injected = result.message.content;
  assert.ok(injected.startsWith("Current selection in /ws/a.ts:"));
  assert.ok(injected.includes(`… [truncated: showing ${maxInjectedChars.toLocaleString("en-US")} of 200,000 chars]`));
  assert.ok(injected.length < maxInjectedChars + 1_000);
});

test("does not cut a surrogate pair at the budget boundary", async () => {
  // The leading "a" shifts the emoji pairs so the budget lands between the two halves.
  const result = await injectionFor({ path: "/ws/a.ts", selectedText: "a" + "😀".repeat(30_000) });
  const injected = result.message.content;
  assert.ok(injected.includes(`of ${(1 + 30_000 * 2).toLocaleString("en-US")} chars]`));
  assert.equal(Buffer.from(injected, "utf8").toString("utf8"), injected);
});

async function toolTextFor(workspaceState, toolName) {
  const server = await startServer((res) => {
    res.write(`data: ${JSON.stringify({ workspaceState })}\n\n`);
  });
  try {
    await handlers.session_start({}, ctx);
    await waitFor(() => lastWidget()?.includes("a.ts"));
    const result = await tools[toolName].execute();
    return result.content[0].text;
  } finally {
    await handlers.session_shutdown();
    await server.stop();
  }
}

test("caps each open file's content in the get_ide_context result to the preview budget", async () => {
  const text = await toolTextFor(
    { openFiles: [{ timestamp: 1, isActive: true, path: "/ws/a.ts", content: "x".repeat(1_000_000) }], isTrusted: true, workspacePath: "/ws" },
    "get_ide_context",
  );
  assert.ok(text.includes(`showing ${maxToolFilePreviewChars.toLocaleString("en-US")} of 1,000,000 chars]`));
  assert.ok(text.length < maxToolFilePreviewChars + 1_000);
});

test("caps the whole get_ide_context result when the previews together exceed the budget", async () => {
  const openFiles = Array.from({ length: 15 }, (_, i) => ({
    timestamp: i + 1,
    isActive: i === 0,
    path: i === 0 ? "/ws/a.ts" : `/ws/f${i}.ts`,
    content: "y".repeat(20_000),
  }));
  const text = await toolTextFor({ openFiles, isTrusted: true, workspacePath: "/ws" }, "get_ide_context");
  assert.ok(text.includes(`showing ${maxInjectedChars.toLocaleString("en-US")} of`));
  assert.ok(text.length < maxInjectedChars + 1_000);
});

test("caps the get_current_file result to the character budget", async () => {
  const text = await toolTextFor(
    { openFiles: [{ timestamp: 1, isActive: true, path: "/ws/a.ts", content: "z".repeat(1_000_000) }], isTrusted: true, workspacePath: "/ws" },
    "get_current_file",
  );
  assert.ok(text.includes(`showing ${maxInjectedChars.toLocaleString("en-US")} of`));
  assert.ok(text.length < maxInjectedChars + 1_000);
});

/**
 * PI Companion Extension
 *
 * Connects to the VS Code extension via SSE for real-time context updates.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as http from "http";
import { execSync } from "child_process";
import { Type } from "typebox";

const CONNECTION_DIR = path.join(os.tmpdir(), "pi-companion");
const WIDGET_DEBOUNCE_MS = 50;
const RECONNECT_DELAY_MS = 2000;
const PORT_VALIDATE_TIMEOUT_MS = 750;
const MAX_INJECTED_LINES = 100;
/** Character budget for one injected file/selection snippet. */
export const MAX_INJECTED_CHARS = 50_000;
/** Per-file content/selection preview budget for the `get_ide_context` tool result. */
export const MAX_TOOL_FILE_PREVIEW_CHARS = 5_000;

interface IdeContext {
  workspaceState: {
    openFiles: Array<{
      path: string;
      timestamp: number;
      isActive?: boolean;
      selectedText?: string;
      cursor?: { line: number; character: number };
      selectionStart?: { line: number; character: number };
      selectionEnd?: { line: number; character: number };
      content?: string;
    }>;
    isTrusted: boolean;
    workspacePath: string;
  };
}

interface ConnectionInfo {
  port: number;
  workspacePath: string;
  authToken: string;
}

let currentContext: IdeContext | undefined;
let currentCtx: ExtensionContext | undefined;
let lastWidgetKey = "";
let widgetDebounceTimer: NodeJS.Timeout | undefined;
let reconnectTimer: NodeJS.Timeout | undefined;
let sseRequest: http.ClientRequest | undefined;
let isConnected = false;

function isRunningInVSCode(): boolean {
  return process.env.TERM_PROGRAM === "vscode";
}

function isExtensionInstalled(): boolean {
  try {
    const result = execSync("code --list-extensions", { encoding: "utf8" });
    return result.includes("ravshansbox.vscode-pi-companion");
  } catch {
    return false;
  }
}

function installFromMarketplace(ctx: ExtensionContext): void {
  try {
    execSync("code --install-extension ravshansbox.vscode-pi-companion --force", { stdio: "pipe" });
    ctx.ui.notify("PI Companion: VS Code extension installed. Reload window to activate.", "info");
  } catch {
    ctx.ui.notify("PI Companion: Failed to auto-install VS Code extension.", "warning");
  }
}

function ensureVSCodeExtensionInstalled(ctx: ExtensionContext): void {
  if (!isRunningInVSCode()) return;
  if (!isExtensionInstalled()) {
    installFromMarketplace(ctx);
  }
}

function readLatestConnectionInfo(): ConnectionInfo | undefined {
  try {
    const files = fs.readdirSync(CONNECTION_DIR);
    const connectionFiles = files
      .filter((f) => f.startsWith("connection-") && f.endsWith(".json"))
      .map((f) => ({
        path: path.join(CONNECTION_DIR, f),
        mtime: fs.statSync(path.join(CONNECTION_DIR, f)).mtime.getTime(),
      }))
      .sort((a, b) => b.mtime - a.mtime);

    for (const file of connectionFiles) {
      try {
        const content = fs.readFileSync(file.path, "utf-8");
        const info = JSON.parse(content) as ConnectionInfo;
        if (typeof info.port === "number" && info.port > 0) {
          return info;
        }
      } catch {
        // Ignore malformed files and try the next one.
      }
    }
  } catch {
    // No connection files found.
  }
  return undefined;
}

function isPortAlive(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/context",
        timeout: PORT_VALIDATE_TIMEOUT_MS,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );

    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

async function getLivePort(): Promise<number | undefined> {
  const envPort = Number(process.env.PI_COMPANION_PORT);
  if (envPort > 0 && (await isPortAlive(envPort))) return envPort;
  const info = readLatestConnectionInfo();
  if (!info) return undefined;
  return (await isPortAlive(info.port)) ? info.port : undefined;
}

function setWidget(text: string): void {
  currentCtx?.ui.setWidget("pi-companion", (_tui, theme) => new Text(theme.fg("dim", text), 0, 0), {
    placement: "aboveEditor",
  });
}

function setStatusWidget(text: string): void {
  if (isRunningInVSCode()) setWidget(text);
  else currentCtx?.ui.setWidget("pi-companion", undefined);
}

function updateWidget(): void {
  if (!currentCtx) return;

  if (!isConnected) {
    setStatusWidget("vscode: disconnected");
    return;
  }

  if (!currentContext) {
    setStatusWidget("vscode: connected");
    return;
  }

  if (!currentContext.workspaceState.openFiles.length) {
    setStatusWidget("vscode: no files");
    return;
  }

  const { workspaceState } = currentContext;
  const activeFile = workspaceState.openFiles.find((f) => f.isActive) || workspaceState.openFiles[0];
  const filenames = workspaceState.openFiles.map((f) => f.path.split("/").pop() || f.path);

  if (activeFile) {
    const filename = activeFile.path.split("/").pop() || activeFile.path;
    let location = "";
    if (activeFile.selectionStart && activeFile.selectionEnd) {
      const start = activeFile.selectionStart.line;
      const end = activeFile.selectionEnd.character === 1 && activeFile.selectionEnd.line > start
        ? activeFile.selectionEnd.line - 1
        : activeFile.selectionEnd.line;
      location = start === end ? ` L${start}` : ` L${start}:${end}`;
    }
    const label = filenames.length === 1
      ? `${filename}${location}`
      : `${filename}${location} +${filenames.length - 1}`;
    setWidget(label);
    return;
  }

  setWidget(filenames.join(", "));
}

async function connectSSE(): Promise<void> {
  const port = await getLivePort();
  if (!currentCtx) return;
  if (!port) {
    scheduleReconnect();
    return;
  }

  if (sseRequest) {
    sseRequest.destroy();
    sseRequest = undefined;
  }

  sseRequest = http.get(
    {
      hostname: "127.0.0.1",
      port,
      path: "/context/stream",
    },
    (res) => {
      isConnected = true;
      updateWidget();
      res.setEncoding("utf8");
      let buffer = "";

      res.on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const data = line.slice(6);
          if (!data || data === "[object Object]") continue;
          try {
            currentContext = JSON.parse(data);
            updateWidget();
          } catch {
            // Ignore malformed SSE payloads.
          }
        }
      });

      res.on("end", scheduleReconnect);
      res.on("error", scheduleReconnect);
    },
  );

  sseRequest.on("error", scheduleReconnect);
}

function scheduleReconnect(): void {
  isConnected = false;
  updateWidget();
  if (reconnectTimer || !currentCtx) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    void connectSSE();
  }, RECONNECT_DELAY_MS);
}

/** Returns `text` cut to `budget` characters, with a marker appended when it was cut. */
function truncateToBudget(text: string, budget: number = MAX_INJECTED_CHARS): string {
  // A line-count cap alone does not bound the size: wide-line files (JSONL
  // logs, minified bundles) can put megabytes into MAX_INJECTED_LINES lines.
  if (text.length <= budget) return text;
  let end = budget;
  // Never cut a surrogate pair in half: strict JSON providers reject lone halves.
  if (text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end -= 1;
  return `${text.slice(0, end)}\n… [truncated: showing ${end.toLocaleString("en-US")} of ${text.length.toLocaleString("en-US")} chars]`;
}

export default function (pi: ExtensionAPI) {
  pi.on("before_agent_start", async () => {
    if (!currentContext) return;

    const activeFile = currentContext.workspaceState.openFiles.find((f) => f.isActive);
    if (!activeFile) return;

    let contextText = "";

    if (activeFile.selectedText) {
      contextText = `Current selection in ${activeFile.path}:\n\`\`\`\n${truncateToBudget(activeFile.selectedText)}\n\`\`\``;
    } else if (activeFile.content) {
      const lines = activeFile.content.split("\n");
      const withinLineCap = lines.length <= MAX_INJECTED_LINES;
      const snippet = withinLineCap ? activeFile.content : lines.slice(0, MAX_INJECTED_LINES).join("\n");
      const header = withinLineCap
        ? `Current file ${activeFile.path}`
        : `Current file ${activeFile.path} (first ${MAX_INJECTED_LINES} lines)`;
      contextText = `${header}:\n\`\`\`\n${truncateToBudget(snippet)}\n\`\`\``;
    }

    if (!contextText) return;
    return {
      message: {
        customType: "pi-companion",
        content: contextText,
        display: false,
      },
    };
  });

  pi.on("session_start", async (_event, ctx) => {
    currentCtx = ctx;
    ensureVSCodeExtensionInstalled(ctx);

    const port = await getLivePort();
    if (port) {
      await connectSSE();
    } else if (isRunningInVSCode()) {
      ctx.ui.notify("PI Companion: VS Code companion server not running. Run 'PI Companion: Start Server' in VS Code.", "warning");
    }
  });

  pi.on("session_shutdown", async () => {
    currentCtx = undefined;
    isConnected = false;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    if (sseRequest) {
      sseRequest.destroy();
      sseRequest = undefined;
    }
  });

  pi.registerTool({
    name: "get_ide_context",
    label: "Get IDE Context",
    description: "Get the current IDE context: open files, cursor position, and selection",
    parameters: Type.Object({}),
    async execute() {
      if (!currentContext) {
        return {
          content: [{ type: "text", text: "No IDE context available. Make sure the PI Companion VS Code extension is installed and running." }],
          details: {},
        };
      }
      // Two caps: each file's content and selection get a MAX_TOOL_FILE_PREVIEW_CHARS
      // preview so no single file fills the MAX_INJECTED_CHARS budget by itself; the
      // same cap on the serialized JSON bounds the total for any number of open files.
      const previewedOpenFiles = currentContext.workspaceState.openFiles.map((file) => ({
        ...file,
        content: file.content ? truncateToBudget(file.content, MAX_TOOL_FILE_PREVIEW_CHARS) : file.content,
        selectedText: file.selectedText ? truncateToBudget(file.selectedText, MAX_TOOL_FILE_PREVIEW_CHARS) : file.selectedText,
      }));
      const previewContext = {
        ...currentContext,
        workspaceState: { ...currentContext.workspaceState, openFiles: previewedOpenFiles },
      };
      return {
        content: [{ type: "text", text: truncateToBudget(JSON.stringify(previewContext, null, 2)) }],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: "get_current_file",
    label: "Get Current File",
    description: "Get the content of the currently active file in the IDE",
    parameters: Type.Object({}),
    async execute() {
      if (!currentContext) {
        return { content: [{ type: "text", text: "No IDE context available" }], details: {} };
      }
      const activeFile = currentContext.workspaceState.openFiles.find((f) => f.isActive);
      if (!activeFile) {
        return { content: [{ type: "text", text: "No active file" }], details: {} };
      }
      return {
        content: [{
          type: "text",
          text: truncateToBudget(JSON.stringify({
            path: activeFile.path,
            cursor: activeFile.cursor,
            selection: activeFile.selectedText,
            content: activeFile.content,
          }, null, 2)),
        }],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: "list_open_files",
    label: "List Open Files",
    description: "List all files currently open in the IDE",
    parameters: Type.Object({}),
    async execute() {
      if (!currentContext) {
        return { content: [{ type: "text", text: "No IDE context available" }], details: {} };
      }
      const files = currentContext.workspaceState.openFiles.map((f) => ({
        path: f.path,
        isActive: f.isActive,
        cursor: f.cursor,
        hasSelection: !!f.selectedText,
      }));
      return { content: [{ type: "text", text: JSON.stringify(files, null, 2) }], details: {} };
    },
  });
}
